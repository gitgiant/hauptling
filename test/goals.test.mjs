import { raiseBudget } from '../src/cliargs.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadModels } from '../src/models.mjs';
import * as goals from '../src/goals.mjs';
import { settle, setup, plan, planned } from './goal-fakes.mjs';
import * as A from '../src/agents.mjs';

test('pure helpers: budgets, estimates, bisect, verdicts', () => {
  assert.deepEqual(goals.parseBudget('$20'), { usd: 20 });
  assert.deepEqual(goals.parseBudget('5M'), { tokens: 5e6 });
  assert.deepEqual(goals.parseBudget('500k'), { tokens: 5e5 });
  assert.equal(goals.parseBudget(null), null);
  assert.throws(() => goals.parseBudget('lots'), /dollars/);
  assert.deepEqual(goals.bisectNext(['a', 'b', 'c', 'd'], {}), { test: 'b' });
  assert.deepEqual(goals.bisectNext(['a', 'b', 'c', 'd'], { b: 'pass' }), { test: 'c' });
  assert.deepEqual(goals.bisectNext(['a', 'b', 'c', 'd'], { b: 'pass', c: 'fail' }), { culprit: 'c' });
  assert.deepEqual(goals.bisectNext(['a'], {}), { test: 'a' }, 'base fails: even a single goal commit is tested');
  assert.deepEqual(goals.bisectNext(['a'], { a: 'fail' }), { culprit: 'a' });
  assert.deepEqual(goals.bisectNext(['a', 'b'], { a: 'pass', b: 'pass' }), { culprit: null });
  const reqs = [{ id: 'R1', text: 'x' }, { id: 'R2', text: 'y' }];
  assert.throws(() => goals.checkVerdict([{ id: 'R1', met: true }], reqs), /misses R2/);
  assert.throws(() => goals.checkVerdict([{ id: 'R1', met: true }, { id: 'R2', met: false }], reqs), /needs a "reason"/);
  assert.equal(goals.checkVerdict({ requirements: [{ id: 'R1', met: true }, { id: 'R2', met: false, severity: 'blocking', reason: 'no UI' }] }, reqs).length, 2);
  const est = goals.estimatePlan([{ name: 'a', model: 'm', difficulty: 'easy' }, { name: 'b', model: 'n' }], [{ model: 'm', difficulty: 'easy', usd: 1, tokens: 100 }, { model: 'm', difficulty: 'easy', usd: 3, tokens: 300 }]);
  assert.deepEqual(est, { usd: 1, tokens: 100, known: 1, unknown: ['b'] });
  // Map tasks: a script map costs nothing; an item map one task per batch; itemsFrom (batch count unknown) has no estimate.
  const hist = [{ model: 'm', difficulty: 'normal', usd: 2, tokens: 200 }];
  const batches = (t) => (t.map.items ? Math.ceil(t.map.items.length / 10) : null);
  assert.deepEqual(goals.estimatePlan([{ name: 's', model: 'm', map: { script: 'x' } }], hist, undefined, batches), { usd: 0, tokens: 0, known: 1, unknown: [] });
  assert.deepEqual(goals.estimatePlan([{ name: 'i', model: 'm', map: { brief: 'b', items: Array(25).fill('x') } }, { name: 'a', model: 'm' }], hist, undefined, batches), { usd: 8, tokens: 800, known: 2, unknown: [] });
  assert.deepEqual(goals.estimatePlan([{ name: 'f', model: 'm', map: { brief: 'b', itemsFrom: ['ls'] } }], hist, undefined, batches), { usd: 0, tokens: 0, known: 0, unknown: ['f'] });
  assert.deepEqual(goals.estimatePlan([{ name: 'e', model: 'm', map: { brief: 'b', items: [] } }], hist, undefined, batches), { usd: 0, tokens: 0, known: 1, unknown: [] });
  assert.match(goals.renderBrief(plan().tasks[0], plan().requirements), /# api\n\n## Goal\n\nAdd the endpoint\n\n## Acceptance\n\nGET \/x answers 200\n\n## Requirements this task covers\n\n- R1: The API answers\n\n## Checks/);
  assert.equal(goals.checksProveNothing({ status: 'pass', passed: 2, failed: 0 }, { status: 'pass' }), 'they pass on the start point too');
  assert.equal(goals.checksProveNothing({ status: 'pass', passed: 0, failed: 0 }, { status: 'fail' }), 'they ran zero tests');
  assert.equal(goals.checksProveNothing({ status: 'pass', passed: 2, failed: 0 }, { status: 'fail' }), null);
});

test('plan goal fields are valid in any plan: covers checked against requirements, briefs rendered, difficulty picks by rule', async () => {
  const t = await setup();
  const { id: d } = await t.core.call('delegator.start', { repo: 'gitgiant/demo', max: 4 });
  await assert.rejects(t.core.call('plan.submit', { delegator: d, plan: plan({ tasks: [plan().tasks[0]] }) }), /no task covers R2/);
  await assert.rejects(t.core.call('plan.submit', { delegator: d, plan: plan({ tasks: [{ ...plan().tasks[0], covers: ['R9'] }, plan().tasks[1]] }) }), /covers unknown requirement R9/);
  await assert.rejects(t.core.call('plan.submit', { delegator: d, plan: plan({ tasks: [{ ...plan().tasks[0], checks: ['npm test'] }, plan().tasks[1]] }) }), /"checks" must be/);
  await assert.rejects(t.core.call('plan.submit', { delegator: d, plan: plan({ tasks: [{ ...plan().tasks[0], difficulty: 'tricky' }, plan().tasks[1]] }) }), /"difficulty" must be/);
  const r = await t.core.call('plan.submit', { delegator: d, plan: plan({ tasks: [plan().tasks[0], { name: 'ui', goal: 'Show it', paths: ['src/ui/**'], covers: ['R2'], difficulty: 'hard' }] }) });
  await settle();
  const api = t.row(r.tasks[0].id);
  assert.match(api.brief, /## Acceptance\n\nGET \/x answers 200/);
  assert.equal(api.difficulty, 'easy');
  const ui = t.row(r.tasks[1].id);
  assert.equal(ui.difficulty, 'hard');
  assert.equal(ui.model, loadModels(join(tmpdir(), 'none.json')).vendors[ui.vendor].models.find(m => m.tier === 3).id, 'hard → the rule tier');
});

test('a goal end to end: planner plans, tasks merge, final gate, final review, done; the planner parks between turns', async () => {
  const t = await setup();
  const { core, row, goal, host, gh, events } = t;
  const { id: other } = await core.call('delegator.start', { repo: 'gitgiant/other' });
  const r = await core.call('goal.start', { spec: '# Thing\n\nThe API answers; the UI shows it.', repo: 'gitgiant/demo', max: 3 });
  await settle();
  assert.equal(r.state, 'planning');
  const p = row(r.planner);
  assert.equal(p.role, 'plan');
  assert.equal(p.vendor, 'claude');
  assert.equal(p.model, 'opus-5-5', 'Claude\'s top tier (the first one)');
  assert.equal(p.state, 'working');
  assert.equal(host.state.env[r.planner].CLAUDE_CODE_PROMPT_CACHE_TTL, '1h', 'the planner\'s cache outlasts the warm window');
  assert.match(host.inputs.find(x => x.includes('# Planner for goal')), /hauptling goal submit[\s\S]*## Spec\n\n# Thing/);
  // A goal is a delegator nobody types --delegator for: commands without one still find the one interactive delegator.
  assert.equal((await core.call('wait', { timeout: 0 })).events.length, 0);
  assert.equal((await core.call('resume', {})).delegator.id, other);
  // Its plan: a bad one is refused with the problem, the good one starts.
  await assert.rejects(core.call('goal.submit', { plan: { tasks: plan().tasks } }, t.as(r.planner)), /needs "requirements"/);
  await assert.rejects(core.call('report', { text: 'planned' }, t.as(r.planner)), /submits its plan instead/);
  const res = await core.call('goal.submit', { plan: plan() }, t.as(r.planner));
  await settle();
  assert.equal(res.status, 'started');
  let g = goal(r.goal);
  assert.equal(g.state, 'running');
  assert.ok(g.plan);
  assert.equal(JSON.parse(g.requirements).length, 2);
  // Its turn ends: it waits (done) and gives up its container.
  await t.stop(r.planner);
  assert.equal(A.shown(row(r.planner)), 'parked');
  const tasks = Object.fromEntries(db(t).prepare('SELECT task, id FROM agents WHERE plan = ? AND role = \'impl\'').all(g.plan).map(x => [x.task, x.id]));
  assert.equal(row(tasks.api).state, 'working');
  assert.equal(row(tasks.ui).state, 'waiting');
  // api: report → gate → review → merge; then ui the same.
  for (const name of ['api', 'ui']) {
    const id = Object.fromEntries(db(t).prepare('SELECT task, id FROM agents WHERE plan = ? AND role = \'impl\'').all(g.plan).map(x => [x.task, x.id]))[name];
    assert.equal(row(id).state, 'working', `${name} working`);
    await core.call('report', { text: `did ${name}` }, t.as(id)); await settle();
    await t.runTests();
    const rv = row(row(id).reviewer);
    assert.ok(rv, `${name} has a reviewer: review is on for goals`);
    await core.call('review.submit', { verdict: 'approve' }, t.as(rv.id)); await settle();
    await core.poll(); await settle();
    assert.equal(row(id).state, 'merged', `${name} merged`);
  }
  g = goal(r.goal);
  assert.equal(g.state, 'final');
  assert.match(events('goal-final')[0], /every task merged; final gate t_/);
  await t.runTests();
  g = goal(r.goal);
  assert.equal(g.state, 'verifying');
  const v = row(JSON.parse(g.final).verifier);
  assert.equal(v.role, 'verify');
  assert.notEqual(v.vendor, 'claude', 'another vendor than the planner\'s when one has headroom');
  assert.deepEqual([v.vendor, v.model], ['codex', 'gpt-6.2-astra'], 'the final reviewer stays at the top tier');
  assert.match(host.inputs.find(x => x.includes('# Final review of goal')), /- R1: The API answers\n- R2: The UI shows it/);
  await assert.rejects(core.call('goal.verdict', { verdict: [{ id: 'R1', met: true }] }, t.as(v.id)), /misses R2/);
  const out = await core.call('goal.verdict', { verdict: [{ id: 'R1', met: true }, { id: 'R2', met: true }] }, t.as(v.id));
  await settle();
  assert.match(out.note, /done/);
  g = goal(r.goal);
  assert.equal(g.state, 'done');
  assert.ok(['closed', 'merged'].includes(row(r.planner).state), 'planner closed');
  assert.equal(db(t).prepare('SELECT active FROM delegators WHERE id = ?').get(r.goal).active, 0);
  assert.match(events('goal-done')[0], /2 PR\(s\) merged/);
  assert.equal(db(t).prepare('SELECT COUNT(*) n FROM events WHERE delegator = ? AND consumed_at IS NULL').get(r.goal).n, 0, 'the engine took its events');
  assert.equal(gh.log.filter(l => l[0] === 'merge').length, 2);
});
const db = (t) => t.db;

test('amendments: new tasks start, unstarted ones are replaced, started ones are kept; the limit blocks', async () => {
  const t = await setup();
  const r = await planned(t);
  await t.stop(r.planner);
  const g = t.goal(r.goal);
  const ids = () => Object.fromEntries(t.db.prepare("SELECT task, id FROM agents WHERE plan = ? AND role = 'impl' AND state NOT IN ('killed') ORDER BY created_at").all(g.plan).map(x => [x.task, x.id]));
  const before = ids();
  const p2 = plan();
  p2.tasks[1] = { ...p2.tasks[1], goal: 'Show it nicely' };
  p2.tasks[0] = { ...p2.tasks[0], goal: 'ignored: api started' };
  p2.tasks.push({ name: 'docs', goal: 'Document it', paths: ['docs/**'], covers: ['R2'], vendor: 'claude', model: 'haiku-5-5' });
  const res = await t.core.call('goal.submit', { plan: p2 }, t.as(r.planner)); await settle();
  assert.equal(res.status, 'amended');
  assert.deepEqual(res.added, ['docs']);
  assert.deepEqual(res.replaced, ['ui']);
  const after = ids();
  assert.equal(after.api, before.api, 'started: kept');
  assert.notEqual(after.ui, before.ui, 'unstarted and changed: replaced');
  assert.equal(t.row(before.ui).state, 'killed');
  assert.match(t.row(after.ui).brief, /Show it nicely/);
  assert.equal(t.goal(r.goal).amendments, 1);
  await assert.rejects(t.core.call('goal.submit', { plan: plan({ tasks: [plan().tasks[1]] }) }, t.as(r.planner)), /no task covers R1|task api has started/);
  t.db.prepare('UPDATE goals SET amendments = amend_limit WHERE id = ?').run(r.goal);
  await assert.rejects(t.core.call('goal.submit', { plan: p2 }, t.as(r.planner)), /Amendments are used up/);
  assert.equal(JSON.parse(t.goal(r.goal).blocks)[0].kind, 'amendments');
});

test('honest checks in the runner: pass on the head, fail on the start point with the head\'s tests; weak ones are noted', async () => {
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { runChecks, applyChecks } = await import('../src/runner.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'hl-checks-'));
  const out = mkdtempSync(join(tmpdir(), 'hl-checks-out-'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'src', 'x.mjs'), 'export const x = 1;\n');
  writeFileSync(join(dir, 'test', 'old.test.mjs'), "import assert from 'node:assert'; assert.ok(true);\n");
  git('add', '-A'); git('commit', '-qm', 'start');
  const from = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'src', 'x.mjs'), 'export const x = 2;\n');
  writeFileSync(join(dir, 'src', 'y.mjs'), 'export const y = 3;\n');
  writeFileSync(join(dir, 'test', 'x.test.mjs'), "import assert from 'node:assert'; import { x } from '../src/x.mjs'; assert.equal(x, 2);\n");
  writeFileSync(join(dir, 'test', 'old.test.mjs'), "import assert from 'node:assert'; assert.ok(1);\n");
  git('add', '-A'); git('commit', '-qm', 'task');
  const node = process.execPath;
  const c = await runChecks(dir, { checks: [[node, 'test/x.test.mjs'], [node, 'test/old.test.mjs'], [node, '-e', 'process.exit(1)']], from, timeout_s: 30 }, out);
  assert.deepEqual(c.checks.map(x => [x.head, x.start]), [['pass', 'fail'], ['pass', 'pass'], ['fail', 'fail']]);
  assert.deepEqual(c.checks_changed, ['test/old.test.mjs']);
  assert.equal(git('status', '--porcelain'), '', 'the tree is back at the head');
  const r = applyChecks({ status: 'pass', passed: 5, failed: 0, failures: [] }, c);
  assert.equal(r.status, 'fail', 'a check failing on the head fails the gate');
  assert.match(r.failures.at(-1).test_id, /^check: .* -e process\.exit\(1\)$/);
  assert.deepEqual(r.checks_weak, [`${node} test/old.test.mjs: passes on the start point too`]);
});

test('the gate sends a plan task\'s checks with its start point; weak checks reach the reviewer\'s facts and the planner', async () => {
  const t = await setup();
  const r = await planned(t);
  await t.stop(r.planner);
  const g = t.goal(r.goal);
  const api = t.db.prepare("SELECT id FROM agents WHERE plan = ? AND task = 'api'").get(g.plan).id;
  await t.core.call('report', { text: 'done' }, t.as(api)); await settle();
  const runner = t.core.authenticate('RUN', 'ADMIN');
  const { job } = await t.core.call('test.claim', { wait: 0 }, runner);
  assert.deepEqual(job.checks, [['npm', 'test', '--', 'test/api.test.mjs']]);
  assert.match(job.checkFrom, /^[0-9a-f]+$/);
  await t.core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 3, failed: 0, skipped: 0, failures: [], duration_s: 1, checks: [{ argv: ['npm', 'test', '--', 'test/api.test.mjs'], head: 'pass', start: 'pass', zero: false }], checks_weak: ['npm test -- test/api.test.mjs: passes on the start point too'] } }, runner);
  await settle();
  assert.match(t.events('checks-weak')[0], /its checks prove nothing: npm test -- test\/api\.test\.mjs: passes on the start point too/);
  assert.match(t.mailTo(r.planner).at(-1), /task api.*passes on the start point too/);
  const rv = t.row(api).reviewer;
  assert.ok(rv, 'the review was requested after the gate');
  const facts = await t.core.call('review.facts', { timeout: 5 }, t.as(rv));
  assert.match(facts.text, /## The task's checks \(the planner's tests for it\)\n- `npm test -- test\/api\.test\.mjs`: passes on the start point too: proves nothing/);
});

