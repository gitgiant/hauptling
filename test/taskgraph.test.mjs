import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { activitySubtitle, compactDuration, graphLayout, reviewBadge, taskGraph, taskTooltip, tickTaskGraph } from '../web/dashboard/taskgraph.js';
import { graphLayout as goalsGraphLayout, goalPanel } from '../web/dashboard/goals.js';
import { planPanel } from '../web/dashboard/plans.js';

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
  assert.ok(edges.every(e => /^M\d+ /.test(e.attrs.d)));
  assert.deepEqual(edges.map(e => e.attrs.class), ['edge', 'edge edge-blocking', 'edge'],
    'unmerged dependency (db -> ui) is dashed amber; merged dependencies (api -> ui, api -> map) stay plain');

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
  assert.equal(nodes[3].kids[2].kids[0], 'map-items-very-long-name');
  assert.equal(nodes[3].kids[3].kids[0], 'working · 1/2 batches');
  assert.equal(wrap.kids.filter(k => k.tag === 'button').length, 0, 'no review buttons when no task has a review');
});

test('taskGraph renders review states (none, in progress, approved, changes) and clicks focus the reviewer', () => {
  const picked = [];
  const tasks = [
    { task: 'none', agent: 'claude_sonnet_0001a', state: 'working', dependsOn: [] },
    { task: 'queued-rev', agent: 'claude_sonnet_0002b', state: 'done', dependsOn: [],
      review: { reviewer: 'codex_gpt-5.5_r1q01', round: 1, state: 'queued', verdict: null } },
    { task: 'wait-rev', agent: 'claude_sonnet_0003c', state: 'done', dependsOn: [],
      review: { reviewer: 'codex_gpt-5.5_r2w02', round: 2, state: 'waiting for codex reset', verdict: null } },
    { task: 'active-rev', agent: 'claude_sonnet_0004d', state: 'done', dependsOn: ['none'],
      review: { reviewer: 'agy_gemini_r3a03', round: 3, state: 'reviewing', verdict: null } },
    { task: 'passed', agent: 'claude_sonnet_0005e', state: 'merged', dependsOn: ['queued-rev'],
      review: { reviewer: 'codex_gpt-5.5_r4p04', round: 1, state: 'approved', verdict: 'approve', summary: 'Clean change.\nTests look good.' } },
    { task: 'failed-rev', agent: 'claude_sonnet_0006f', state: 'working', dependsOn: ['wait-rev'],
      review: { reviewer: 'agy_gemini_r5c05', round: 2, state: 'changes', verdict: 'changes', summary: 'Fix null guard on empty input' } },
  ];

  const wrap = taskGraph(mk, tasks, {
    select: (id) => picked.push(id),
    selected: 'agy_gemini_r3a03',
    svg: mk,
  });

  const svg = wrap.kids[0];
  const nodes = svg.kids.filter(k => k.tag === 'g');
  assert.equal(nodes.length, 6, 'still one SVG node per task');
  const buttons = wrap.kids.filter(k => k.tag === 'button');
  assert.equal(buttons.length, 5, 'no button for task without review; one per reviewed task');

  // In-progress states show the magnifier+spinner SVG and expected tooltips/aria-labels.
  const [bQueued, bWait, bActive, bApproved, bChanges] = buttons;
  for (const b of [bQueued, bWait, bActive]) {
    assert.equal(b.attrs.type, 'button');
    assert.match(b.attrs.class, /\breview-btn r-progress\b/);
    const ico = b.kids[0];
    assert.equal(ico.tag, 'svg');
    assert.equal(ico.attrs.class, 'review-ico');
    assert.equal(ico.attrs['aria-hidden'], 'true');
    assert.deepEqual(ico.kids.map(k => k.attrs.class), ['review-ring', 'review-lens', 'review-handle']);
  }
  assert.equal(bQueued.attrs.title, 'r1q01 · round 1 · queued');
  assert.equal(bQueued.attrs['aria-label'], 'queued-rev review: r1q01 · round 1 · queued');
  assert.equal(bWait.attrs.title, 'r2w02 · round 2 · waiting for codex reset');
  assert.equal(bActive.attrs.title, 'r3a03 · round 3 · reviewing');
  assert.match(bActive.attrs.class, /\bselected\b/, 'selected reviewer highlights its review button');
  assert.doesNotMatch(nodes[3].attrs.class, /\bselected\b/, 'task node is not highlighted when reviewer is selected');

  // Approved and changes requested show thumbs and single-line summary tooltips.
  assert.equal(bApproved.attrs.class, 'review-btn r-approve');
  assert.equal(bApproved.kids[0], '👍');
  assert.equal(bApproved.attrs.title, 'round 1 · r4p04 · approved — Clean change. Tests look good.');
  assert.equal(bApproved.attrs['aria-label'], 'passed review: round 1 · r4p04 · approved — Clean change. Tests look good.');

  assert.equal(bChanges.attrs.class, 'review-btn r-changes');
  assert.equal(bChanges.kids[0], '👎');
  assert.equal(bChanges.attrs.title, 'round 2 · r5c05 · changes requested — Fix null guard on empty input');
  assert.equal(bChanges.attrs['aria-label'], 'failed-rev review: round 2 · r5c05 · changes requested — Fix null guard on empty input');

  // Clicking review buttons focuses the reviewer, while clicking the task node focuses the implementer.
  bQueued.attrs.onclick();
  bApproved.attrs.onclick();
  bChanges.attrs.onclick();
  nodes[4].attrs.onclick();
  assert.deepEqual(picked, ['codex_gpt-5.5_r1q01', 'codex_gpt-5.5_r4p04', 'agy_gemini_r5c05', 'claude_sonnet_0005e']);

  // Stuck state also renders thumbs-down; null returns null.
  assert.equal(reviewBadge(null), null);
  const stuck = reviewBadge({ reviewer: 'codex_m_z9z9z', round: 4, state: 'stuck', verdict: 'changes' });
  assert.equal(stuck.kind, 'changes');
  assert.equal(stuck.icon, '👎');
  assert.equal(stuck.tooltip, 'round 4 · z9z9z · changes requested');
});

