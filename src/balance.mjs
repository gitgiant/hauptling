import { bareWindow, noReset, poolOf, THIRD_PARTY, windowLabel, windowPool } from './usage.mjs';
import { enabledVendors, isDisabled, maxTier } from './models.mjs';
import { DEFAULT_HARD, DEFAULT_RESERVE } from './settings.mjs';

/**
 * Pure vendor balancing by headroom (PRD "Balancing by headroom", 2026-12-02) and plan detection.
 * No database, no Docker, no I/O: takes readings + settings + now and returns ranked candidates,
 * scores, move reasons and display strings.
 */

export const WINDOW_MS = { '5h': 5 * 3600e3, week: 7 * 24 * 3600e3 };
/** Minimum share of a window's time left used in pace = shareLeft / timeLeft, preventing Infinity right before reset. */
const MIN_TIME_SHARE = 0.001;
const SCORE_EPS = 1e-6;
const ID_EFFORT = /-(minimal|low|medium|high|xhigh|max|ultra)$/;

/** Window length in milliseconds for a window id ('5h', 'week', '3p-5h', '3p-week', '<n>m', '<n>h', '<n>d'). */
export function windowMs(window) {
  const bare = bareWindow(window);
  if (WINDOW_MS[bare]) return WINDOW_MS[bare];
  const m = /^(\d+)([mhd])$/.exec(bare);
  if (!m) return null;
  return Number(m[1]) * ({ m: 60e3, h: 3600e3, d: 86400e3 }[m[2]]);
}

/** A vendor's configured reserve % (0–100), falling back to DEFAULT_RESERVE. */
export function reserveFor(settings, vendor) {
  const r = settings?.reserve;
  if (typeof r === 'number' && Number.isFinite(r)) return Math.max(0, Math.min(100, r));
  if (r && typeof r === 'object' && typeof r[vendor] === 'number' && Number.isFinite(r[vendor])) {
    return Math.max(0, Math.min(100, r[vendor]));
  }
  return DEFAULT_RESERVE[vendor] ?? 20;
}

/** The `hard` config list, normalized. */
export function hardListOf(settings) {
  const h = settings?.hard;
  return Array.isArray(h) && h.length ? h.map(s => String(s).trim().toLowerCase()) : DEFAULT_HARD;
}

/**
 * The hard-task family of a (vendor, model): Opus/Claude on agy counts as 'claude', GPT on agy as 'codex',
 * Gemini on agy as 'gemini'; other vendors are themselves.
 */
export function hardFamily(vendor, model) {
  if (vendor !== 'agy') return vendor;
  if (/^\s*claude/i.test(String(model || ''))) return 'claude';
  if (/^\s*gpt/i.test(String(model || ''))) return 'codex';
  return 'gemini';
}

/** Whether (vendor, model) is allowed for hard tasks under `hardList`. */
export function hardAllowed(hardList, vendor, model) {
  const list = Array.isArray(hardList) ? hardList.map(s => String(s).trim().toLowerCase()) : DEFAULT_HARD;
  return list.includes(hardFamily(vendor, model)) || (vendor === 'agy' && list.includes('agy'));
}

/**
 * Scores one usage window against a vendor's reserve at `now` (epoch ms).
 * A window counts as full at cap = 100 - reserve; shareLeft is measured on the usable band [0, cap].
 * pace = shareLeft / timeLeft (>1: under pace, 1: on pace, <1: over pace, 0: in reserve).
 */