test('dashboard: the goal graph lays tasks out in columns by dependency depth', async () => {
  const { graphLayout, goalLine } = await import('../web/dashboard/goals.js');
  const L = graphLayout([{ task: 'api', dependsOn: [] }, { task: 'db', dependsOn: [] }, { task: 'ui', dependsOn: ['api', 'db'] }, { task: 'e2e', dependsOn: ['ui'] }]);
  assert.deepEqual(L.nodes.map(n => [n.task, n.col, n.row]), [['api', 0, 0], ['db', 0, 1], ['ui', 1, 0], ['e2e', 2, 0]]);
  assert.ok(L.width > L.w * 2 && L.height > L.h);
  assert.equal(goalLine({ state: 'final', final: { stage: 'bisect' }, merged: 3, tasks: [1, 2, 3], amendments: 1, amend_limit: 3 }), 'final gate (bisect) · 3/3 merged · amendments 1/3');
});

test('dashboard helpers: cost per role, the task buttons a person gets, ended goals', async () => {
  const { roleCosts, taskActions, endedGoals } = await import('../web/dashboard/goals.js');
  assert.equal(roleCosts({ plan: { usd: 0.4, tokens: 1, n: 1 }, impl: { usd: 1.2, tokens: 1, n: 3 } }), 'tasks $1.20 (3) · planner $0.40');
  const { flags } = await import('../src/agents.mjs');
  const row = (state, dependsOn) => ({ state, agent: 'x', dependsOn, is: flags({ state }) });
  assert.deepEqual(taskActions(row('killed', ['a'])), ['retry', 'detach', 'cancel']);
  assert.deepEqual(taskActions(row('exited', [])), ['retry', 'cancel']);
  assert.deepEqual(taskActions(row('working', [])), []);
  assert.deepEqual(taskActions(row('waiting', ['a'])), ['detach', 'cancel']);
  assert.deepEqual(taskActions(row('merged', ['a'])), []);
  assert.deepEqual(endedGoals([{ id: 'g_1' }, { id: 'g_2' }], new Map([['g_1', {}]])).map(g => g.id), ['g_2']);
});

