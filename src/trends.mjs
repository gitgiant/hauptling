/*
 * Self-improvement loop, part C (PRD "Self-improvement loop"): per-rubric and per-metric trends of ended agents, with
 * the times `Improve:` fixes merged. Shaped here for both the dashboard's Improve tab and `hauptling improve stats`.
 * Scores are only ever those of one judge model: judges differ, so their labels aren't averaged together.
 */
import { RUBRICS, HAUPTLING_REPO } from './judge.mjs';

const DAY = 86400e3;
export const DEFAULT_DAYS = 90;
/** Data spanning more days than this is bucketed by week (Monday, UTC), else by day. */
export const WEEKLY_OVER = 45;

const mean = (list) => (list.length ? list.reduce((s, v) => s + v, 0) / list.length : null);
const round = (v) => Math.round(v * 1000) / 1000;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** The start (ms, UTC) of the day or week holding `iso`. */
export function bucketStart(iso, bucket) {
  const day = Math.floor(Date.parse(iso) / DAY) * DAY;
  return bucket === 'week' ? day - ((new Date(day).getUTCDay() + 6) % 7) * DAY : day;
}

/** [{t, value, n}] by bucket, oldest first; items whose value isn't a number are left out. */
function series(items, bucket, value) {
  const by = new Map();
  for (const it of items) {
    const v = value(it);
    if (!isNum(v)) continue;
    const t = bucketStart(it.ended_at, bucket);
    if (!by.has(t)) by.set(t, []);
    by.get(t).push(v);
  }
  return [...by].sort((a, b) => a[0] - b[0]).map(([t, list]) => ({ t: new Date(t).toISOString().slice(0, 10), value: round(mean(list)), n: list.length }));
}

export const METRIC_TRENDS = {
  tokens_per_merged: { label: 'Tokens per merged task', value: (r) => (r.state === 'merged' && (isNum(r.tokens_in) || isNum(r.tokens_out)) ? (r.tokens_in || 0) + (r.tokens_out || 0) : null) },
  test_rounds: { label: 'Test rounds per agent', value: (r) => r.test_rounds },
  gate_failures: { label: 'Gate failures per agent', value: (r) => r.gate_failures },
  lint_hits: { label: 'Lint hits per agent', value: (r) => r.lint_hits },
  turns: { label: 'Turns per agent', value: (r) => r.turns },
  ctx_avg: { label: 'Context per turn (tokens)', value: (r) => r.ctx_avg },
  parallel_share: { label: 'Share of parallel turns', value: (r) => r.parallel_share },
};

/**
 * Trends of the agents that ended in the last `days`, filtered by their role, model and repo.
 * judge: the one judge model whose scores count (default: the one that scored last).
 * Returns { judge, judges, roles, models, repos, bucket, from, to (ms; null without data), agents,
 *   rubrics: {rubric: [{t, value, n}]}, metrics: {key: [...]}, fixes: [{id, title, rubric, state, at, target, worker}] }.
 * A fix counts for a role filter when its proposal has that role; for a repo filter when it is that repo's or went
 * into Hauptling (which every repo's workers run).
 */