export function scoreWindow(reading, { reserve = 20, now = Date.now(), resetSoonMin = 0 } = {}) {
  const res = Math.max(0, Math.min(100, Number(reserve) || 0));
  const cap = Math.max(0, 100 - res);
  const resetMs = reading.resets_at ? Date.parse(reading.resets_at) : NaN;
  const expired = Number.isFinite(resetMs) && resetMs <= now;
  const measured = Math.max(0, Math.min(100, Number(reading.used_pct) || 0));
  const soon = !expired && measured >= cap && resetMs - now <= resetSoonMin * 60e3;
  const reset = expired || soon;
  const used = reset ? 0 : measured;
  const len = windowMs(reading.window);
  let timeLeft = 1;
  if (!reset && Number.isFinite(resetMs) && len > 0) {
    timeLeft = Math.min(1, Math.max(MIN_TIME_SHARE, (resetMs - now) / len));
  }
  const exhausted = !reset && used >= 100;
  const inReserve = !reset && (cap <= 0 || used >= cap);
  const shareLeft = inReserve ? 0 : cap > 0 ? (cap - used) / cap : 0;
  const pace = inReserve ? 0 : shareLeft / timeLeft;
  return {
    window: reading.window,
    used_pct: used,
    resets_at: expired ? null : reading.resets_at || null,
    expired,
    ...(soon ? { waitForReset: true } : {}),
    reserve: res,
    cap,
    shareLeft,
    timeLeft,
    pace,
    inReserve,
    exhausted,
  };
}

/**
 * Scores one vendor quota pool (`''` or `'3p'`): worst window's pace across the pool's readings.
 * Unmeasured pools score 1 (on pace / untouched) and are not in reserve.
 */
export function scorePool(readings, { vendor, pool = '', reserve = 20, now = Date.now(), resetSoonMin = 0 } = {}) {
  const res = Math.max(0, Math.min(100, Number(reserve) || 0));
  const cap = Math.max(0, 100 - res);
  const matching = (readings || []).filter(r => (!r.vendor || r.vendor === vendor) && windowPool(r.window) === pool);
  const windows = matching.map(r => scoreWindow(r, { reserve: res, now, resetSoonMin }));
  if (!windows.length) {
    return { vendor, pool, reserve: res, cap, score: 1, inReserve: false, exhausted: false, worst: null, windows: [] };
  }
  const worst = windows.reduce((a, b) => (b.pace < a.pace || (b.pace === a.pace && b.used_pct > a.used_pct) ? b : a));
  const inReserve = windows.some(w => w.inReserve);
  const exhausted = windows.some(w => w.exhausted);
  const wait = windows.filter(w => w.waitForReset).reduce((latest, w) => (
    !latest || Date.parse(w.resets_at) > Date.parse(latest.resets_at) ? w : latest
  ), null);
  return {
    vendor,
    pool,
    reserve: res,
    cap,
    score: inReserve ? 0 : worst.pace,
    inReserve,
    exhausted,
    ...(wait && !inReserve ? { resetWait: { vendor, window: wait.window, resets_at: wait.resets_at } } : {}),
    worst,
    windows,
  };
}

/**
 * Picks a model on `vendor` (in `pool`) for `tier` (or `review` / `cheapest`), respecting `hard` and `prefer`.
 * Returns null if this vendor/pool has no eligible model.
 */
export function modelForVendor(cfg, vendor, {
  tier = null,
  pool = '',
  hard = false,
  hardList = DEFAULT_HARD,
  mode = 'rule',
  allowTier = false,
  review = false,
  excludeModel = null,
  preferEffort = null,
  exactTier = true,
} = {}) {
  const all = (cfg?.vendors?.[vendor]?.models || []).filter(m => poolOf(vendor, m.id) === pool);
  let list = all.filter(m => (!hard || hardAllowed(hardList, vendor, m.id)) && (!excludeModel || m.id !== excludeModel));
  if (!review && !allowTier) {
    const cap = maxTier(cfg);
    list = list.filter(m => m.tier <= cap);
  }
  if (!list.length) return null;
  if (review && tier != null) {
    const rank = (m) => (m.tier >= tier ? m.tier - tier : 100 + tier - m.tier);
    const price = (m) => (m.usd_in == null || m.usd_out == null ? Number.MAX_VALUE : m.usd_in + m.usd_out);
    const best = Math.min(...list.map(rank));
    return list.filter(m => rank(m) === best).sort((a, b) => price(a) - price(b))[0] || null;
  }
  if (mode === 'cheapest' && tier == null) {
    return [...list].sort((a, b) => a.tier - b.tier)[0] || null;
  }
  if (tier != null) {
    const atTier = list.filter(m => m.tier === tier);
    if (atTier.length) {
      if (preferEffort && !cfg.vendors[vendor]?.effortArgs) {
        const eff = atTier.find(m => ID_EFFORT.exec(m.id)?.[1] === preferEffort);
        if (eff) return eff;
      }
      return atTier[0];
    }
    if (exactTier) return null;
    return [...list].sort((a, b) => Math.abs(a.tier - tier) - Math.abs(b.tier - tier) || a.tier - b.tier)[0] || null;
  }
  return list[0];
}

