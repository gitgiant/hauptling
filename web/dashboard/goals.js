// Goal panel (PRD "Software Factory", part 4): a goal's state, blocks, budget, planner and task graph, above its cards.
// Pure DOM building from the board snapshot's `goals`; `h` is app.js's element helper, `act` posts /dash/do/<call>.
import { mapLine, mapShort } from './maps.js';

const SVG = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  for (const k of kids) if (k != null) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
};

/** Task graph layout: columns by dependency depth, rows in plan order. [{task, x, y}] and the size. */
export function graphLayout(tasks, { w = 132, hgt = 34, gx = 36, gy = 12 } = {}) {
  const depth = new Map();
  const of = (name, seen = new Set()) => {
    if (depth.has(name)) return depth.get(name);
    if (seen.has(name)) return 0;
    seen.add(name);
    const t = tasks.find(x => x.task === name);
    const d = t && t.dependsOn.length ? 1 + Math.max(...t.dependsOn.map(n => of(n, seen))) : 0;
    depth.set(name, d);
    return d;
  };
  const rows = new Map();
  const nodes = tasks.map(t => {
    const col = of(t.task);
    const row = rows.get(col) || 0;
    rows.set(col, row + 1);
    return { ...t, col, row, x: col * (w + gx), y: row * (hgt + gy) };
  });
  const cols = Math.max(1, ...nodes.map(n => n.col + 1));
  const maxRows = Math.max(1, ...rows.values());
  return { nodes, w, h: hgt, width: cols * w + (cols - 1) * gx, height: maxRows * hgt + (maxRows - 1) * gy };
}

/** A goal's state as one short line. */
export function goalLine(g) {
  const st = { planning: 'planning', approval: 'waiting for your approval', running: 'running', final: `final gate${g.final?.stage && g.final.stage !== 'gate' ? ` (${g.final.stage})` : ''}`, verifying: 'final review', done: 'done', killed: 'killed', adopted: 'adopted by a delegator session' }[g.state] || g.state;
  return `${st}${g.paused ? ' · paused' : ''} · ${g.merged}/${g.tasks.length} merged · amendments ${g.amendments}/${g.amend_limit}`;
}

/** Goals whose delegator has left the board (done, killed): their history, newest first. */
export function endedGoals(goals, active) {
  return goals.filter(g => !active.has(g.id));
}

const ROLE_NAMES = { plan: 'planner', impl: 'tasks', fix: 'fix tasks', review: 'reviewers', tests: 'test writers', verify: 'final reviewer' };
/** Spend per role, biggest first: "tasks $1.20 (3) · planner $0.40". */
export function roleCosts(byRole) {
  return Object.entries(byRole || {}).sort(([, a], [, b]) => (b.usd - a.usd) || (b.tokens - a.tokens))
    .map(([k, v]) => `${ROLE_NAMES[k] || k} ${v.usd ? `$${v.usd.toFixed(2)}` : `${Math.round(v.tokens / 1e3)}k tok`}${v.n > 1 ? ` (${v.n})` : ''}`).join(' · ');
}

/** What a person may do to one task from the panel. */
export function taskActions(t) {
  const lost = ['killed', 'failed', 'closed', 'exited'].includes(t.state);
  const unstarted = !t.agent || ['queued', 'waiting'].includes(t.state);
  return [
    ...(lost ? ['retry'] : []),
    ...(t.dependsOn.length && t.state !== 'merged' ? ['detach'] : []),
    ...(unstarted || lost ? ['cancel'] : []),
  ];
}

const duration = (a, b) => { const m = Math.round((Date.parse(b) - Date.parse(a)) / 60e3); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };

const money = (b) => (b.unit === 'usd' ? `$${b.used.toFixed(2)} / $${b.cap.toFixed(2)}` : `${Math.round(b.used / 1e3)}k / ${Math.round(b.cap / 1e3)}k tok`);

