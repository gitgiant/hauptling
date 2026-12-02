// Plan panel (PRD "Software Factory" part 2, dashboard): one of an interactive delegator's plans above its cards:
// state, task graph, tasks with their map batches, and Retry, Detach and Cancel.
// Pure DOM building from the board snapshot's `plans`; `h` is app.js's element helper, `act` posts /dash/do/<call>.
import { batchButtons, mapLine } from './maps.js';
import { taskGraph } from './taskgraph.js';

const LOST = ['killed', 'failed', 'closed', 'exited'];
/** Panels a person opened or closed, by plan id: the board is rebuilt on every snapshot. */
const toggled = new Map();

/** A plan's state as one short line. */
export function planLine(p) {
  return `${p.state} · ${p.merged}/${p.tasks.length} merged`;
}

/** Plans that ended (done or cancelled), newest first: the board's Recent. A group shows only the others. */
export function endedPlans(plans) {
  return plans.filter(p => p.state !== 'active').sort((a, b) => String(b.ended_at).localeCompare(String(a.ended_at)));
}

/** One plan as a collapsible panel, open while the plan is active. `svg` and `confirm` are injectable for tests. */
export function planPanel(h, p, { act, select, selected = null, svg, confirm = (text) => globalThis.confirm(text) }) {
  const live = p.state === 'active';
  const button = (text, title, onclick) => h('button', { type: 'button', class: 'minibtn', title, onclick }, text);
  const retry = (t) => { if (confirm(`Retry task ${t.task}?${t.state === 'exited' ? ' Its exited worker is killed first: uncommitted work is lost.' : ''}`)) act('plan.retry', { plan: p.plan, task: t.task }, `${t.task}: retry`); };
  const detach = (t) => { if (confirm(`Detach task ${t.task}? It stops waiting for ${t.dependsOn.join(', ')}.`)) act('plan.detach', { plan: p.plan, task: t.task }, `${t.task}: detach`); };
  const row = (t) => h('li', {},
    h('div', { class: 'plan-row' },
      t.agent
        ? h('a', { href: '#', class: `mono${selected === t.agent ? ' selected' : ''}`, title: t.agent, onclick: (e) => { e.preventDefault(); select(t.agent); } }, t.task)
        : h('span', { class: 'mono', text: t.task }),
      h('span', { text: t.state || 'not started' }),
      t.pr ? h('a', { href: t.pr, target: '_blank', rel: 'noopener', text: 'PR' }) : null,
      t.status ? h('span', { class: 'plan-status', text: t.status }) : null,
      live && LOST.includes(t.state) ? button('Retry', 'Spawn it again', () => retry(t)) : null,
      live && t.dependsOn?.length && t.state !== 'merged' ? button('Detach', 'Let it go on from base without waiting for its dependencies', () => detach(t)) : null),
    t.map ? h('div', { class: 'plan-map' }, h('p', { title: t.map.digest || null, text: mapLine(t.map) }), batchButtons(h, t.map.batches, { select, selected })) : null);
  return h('details', {
    class: `plan-panel p-${p.state}`, 'data-plan': p.plan, open: toggled.get(p.plan) ?? live,
    ontoggle: (e) => { if (toggled.has(p.plan) || e.target.open !== live) toggled.set(p.plan, e.target.open); },
  },
    h('summary', {}, h('strong', { text: p.title || p.plan }), ' · ', h('span', { text: planLine(p) })),
    p.tasks.length ? taskGraph(h, p.tasks, { select, selected, svg, label: `Task graph of plan ${p.plan}` }) : null,
    h('ul', { class: 'plan-tasks' }, p.tasks.map(row)),
    live ? h('div', { class: 'goal-controls' }, button('Cancel plan', 'Kills its unstarted tasks; running and merged work stays',
      () => { if (confirm(`Cancel plan ${p.title || p.plan}? Its unstarted tasks are killed.`)) act('plan.cancel', { plan: p.plan }, `Plan ${p.plan} cancelled`); })) : null);
}