/** The tier a difficulty's rule gives (capped by `prefer` unless `allowTier`), or null when there is no rule. */
export function difficultyTier(cfg, { difficulty = 'normal', allowTier = false } = {}) {
  const ruled = cfg?.rules?.[difficulty];
  if (ruled == null) return null;
  return allowTier ? ruled : Math.min(ruled, maxTier(cfg));
}

/** Needed tier for a spawn's mode + difficulty (capped by `prefer` unless `allowTier`). */
export function neededTier(cfg, { mode = 'suggest', difficulty = 'normal', allowTier = false, tier = null } = {}) {
  if (tier != null) return tier;
  if (mode === 'cheapest') return 1;
  if (mode === 'rule') {
    const ruled = cfg?.rules?.[difficulty];
    if (ruled == null) return null;
    return allowTier ? ruled : Math.min(ruled, maxTier(cfg));
  }
  return null;
}

/** Compact pace formatter for spawn lines and `hauptling usage`. */
export function formatPace(pace) {
  if (pace == null || !Number.isFinite(pace)) return '?';
  if (pace <= 0) return '0';
  if (pace >= 99.5) return '99+';
  if (pace >= 10) return String(Math.round(pace));
  return pace.toFixed(2).replace(/0$/, '');
}

const candidateLabel = (c) => (c.vendor === 'agy' && c.pool === THIRD_PARTY ? 'agy/3p' : c.vendor);

/** Short human-readable summary of the scores `rankVendors` chose between. */
export function formatScores(result) {
  if (!result) return '';
  if (result.chosen?.local && result.ranked.length === 1) return `local (tier ${result.tier ?? 1}, endpoint free)`;
  const parts = [];
  for (const c of result.ranked) {
    const name = candidateLabel(c);
    if (c.local) { parts.push('local (free)'); continue; }
    if (c.refused) { parts.push(`${name} out`); continue; }
    if (c.billing === 'api') { parts.push(`${name} api`); continue; }
    if (!c.signedIn) { parts.push(`${name} no sign-in`); continue; }
    if (c.inReserve) { parts.push(`${name} 0 (res)`); continue; }
    parts.push(`${name} ${formatPace(c.score)}`);
  }
  return parts.join(', ');
}

function moveReason(from, to, { forceHint = true } = {}) {
  const why = !from.signedIn
    ? `${from.vendor} has no plan sign-in`
    : from.resetWait ? `${from.vendor} scores lower after its reset`
    : from.worst ? `${from.vendor} ${windowLabel(from.worst.window, from.vendor)} at ${Math.round(from.worst.used_pct)}% (in ${from.reserve}% reserve)`
    : `${from.vendor} is in its ${from.reserve}% reserve`;
  return `moved from ${from.vendor} (${why}) to ${to.vendor} ${to.model}${forceHint ? ` (pass --force-vendor to keep ${from.vendor})` : ''}`;
}

/**
 * Scores and ranks enabled vendors for a task, returning `{ chosen, ranked, allInReserve, moved, reason, scoresText, tier }`.
 * Pure function of readings + settings + now.
 */
