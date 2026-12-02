import { callsByTurn } from './improve.mjs';
import { ADVISORY_THRESHOLD } from './decisions.mjs';
import { kvGet, kvSet } from './db.mjs';

/*
 * Lint candidates (PRD "Decision models"): over a kept transcript, a decision model answers a few `noul` questions per
 * turn (all in one request). Turns at or over a question's threshold are candidates: hints for new deterministic
 * transcript lints and for the judge's proposals. They never score an agent.
 */

export const QUESTIONS = ['lint-redundant-reread', 'lint-big-output', 'lint-serial-steps'];
export const LABEL = { 'lint-redundant-reread': 'redundant re-read', 'lint-big-output': 'output far larger than needed', 'lint-serial-steps': 'serial steps that could be one turn' };
/** Most turns asked per transcript; the rest are left out. */
export const MAX_TURNS = 200;
export const TIMEOUT_MS = 30e3;
const HISTORY = 60;
const WORTH = ['read', 'shell', 'search', 'web', 'mcp', 'agent', 'other'];

const cut = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const what = (c) => c.command || (c.read ? `${c.read.path}${c.read.whole ? ' (whole)' : ''}` : JSON.stringify(c.args ?? {}));
const line = (c, n = 120) => `[${c.i}] ${c.name} ${cut(what(c), n)}${c.edits?.length ? ` (edits ${cut(c.edits.join(', '), 80)})` : ''} → ${c.resultChars} chars${c.error ? ', failed' : ''}`;

/** The turns worth asking about: [{turn, calls}]. Without turn data each call is a turn. Trivial ones (nothing read, run or looked up) are skipped. */
export function turnsOf(t) {
  const turns = t.turns?.length ? callsByTurn(t) : t.tools.map(c => [c]);
  return turns.map((calls, turn) => ({ turn, calls, previous: turns[turn - 1] || [] })).filter(x => x.calls.some(c => WORTH.includes(c.kind)));
}

/** The state asked about one turn: what was called before, the previous turn, this turn with the start of each output. */
export function turnState(t, { calls, previous }) {
  const first = calls[0].i;
  const before = t.tools.filter(c => c.i < first);
  const paths = new Set(calls.map(c => c.read?.path).filter(Boolean));
  const recent = new Set(before.slice(-HISTORY));
  const shown = before.filter(c => recent.has(c) || (c.read && paths.has(c.read.path)) || c.edits?.some(p => paths.has(p))).slice(-2 * HISTORY);
  return [
    '## Before this turn (tool calls)', ...(shown.length ? shown.map(c => line(c)) : ['(none)']),
    '', '## The previous turn', ...(previous.length ? previous.map(c => `${line(c, 300)}\n    ${cut(c.result, 200)}`) : ['(no tool calls)']),
    '', '## This turn', ...calls.slice(0, 12).map(c => `${line(c, 300)}\n    ${cut(c.result, 300)}`),
  ].join('\n');
}

const doneKey = (agent) => `lint-candidates:${agent}`;
/** Has this measurement of the agent been looked through? */
export const scanned = (db, agent, endedAt) => kvGet(db, doneKey(agent)) === endedAt;

/**
 * Asks every turn of a transcript and stores the candidates (replacing the agent's earlier ones). Stops, to be tried
 * again, when the model can't be asked. → {asked, found} or {fallback}.
 */
export async function scan(db, local, t, { agent, endedAt, at = new Date().toISOString(), log = () => {} }) {
  if (typeof local?.decide !== 'function') return { fallback: 'no endpoint' };
  const found = [];
  let asked = 0;
  for (const x of turnsOf(t).slice(0, MAX_TURNS)) {
    const answers = await local.decide({ state: turnState(t, x), questions: QUESTIONS, subject: `${agent}#${x.turn}`, agent, timeoutMs: TIMEOUT_MS });
    const list = QUESTIONS.map(q => [q, answers[q]]);
    const gone = list.find(([, a]) => a?.fallback && !['input too long', 'bad answer'].includes(a.fallback));
    if (gone) { log(`lint candidates ${agent}: ${gone[1].fallback}`); return { fallback: gone[1].fallback }; }
    asked++;
    for (const [question, a] of list) {
      if (!a || a.fallback) continue;
      // Advisory: listed at the advisory threshold and marked so. Calibrated with no usable threshold: nothing.
      const threshold = a.advisory ? ADVISORY_THRESHOLD : a.threshold;
      if (threshold == null || !(a.p_yes >= threshold)) continue;
      found.push({ question, turn: x.turn, p: a.p_yes, advisory: a.advisory, note: cut(x.calls.map(c => line(c, 80)).join('; '), 240), call: a.id ?? null, model: a.model || null });
    }
  }
  db.prepare('DELETE FROM lint_candidates WHERE agent = ?').run(agent);
  const ins = db.prepare('INSERT OR REPLACE INTO lint_candidates (agent, question, turn, p, advisory, note, call, model, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const f of found) ins.run(agent, f.question, f.turn, f.p, f.advisory ? 1 : 0, f.note, f.call, f.model, at);
  kvSet(db, doneKey(agent), endedAt);
  return { asked, found: found.length };
}

/** Measured agents ended since `since` with a transcript not looked through yet, oldest first. */
export const unscanned = (db, since) => db.prepare(`SELECT agent, ended_at FROM agent_metrics m WHERE has_transcript = 1 AND ended_at >= ?
  AND NOT EXISTS (SELECT 1 FROM transcripts t WHERE t.agent = m.agent AND t.pruned_at IS NOT NULL) ORDER BY ended_at`).all(since)
  .filter(r => !scanned(db, r.agent, r.ended_at)).map(r => r.agent);

/** The candidate list, per question, most found first: [{question, label, turns, agents, advisory, examples}]. filter: {since, question, agents, examples}. */
export function grouped(db, { since = null, question = null, agents = null, examples = 5 } = {}) {
  const where = [], args = [];
  if (since) { where.push('m.ended_at >= ?'); args.push(since); }
  if (question) { where.push('c.question = ?'); args.push(question); }
  const rows = db.prepare(`SELECT c.* FROM lint_candidates c LEFT JOIN agent_metrics m ON m.agent = c.agent ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY c.p DESC, c.agent, c.turn`).all(...args);
  const by = new Map();
  for (const r of rows) { if (!by.has(r.question)) by.set(r.question, []); by.get(r.question).push(r); }
  return [...by].map(([q, list]) => ({
    question: q, label: LABEL[q] || q, turns: list.length, agents: new Set(list.map(r => r.agent)).size, advisory: list.some(r => r.advisory),
    examples: list.filter(r => !agents || agents.includes(r.agent)).slice(0, examples).map(r => ({ agent: r.agent, turn: r.turn, p: r.p, note: r.note, call: r.call })),
  })).sort((a, b) => b.turns - a.turns);
}

/** `improve candidates` as text. */
export function candidatesText({ groups, queued = 0 }) {
  const lines = queued ? [`Looking through ${queued} agent(s) in the background; list again later.`] : [];
  if (!groups.length) lines.push('No lint candidates.');
  for (const g of groups) {
    lines.push(`${g.label} (${g.question}): ${g.turns} turn(s) in ${g.agents} agent(s)${g.advisory ? ', advisory' : ''}`);
    for (const e of g.examples) lines.push(`  ${e.agent} turn ${e.turn} p ${Math.round(e.p * 100) / 100}${e.call ? ` (call ${e.call})` : ''}: ${e.note}`);
  }
  return lines.join('\n');
}