test('map tasks in goals: goal submit and amendments refuse a bad map; a fanned-out map task counts as started', async () => {
  const t = await setup();
  const bad = plan();
  bad.tasks[1] = { ...bad.tasks[1], goal: undefined, map: { brief: 'Each.', items: ['a'], itemsFrom: ['ls'] } };
  const r = await t.core.call('goal.start', { spec: '# Thing\n\nThe API answers; the UI shows it.', repo: 'gitgiant/demo' });
  await settle();
  await assert.rejects(t.core.call('goal.submit', { plan: bad }, t.as(r.planner)), /task ui: map: give "items" or "itemsFrom", not both/);
  const good = plan();
  good.tasks[1] = { name: 'ui', paths: ['src/ui/**'], covers: ['R2'], vendor: 'claude', model: 'haiku-5-5', map: { brief: 'Show each.', items: ['x', 'y'], batch: 1 } };
  await t.core.call('goal.submit', { plan: good }, t.as(r.planner)); await settle();
  await t.stop(r.planner);
  const g = t.goal(r.goal);
  const batches = t.db.prepare("SELECT task FROM agents WHERE plan = ? AND task LIKE 'ui.%' ORDER BY task").all(g.plan).map(x => x.task);
  assert.deepEqual(batches, ['ui.1', 'ui.2'], 'ui has no dependencies: it fanned out at submit');
  const amend = plan();
  amend.tasks[1] = { ...good.tasks[1], map: { ...good.tasks[1].map, batch: 0 } };
  await assert.rejects(t.core.call('goal.submit', { plan: amend }, t.as(r.planner)), /task ui: map: "batch" must be a whole number/);
  await assert.rejects(t.core.call('goal.submit', { plan: { ...plan(), tasks: [plan().tasks[0], { name: 'other', goal: 'x', paths: ['src/o/**'], covers: ['R2'] }] } }, t.as(r.planner)), /task ui has started/);
  const s = await t.core.call('goal.status', { goal: r.goal });
  assert.deepEqual(s.tasks.find(x => x.task === 'ui').map.batches.map(b => b.task), ['ui.1', 'ui.2']);
});