export function rankVendors({
  cfg,
  readings = [],
  settings = {},
  now = Date.now(),
  resetSoonMin = settings.resetSoonMin ?? 15,
  tier: wantTier = null,
  hard: wantHard = null,
  mode = 'rule',
  difficulty = 'normal',
  allowTier = false,
  effort = null,
  exclude = [],
  only = null,
  local = null,
  pin = null,
  forceVendor = false,
  billing = () => 'plan',
  refused = () => false,
  signedIn = () => true,
  tieOrder = null,
  review = false,
  exactTier = true,
  forceHint = true,
} = {}) {
  const tier = wantTier ?? pin?.tier ?? neededTier(cfg, { mode, difficulty, allowTier });
  const hard = wantHard != null ? Boolean(wantHard) : (difficulty === 'hard' || (tier != null && tier >= 3));
  const hardList = hardListOf(settings);
  const excluded = new Set(exclude || []);
  const onlySet = only ? new Set(only) : null;

  // Local first (unpinned): when a local endpoint is free and the task's tier is 1 or lower, no scoring.
  if (!pin?.vendor && local?.free && local.model && tier != null && tier <= 1 && !excluded.has('local')) {
    const chosen = {
      vendor: 'local', model: local.model, endpoint: local.endpoint || null, pool: '',
      billing: 'plan', score: Infinity, inReserve: false, exhausted: false, available: true,
      signedIn: true, refused: false, local: true, worst: null, windows: [],
    };
    const res = { chosen, ranked: [chosen], allInReserve: false, moved: null, reason: 'local first (tier <= 1, endpoint free)', tier };
    return { ...res, scoresText: formatScores(res) };
  }

  // Explicitly pinned to local: no windows, never in reserve.
  if (pin?.vendor === 'local') {
    const chosen = {
      vendor: 'local', model: pin.model, endpoint: local?.endpoint || null, pool: '',
      billing: 'plan', score: Infinity, inReserve: false, exhausted: false, available: true,
      signedIn: true, refused: false, local: true, forced: Boolean(forceVendor), worst: null, windows: [],
    };
    return { chosen, ranked: [chosen], allInReserve: false, moved: null, reason: 'pinned to local', scoresText: 'local (pinned)', tier };
  }

  const enabled = enabledVendors(cfg).filter(v => !excluded.has(v) && (!onlySet || onlySet.has(v)));
  const order = Array.isArray(tieOrder) && tieOrder.length ? tieOrder : enabled;
  const tieRank = (v) => { const i = order.indexOf(v); return i < 0 ? order.length + enabled.indexOf(v) : i; };

  const has3pReadings = readings.some(r => r.vendor === 'agy' && windowPool(r.window) === THIRD_PARTY);
  const candidates = [];

  for (const vendor of enabled) {
    const pools = [''];
    if (vendor === 'agy') {
      const gem = modelForVendor(cfg, 'agy', { tier, pool: '', hard, hardList, mode, allowTier, review, preferEffort: effort, exactTier });
      const tp = modelForVendor(cfg, 'agy', { tier, pool: THIRD_PARTY, hard, hardList, mode, allowTier, review, preferEffort: effort, exactTier });
      // Include agy's 3p pool when Gemini isn't allowed for this task (e.g. hard without gemini -> Opus on agy),
      // when 3p readings exist (so agy's two pools compete independently), or for reviewers (cheapest at tier).
      if (tp && (!gem || has3pReadings || review)) pools.push(THIRD_PARTY);
      if (!gem) pools.shift();
    }
    for (const pool of pools) {
      const entry = modelForVendor(cfg, vendor, { tier, pool, hard, hardList, mode, allowTier, review, preferEffort: effort, exactTier });
      if (!entry) continue;
      const bill = billing(vendor, entry.id);
      const isRefused = Boolean(refused(vendor, entry.id));
      const isSigned = bill === 'api' ? true : Boolean(signedIn(vendor, entry.id));
      const ps = scorePool(readings, { vendor, pool, reserve: reserveFor(settings, vendor), now, resetSoonMin });
      const inReserve = bill === 'api' ? false : ps.inReserve;
      const exhausted = bill === 'api' ? false : ps.exhausted;
      const available = !isRefused && (bill === 'api' || (!inReserve && isSigned));
      candidates.push({
        vendor,
        model: entry.id,
        entry,
        pool,
        billing: bill,
        reserve: ps.reserve,
        cap: ps.cap,
        score: bill === 'api' ? null : ps.score,
        inReserve,
        exhausted,
        signedIn: isSigned,
        refused: isRefused,
        available,
        ...(bill === 'plan' && ps.resetWait ? { resetWait: ps.resetWait } : {}),
        worst: ps.worst,
        windows: ps.windows,
      });
    }
  }

  const entryPrice = (c) => (c.entry?.usd_in == null || c.entry?.usd_out == null ? Number.MAX_VALUE : c.entry.usd_in + c.entry.usd_out);
  const byTie = (a, b) => tieRank(a.vendor) - tieRank(b.vendor) || (review ? entryPrice(a) - entryPrice(b) : 0) || (a.pool === '' ? -1 : 1) - (b.pool === '' ? -1 : 1);
  const byScore = (a, b) => Math.abs(b.score - a.score) > SCORE_EPS ? b.score - a.score : byTie(a, b);
  const planReady = candidates.filter(c => c.billing === 'plan' && c.available).sort(byScore);
  const apiReady = candidates.filter(c => c.billing === 'api' && !c.refused).sort(byTie);
  const blocked = candidates.filter(c => !c.available || (c.billing === 'api' && c.refused))
    .sort((a, b) => (a.worst?.used_pct ?? 101) - (b.worst?.used_pct ?? 101) || byTie(a, b));

  // API-billed candidates only come into play when every allowed plan vendor is in reserve (or when pinned).
  const ranked = [...planReady, ...apiReady, ...blocked];

  // Pinned paid vendor.
  if (pin?.vendor) {
    const pinPool = poolOf(pin.vendor, pin.model);
    const pinBill = billing(pin.vendor, pin.model);
    const pinRefused = Boolean(refused(pin.vendor, pin.model));
    const pinSigned = pinBill === 'api' ? true : Boolean(signedIn(pin.vendor, pin.model));
    const ps = scorePool(readings, {
      vendor: pin.vendor, pool: pinPool, reserve: reserveFor(settings, pin.vendor), now,
      resetSoonMin: forceVendor || isDisabled(cfg, pin.vendor) ? 0 : resetSoonMin,
    });
    const pinInReserve = pinBill === 'api' ? false : ps.inReserve;
    const pinExhausted = pinBill === 'api' ? false : ps.exhausted;
    const pinnedCand = {
      vendor: pin.vendor,
      model: pin.model,
      pool: pinPool,
      billing: pinBill,
      reserve: ps.reserve,
      cap: ps.cap,
      score: pinBill === 'api' ? null : ps.score,
      inReserve: pinInReserve,
      exhausted: pinExhausted,
      signedIn: pinSigned,
      refused: pinRefused,
      available: !pinRefused && (pinBill === 'api' || (!pinInReserve && pinSigned)),
      ...(pinBill === 'plan' && ps.resetWait ? { resetWait: ps.resetWait } : {}),
      worst: ps.worst,
      windows: ps.windows,
      forced: Boolean(forceVendor),
    };
    const withPin = ranked.some(c => c.vendor === pin.vendor && c.pool === pinPool) ? ranked : [pinnedCand, ...ranked];

    if (forceVendor || pinBill === 'api' || (!pinInReserve && !pinnedCand.resetWait)) {
      const reason = forceVendor ? 'forced pin (--force-vendor)' : pinBill === 'api' ? 'pinned API vendor' : 'pinned vendor has headroom';
      const res = { chosen: pinnedCand, ranked: withPin, allInReserve: false, moved: null, reason, tier };
      return { ...res, scoresText: formatScores(res) };
    }

    // Pinned vendor is in its reserve (or unsigned): move to best allowed vendor of the same tier.
    if (local?.free && local.model && tier != null && tier <= 1 && !excluded.has('local')) {
      const to = {
        vendor: 'local', model: local.model, endpoint: local.endpoint || null, pool: '',
        billing: 'plan', score: Infinity, inReserve: false, exhausted: false, available: true,
        signedIn: true, refused: false, local: true, worst: null, windows: [],
      };
      const reason = moveReason(pinnedCand, to, { forceHint });
      const res = { chosen: to, ranked: [to, ...withPin], allInReserve: false, moved: { from: pinnedCand, to, reason }, reason, tier };
      return { ...res, scoresText: formatScores(res) };
    }

    const projectedPin = pinnedCand.resetWait && pinnedCand.available;
    const top = planReady[0];
    const pinWins = projectedPin && (!top || (top.vendor === pin.vendor && top.pool === pinPool) || byScore(pinnedCand, top) <= 0);
    if (pinWins) {
      const res = { chosen: pinnedCand, ranked: withPin, allInReserve: false, moved: null, reason: 'pinned vendor scores highest after its reset', tier };
      return { ...res, scoresText: formatScores(res) };
    }
    const best = top || apiReady[0] || null;
    if (best && (best.vendor !== pin.vendor || best.pool !== pinPool)) {
      const reason = moveReason(pinnedCand, best, { forceHint });
      const res = { chosen: best, ranked: withPin, allInReserve: false, moved: { from: pinnedCand, to: best, reason }, reason, tier };
      return { ...res, scoresText: formatScores(res) };
    }
    const res = { chosen: null, ranked: withPin, allInReserve: true, moved: null, reason: 'pinned vendor and all allowed vendors are in reserve', tier };
    return { ...res, scoresText: formatScores(res) };
  }

  // Unpinned selection: highest-scoring available plan vendor, else API fallback, else queued (all in reserve).
  if (planReady.length) {
    const chosen = planReady[0];
    const res = { chosen, ranked, allInReserve: false, moved: null, reason: `highest headroom score (${formatPace(chosen.score)})`, tier };
    return { ...res, scoresText: formatScores(res) };
  }
  if (apiReady.length) {
    const chosen = apiReady[0];
    const res = { chosen, ranked, allInReserve: false, moved: null, reason: 'API fallback (all allowed plan vendors in reserve)', tier };
    return { ...res, scoresText: formatScores(res) };
  }
  const res = { chosen: null, ranked, allInReserve: true, moved: null, reason: 'all allowed vendors in reserve', tier };
  return { ...res, scoresText: formatScores(res) };
}

