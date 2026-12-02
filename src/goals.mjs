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

/**
 * `--budget`: "$20" / "20$" / "20usd" → { usd: 20 }; "5M" / "500k" / "1200000" → { tokens }. null for none.
 */
export function parseBudget(text) {
  if (text == null || text === '' || text === false) return null;
  const s = String(text).trim().toLowerCase().replace(/[,_\s]/g, '');
  let m = /^\$(\d+(?:\.\d+)?)$/.exec(s) || /^(\d+(?:\.\d+)?)(?:\$|usd)$/.exec(s);
  if (m) { const usd = Number(m[1]); if (usd > 0) return { usd }; }
  m = /^(\d+(?:\.\d+)?)([km]?)(?:tok(?:ens)?)?$/.exec(s);
  if (m) { const tokens = Math.round(Number(m[1]) * (m[2] === 'm' ? 1e6 : m[2] === 'k' ? 1e3 : 1)); if (tokens > 0) return { tokens }; }
  throw new Error(`--budget is dollars ("$20") or tokens ("5M", "500k"); got "${text}"`);
}
export const budgetText = (g) => (g.budget_usd != null ? `$${Number(g.budget_usd).toFixed(2)}` : g.budget_tokens != null ? `${kfmt(g.budget_tokens)} tokens` : 'none');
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

/** An agent's spend for a goal's budget: { usd, tokens, priced } from its stored usage. */
export function agentSpend(usage) {
  if (!usage) return { usd: 0, tokens: 0, priced: true };
  const read = Number(usage.cache_read_tokens) || 0;
  const tokens = (Number(usage.tokens_in) || 0) - read + read * CACHE_READ_WEIGHT + (Number(usage.tokens_out) || 0);
  return { usd: Number(usage.cost_usd) || 0, tokens: Math.max(0, Math.round(tokens)), priced: usage.cost_usd != null || !(usage.tokens_in || usage.tokens_out) };
}

/** Budget use: { used, cap, pct, over, warn, unit } (null without a budget). */
export function budgetUse(g, spend) {
  const unit = g.budget_usd != null ? 'usd' : g.budget_tokens != null ? 'tokens' : null;
  if (!unit) return null;
  const cap = unit === 'usd' ? Number(g.budget_usd) : Number(g.budget_tokens);
  const used = unit === 'usd' ? spend.usd : spend.tokens;
  const pct = cap > 0 ? used / cap : 1;
  return { unit, used, cap, pct: Math.round(pct * 1000) / 10, over: used >= cap, warn: pct >= BUDGET_WARN };
}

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

/** The final reviewer's verdict → [{id, met, reason}], one per requirement. */
export function checkVerdict(input, requirements) {
  const list = Array.isArray(input) ? input : input?.requirements;
  if (!Array.isArray(list)) throw new Error('The verdict must be a JSON list [{"id": "R1", "met": true|false, "reason": "…"}] (or {"requirements": [...]})');
  const ids = new Set(requirements.map(r => r.id));
  const out = [];
  for (const [i, v] of list.entries()) {
    if (!v || typeof v !== 'object' || !ids.has(v.id)) throw new Error(`Verdict ${i + 1}: "id" must be one of ${[...ids].join(', ')}`);
    if (typeof v.met !== 'boolean') throw new Error(`Verdict ${v.id}: "met" must be true or false`);
    if (!v.met && (typeof v.reason !== 'string' || !v.reason.trim())) throw new Error(`Verdict ${v.id}: a gap needs a "reason"`);
    if (out.some(x => x.id === v.id)) throw new Error(`Verdict ${v.id}: given twice`);
    out.push({ id: v.id, met: v.met, reason: String(v.reason || '').trim().slice(0, 1000) });
  }
  const missing = [...ids].filter(id => !out.some(x => x.id === id));
  if (missing.length) throw new Error(`The verdict misses ${missing.join(', ')}: give one per requirement`);
  return out;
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

/**
 * What a fresh planner starts from when the old one's prompt cache has gone cold: the spec, requirements, the plan
 * with each task's state and PR, amendments, its own notes and what woke it. Markdown, capped.
 */
export function plannerDigest({ goal, requirements = [], tasks = [], notes = '', event = '', budget = null }) {
  const lines = [`# Goal ${goal.id}: state of play (written by Hauptling)`, '', `State: ${goal.state}${goal.reason ? ` (${goal.reason})` : ''}. Amendments used: ${goal.amendments}/${goal.amend_limit}.${budget ? ` Budget: ${budget.unit === 'usd' ? `$${budget.used.toFixed(2)}` : kfmt(budget.used)} of ${budget.unit === 'usd' ? `$${budget.cap.toFixed(2)}` : kfmt(budget.cap)} (${budget.pct}%).` : ''}`];
  if (requirements.length) lines.push('', '## Requirements', ...requirements.map(r => `- ${r.id}: ${r.text}`));
  if (tasks.length) {
    lines.push('', '## Tasks');
    for (const t of tasks) lines.push(`- ${t.name}: ${t.state || 'not started'}${t.agent ? ` (${t.agent})` : ''}${t.dependsOn?.length ? `, after ${t.dependsOn.join(', ')}` : ''}${t.pr ? `, ${t.pr}` : ''}${t.covers?.length ? `, covers ${t.covers.join(', ')}` : ''}${t.retries ? `, retried ${t.retries}×` : ''}${t.report ? `\n  report: ${t.report.slice(0, 300)}` : ''}`);
  }
  if (notes.trim()) lines.push('', '## Your notes from before (.hauptling/notes.md)', '', notes.trim().slice(0, 6000));
  if (event) lines.push('', '## Why you were started', '', event);
  return lines.join('\n').slice(0, 16000);
}