test('a script map in a goal: a sample that isn\'t clean wakes the planner, which resubmits the script with goal map-script', async () => {
  const t = await setup();
  const script = 'export default async function ({ map, items }) { await map(items, async () => 1); }';
  const p = plan();
  p.tasks[1] = { name: 'ui', paths: ['src/ui/**'], covers: ['R2'], vendor: 'claude', model: 'haiku-5-5', map: { script, items: ['a', 'b'] } };
  const r = await planned(t, p);
  await t.stop(r.planner);
  const g = t.goal(r.goal);
  const ui = t.db.prepare("SELECT * FROM agents WHERE plan = ? AND task = 'ui'").get(g.plan);
  assert.equal(t.row(ui.id).state, 'working');
  const job = t.host.mapJobs[0];
  const dir = `${job.dir}/.hauptling/flows/map`;
  t.host.state.files[`${dir}/state.json`] = JSON.stringify({ state: 'finished', total: 2, ok: 1, failed: 1, look: 0, pending: 0 });
  t.host.state.files[`${dir}/digest.txt`] = 'Flow map finished in 1 s: 2 items: 1 ok, 1 failed.\n  1× failed: nope (e.g. b)';
  t.host.state.files[`${dir}/ledger.jsonl`] = '{"key":"map1/b","status":"failed","error":"nope"}';
  t.host.state.mapEnd[ui.id](0);
  await settle();
  assert.equal(t.row(ui.id).state, 'waiting');
  assert.match(t.events('map-sample')[0], /hauptling goal map-script ui FILE/);
  const woke = [...t.mailTo(r.planner), ...t.host.typed.filter(x => x[0] === r.planner).map(x => x[1])].join('\n');
  assert.match(woke, /script map ui\): its sample run didn't come out clean \(1 ok, 1 failed\).*goal map-script ui FILE/);
  const s = await t.core.call('goal.status', {}, t.as(r.planner));
  assert.match(s.tasks.find(x => x.task === 'ui').map.digest, /1× failed: nope/);
  await assert.rejects(t.core.call('goal.mapScript', { task: 'ui', script }), /goal map-script is for a goal's planner/);
  const res = await t.core.call('goal.mapScript', { task: 'ui', script: `${script} // v2` }, t.as(r.planner)); await settle();
  assert.equal(res.version, 2);
  assert.equal(t.row(ui.id).state, 'working');
  assert.equal(t.host.mapJobs.length, 2);
});

test('map leftovers in a goal: a partial batch gets a follow-up without waking the planner; it hears when that is lost twice', async () => {
  const t = await setup();
  const p = plan();
  p.tasks[1] = { name: 'ui', paths: ['src/ui/**'], covers: ['R2'], vendor: 'claude', model: 'haiku-5-5', map: { brief: 'Show each.', items: ['x', 'y'], batch: 2 } };
  const r = await planned(t, p);
  await t.stop(r.planner);
  const g = t.goal(r.goal);
  const cur = () => t.db.prepare("SELECT * FROM agents WHERE plan = ? AND task = 'ui.1' AND role = 'impl' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(g.plan);
  const b = cur().id;
  const woken = () => t.mailTo(r.planner).length + t.host.typed.filter(x => x[0] === r.planner).length;
  const before = woken();
  await t.core.call('report', { text: 'did x', status: 'partial', followups: ['y: no idea'] }, t.as(b)); await settle();
  const f1 = cur();
  assert.notEqual(f1.id, b, 'a follow-up took the leftovers');
  assert.match(f1.brief, /- y: no idea/);
  assert.equal(woken(), before, 'the planner is not woken by the partial report');
  await t.core.call('kill', { agent: f1.id }); await settle();
  const f2 = cur();
  assert.notEqual(f2.id, f1.id, 'spawned again by the rules');
  assert.equal(t.events('goal-retry').length, 0, 'not the engine\'s retry');
  assert.equal(woken(), before, 'still not woken');
  await t.core.call('kill', { agent: f2.id }); await settle();
  assert.equal(cur().id, f2.id);
  assert.match(t.mailTo(r.planner).at(-1), /The follow-up for the leftovers of ui\.1 was lost twice/);
  const again = await t.core.call('goal.retry', { task: 'ui.1' }, t.as(r.planner)); await settle();
  assert.equal(t.row(again.id).brief, f1.brief, 'goal retry spawns the follow-up again');
});

// ---------- budgets in usage-window points (PRD "Software Factory" part 4, Budget) ----------

test('points: parsing (valid, mixed with $ refused, unknown vendor), merge and text', () => {
  assert.deepEqual(goals.parseBudget('claude:30pt/5h, claude:15pt/week,codex:20pt/5h,claude:200pt/total'), { points: [
    { vendor: 'claude', per: '5h', pt: 30 }, { vendor: 'claude', per: 'week', pt: 15 }, { vendor: 'codex', per: '5h', pt: 20 }, { vendor: 'claude', per: 'total', pt: 200 }] });
  assert.deepEqual(goals.parseBudget('agy:7.5pt/week'), { points: [{ vendor: 'agy', per: 'week', pt: 7.5 }] });
  assert.deepEqual(goals.parseBudget('$20'), { usd: 20 }, 'dollars still work');
  assert.deepEqual(goals.parseBudget('5M'), { tokens: 5e6 }, 'tokens still work');
  assert.throws(() => goals.parseBudget('$20,claude:30pt/5h'), /can't be mixed/);
  assert.throws(() => goals.parseBudget('claude:30pt/5h,5M'), /can't be mixed/);
  assert.throws(() => goals.parseBudget('gemini:30pt/5h'), /unknown vendor "gemini"/);
  assert.throws(() => goals.parseBudget('claude:30pt/5h', ['codex']), /unknown vendor "claude" \(have: codex\)/);
  assert.throws(() => goals.parseBudget('claude:30pt/day'), /period is 5h, week or total/);
  assert.throws(() => goals.parseBudget('claude:30pt/5h,claude:40pt/5h'), /given twice/);
  assert.throws(() => goals.parseBudget('claude:0pt/5h'), /more than 0/);
  assert.throws(() => goals.parseBudget('30pt/5h'), /not VENDOR:Npt/);
  const caps = goals.parseBudget('claude:30pt/5h,codex:20pt/5h').points;
  assert.deepEqual(goals.mergePoints(caps, [{ vendor: 'claude', per: '5h', pt: 50 }]), [{ vendor: 'codex', per: '5h', pt: 20 }, { vendor: 'claude', per: '5h', pt: 50 }]);
  assert.equal(goals.budgetSpec({ budget_points: JSON.stringify(caps) }), 'claude:30pt/5h,codex:20pt/5h');
  assert.equal(goals.budgetText({ budget_points: JSON.stringify(caps) }), 'claude:30pt/5h, codex:20pt/5h');
  assert.equal(goals.windowMs('3p-5h'), 5 * 3600e3);
  assert.equal(goals.windowPeriod('3p-week'), 'week');
});

test('points: attribution splits a rise by tokens; a reset starts fresh; no workers, no charge', () => {
  const at = '2026-12-02T10:00:00.000Z';
  const R = '2026-12-02T14:00:00.000Z';
  let r = goals.attribute(null, { window: '5h', used_pct: 41, resets_at: R, at }, { a: 1000, b: 0 });
  assert.deepEqual(r.charges, {}, 'the first reading is the baseline');
  const mark = r.mark;
  r = goals.attribute(mark, { window: '5h', used_pct: 41, resets_at: R, at }, { a: 2000, b: 500 });
  assert.equal(r.mark, mark, 'an unchanged reading keeps the mark');
  r = goals.attribute(mark, { window: '5h', used_pct: 48, resets_at: R, at }, { a: 4000, b: 1000, c: 1000 });
  assert.deepEqual(r.charges, { a: 4.2, b: 1.4, c: 1.4 }, '7 points split 3000 : 1000 : 1000 (c started since)');
  assert.equal(r.period, R);
  r = goals.attribute(r.mark, { window: '5h', used_pct: 3, resets_at: '2026-12-02T19:00:00.000Z', at }, { a: 9000, b: 1000 });
  assert.deepEqual(r.charges, {}, 'a reset starts fresh');
  assert.equal(r.mark.used_pct, 3);
  assert.deepEqual(goals.attribute(r.mark, { window: '5h', used_pct: 9, resets_at: '2026-12-02T19:00:00.000Z', at }, { a: 9000, b: 1000 }).charges, {}, 'nobody spent tokens: nobody is charged');
  assert.deepEqual(goals.attribute(r.mark, { window: '5h', used_pct: 9, resets_at: '2026-12-02T19:00:00.000Z', at }, {}).charges, {}, 'no workers: no charge');
  // No reset time: one window's length from the mark.
  const m2 = goals.attribute(null, { window: '5h', used_pct: 10, resets_at: null, at }, { a: 0 }).mark;
  assert.equal(m2.expires_at, '2026-12-02T15:00:00.000Z');
  assert.deepEqual(goals.attribute(m2, { window: '5h', used_pct: 12, resets_at: null, at: '2026-12-02T16:00:00.000Z' }, { a: 50 }).charges, {}, 'past it: fresh');
});

test('points: use per cap and room per vendor', () => {
  const now = Date.parse('2026-12-02T10:00:00Z');
  const caps = [{ vendor: 'claude', per: '5h', pt: 10 }, { vendor: 'claude', per: 'total', pt: 100 }, { vendor: 'codex', per: '5h', pt: 10 }];
  const rows = [
    { vendor: 'claude', window: '5h', points: 6, expires_at: '2026-12-02T12:00:00Z' },
    { vendor: 'claude', window: '5h', points: 5, expires_at: '2026-12-02T13:00:00Z' },
    { vendor: 'claude', window: '5h', points: 50, expires_at: '2026-12-02T08:00:00Z' },
    { vendor: 'claude', window: 'week', points: 3, expires_at: '2026-12-08T08:00:00Z' },
    { vendor: 'codex', window: '5h', points: 8.5, expires_at: '2026-12-02T11:00:00Z' },
  ];
  const use = goals.pointsUse(caps, rows, now);
  assert.deepEqual(use.map(u => [u.vendor, u.per, u.used, u.over, u.warn]), [['claude', '5h', 11, true, true], ['claude', 'total', 61, false, false], ['codex', '5h', 8.5, false, true]]);
  assert.equal(use[0].resets_at, '2026-12-02T12:00:00.000Z');
  assert.deepEqual(goals.pointsRoom(use, ['claude', 'codex', 'agy']), { room: ['codex', 'agy'], capped: { claude: 'rate' }, resumeAt: '2026-12-02T12:00:00.000Z' });
});

/** Models without agy, so claude and codex are the only vendors a point budget can spill between. */
const noAgy = () => { const m = loadModels(join(tmpdir(), 'none.json')); m.vendors.agy.enabled = false; return m; };
const later = (h) => new Date(Date.now() + h * 3600e3).toISOString();

test('points: two goal workers on one sign-in are charged a reading\'s rise by their tokens', async () => {
  const t = await setup({ models: noAgy });
  t.host.signinSlot = () => 'hl-w1'; // every slot shares one Claude sign-in
  const r = await planned(t, plan({ tasks: [plan().tasks[0], { ...plan().tasks[1], dependsOn: [] }] }), { budget: 'claude:30pt/5h' });
  const ids = Object.fromEntries(t.db.prepare("SELECT task, id FROM agents WHERE delegator = ? AND role = 'impl'").all(r.goal).map(x => [x.task, x.id]));
  const [a, b] = [ids.api, ids.ui];
  assert.equal(t.row(a).state, 'working'); assert.equal(t.row(b).state, 'working');
  assert.notEqual(t.row(a).slot, t.row(b).slot);
  const resets = Math.floor(Date.now() / 1000) + 3 * 3600;
  const reading = (id, tokens, used, at = resets) => t.core.recordUsage(t.row(id), { context_window: { total_input_tokens: tokens, total_output_tokens: 0 }, rate_limits: { five_hour: { used_percentage: used, resets_at: at } } });
  const charged = () => t.db.prepare("SELECT ROUND(SUM(points), 2) p FROM goal_points WHERE goal = ? AND window = '5h'").get(r.goal).p;
  t.db.prepare('UPDATE agents SET usage = NULL WHERE id IN (?, ?)').run(a, b);
  t.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 1000, tokens_out: 0 }), r.planner);
  reading(a, 1000, 41);
  assert.equal(charged(), null, 'the first reading is the baseline');
  t.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 1000, tokens_out: 0 }), b);
  reading(a, 4000, 48);
  // a spent 3000, b 1000 since the baseline (the planner, on the same sign-in, nothing more): 7 points, 5.25 : 1.75.
  assert.equal(charged(), 7);
  const s = await t.core.call('goal.status', { goal: r.goal });
  assert.equal(s.budget.unit, 'points');
  assert.deepEqual(s.budget.caps.map(u => [u.vendor, u.per, u.used, u.pt]), [['claude', '5h', 7, 30]]);
  // The window resets: fresh, nothing charged for the fall; the next rise counts from the new baseline.
  reading(a, 5000, 2, resets + 5 * 3600);
  assert.equal(charged(), 7);
  reading(a, 6000, 4, resets + 5 * 3600);
  assert.equal(charged(), 9, 'only a spent tokens since the reset');
});