export function goalPanel(h, g, { act, select, selected }) {
  const ask = (what, label) => { const text = prompt(label); if (text && text.trim()) act(what, { goal: g.id, text: text.trim() }, `Sent to goal ${g.id}`); };
  const live = !['done', 'killed'].includes(g.state);
  const blocks = g.blocks.map(b => h('div', { class: `goal-block k-${b.kind}`, role: 'alert' },
    h('strong', { text: b.kind === 'approval' ? 'Plan waiting: ' : `Blocked (${b.kind}): ` }), h('span', { text: b.text }),
    b.kind === 'approval' ? [
      h('button', { type: 'button', onclick: () => act('goal.approve', { goal: g.id }, `Goal ${g.id}: plan approved`) }, 'Approve'),
      h('button', { type: 'button', onclick: () => ask('goal.revise', 'What should the planner change?') }, 'Revise'),
    ] : b.kind === 'protected' && b.agent ? h('button', { type: 'button', onclick: () => act('allow', { agent: b.agent }, `${b.agent}: allowed`) }, 'Allow merge')
      : b.kind === 'budget' ? h('button', { type: 'button', onclick: () => { const v = prompt('New budget ($20 or 5M tokens):'); if (v) act('goal.raise', { goal: g.id, budget: v.trim() }, `Goal ${g.id}: budget raised`); } }, 'Raise budget')
        : b.kind === 'approval' ? null : h('button', { type: 'button', title: 'Clear the block (a blocked final gate runs again)', onclick: () => act('goal.raise', { goal: g.id }, `Goal ${g.id}: unblocked`) }, 'Clear')));
  const bar = g.budget ? h('div', { class: `goal-budget${g.budget.over ? ' over' : g.budget.warn ? ' warn' : ''}`, title: `Budget: ${money(g.budget)} (${g.budget.pct}%)` },
    h('span', { class: 'fill', style: `width:${Math.min(100, g.budget.pct)}%` }), h('span', { class: 'label', text: `${money(g.budget)} · ${g.budget.pct}%` })) : null;
  const retries = Object.values(g.retries || {}).reduce((n, x) => n + x, 0);
  const p = g.planner;
  const factParts = [
    p ? h('span', { title: p.id, text: `planner ${p.state}${p.warmMinutes != null ? ` (warm ${p.warmMinutes} min)` : ''}` }) : null,
    retries ? h('span', { text: `${retries} retr${retries === 1 ? 'y' : 'ies'}` }) : null,
    g.spent ? h('span', { text: `spent ${g.spent.usd ? `$${g.spent.usd.toFixed(2)}, ` : ''}${Math.round(g.spent.tokens / 1e3)}k tok` }) : null,
    g.issue ? h('span', { text: `issue #${g.issue}` }) : null,
    g.done_at ? h('span', { text: `${g.state} after ${duration(g.created_at, g.done_at)}` }) : null,
  ].filter(Boolean).flatMap((x, i) => (i ? [' · ', x] : [x]));
  const facts = factParts.length ? h('p', { class: 'goal-facts' }, factParts) : null;
  const costs = roleCosts(g.byRole);
  const roles = costs ? h('p', { class: 'goal-facts', title: 'Spend per role' }, `Spend: ${costs}`) : null;
  const controls = live ? h('div', { class: 'goal-controls' },
    p && g.state !== 'adopted' ? h('button', { type: 'button', title: 'A note for the planner (wakes it)', onclick: () => ask('goal.ask', 'Note for the planner:') }, 'Ask planner') : null,
    p ? h('button', { type: 'button', title: 'The planner\'s terminal', onclick: () => select(p.id) }, 'Planner') : null,
    h('button', { type: 'button', onclick: () => act('goal.pause', { goal: g.id, paused: !g.paused }, `Goal ${g.id} ${g.paused ? 'unpaused' : 'paused'}`) }, g.paused ? 'Unpause' : 'Pause'),
    g.state === 'adopted'
      ? h('button', { type: 'button', onclick: () => act('goal.release', { goal: g.id }, `Goal ${g.id} released`) }, 'Release')
      : h('button', { type: 'button', title: 'Drive it from a delegator session: `hauptling resume --delegator ' + g.id + '`', onclick: () => act('goal.adopt', { goal: g.id }, (r) => r?.note || `Goal ${g.id} adopted`) }, 'Adopt'),
    h('button', { type: 'button', title: 'More budget, agents, amendments or retries', onclick: () => {
      const v = prompt('Raise (e.g. "budget $30", "max 4", "amendments 5", "retries 3"):');
      const m = v && /^\s*(budget|max|amendments|retries)\s+(\S+)\s*$/i.exec(v);
      if (m) act('goal.raise', { goal: g.id, [m[1].toLowerCase()]: m[1].toLowerCase() === 'budget' ? m[2] : Number(m[2]) }, `Goal ${g.id}: ${m[1]} raised`);
      else if (v) alert('Write e.g. "budget $30" or "max 4".');
    } }, 'Raise…'),
    h('button', { type: 'button', class: 'danger', onclick: () => { if (confirm(`Kill goal ${g.id}? Its planner and every unmerged task stop; merged work stays.`)) act('goal.kill', { goal: g.id }, `Goal ${g.id} killed`); } }, 'Kill'))
    : h('div', { class: 'goal-controls' }, h('button', { type: 'button', title: 'A new goal with the same spec, repo, limits and budget', onclick: () => { if (confirm(`Start goal "${g.title}" again?`)) act('goal.again', { goal: g.id }, (r) => `Goal ${r?.goal || ''} started`); } }, 'Run again'));
  const TASK_TITLES = { retry: 'Start it again from its brief (may pass the retry limit)', detach: 'Let it go on from base without waiting for its dependencies', cancel: 'Drop it from the plan (only unstarted or lost tasks, nothing depending on it)' };
  const taskTable = g.tasks.length ? h('details', { class: 'goal-tasks' }, h('summary', { text: `Tasks (${g.merged}/${g.tasks.length} merged)` }),
    h('table', {}, h('tbody', {}, g.tasks.map(t => h('tr', {},
      h('td', { class: 'mono', text: t.task }),
      h('td', {}, t.agent ? h('a', { href: '#', onclick: (e) => { e.preventDefault(); select(t.agent); } }, t.state || '—') : '—'),
      h('td', { class: 'goal-map', title: t.map?.digest || '', text: mapLine(t.map) }),
      h('td', { text: t.spent ? (t.spent.usd ? `$${t.spent.usd.toFixed(2)}` : `${Math.round(t.spent.tokens / 1e3)}k tok`) : '' }),
      h('td', {}, t.pr ? h('a', { href: t.pr, target: '_blank', rel: 'noopener', text: 'PR' }) : null),
      h('td', {}, live ? taskActions(t).map(x => h('button', { type: 'button', class: 'minibtn', title: TASK_TITLES[x],
        onclick: () => { if (x !== 'retry' || confirm(`Retry task ${t.task}?`)) act('goal.task', { goal: g.id, task: t.task, action: x }, `${t.task}: ${x}`); } }, x[0].toUpperCase() + x.slice(1))) : null)))))) : null;
  const specBox = h('details', { class: 'goal-spec' }, h('summary', { text: 'Spec and requirements' }),
    g.requirements.length ? h('ul', {}, g.requirements.map(r => h('li', { text: `${r.id}: ${r.text}` }))) : null,
    h('pre', { text: g.spec || '' }),
    live && g.state !== 'adopted' ? h('button', { type: 'button', title: 'Counts as an amendment; the planner replans', onclick: (e) => editSpec(h, e.currentTarget, g, act) }, 'Edit spec') : null);
  const verdict = g.verdict ? h('ul', { class: 'goal-verdict' }, g.requirements.map(r => { const v = g.verdict.find(x => x.id === r.id); return h('li', { class: v?.met ? 'met' : 'gap', text: `${r.id} ${v?.met ? '✓' : '✗'} ${r.text}${v && !v.met ? ` — ${v.reason}` : ''}` }); })) : null;
  return h('div', { class: `goal-panel g-${g.state}`, 'data-goal': g.id },
    h('p', { class: 'goal-line' }, h('strong', { text: g.title }), ' · ', h('span', { text: goalLine(g) })),
    blocks, bar, facts, roles, g.tasks.length ? taskGraph(h, g, { select, selected }) : null, taskTable, verdict, controls, specBox);
}

