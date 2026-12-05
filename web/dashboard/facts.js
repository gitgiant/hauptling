/**
 * Pure formatting helpers for agent facts shown on Board cards and the detail header
 * (PRD "Dashboard: Needs you, flight strips, one fact once").
 */

/** Short id suffix after the last `_` (e.g. `agy_gemini-4-neon-high_7997b` → `7997b`). */
export function shortId(id) {
  if (!id) return '';
  const s = String(id);
  const i = s.lastIndexOf('_');
  return i >= 0 && i < s.length - 1 ? s.slice(i + 1) : s;
}

/** Local branches and direct pushes can be merged without a PR. */
export function canMergeAgent(agent, delegator) {
  if (!agent.is.reported || agent.rebaser || agent.gate === 'none') return false;
  const local = agent.repo.startsWith('/');
  if (!local && (!delegator || delegator.automerge || (!agent.pr_number && agent.gate !== 'push'))) return false;
  const passed = agent.test?.purpose === 'gate' && agent.test?.status === 'pass';
  return passed || agent.gate === 'ci' || delegator?.gate === false;
}

const EFFORT_RE = /-(low|medium|high)$/i;

/**
 * Model and reasoning effort once, without repeating the vendor name (the badge carries it):
 * `{ vendor: 'agy', model: 'gemini-4-neon-high' }` → `"gemini 4 neon · high"`.
 */
export function modelEffort({ vendor, model, effort } = {}) {
  let m = model ? String(model).trim() : '';
  let eff = effort ? String(effort).trim() : '';
  if (m) {
    if (vendor) {
      const prefix = new RegExp(`^${String(vendor).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[-/]`, 'i');
      m = m.replace(prefix, '');
    }
    const hit = EFFORT_RE.exec(m);
    if (hit) {
      if (!eff) eff = hit[1].toLowerCase();
      m = m.slice(0, hit.index);
    }
    m = m.replace(/-/g, ' ').trim();
  }
  return [m, eff].filter(Boolean).join(' · ');
}

/**
 * Branch and base only when non-default:
 * - branch omitted when `hl/<id>`
 * - base omitted when it matches `default_branch` (or `main`/`master` when no field says otherwise).
 */
export function branchLabel({ id, branch, base, default_branch } = {}) {
  const showBranch = Boolean(branch && branch !== `hl/${id}`);
  const isDefaultBase = !base || (default_branch ? base === default_branch : base === 'main' || base === 'master');
  const showBase = !isDefaultBase;
  if (showBranch && showBase) return `${branch} → ${base}`;
  if (showBranch) return String(branch);
  if (showBase) return `→ ${base}`;
  return null;
}

/** Billing shown only when `"api"` (`"plan"` is the default). */
export function billingLabel({ billing } = {}) {
  return billing === 'api' ? 'API' : null;
}

export const kfmt = (n) => (n == null ? '?' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
export const money = (usd, estimated) => (usd == null ? null : `${estimated ? '~' : ''}$${usd.toFixed(2)}`);

const TOKENS_RE = /\bin\b.*\/.*\bout tok$/;
const COST_RE = /^~?\$\d/;
const ROUNDS_RE = /^(\d+)\s+test rounds?$/;

/**
 * Merges live `usage` (context %, cost, tokens) with the `spend` string's usage-window deltas
 * (`week +N`, `5h +N`) and test rounds (only when > 0) into one line. When only one source
 * exists, shows what it has.
 *
 * When `points5h` or `pointsWeek` are present (own-share from the dashboard), they replace
 * any window parts from `spend` and are labelled "(own share)".
 */
export function costLine({ usage, spend, points5h = null, pointsWeek = null } = {}) {
  let spendTokens = null;
  let spendCost = null;
  let spendRounds = null;
  const windows = [];

  if (typeof spend === 'string' && spend.trim()) {
    for (const raw of spend.split(' · ')) {
      const part = raw.trim();
      if (!part) continue;
      if (TOKENS_RE.test(part)) {
        spendTokens = part.replace(/\s+tok$/, '').replace(/\s*\/\s*/, ' / ');
      } else if (COST_RE.test(part)) {
        spendCost = part;
      } else {
        const rm = ROUNDS_RE.exec(part);
        if (rm) {
          if (Number(rm[1]) > 0) spendRounds = part;
        } else {
          windows.push(part);
        }
      }
    }
  }

  // Own-share overrides window parts from spend (PRD "Dashboard: … one fact once").
  const own = [];
  if (pointsWeek != null) own.push(`week +${Math.round(pointsWeek)} (own share)`);
  if (points5h != null) own.push(`5h +${Math.round(points5h)} (own share)`);
  const parts = [];
  if (usage?.context_pct != null) parts.push(`context ${Math.round(usage.context_pct)}%`);
  const cost = usage?.cost_usd != null ? money(usage.cost_usd, usage.cost_estimated) : spendCost;
  if (cost) parts.push(cost);
  if (usage && (usage.tokens_in != null || usage.tokens_out != null)) {
    parts.push(`${kfmt(usage.tokens_in)} in / ${kfmt(usage.tokens_out)} out`);
  } else if (spendTokens) {
    parts.push(spendTokens);
  }
  parts.push(...(own.length ? own : windows));
  if (spendRounds) parts.push(spendRounds);

  return parts.length ? parts.join(' · ') : null;
}