// ---------- Plan detection (reads only plan/tier fields; never logs or returns tokens) ----------

const SAFE_PLAN = /^[a-z0-9][a-z0-9 _./+-]{0,47}$/i;
function cleanPlan(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || !SAFE_PLAN.test(s) || s.includes('@') || /^sk-|^eyJ/i.test(s)) return null;
  return s;
}

/**
 * Claude plan from `.credentials.json` object: reads only `claudeAiOauth.subscriptionType` and `rateLimitTier`.
 * Never reads or returns access/refresh tokens.
 */
export function detectClaudePlan(json) {
  const oauth = json?.claudeAiOauth;
  if (!oauth || typeof oauth !== 'object') return null;
  const sub = cleanPlan(oauth.subscriptionType);
  const tier = cleanPlan(oauth.rateLimitTier);
  if (!sub && !tier) return null;
  const mult = tier && /(\d+x)\b/i.exec(tier)?.[1]?.toLowerCase();
  if (sub) return mult && !sub.toLowerCase().includes(mult) ? `${sub} ${mult}` : sub;
  return cleanPlan(tier.replace(/^default_claude_/i, '').replace(/_/g, ' ')) || tier;
}

/**
 * Codex plan from `auth.json` object: decodes only the JWT payload of `id_token` and reads only
 * `payload['https://api.openai.com/auth'].chatgpt_plan_type`. Never logs or returns any token or other claim.
 */
