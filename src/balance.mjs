import { bareWindow, noReset, poolOf, THIRD_PARTY, windowLabel, windowPool } from './usage.mjs';
import { clampVendorTier, enabledVendors, hasVendorPrefer, isDisabled, isLocalPrefer, localUsable, maxTier } from './models.mjs';
import { DEFAULT_HARD, DEFAULT_RESERVE } from './settings.mjs';

/**
 * Pure vendor balancing by headroom (PRD "Balancing by headroom", 2026-12-02) and plan detection.
 * No database, no Docker, no I/O: takes readings + settings + now and returns ranked candidates,
 * scores, move reasons and display strings.
 */

export const WINDOW_MS = { '5h': 5 * 3600e3, week: 7 * 24 * 3600e3 };
/** Horizon before a reset within which unused headroom triggers `[use-it]` and the gauge badge. */
export const USE_IT_WINDOW_MS = 60 * 60e3;
/** Minimum share of a window's time left used in pace = shareLeft / timeLeft, preventing Infinity right before reset. */
const MIN_TIME_SHARE = 0.001;
const SCORE_EPS = 1e-6;
const FIT_EPS = 1e-9;
const ID_EFFORT = /-(minimal|low|medium|high|xhigh|max|ultra)$/;

const median = (xs) => {
  const s = xs.filter(x => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
};

/** Compact points formatter (whole number from 10 up, 1 decimal below, avoiding "0" for tiny positive values). */
export function formatPts(n) {
  if (n == null || !Number.isFinite(n)) return '?';
  const v = Math.max(0, n);
  return String(v >= 10 ? Math.round(v) : Math.round(v * 10) / 10);
}

/** Duration in minutes for a finished-agent history row (`duration_min`, `duration_s`, or `created_at`..`updated_at`). */
function durationMinutes(h) {
  if (typeof h?.duration_min === 'number' && Number.isFinite(h.duration_min) && h.duration_min > 0) return h.duration_min;
  if (typeof h?.duration_s === 'number' && Number.isFinite(h.duration_s) && h.duration_s > 0) return h.duration_s / 60;
  if (h?.created_at && h?.updated_at) {
    const ms = Date.parse(h.updated_at) - Date.parse(h.created_at);
    if (Number.isFinite(ms) && ms > 0) return ms / 60e3;
  }
  return null;
}

/**
 * Expected cost (own-share points) and burn rate (points/min) per window period ('5h', 'week')
 * for `(vendor, model, difficulty)` from finished agents' spend records. Returns null when there is no history.
 */
export function estimateTaskCost(history, { vendor, model, difficulty = 'normal' } = {}) {
  if (!Array.isArray(history) || !history.length || !vendor || !model) return null;
  const diff = difficulty || 'normal';
  const rows = history.filter(h => h && h.vendor === vendor && h.model === model && (h.difficulty || 'normal') === diff);
  if (!rows.length) return null;
  const out = {};
  for (const [period, col] of [['5h', 'points_5h'], ['week', 'points_week']]) {
    const pts = [];
    const rates = [];
    for (const r of rows) {
      const p = r[col];
      if (typeof p !== 'number' || !Number.isFinite(p) || p < 0) continue;
      pts.push(p);
      const dur = durationMinutes(r);
      if (dur != null && dur > 0) rates.push(p / dur);
    }
    const cost = median(pts);
    if (cost != null) out[period] = { cost, ppm: median(rates), samples: pts.length };
  }
  return Object.keys(out).length ? out : null;
}

/** Typical single-task cost (in window points) for a vendor quota pool, used for unused-headroom alerts. */
export function typicalPoolCost(history, { vendor, pool = '', model = null, window = '5h' } = {}) {
  if (!Array.isArray(history) || !history.length || !vendor) return null;
  const period = bareWindow(window);
  if (period !== '5h' && period !== 'week') return null;
  const col = period === 'week' ? 'points_week' : 'points_5h';
  const poolRows = history.filter(h => h && h.vendor === vendor && poolOf(vendor, h.model) === pool
    && typeof h[col] === 'number' && Number.isFinite(h[col]) && h[col] > 0);
  if (!poolRows.length) return null;
  const exact = model ? poolRows.filter(h => h.model === model && (h.difficulty || 'normal') === 'normal') : [];
  const norm = poolRows.filter(h => (h.difficulty || 'normal') === 'normal');
  const pick = exact.length ? exact : norm.length ? norm : poolRows;
  return median(pick.map(h => h[col]));
}

/**
 * Evaluates whether a pool's windows fit a task's expected burn before each window's next reset.
 * Burn before reset = min(expected cost, ppm * minutes left). Headroom above reserve = max(0, cap - used_pct).
 */
export function evaluatePoolFit(readings, estimate, { reserve = 20, now = Date.now() } = {}) {
  const res = Math.max(0, Math.min(100, Number(reserve) || 0));
  const cap = Math.max(0, 100 - res);
  const checks = (readings || []).map(r => {
    const resetMs = r.resets_at ? Date.parse(r.resets_at) : NaN;
    const expired = Number.isFinite(resetMs) && resetMs <= now;
    const used = expired ? 0 : Math.max(0, Math.min(100, Number(r.used_pct) || 0));
    const inReserve = cap <= 0 || used >= cap;
    const left = inReserve ? 0 : Math.max(0, cap - used);
    const period = bareWindow(r.window);
    const est = estimate?.[period] || null;
    let burn = null;
    let fits = !inReserve;
    if (est) {
      const minLeft = !expired && Number.isFinite(resetMs) ? Math.max(0, (resetMs - now) / 60e3) : null;
      burn = minLeft != null && est.ppm != null ? Math.min(est.cost, est.ppm * minLeft) : est.cost;
      fits = !inReserve && (used === 0 || burn <= left + FIT_EPS);
    }
    const reason = !fits
      ? (burn != null ? `needs ~${formatPts(burn)} pts, ${formatPts(left)} left above reserve` : `in ${res}% reserve`)
      : null;
    return {
      window: r.window,
      used_pct: used,
      resets_at: expired ? null : r.resets_at || null,
      left,
      burn,
      expectedCost: est?.cost ?? null,
      ppm: est?.ppm ?? null,
      inReserve,
      fits,
      reason,
    };
  });
  const blocking = checks.filter(w => !w.fits);
  const fits = blocking.length === 0;
  let readyAt = fits ? now : null;
  let waitWindow = null;
  if (!fits && cap > 0 && blocking.every(w => w.resets_at && Number.isFinite(Date.parse(w.resets_at)))) {
    waitWindow = blocking.reduce((latest, w) => (Date.parse(w.resets_at) > Date.parse(latest.resets_at) ? w : latest));
    readyAt = Date.parse(waitWindow.resets_at);
  } else if (!fits) {
    waitWindow = blocking[0] || null;
  }
  return { fits, checks, blocking, readyAt, waitWindow };
}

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
  if (!allowTier) {
    const cap = maxTier(cfg, vendor);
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

/** The requested tier. When vendor caps are configured, ranking applies them after local routing. */
export function difficultyTier(cfg, { difficulty = 'normal', allowTier = false } = {}) {
  const ruled = cfg?.rules?.[difficulty];
  if (ruled == null) return null;
  return allowTier || (hasVendorPrefer(cfg) && !isLocalPrefer(cfg)) ? ruled : Math.min(ruled, maxTier(cfg));
}

/** Needed tier for a spawn's mode + difficulty (capped by `prefer` unless `allowTier`). */
export function neededTier(cfg, { mode = 'suggest', difficulty = 'normal', allowTier = false, tier = null } = {}) {
  if (tier != null) return tier;
  if (mode === 'cheapest') return 1;
  if (mode === 'rule') return difficultyTier(cfg, { difficulty, allowTier });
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
    if (c.fits === false) { parts.push(`${name} ${formatPace(c.score)} (no fit)`); continue; }
    parts.push(`${name} ${formatPace(c.score)}`);
  }
  return parts.join(', ');
}

function moveReason(from, to, { forceHint = true } = {}) {
  const fitBlock = from.fit?.waitWindow;
  const why = !from.signedIn
    ? `${from.vendor} has no plan sign-in`
    : fitBlock?.reason ? `${from.vendor} ${windowLabel(fitBlock.window, from.vendor)} ${fitBlock.reason}`
    : from.resetWait ? `${from.vendor} scores lower after its reset`
    : from.worst ? `${from.vendor} ${windowLabel(from.worst.window, from.vendor)} at ${Math.round(from.worst.used_pct)}% (in ${from.reserve}% reserve)`
    : `${from.vendor} is in its ${from.reserve}% reserve`;
  return `moved from ${from.vendor} (${why}) to ${to.vendor} ${to.model}${forceHint ? ` (pass --force-vendor to keep ${from.vendor})` : ''}`;
}

function fitResetWait(c) {
  const w = c?.fit?.waitWindow;
  if (!w || !w.resets_at) return null;
  return {
    vendor: c.vendor,
    pool: c.pool,
    window: w.window,
    resets_at: w.resets_at,
    ...(w.burn != null ? { needed: w.burn, left: w.left } : { left: w.left }),
    inReserve: Boolean(w.inReserve),
    reason: w.reason,
  };
}

/**
 * Scores and ranks enabled vendors for a task, returning `{ chosen, ranked, allInReserve, moved, reason, scoresText, tier }`.
 * Pure function of readings + settings + history + now.
 */
export function rankVendors({
  cfg,
  readings = [],
  settings = {},
  history = [],
  now = Date.now(),
  resetSoonMin = settings.resetSoonMin ?? 15,
  ignoreFit = false,
  fitWithoutHistory = false,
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
  waitForReserve = false,
  localDownOverflow = false,
  localAllowed = true,
  perVendorTier = false,
  localOk = null, // whether local can take work now; null = from the config alone (see localUsable)
} = {}) {
  let tier = wantTier ?? pin?.tier ?? neededTier(cfg, { mode, difficulty, allowTier });
  const hard = wantHard != null ? Boolean(wantHard) : (difficulty === 'hard' || (tier != null && tier >= 3));
  const hardList = hardListOf(settings);
  const excluded = new Set(exclude || []);
  const onlySet = only ? new Set(only) : null;

  // Local first (unpinned): when a local endpoint is free and the task's tier is 1 or lower, no scoring.
  if (!pin?.vendor && local?.free && local.model && tier != null && tier <= 1 && !excluded.has('local') && localOk !== false) {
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

  // Local-prefer, tier ≤ 1, but no local endpoint free: queue for local instead of paid.
  // When local has been down for 15 min (localDownOverflow), fall through to paid vendors as `cheap`.
  // With no endpoint configured or the local vendor disabled, local is not a candidate at all (PRD 2026-12-04):
  // fall through to paid as `cheap` instead of queueing forever (localWatch needs endpoints).
  if (cfg?.prefer === 'local' && tier != null && tier <= 1 && localAllowed && !excluded.has('local') && !pin?.vendor && !localDownOverflow && (localOk ?? localUsable(cfg))) {
    const waitReason = local?.reason || 'no local endpoint available';
    const queued = { vendor: 'local', model: null, endpoint: null, pool: '',
      billing: 'plan', score: -Infinity, inReserve: false, exhausted: false, available: false,
      signedIn: true, refused: false, local: true, queued: true, worst: null, windows: [],
    };
    const res = { chosen: queued, ranked: [queued], allInReserve: false, moved: null,
      reason: `waits for local (${waitReason})`, queued: true, waitReason, tier };
    return { ...res, scoresText: formatScores(res) };
  }

  const capped = !allowTier && hasVendorPrefer(cfg);
  if (capped && tier != null) tier = clampVendorTier(cfg, tier);
  const enabled = enabledVendors(cfg).filter(v => !excluded.has(v) && (!onlySet || onlySet.has(v))
    && (!capped || tier == null || perVendorTier || maxTier(cfg, v) >= tier));
  const order = Array.isArray(tieOrder) && tieOrder.length ? tieOrder : enabled;
  const tieRank = (v) => { const i = order.indexOf(v); return i < 0 ? order.length + enabled.indexOf(v) : i; };

  const wantTierClamped = tier;
  const has3pReadings = readings.some(r => r.vendor === 'agy' && windowPool(r.window) === THIRD_PARTY);
  const specs = [];

  for (const vendor of enabled) {
    const tier = perVendorTier && capped && wantTierClamped != null ? Math.min(wantTierClamped, maxTier(cfg, vendor)) : wantTierClamped;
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
      const est = !ignoreFit && bill === 'plan' ? estimateTaskCost(history, { vendor, model: entry.id, difficulty }) : null;
      specs.push({ vendor, pool, entry, bill, est });
    }
  }

  const pinTier = cfg.vendors[pin?.vendor]?.models?.find(m => m.id === pin.model)?.tier ?? pin?.tier;
  const keepPin = pin?.vendor && (!capped || !(pinTier > maxTier(cfg, pin.vendor)));
  const pinBillEarly = keepPin ? billing(pin.vendor, pin.model) : null;
  const pinEst = keepPin && !ignoreFit && !forceVendor && pinBillEarly === 'plan'
    ? estimateTaskCost(history, { vendor: pin.vendor, model: pin.model, difficulty })
    : null;
  // Escalations track the earliest reset; reserve waits and history enable fits-until-reset.
  const useFitMode = !ignoreFit && (fitWithoutHistory || waitForReserve || specs.some(s => s.est != null) || pinEst != null);
  const effResetSoon = ignoreFit || useFitMode ? 0 : resetSoonMin;

  const matchingReadings = (vendor, pool) => (readings || []).filter(r => (!r.vendor || r.vendor === vendor) && windowPool(r.window) === pool);
  const candidates = [];

  for (const { vendor, pool, entry, bill, est } of specs) {
    const isRefused = Boolean(refused(vendor, entry.id));
    const isSigned = bill === 'api' ? true : Boolean(signedIn(vendor, entry.id));
    const reserve = reserveFor(settings, vendor);
    const ps = scorePool(readings, { vendor, pool, reserve, now, resetSoonMin: effResetSoon });
    const inReserve = bill === 'api' ? false : ps.inReserve;
    const exhausted = bill === 'api' ? false : ps.exhausted;
    const fit = useFitMode && bill === 'plan'
      ? evaluatePoolFit(matchingReadings(vendor, pool), est, { reserve, now })
      : null;
    const fits = bill === 'api' ? true : (fit ? fit.fits : !inReserve);
    const available = !isRefused && (bill === 'api' || (fits && !inReserve && isSigned));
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
      fits,
      ...(fit ? { fit } : {}),
      ...(est ? { estimate: est } : {}),
      signedIn: isSigned,
      refused: isRefused,
      available,
      ...(bill === 'plan' && ps.resetWait ? { resetWait: ps.resetWait } : {}),
      worst: ps.worst,
      windows: ps.windows,
    });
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

  /** Earliest reset across eligible plan candidates that makes one fit (only used in fit mode when none fits now). */
  const pickEarliestFitWait = (list, prefer = null) => {
    const eligible = list.filter(c => c.billing === 'plan' && c.signedIn && !c.refused && c.fit?.readyAt != null);
    if (!eligible.length) return null;
    eligible.sort((a, b) => {
      const diff = a.fit.readyAt - b.fit.readyAt;
      if (diff !== 0) return diff;
      if (prefer) {
        const ap = a.vendor === prefer.vendor && a.pool === prefer.pool ? 0 : 1;
        const bp = b.vendor === prefer.vendor && b.pool === prefer.pool ? 0 : 1;
        if (ap !== bp) return ap - bp;
      }
      return byTie(a, b);
    });
    const best = eligible[0];
    const rw = fitResetWait(best);
    return rw ? { ...best, resetWait: rw } : null;
  };

  // Pinned paid vendor.
  if (keepPin) {
    const pinPool = poolOf(pin.vendor, pin.model);
    const pinBill = pinBillEarly;
    const pinRefused = Boolean(refused(pin.vendor, pin.model));
    const pinSigned = pinBill === 'api' ? true : Boolean(signedIn(pin.vendor, pin.model));
    const pinReserve = reserveFor(settings, pin.vendor);
    const ps = scorePool(readings, {
      vendor: pin.vendor, pool: pinPool, reserve: pinReserve, now,
      resetSoonMin: forceVendor || isDisabled(cfg, pin.vendor) ? 0 : effResetSoon,
    });
    const pinInReserve = pinBill === 'api' ? false : ps.inReserve;
    const pinExhausted = pinBill === 'api' ? false : ps.exhausted;
    const pinFit = useFitMode && !forceVendor && pinBill === 'plan'
      ? evaluatePoolFit(matchingReadings(pin.vendor, pinPool), pinEst, { reserve: pinReserve, now })
      : null;
    const pinFits = forceVendor || pinBill === 'api' ? true : (pinFit ? pinFit.fits : !pinInReserve);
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
      fits: pinFits,
      ...(pinFit ? { fit: pinFit } : {}),
      ...(pinEst ? { estimate: pinEst } : {}),
      signedIn: pinSigned,
      refused: pinRefused,
      available: !pinRefused && (pinBill === 'api' || (pinFits && !pinInReserve && pinSigned)),
      ...(pinBill === 'plan' && ps.resetWait ? { resetWait: ps.resetWait } : {}),
      worst: ps.worst,
      windows: ps.windows,
      forced: Boolean(forceVendor),
    };
    const withPin = ranked.some(c => c.vendor === pin.vendor && c.pool === pinPool) ? ranked : [pinnedCand, ...ranked];

    if (forceVendor || pinBill === 'api' || (pinFits && !pinInReserve && !pinnedCand.resetWait)) {
      const reason = forceVendor ? 'forced pin (--force-vendor)' : pinBill === 'api' ? 'pinned API vendor' : 'pinned vendor has headroom';
      const res = { chosen: pinnedCand, ranked: withPin, allInReserve: false, moved: null, reason, tier };
      return { ...res, scoresText: formatScores(res) };
    }

    // Pinned vendor is in its reserve, doesn't fit, or is unsigned: move to best allowed vendor of the same tier.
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
    if (useFitMode) {
      const poolList = [pinnedCand, ...candidates.filter(c => c.vendor !== pin.vendor || c.pool !== pinPool)];
      const waitCand = pickEarliestFitWait(poolList, pinnedCand);
      if (waitCand) {
        const same = waitCand.vendor === pin.vendor && waitCand.pool === pinPool;
        const reason = same ? formatResetWait(waitCand.resetWait, now) : moveReason(pinnedCand, waitCand, { forceHint });
        const allRes = poolList.every(c => c.billing !== 'api' && (c.inReserve || !c.signedIn || c.refused));
        const res = {
          chosen: waitCand, ranked: withPin, allInReserve: allRes,
          moved: same ? null : { from: pinnedCand, to: waitCand, reason },
          reason, tier,
        };
        return { ...res, scoresText: formatScores(res) };
      }
    }
    const res = { chosen: null, ranked: withPin, allInReserve: true, moved: null, reason: 'pinned vendor and all allowed vendors are in reserve', tier };
    return { ...res, scoresText: formatScores(res) };
  }

  // Unpinned selection: highest-scoring available plan vendor, else API fallback, else earliest fit-reset wait or queued.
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
  if (useFitMode) {
    const waitCand = pickEarliestFitWait(candidates);
    if (waitCand) {
      const allRes = candidates.every(c => c.billing !== 'api' && (c.inReserve || !c.signedIn || c.refused));
      const res = { chosen: waitCand, ranked, allInReserve: allRes, moved: null, reason: formatResetWait(waitCand.resetWait, now), tier };
      return { ...res, scoresText: formatScores(res) };
    }
  }
  const res = { chosen: null, ranked, allInReserve: true, moved: null, reason: 'all allowed vendors in reserve', tier };
  return { ...res, scoresText: formatScores(res) };
}

