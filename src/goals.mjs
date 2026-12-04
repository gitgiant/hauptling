// Goals (PRD "Software Factory", part 4; "Deepen core, part 2"): pure decisions and the broker's goal engine
// (`createGoalEngine`). Follows the `reconcile.mjs` ctx pattern: core supplies spawn, cleanup, mail, emit, plans and tests.
import { EventEmitter } from 'node:events';
import { kvDel, kvGet, kvSet, tx } from './db.mjs';
import * as A from './agents.mjs';
import { effortFor, enabledVendors, findModel, hasVendorPrefer, isDisabled, maxTier, pick, vendorsAfter } from './models.mjs';
import { neededTier, rankVendors as balanceRank } from './balance.mjs';
import { MAIL_MAX, bounded, githubSlug, hex, now, sanitizeModel } from './util.mjs';
import { BATCH_RULES } from './reviewbrief.mjs';
import { failureText } from './digest.mjs';

/** Goal states. `adopted`: a delegator session drives it; the engine and planner are idle. */
export const GOAL_STATES = ['planning', 'approval', 'running', 'final', 'verifying', 'done', 'killed', 'adopted'];
/** A goal the engine still drives. */
export const engineDrives = (g) => Boolean(g) && ['planning', 'approval', 'running', 'final', 'verifying'].includes(g.state);
/** Unparked within this long of its last turn, a planner resumes its session (the prompt cache is still warm). */
export const WARM_MS = 55 * 60e3;
/** Budget share that shows a warning. */
export const BUDGET_WARN = 0.8;
/** Cache reads count this much toward a token budget (when a vendor reports them apart). */
export const CACHE_READ_WEIGHT = 0.1;
export const DIFFICULTIES = ['easy', 'normal', 'hard'];
const REQ_ID = /^R[1-9]\d{0,2}$/;
const CHECKS_MAX = 5;

/** Point caps' periods: a window period of the vendor (`5h`, `week`) or the goal's whole life (`total`). */
export const POINT_PERIODS = ['5h', 'week', 'total'];
const POINT_CAP = /^([a-z][a-z0-9-]*):(\d+(?:\.\d+)?)pt\/([a-z0-9]+)$/;

/**
 * `--budget`: "$20" / "20$" / "20usd" → { usd: 20 }; "5M" / "500k" / "1200000" → { tokens }; usage-window points
 * "claude:30pt/5h,claude:200pt/total,codex:20pt/week" → { points: [{vendor, per, pt}] } (`vendors`: the known ones).
 * Points and $ or tokens don't mix. null for none.
 */
export function parseBudget(text, vendors = ['claude', 'codex', 'agy']) {
  if (text == null || text === '' || text === false) return null;
  const raw = String(text).trim().toLowerCase().replace(/\s/g, '');
  if (/pt\b|pt\/|:/.test(raw)) return { points: parsePoints(raw, vendors) };
  const s = raw.replace(/[,_]/g, '');
  let m = /^\$(\d+(?:\.\d+)?)$/.exec(s) || /^(\d+(?:\.\d+)?)(?:\$|usd)$/.exec(s);
  if (m) { const usd = Number(m[1]); if (usd > 0) return { usd }; }
  // A bare number is refused: "30" meant as dollars would be a 30-token budget.
  m = /^(\d+(?:\.\d+)?)(?:([km])(?:tok(?:ens)?)?|tok(?:ens)?)$/.exec(s);
  if (m) { const tokens = Math.round(Number(m[1]) * (m[2] === 'm' ? 1e6 : m[2] === 'k' ? 1e3 : 1)); if (tokens > 0) return { tokens }; }
  throw new Error(`--budget is dollars ("$20"), tokens ("5M", "500k") or usage-window points ("claude:30pt/5h,codex:20pt/week,claude:200pt/total"); got "${text}"`);
}
function parsePoints(raw, vendors) {
  const caps = [];
  for (const part of raw.split(',').filter(Boolean)) {
    const m = POINT_CAP.exec(part);
    if (!m) {
      let money = false;
      try { money = !/pt|:/.test(part) && Boolean(parseBudget(part, vendors)); } catch { /* not money either */ }
      if (money) throw new Error(`--budget: points can't be mixed with dollars or tokens ("${part}"); give one or the other`);
      throw new Error(`--budget: "${part}" is not VENDOR:Npt/5h, /week or /total (e.g. claude:30pt/5h)`);
    }
    const [, vendor, n, per] = m;
    if (!vendors.includes(vendor)) throw new Error(`--budget: unknown vendor "${vendor}" (have: ${vendors.join(', ')})`);
    if (!POINT_PERIODS.includes(per)) throw new Error(`--budget: "${part}": the period is 5h, week or total`);
    const pt = Number(n);
    if (!(pt > 0)) throw new Error(`--budget: "${part}": points must be more than 0`);
    if (caps.some(c => c.vendor === vendor && c.per === per)) throw new Error(`--budget: ${vendor} /${per} is given twice`);
    caps.push({ vendor, per, pt });
  }
  if (!caps.length) throw new Error('--budget: no point caps given');
  return caps;
}
/** Point caps → the `--budget` text that gives them. */
export const pointsSpec = (caps) => caps.map(c => `${c.vendor}:${c.pt}pt/${c.per}`).join(',');
/** `goal raise` with points: the new caps replace those of the same vendor and period, the rest are kept. */
export const mergePoints = (old, caps) => [...(old || []).filter(o => !caps.some(c => c.vendor === o.vendor && c.per === o.per)), ...caps];
/** A goal's point caps, or null. */
export function pointCaps(g) {
  if (!g?.budget_points) return null;
  try { const c = typeof g.budget_points === 'string' ? JSON.parse(g.budget_points) : g.budget_points; return Array.isArray(c) && c.length ? c : null; } catch { return null; }
}
/** The `--budget` text of a goal's budget (null: none), e.g. for "Run again". */
export function budgetSpec(g) {
  const caps = pointCaps(g);
  if (caps) return pointsSpec(caps);
  return g.budget_usd != null ? `$${g.budget_usd}` : g.budget_tokens != null ? `${g.budget_tokens}tok` : null;
}
export const budgetText = (g) => (pointCaps(g) ? pointsSpec(pointCaps(g)).replace(/,/g, ', ') : g.budget_usd != null ? `$${Number(g.budget_usd).toFixed(2)}` : g.budget_tokens != null ? `${kfmt(g.budget_tokens)} tokens` : 'none');
export const kfmt = (n) => (n == null ? '?' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));

/** A plan's `requirements` → [{id, text}], checked; [] when absent. Errors are pushed onto `errors`. */
export function checkRequirements(list, errors) {
  if (list == null) return [];
  if (!Array.isArray(list)) { errors.push('"requirements" must be a list of {"id": "R1", "text": "…"}'); return []; }
  const seen = new Set();
  const out = [];
  for (const [i, r] of list.entries()) {
    const id = r && typeof r === 'object' ? r.id : null;
    if (typeof id !== 'string' || !REQ_ID.test(id)) { errors.push(`requirement ${i + 1}: "id" must be R1, R2, …`); continue; }
    if (seen.has(id)) { errors.push(`requirement ${id}: the id is used twice`); continue; }
    if (typeof r.text !== 'string' || !r.text.trim()) { errors.push(`requirement ${id}: "text" is empty`); continue; }
    seen.add(id);
    out.push({ id, text: r.text.trim().slice(0, 600) });
  }
  return out;
}

/**
 * The goal fields of one plan task (valid in any plan): `covers` (requirement ids), `checks` ([argv]), `difficulty`,
 * and the brief fields `goal`, `acceptance`, `notes` (a free `brief` is taken as notes). Problems are pushed onto
 * `errors` with the task's label.
 */
export function checkTaskGoalFields(t, at, reqIds, errors) {
  for (const k of ['goal', 'acceptance', 'notes']) if (t[k] != null && typeof t[k] !== 'string') errors.push(`${at}: "${k}" must be text`);
  const hasBrief = (typeof t.brief === 'string' && t.brief.trim()) || (typeof t.goal === 'string' && t.goal.trim());
  if (!hasBrief) errors.push(`${at}: needs a "goal" (or a "brief")`);
  if (t.covers != null) {
    if (!Array.isArray(t.covers) || t.covers.some(x => typeof x !== 'string')) errors.push(`${at}: "covers" must be a list of requirement ids`);
    else if (reqIds) for (const id of t.covers) if (!reqIds.has(id)) errors.push(`${at}: covers unknown requirement ${id}`);
  }
  if (t.checks != null) {
    if (!Array.isArray(t.checks) || t.checks.length > CHECKS_MAX || t.checks.some(c => !Array.isArray(c) || !c.length || c.some(x => typeof x !== 'string' || !x))) {
      errors.push(`${at}: "checks" must be up to ${CHECKS_MAX} commands, each a list of strings (e.g. [["npm", "test", "--", "test/x.test.mjs"]])`);
    }
  }
  if (t.difficulty != null && !DIFFICULTIES.includes(t.difficulty)) errors.push(`${at}: "difficulty" must be easy, normal or hard`);
}

/** Requirement ids no task covers. */
export const uncovered = (requirements, tasks) => requirements.map(r => r.id).filter(id => !tasks.some(t => (t.covers || []).includes(id)));