/** Swaps in a textarea with Save/Cancel under the spec (the board re-renders on the next snapshot anyway). */
function editSpec(h, button, g, act) {
  const box = button.closest('.goal-spec');
  const area = h('textarea', { rows: 14, class: 'goal-spec-edit', 'aria-label': `Spec of goal ${g.id}` });
  area.value = g.spec || '';
  const close = () => { form.replaceWith(); button.hidden = false; };
  const form = h('div', { class: 'goal-spec-form' }, area,
    h('button', { type: 'button', onclick: () => { if (area.value.trim() && area.value !== g.spec) act('goal.spec', { goal: g.id, spec: area.value }, `Goal ${g.id}: spec changed; the planner replans`); close(); } }, 'Save'),
    h('button', { type: 'button', onclick: close }, 'Cancel'));
  button.hidden = true;
  box.append(form);
  area.focus();
}

/** The plan as an SVG graph: a box per task colored by its agent's state; click opens the agent. */
function taskGraph(h, g, { select, selected }) {
  const L = graphLayout(g.tasks);
  const pad = 4;
  const svg = svgEl('svg', { class: 'goal-graph', width: L.width + pad * 2, height: L.height + pad * 2, viewBox: `${-pad} ${-pad} ${L.width + pad * 2} ${L.height + pad * 2}`, role: 'img', 'aria-label': `Task graph of goal ${g.id}` });
  const at = new Map(L.nodes.map(n => [n.task, n]));
  for (const n of L.nodes) for (const d of n.dependsOn) {
    const s = at.get(d);
    if (!s) continue;
    const x1 = s.x + L.w, y1 = s.y + L.h / 2, x2 = n.x, y2 = n.y + L.h / 2, mx = (x1 + x2) / 2;
    svg.append(svgEl('path', { class: 'edge', d: `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}` }));
  }
  for (const n of L.nodes) {
    const label = `${n.task}: ${n.state || 'not started'}${n.map ? ` · ${mapLine(n.map)}` : ''}${n.status ? ` · ${n.status}` : ''}${n.retries ? ` · retried ${n.retries}×` : ''}`;
    const node = svgEl('g', { class: `node s-${n.state || 'none'}${selected && selected === n.agent ? ' selected' : ''}`, transform: `translate(${n.x} ${n.y})`, tabindex: n.agent ? '0' : null, role: n.agent ? 'button' : null, 'aria-label': label },
      svgEl('title', {}, label),
      svgEl('rect', { width: L.w, height: L.h, rx: 6 }),
      svgEl('text', { x: 8, y: 14 }, n.task.length > 18 ? `${n.task.slice(0, 17)}…` : n.task),
      svgEl('text', { x: 8, y: 27, class: 'sub' }, `${n.state || '—'}${n.map ? ` · ${mapShort(n.map)}` : n.covers.length ? ` · ${n.covers.join(',')}` : ''}`.slice(0, 22)));
    if (n.agent) {
      node.addEventListener('click', () => select(n.agent));
      node.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(n.agent); } });
    }
    svg.append(node);
  }
  return h('div', { class: 'goal-graph-wrap' }, svg);
}
