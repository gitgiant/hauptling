// Map tasks (PRD "Software Factory" part 5) on the dashboard: a map task's progress in one line (goal task table and
// graph, plan panel), and in the detail view of its agents its batches, a script map's counts, digest and kept ledger.
// Pure DOM building from plan show's `map` object; `h` is app.js's element helper.

/** Where a script map's run is, in words. */
const SCRIPT_STATES = { queued: 'queued', sample: 'sample run', full: 'full run', 'sample-failed': 'sample not clean', reported: 'reported' };
const LOST = ['killed', 'failed', 'closed'];

/** A flow's counts: "12 ok, 1 failed, 2 need a look, 3 not attempted" (zeros left out, ok always). */
export function countsText(c) {
  if (!c) return '';
  return [`${c.ok} ok`, c.failed ? `${c.failed} failed` : null, c.look ? `${c.look} need a look` : null, c.pending ? `${c.pending} not attempted` : null].filter(Boolean).join(', ');
}

/** An item map's batches by state: { total, merged, lost, leftovers } (leftovers: batches a follow-up works on). */
export function batchCounts(batches = []) {
  const out = { total: batches.length, merged: 0, lost: 0, leftovers: 0 };
  for (const b of batches) {
    if (b.state === 'merged') out.merged++;
    else if (LOST.includes(b.state)) out.lost++;
    if (b.followup && b.state !== 'merged') out.leftovers++;
  }
  return out;
}

/** A map task's progress in one line, e.g. "item map · 3/5 batches merged · 1 lost · 48 items" or "script map · full run · 9 ok, 1 failed". */
export function mapLine(m) {
  if (!m) return '';
  if (m.kind === 'script') {
    return ['script map', SCRIPT_STATES[m.state] || 'not started', countsText(m.counts), m.followup ? `leftovers: ${m.followup.state || 'not started'}` : ''].filter(Boolean).join(' · ');
  }
  const b = batchCounts(m.batches);
  const items = m.items != null ? `${m.items} items` : m.itemsFrom ? `items from \`${m.itemsFrom.join(' ')}\`` : '';
  if (!b.total) return ['item map', items, 'not fanned out'].filter(Boolean).join(' · ');
  return ['item map', `${b.merged}/${b.total} batches merged`, b.lost ? `${b.lost} lost` : '', b.leftovers ? `${b.leftovers} on leftovers` : '', items].filter(Boolean).join(' · ');
}

/** A few characters for the goal graph's box: "3/5 batches", "9/12 ok", or where a script map's run is. */
export function mapShort(m) {
  if (!m) return '';
  if (m.kind === 'script') return m.counts ? `${m.counts.ok}/${m.counts.total} ok` : SCRIPT_STATES[m.state] || 'script map';
  const b = batchCounts(m.batches);
  return b.total ? `${b.merged}/${b.total} batches` : 'item map';
}

/** A map's batches as small state-colored buttons; a click selects the batch's agent. Null without batches. */
export function batchButtons(h, batches, { select = () => {}, selected = null } = {}) {
  if (!batches?.length) return null;
  return h('p', { class: 'mapbatches' }, batches.map(b => h('button', {
    type: 'button', class: `minibtn mb s-${b.state || 'none'}${selected && selected === b.agent ? ' selected' : ''}`, disabled: b.agent ? null : true,
    title: `${b.task}: ${b.state || 'no agent'}, ${b.items} items${b.followup ? ' (a follow-up on its leftovers)' : ''}${b.status ? ` · ${b.status}` : ''}`,
    onclick: () => b.agent && select(b.agent),
  }, `${b.task}${b.followup ? '+' : ''} ${b.state || '—'}`)));
}

/** The detail view's map block for an agent of a map task (`a.map`: its map, plus `batchTask`/`isFollowup`). */
export function mapBlock(h, m, { select = () => {} } = {}) {
  if (!m) return null;
  const role = m.isFollowup ? ` — this agent finishes ${m.batchTask || m.task}'s leftovers` : m.batchTask ? ` — this agent is ${m.batchTask}` : '';
  return h('div', { class: 'mapbox' },
    h('p', {}, h('b', { text: `Map task ${m.task}: ` }), mapLine(m), role),
    batchButtons(h, m.batches, { select }),
    m.digest ? h('details', { class: 'mapdigest' }, h('summary', { text: `Digest${m.version > 1 ? ` (script v${m.version})` : ''}` }), h('pre', { text: m.digest })) : null,
    m.ledger ? h('p', { class: 'mono empty', title: 'The script map\'s ledger, kept on the host', text: `Ledger: ${m.ledger}` }) : null,
    m.error ? h('p', { class: 'resets', text: m.error }) : null);
}
