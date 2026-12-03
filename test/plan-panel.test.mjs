import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flags } from '../src/agents.mjs';
import { planLine, planPanel } from '../web/dashboard/plans.js';

const mk = (tag, attrs = {}, ...kids) => ({ tag, attrs, kids: kids.flat(Infinity).filter(k => k != null && k !== false) });
const all = (n, pred, out = []) => {
  if (n && typeof n === 'object') {
    if (pred(n)) out.push(n);
    for (const k of n.kids) all(k, pred, out);
  }
  return out;
};
const text = (n) => (typeof n === 'string' ? n : `${n.attrs.text ?? ''}${n.kids.map(text).join('')}`);
const buttons = (n, label) => all(n, x => x.tag === 'button' && text(x) === label);

/** A task or batch row as the snapshot sends it: `is`, from Agents. */
const flagged = (t) => ({ ...t, is: flags(t.state ? { state: t.state } : null), ...(t.map ? { map: { ...t.map, batches: t.map.batches.map(flagged) } } : {}) });
const withFlags = (p) => ({ ...p, tasks: p.tasks.map(flagged) });
const plan = (over = {}) => ({
  plan: 'p_1', title: 'Panels', state: 'active', delegator: 'd_1', merged: 1,
  tasks: [
    { task: 'api', agent: 'a_api', state: 'merged', dependsOn: [], pr: 'https://x/pr/4' },
    { task: 'db', agent: 'a_db', state: 'killed', dependsOn: [], status: 'gave up' },
    { task: 'ui', agent: 'a_ui', state: 'waiting', dependsOn: ['api'] },
    { task: 'items', agent: null, state: null, dependsOn: [], map: { kind: 'items', items: 4, batches: [{ task: 'items.1', agent: 'a_b1', state: 'merged', items: 2 }, { task: 'items.2', agent: null, state: null, items: 2 }] } },
    { task: 'script', agent: 'a_s', state: 'working', dependsOn: [], map: { kind: 'script', state: 'full', counts: { ok: 9, failed: 1 }, batches: [] } },
  ],
  ...over,
});
function render(p, { yes = true } = {}) {
  const calls = [], picked = [], asked = [];
  const el = planPanel(mk, withFlags(p), { act: (name, args) => calls.push([name, args]), select: (id) => picked.push(id), selected: null, svg: mk, confirm: (q) => { asked.push(q); return yes; } });
  return { el, calls, picked, asked };
}

test('planPanel shows title, state, merged/total, and is open while active', () => {
  assert.equal(planLine(plan()), 'active · 1/5 merged');
  const { el } = render(plan());
  assert.equal(el.tag, 'details');
  assert.equal(el.attrs.open, true);
  assert.equal(text(el.kids[0]), 'Panels · active · 1/5 merged');
  assert.equal(render(plan({ plan: 'p_2', state: 'done' })).el.attrs.open, false);
});

test('planPanel remembers a panel a person closed', () => {
  const p = plan({ plan: 'p_3' });
  const { el } = render(p);
  el.attrs.ontoggle({ target: { open: true } });
  el.attrs.ontoggle({ target: { open: false } });
  assert.equal(render(p).el.attrs.open, false);
});

test('graph has a node per task; graph and list clicks select the agent, merged ones too', () => {
  const { el, picked } = render(plan());
  const nodes = all(el, x => x.tag === 'g');
  assert.equal(nodes.length, 5);
  nodes[0].attrs.onclick();
  const link = all(el, x => x.tag === 'a' && text(x) === 'api')[0];
  link.attrs.onclick({ preventDefault() {} });
  assert.deepEqual(picked, ['a_api', 'a_api']);
  assert.equal(all(el, x => x.tag === 'a' && x.attrs.href === 'https://x/pr/4').length, 2,
    'PR link appears in both the task graph node and the task list row');
  assert.match(text(el), /gave up/);
});

test('a map task shows its batches, a script map its counts', () => {
  const { el, picked } = render(plan());
  const batches = all(el, x => x.tag === 'button' && /\bmb\b/.test(x.attrs.class));
  assert.deepEqual(batches.map(text), ['items.1 merged', 'items.2 —']);
  assert.equal(batches[1].attrs.disabled, true);
  batches[0].attrs.onclick();
  assert.deepEqual(picked, ['a_b1']);
  assert.match(text(el), /item map · 1\/2 batches merged/);
  assert.match(text(el), /script map · full run · 9 ok, 1 failed/);
});

test('Retry only for lost tasks, after confirm', () => {
  for (const state of ['killed', 'failed', 'closed', 'exited']) {
    const r = render(plan({ tasks: [{ task: 'db', agent: 'a', state, dependsOn: [] }] }));
    assert.equal(buttons(r.el, 'Retry').length, 1, state);
  }
  const { el, calls, asked } = render(plan());
  assert.equal(buttons(el, 'Retry').length, 1);
  buttons(el, 'Retry')[0].attrs.onclick();
  assert.equal(asked.length, 1);
  assert.deepEqual(calls, [['plan.retry', { plan: 'p_1', task: 'db' }]]);
  const no = render(plan(), { yes: false });
  buttons(no.el, 'Retry')[0].attrs.onclick();
  assert.deepEqual(no.calls, []);
});

test('Detach for an unmerged task with dependencies, after confirm', () => {
  const no = render(plan(), { yes: false });
  buttons(no.el, 'Detach')[0].attrs.onclick();
  assert.equal(no.asked.length, 1);
  assert.deepEqual(no.calls, []);
  const p = plan();
  p.tasks.push({ task: 'done', agent: 'a_d', state: 'merged', dependsOn: ['api'] });
  const { el, calls } = render(p);
  assert.equal(buttons(el, 'Detach').length, 1);
  buttons(el, 'Detach')[0].attrs.onclick();
  assert.deepEqual(calls, [['plan.detach', { plan: 'p_1', task: 'ui' }]]);
});

test('Cancel plan asks confirm first', () => {
  const no = render(plan(), { yes: false });
  buttons(no.el, 'Cancel plan')[0].attrs.onclick();
  assert.equal(no.asked.length, 1);
  assert.deepEqual(no.calls, []);
  const yes = render(plan());
  buttons(yes.el, 'Cancel plan')[0].attrs.onclick();
  assert.deepEqual(yes.calls, [['plan.cancel', { plan: 'p_1' }]]);
});

test('a done or cancelled plan has no controls', () => {
  for (const state of ['done', 'cancelled']) {
    const { el } = render(plan({ state }));
    for (const label of ['Retry', 'Detach', 'Cancel plan']) assert.equal(buttons(el, label).length, 0, `${state}: ${label}`);
  }
});
