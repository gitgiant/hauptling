// Goal panel (PRD "Software Factory", part 4): a goal's state, blocks, budget, planner and task graph, above its cards.
// Pure DOM building from the board snapshot's `goals`; `h` is app.js's element helper, `act` posts /dash/do/<call>.
import { mapLine } from './maps.js';
import { graphLayout, taskGraph } from './taskgraph.js';

export { graphLayout };

/** A goal's state as one short line. */
export function goalLine(g) {
  const st = { planning: 'planning', approval: 'waiting for your approval', running: 'running', final: `final gate${g.final?.stage && g.final.stage !== 'gate' ? ` (${g.final.stage})` : ''}`, verifying: 'final review', done: 'done', killed: 'killed', adopted: 'adopted by a delegator session' }[g.state] || g.state;
  return `${st}${g.paused ? ' · paused' : ''} · ${g.merged}/${g.tasks.length} merged · amendments ${g.amendments}/${g.amend_limit}`;
}

/**
 * Minor gaps of the final review (PRD part 4, "Faster goal endings"): carried to the end while the goal runs, then
 * left to one follow-up task (or listed only, with no budget left). Empty without any.
 */
export function followupLine(g) {
  const minor = g.minor || [];
  if (!minor.length) return '';
  const f = g.followup;
  const what = g.state !== 'done' || !f ? 'kept for a follow-up after the goal' : f.agent ? `follow-up task ${f.state || 'queued'}:` : f.budget ? `follow-up task not started${f.error ? ` (${f.error})` : ''}` : 'listed only: no budget left for a follow-up';
  return `${minor.length} minor gap(s) (${minor.map(x => x.id).join(', ')}), ${what}`;
}