/** The task's brief: from its goal fields, else its free `brief` (taken as notes when goal fields exist too). */
export function renderBrief(t, requirements = []) {
  const goal = typeof t.goal === 'string' ? t.goal.trim() : '';
  if (!goal && !t.acceptance && !t.covers?.length && !t.checks?.length) return String(t.brief || '');
  const notes = [t.notes, t.brief].filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()).join('\n\n');
  const byId = new Map(requirements.map(r => [r.id, r.text]));
  const parts = [`# ${t.title || t.name}`];
  if (goal) parts.push(`## Goal\n\n${goal}`);
  if (typeof t.acceptance === 'string' && t.acceptance.trim()) parts.push(`## Acceptance\n\n${t.acceptance.trim()}`);
  if (notes) parts.push(`## Notes\n\n${notes}`);
  if (t.covers?.length) parts.push(`## Requirements this task covers\n\n${t.covers.map(id => `- ${id}${byId.has(id) ? `: ${byId.get(id)}` : ''}`).join('\n')}`);
  if (t.checks?.length) {
    parts.push(`## Checks\n\nThe merge gate runs these beside the repo's tests:\n${t.checks.map(c => `- \`${c.join(' ')}\``).join('\n')}\nEach must pass on your head and fail on the commit you started from, so it proves your change: add the tests it names if they don't exist, and don't weaken them.`);
  }
  return parts.join('\n\n');
}

const median = (xs) => { const s = xs.filter(x => Number.isFinite(x)).sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };

/**
 * Cost estimate of a plan from past tasks: per task the median `spent` of past implementers with the same model
 * and difficulty, else the same model, else the same difficulty. `history`: [{model, difficulty, usd, tokens}].
 * `modelOf(task)`: the model it would start on (null: chosen later by the rotation). Map tasks (part 5): a script map
 * costs nothing (no model runs it); an item map costs one task per batch, `batchesOf(task)` of them (null: not known
 * before it starts, its items come from `itemsFrom`, so it counts as unknown). Returns
 * { usd, tokens, known: n, unknown: [task names] }.
 */
export function estimatePlan(tasks, history, modelOf = (t) => t.model || null, batchesOf = () => null) {
  let usd = 0, tokens = 0, known = 0;
  const unknown = [];
  for (const t of tasks) {
    if (t.map?.script) { known++; continue; }
    const n = t.map ? batchesOf(t) : 1;
    if (n == null) { unknown.push(t.name); continue; }
    if (n === 0) { known++; continue; }
    const model = modelOf(t);
    const diff = t.difficulty || 'normal';
    const pick = (f) => history.filter(f);
    const rows = [pick(h => model && h.model === model && (h.difficulty || 'normal') === diff), pick(h => model && h.model === model), pick(h => (h.difficulty || 'normal') === diff)].find(r => r.length >= 1) || [];
    const u = median(rows.map(h => h.usd)), k = median(rows.map(h => h.tokens));
    if (u == null && k == null) { unknown.push(t.name); continue; }
    known++;
    usd += (u || 0) * n;
    tokens += (k || 0) * n;
  }
  return { usd: Math.round(usd * 100) / 100, tokens: Math.round(tokens), known, unknown };
}

/** The periods a worker's points are kept and estimated for. */
export const ESTIMATE_PERIODS = ['5h', 'week'];
const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Points per $ of each vendor, from agents with both: {vendor: {'5h': rate, week: rate}} (a period is missing while
 * the vendor's summed points or $ are 0). `rows`: [{vendor, usd, p5, pw}] (null: not measured).
 */
export function pointRates(rows) {
  const sums = {};
  for (const r of rows) {
    if (!(r.usd > 0)) continue;
    for (const [per, pts] of [['5h', r.p5], ['week', r.pw]]) {
      if (pts == null) continue;
      const s = ((sums[r.vendor] ||= {})[per] ||= { pts: 0, usd: 0 });
      s.pts += pts; s.usd += r.usd;
    }
  }
  return Object.fromEntries(Object.entries(sums).map(([v, per]) => [v, Object.fromEntries(Object.entries(per).filter(([, s]) => s.pts > 0).map(([k, s]) => [k, s.pts / s.usd]))]));
}

/**
 * Estimate of a plan in usage-window points: per task the median points of past implementers with the same model and
 * difficulty, else the same model; without either, its $ estimate (estimatePlan) × the vendor's `rates`. `history`:
 * [{model, difficulty, usd, tokens, p5, pw}]; `targetOf(task)`: { vendor, model } it would start on (null: unknown).
 * Map tasks as in estimatePlan. Returns { vendors: {vendor: {'5h'?, week?}}, known, unknown: [tasks with no estimate],
 * missing: {'5h': [tasks without that one], week: […]} }.
 */
export function estimatePoints(tasks, history, rates, targetOf, batchesOf = () => null) {
  const vendors = {}, unknown = [], missing = { '5h': [], week: [] };
  let known = 0;
  const none = (name) => { unknown.push(name); for (const per of ESTIMATE_PERIODS) missing[per].push(name); };
  for (const t of tasks) {
    if (t.map?.script) { known++; continue; }
    const n = t.map ? batchesOf(t) : 1;
    if (n == null) { none(t.name); continue; }
    if (n === 0) { known++; continue; }
    const target = targetOf(t);
    if (!target?.vendor) { none(t.name); continue; }
    const diff = t.difficulty || 'normal';
    const usd = estimatePlan([{ ...t, map: undefined }], history, () => target.model).usd || null;
    const per1 = {};
    for (const [per, key] of [['5h', 'p5'], ['week', 'pw']]) {
      const mine = history.filter(h => target.model && h.model === target.model && h[key] != null);
      const same = mine.filter(h => (h.difficulty || 'normal') === diff);
      const rate = rates[target.vendor]?.[per];
      const v = median((same.length ? same : mine).map(h => h[key])) ?? (usd != null && rate ? usd * rate : null);
      if (v != null) per1[per] = v * n;
    }
    if (!Object.keys(per1).length) { none(t.name); continue; }
    known++;
    const sum = (vendors[target.vendor] ||= {});
    for (const per of ESTIMATE_PERIODS) {
      if (per1[per] == null) missing[per].push(t.name);
      else sum[per] = round2((sum[per] || 0) + per1[per]);
    }
  }
  return { vendors, known, unknown, missing };
}

/** `/total` caps the 5h estimate doesn't fit in (`use` from pointsUse): [{vendor, est, left, cap}]. */
export function overTotal(points, use) {
  return use.filter(u => u.per === 'total').map(u => ({ vendor: u.vendor, est: points.vendors[u.vendor]?.['5h'] ?? 0, left: Math.max(0, round2(u.cap - u.used)), cap: u.cap })).filter(x => x.est > x.left);
}

const pts = (n) => String(n >= 10 ? Math.round(n) : Math.round(n * 10) / 10);
const hasPoints = (p) => Boolean(p) && Object.keys(p.vendors).length > 0;

/** "≈ 45 claude 5h points (~2 windows at 30pt/5h)", one per vendor and period; `caps`: the goal's point caps. */
function pointsText(points, caps) {
  const parts = [];
  for (const [vendor, by] of Object.entries(points.vendors)) {
    for (const per of ESTIMATE_PERIODS) {
      if (by[per] == null) continue;
      // Without a week cap, a points budget shows the week estimate only when there is nothing else.
      if (per === 'week' && caps && by['5h'] != null && !caps.some(c => c.vendor === vendor && c.per === 'week')) continue;
      const of = (caps || []).filter(c => c.vendor === vendor && (c.per === per || (per === '5h' && c.per === 'total'))).map(c => {
        if (c.per === 'total') return `${c.pt}pt total`;
        const w = Math.max(1, Math.ceil(by[per] / c.pt - 1e-9));
        return `~${w} window${w === 1 ? '' : 's'} at ${c.pt}pt/${c.per}`;
      });
      parts.push(`≈ ${pts(by[per])} ${vendor} ${per} points${of.length ? ` (${of.join(', ')})` : ''}`);
    }
  }
  return parts.join(', ');
}

/**
 * A plan estimate in one line, in the budget's unit (`g`: the goal; no budget: points when known, else $). `est`:
 * estimatePlan's result with `points` (estimatePoints) beside it.
 */
export function estimateText(est, g) {
  const caps = pointCaps(g);
  const inPoints = Boolean(caps) || (g.budget_usd == null && g.budget_tokens == null && hasPoints(est.points));
  const none = (list) => (list.length ? ` (no history for ${list.length} task(s))` : '');
  if (inPoints) {
    const p = est.points;
    if (!p?.known) return 'no points history yet: no estimate';
    return `estimate ${hasPoints(p) ? pointsText(p, caps) : '0 points'}${none(p.unknown)}`;
  }
  if (!est.known) return 'no cost history yet: no estimate';
  const tokens = g.budget_tokens != null && est.tokens;
  return `estimate ${tokens ? kfmt(est.tokens) : `$${est.usd.toFixed(2)}`}${none(est.unknown)}`;
}

/** An agent's spend for a goal's budget: { usd, tokens, priced } from its stored usage. */
export function agentSpend(usage) {
  if (!usage) return { usd: 0, tokens: 0, priced: true };
  const read = Number(usage.cache_read_tokens) || 0;
  const tokens = (Number(usage.tokens_in) || 0) - read + read * CACHE_READ_WEIGHT + (Number(usage.tokens_out) || 0);
  return { usd: Number(usage.cost_usd) || 0, tokens: Math.max(0, Math.round(tokens)), priced: usage.cost_usd != null || !(usage.tokens_in || usage.tokens_out) };
}

/**
 * Budget use: { used, cap, pct, over, warn, unit } (null without a budget). Point caps (`pointRows`: the goal's
 * charges, see pointsUse): { unit: 'points', caps: [one per cap], pct (the fullest), over (any cap), warn }.
 */
export function budgetUse(g, spend, pointRows = [], now = Date.now()) {
  const caps = pointCaps(g);
  if (caps) {
    const use = pointsUse(caps, pointRows, now);
    return { unit: 'points', caps: use, pct: Math.max(...use.map(u => u.pct)), over: use.some(u => u.over), warn: use.some(u => u.warn) };
  }
  const unit = g.budget_usd != null ? 'usd' : g.budget_tokens != null ? 'tokens' : null;
  if (!unit) return null;
  const cap = unit === 'usd' ? Number(g.budget_usd) : Number(g.budget_tokens);
  const used = unit === 'usd' ? spend.usd : spend.tokens;
  const pct = cap > 0 ? used / cap : 1;
  return { unit, used, cap, pct: Math.round(pct * 1000) / 10, over: used >= cap, warn: pct >= BUDGET_WARN };
}

// ---------- budgets in usage-window points (PRD "Software Factory" part 4, Budget) ----------

const WINDOW_MS = { '5h': 5 * 3600e3, week: 7 * 86400e3 };
/** A window's length in ms from its name ("5h", "week", "<n>m", maybe with a pool prefix "3p-"); 5 h when unknown. */
export function windowMs(window) {
  const w = String(window).replace(/^[a-z0-9]+-(?=\d|week)/, '');
  if (WINDOW_MS[w]) return WINDOW_MS[w];
  const m = /^(\d+)(m|h|d)$/.exec(w);
  return m ? Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2]] : WINDOW_MS['5h'];
}
/** The point-cap period a window's charges count toward ('5h', 'week'), or null (they count toward `total` only). */
export const windowPeriod = (window) => { const w = String(window).replace(/^[a-z0-9]+-(?=\d|week)/, ''); return w === '5h' || w === 'week' ? w : null; };

/**
 * One stored window reading of a sign-in, split among the Hauptling workers on it by token cost (share by tokens).
 * `mark`: the reading the last split was made from, { used_pct, resets_at, at, expires_at, tokens: {agent: cost} }
 * (null: none yet). `reading`: { window, used_pct, resets_at, at }. `costs`: {agent: its token cost now} for the
 * workers on the sign-in. Each worker's share of the rise is its cost since the mark over all of theirs (a worker
 * missing from the mark started since). A reset (resets_at changed) or a fall starts fresh; an unchanged reading
 * keeps the mark, so the tokens behind the next rise all count. Returns { charges: {agent: points}, mark,
 * period: the expires_at the charges belong to, seen: the workers that spent tokens since the mark in this window
 * period (their share may be 0: no rise) }; `mark` is the same object when nothing changed.
 */
export function attribute(mark, reading, costs) {
  const resets = reading.resets_at ?? null;
  const at = reading.at || new Date().toISOString();
  const fresh = () => ({ used_pct: reading.used_pct, resets_at: resets, at, expires_at: resets || new Date(Date.parse(at) + windowMs(reading.window)).toISOString(), tokens: { ...costs } });
  if (!mark || (mark.resets_at ?? null) !== resets) return { charges: {}, mark: fresh(), period: null, seen: [] };
  // A mark with no reset time stands for one window's length from when it was made.
  if (!resets && Date.parse(mark.expires_at) <= Date.parse(at)) return { charges: {}, mark: fresh(), period: null, seen: [] };
  const rise = reading.used_pct - mark.used_pct;
  const deltas = Object.entries(costs).map(([id, c]) => [id, Math.max(0, (Number(c) || 0) - (Number(mark.tokens?.[id]) || 0))]).filter(([, d]) => d > 0);
  const seen = deltas.map(([id]) => id);
  if (rise === 0) return { charges: {}, mark, period: null, seen };
  const next = { ...fresh(), expires_at: mark.expires_at };
  if (rise < 0) return { charges: {}, mark: next, period: null, seen: [] };
  const sum = deltas.reduce((n, [, d]) => n + d, 0);
  const charges = {};
  if (sum > 0) for (const [id, d] of deltas) charges[id] = Math.round((rise * d / sum) * 10000) / 10000;
  return { charges, mark: next, period: mark.expires_at, seen };
}

/**
 * Use of each point cap: `rows` are the goal's charges [{vendor, window, points, expires_at}]. A rate cap (`5h`,
 * `week`) counts the charges of that vendor's windows of that period whose period hasn't ended; `total` counts
 * every charge of the vendor's shorter windows (not `week`, whose points are bigger; assumed). Returns
 * [{vendor, per, pt, cap, used, pct, over, warn, resets_at}] (resets_at: when the oldest counted period ends).
 */
export function pointsUse(caps, rows, now = Date.now()) {
  return caps.map(c => {
    const mine = rows.filter(r => r.vendor === c.vendor && (c.per === 'total' ? windowPeriod(r.window) !== 'week' : windowPeriod(r.window) === c.per && Date.parse(r.expires_at) > now));
    const used = Math.round(mine.reduce((n, r) => n + (Number(r.points) || 0), 0) * 100) / 100;
    const ends = c.per === 'total' ? [] : mine.map(r => Date.parse(r.expires_at)).filter(Number.isFinite);
    const pct = used / c.pt;
    return { vendor: c.vendor, per: c.per, pt: c.pt, cap: c.pt, used, pct: Math.round(pct * 1000) / 10, over: used >= c.pt, warn: pct >= BUDGET_WARN, resets_at: ends.length ? new Date(Math.min(...ends)).toISOString() : null };
  });
}

/**
 * Which of `vendors` a goal's new tasks may go to under its point caps (`use` from pointsUse). Returns { room:
 * [vendors], capped: {vendor: 'rate'|'total'}, resumeAt } (resumeAt: the earliest a rate-capped vendor's caps all
 * reset, ISO or null). A vendor with no caps always has room.
 */
export function pointsRoom(use, vendors) {
  const room = [], capped = {}, free = [];
  for (const v of vendors) {
    const over = use.filter(u => u.vendor === v && u.over);
    if (!over.length) { room.push(v); continue; }
    capped[v] = over.some(u => u.per === 'total') ? 'total' : 'rate';
    if (capped[v] === 'rate' && over.every(u => u.resets_at)) free.push(Math.max(...over.map(u => Date.parse(u.resets_at))));
  }
  return { room, capped, resumeAt: free.length ? new Date(Math.min(...free)).toISOString() : null };
}

/** "claude 12/30pt per 5h" (one cap). */
export const capText = (u) => `${u.vendor} ${Math.round(u.used * 10) / 10}/${u.pt}pt ${u.per === 'total' ? 'total' : `per ${u.per}`}`;

/**
 * The next step of a bisect over the goal's squash commits (in base order), the tip of base known to fail.
 * `results`: sha → 'pass' | 'fail'. Assumes base before the first goal commit passed. Returns { test: sha } or
 * { culprit: sha | null } (null: every goal commit passes, so the failure came from elsewhere).
 */
export function bisectNext(commits, results) {
  let good = -1, bad = commits.length;
  commits.forEach((c, i) => { if (results[c] === 'pass' && i > good) good = i; });
  commits.forEach((c, i) => { if (results[c] === 'fail' && i < bad && i > good) bad = i; });
  if (bad - good <= 1) return { culprit: bad < commits.length ? commits[bad] : null };
  return { test: commits[Math.floor((good + bad) / 2)] };
}

/** Gap severities (PRD part 4, "Faster goal endings"): only blocking gaps send the goal back to the planner. */
export const SEVERITIES = ['blocking', 'minor'];
/** A verdict entry's severity: null when met; a stored gap without one (written before severities) is blocking. */
export const severityOf = (v) => (!v || v.met ? null : v.severity === 'minor' ? 'minor' : 'blocking');

/**
 * The final reviewer's verdict → [{id, met, severity, reason}] (severity on gaps only). `need`: the requirement ids
 * it must cover (default: every one); an incremental review needs only the previous gaps, others are optional.
 */
export function checkVerdict(input, requirements, need = null) {
  const list = Array.isArray(input) ? input : input?.requirements;
  if (!Array.isArray(list)) throw new Error('The verdict must be a JSON list [{"id": "R1", "met": true|false, "severity": "blocking"|"minor", "reason": "…"}] (or {"requirements": [...]})');
  const ids = new Set(requirements.map(r => r.id));
  const out = [];
  for (const [i, v] of list.entries()) {
    if (!v || typeof v !== 'object' || !ids.has(v.id)) throw new Error(`Verdict ${i + 1}: "id" must be one of ${[...ids].join(', ')}`);
    if (typeof v.met !== 'boolean') throw new Error(`Verdict ${v.id}: "met" must be true or false`);
    if (!v.met && (typeof v.reason !== 'string' || !v.reason.trim())) throw new Error(`Verdict ${v.id}: a gap needs a "reason"`);
    if (!v.met && !SEVERITIES.includes(v.severity)) throw new Error(`Verdict ${v.id}: a gap needs a "severity": "blocking" (a requirement not met, a regression, data loss, a security problem) or "minor" (an unlikely edge case, polish, a legacy-data corner case, a missing extra test)`);
    if (out.some(x => x.id === v.id)) throw new Error(`Verdict ${v.id}: given twice`);
    out.push({ id: v.id, met: v.met, ...(v.met ? {} : { severity: v.severity }), reason: String(v.reason || '').trim().slice(0, 1000) });
  }
  const missing = [...(need || ids)].filter(id => ids.has(id) && !out.some(x => x.id === id));
  if (missing.length) throw new Error(`The verdict misses ${missing.join(', ')}: give one ${need ? 'for each gap of the previous review' : 'per requirement'}`);
  return out;
}

/** An incremental verdict laid over the previous one: listed requirements take the new entry, the rest keep theirs. */
export function mergeVerdict(prev, list, requirements) {
  const byId = new Map([...(prev || []), ...list].map(v => [v.id, v]));
  return requirements.map(r => byId.get(r.id)).filter(Boolean);
}

/**
 * Minor gaps carried to the goal's end, [{id, reason}]: this verdict's minor gaps replace or add to the carried ones;
 * a requirement it marks met or blocking drops its carried one.
 */
export function carryMinor(carried, list) {
  const out = new Map((carried || []).map(m => [m.id, m]));
  for (const v of list) {
    if (severityOf(v) === 'minor') out.set(v.id, { id: v.id, reason: v.reason });
    else out.delete(v.id);
  }
  return [...out.values()];
}

/**
 * Whether an amendment answering a final review is a small fix: every new or changed task has a cost estimate
 * (`est` from estimatePlan) and the total is under `maxUsd`. No new task (a retry, a detach) is small too.
 */
export const smallFix = (est, maxUsd) => !est.unknown.length && est.usd < maxUsd;
/** The estimated 5h points of every vendor together. */
export const fiveHourPoints = (points) => round2(Object.values(points.vendors).reduce((n, v) => n + (v['5h'] || 0), 0));
/** smallFix for a goal with a points budget: every task has a 5h estimate and their sum is under `maxPoints`. */
export const smallFixPoints = (points, maxPoints) => Boolean(points) && !points.missing['5h'].length && fiveHourPoints(points) < maxPoints;

/** The brief of a done goal's follow-up task: its minor gaps. */
export function followupBrief(goal, gaps) {
  return `# Follow-ups of goal ${goal.id}: ${goal.title}

Goal ${goal.id} is done: every requirement is met. Its final review left these minor gaps (edge cases, polish, missing extra tests). Close them with small, safe changes; skip one only if closing it would be risky, and say why in your report.

${gaps.map(x => `- ${x.id}: ${x.reason}`).join('\n')}

## The goal's spec