export function detectCodexPlan(json) {
  const raw = json?.tokens?.id_token ?? json?.id_token;
  if (typeof raw !== 'string') return null;
  const parts = raw.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return cleanPlan(payload?.['https://api.openai.com/auth']?.chatgpt_plan_type);
  } catch { return null; }
}

/**
 * agy plan tier if its usage payload or `/usage` probe JSON carries one (`plan`, `plan_type`, `tier`,
 * `user_tier`, `subscription_tier`, `quota_tier`). Ignores emails and tokens.
 */
export function detectAgyPlan(json) {
  if (!json || typeof json !== 'object') return null;
  const objs = [json, json.command?.data, json.account, json.user, json.subscription, json.plan_info].filter(x => x && typeof x === 'object');
  for (const o of objs) {
    for (const k of ['plan_type', 'subscription_tier', 'user_tier', 'quota_tier', 'plan', 'tier']) {
      const v = o[k];
      if (typeof v === 'string') { const c = cleanPlan(v); if (c) return c; }
      else if (v && typeof v === 'object') {
        const c = cleanPlan(v.name || v.type || v.tier || v.id);
        if (c) return c;
      }
    }
  }
  return null;
}

// ---------- `hauptling usage` formatting ----------

export function resetClock(resetsAt, now = Date.now()) {
  const d = new Date(resetsAt);
  const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date(now).toDateString() ? hm : `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} ${hm}`;
}