test('points: a rate cap spills new tasks to another vendor; all capped pauses the goal until a window resets', async () => {
  const t = await setup({ models: noAgy });
  const r = await planned(t, plan(), { budget: 'claude:10pt/5h,codex:10pt/5h' });
  await t.stop(r.planner);
  const g = t.goal(r.goal);
  const api = t.db.prepare("SELECT id FROM agents WHERE plan = ? AND task = 'api'").get(g.plan).id;
  const charge = (vendor, points, expires) => t.db.prepare(`INSERT INTO goal_points (goal, vendor, window, signin, expires_at, points, at) VALUES (?, ?, '5h', 'hl-w1', ?, ?, ?)
    ON CONFLICT (goal, vendor, window, signin, expires_at) DO UPDATE SET points = points + excluded.points`).run(r.goal, vendor, expires, points, new Date().toISOString());
  const period = later(1);
  charge('claude', 8.5, period);
  await t.core.poll(); await settle();
  assert.match(t.events('goal-budget')[0], /85% of its claude \/5h points/);
  charge('claude', 2, period);
  await t.core.poll(); await settle();
  assert.deepEqual(JSON.parse(t.goal(r.goal).blocks), [], 'codex has room: no pause');
  // api is killed; its retry (claude haiku) can't start on claude: it moves to codex.
  await t.core.call('kill', { agent: api }); await settle();
  const retry = () => t.db.prepare("SELECT * FROM agents WHERE plan = ? AND task = 'api' AND role = 'impl' ORDER BY created_at DESC, rowid DESC").get(g.plan);
  assert.equal(retry().vendor, 'codex');
  assert.equal(retry().state, 'working');
  assert.match(t.events('renamed').at(-1), /points: goal .* is at its claude cap/);
  // codex reaches its cap too: the goal pauses (no toast, no "needs you"); a new task waits.
  charge('codex', 10, later(2));
  await t.core.poll(); await settle();
  const blocks = JSON.parse(t.goal(r.goal).blocks);
  assert.equal(blocks[0].kind, 'points');
  assert.equal(blocks[0].pause, true);
  assert.match(blocks[0].text, /resumes by itself at/);
  assert.equal(t.events('goal-paused').length, 1);
  await t.core.call('kill', { agent: retry().id }); await settle();
  await t.core.call('goal.task', { goal: r.goal, task: 'api', action: 'retry' }); await settle();
  assert.equal(retry().state, 'queued', 'paused: nothing new starts');
  assert.match(t.core.blockerNote(retry()), /goal .* is paused \(points\)/);
  // claude's window resets (its charges' period ended): the goal resumes and the task starts on claude.
  t.db.prepare("UPDATE goal_points SET expires_at = ? WHERE goal = ? AND vendor = 'claude'").run(new Date(Date.now() - 1000).toISOString(), r.goal);
  await t.core.poll(); await settle();
  assert.deepEqual(JSON.parse(t.goal(r.goal).blocks), []);
  assert.equal(t.events('goal-resumed').length, 1);
  assert.equal(retry().state, 'working');
  assert.equal(retry().vendor, 'claude');
});