${String(goal.spec || '').trim().slice(0, 20000)}`;
}

/**
 * Whether a task's checks prove its change, from the gate's two runs: `head` and `start` are { status, passed,
 * failed } of the check run on the head and on the start point. Returns null (it proves the change) or why not.
 */
export function checksProveNothing(head, start, junit = true) {
  if (!head || !start) return null;
  if (junit && head.status === 'pass' && (Number(head.passed) || 0) + (Number(head.failed) || 0) === 0) return 'they ran zero tests';
  if (start.status === 'pass') return 'they pass on the start point too';
  return null;
}

/** A budget's use in one line: "$1.20 of $5.00 (24%)", "120k of 1.0M tokens (12%)", or one part per point cap. */
export function budgetLine(b) {
  if (b.unit === 'points') return b.caps.map(u => `${capText(u)} (${u.pct}%${u.resets_at ? `, resets ${u.resets_at.slice(0, 16).replace('T', ' ')} UTC` : ''})`).join('; ');
  return b.unit === 'usd' ? `$${b.used.toFixed(2)} of $${b.cap.toFixed(2)} (${b.pct}%)` : `${kfmt(b.used)} of ${kfmt(b.cap)} tokens (${b.pct}%)`;
}

/**
 * What a fresh planner starts from when the old one's prompt cache has gone cold: the spec, requirements, the plan
 * with each task's state and PR, amendments, its own notes and what woke it. Markdown, capped.
 */
export function plannerDigest({ goal, requirements = [], tasks = [], notes = '', event = '', budget = null, estimate = '', finalFailure = null }) {
  const lines = [`# Goal ${goal.id}: state of play (written by Hauptling)`, '', `State: ${goal.state}${goal.reason ? ` (${goal.reason})` : ''}. Amendments used: ${goal.amendments}/${goal.amend_limit}.${budget ? ` Budget: ${budgetLine(budget)}.` : ''}${estimate ? ` Last plan ${estimate}.` : ''}`];
  if (requirements.length) lines.push('', '## Requirements', ...requirements.map(r => `- ${r.id}: ${r.text}`));
  if (tasks.length) {
    lines.push('', '## Tasks');
    for (const t of tasks) lines.push(`- ${t.name}: ${t.state || 'not started'}${t.agent ? ` (${t.agent})` : ''}${t.dependsOn?.length ? `, after ${t.dependsOn.join(', ')}` : ''}${t.pr ? `, ${t.pr}` : ''}${t.covers?.length ? `, covers ${t.covers.join(', ')}` : ''}${t.retries ? `, retried ${t.retries}×` : ''}${t.report ? `\n  report: ${t.report.slice(0, 300)}` : ''}${t.failure ? `\n  last failure (digest): ${t.failure.replace(/\n/g, '\n    ')}` : ''}`);
  }
  if (finalFailure) lines.push('', '## Last final gate failure (digest)', '', finalFailure);
  if (notes.trim()) lines.push('', '## Your notes from before (.hauptling/notes.md)', '', notes.trim().slice(0, 6000));
  if (event) lines.push('', '## Why you were started', '', event);
  return lines.join('\n').slice(0, 16000);
}

// ---------- goal engine (PRD "Deepen core, part 2" → "Goal engine and event reactors") ----------