export function formatResetWait({ vendor, window, resets_at }, now = Date.now()) {
  return `waits for ${vendor} ${windowLabel(window, vendor)} reset at ${resetClock(resets_at, now)}`;
}

/** Formats a `usage.summary` response (plan, reserve, pace and resets) for the CLI. */
export function formatUsageSummary(summary, { now = Date.now() } = {}) {
  const lines = [];
  const resetText = (w) => {
    if (!w.resets_at) return noReset(w.used_pct);
    const ms = Date.parse(w.resets_at);
    if (!Number.isFinite(ms)) return 'reset time unknown';
    return `resets ${resetClock(ms, now)}`;
  };
  for (const v of summary.vendors || []) {
    const meta = [];
    if (!v.enabled) meta.push('disabled');
    if (v.plan) meta.push(v.plan);
    if (v.billing === 'api') meta.push('API key (fallback)');
    meta.push(`reserve ${v.reserve}%`);
    if (v.enabled && v.billing !== 'api') {
      const s = v.pools?.[0];
      if (s) meta.push(s.inReserve ? 'in reserve' : `score ${formatPace(s.score)}${s.windows.length ? '' : ' (no readings)'}`);
    }
    lines.push(`${v.vendor.padEnd(7)} ${meta.join(' · ')}`);
    const allWins = (v.pools || []).flatMap(p => p.windows || []);
    for (const w of allWins) {
      const label = windowLabel(w.window, v.vendor).padEnd(15);
      const used = `${Math.round(w.used_pct)}%`.padStart(4);
      const pace = w.inReserve ? 'pace 0 (in reserve)' : `pace ${formatPace(w.pace)}`;
      lines.push(`  ${label} ${used}  ${pace.padEnd(20)} (${resetText(w)})`);
    }
  }
  if (summary.hard?.length) lines.push(`hard tasks: ${summary.hard.join(', ')}`);
  if (summary.nextResets?.length) {
    lines.push('', 'Next resets');
    for (const r of summary.nextResets) lines.push(`  ${r.vendor} ${windowLabel(r.window, r.vendor)} at ${resetClock(r.resets_at, now)}`);
  }
  if (summary.resetWaits?.length) {
    lines.push('', 'Queued tasks');
    for (const r of summary.resetWaits) lines.push(`  ${r.id} ${formatResetWait(r, now)}`);
  }
  return lines.join('\n');
}