test('planPanel and goalPanel wire review button clicks to select(reviewer)', () => {
  const picked = [];
  const taskWithReview = {
    task: 'api', agent: 'claude_a_11111', state: 'done', dependsOn: [], covers: ['R1'], is: {},
    review: { reviewer: 'codex_r_22222', round: 1, state: 'reviewing', verdict: null },
  };
  const all = (n, pred, out = []) => {
    if (n && typeof n === 'object') {
      if (pred(n)) out.push(n);
      for (const k of n.kids || []) all(k, pred, out);
    }
    return out;
  };
  const pp = planPanel(mk, { plan: 'p_1', title: 'P', state: 'active', merged: 0, tasks: [taskWithReview] }, {
    act: () => {}, select: (id) => picked.push(`plan:${id}`), selected: null, svg: mk,
  });
  const gp = goalPanel(mk, {
    id: 'g_1', title: 'G', state: 'running', paused: 0, merged: 0, amendments: 0, amend_limit: 3,
    blocks: [], requirements: [{ id: 'R1', text: 'R1' }], tasks: [taskWithReview], spec: '',
  }, { act: () => {}, select: (id) => picked.push(`goal:${id}`), selected: null, svg: mk });

  const planBtns = all(pp, x => x.tag === 'button' && /\breview-btn\b/.test(x.attrs.class || ''));
  const goalBtns = all(gp, x => x.tag === 'button' && /\breview-btn\b/.test(x.attrs.class || ''));
  assert.equal(planBtns.length, 1);
  assert.equal(goalBtns.length, 1);
  planBtns[0].attrs.onclick();
  goalBtns[0].attrs.onclick();
  assert.deepEqual(picked, ['plan:codex_r_22222', 'goal:codex_r_22222']);
});