const json = (text, fallback) => { try { return JSON.parse(text ?? 'null') ?? fallback; } catch { return fallback; } };
/** Blocks that hold a goal's new starts. */
const HOLDING = ['budget', 'points'];
/** Events the engine itself sent, or that need nothing from it (a lost dependency is handled where the task was lost). */
const ENGINE_KINDS = new Set([
  'dep-lost',
  'plan-cancelled',
  'plan-ready',
  'plan-started',
  'planner-fresh',
]);
const NOTES_MAX = 16384;
const NOTES_TRUNC = '\n… (truncated)';
const capNotes = (text) => {
  const s = typeof text === 'string' ? text.trimEnd() : '';
  if (!s.trim()) return '';
  return s.length <= NOTES_MAX ? s : `${s.slice(0, NOTES_MAX - NOTES_TRUNC.length).trimEnd()}${NOTES_TRUNC}`;
};
const defaultClock = (ms) => {
  const t = new Date(ms);
  const hm = t.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return t.toDateString() === new Date().toDateString() ? hm : `${t.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} ${hm}`;
};
const defaultFactsSection = (ctx) => (ctx?.facts ? ctx.facts.replace(/^# /, '') : `Not ready when this was written (${ctx?.factsLate ? 'still running' : 'they run as your session starts'}): \`hauptling review facts\` waits for them. Read the diff meanwhile.`);
const defaultCountsLine = (n) => [`${n.ok} ok`, `${n.failed} failed`, n.look ? `${n.look} need a look` : null, n.pending ? `${n.pending} not attempted` : null].filter(Boolean).join(', ');
const impliedVendor = (cfg, model) => {
  const has = enabledVendors(cfg).filter(v => cfg.vendors[v].models.some(m => m.id === model || m.model === model));
  return has.length === 1 ? has[0] : null;
};

/**
 * The goal engine: owns the `goals` and `goal_points` tables, event reactions (`onEvent`/`react`), plan submission
 * (`submit`), final review verdicts (`verdict`), periodic budget checks (`tick`), and user/planner goal verbs.
 * Core supplies spawn, cleanup, mail, emit, plans, tests, and git/GitHub hooks through `ctx`.
 */
export function createGoalEngine(ctx) {
  const {
    db,
    bus = new EventEmitter(),
    log = () => {},
    satellite = null,
    publicUrl = '',
    cfg = () => ({ smallFixUsd: 0.2, smallFixPoints: 2 }),
    models,
    agents,
    agentRow = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id),
    delegatorRow = (id) => db.prepare('SELECT * FROM delegators WHERE id = ?').get(id),
    checkHost = () => {},
    rankVendors = (opts) => balanceRank({ settings: cfg(), readings: [], now: Date.now(), tieOrder: vendorsAfter(opts.cfg || models(), kvGet(db, 'rr_vendor')), ...opts }),
    spawn,
    respawn,
    cleanup,
    rework,
    startQueued = async () => {},
    mail,
    answerAsk,
    questionAnswered = () => {},
    emit = () => null,
    toast = () => false,
    readNotes = async () => '',
    rulesOn = (d) => delegatorRow(d)?.rules !== 0,
    factsSection = defaultFactsSection,
    github = {},
    tests,
    baseHead,
    digestFailure = () => {},
    dropDigest = () => {},
    clock = defaultClock,
    later = (what, fn) => Promise.resolve().then(fn).catch(e => log(`${what}: ${e.message}`)),
    plans: rawPlans = {},
  } = ctx;

  const plans = {
    row: (id) => db.prepare('SELECT * FROM plans WHERE id = ?').get(id),
    tasks: (p) => JSON.parse(p.tasks),
    reqs: (p) => { try { return JSON.parse(p?.requirements || '[]') || []; } catch { return []; } },
    taskAgent: (plan, task) => db.prepare("SELECT * FROM agents WHERE plan = ? AND task = ? AND role = 'impl' ORDER BY rowid DESC LIMIT 1").get(plan, task),
    taskSpec: (p, name) => (p ? JSON.parse(p.tasks).find(t => t.name === name) || null : null),
    mayOverlap: () => false,
    mapStarted: () => false,
    mapOfBatch: () => null,
    mapBatches: () => null,
    mapShow: () => null,
    countsLine: defaultCountsLine,
    flagged: (row) => ({ ...row, is: A.flags(row.agent ? agentRow(row.agent) : null) }),
    review: () => null,
    followupOf: () => null,
    spawnFollowup: async () => null,
    ...rawPlans,
  };

  const maxFixUsd = () => cfg().smallFixUsd;
  const maxFixPoints = () => cfg().smallFixPoints;

  // ---------- store & reads ----------
  const goalRow = (id) => db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
  const mustGoal = (id) => {
    const g = goalRow(String(id || ''));
    if (g) return g;
    const act = db.prepare("SELECT id FROM goals WHERE state NOT IN ('done', 'killed') ORDER BY created_at").all();
    if (!id && act.length === 1) return goalRow(act[0].id);
    throw new Error(id ? `No goal ${id}` : act.length ? `Several goals are live: ${act.map(x => x.id).join(', ')}; name one` : 'No live goal');
  };
  const goalOf = (d) => (d && delegatorRow(d)?.kind === 'goal' ? goalRow(d) : null);
  const ofPlan = (planId) => db.prepare('SELECT * FROM goals WHERE plan = ?').get(planId) ?? null;
  function goalSet(id, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE goals SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...keys.map(k => (fields[k] != null && typeof fields[k] === 'object' ? JSON.stringify(fields[k]) : fields[k])), now(), id);
    bus.emit('goals');
    return goalRow(id);
  }
  const goalAgents = (g) => db.prepare('SELECT * FROM agents WHERE delegator = ? ORDER BY created_at').all(g.id);
  /** Every worker of the goal counts: planner, implementers, test writers, reviewers, fix tasks, final reviewer. */
  function goalSpend(g) {
    const sum = { usd: 0, tokens: 0, priced: true };
    for (const a of goalAgents(g)) {
      const s = agentSpend(json(a.usage, null));
      sum.usd += s.usd; sum.tokens += s.tokens; sum.priced &&= s.priced;
    }
    sum.usd = Math.round(sum.usd * 10000) / 10000;
    return sum;
  }
  const goalPointRows = (g) => db.prepare('SELECT vendor, window, points, expires_at FROM goal_points WHERE goal = ?').all(g.id);
  const goalBudget = (g) => budgetUse(g, goalSpend(g), pointCaps(g) ? goalPointRows(g) : []);
  /**
   * Point caps: the enabled vendors a goal's new tasks may start on now, { room, capped, resumeAt, use } (null: no
   * point caps, or a person drives it).
   */
  function goalRoom(g) {
    const caps = pointCaps(g);
    if (!caps || g.state === 'adopted') return null;
    const use = pointsUse(caps, goalPointRows(g));
    return { ...pointsRoom(use, enabledVendors(models())), use };
  }
  const roomFor = (d) => goalRoom(goalOf(d));
  /** A queued agent whose goal has spent its points on the agent's vendor (`room`: its goal's goalRoom). */
  const pointsCapped = (a, room = roomFor(a.delegator)) => Boolean(room) && a.vendor !== 'local' && !room.room.includes(a.vendor);
  const blocksOf = (g) => json(g.blocks, []);

  /**
   * Opens a block (banner, toast; a comment on the goal's issue). One per kind and agent. `pause`: it clears by
   * itself (point caps until a window resets): a `goal-paused` event only, no toast or comment.
   */
  function goalBlock(g, kind, text, agent = null, { pause = false } = {}) {
    g = goalRow(g.id);
    const list = blocksOf(g);
    if (list.some(b => b.kind === kind && (b.agent || null) === agent)) return;
    goalSet(g.id, { blocks: [...list, { kind, text: String(text).slice(0, 400), agent, at: now(), ...(pause ? { pause: true } : {}) }] });
    if (pause) return emit(g.id, agent, 'goal-paused', `goal ${g.id} paused (${kind}): ${text}`, now(), { goal: g.id, block: kind });
    emit(g.id, agent, 'goal-blocked', `goal ${g.id} blocked (${kind}): ${text}`, now(), { goal: g.id, block: kind });
    toast(agent, { title: `Goal ${g.id} needs you`, body: String(text).slice(0, 300), choices: [], links: null, dashboard: `${publicUrl}/` });
    goalIssueComment(g, `**Hauptling: goal blocked (${kind})**\n\n${text}`);
  }
  function goalUnblock(g, kind, agent) {
    g = goalRow(g.id);
    const list = blocksOf(g);
    const left = list.filter(b => !(b.kind === kind && (agent === undefined || (b.agent || null) === agent)));
    if (left.length !== list.length) goalSet(g.id, { blocks: left });
    if (kind === 'points' && left.length !== list.length) emit(g.id, null, 'goal-resumed', `goal ${g.id} resumed: a vendor has room under its point caps again`, now(), { goal: g.id });
    if (HOLDING.includes(kind) && left.length !== list.length) later(`goal ${g.id}: start`, () => startQueued(g.id));
  }
  function goalIssueComment(g, body) {
    const slug = githubSlug(g.repo);
    if (!g.issue || !slug || !github.issueComment) return;
    Promise.resolve(github.issueComment(slug, g.issue, body.slice(0, 60000))).catch(e => log(`goal ${g.id}: issue comment: ${e.message}`));
  }
  /** startQueued holds a goal's queue: killed, done, paused, out of budget or points (not while a person drives it). */
  function holds(d) {
    const g = goalOf(d);
    if (!g) return false;
    if (g.state === 'done') return !json(g.review, null)?.followup?.budget; // its follow-up task may run
    if (g.state === 'killed') return true;
    if (g.state === 'adopted') return false;
    return Boolean(g.paused) || blocksOf(g).some(b => HOLDING.includes(b.kind));
  }
  /** Why a queued agent is held by its goal (holding block or point cap), or null. */
  function blockerNote(a) {
    const g = goalOf(a.delegator);
    if (!g) return null;
    const hold = blocksOf(g).find(b => HOLDING.includes(b.kind));
    if (hold) return `waiting: goal ${g.id} is ${hold.pause ? 'paused' : 'blocked'} (${hold.kind})`;
    const room = goalRoom(g);
    if (pointsCapped(a, room)) return `waiting: goal ${g.id} is at its ${a.vendor} point cap (${room.use.filter(u => u.vendor === a.vendor && u.over).map(capText).join(', ')})${a.role === 'plan' ? '; the planner stays on Claude' : '; it moves when another vendor with room has a free slot'}`;
    return null;
  }
  /** Records a usage-window point charge against a goal (returns goal id when charged, else null). */
  function recordPoint(delegator, { vendor, window: win, signin, period, points }) {
    const g = goalOf(delegator);
    if (!g || !(points > 0)) return null;
    db.prepare(`INSERT INTO goal_points (goal, vendor, window, signin, expires_at, points, at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (goal, vendor, window, signin, expires_at) DO UPDATE SET points = points + excluded.points, at = excluded.at`).run(g.id, vendor, win, signin, period, points, now());
    return g.id;
  }
  /** Vendors with a model whose price models.json doesn't know: a `$` budget can't count them. */
  const unpricedVendors = () => { const m = models(); return enabledVendors(m).filter(v => m.vendors[v].models.some(x => x.usd_in == null || x.usd_out == null)); };
  /** The planner's model: `--planner-model`, else Claude's top tier. */
  function plannerModel(m, want) {
    if (isDisabled(m, 'claude')) throw new Error('The planner runs on Claude, which is disabled: `hauptling vendor enable claude`');
    if (want) return findModel(m, 'claude', want);
    const list = m.vendors.claude?.models || [];
    if (!list.length) throw new Error('models.json has no Claude models for the planner');
    const top = Math.max(...list.map(x => x.tier));
    return list.find(x => x.tier === top);
  }

  // ---------- start, planner & verifier briefs, notes ----------
  /** `hauptling goal start`: the goal's delegator, its row, and its planner. */
  async function start({ spec, issue, repo, base = '', title, max = 3, approvePlan = false, approveAmendments = false, budget = null, plannerModel: want = null }) {
    if (satellite) throw new Error('This broker is a satellite: start goals on the hub');
    if (!repo) throw new Error('--repo is required (GitHub owner/name or URL, or a local path)');
    checkHost('hub', repo);
    const slug = githubSlug(repo);
    if (issue != null) {
      if (!slug) throw new Error('--issue needs a GitHub repo');
      const n = Number(issue);
      if (!Number.isInteger(n) || n <= 0) throw new Error('--issue takes an issue number');
      const it = await github.issueView(slug, n);
      spec = `# ${it.title}\n\n${it.body || ''}`.trim();
      title ||= it.title;
      issue = n;
    } else issue = null;
    if (!spec || !String(spec).trim()) throw new Error('A goal needs --spec FILE or --issue N');
    spec = String(spec).slice(0, 60000);
    const b = parseBudget(budget, Object.keys(models().vendors));
    if (b?.usd) {
      const unpriced = unpricedVendors();
      if (unpriced.length) throw new Error(`A dollar budget can't count ${unpriced.join(', ')}: models.json has no prices for some of its models. Give the budget in tokens ("5M"), or \`hauptling vendor disable ${unpriced[0]}\``);
    }
    if (!(Number.isInteger(Number(max)) && Number(max) >= 1 && Number(max) <= 20)) throw new Error('--max must be 1–20');
    const m = models();
    const pm = plannerModel(m, want);
    const id = `g_${hex(3)}`;
    title = String(title || spec.match(/^#+\s*(.+)$/m)?.[1] || spec.trim().split('\n')[0]).slice(0, 100);
    tx(db, () => {
      db.prepare("INSERT INTO delegators (id, cli, repo, max_agents, gate, automerge, created_at, host, review, review_order, fix_rounds, rules, kind) VALUES (?, NULL, ?, ?, 1, 1, ?, 'hub', 1, 'after-gate', 3, 1, 'goal')").run(id, repo, Number(max), now());
      db.prepare('INSERT INTO goals (id, title, repo, base, spec, issue, state, approve_plan, approve_amend, budget_usd, budget_tokens, budget_points, planner_model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, title, repo, base || '', spec, issue, 'planning', approvePlan ? 1 : 0, approveAmendments ? 1 : 0, b?.usd ?? null, b?.tokens ?? null, b?.points ? JSON.stringify(b.points) : null, pm.id, now(), now());
    });
    const p = spawnPlanner(goalRow(id));
    emit(id, null, 'goal-started', `goal ${id} (${title}) on ${repo}: planner ${p.id} (claude ${p.model}) reads the spec${approvePlan ? '; its plan waits for your approval' : ''}${approveAmendments ? '; its amendments wait for your approval' : ''}${b ? `; budget ${budgetText(goalRow(id))}` : ''}`, now(), { goal: id });
    await startQueued(id);
    return { goal: id, title, planner: p.id, model: p.model, state: 'planning' };
  }

  /** A planner row, queued ahead of the goal's tasks. `digest`: a fresh planner's start (the old one's cache went cold). */
  function spawnPlanner(g, { digest = null } = {}) {
    const m = models();
    const entry = plannerModel(m, g.planner_model);
    const id = `claude_${sanitizeModel(entry.id)}_${hex(3).slice(0, 5)}`;
    const front = db.prepare('SELECT COALESCE(MIN(priority), 1) - 1 n FROM agents WHERE delegator = ?').get(g.id).n;
    agents.create({ id, delegator: g.id, vendor: 'claude', model: entry.id, repo: g.repo, base: g.base || '', brief: g.spec, title: `Plan: ${g.title}`.slice(0, 72), role: 'plan', effort: effortFor(m, 'claude', entry), want_host: 'hub', priority: front });
    if (digest) kvSet(db, `planner-digest:${id}`, digest);
    goalSet(g.id, { planner: id });
    return { id, model: entry.id };
  }

  /** The planner's brief: what it is for, its verbs, the spec (and a fresh planner's digest). */
  function plannerBrief(a) {
    const g = goalRow(a.delegator);
    const digest = kvGet(db, `planner-digest:${a.id}`);
    return `# Planner for goal ${g.id}: ${g.title}

You plan and steer an unattended goal: the spec below becomes merged PRs, written by other workers. You don't write the code: don't edit tracked files, commit or push. Your clone is a read-only checkout of ${g.base || 'the base branch'}, moved to its latest commit whenever you are woken; read the code there.

1. Read the spec and the code. Number the spec's requirements R1…Rn, each one checkable.
2. Write the plan as JSON to .hauptling/plan.json: {"title": "…", "requirements": [{"id": "R1", "text": "…"}], "tasks": [ … ]}. Per task:
   - "name" (letters, digits, - or _), "goal" (what to do), "acceptance" (how to tell it is done), "notes" (optional),
   - "paths": the repo paths or globs it changes (tasks that may run at the same time must not share them),
   - "dependsOn": task names it builds on (it starts from their heads once they pass gate and review),
   - "covers": the requirement ids it delivers (every requirement must be covered),
   - "difficulty": easy | normal | hard (picks the model; "model" overrides),
   - "checks" (optional): up to 5 test commands, each a list of strings, that the gate runs beside the repo's tests. Each must fail on the task's start point and pass on its head, so name the tests the task adds.
   - "map" (optional), for the same change over many items (files, endpoints, records): {"items": ["…", …], "brief": "what to do to each item"}, or {"itemsFrom": ["git", "ls-files", "src/*.js"], "brief": "…"} (its output lines are the items, listed when the task starts), plus optional "batch" (items per worker; default by difficulty: easy 20, normal 10, hard 5). The task fans out into one worker task per batch, named TASK.1, TASK.2, …; tasks depending on it start once every batch merged. Each batch gets the task's paths and checks, so checks must pass per batch. For a change a script can make with no judgment (a rename, a codemod, a generated file per item), {"script": "export default async function ({ map, sh, items }) { … }"} instead of "brief" runs it as a Flow with no model and no tokens (\`hauptling flow help\` shows the API; "items"/"itemsFrom" arrive as \`items\`): on a sample of 5 items first, then on all; its changes become the task's PR. A sample that isn't clean comes back to you: fix the script and resubmit it alone with \`hauptling goal map-script TASK FILE\`. Items a script map or a batch leaves (failed, need a look) go to one follow-up worker on the same task by rule; you hear only if that follow-up is lost twice. Dependents get the map's digest at .hauptling/maps/TASK/digest.txt. A script map costs no tokens; an item map is estimated per batch.
3. Submit it: \`hauptling goal submit .hauptling/plan.json\`. Problems come back at once: fix the file and submit again.${g.approve_plan ? ' The user approves the plan before it starts (you may get a revision request by mail).' : ''}${g.approve_amend ? ' Amendments wait for the user\'s approval before they apply, unless small (you may get a revision request by mail).' : ''}
4. Write .hauptling/notes.md: what you decided and why, for a planner that may take over from you later. Then end your turn.

You are woken by mail when the goal needs judgment: a worker's question, a task stuck or lost twice, a review that won't approve, a partial report, the final review's gaps. \`hauptling goal status\` shows the whole state. Act, update notes.md, end your turn. Your verbs (this goal's tasks only):
- \`hauptling goal mail TASK "text"\` tells a task's worker something (it answers its question; at most 300 characters, longer is refused).
- \`hauptling goal retry TASK [--model M] [--brief FILE]\` redoes a lost task (at most ${g.retry_limit} retries per task); \`hauptling goal detach TASK\` lets it go on without its dependencies; \`hauptling goal cancel-task TASK\` drops an unstarted task.
- \`hauptling goal submit FILE\` with the whole changed plan is an amendment (${g.amend_limit} per goal): keep the names of tasks that started; new and unstarted tasks take the new version.
You can't merge, kill running work or change settings. Blocked on something only the user can decide: \`hauptling ask "…" --choice "A" --choice "B"\`, then end your turn.

## Spec

${g.spec.trim()}${digest ? `\n\n---\n\n${digest}` : ''}

---
Hauptling worker notes: you are ${a.id}, the planner of goal ${g.id}. Work only in this clone; write only under .hauptling/.`;
  }

  /** The final reviewer's range (short shas): the previous final review's head..this one's (incremental), else the goal's commits. */
  function verifyRange(gOrId) {
    const g = typeof gOrId === 'string' ? goalRow(gOrId) : gOrId;
    const fin = json(g?.final, {});
    const inc = fin.incremental;
    if (inc?.from) { const to = inc.to || fin.sha; return to ? { range: `${inc.from.slice(0, 12)}..${to.slice(0, 12)}`, sha: to } : null; }
    const c = fin.commits || [];
    return c.length ? { range: `${c[0].slice(0, 12)}^..${c.at(-1).slice(0, 12)}`, sha: c.at(-1), commits: c } : null;
  }

  /** The final reviewer's brief: the requirements, and the goal's own squash commits on base (incremental: the previous gaps and the diff since). */
  function verifierBrief(a) {
    const g = goalRow(a.delegator);
    const reqs = json(g.requirements, []);
    const fin = json(g.final, {});
    const commits = fin.commits || [];
    const inc = fin.incremental;
    const severity = `Give each gap a "severity":
- "blocking": a requirement not met, a regression, data loss, a security problem. E.g. the endpoint the spec asks for is missing; an existing command now crashes; a migration drops rows; a token is logged.
- "minor": an edge case unlikely in practice, polish, a legacy-data corner case, a missing extra test. E.g. a message is worded oddly; a record written by a version two releases old isn't migrated; a branch has no test of its own.
Only blocking gaps send the goal back for another round; minor ones go to one follow-up task after the goal is done.`;
    const ending = `then run \`hauptling goal verdict --file .hauptling/verdict.json\` and end your turn. A gap needs a reason the planner can act on.`;
    const footer = `---
Hauptling worker notes: you are ${a.id}, the final reviewer of goal ${g.id}. Work only in this clone.`;
    // The review facts and the diff, up front (PRD "Fewer, smaller turns" item 1); without them, the commands.
    const extra = (cmd) => (a.ctx ? `
## Review facts

${factsSection(a.ctx)}

## The change (\`${cmd}\`)

${a.ctx.diff || `Not included: run \`${cmd.replace(/^git diff /, 'git diff --stat ')}\`, then the hunks you need.`}
` : '');
    if (inc) {
      const from = inc.from.slice(0, 12), to = (inc.to || 'HEAD').slice(0, 12);
      const byId = new Map(reqs.map(r => [r.id, r.text]));
      return `# Final review of goal ${g.id}: ${g.title} (incremental)

The previous final review of this goal found the gaps below, and a small amendment answered them. Its tasks have merged and the full test suite passes on ${g.base}. Your clone is at the latest ${g.base}. Don't edit, commit or push.

Check only two things: that each gap below is closed, and that the change since that review breaks nothing. The change: \`git diff ${from}..${to}\` (commits: \`git log --oneline ${from}..${to}\`). Don't re-check the other requirements: the previous review found them met.

## Gaps of the previous review

${inc.gaps.map(x => `- ${x.id}${byId.has(x.id) ? ` (${byId.get(x.id)})` : ''}: ${x.reason}`).join('\n')}

Write your verdict as JSON to .hauptling/verdict.json: one entry per gap above, [{"id": "${inc.gaps[0]?.id || 'R1'}", "met": true, "reason": "…"}] or [{"id": "…", "met": false, "severity": "blocking", "reason": "what is still missing or wrong"}]. Add an entry for another requirement only if the change breaks it. ${ending}

${severity}

${BATCH_RULES}

## All requirements, for reference

${reqs.map(r => `- ${r.id}: ${r.text}`).join('\n')}
${extra(`git diff ${from}..${to}`)}
${footer}`;
    }
    const range = verifyRange(g);
    const rangeText = commits.length ? `The goal's commits on ${g.base}, oldest first: ${commits.map(c => c.slice(0, 12)).join(', ')}. ${a.ctx?.mixed ? `Other commits sit between them on ${g.base} (${a.ctx.mixed}), so the diff below holds those too: \`git show\` each goal commit to tell them apart.` : a.ctx ? 'The diff below is all of them.' : `If \`git log --oneline ${commits[0].slice(0, 12)}^..HEAD\` shows only them, read them as one diff (\`git diff ${commits[0].slice(0, 12)}^..${commits.at(-1).slice(0, 12)}\`); otherwise read each with \`git show\`.`}` : 'The goal\'s commits are on the base branch; `git log` shows them.';
    return `# Final review of goal ${g.id}: ${g.title}

Every task of this goal has merged and the full test suite passes on ${g.base}. Your clone is at the latest ${g.base}. Judge, for each requirement below, whether the code now meets it. Don't edit, commit or push.
${rangeText}

Write your verdict as JSON to .hauptling/verdict.json: [{"id": "R1", "met": true, "reason": "…"}, {"id": "R2", "met": false, "severity": "blocking", "reason": "what is missing or wrong"}], one entry per requirement, ${ending}

${severity}

## Requirements

${reqs.map(r => `- ${r.id}: ${r.text}`).join('\n')}

## Spec

${g.spec.trim()}

${BATCH_RULES}
${extra(range ? `git diff ${range.range}` : 'git log')}
${footer}`;
  }

  const lastSeen = (a) => Math.max(Date.parse(db.prepare('SELECT seen_at FROM identities WHERE identity = ?').get(a.id)?.seen_at) || 0, Date.parse(a.last_activity_at) || 0);
  /** Copies a planner's `.hauptling/notes.md` onto its goal (capped at 16 KiB); empty/missing never erases stored notes. */
  async function saveNotes(p) {
    if (!p || p.role !== 'plan') return '';
    const g = goalRow(p.delegator);
    if (!g) return '';
    const text = capNotes(await readNotes(p));
    if (!text) return g.notes || '';
    if (text !== g.notes) goalSet(g.id, { notes: text, notes_at: now(), notes_by: p.id });
    return text;
  }
  /** The digest a fresh planner starts from. */
  function goalDigest(g, notes, event) {
    const p = g.plan && plans.row(g.plan);
    const retries = json(g.retries, {});
    const tasks = p ? plans.tasks(p).map(t => {
      const a = plans.taskAgent(p.id, t.name);
      return { name: t.name, state: A.shown(a), agent: a?.id, dependsOn: t.dependsOn, pr: a?.pr_url, covers: t.covers, retries: retries[t.name] || 0, report: a?.report, failure: a && !A.merged(a) ? kvGet(db, `fail-digest:${a.id}`) : null };
    }) : [];
    return plannerDigest({ goal: g, finalFailure: kvGet(db, `fail-digest:${g.id}`), requirements: json(g.requirements, []), tasks, notes, event, budget: goalBudget(g), estimate: goalEstimate(g) });
  }

  /**
   * The planner is needed: mail it. Parked or reported within WARM_MS of its last turn, it is brought back (its session
   * resumes); colder, a fresh planner starts from the broker's digest and the old one's notes. No keep-warm turns.
   */
  async function wakePlanner(g, text) {
    g = goalRow(g.id);
    if (!engineDrives(g)) return null;
    const line = `${text}`.slice(0, MAIL_MAX - 60) + ' `hauptling goal status` shows the state.';
    const p = g.planner ? agentRow(g.planner) : null;
    if (p && (A.midTask(p) || A.starting(p) || A.queued(p))) {
      await mail('hauptling', p.id, line);
      return p.id;
    }
    if (p && (A.reported(p) || A.paused(p)) && Date.now() - lastSeen(p) < WARM_MS) {
      rework(p.id, 'the goal needs judgment');
      await mail('hauptling', p.id, line);
      later(`goal ${g.id}: planner`, () => startQueued(g.id));
      return p.id;
    }
    const notes = (p ? await saveNotes(p).catch(() => '') : '') || goalRow(g.id)?.notes || '';
    if (p && !A.ended(p)) await cleanup(p, 'closed').catch(e => log(`goal ${g.id}: closing planner ${p.id}: ${e.message}`));
    const fresh = spawnPlanner(goalRow(g.id), { digest: goalDigest(goalRow(g.id), notes, text) });
    emit(g.id, fresh.id, 'planner-fresh', `goal ${g.id}: ${p ? `planner ${p.id}'s cache went cold; ` : ''}fresh planner ${fresh.id} starts from the broker's digest`);
    await startQueued(g.id);
    return fresh.id;
  }

  /** Respawn a goal's planner or final reviewer (called from core's `respawn`). */
  async function respawnGoalWorker(a, { quotaVendor } = {}) {
    const g = goalRow(a.delegator);
    if (!g) throw new Error(`${a.id} has no goal`);
    if (!A.ended(agentRow(a.id))) await cleanup(agentRow(a.id), 'closed');
    if (a.role === 'verify') { await goalVerify(g, quotaVendor); return { id: json(goalRow(g.id).final, {}).verifier }; }
    const r = spawnPlanner(g);
    await startQueued(g.id);
    return r;
  }

  // ---------- estimates & overlaps ----------
  const historyRow = (r) => { const s = agentSpend(json(r.usage, null)); return { vendor: r.vendor, model: r.model, difficulty: r.difficulty, usd: s.usd || null, tokens: s.tokens || null, p5: r.points_5h, pw: r.points_week }; };
  /** Known spend and window points per model and difficulty from past implementers (for estimates). */
  function spendHistory() {
    return db.prepare(`SELECT vendor, model, difficulty, usage, points_5h, points_week FROM agents WHERE role = 'impl' AND ${A.sql.merged()} AND usage IS NOT NULL ORDER BY updated_at DESC LIMIT 500`).all().map(historyRow);
  }
  /** Each vendor's measured window points per $, from any worker with both. */
  const pointsPerUsd = () => pointRates(db.prepare('SELECT vendor, model, difficulty, usage, points_5h, points_week FROM agents WHERE usage IS NOT NULL AND (points_5h IS NOT NULL OR points_week IS NOT NULL) ORDER BY updated_at DESC LIMIT 500').all().map(historyRow));
  /**
   * The vendor and model each task of a goal would start on, as spawn picks them; a task naming neither is ranked by
   * headroom over the vendors the goal's point caps leave room on (without advancing the rotation).
   */
  function taskTargets(g, tasks) {
    const m = models();
    const room = goalRoom(g)?.room;
    let last = kvGet(db, 'rr_vendor');
    return new Map(tasks.map(t => {
      const mode = t.mode || (t.difficulty ? 'rule' : 'suggest');
      const difficulty = t.difficulty || 'normal';
      const model = (v) => { try { return (t.model ? findModel(m, v, t.model) : pick(m, v, mode, difficulty, t.allowTier)).id; } catch { return null; } };
      let vendor = t.vendor || (t.model && impliedVendor(m, t.model));
      let chosenModel = vendor ? model(vendor) : null;
      const modelTier = !t.vendor && t.model && chosenModel && hasVendorPrefer(m) ? findModel(m, vendor, chosenModel).tier : null;
      if (modelTier != null && !t.allowTier && modelTier > maxTier(m, vendor)) vendor = null;
      if (!vendor) {
        const tier = modelTier ?? neededTier(m, { mode, difficulty, allowTier: Boolean(t.allowTier) });
        const res = rankVendors({ cfg: m, tier, hard: difficulty === 'hard' || (tier != null && tier >= 3), mode, difficulty, allowTier: Boolean(t.allowTier), only: room || null, tieOrder: vendorsAfter(m, last) });
        const picked = res.chosen || res.ranked[0];
        vendor = picked?.vendor ?? vendorsAfter(m, last, { tier, allowTier: t.allowTier })[0];
        chosenModel = picked?.model ?? (vendor ? model(vendor) : null);
        if (vendor) last = vendor;
      }
      return [t, vendor ? { vendor, model: chosenModel } : null];
    }));
  }
  /** A plan's new tasks estimated in $ and tokens (estimatePlan), with `points` per vendor beside them. */
  function planEstimate(g, tasks) {
    const history = spendHistory();
    const targets = taskTargets(g, tasks.filter(t => !t.map?.script));
    return { ...estimatePlan(tasks, history, undefined, plans.mapBatches), points: estimatePoints(tasks, history, pointsPerUsd(), t => targets.get(t), plans.mapBatches) };
  }
  /** The last submitted plan's estimate, worded against the goal's budget now ('' before any). */
  const goalEstimate = (g) => { const e = json(g.estimate, null); return e ? estimateText(e, g) : ''; };
  /** Other live goals' unmerged tasks whose paths may overlap this plan's: a warning, not a refusal. */
  function goalOverlaps(g, order) {
    const out = [];
    for (const o of db.prepare("SELECT * FROM goals WHERE id != ? AND repo = ? AND plan IS NOT NULL AND state NOT IN ('done', 'killed')").all(g.id, g.repo)) {
      const op = plans.row(o.plan);
      if (!op) continue;
      for (const t of plans.tasks(op)) {
        if (A.merged(plans.taskAgent(op.id, t.name))) continue;
        for (const mine of order) {
          const hit = mine.paths.find(x => t.paths.some(y => plans.mayOverlap(x, y)));
          if (hit) out.push(`${mine.name} / ${o.id}:${t.name} (${hit})`);
        }
      }
    }
    return out.slice(0, 10);
  }

  // ---------- submit plan / amendments ----------
  /** A small fix: its estimate is known and under `smallFixPoints` (a points budget), else `smallFixUsd`. */
  const isSmall = (g, est) => Boolean(est) && (pointCaps(g) ? smallFixPoints(est.points, maxFixPoints()) : smallFix(est, maxFixUsd()));
  const smallText = (g, est) => (pointCaps(g) ? `estimate ${fiveHourPoints(est.points)} 5h points, under ${maxFixPoints()}` : `estimate $${est.usd.toFixed(2)}, under $${maxFixUsd().toFixed(2)}`);
  const sameRequirements = (g, reqs) => JSON.stringify(reqs) === JSON.stringify(json(g.requirements, []));

  /** `hauptling goal submit` from the planner: the first plan, or an amendment. Errors go back to it. */
  async function submit(who, { plan: input }) {
    const r = agentRow(who.agent);
    if (r?.role !== 'plan') throw new Error('Only a goal\'s planner submits its plan; delegators use `hauptling plan submit`');
    let g = goalRow(r.delegator);
    if (!g || g.planner !== r.id) throw new Error('You are no longer this goal\'s planner. End your turn.');
    if (!engineDrives(g)) throw new Error(`Goal ${g.id} is ${g.state}: nothing to submit. End your turn.`);
    if (typeof input === 'string') { try { input = JSON.parse(input); } catch (e) { throw new Error(`The plan is not JSON: ${e.message}`); } }
    const order = plans.check(input, { requireRequirements: true });
    if (!g.base && r.base) g = goalSet(g.id, { base: r.base });
    const amend = Boolean(g.plan);
    const free = kvGet(db, `goal-free-amend:${g.id}`);
    if (amend && !free && g.amendments >= g.amend_limit) {
      goalBlock(g, 'amendments', `the planner wants a ${g.amendments + 1}th amendment; the limit is ${g.amend_limit}. Raise it (\`hauptling goal raise ${g.id} --amendments N\`), adopt the goal, or kill it.`);
      throw new Error(`Amendments are used up (${g.amend_limit}); the user decides now. End your turn.`);
    }
    // An amendment's new tasks, unstarted ones it changes and lost ones it starts again are estimated.
    const before = amend ? plans.tasks(plans.row(g.plan)) : [];
    const isNew = (t) => {
      const a = amend && plans.taskAgent(g.plan, t.name);
      return !a || A.lost(a) || (A.unstarted(a) && !a.dir && !plans.mapStarted(a) && JSON.stringify(before.find(o => o.name === t.name)) !== JSON.stringify(t));
    };
    const est = planEstimate(g, order.filter(isNew));
    const left = (() => { const b = goalBudget(g); return b && b.unit !== 'points' ? b.cap - b.used : null; })();
    const cost = g.budget_usd != null ? est.usd : est.tokens;
    if (left != null && est.known && cost > left) throw new Error(`The plan is estimated at ${g.budget_usd != null ? `$${est.usd.toFixed(2)}` : kfmt(est.tokens)} from past tasks, over the ${g.budget_usd != null ? `$${left.toFixed(2)}` : kfmt(left)} left of the budget: make it smaller, or ask the user (\`hauptling ask\`) to raise the budget.`);
    // Point caps: only `/total` refuses; rate caps are shown in the note.
    const caps = pointCaps(g);
    const tooBig = caps ? overTotal(est.points, pointsUse(caps, goalPointRows(g))) : [];
    if (tooBig.length) throw new Error(`The plan is estimated from past tasks at ${tooBig.map(x => `≈ ${x.est} ${x.vendor} points, over the ${x.left} left of its ${x.cap}pt total`).join('; ')}: make it smaller, or ask the user (\`hauptling ask\`) to raise the budget.`);
    const estNote = estimateText(est, g);
    goalSet(g.id, { estimate: { ...est, amend } });
    const overlap = goalOverlaps(g, order);
    const warn = overlap.length ? `; may overlap other goals' unmerged tasks: ${overlap.join(', ')}` : '';
    // The first plan waits on approve_plan; an amendment on approve_amend, unless it is small.
    const small = amend && g.approve_amend && isSmall(g, est) && before.every(t => order.some(n => n.name === t.name)) && sameRequirements(g, order.requirements);
    if (amend ? g.approve_amend && !small : g.approve_plan) {
      goalSet(g.id, { pending: JSON.stringify({ ...input, amend, estimate: est }), state: 'approval', prior_state: amend ? 'running' : 'planning' });
      emit(g.id, r.id, 'plan-ready', `goal ${g.id}: ${amend ? 'amended plan' : 'plan'} with ${order.length} tasks waits for your approval (${estNote}${warn}). \`hauptling goal approve ${g.id}\` or \`hauptling goal revise ${g.id} "what to change"\`.`, now(), { goal: g.id, tasks: order.length, amend, estimate: est });
      goalBlock(goalRow(g.id), 'approval', `${amend ? 'an amended plan' : 'the plan'} (${order.length} tasks, ${estNote}) waits for your approval`);
      return { status: 'approval', note: 'The plan waits for the user\'s approval. Write .hauptling/notes.md, then end your turn; a revision request would come as mail.' };
    }
    const passed = small ? `small amendment (${smallText(g, est)}): no approval needed` : '';
    const res = await applyGoalPlan(goalRow(g.id), input, { amend, note: `${estNote}${warn}${passed ? `; ${passed}` : ''}`, estimate: est });
    goalUnblock(g, 'approval'); // a small amendment supersedes one that was waiting
    return { status: amend ? 'amended' : 'started', ...res, note: `${amend ? 'Amendment applied' : 'Plan started'} (${estNote}${passed ? `; ${passed}` : ''}). Write .hauptling/notes.md, then end your turn; you are woken when the goal needs you.` };
  }

  /** A checked goal plan goes live: the first one through `plans.submit`, an amendment through `plans.amend`. */
  async function applyGoalPlan(g, input, { amend, note = '', estimate = null }) {
    const { amend: _a, estimate: _e, ...plan } = input;
    if (!amend) {
      const r = await plans.submit({ delegator: g.id, plan, requireRequirements: true });
      goalSet(g.id, { plan: r.plan, requirements: JSON.stringify(plans.check(plan, { requireRequirements: true }).requirements), state: 'running', pending: null, prior_state: null });
      emit(g.id, null, 'goal-planned', `goal ${g.id}: plan ${r.plan} started, ${r.tasks.length} tasks${note ? ` (${note})` : ''}`, now(), { goal: g.id, plan: r.plan });
      return { plan: r.plan, tasks: r.tasks.length };
    }
    const r = await plans.amend(g.plan, plan, { requireRequirements: true });
    const free = kvGet(db, `goal-free-amend:${g.id}`);
    kvDel(db, `goal-free-amend:${g.id}`);
    // Answering a final review's blocking gaps (PRD part 4, "Faster goal endings"): a small fix skips its tasks'
    // review; the next final review is incremental while every such amendment was small and only added tasks.
    const rv = json(g.review, null);
    const answers = Boolean(rv?.gaps?.length);
    const small = answers && isSmall(g, estimate);
    let review = {};
    if (answers) {
      const sameReqs = sameRequirements(g, r.requirements);
      review = { review: JSON.stringify({ ...rv, small: rv.small !== false && small && !r.replaced.length && !r.dropped.length && sameReqs }) };
      if (small) for (const name of [...r.added, ...r.replaced]) { const a = plans.taskAgent(g.plan, name); if (a && !A.ended(a)) agents.update(a.id, { review: 0 }); }
    }
    goalSet(g.id, { requirements: JSON.stringify(r.requirements), amendments: g.amendments + (free ? 0 : 1), state: 'running', pending: null, prior_state: null, final: null, ...review });
    const fix = !small ? '' : `; small fix (${smallText(g, estimate)}): no task review`;
    emit(g.id, null, 'goal-amended', `goal ${g.id}: amendment ${goalRow(g.id).amendments}/${g.amend_limit}: ${r.added.length} new, ${r.replaced.length} replaced, ${r.dropped.length} dropped${note ? ` (${note})` : ''}${fix}`, now(), { goal: g.id, ...r, requirements: undefined, small });
    if (r.allMerged) later(`goal ${g.id}: final gate`, () => goalFinalGate(goalRow(g.id)));
    return { plan: g.plan, added: r.added, replaced: r.replaced, dropped: r.dropped };
  }

  // ---------- planner & user task verbs ----------
  /** The planner's task verbs, limited to its own goal. */
  function plannerTask(who, task) {
    const r = agentRow(who.agent);
    if (r?.role !== 'plan') throw new Error('Only a goal\'s planner uses goal task verbs');
    const g = goalRow(r.delegator);
    if (!g || g.planner !== r.id) throw new Error('You are no longer this goal\'s planner. End your turn.');
    if (!g.plan) throw new Error('No plan yet: submit one first (`hauptling goal submit FILE`)');
    if (task != null && !plans.taskSpec(plans.row(g.plan), task)) throw new Error(`The plan has no task ${task}`);
    return { r, g };
  }
  const plannerPlan = (who, task) => plannerTask(who, task).g.plan;
  async function goalMail(who, { task, text }) {
    const { r, g } = plannerTask(who, task);
    const a = plans.taskAgent(g.plan, task);
    if (!a || A.ended(a)) throw new Error(`${task} has no live worker (${a?.state || 'none'})`);
    const body = bounded(text, MAIL_MAX, 'Mail');
    const open = db.prepare('SELECT id FROM asks WHERE agent = ? AND answered_at IS NULL ORDER BY id DESC LIMIT 1').get(a.id);
    if (open) return { task, agent: a.id, ...(await answerAsk({ ask: open.id, text: body.slice(0, 250) })) };
    questionAnswered(a.id); // the planner's mail answers too
    return { task, agent: a.id, sent: await mail(r.id, a.id, body) };
  }
  async function goalRetry(who, args) { return retryTask(plannerTask(who, args.task).g, args); }
  /** A task redone (planner or user); past `retry_limit` only the user may. */
  async function retryTask(g, { task, model, brief }, byUser = false) {
    const retries = json(g.retries, {});
    if (!byUser && (retries[task] || 0) >= g.retry_limit) {
      goalBlock(g, 'retries', `task ${task} was retried ${retries[task]} times (the limit); the planner wants another. Raise it (\`hauptling goal raise ${g.id} --retries N\`), adopt the goal, or kill it.`, plans.taskAgent(g.plan, task)?.id || null);
      throw new Error(`${task} was retried ${retries[task]} times, the limit: the user decides now. End your turn.`);
    }
    const res = await plans.retry({ plan: g.plan, task, model, brief });
    goalSet(g.id, { retries: { ...retries, [task]: (retries[task] || 0) + 1 } });
    return res;
  }
  async function goalCancelTask(who, args) { return cancelTask(plannerTask(who, args.task).g, args); }
  async function cancelTask(g, { task }) {
    const a = plans.taskAgent(g.plan, task);
    if (a && !A.unstarted(a) && !A.lost(a)) throw new Error(`${task} has started (${A.shown(a)}): only unstarted tasks can be cancelled`);
    if (plans.mapStarted(a)) throw new Error(`${task} has fanned out into batches: only unstarted tasks can be cancelled`);
    const p = plans.row(g.plan);
    if (plans.mapOfBatch(p, task)) throw new Error(`${task} is a batch of map task ${plans.mapOfBatch(p, task)}: it can't be cancelled on its own`);
    const deps = plans.tasks(p).filter(t => t.dependsOn.includes(task)).map(t => t.name);
    if (deps.length) throw new Error(`${deps.join(', ')} depend on ${task}: amend the plan instead`);
    const covers = plans.tasks(p).find(t => t.name === task)?.covers || [];
    const left = uncovered(plans.reqs(p), plans.tasks(p).filter(t => t.name !== task));
    if (covers.length && left.length) throw new Error(`${task} is the only task covering ${left.join(', ')}: amend the plan instead`);
    db.prepare('UPDATE plans SET tasks = ? WHERE id = ?').run(JSON.stringify(plans.tasks(p).filter(t => t.name !== task)), p.id);
    for (const x of [a, a?.depends_on && agentRow(a.depends_on)].filter(Boolean)) if (!A.ended(x)) await cleanup(x, 'killed', { resumeQueue: false });
    if (plans.tasks(plans.row(p.id)).every(t => A.merged(plans.taskAgent(p.id, t.name)))) later(`goal ${g.id}: final gate`, () => goalFinalGate(goalRow(g.id)));
    return { cancelled: task };
  }
  async function goalDetach(who, { task }) {
    const { g } = plannerTask(who, task);
    return plans.detach({ plan: g.plan, task });
  }
  /** The dashboard's task buttons (and `hauptling goal task`): the planner's verbs, by the user; a retry may pass the limit. */
  async function task({ goal, task: name, action, model }) {
    const g = mustGoal(goal);
    if (!g.plan) throw new Error(`Goal ${g.id} has no plan yet`);
    if (!plans.taskSpec(plans.row(g.plan), name)) throw new Error(`The plan has no task ${name}`);
    const before = plans.taskAgent(g.plan, name)?.id ?? null; // a retries block names the task's lost worker
    const res = action === 'retry' ? await retryTask(g, { task: name, model }, true)
      : action === 'detach' ? await plans.detach({ plan: g.plan, task: name })
        : action === 'cancel' ? await cancelTask(g, { task: name })
          : (() => { throw new Error('action is retry, detach or cancel'); })();
    if (action !== 'detach') goalUnblock(g, 'retries', before);
    emit(g.id, null, 'goal-task', `goal ${g.id}: the user ran ${action} on task ${name}`, now(), { goal: g.id, task: name, action });
    return { goal: g.id, task: name, action, ...res };
  }
  /** "Run again": a new goal with an ended one's spec, repo, base, limits and budget. */
  async function again({ goal }) {
    const g = mustGoal(goal);
    if (engineDrives(g) || g.state === 'adopted') throw new Error(`Goal ${g.id} is still ${g.state}`);
    const max = db.prepare('SELECT max_agents FROM delegators WHERE id = ?').get(g.id)?.max_agents || 3;
    const budget = budgetSpec(g);
    return start({ spec: g.spec, repo: g.repo, base: g.base, title: g.title, max, approvePlan: Boolean(g.approve_plan), approveAmendments: Boolean(g.approve_amend), budget, plannerModel: g.planner_model });
  }

  /** `hauptling goal approve`: the waiting plan or amendment goes live. */
  async function approve({ goal }) {
    const g = mustGoal(goal);
    if (g.state !== 'approval' || !g.pending) throw new Error(`Goal ${g.id} has no plan waiting for approval`);
    return { goal: g.id, approved: true, ...(await applyPending(g, 'approved')) };
  }
  async function applyPending(g, note) {
    const input = JSON.parse(g.pending);
    goalUnblock(g, 'approval');
    return applyGoalPlan(g, input, { amend: Boolean(input.amend), note, estimate: input.estimate || null });
  }
  /** `hauptling goal set`: settings of a live goal. Turning approve-amendments off applies a waiting amendment. */
  async function set({ goal, approveAmendments }) {
    const g = mustGoal(goal);
    if (['done', 'killed'].includes(g.state)) throw new Error(`Goal ${g.id} is ${g.state}`);
    if (typeof approveAmendments !== 'boolean') throw new Error('goal set: approve-amendments is on or off');
    goalSet(g.id, { approve_amend: approveAmendments ? 1 : 0 });
    emit(g.id, null, 'goal-set', `goal ${g.id}: approve amendments ${approveAmendments ? 'on' : 'off'}`, now(), { goal: g.id, approveAmendments });
    const released = !approveAmendments && g.state === 'approval' && Boolean(g.pending) && Boolean(JSON.parse(g.pending).amend);
    if (released) await applyPending(goalRow(g.id), 'released: approve-amendments off');
    return { goal: g.id, approveAmendments, released };
  }
  /** `hauptling goal revise "text"`: back to the planner, which submits again (not an amendment). */
  async function revise({ goal, text }) {
    const g = mustGoal(goal);
    if (g.state !== 'approval' || !g.pending) throw new Error(`Goal ${g.id} has no plan waiting for approval`);
    const amend = Boolean(JSON.parse(g.pending).amend);
    goalSet(g.id, { pending: null, state: g.prior_state || (amend ? 'running' : 'planning'), prior_state: null });
    goalUnblock(g, 'approval');
    if (amend) kvSet(db, `goal-free-amend:${g.id}`, '1');
    const planner = await wakePlanner(goalRow(g.id), `The user asks you to revise the ${amend ? 'amendment' : 'plan'}: ${bounded(text, 2000, 'Revision')}`.slice(0, 260) + ' Submit again.');
    return { goal: g.id, planner };
  }

  // ---------- event reactor & reaction logic ----------
  /** Every goal event, after the rules engine: routine ones are its or the rules'; judgment ones wake the planner. */
  function onEvent({ delegator, id, agent, kind, text, data, handled = false }) {
    const g = goalOf(delegator);
    if (!g || g.state === 'adopted') return;
    // Nobody `wait`s on a goal: its events are the engine's (the dashboard still shows them).
    if (id != null) db.prepare('UPDATE events SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').run(now(), id);
    if (!engineDrives(g) || handled) return;
    later(`goal ${g.id}: ${kind}`, () => react(g, agent, kind, text, data || {}));
  }

  async function react(gOrId, agent, kind, text, data = {}) {
    const g = goalRow(typeof gOrId === 'string' ? gOrId : gOrId?.id);
    if (!engineDrives(g) || kind.startsWith('goal-') || ENGINE_KINDS.has(kind)) return;
    goalBudgetCheck(g);
    const a = agent ? agentRow(agent) : null;
    const fin = json(g.final, {});
    if (kind === 'plan-done') return goalFinalGate(g);
    if (a && fin.fix === a.id) {
      if (kind === 'merged') return goalFinalGate(g);
      if (A.lostOrExitedKind(kind)) return goalFixLost(g, a, kind, text);
    }
    if (a?.role === 'plan') {
      if ((A.failedOrExitedKind(kind) || kind === 'stuck') && a.id === g.planner) {
        const n = Number(kvGet(db, `goal-planner-lost:${g.id}`) || 0);
        if (n >= 1 || kind === 'stuck') return goalBlock(g, 'planner', `the planner ${a.id} ${kind}: ${String(text).slice(0, 200)}. Look at it (\`hauptling attach ${a.id}\`), \`hauptling restart ${a.id}\` (AGENT is an agent id), adopt the goal, or kill it.`, a.id);
        kvSet(db, `goal-planner-lost:${g.id}`, String(n + 1));
        if (kind !== 'stuck' && g.state === 'planning' && !g.plan) { await cleanup(a, 'closed').catch(() => {}); return wakePlanner(goalRow(g.id), `The planner before you ${kind}: start over from the spec.`); }
      }
      return;
    }
    if (a?.role === 'verify') {
      if (A.lostOrExitedKind(kind) && fin.verifier === a.id) {
        if (fin.verifierLost) return goalBlock(g, 'verifier', `the final reviewer ${a.id} ${kind} twice: \`hauptling goal raise ${g.id}\` to try again, adopt the goal, or kill it.`, a.id);
        goalSet(g.id, { final: { ...fin, verifierLost: true } });
        return goalVerify(goalRow(g.id));
      }
      if (kind === 'stuck') return goalBlock(g, 'verifier', `the final reviewer ${a.id} is stuck: ${String(text).slice(0, 200)}`, a.id);
      return;
    }
    if (kind === 'protected') return goalBlock(g, 'protected', `${agent} passed but ${String(text).replace(/^.*its change /, '').slice(0, 200)} — \`hauptling allow ${agent}\` (or the dashboard's Allow) merges it`, agent);
    if (kind === 'failed' && (data.class === 'disk' || /no space left/i.test(text))) return goalBlock(g, 'disk', String(text).slice(0, 300), agent);
    if (a?.plan && a.role === 'impl' && A.lostOrExitedKind(kind) && a.plan === g.plan) return goalTaskLost(g, a, kind, text);
    if (a && A.lostOrExitedKind(kind) && a.role === 'tests') {
      const impl = db.prepare(`SELECT * FROM agents WHERE depends_on = ? AND ${A.sql.waiting()}`).get(a.id);
      if (impl) { await cleanup(impl, 'killed', { resumeQueue: false }).catch(() => {}); return goalTaskLost(g, agentRow(impl.id) || impl, kind, `its test writer ${a.id} ${kind}`); }
      return;
    }
    const why = {
      question: () => `${agent} (task ${a?.task || '?'}) asks: ${(data.questions || []).join(' | ') || text}. Answer with \`hauptling goal mail ${a?.task || 'TASK'} "…"\`.`,
      stuck: () => `${agent} (task ${a?.task || '?'}) may be stuck: ${String(text).slice(0, 160)}.`,
      'review-stuck': () => `${agent} (task ${a?.task || '?'}): its review still requests changes after the fix rounds. Mail it what to do, or amend.`,
      report: () => (data.status === 'partial' ? `${agent} (task ${a?.task || '?'}) reported partial work: ${String(a?.report || text).slice(0, 160)}. Mail it what to finish, or amend.` : null),
      'gate-error': () => `${agent}: ${String(text).slice(0, 180)}`,
      escalated: () => (data.failed ? `${agent} (task ${a?.task || '?'}, a local worker): ${String(text).slice(0, 200)}` : null),
      'map-sample': () => `${agent} (script map ${a?.task || '?'}): its sample run didn't come out clean (${data.counts ? plans.countsLine(data.counts) : data.flow || '?'}); \`hauptling goal status\` shows its digest. Fix the script, then \`hauptling goal map-script ${a?.task || 'TASK'} FILE\`.`,
      'map-rework': () => `${agent} (script map ${a?.task || '?'}) is needed again but has no worker: ${String(text).replace(/^.*?is needed again /, '').slice(0, 160)}`,
      'checks-weak': () => `${agent} (task ${a?.task || '?'}): ${String(text).replace(/^\S+: /, '').slice(0, 170)}. Mail it stronger tests, or amend the task's checks.`,
    }[kind]?.();
    if (why) await wakePlanner(g, why);
  }

  /** A plan task lost (killed, failed, its PR closed): one retry by the engine, then the planner, then a block. */
  async function goalTaskLost(g, a, kind, text) {
    g = goalRow(g.id);
    if (plans.taskAgent(g.plan, a.task)?.id !== a.id) return; // replaced already
    if (!A.lost(agentRow(a.id))) await cleanup(agentRow(a.id), 'killed', { resumeQueue: false }); // exited twice: lost too
    const f = plans.followupOf(a.id);
    if (f) { // a leftovers follow-up: spawned again once (exited twice reaches here unruled), then the planner hears
      if (f.gen < 2 && rulesOn(g.id) && await plans.spawnFollowup(a, 'leftovers-lost').catch(() => null)) return;
      return wakePlanner(g, `The follow-up for the leftovers of ${a.task} was lost twice (${a.id} ${kind}: ${String(text).slice(0, 100)}). \`hauptling goal retry ${a.task}\` spawns it again (maybe with --model or --brief FILE, a file path), or amend.`);
    }
    const retries = json(g.retries, {});
    const n = retries[a.task] || 0;
    if (n >= g.retry_limit) return goalBlock(g, 'retries', `task ${a.task} was lost again (${kind}) after ${n} retries: \`hauptling goal raise ${g.id} --retries N\` lets the planner retry it, or adopt the goal, or kill it.`, a.id);
    if (n === 0) {
      goalSet(g.id, { retries: { ...retries, [a.task]: 1 } });
      const r = await plans.retry({ plan: g.plan, task: a.task }).catch(e => ({ error: e.message }));
      if (r.error) return wakePlanner(g, `Task ${a.task} (${a.id}) ${kind}; retrying it failed: ${r.error}`);
      emit(g.id, r.id, 'goal-retry', `goal ${g.id}: task ${a.task} ${kind} (${a.id}); retried as ${r.id} (rules: 1/${g.retry_limit})`);
      return;
    }
    return wakePlanner(g, `Task ${a.task} was lost twice (${a.id} ${kind}: ${String(text).slice(0, 100)}). \`hauptling goal retry ${a.task}\` (maybe with --model or --brief), detach its dependents, or amend.`);
  }

  // ---------- budget & points ----------
  /** Budget: 80% → a warning; at the cap the goal blocks (no new task starts) until raised or adopted. */
  function goalBudgetCheck(gOrId) {
    const g = goalRow(typeof gOrId === 'string' ? gOrId : gOrId?.id);
    if (!g || g.state === 'adopted') return;
    const b = goalBudget(g);
    if (!b) return;
    if (b.unit === 'points') return goalPointsCheck(g, b);
    if (b.over) return goalBlock(g, 'budget', `the budget is spent (${b.unit === 'usd' ? `$${b.used.toFixed(2)} of $${b.cap.toFixed(2)}` : `${kfmt(b.used)} of ${kfmt(b.cap)} tokens`}); running workers finish their turn, nothing new starts. \`hauptling goal raise ${g.id} --budget …\` or adopt it.`);
    if (b.warn && !g.warned) {
      goalSet(g.id, { warned: 1 });
      emit(g.id, null, 'goal-budget', `goal ${g.id}: ${b.pct}% of its budget spent`, now(), { goal: g.id, pct: b.pct });
    }
  }

  /**
   * Point caps: 80% of a cap → one warning per cap and period. A vendor at a cap gets no new task of the goal (they
   * spill to vendors with room, see pointsRevendor); no enabled vendor with room → the goal pauses until the earliest
   * rate-capped window resets, or blocks until raised when every vendor's total is spent.
   */
  function goalPointsCheck(g, b) {
    for (const u of b.caps.filter(c => c.warn && !c.over)) {
      const key = `points:warn:${g.id}:${u.vendor}:${u.per}:${u.pt}:${u.resets_at || 'total'}`;
      if (kvGet(db, key)) continue;
      kvSet(db, key, now());
      emit(g.id, null, 'goal-budget', `goal ${g.id}: ${u.pct}% of its ${u.vendor} ${u.per === 'total' ? 'total' : `/${u.per}`} points spent (${capText(u)})`, now(), { goal: g.id, pct: u.pct, vendor: u.vendor, per: u.per });
    }
    const room = pointsRoom(b.caps, enabledVendors(models()));
    if (room.room.length) return goalUnblock(g, 'points');
    const at = b.caps.filter(u => u.over).map(capText).join(', ');
    if (Object.values(room.capped).includes('rate')) {
      return goalBlock(g, 'points', `every vendor is at its point cap (${at}); running workers finish their turn, new tasks wait. It resumes by itself${room.resumeAt ? ` at ${clock(Date.parse(room.resumeAt))}, when the earliest window resets` : ' when a window resets'}, or \`hauptling goal raise ${g.id} --budget …\`.`, null, { pause: true });
    }
    goalUnblock(g, 'points');
    goalBlock(g, 'budget', `the point budget is spent on every vendor (${at}); running workers finish their turn, nothing new starts. \`hauptling goal raise ${g.id} --budget VENDOR:Npt/total\` or adopt it.`);
  }

  // ---------- final gate, bisect, final review & done ----------
  /** The goal's own squash commits on base, oldest first (a PR's merge commit, or a local task's merged head). */
  async function goalCommits(g) {
    const rows = goalAgents(g).filter(a => A.merged(a) && a.role === 'impl').sort((x, y) => Date.parse(x.updated_at) - Date.parse(y.updated_at));
    const slug = githubSlug(g.repo);
    const out = [];
    for (const a of rows) {
      if (slug && a.pr_number && github.prView) { const pr = await github.prView(slug, a.pr_number).catch(() => null); if (pr?.mergeCommit?.oid) { out.push(pr.mergeCommit.oid); continue; } }
      if (a.sha) out.push(a.sha);
    }
    return out;
  }
  /** A test job of the goal's end (final gate or a bisect step): full suite at `sha`. */
  function goalJob(g, sha, step) {
    const job = tests.request({ requester: 'hauptling', sha, purpose: 'goal', repo: g.repo, branch: g.base || null, reuse: tests.passedOn(g.repo, sha, false, false) });
    kvSet(db, `goal-job:${job.id}`, JSON.stringify({ goal: g.id, step, sha }));
    if (job.reused) later(`goal ${g.id}: ${step}`, () => jobResult(job.id, job.report));
    return job;
  }
  /** Every task merged: the full gate on base. */
  async function goalFinalGate(g) {
    g = goalRow(g.id);
    if (!engineDrives(g) || g.state === 'approval') return;
    const sha = await baseHead(g);
    const prev = json(g.final, {});
    goalSet(g.id, { state: 'final', final: { stage: 'gate', sha, fix: null, fixLosses: prev.fixLosses || 0 } });
    const job = goalJob(goalRow(g.id), sha, 'gate');
    goalSet(g.id, { final: { ...json(goalRow(g.id).final, {}), job: job.id } });
    emit(g.id, null, 'goal-final', `goal ${g.id}: every task merged; final gate ${job.id} on ${g.base || 'base'} (${sha.slice(0, 8)})`, now(), { goal: g.id, job: job.id, sha });
  }
  /** A final-gate or bisect job ended. */
  async function jobResult(id, report) {
    const meta = json(kvGet(db, `goal-job:${id}`), null);
    if (!meta) return;
    kvDel(db, `goal-job:${id}`);
    const g = goalRow(meta.goal);
    if (!g || g.state !== 'final' || report.status === 'cancelled') return;
    const fin = json(g.final, {});
    if (meta.step === 'gate') {
      if (fin.job !== id) return;
      if (report.status === 'pass') { dropDigest(g.id); return goalVerify(g); }
      digestFailure({ key: g.id, job: id, delegator: g.id, agent: null, what: `goal ${g.id} final gate job ${id}`, command: `hauptling test get ${id}`, output: () => failureText(report) });
      const commits = await goalCommits(g);
      const failing = (report.failures || []).slice(0, 5).map(f => f.test_id).filter(Boolean);
      goalSet(g.id, { final: { ...fin, stage: 'bisect', failing, commits, results: { [fin.sha]: 'fail' } } });
      emit(g.id, null, 'goal-final', `goal ${g.id}: final gate failed (${report.failed} failed${failing.length ? `: ${failing.join('; ')}` : ''}); bisecting ${commits.length} goal commit(s)`, now(), { goal: g.id, job: id, status: report.status });
      return goalBisect(goalRow(g.id));
    }
    if (meta.step === 'bisect' && fin.stage === 'bisect') {
      goalSet(g.id, { final: { ...fin, results: { ...fin.results, [meta.sha]: report.status === 'pass' ? 'pass' : 'fail' } } });
      return goalBisect(goalRow(g.id));
    }
  }
  /** One bisect step, or its end: a fix task naming the culprit (no amendment). */
  async function goalBisect(g) {
    const fin = json(g.final, {});
    const next = bisectNext(fin.commits || [], fin.results || {});
    if (next.test) { const job = goalJob(g, next.test, 'bisect'); goalSet(g.id, { final: { ...fin, job: job.id } }); return; }
    if (!next.culprit) return goalBlock(g, 'final-gate', `the final gate fails on ${g.base || 'base'} (${(fin.failing || []).join('; ') || 'see the job'}), but at none of the goal's commits: something else on ${g.base || 'base'} broke it. Fix it, then \`hauptling goal raise ${g.id}\` reruns the final gate; or adopt the goal.`);
    const culprit = goalAgents(g).find(a => a.sha === next.culprit) || null;
    const slug = githubSlug(g.repo);
    let taskRow = culprit;
    if (!taskRow && slug && github.prView) for (const a of goalAgents(g).filter(x => A.merged(x) && x.pr_number)) { const pr = await github.prView(slug, a.pr_number).catch(() => null); if (pr?.mergeCommit?.oid === next.culprit) { taskRow = a; break; } }
    const brief = `# Fix the final gate of goal ${g.id}

Every task of goal ${g.id} (${g.title}) merged, but the full test suite now fails on ${g.base || 'the base branch'}. A bisect over the goal's commits names ${next.culprit.slice(0, 12)}${taskRow ? ` (task ${taskRow.task || taskRow.title}, ${taskRow.pr_url || taskRow.id})` : ''} as the first commit where it fails.
Failing: ${(fin.failing || []).join('; ') || 'see the test job'}.

Find why and fix it with the smallest change; keep what that commit was for. Run the whole suite before you report.`;
    const r = await spawn({ delegator: g.id, repo: g.repo, base: g.base || undefined, brief, title: `Fix final gate: ${g.title}`.slice(0, 72), mode: 'rule', difficulty: 'hard', host: 'hub', allowTier: true });
    goalSet(g.id, { final: { ...fin, stage: 'fix', culprit: next.culprit, fix: r.id } });
    emit(g.id, r.id, 'goal-final', `goal ${g.id}: bisect names ${next.culprit.slice(0, 8)}${taskRow ? ` (${taskRow.task || taskRow.id})` : ''}; fix task ${r.id}`, now(), { goal: g.id, culprit: next.culprit, fix: r.id });
  }
  /** The fix task was lost: once more, then the planner amends. */
  async function goalFixLost(g, a, kind) {
    const fin = json(g.final, {});
    const losses = (fin.fixLosses || 0) + 1;
    if (losses < 2) {
      if (!A.ended(agentRow(a.id))) await cleanup(agentRow(a.id), 'killed', { resumeQueue: false });
      const r = await respawn({ ...a, plan: null });
      goalSet(g.id, { final: { ...fin, fix: r.id, fixLosses: losses } });
      emit(g.id, r.id, 'goal-final', `goal ${g.id}: fix task ${a.id} ${kind}; respawned as ${r.id}`);
      return;
    }
    goalSet(g.id, { state: 'running', final: { ...fin, stage: null, fix: null, fixLosses: losses } });
    return wakePlanner(g, `The final gate fails on ${g.base || 'base'} (${(fin.failing || []).join('; ') || 'tests'}); bisect named ${String(fin.culprit).slice(0, 8)}, and its fix task was lost twice (${kind}). Amend the plan with a task that fixes it.`);
  }

  /** The final gate passed: a fresh reviewer (another vendor than the planner's ranked by headroom) judges each requirement. */
  async function goalVerify(g, quotaVendor) {
    g = goalRow(g.id);
    const fin = json(g.final, {});
    const commits = fin.commits?.length ? fin.commits : await goalCommits(g);
    const m = models();
    const vendorCaps = hasVendorPrefer(m);
    const rank = (exclude) => rankVendors({ cfg: m, tier: 3, hard: true, exclude, review: true, allowTier: !vendorCaps, exactTier: false });
    let choice = (quotaVendor && (rank(['claude', quotaVendor]).chosen || rank([quotaVendor]).chosen)) || rank(['claude']).chosen;
    if (!choice && vendorCaps) {
      const all = rank([]);
      choice = all.chosen || all.ranked[0];
      if (!choice) throw new Error('No enabled vendor has a matching final reviewer model');
    }
    const vendor = choice?.vendor || 'claude';
    const entry = choice ? findModel(m, vendor, choice.model) : plannerModel(m, null);
    const id = `${vendor}_${sanitizeModel(entry.id)}_${hex(3).slice(0, 5)}`;
    const front = db.prepare('SELECT COALESCE(MIN(priority), 1) - 1 n FROM agents WHERE delegator = ?').get(g.id).n;
    agents.create({ id, delegator: g.id, vendor, model: entry.id, repo: g.repo, base: g.base || '', brief: g.spec, title: `Final review: ${g.title}`.slice(0, 72), role: 'verify', effort: effortFor(m, vendor, entry), want_host: 'hub', priority: front });
    // Incremental after small fixes only (PRD part 4, "Faster goal endings"): the previous gaps and the diff since.
    const rv = json(g.review, null);
    const incremental = rv?.gaps?.length && rv.small === true && rv.sha && fin.sha ? { from: rv.sha, to: fin.sha, gaps: rv.gaps } : null;
    goalSet(g.id, { state: 'verifying', final: { ...fin, stage: 'verify', commits, verifier: id, incremental } });
    emit(g.id, id, 'goal-final', `goal ${g.id}: final gate passed; final reviewer ${id} (${vendor} ${entry.id}) checks ${incremental ? `the previous gap(s) ${incremental.gaps.map(x => x.id).join(', ')} and the diff since ${incremental.from.slice(0, 8)} (incremental)` : `${json(g.requirements, []).length} requirement(s)`}`, now(), { goal: g.id, verifier: id, incremental: Boolean(incremental) });
    await startQueued(g.id);
  }
  /** `hauptling goal verdict --file v.json` from the final reviewer. */
  async function verdict(who, { verdict: input }) {
    const v = agentRow(who.agent);
    if (v?.role !== 'verify') throw new Error('Only a goal\'s final reviewer gives a verdict');
    const g = goalRow(v.delegator);
    const fin = json(g?.final, {});
    if (!g || g.state !== 'verifying' || fin.verifier !== v.id) throw new Error('No final review is waiting on you. End your turn.');
    if (typeof input === 'string') { try { input = JSON.parse(input); } catch (e) { throw new Error(`The verdict is not JSON: ${e.message}`); } }
    const reqs = json(g.requirements, []);
    const inc = fin.incremental;
    const given = checkVerdict(input, reqs, inc ? inc.gaps.map(x => x.id) : null);
    const list = inc ? mergeVerdict(json(g.verdict, []), given, reqs) : given;
    const rv = json(g.review, null) || {};
    const minor = carryMinor(rv.minor, given);
    const blocking = list.filter(x => severityOf(x) === 'blocking');
    goalSet(g.id, { verdict: JSON.stringify(list), review: JSON.stringify({ ...rv, sha: fin.sha || rv.sha || null, gaps: blocking.map(x => ({ id: x.id, reason: x.reason })), minor, small: null }) });
    agents.report(v.id, { report: `${list.filter(x => x.met).length}/${list.length} requirements met${minor.length ? `, ${minor.length} minor gap(s)` : ''}${inc ? ' (incremental)' : ''}`, gate: 'none' });
    later(`goal ${g.id}: close verifier`, () => cleanup(agentRow(v.id), 'closed'));
    if (!blocking.length) {
      await goalDone(goalRow(g.id));
      return { recorded: true, note: `${minor.length ? 'No blocking gap: the goal is done, the minor ones go to a follow-up task' : 'All requirements met: the goal is done'}. End your turn.` };
    }
    goalSet(g.id, { state: 'running', final: { ...fin, stage: null } });
    const said = (xs) => xs.map(x => `${x.id}: ${x.reason}`).join(' | ');
    emit(g.id, v.id, 'goal-final', `goal ${g.id}: final review found ${blocking.length} blocking gap(s): ${said(blocking)}${minor.length ? `; ${minor.length} minor, kept for the end: ${said(minor)}` : ''}`.slice(0, 600), now(), { goal: g.id, gaps: blocking.map(x => x.id), minor: minor.map(x => x.id) });
    const cur = goalRow(g.id);
    if (cur.amendments >= cur.amend_limit) goalBlock(cur, 'amendments', `the final review found blocking gaps (${blocking.map(x => x.id).join(', ')}) but the amendments are used up. Raise them, adopt the goal, or kill it.`);
    else await wakePlanner(cur, `The final review found blocking gaps: ${said(blocking)}`.slice(0, 200) + `${minor.length ? ` (minor ones, ${minor.map(x => x.id).join(', ')}, go to a follow-up after the goal; leave them)` : ''} Amend the plan to close them.`);
    return { recorded: true, note: 'Blocking gaps go to the planner. End your turn.' };
  }
  /**
   * The goal is done: planner closed, `[goal-done]`, the issue commented and closed. Minor gaps left by the final
   * review go to one follow-up task under the goal, if its budget has room; else they are only listed.
   */
  async function goalDone(g) {
    const rv = json(g.review, null) || {};
    const minor = rv.minor || [];
    const b = minor.length ? goalBudget(g) : null;
    const room = !minor.length ? false : !b ? true : b.unit === 'points' ? pointsRoom(b.caps, enabledVendors(models())).room.length > 0 : !b.over;
    const setFollow = (f) => goalSet(g.id, { review: JSON.stringify({ ...rv, followup: { gaps: minor, agent: null, budget: room, ...f } }) });
    // Recorded before it spawns: a done goal holds its queue, except for its follow-up.
    if (minor.length) setFollow({});
    goalSet(g.id, { state: 'done', done_at: now(), blocks: [] });
    const p = g.planner && agentRow(g.planner);
    if (p) await saveNotes(p).catch(e => log(`goal ${g.id}: saving planner notes failed: ${e.message}`));
    if (p && !A.ended(p)) await cleanup(p, 'closed').catch(e => log(`goal ${g.id}: planner: ${e.message}`));
    db.prepare('UPDATE delegators SET active = 0 WHERE id = ?').run(g.id);
    let follow = null;
    if (room) {
      try {
        follow = await spawn({ delegator: g.id, repo: g.repo, base: g.base || undefined, brief: followupBrief(g, minor), title: `Follow-ups: ${g.title}`.slice(0, 72), mode: 'rule', difficulty: 'normal', host: 'hub', allowTier: true });
        setFollow({ agent: follow.id });
      } catch (e) { log(`goal ${g.id}: follow-up: ${e.message}`); setFollow({ error: e.message.slice(0, 300) }); }
    }
    const merged = goalAgents(g).filter(a => A.merged(a) && a.role === 'impl');
    const spent = goalSpend(g);
    const why = follow ? `follow-up task ${follow.id}` : room ? 'the follow-up task could not start: listed only' : 'no budget left for a follow-up: listed only';
    const left = minor.length ? `; ${minor.length} minor gap(s) left (${why}): ${minor.map(x => `${x.id}: ${x.reason}`).join('; ').slice(0, 300)}` : '';
    const text = `goal ${g.id} (${g.title}) done: ${merged.length} PR(s) merged, every requirement met${minor.length ? ' but for minor gaps' : ''}; spent ${spent.usd ? `$${spent.usd.toFixed(2)}, ` : ''}${kfmt(spent.tokens)} tokens${left}`;
    emit(g.id, null, 'goal-done', text, now(), { goal: g.id, merged: merged.length, minor: minor.map(x => x.id), followup: follow?.id || null });
    toast(null, { title: `Goal ${g.id} done`, body: text, choices: [], links: null, dashboard: `${publicUrl}/` });
    const slug = githubSlug(g.repo);
    if (g.issue && slug) {
      const gaps = minor.length ? `\n\nMinor gaps left by the final review (${why}):\n${minor.map(x => `- ${x.id}: ${x.reason}`).join('\n')}` : '';
      goalIssueComment(g, `**Hauptling: goal done.** ${merged.length} PR(s) merged:\n${merged.map(a => `- ${a.pr_url || a.title}`).join('\n')}${gaps}`);
      Promise.resolve(github.issueClose?.(slug, g.issue)).catch(e => log(`goal ${g.id}: closing issue: ${e.message}`));
    }
  }

  // ---------- views & user lifecycle verbs ----------
  /** `hauptling goal status [ID]` (also the planner's own goal): its row, tasks, budget, planner, blocks. */
  function status({ goal } = {}, who = { role: 'admin' }) {
    let g;
    if (who.role === 'agent') { const r = agentRow(who.agent); if (!['plan', 'verify'].includes(r?.role)) throw new Error('goal status is for a goal\'s planner'); g = goalRow(r.delegator); }
    else g = mustGoal(goal);
    const p = g.plan && plans.row(g.plan);
    const planner = g.planner ? agentRow(g.planner) : null;
    const retries = json(g.retries, {});
    const taskSpend = (a) => {
      if (!a) return null;
      const rows = [a, ...db.prepare("SELECT usage FROM agents WHERE role = 'rebaser' AND depends_on = ?").all(a.id)];
      const sum = { usd: 0, tokens: 0, priced: true };
      for (const r of rows) {
        const s = agentSpend(json(r.usage, null));
        sum.usd += s.usd; sum.tokens += s.tokens; sum.priced &&= s.priced;
      }
      sum.usd = Math.round(sum.usd * 10000) / 10000;
      return sum;
    };
    const tasks = p ? plans.tasks(p).map(t => {
      const a = plans.taskAgent(p.id, t.name);
      const st = a ? db.prepare('SELECT text FROM status WHERE identity = ?').get(a.id)?.text ?? null : null;
      const review = plans.review(a);
      const map = t.map ? plans.mapShow(p, t) : null;
      const meta = plans.taskMeta ? plans.taskMeta(p, t, a, { map, status: st, review, retries: retries[t.name] || 0, alwaysSpent: true }) : {};
      return { task: t.name, agent: a?.id ?? null, state: A.shown(a) ?? null, dependsOn: t.dependsOn, covers: t.covers || [], difficulty: t.difficulty || null, pr: a?.pr_url ?? null, status: st, retries: retries[t.name] || 0, report: a?.report ?? null, spent: meta.spent ?? taskSpend(a), ...(review ? { review } : {}), ...(map ? { map } : {}), ...meta };
    }) : [];
    const warmLeft = planner && A.reported(planner) ? Math.max(0, Math.round((WARM_MS - (Date.now() - lastSeen(planner))) / 60e3)) : null;
    const { spec, ...row } = g;
    const byRole = {};
    for (const a of goalAgents(g)) {
      const k = a.role === 'impl' && !a.plan ? 'fix' : a.role || 'impl';
      const x = agentSpend(json(a.usage, null));
      byRole[k] = { usd: Math.round(((byRole[k]?.usd || 0) + x.usd) * 100) / 100, tokens: (byRole[k]?.tokens || 0) + x.tokens, n: (byRole[k]?.n || 0) + 1 };
    }
    // Minor gaps and the done goal's follow-up task (PRD part 4, "Faster goal endings").
    const rv = json(g.review, null);
    const fa = rv?.followup?.agent ? agentRow(rv.followup.agent) : null;
    const followup = rv?.followup ? { ...rv.followup, state: fa?.state ?? null, pr: fa?.pr_url ?? null } : null;
    return {
      ...row, spec, byRole, max_agents: db.prepare('SELECT max_agents FROM delegators WHERE id = ?').get(g.id)?.max_agents ?? null, requirements: json(g.requirements, []), blocks: blocksOf(g), final: json(g.final, null), verdict: json(g.verdict, null), retries,
      review: rv, minor: rv?.minor || [], followup,
      pending: g.pending ? JSON.parse(g.pending) : null, budget: goalBudget(g), estimate: goalEstimate(g), spent: goalSpend(g), tasks,
      merged: tasks.filter(t => A.merged(t)).length,
      planner: planner ? { id: planner.id, state: A.shown(planner), model: planner.model, warmMinutes: warmLeft } : null,
    };
  }
  /** The dashboard's goals: live ones and those that ended in the last day, their task rows flagged. */
  function panel() {
    const since = new Date(Date.now() - 24 * 3600e3).toISOString();
    return db.prepare("SELECT id FROM goals WHERE state NOT IN ('done', 'killed') OR COALESCE(done_at, updated_at) >= ? ORDER BY created_at DESC LIMIT 30").all(since).map(({ id }) => {
      const s = status({ goal: id });
      return { ...s, tasks: s.tasks.map(plans.flagged) };
    });
  }
  const list = () => db.prepare('SELECT id FROM goals ORDER BY created_at DESC LIMIT 50').all().map(({ id }) => {
    const s = status({ goal: id });
    return { id, title: s.title, state: s.state, repo: s.repo, merged: s.merged, tasks: s.tasks.length, blocks: s.blocks.length, budget: s.budget, approveAmendments: Boolean(s.approve_amend) };
  });

  /** `hauptling goal adopt`: a delegator session drives it; the engine and planner go idle, caps and budget stop. */
  function adopt({ goal }) {
    const g = mustGoal(goal);
    if (!engineDrives(g)) throw new Error(`Goal ${g.id} is ${g.state}`);
    goalSet(g.id, { state: 'adopted', prior_state: g.state });
    emit(g.id, null, 'goal-adopted', `goal ${g.id} adopted: a delegator session drives it now; \`hauptling goal release ${g.id}\` hands it back`);
    later(`goal ${g.id}: start`, () => startQueued(g.id));
    return { goal: g.id, delegator: g.id, note: `Run \`hauptling resume --delegator ${g.id}\` in the delegator session (/delegator), then pass --delegator ${g.id}.` };
  }
  /** `hauptling goal release`: back to the engine, its counters reset; the planner hears what changed. */
  async function release({ goal }) {
    const g = mustGoal(goal);
    if (g.state !== 'adopted') throw new Error(`Goal ${g.id} is not adopted`);
    const p = g.plan && plans.row(g.plan);
    const back = p && plans.tasks(p).every(t => A.merged(plans.taskAgent(p.id, t.name))) ? 'running' : g.prior_state === 'approval' ? (g.plan ? 'running' : 'planning') : g.prior_state || (g.plan ? 'running' : 'planning');
    goalSet(g.id, { state: back, prior_state: null, amendments: 0, retries: '{}', blocks: [], pending: null, warned: 0 });
    db.prepare('UPDATE events SET consumed_at = ? WHERE delegator = ? AND consumed_at IS NULL').run(now(), g.id);
    emit(g.id, null, 'goal-released', `goal ${g.id} released back to the engine; counters reset`);
    if (back === 'running' && p && plans.tasks(p).every(t => A.merged(plans.taskAgent(p.id, t.name)))) await goalFinalGate(goalRow(g.id));
    else await wakePlanner(goalRow(g.id), 'A person drove this goal for a while and handed it back: check the state and carry on.');
    return { goal: g.id, state: goalRow(g.id).state };
  }
  /** `hauptling goal kill`: the planner and every queued, waiting and running task; merged work is never touched. */
  async function kill({ goal }) {
    const g = mustGoal(goal);
    if (['done', 'killed'].includes(g.state)) throw new Error(`Goal ${g.id} is ${g.state}`);
    goalSet(g.id, { state: 'killed', done_at: now() });
    if (g.plan && plans.row(g.plan)?.state === 'active') db.prepare("UPDATE plans SET state = 'cancelled', ended_at = ? WHERE id = ?").run(now(), g.plan);
    const p = g.planner && agentRow(g.planner);
    if (p) await saveNotes(p).catch(e => log(`goal kill ${p.id}: saving planner notes failed: ${e.message}`));
    const killed = [];
    for (const a of goalAgents(g).filter(x => !A.finished(x))) {
      try { await cleanup(a, 'killed', { resumeQueue: false }); killed.push(a.id); } catch (e) { log(`goal kill ${a.id}: ${e.message}`); }
    }
    if (tests) tests.cancel(tests.open({ purposes: ['goal'] }).filter(t => json(kvGet(db, `goal-job:${t.id}`), {}).goal === g.id), 'goal killed');
    db.prepare('UPDATE delegators SET active = 0 WHERE id = ?').run(g.id);
    emit(g.id, null, 'goal-killed', `goal ${g.id} killed: ${killed.length} worker(s) stopped; merged work stays`);
    return { goal: g.id, killed };
  }
  /** `hauptling goal raise`: more budget, max, amendments or retries; the blocks they caused clear. Without options: clears every block (and reruns a blocked final gate). */
  async function raise({ goal, budget, max, amendments, retries }) {
    const g = mustGoal(goal);
    const f = {};
    if (budget != null) {
      const b = parseBudget(budget, Object.keys(models().vendors));
      if (b?.usd && unpricedVendors().length) throw new Error(`A dollar budget can't count ${unpricedVendors().join(', ')} (no prices in models.json): give tokens`);
      // A cap at or under what is already used would block at once, which is never meant.
      const spent = b?.points ? pointsUse(b.points, goalPointRows(g)).filter(u => u.over).map(u => `${u.vendor} /${u.per} has used ${Math.round(u.used * 10) / 10} pt`)
        : b?.usd ? [goalSpend(g).usd].filter(u => u >= b.usd).map(u => `$${u.toFixed(2)} is used`)
          : b?.tokens ? [goalSpend(g).tokens].filter(u => u >= b.tokens).map(u => `${kfmt(u)} tokens are used`) : [];
      if (spent.length) throw new Error(`--budget ${budget} is not above what goal ${g.id} has already used (${spent.join(', ')}): it would block at once; give more`);
      // Points: the caps given replace those of the same vendor and period, the others stay.
      const points = b?.points ? mergePoints(pointCaps(g), b.points) : null;
      Object.assign(f, { budget_usd: b?.usd ?? null, budget_tokens: b?.tokens ?? null, budget_points: points, warned: 0 });
    }
    if (amendments != null) f.amend_limit = Math.max(g.amendments, Number(amendments));
    if (retries != null) f.retry_limit = Number(retries);
    if (max != null) { if (!(Number(max) >= 1 && Number(max) <= 20)) throw new Error('--max must be 1–20'); db.prepare('UPDATE delegators SET max_agents = ? WHERE id = ?').run(Number(max), g.id); }
    if (Object.keys(f).length) goalSet(g.id, f);
    const kinds = { budget: budget != null, points: budget != null, amendments: amendments != null, retries: retries != null };
    const plain = !Object.values(kinds).some(Boolean) && max == null;
    const before = blocksOf(goalRow(g.id));
    for (const b of before) if (plain || kinds[b.kind]) goalUnblock(goalRow(g.id), b.kind, b.agent ?? null);
    if (plain && before.some(b => b.kind === 'final-gate')) await goalFinalGate(goalRow(g.id));
    if (plain && before.some(b => b.kind === 'verifier')) await goalVerify(goalRow(g.id));
    if (kinds.retries || kinds.amendments) await wakePlanner(goalRow(g.id), `The user raised ${[kinds.retries && `retries to ${f.retry_limit} per task`, kinds.amendments && `amendments to ${f.amend_limit}`].filter(Boolean).join(' and ')}: carry on.`);
    goalBudgetCheck(goalRow(g.id));
    await startQueued(g.id);
    return { goal: g.id, blocks: blocksOf(goalRow(g.id)), budget: goalBudget(goalRow(g.id)) };
  }
  /** `hauptling goal ask ID "text"`: a note from you; the planner is woken (unparked) with it. */
  async function ask({ goal, text }) {
    const g = mustGoal(goal);
    const planner = await wakePlanner(g, `From the user: ${bounded(text, 2000, 'Note')}`.slice(0, 240));
    if (!planner) throw new Error(`Goal ${g.id} is ${g.state}: no planner to ask`);
    return { goal: g.id, planner };
  }
  /** `hauptling goal spec ID --file F`: the spec changes (an amendment); the planner replans from it. */
  async function spec({ goal, spec: text }) {
    const g = mustGoal(goal);
    if (!engineDrives(g)) throw new Error(`Goal ${g.id} is ${g.state}`);
    if (!String(text || '').trim()) throw new Error('The spec is empty');
    if (g.plan && g.amendments >= g.amend_limit) throw new Error(`Amendments are used up (${g.amend_limit}); \`hauptling goal raise ${g.id} --amendments N\` first`);
    const rv = json(g.review, null);
    goalSet(g.id, { spec: String(text).slice(0, 60000), amendments: g.plan ? g.amendments + 1 : g.amendments, ...(rv ? { review: JSON.stringify({ ...rv, small: false }) } : {}) });
    if (g.plan) kvSet(db, `goal-free-amend:${g.id}`, '1');
    const planner = await wakePlanner(goalRow(g.id), 'The user edited the spec: `hauptling goal status --spec` prints the new one (your brief has the old). Submit the plan again for it.');
    return { goal: g.id, planner };
  }
  function pause({ goal, paused }) {
    const g = mustGoal(goal);
    goalSet(g.id, { paused: paused ? 1 : 0 });
    if (!paused) later(`goal ${g.id}: start`, () => startQueued(g.id));
    return { goal: g.id, paused: Boolean(paused) };
  }
  /** Every poll: budgets of live goals. */
  function tick() {
    for (const { id } of db.prepare("SELECT id FROM goals WHERE state IN ('planning', 'approval', 'running', 'final', 'verifying')").all()) {
      try { goalBudgetCheck(goalRow(id)); } catch (e) { log(`goal ${id}: ${e.message}`); }
    }
  }

  // ---------- small core hooks ----------
  const plannerDone = (a) => {
    const g = goalRow(a.delegator);
    return Boolean(g && (g.plan || g.pending) && g.planner === a.id);
  };
  const verifierDue = (r) => {
    const g = goalRow(r.delegator);
    return Boolean(g?.state === 'verifying' && json(g.final, {}).verifier === r.id);
  };

  return {
    // Core engine entry points
    onEvent, react, submit, verdict, tick, jobResult,
    // User & planner lifecycle verbs
    start, list, status, panel, approve, revise, adopt, release, kill, raise, ask, spec, pause, set, again, task,
    mail: goalMail, retry: goalRetry, detach: goalDetach, cancelTask: goalCancelTask, plannerPlan,
    respawn: respawnGoalWorker,
    // Core integration helpers
    row: goalRow, of: goalOf, ofPlan, holds, room: roomFor, pointsCapped, blockerNote,
    recordPoint, checkBudget: goalBudgetCheck,
    plannerBrief, verifierBrief, verifyRange, saveNotes, plannerDone, verifierDue,
  };
}