/**
 * Finds enabled plan vendors' windows resetting within `horizonMs` (default 60 min) that have unused headroom
 * above their reserve of at least one typical task's cost. Pure; callers filter out pools queued work will use.
 */
export function findUnusedHeadroom({
  cfg,
  readings = [],
  settings = {},
  history = [],
  now = Date.now(),
  horizonMs = USE_IT_WINDOW_MS,
  billing = () => 'plan',
  refused = () => false,
  signedIn = () => true,
} = {}) {
  const out = [];
  const enabled = enabledVendors(cfg);
  const normTier = difficultyTier(cfg, { difficulty: 'normal' }) ?? 2;
  for (const vendor of enabled) {
    const pools = [''];
    if (vendor === 'agy' && readings.some(r => r.vendor === 'agy' && windowPool(r.window) === THIRD_PARTY)) pools.push(THIRD_PARTY);
    for (const pool of pools) {
      const entry = modelForVendor(cfg, vendor, { tier: normTier, pool, exactTier: false });
      if (!entry) continue;
      if (billing(vendor, entry.id) === 'api' || refused(vendor, entry.id) || !signedIn(vendor, entry.id)) continue;
      const reserve = reserveFor(settings, vendor);
      const cap = Math.max(0, 100 - reserve);
      const ps = scorePool(readings, { vendor, pool, reserve, now, resetSoonMin: 0 });
      if (ps.inReserve || !ps.windows.length) continue;
      const poolUsable = Math.min(...ps.windows.map(w => Math.max(0, cap - w.used_pct)));
      for (const w of ps.windows) {
        if (!w.resets_at) continue;
        const leftMs = Date.parse(w.resets_at) - now;
        if (!(leftMs > 0 && leftMs <= horizonMs)) continue;
        const typical = typicalPoolCost(history, { vendor, pool, model: entry.id, window: w.window });
        if (typical == null || !(typical > 0)) continue;
        const unused = Math.min(Math.max(0, cap - w.used_pct), poolUsable);
        if (unused + FIT_EPS < typical) continue;
        out.push({ vendor, pool, window: w.window, pts: Math.round(unused), unused, typical, resets_at: w.resets_at });
      }
    }
  }
  return out.sort((a, b) => Date.parse(a.resets_at) - Date.parse(b.resets_at));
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

/** Compact countdown to `resetsAt` ("40m", "1h 36m", "2d 3h", "30s", "0m"). */
export function formatCountdown(resetsAt, now = Date.now()) {
  const ms = (typeof resetsAt === 'number' ? resetsAt : Date.parse(resetsAt)) - now;
  if (!Number.isFinite(ms)) return '?';
  if (ms <= 0) return '0m';
  if (ms < 60e3) return `${Math.max(1, Math.ceil(ms / 1000))}s`;
  const mins = Math.round(ms / 60e3);
  if (mins < 60) return `${mins}m`;
  if (mins < 24 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(mins / (24 * 60));
  const h = Math.floor((mins % (24 * 60)) / 60);
  return h ? `${d}d ${h}h` : `${d}d`;
}

export function formatResetWait({ vendor, window, resets_at, reason }, now = Date.now()) {
  const cd = resets_at ? ` · ${formatCountdown(resets_at, now)}` : '';
  return `waits for ${vendor} ${windowLabel(window, vendor)} reset${cd}${reason ? ` (${reason})` : ''}`;
}

/** Text for a `[use-it]` event: "codex 25 pts unused, resets in 40m". */
export function formatUseIt({ vendor, pool = '', window = '5h', pts, resets_at }, now = Date.now()) {
  const name = vendor === 'agy' && pool ? `${vendor} ${windowLabel(window, vendor).replace(/\s+(?:5h|week)$/i, '')}` : vendor;
  return `${name} ${formatPts(pts)} pts unused, resets in ${formatCountdown(resets_at, now)}`;
}

/** Formats a `usage.summary` response (plan, reserve, pace, countdowns, waiting counts and unused headroom) for the CLI. */
export function formatUsageSummary(summary, { now = Date.now() } = {}) {
  const lines = [];
  const resetText = (w) => {
    if (!w.resets_at) return noReset(w.used_pct);
    const ms = Date.parse(w.resets_at);
    if (!Number.isFinite(ms)) return 'reset time unknown';
    return `resets in ${formatCountdown(ms, now)} · ${resetClock(ms, now)}`;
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
    if (v.waiting > 0) meta.push(`waiting: ${v.waiting}`);
    for (const u of v.unused || []) meta.push(`unused ${formatPts(u.pts)} · ${formatCountdown(u.resets_at, now)}`);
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
    for (const r of summary.nextResets) lines.push(`  ${r.vendor} ${windowLabel(r.window, r.vendor)} at ${resetClock(r.resets_at, now)} (in ${formatCountdown(r.resets_at, now)})`);
  }
  if (summary.resetWaits?.length) {
    lines.push('', 'Queued tasks');
    for (const r of summary.resetWaits) lines.push(`  ${r.id} ${formatResetWait(r, now)}`);
  }
  return lines.join('\n');
}