test('taskGraph renders one activity icon per node for all 10 kinds, formatted subtitles, vendor+host chips, tooltips, PR links, and live ticks', () => {
  const now = Date.parse('2026-12-03T12:00:00.000Z');
  const minsAgo = (m) => new Date(now - m * 60e3).toISOString();
  const minsFromNow = (m) => new Date(now + m * 60e3).toISOString();
  const picked = [];

  const tasks = [
    { task: 't-build', agent: 'a_1', state: 'working', vendor: 'agy', host: 'old', dependsOn: [],
      activity: { kind: 'building', since: minsAgo(4) } },
    { task: 't-tests', agent: 'a_2', state: 'working', vendor: 'claude', host: 'gpu-box', dependsOn: [],
      activity: { kind: 'tests', progress: { done: 2, total: 5 }, since: minsAgo(2) }, testRounds: 2 },
    { task: 't-gate', agent: 'a_3', state: 'done', vendor: 'codex', host: 'old', dependsOn: ['t-merged'],
      pr: 'https://github.com/gitgiant/hauptling/pull/48', prNumber: 48,
      spent: { usd: 0.31, tokens: 85e3, estimated: true }, retries: 1, testRounds: 3,
      activity: { kind: 'gate', progress: { done: 3, total: 7 }, since: minsAgo(6), detail: 'test/core.test.mjs' } },
    { task: 't-gate-time', agent: 'a_4', state: 'done', vendor: 'claude', host: 'old', dependsOn: [],
      activity: { kind: 'gate', since: minsAgo(6) } },
    { task: 't-rev', agent: 'a_5', state: 'done', vendor: 'agy', host: 'old', dependsOn: ['t-build'],
      activity: { kind: 'review', round: 2, verdict: null, since: minsAgo(3) },
      review: { reviewer: 'codex_m_rev01', round: 2, state: 'reviewing', verdict: null } },
    { task: 't-quota', agent: 'a_6', state: 'queued', vendor: 'agy', host: 'old', dependsOn: [],
      activity: { kind: 'quota', resets_at: minsFromNow(238), since: minsAgo(10), detail: 'waiting for agy 5h reset' } },
    { task: 't-dep', agent: 'a_7', state: 'waiting', vendor: 'claude', host: 'old', dependsOn: ['t-gate'],
      activity: { kind: 'dep', since: minsAgo(15), detail: 'waiting on t-gate' } },
    { task: 't-blocked', agent: 'a_8', state: 'blocked', vendor: 'codex', host: 'old', dependsOn: [],
      activity: { kind: 'blocked', label: 'stuck', since: minsAgo(12), detail: 'idle 12m' } },
    { task: 't-merging', agent: 'a_9', state: 'done', vendor: 'claude', host: 'old', dependsOn: [],
      activity: { kind: 'merging', since: minsAgo(1) } },
    { task: 't-merged', agent: 'a_10', state: 'merged', vendor: 'agy', host: 'old', dependsOn: [], is: { merged: true },
      pr: 'https://github.com/gitgiant/hauptling/pull/41',
      activity: { kind: 'merged', since: minsAgo(30) } },
    { task: 't-merged-rev', agent: 'a_11', state: 'merged', vendor: 'claude', host: 'old', dependsOn: [], is: { merged: true },
      activity: { kind: 'merged', since: minsAgo(25) },
      review: { reviewer: 'codex_m_rev02', round: 1, state: 'approved', verdict: 'approve', summary: 'Ship it' } },
    { task: 't-failed', agent: 'a_12', state: 'failed', vendor: 'codex', host: 'old', dependsOn: [],
      activity: { kind: 'failed', label: 'failed', since: minsAgo(8), detail: 'exit 1' } },
  ];

  const wrap = taskGraph(mk, tasks, { select: (id) => picked.push(id), svg: mk, now });
  const svg = wrap.kids[0];
  const nodes = svg.kids.filter(k => k.tag === 'g');
  assert.equal(nodes.length, tasks.length);

  // Strictly ONE icon per node (either .act-badge or .review-btn), never a row.
  const badges = wrap.kids.filter(k => k.tag === 'span' && /\bact-badge\b/.test(k.attrs.class || ''));
  const revBtns = wrap.kids.filter(k => k.tag === 'button' && /\breview-btn\b/.test(k.attrs.class || ''));
  assert.equal(badges.length + revBtns.length, tasks.length, 'exactly one activity icon per node');
  assert.equal(revBtns.length, 2, 'only t-rev (🔍) and t-merged-rev (👍) render clickable review buttons');
  assert.equal(revBtns[1].kids[0], '👍', 'merged task with approved review keeps 👍 clickable reviewer button');
  assert.deepEqual(
    badges.map(b => b.kids[0].attrs.class),
    ['act-ico ico-building', 'act-ico ico-tests', 'act-ico ico-gate', 'act-ico ico-gate',
      'act-ico ico-quota', 'act-ico ico-dep', 'act-ico ico-blocked', 'act-ico ico-merging',
      'act-ico ico-merged', 'act-ico ico-failed'],
  );
  assert.ok(badges.every(b => b.attrs['aria-hidden'] === 'true'), 'non-interactive activity badges are decorative');

  // Subtitles match PRD examples.
  const subOf = (i) => nodes[i].kids[3].kids[0];
  assert.equal(subOf(0), 'building · 4m');
  assert.equal(subOf(1), 'tests · 2/5 · 2m');
  assert.equal(subOf(2), 'gate · 3/7 · 6m');
  assert.equal(subOf(3), 'gate · 6m');
  assert.equal(subOf(4), 'review r2 · 3m');
  assert.equal(subOf(5), 'quota · 3h58m');
  assert.equal(subOf(6), 'dep · 15m');
  assert.equal(subOf(7), 'stuck · 12m');
  assert.equal(subOf(8), 'merging · 1m');
  assert.equal(subOf(9), 'merged');
  assert.equal(subOf(10), 'merged');
  assert.equal(subOf(11), 'failed');
  assert.equal(activitySubtitle({ activity: { kind: 'review', round: 2 } }, now).text, 'review r2');
  assert.equal(activitySubtitle({ activity: { kind: 'gate', progress: { done: 3, total: 7 } } }, now).text, 'gate · 3/7');

  // Vendor + host chip on nodes (`agy · old`), keeping `<g>` count 1:1 with tasks.
  assert.equal(nodes[0].kids[4].attrs.class, 'chip-bg');
  assert.equal(nodes[0].kids[5].attrs.class, 'vdot v-agy');
  assert.equal(nodes[0].kids[6].kids[0], 'agy · old');

  // Tooltip carries full activity, vendor·host, cost, retries, test rounds, and PR number.
  const gateTip = nodes[2].attrs['aria-label'];
  assert.match(gateTip, /t-gate: gate · 3\/7 · 6m/);
  assert.match(gateTip, /codex · old/);
  assert.match(gateTip, /~\$0\.31/);
  assert.match(gateTip, /retried 1×/);
  assert.match(gateTip, /3 test rounds/);
  assert.match(gateTip, /PR #48/);
  assert.equal(nodes[2].kids[0].kids[0], gateTip);

  // PR links are sibling <a> elements (keyboard reachable, don't steal node click-to-focus).
  const prLinks = wrap.kids.filter(k => k.tag === 'a' && k.attrs.class === 'tg-pr');
  assert.equal(prLinks.length, 2);
  assert.equal(prLinks[0].attrs.href, 'https://github.com/gitgiant/hauptling/pull/48');
  assert.equal(prLinks[0].attrs.target, '_blank');
  assert.match(prLinks[0].attrs.rel, /noopener/);
  assert.equal(prLinks[0].kids[0], '#48');
  assert.match(prLinks[0].attrs['aria-label'], /t-gate.*PR #48/);
  assert.equal(prLinks[1].kids[0], '#41', 'PR number extracted from URL when prNumber is omitted');
  nodes[2].attrs.onclick();
  assert.deepEqual(picked, ['a_3'], 'clicking the node still focuses its agent');

  // Edges: t-merged -> t-gate is plain; t-build -> t-rev and t-gate -> t-dep are dashed amber.
  const edges = svg.kids.filter(k => k.tag === 'path');
  assert.deepEqual(edges.map(e => e.attrs.class), ['edge', 'edge edge-blocking', 'edge edge-blocking']);

  // Live ticking updates countdowns and elapsed times without full re-render.
  const quotaSub = nodes[5].kids[3];
  const gateSub = nodes[3].kids[3];
  const fakeEl = (node) => ({
    getAttribute: (k) => node.attrs[k] ?? null,
    textContent: node.kids[0],
  });
  const fakeQuota = fakeEl(quotaSub);
  const fakeGate = fakeEl(gateSub);
  tickTaskGraph({ querySelectorAll: () => [fakeQuota, fakeGate] }, now + 120e3);
  assert.equal(fakeQuota.textContent, 'quota · 3h56m');
  assert.equal(fakeGate.textContent, 'gate · 8m');

  // Compact duration edge cases and token-only cost fallback.
  assert.equal(compactDuration(45e3), '45s');
  assert.equal(compactDuration(3600e3), '1h');
  assert.equal(compactDuration(25 * 3600e3), '1d1h');
  assert.match(taskTooltip({ task: 'x', spent: { usd: 0, tokens: 90e3 } }), /90k tok/);
});

test('style.css supports reduced motion, dashed-amber blocking edges, and light/dark variables for task graph', () => {
  const css = readFileSync(new URL('../web/dashboard/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.goal-graph \.edge\.edge-blocking\s*\{[^}]*stroke:\s*var\(--warn\)[^}]*stroke-dasharray:/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.act-ring\s*\{[^}]*animation:\s*none/);
  assert.match(css, /:root\[data-theme=light\]/);
  assert.match(css, /\.goal-graph-wrap \.tg-pr:focus-visible/);
});