/** Goals whose delegator has left the board (done, killed): their history, newest first. */
export function endedGoals(goals, active) {
  return goals.filter(g => !active.has(g.id)).sort((a, b) => String(b.done_at).localeCompare(String(a.done_at)));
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

const until = (iso) => { const m = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60e3)); return m < 60 ? `${m} min` : m < 2880 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.round(m / 1440)} days`; };
const money = (b) => (b.unit === 'usd' ? `$${b.used.toFixed(2)} / $${b.cap.toFixed(2)}` : `${Math.round(b.used / 1e3)}k / ${Math.round(b.cap / 1e3)}k tok`);

/** Collapsed planner notes section (plain text only, never innerHTML); null when there are no notes. */
export function plannerNotesBox(h, g) {
  if (!g?.notes) return null;
  const when = g.notes_at ? ` (written ${g.notes_at.replace('T', ' ').replace(/\.\d+Z$/, 'Z')})` : '';
  return h('details', { class: 'goal-notes' },
    h('summary', { text: `Planner notes${when}` }),
    h('pre', { text: g.notes }));
}

export function goalPanel(h, g, { act, select, selected }) {
  const ask = (what, label) => { const text = prompt(label); if (text && text.trim()) act(what, { goal: g.id, text: text.trim() }, `Sent to goal ${g.id}`); };
  const live = !['done', 'killed'].includes(g.state);
  const blocks = g.blocks.map(b => h('div', { class: `goal-block k-${b.kind}`, role: 'alert' },
    h('strong', { text: b.kind === 'approval' ? 'Plan waiting: ' : `${b.pause ? 'Paused' : 'Blocked'} (${b.kind}): ` }), h('span', { text: b.text }),
    b.kind === 'approval' ? [
      h('button', { type: 'button', onclick: () => act('goal.approve', { goal: g.id }, `Goal ${g.id}: plan approved`) }, 'Approve'),
      h('button', { type: 'button', onclick: () => ask('goal.revise', 'What should the planner change?') }, 'Revise'),
    ] : b.kind === 'protected' && b.agent ? h('button', { type: 'button', onclick: () => act('allow', { agent: b.agent }, `${b.agent}: allowed`) }, 'Allow merge')
      : b.kind === 'budget' || b.kind === 'points' ? h('button', { type: 'button', onclick: () => { const v = prompt('New budget ($20, 5M tokens, or points such as claude:40pt/5h,claude:300pt/total):'); if (v) act('goal.raise', { goal: g.id, budget: v.trim() }, `Goal ${g.id}: budget raised`); } }, 'Raise budget')
        : b.kind === 'approval' ? null : h('button', { type: 'button', title: 'Clear the block (a blocked final gate runs again)', onclick: () => act('goal.raise', { goal: g.id }, `Goal ${g.id}: unblocked`) }, 'Clear')));
  const meter = (b, label, title) => h('div', { class: `goal-budget${b.over ? ' over' : b.warn ? ' warn' : ''}`, title },
    h('span', { class: 'fill', style: `width:${Math.min(100, b.pct)}%` }), h('span', { class: 'label', text: label }));
  // Usage-window points: one bar per cap (PRD "Software Factory" part 4, Budget).
  const bar = !g.budget ? null : g.budget.unit === 'points'
    ? g.budget.caps.map(u => meter(u, `${u.vendor} ${u.per === 'total' ? 'total' : `/${u.per}`}: ${Math.round(u.used * 10) / 10} / ${u.pt} pt · ${u.pct}%${u.resets_at ? ` · resets in ${until(u.resets_at)}` : ''}`,
      `Points of ${u.vendor}'s ${u.per === 'total' ? 'windows charged to this goal overall' : `${u.per} window charged to this goal in the current period`}`))
    : meter(g.budget, `${money(g.budget)} · ${g.budget.pct}%`, `Budget: ${money(g.budget)} (${g.budget.pct}%)`);
  const estimate = g.estimate && live ? h('p', { class: 'goal-facts', title: 'The last submitted plan or amendment, estimated from past tasks', text: `Last plan ${g.estimate}` }) : null;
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
    h('button', { type: 'button', 'aria-pressed': String(Boolean(g.approve_amend)), title: g.approve_amend ? 'Amendments wait for your approval (small ones don\'t): click to apply them at once, a waiting one too' : 'Amendments apply at once: click to have them wait for your approval (small ones don\'t)',
      onclick: () => act('goal.set', { goal: g.id, approveAmendments: !g.approve_amend }, `Goal ${g.id}: approve amendments ${g.approve_amend ? 'off' : 'on'}`) }, `Approve amendments: ${g.approve_amend ? 'on' : 'off'}`),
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
  const verdict = g.verdict ? h('ul', { class: 'goal-verdict' }, g.requirements.map(r => { const v = g.verdict.find(x => x.id === r.id); const minor = v && !v.met && v.severity === 'minor'; return h('li', { class: v?.met ? 'met' : minor ? 'minor' : 'gap', text: `${r.id} ${v?.met ? '✓' : minor ? '~' : '✗'} ${r.text}${v && !v.met ? ` — ${minor ? 'minor: ' : ''}${v.reason}` : ''}` }); })) : null;
  const follow = followupLine(g);
  const followBox = follow ? h('p', { class: 'goal-followup' }, follow, g.followup?.agent ? [' ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); select(g.followup.agent); }, text: g.followup.agent })] : null, g.followup?.pr ? [' ', h('a', { href: g.followup.pr, target: '_blank', rel: 'noopener', text: 'PR' })] : null) : null;
  const notesBox = plannerNotesBox(h, g);
  return h('div', { class: `goal-panel g-${g.state}`, 'data-goal': g.id },
    h('p', { class: 'goal-line' }, h('strong', { text: g.title }), ' · ', h('span', { text: goalLine(g) })),
    blocks, bar, estimate, facts, roles, g.tasks.length ? taskGraph(h, g.tasks, { select, selected, label: `Task graph of goal ${g.id}` }) : null, taskTable, verdict, followBox, controls, specBox, notesBox);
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