test('budget: a bare number is refused with the forms; "Run again" keeps a token budget readable', () => {
  for (const bare of ['30', '5000000', '1.5', 30]) assert.throws(() => goals.parseBudget(bare), /dollars \("\$20"\), tokens .*points/);
  assert.deepEqual(goals.parseBudget('30tok'), { tokens: 30 });
  assert.deepEqual(goals.parseBudget(goals.budgetSpec({ budget_tokens: 5e6 })), { tokens: 5e6 });
});

test('goal raise arguments: a lone positional is the budget; anything else is refused', () => {
  assert.equal(raiseBudget([], undefined), undefined);
  assert.equal(raiseBudget([], '5M'), '5M');
  assert.equal(raiseBudget(['$20'], undefined), '$20');
  assert.throws(() => raiseBudget(['$20'], '5M'), /unexpected "\$20"/);
  assert.throws(() => raiseBudget(['budget', '$20'], undefined), /unexpected "budget \$20"/);
});

// ---------- faster goal endings (PRD part 4, "Faster goal endings") ----------

test('verdict severities: a gap needs one; old gaps without one are blocking; incremental verdicts, merging, carrying', () => {
  const reqs = [{ id: 'R1', text: 'a' }, { id: 'R2', text: 'b' }, { id: 'R3', text: 'c' }];
  assert.throws(() => goals.checkVerdict([{ id: 'R1', met: true }, { id: 'R2', met: false, reason: 'no UI' }, { id: 'R3', met: true }], reqs), /R2: a gap needs a "severity": "blocking" .* or "minor"/);
  assert.throws(() => goals.checkVerdict([{ id: 'R1', met: true }, { id: 'R2', met: false, severity: 'major', reason: 'x' }, { id: 'R3', met: true }], reqs), /needs a "severity"/);
  const full = goals.checkVerdict([{ id: 'R1', met: true, severity: 'minor' }, { id: 'R2', met: false, severity: 'blocking', reason: 'no UI' }, { id: 'R3', met: false, severity: 'minor', reason: 'odd wording' }], reqs);
  assert.deepEqual(full.map(v => [v.id, v.severity ?? null]), [['R1', null], ['R2', 'blocking'], ['R3', 'minor']], 'a met entry carries no severity');
  assert.equal(goals.severityOf({ id: 'R2', met: false, reason: 'stored before severities' }), 'blocking');
  assert.equal(goals.severityOf({ id: 'R2', met: true }), null);
  // Incremental: the previous gaps are needed, the rest optional.
  assert.throws(() => goals.checkVerdict([{ id: 'R1', met: true }], reqs, ['R2']), /misses R2: give one for each gap of the previous review/);
  const inc = goals.checkVerdict([{ id: 'R2', met: true, reason: 'fixed' }], reqs, ['R2']);
  const merged = goals.mergeVerdict(full, inc, reqs);
  assert.deepEqual(merged.map(v => [v.id, v.met]), [['R1', true], ['R2', true], ['R3', false]]);
  // Carried minor gaps: a later minor replaces, a later met or blocking drops it, an unlisted one stays.
  let carried = goals.carryMinor([], full);
  assert.deepEqual(carried, [{ id: 'R3', reason: 'odd wording' }]);
  carried = goals.carryMinor(carried, [{ id: 'R1', met: false, severity: 'minor', reason: 'polish' }]);
  assert.deepEqual(carried.map(x => x.id), ['R3', 'R1']);
  carried = goals.carryMinor(carried, [{ id: 'R3', met: true, reason: '' }, { id: 'R1', met: false, severity: 'blocking', reason: 'worse' }]);
  assert.deepEqual(carried, []);
  // Small: every task estimated and under the threshold.
  assert.equal(goals.smallFix({ usd: 0.05, unknown: [] }, 0.2), true);
  assert.equal(goals.smallFix({ usd: 0.25, unknown: [] }, 0.2), false);
  assert.equal(goals.smallFix({ usd: 0.01, unknown: ['fix'] }, 0.2), false);
  assert.match(goals.followupBrief({ id: 'g_1', title: 'Thing', spec: '# Thing' }, [{ id: 'R3', reason: 'odd wording' }]), /minor gaps[\s\S]*- R3: odd wording[\s\S]*# Thing/);
});

test('small-fix incremental final review: broker collects the prior-to-current diff and delivers it in the verifier brief', async () => {
  const mergeAll = async (t, planId) => {
    for (let round = 0; round < 5; round++) {
      const working = t.db.prepare("SELECT id FROM agents WHERE plan = ? AND role = 'impl' AND state = 'working'").all(planId);
      if (!working.length) break;
      for (const { id } of working) {
        await t.core.call('report', { text: 'done' }, t.as(id)); await settle();
        await t.runTests();
        const rv = t.row(id).reviewer;
        if (rv) { await t.core.call('review.submit', { verdict: 'approve' }, t.as(rv)); await settle(); }
        await t.core.poll(); await settle();
      }
    }
    await t.runTests();
  };
  const verifierOf = (t, goal) => JSON.parse(t.goal(goal).final).verifier;

  const t = await setup();
  const r = await planned(t);
  await t.stop(r.planner);
  const planId = t.goal(r.goal).plan;
  await mergeAll(t, planId);
  t.db.prepare("UPDATE agents SET usage = ? WHERE plan = ? AND role = 'impl'").run(JSON.stringify({ cost_usd: 0.05, tokens_in: 1000, tokens_out: 100 }), planId);
  const gateSha = JSON.parse(t.goal(r.goal).final).sha;
  await t.core.call('goal.verdict', { verdict: [{ id: 'R1', met: false, severity: 'blocking', reason: 'answers 500 on empty input' }, { id: 'R2', met: false, severity: 'minor', reason: 'label cut on narrow screens' }] }, t.as(verifierOf(t, r.goal))); await settle();

  const p = plan();
  p.tasks.push({ name: 'empty', goal: 'Answer 400 on empty input', paths: ['src/api/**'], dependsOn: ['api'], covers: ['R1'], difficulty: 'easy', vendor: 'claude', model: 'haiku-5-5' });
  await t.core.call('goal.submit', { plan: p }, t.as(t.goal(r.goal).planner)); await settle();
  const fix = t.db.prepare("SELECT id FROM agents WHERE plan = ? AND task = 'empty'").get(planId).id;
  assert.equal(t.row(fix).review, 0);
  const moved = t.clones.land({ 'fix.txt': 'status 400 on empty\n' });
  await mergeAll(t, planId);
  assert.equal(t.row(fix).reviewer, null, 'small-fix round skips task review');
  assert.equal(t.row(fix).state, 'merged');

  const range = `${gateSha.slice(0, 12)}..${moved.slice(0, 12)}`;
  const brief = t.host.inputs.filter(x => x.includes('# Final review of goal')).at(-1);
  assert.match(brief, /\(incremental\)/);
  assert.match(brief, /- R1 \(The API answers\): answers 500 on empty input/);
  assert.ok(brief.includes(`git diff ${range}`), 'brief names the prior-to-current diff range');
  assert.ok(brief.includes(`## The change (\`git diff ${range}\`)`), 'brief embeds the incremental diff heading');
  assert.match(brief, /fix\.txt/, 'collected diff includes the landed fix file');
  assert.match(brief, /\+status 400 on empty/, 'collected diff includes the landed change');
  assert.doesNotMatch(brief, /Not included \(/, 'diff was collected rather than falling back');
  assert.doesNotMatch(brief, /## Spec/);

  await t.core.call('goal.verdict', { verdict: [{ id: 'R1', met: true, reason: 'answers 400 now' }] }, t.as(verifierOf(t, r.goal))); await settle();
  assert.equal(t.goal(r.goal).state, 'done');
  assert.deepEqual(JSON.parse(t.goal(r.goal).review).followup.gaps.map(x => x.id), ['R2']);
});

test('point estimates: medians per model and difficulty per vendor, the $ fallback, total caps and wording', () => {
  const history = [
    { vendor: 'claude', model: 'm', difficulty: 'easy', usd: 1, p5: 4, pw: 1 }, { vendor: 'claude', model: 'm', difficulty: 'easy', usd: 1, p5: 6, pw: 1 }, { vendor: 'claude', model: 'm', difficulty: 'easy', usd: 1, p5: 20, pw: 3 },
    { vendor: 'claude', model: 'm', difficulty: 'hard', usd: 5, p5: 30, pw: 6 }, { vendor: 'claude', model: 'm', difficulty: 'easy', usd: 1, p5: null, pw: null },
    { vendor: 'codex', model: 'c', difficulty: 'normal', usd: 2, p5: null, pw: null },
  ];
  const rates = goals.pointRates([{ vendor: 'codex', usd: 1, p5: 3, pw: null }, { vendor: 'codex', usd: 3, p5: 5, pw: 0 }, { vendor: 'claude', usd: null, p5: 9, pw: 9 }]);
  assert.deepEqual(rates, { codex: { '5h': 2 } });
  const targets = { a: { vendor: 'claude', model: 'm' }, b: { vendor: 'claude', model: 'm' }, c: { vendor: 'codex', model: 'c' }, d: { vendor: 'agy', model: 'g' } };
  const of = (t) => targets[t.name];
  const est = goals.estimatePoints([{ name: 'a', difficulty: 'easy' }, { name: 'b', difficulty: 'normal' }, { name: 'c' }, { name: 'd' }], history, rates, of);
  // a: the median of the easy rows (6, 1); b: no normal rows, so the model's own (6, 1); c: $2 × 2 pt/$; d: codex-only rates.
  assert.deepEqual(est, { vendors: { claude: { '5h': 12, week: 2 }, codex: { '5h': 4 } }, known: 3, unknown: ['d'], missing: { '5h': ['d'], week: ['c', 'd'] } });
  const map = goals.estimatePoints([{ name: 'a', difficulty: 'easy', map: { brief: 'b' } }, { name: 's', map: { script: 'x' } }], history, rates, of, () => 3);
  assert.deepEqual([map.vendors, map.known], [{ claude: { '5h': 18, week: 3 } }, 2]);
  const use = goals.pointsUse(goals.parseBudget('claude:30pt/5h,claude:20pt/total,codex:5pt/total').points, [{ vendor: 'claude', window: '5h', points: 10, expires_at: '2026-01-01T00:00:00Z' }]);
  assert.deepEqual(goals.overTotal(est, use), [{ vendor: 'claude', est: 12, left: 10, cap: 20 }]);
  const big = { usd: 3, tokens: 100, known: 1, unknown: [], points: { vendors: { claude: { '5h': 45, week: 5 } }, known: 1, unknown: [], missing: { '5h': [], week: [] } } };
  const g = (budget) => ({ budget_points: JSON.stringify(goals.parseBudget(budget).points) });
  assert.equal(goals.estimateText(big, g('claude:30pt/5h')), 'estimate ≈ 45 claude 5h points (~2 windows at 30pt/5h)');
  assert.equal(goals.estimateText(big, g('claude:200pt/total,claude:10pt/week')), 'estimate ≈ 45 claude 5h points (200pt total), ≈ 5 claude week points (~1 window at 10pt/week)');
  assert.equal(goals.estimateText(big, {}), 'estimate ≈ 45 claude 5h points, ≈ 5 claude week points');
  assert.equal(goals.estimateText(big, { budget_usd: 10 }), 'estimate $3.00');
  assert.equal(goals.estimateText({ ...big, points: undefined }, {}), 'estimate $3.00');
  assert.equal(goals.smallFixPoints({ vendors: { claude: { '5h': 1 }, codex: { '5h': 0.5 } }, missing: { '5h': [] } }, 2), true);
  assert.equal(goals.smallFixPoints({ vendors: { claude: { '5h': 1.5 }, codex: { '5h': 0.5 } }, missing: { '5h': [] } }, 2), false);
  assert.equal(goals.smallFixPoints({ vendors: {}, missing: { '5h': ['x'] } }, 2), false);
});

test('points: every worker is charged, a non-goal one included; two on one sign-in split by tokens', async () => {
  const t = await setup({ models: noAgy });
  t.host.signinSlot = () => 'hl-w1';
  const { id: d } = await t.core.call('delegator.start', { repo: 'gitgiant/demo', max: 4 });
  const spawn = (brief) => t.core.call('spawn', { delegator: d, brief, vendor: 'claude', model: 'haiku-5-5' });
  const a = (await spawn('one')).id, b = (await spawn('two')).id;
  await settle();
  const resets = Math.floor(Date.now() / 1000) + 3 * 3600;
  const reading = (id, tokens, used, week) => t.core.recordUsage(t.row(id), { context_window: { total_input_tokens: tokens, total_output_tokens: 0 }, rate_limits: { five_hour: { used_percentage: used, resets_at: resets }, seven_day: { used_percentage: week, resets_at: resets + 86400 } } });
  t.db.prepare('UPDATE agents SET usage = NULL').run();
  reading(a, 1000, 40, 10);
  t.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 1000, tokens_out: 0 }), b);
  reading(a, 4000, 48, 12);
  const points = (id) => [t.row(id).points_5h, t.row(id).points_week];
  assert.deepEqual(points(a), [6, 1.5]);
  assert.deepEqual(points(b), [2, 0.5]);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM goal_points').get().n, 0);
  // A parked worker leaves the mark once its share is taken; a paused queued one keeps its place in it.
  const marked = () => Object.keys(JSON.parse(t.db.prepare("SELECT value FROM kv WHERE key LIKE 'points:mark:%:claude:5h'").get().value).tokens).sort();
  assert.deepEqual(marked(), [a, b].sort());
  t.db.prepare("UPDATE agents SET state = 'done', container = 'none' WHERE id = ?").run(b);
  t.db.prepare("UPDATE agents SET state = 'queued', container = 'none', paused_at = ? WHERE id = ?").run(new Date().toISOString(), a);
  reading(a, 5000, 50, 13);
  assert.deepEqual(marked(), [a]);
});
