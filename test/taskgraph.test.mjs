import { test } from 'node:test';
import assert from 'node:assert/strict';
import { graphLayout, taskGraph } from '../web/dashboard/taskgraph.js';
import { graphLayout as goalsGraphLayout } from '../web/dashboard/goals.js';

const mk = (tag, attrs = {}, ...kids) => ({ tag, attrs, kids: kids.flat(Infinity).filter(k => k != null) });

test('graphLayout places tasks in columns by dependency depth and rows in plan order', () => {
  const L = graphLayout([
    { task: 'api', dependsOn: [] },
    { task: 'db', dependsOn: [] },
    { task: 'ui', dependsOn: ['api', 'db'] },
    { task: 'docs', dependsOn: ['api'] },
    { task: 'e2e', dependsOn: ['ui', 'docs'] },
  ]);
  assert.deepEqual(L.nodes.map(n => [n.task, n.col, n.row]), [
    ['api', 0, 0],
    ['db', 0, 1],
    ['ui', 1, 0],
    ['docs', 1, 1],
    ['e2e', 2, 0],
  ]);
  assert.equal(L.width, 3 * L.w + 2 * 36);
  assert.equal(L.height, 2 * L.h + 12);
  assert.equal(L.nodes[2].x, L.w + 36);
  assert.equal(L.nodes[1].y, L.h + 12);

  const custom = graphLayout([{ task: 'a', dependsOn: [] }, { task: 'b', dependsOn: ['a'] }], { w: 100, hgt: 20, gx: 10, gy: 5 });
  assert.equal(custom.width, 210);
  assert.equal(custom.height, 20);
  assert.equal(custom.nodes[1].x, 110);

  // Cycle guard and missing dependsOn do not throw.
  const cyc = graphLayout([{ task: 'a', dependsOn: ['b'] }, { task: 'b', dependsOn: ['a'] }, { task: 'c' }]);
  assert.equal(cyc.nodes.length, 3);
  assert.equal(goalsGraphLayout, graphLayout, 'goals.js re-exports graphLayout from taskgraph.js');
});

test('taskGraph draws nodes, edges, state classes, selection, and click/Enter handlers with an injected svg builder', () => {
  const picked = [];
  const tasks = [
    { task: 'api', agent: 'a_api', state: 'merged', dependsOn: [], status: 'PR #4' },
    { task: 'db', agent: 'a_db', state: 'working', dependsOn: [], covers: ['R1', 'R2'], retries: 1 },
    { task: 'ui', agent: null, state: null, dependsOn: ['api', 'db', 'missing'] },
    { task: 'map-items-very-long-name', agent: 'a_map', state: 'working', dependsOn: ['api'], map: { kind: 'items', items: 4, batches: [{ task: 'm.1', state: 'merged', is: { merged: true } }, { task: 'm.2', state: 'working', is: {} }] } },
  ];

  const wrap = taskGraph(mk, tasks, {
    select: (id) => picked.push(id),
    selected: 'a_db',
    label: 'Task graph of plan p_1',
    svg: mk,
  });

  assert.equal(wrap.tag, 'div');
  assert.equal(wrap.attrs.class, 'goal-graph-wrap');
  const svg = wrap.kids[0];
  assert.equal(svg.tag, 'svg');
  assert.equal(svg.attrs.class, 'goal-graph');
  assert.equal(svg.attrs.role, 'img');
  assert.equal(svg.attrs['aria-label'], 'Task graph of plan p_1');

  const edges = svg.kids.filter(k => k.tag === 'path');
  assert.equal(edges.length, 3, 'one edge per known dependency (2 for ui, 1 for map)');
  assert.ok(edges.every(e => e.attrs.class === 'edge' && /^M\d+ /.test(e.attrs.d)));

  const nodes = svg.kids.filter(k => k.tag === 'g');
  assert.equal(nodes.length, 4, 'one node per task');
  assert.equal(nodes[0].attrs.class, 'node s-merged');
  assert.equal(nodes[1].attrs.class, 'node s-working selected');
  assert.equal(nodes[2].attrs.class, 'node s-none');
  assert.equal(nodes[3].attrs.class, 'node s-working');

  // Click and Enter/Space select the agent, including merged agents.
  nodes[0].attrs.onclick();
  let prevented = false;
  nodes[1].attrs.onkeydown({ key: 'Enter', preventDefault: () => { prevented = true; } });
  nodes[1].attrs.onkeydown({ key: 'Escape', preventDefault: () => { throw new Error('should not prevent'); } });
  let spacePrevented = false;
  nodes[3].attrs.onkeydown({ key: ' ', preventDefault: () => { spacePrevented = true; } });
  assert.deepEqual(picked, ['a_api', 'a_db', 'a_map']);
  assert.equal(prevented, true);
  assert.equal(spacePrevented, true);

  // Nodes without an agent are not clickable.
  assert.equal(nodes[2].attrs.role, null);
  assert.equal(nodes[2].attrs.tabindex, null);
  assert.equal(nodes[2].attrs.onclick, undefined);
  assert.equal(nodes[2].attrs.onkeydown, undefined);

  // Title, aria-label, truncation, map line/short, covers, and missing covers.
  assert.match(nodes[0].attrs['aria-label'], /api: merged · PR #4/);
  assert.equal(nodes[0].kids[0].kids[0], nodes[0].attrs['aria-label']);
  assert.equal(nodes[0].kids[3].kids[0], 'merged', 'missing covers does not throw or add a dot');
  assert.match(nodes[1].attrs['aria-label'], /db: working · retried 1×/);
  assert.equal(nodes[1].kids[3].kids[0], 'working · R1,R2');
  assert.equal(nodes[2].kids[3].kids[0], '—');
  assert.match(nodes[3].attrs['aria-label'], /item map · 1\/2 batches merged/);
  assert.equal(nodes[3].kids[2].kids[0], 'map-items-very-lo…');
  assert.equal(nodes[3].kids[3].kids[0], 'working · 1/2 batches');
});
