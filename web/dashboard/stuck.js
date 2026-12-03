// Standing checks (PRD "Starts never stay stuck" → "Standing checks"): an agent's open [stuck] causes, on its card
// and detail header, and a toast for each new one. `h` (app.js) is passed in, so node:test covers it (test/stuck.test.mjs).
// `noStuck: true` items are legitimate waits (vendor reset, reserve, local endpoint) — shown as "waiting" not "stuck".

/** The agent's open causes: `[{ cause, text, since, noStuck? }]` (the broker sends `stuck` as JSON). */
export function stuckOf(a) {
  if (!a?.stuck) return [];
  try { const v = typeof a.stuck === 'string' ? JSON.parse(a.stuck) : a.stuck; return Array.isArray(v) ? v.filter(s => s && s.text) : []; } catch { return []; }
}

/** One line per open cause, the [stuck] text without the agent id; null when there is none. */
export function stuckLines(h, a) {
  const all = stuckOf(a);
  if (!all.length) return null;
  return h('div', { class: 'stuck', role: 'status' }, ...all.map(s => {
    const label = s.noStuck ? '⏳ waiting:' : `⚠ ${s.text.replace(/^\S+ stuck: /, 'stuck: ')}`;
    return h('div', { class: s.noStuck ? 'waiting' : undefined, title: s.text, text: label });
  }));
}

/**
 * The [stuck] texts on this board not seen on the boards before: the toasts to show. The first board only records
 * what is there (a reload toasts nothing). `seen` is kept by the caller between boards.
 */
export function newStuck(seen, board) {
  const now = (board?.agents || []).flatMap(a => stuckOf(a).map(s => s.text));
  const fresh = seen.primed ? now.filter(t => !seen.texts.has(t)) : [];
  seen.texts = new Set(now);
  seen.primed = true;
  return fresh;
}
