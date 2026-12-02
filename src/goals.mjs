// Goals (PRD "Software Factory", part 4): pure decisions for the broker's goal engine. core.mjs keeps the state and
// runs the actions; nothing here touches the store, git or a worker.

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