export function trends(db, { role, model, repo, judge, days = DEFAULT_DAYS, at = Date.now(), hauptlingRepo = HAUPTLING_REPO } = {}) {
  const span = Number(days) > 0 ? Number(days) : DEFAULT_DAYS;
  const since = new Date(at - span * DAY).toISOString();
  const where = ['m.ended_at >= ?'], args = [since];
  for (const [col, v] of [['role', role], ['model', model], ['repo', repo]]) if (v) { where.push(`m.${col} = ?`); args.push(v); }
  const rows = db.prepare(`SELECT m.* FROM agent_metrics m WHERE ${where.join(' AND ')} ORDER BY m.ended_at`).all(...args);

  const judges = db.prepare("SELECT COALESCE(judge_model, '?') model, COUNT(*) n, MAX(at) last FROM scores GROUP BY 1 ORDER BY last DESC, n DESC").all()
    .map(({ model: m, n }) => ({ model: m, n }));
  const chosen = judge || judges[0]?.model || null;
  // The latest label per agent × rubric from that judge model (an agent can be scored again after a restart).
  const latest = new Map();
  if (chosen) {
    const scored = db.prepare(`SELECT s.agent, s.rubric, s.label, m.ended_at FROM scores s JOIN agent_metrics m ON m.agent = s.agent
      WHERE COALESCE(s.judge_model, '?') = ? AND ${where.join(' AND ')} ORDER BY s.at`).all(chosen, ...args);
    for (const s of scored) latest.set(`${s.agent}\t${s.rubric}`, s);
  }

  const fixes = db.prepare('SELECT id, title, rubric, state, role, repo, target, worker, merged_at FROM proposals WHERE merged_at >= ? ORDER BY merged_at').all(since)
    .filter(p => (!role || p.role === role) && (!repo || p.repo === repo || p.target === repo || p.target === hauptlingRepo))
    .map(p => ({ id: p.id, title: p.title, rubric: p.rubric, state: p.state, at: p.merged_at, target: p.target, worker: p.worker }));

  const times = [...rows.map(r => Date.parse(r.ended_at)), ...fixes.map(f => Date.parse(f.at))];
  const bucket = times.length && Math.max(...times) - Math.min(...times) > WEEKLY_OVER * DAY ? 'week' : 'day';
  const size = bucket === 'week' ? 7 * DAY : DAY;
  const starts = rows.map(r => bucketStart(r.ended_at, bucket));
  const marks = fixes.map(f => Date.parse(f.at));
  const from = times.length ? Math.min(...starts, ...marks) : null;
  const to = times.length ? Math.max(...starts.map(t => t + size), ...marks) : null;

  const distinct = (col) => db.prepare(`SELECT DISTINCT ${col} v FROM agent_metrics WHERE ${col} IS NOT NULL AND ended_at >= ? ORDER BY 1`).all(since).map(r => r.v);
  return {
    judge: chosen, judges, roles: distinct('role'), models: distinct('model'), repos: distinct('repo'),
    bucket, from, to, agents: rows.length,
    rubrics: Object.fromEntries(RUBRICS.map(k => [k, series([...latest.values()].filter(s => s.rubric === k), bucket, s => s.label)])),
    metrics: Object.fromEntries(Object.entries(METRIC_TRENDS).map(([k, m]) => [k, series(rows, bucket, m.value)])),
    fixes,
  };
}

const fmt = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e4 ? `${Math.round(v / 1e3)}k` : String(Math.round(v * 100) / 100));

/** The trends as `improve stats` prints them: one line per series ("date value (n)"), then the merged fixes. */
export function trendsText(r) {
  if (!r.agents && !r.fixes.length) return 'No trend data.';
  const line = (name, list) => `  ${name.padEnd(24)} ${list.length ? list.map(p => `${p.t.slice(5)} ${fmt(p.value)} (${p.n})`).join('  ') : '-'}`;
  const out = [`Trends by ${r.bucket}${r.bucket === 'week' ? ' (Monday)' : ''}, value (agents):`];
  out.push(r.judge ? `Rubric scores, judge ${r.judge}${r.judges.length > 1 ? ` (others: ${r.judges.filter(j => j.model !== r.judge).map(j => j.model).join(', ')}; --judge)` : ''}:` : 'No scores yet.');
  if (r.judge) for (const [k, list] of Object.entries(r.rubrics)) out.push(line(k, list));
  out.push('Metrics:');
  for (const [k, list] of Object.entries(r.metrics)) out.push(line(METRIC_TRENDS[k].label, list));
  for (const f of r.fixes) out.push(`Fix merged ${f.at.slice(0, 10)}: ${f.id} (${f.rubric}, ${f.state}) ${f.title}`);
  return out.join('\n');
}
