import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import { createDashboard, dashToken } from '../src/dashboard.mjs';
import { openDb } from '../src/db.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { settle, tempClones } from './clone-fixture.mjs';

const ago = (hours) => new Date(Date.now() - hours * 3600e3).toISOString();
const task = (name, extra = {}) => ({
  name, brief: `Do ${name}.`, paths: [`src/${name}/**`], vendor: 'claude', model: 'haiku-5-5', ...extra,
});

async function setup(t) {
  const db = openDb(':memory:');
  const clones = tempClones();
  t.after(async () => { await settle(); db.close(); });
  const host = {
    workRoot: '/hl/work',
    async run(_user, argv) {
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker() {}, async tmuxType() {}, async stopWorker() {},
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
    async hostGit() { return 'main'; },
  };
  const merged = new Set();
  let nextPr = 1;
  const github = {
    gitAuthEnv: async () => ({}),
    prFind: async () => null,
    prCreate: async (repo) => {
      const number = nextPr++;
      return { url: `https://github.com/${repo}/pull/${number}`, number };
    },
    requiredChecks: async () => [],
    prMerge: async (_repo, number) => merged.add(number),
    prView: async (_repo, number) => ({ state: merged.has(number) ? 'MERGED' : 'OPEN', headRefOid: db.prepare('SELECT sha FROM agents WHERE pr_number = ?').get(number)?.sha, statusCheckRollup: [] }),
  };
  const core = createCore({
    db, host, clone: clones.clone, github, keys: { ...keyStore, getKey: () => null, getBudget: () => null },
    notify: () => false, models: () => loadModels(join(tmpdir(), 'none.json')),
    workerUrl: 'http://w', runnerToken: 'RUN',
  });
  const dash = createDashboard({ db, dbPath: '', core, host });
  const repo = 'gitgiant/demo';
  const { id: d } = await core.call('delegator.start', { repo, max: 10, gate: false, automerge: false });
  const submit = async (tasks, title) => {
    const result = await core.call('plan.submit', { delegator: d, plan: { tasks, title } });
    await settle();
    return result;
  };
  const as = (id) => core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(id).token, 'ADMIN');
  const mergeTask = async (id) => {
    await core.call('report', { text: 'Done' }, as(id));
    await settle();
    await core.call('merge', { agent: id });
    await settle();
  };
  const goalPlan = async () => {
    const { goal, planner } = await core.call('goal.start', { repo, spec: 'Build a goal' });
    await core.call('goal.submit', {
      plan: {
        requirements: [{ id: 'R1', text: 'Build and use the API' }],
        tasks: [task('api', { covers: ['R1'] }), task('ui', { dependsOn: ['api'], covers: ['R1'] })],
      },
    }, as(planner));
    const { plan } = db.prepare('SELECT plan FROM goals WHERE id = ?').get(goal);
    assert.ok(plan);
    return { goal, plan };
  };
  async function post(action, body, withHeader = true) {
    const url = new URL(`http://localhost/dash/do/${action}`);
    const headers = { cookie: `hl_dash=${dashToken(db)}`, ...(withHeader ? { 'x-hauptling': '1' } : {}) };
    const req = { method: 'POST', headers, socket: { localAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield JSON.stringify(body); } };
    const res = { writeHead(code) { this.code = code; }, end(data) { this.json = JSON.parse(data); } };
    assert.equal(await dash.handle(req, res, url), true);
    return res;
  }
  return { db, core, dash, host, clones, d, submit, mergeTask, goalPlan, post };
}

async function get(dash, db, path) {
  const req = { method: 'GET', headers: { cookie: `hl_dash=${dashToken(db)}` }, socket: { localAddress: '127.0.0.1' } };
  const res = { writeHead(code) { this.code = code; }, end(data) { this.json = JSON.parse(data); } };
  assert.equal(await dash.handle(req, res, new URL(`http://localhost${path}`)), true);
  assert.equal(res.code, 200);
  return res.json;
}

test('the board shows interactive plan tasks and map batches and keeps their older agents selectable', async (t) => {
  const { db, core, dash, d, submit, mergeTask, goalPlan } = await setup(t);
  const { plan, tasks } = await submit([
    task('api'),
    task('ui', { dependsOn: ['api', 'files'] }),
    task('files', { map: { brief: 'Port these files.', items: ['a.js', 'b.js'], batch: 1 } }),
  ], 'Port files');
  const api = tasks.find(task => task.task === 'api').id;
  const files = tasks.find(task => task.task === 'files').id;
  const ui = tasks.find(task => task.task === 'ui').id;
  const show = () => core.call('plan.show', { plan });
  const [firstBatch, secondBatch] = (await show()).tasks.find(task => task.task === 'files').map.batches;
  await mergeTask(api);
  await mergeTask(firstBatch.agent);
  db.prepare('UPDATE agents SET updated_at = ? WHERE id IN (?, ?)').run(ago(25), api, firstBatch.agent);
  const { goal, plan: goalId } = await goalPlan();
  await settle();

  const board = await dash.snapshot();
  const unflagged = ({ is: _, map, ...row }) => ({ ...row, ...(map ? { map: { ...map, batches: map.batches.map(unflagged) } } : {}) });
  assert.deepEqual(board.plans.map(p => ({ ...p, tasks: p.tasks.map(unflagged) })), [{ ...await show(), ended_at: null, merged: 1 }]);
  assert.ok((await show()).tasks.every(row => !('is' in row)), 'plan show stays without flags');
  const flagsOf = (row) => ['merged', 'unstarted', 'lost', 'lostOrExited', 'working'].filter(k => row.is[k]);
  const rows = Object.fromEntries(board.plans[0].tasks.map(row => [row.task, row]));
  assert.deepEqual([flagsOf(rows.api), flagsOf(rows.ui)], [['merged'], ['unstarted']]);
  assert.deepEqual(rows.files.map.batches.map(flagsOf), [['merged'], ['working']]);
  const goalRows = board.goals.find(row => row.id === goal).tasks;
  assert.deepEqual(goalRows.map(flagsOf), [['working'], ['unstarted']]);
  // A killed task is lost, an exited one only lost-or-exited; a paused queued one is not unstarted.
  db.prepare("UPDATE agents SET state = 'killed' WHERE id = ?").run(goalRows[0].agent);
  db.prepare("UPDATE agents SET state = 'exited' WHERE id = ?").run(goalRows[1].agent);
  const after = (await dash.snapshot()).goals.find(row => row.id === goal).tasks;
  assert.deepEqual(after.map(flagsOf), [['lost', 'lostOrExited'], ['lostOrExited']]);
  assert.ok(board.goals.some(row => row.id === goal));
  assert.ok(board.plans.every(row => row.plan !== goalId));
  const [shown] = board.plans;
  assert.deepEqual({ plan: shown.plan, title: shown.title, state: shown.state, delegator: shown.delegator },
    { plan, title: 'Port files', state: 'active', delegator: d });
  const apiTask = shown.tasks.find(task => task.task === 'api');
  assert.equal(apiTask.state, 'merged');
  assert.match(apiTask.pr, /\/pull\//);
  assert.ok(apiTask.status);
  const uiTask = shown.tasks.find(task => task.task === 'ui');
  assert.equal(uiTask.state, 'waiting');
  assert.deepEqual(uiTask.dependsOn, ['api', 'files']);
  const mapTask = shown.tasks.find(task => task.task === 'files');
  assert.equal(mapTask.agent, files);
  assert.deepEqual(mapTask.map.batches.map(({ task, agent, state, items }) => ({ task, agent, state, items })), [
    { task: 'files.1', agent: firstBatch.agent, state: 'merged', items: 1 },
    { task: 'files.2', agent: secondBatch.agent, state: 'working', items: 1 },
  ]);
  for (const id of [api, firstBatch.agent]) {
    const agent = board.agents.find(row => row.id === id);
    assert.equal(agent?.ended, true);
    assert.equal(agent.plan_only, true);
  }
  for (const id of [ui, secondBatch.agent]) assert.equal(board.agents.find(row => row.id === id)?.plan_only, undefined);

  // The goals.plan link also excludes plans owned by an interactive delegator.
  db.prepare('UPDATE plans SET delegator = ? WHERE id = ?').run(d, goalId);
  assert.deepEqual((await dash.snapshot()).plans.map(row => row.plan), [plan]);
  db.prepare('UPDATE delegators SET active = 0 WHERE id = ?').run(d);
  const endedDelegator = await dash.snapshot();
  assert.deepEqual(endedDelegator.plans, []);
  assert.ok(endedDelegator.agents.every(row => row.id !== api && row.id !== firstBatch.agent));
});

test('completed and cancelled plans expire from the board one day after ending', async (t) => {
  const { db, dash, submit, mergeTask, post } = await setup(t);
  const done = await submit([task('done')]);
  await mergeTask(done.tasks[0].id);
  const cancelled = await submit([task('start'), task('later', { dependsOn: ['start'] })]);
  assert.equal((await post('plan.cancel', { plan: cancelled.plan })).code, 200);
  assert.deepEqual(db.prepare('SELECT task, state FROM agents WHERE plan = ? ORDER BY task').all(cancelled.plan)
    .map(({ task, state }) => [task, state]), [['later', 'killed'], ['start', 'working']]);
  for (const id of [done.plan, cancelled.plan]) {
    const { ended_at } = db.prepare('SELECT ended_at FROM plans WHERE id = ?').get(id);
    assert.ok(ended_at >= ago(1));
  }
  db.prepare('UPDATE plans SET ended_at = ?').run(ago(23));
  assert.deepEqual((await dash.snapshot()).plans.map(({ plan, state, merged }) => ({ plan, state, merged })), [
    { plan: cancelled.plan, state: 'cancelled', merged: 0 },
    { plan: done.plan, state: 'done', merged: 1 },
  ]);
  db.prepare('UPDATE plans SET ended_at = ?').run(ago(25));
  assert.deepEqual((await dash.snapshot()).plans, []);
});

test('dashboard plan.retry takes an exited task: its worker is killed, freeing the slot', async (t) => {
  const { db, submit, post } = await setup(t);
  const { plan, tasks } = await submit([task('api'), task('ui', { dependsOn: ['api'] })]);
  const api = tasks.find(row => row.task === 'api').id;
  db.prepare("UPDATE agents SET state = 'exited' WHERE id = ?").run(api);
  const retried = await post('plan.retry', { plan, task: 'api' });
  assert.equal(retried.code, 200, retried.json.error);
  assert.equal(retried.json.result.replaces, api);
  assert.notEqual(retried.json.result.state, 'queued', 'the old worker no longer holds a place');
  const old = db.prepare('SELECT state, slot FROM agents WHERE id = ?').get(api);
  assert.equal(old.state, 'killed');
  const now = db.prepare('SELECT slot FROM agents WHERE id = ?').get(retried.json.result.id);
  assert.equal(now.slot, old.slot, 'the freed slot is used again');
});

async function exitedTask(t) {
  const s = await setup(t);
  const { plan, tasks } = await s.submit([task('api'), task('ui', { dependsOn: ['api'] })]);
  const api = tasks.find(row => row.task === 'api').id;
  s.db.prepare("UPDATE agents SET state = 'exited' WHERE id = ?").run(api);
  const rows = () => s.db.prepare("SELECT id, state FROM agents WHERE plan = ? AND task = 'api'").all(plan).map(r => ({ ...r }));
  const stopped = [];
  s.host.stopWorker = async (_slot, id) => { stopped.push(id); };
  return { ...s, plan, api, rows, stopped };
}

test('a rejected plan.retry leaves an exited worker as it was', async (t) => {
  const { plan, api, rows, stopped, post } = await exitedTask(t);
  for (const bad of [{ model: 'no-such-model' }, { vendor: 'nobody' }, { brief: ' ' }]) {
    assert.equal((await post('plan.retry', { plan, task: 'api', ...bad })).code, 400, JSON.stringify(bad));
    assert.deepEqual(rows(), [{ id: api, state: 'exited' }]);
  }
  assert.deepEqual(stopped, []);
});

test('plan.cancel while a retry gives up the exited worker: no replacement starts', async (t) => {
  const { plan, api, rows, host, post } = await exitedTask(t);
  let release, held;
  const holding = new Promise(r => { held = r; });
  host.stopWorker = async (_slot, id) => { if (id === api) { held(); await new Promise(r => { release = r; }); } };
  const retry = post('plan.retry', { plan, task: 'api' });
  await holding;
  assert.equal((await post('plan.cancel', { plan })).code, 200);
  release();
  const res = await retry;
  assert.equal(res.code, 400);
  assert.match(res.json.error, /cancelled/);
  assert.deepEqual(rows(), [{ id: api, state: 'killed' }]);
});

test('dashboard plan actions require the header and goal plans use goal.task', async (t) => {
  const { db, core, submit, goalPlan, post } = await setup(t);
  const { plan, tasks } = await submit([task('api'), task('ui', { dependsOn: ['api'] })]);
  const args = { plan, task: 'ui' };
  assert.equal((await post('plan.detach', args, false)).code, 403);
  const dependencies = async (id) => (await core.call('plan.show', { plan: id })).tasks.find(task => task.task === 'ui').dependsOn;
  assert.deepEqual(await dependencies(plan), ['api']);
  const detached = await post('plan.detach', args);
  assert.equal(detached.code, 200);
  assert.deepEqual(detached.json.result.dropped, ['api']);
  assert.deepEqual(await dependencies(plan), []);
  const api = tasks.find(row => row.task === 'api').id;
  await core.call('kill', { agent: api });
  const retried = await post('plan.retry', { plan, task: 'api' });
  assert.equal(retried.code, 200);
  assert.equal(retried.json.result.replaces, api);
  assert.notEqual(retried.json.result.id, api);
  const goal = await goalPlan();
  for (const action of ['plan.detach', 'plan.retry', 'plan.cancel']) {
    const refused = await post(action, { ...args, plan: goal.plan });
    assert.equal(refused.code, 400);
    assert.match(refused.json.error, /goal\.task/);
  }
  assert.deepEqual(await dependencies(goal.plan), ['api']);
  await core.call('goal.kill', { goal: goal.goal });
  const killed = db.prepare('SELECT state, ended_at FROM plans WHERE id = ?').get(goal.plan);
  assert.equal(killed.state, 'cancelled');
  assert.ok(killed.ended_at >= ago(1));
});

test('dashboard plan actions refuse a goal delegator plan before goals.plan is linked', async (t) => {
  const { db, core, host, post } = await setup(t);
  const { goal, planner } = await core.call('goal.start', { repo: 'gitgiant/demo', spec: 'Build a goal' });
  const asPlanner = core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(planner).token, 'ADMIN');

  // Hold startQueued inside planSubmit (second gpuAvailable call) so the plan row exists while goals.plan is still NULL.
  let calls = 0, entered, release;
  const paused = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  host.gpuAvailable = async () => {
    if (++calls === 2) { entered(); await resume; }
    return true;
  };

  const submitting = core.call('goal.submit', {
    plan: {
      requirements: [{ id: 'R1', text: 'Build and use the API' }],
      tasks: [task('api', { covers: ['R1'], gpu: true }), task('ui', { dependsOn: ['api'], covers: ['R1'] })],
    },
  }, asPlanner);

  await paused;
  try {
    assert.equal(db.prepare('SELECT plan FROM goals WHERE id = ?').get(goal).plan, null);
    const row = db.prepare('SELECT id, state FROM plans WHERE delegator = ?').get(goal);
    assert.ok(row);
    assert.equal(row.state, 'active');

    for (const action of ['plan.detach', 'plan.retry', 'plan.cancel']) {
      const refused = await post(action, { plan: row.id, task: 'ui' });
      assert.equal(refused.code, 400, action);
      assert.match(refused.json.error, /goal\.task/);
    }
    assert.equal(db.prepare('SELECT state FROM plans WHERE id = ?').get(row.id).state, 'active');
  } finally {
    release();
    delete host.gpuAvailable;
    await submitting;
  }
});

test('the diff view shows a clone\'s change since base, committed and not, through Clone', async (t) => {
  const { dash, db, clones, submit } = await setup(t);
  const { tasks: [{ id }] } = await submit([task('api')]);
  clones.started(id);
  clones.land({ 'other.txt': 'someone else\n' });
  clones.commit(id, { 'a.js': 'one\n' });
  clones.dirty(id, 'README.md', '# changed\n');
  clones.dirty(id, 'new.txt', 'new\n');
  const d = await get(dash, db, `/dash/agent/${id}/diff`);
  assert.match(d.base, /^[0-9a-f]{12}$/);
  assert.match(d.stat, /^ README\.md /, 'git\'s stat as printed');
  assert.deepEqual(d.files.map(f => f.path).filter(p => !p.startsWith('work/')), ['README.md', 'a.js']);
  assert.match(d.files.find(f => f.path === 'a.js').patch, /\+one\n$/);
  assert.deepEqual(d.untracked, ['new.txt']);
});

test('plan and goal snapshots include current-head review state, clear on new head, and keep ended reviewers selectable', async (t) => {
  const { db, core, dash, submit, goalPlan } = await setup(t);
  const { plan, tasks } = await submit([task('api'), task('ui', { dependsOn: ['api'] })], 'Reviewed plan');
  const api = tasks.find(x => x.task === 'api').id;
  const revId = 'codex_gpt-5.5_rev01';
  const insertReviewer = (id, implId, state = 'queued', extra = {}) => {
    const row = db.prepare('SELECT delegator, repo, base, branch, brief FROM agents WHERE id = ?').get(implId);
    db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, role, depends_on, created_at, updated_at, host)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'review', ?, ?, ?, 'hub')`)
      .run(id, row.delegator, extra.vendor || 'codex', extra.model || 'gpt-5.5-codex', row.repo, row.base, row.branch, row.brief, `Review: ${implId}`, state, `tok_${id}`, implId, ago(2), ago(1));
  };
  const snapTask = async () => (await dash.snapshot()).plans.find(p => p.plan === plan).tasks.find(x => x.task === 'api');

  // 1. No review yet.
  assert.equal((await snapTask()).review, undefined);

  // 2. Queued reviewer on current head.
  insertReviewer(revId, api, 'queued');
  db.prepare("UPDATE agents SET sha = 'sha1', review_sha = 'sha1', review_state = 'reviewing', review_round = 1, reviewer = ? WHERE id = ?").run(revId, api);
  assert.deepEqual((await snapTask()).review, { reviewer: revId, round: 1, state: 'queued', verdict: null });

  // 3. Waiting for vendor reset (exhausted vendor plan window, and manual reset-override).
  const future = new Date(Date.now() + 1800e3).toISOString();
  db.prepare("INSERT INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES ('hl-w1', 'codex', '5h', 100, ?, ?)").run(future, ago(0.05));
  assert.deepEqual((await snapTask()).review, { reviewer: revId, round: 1, state: 'waiting for codex reset', verdict: null });
  db.prepare("UPDATE slot_usage SET used_pct = 20 WHERE vendor = 'codex'").run();
  db.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run(`reset-override:${revId}`, JSON.stringify({ mode: 'wait', vendor: 'codex', window: '5h', resets_at: future }));
  assert.deepEqual((await snapTask()).review, { reviewer: revId, round: 1, state: 'waiting for codex reset', verdict: null });
  db.prepare("DELETE FROM kv WHERE key = ?").run(`reset-override:${revId}`);

  // 4. Actively reviewing.
  db.prepare("UPDATE agents SET state = 'working' WHERE id = ?").run(revId);
  assert.deepEqual((await snapTask()).review, { reviewer: revId, round: 1, state: 'reviewing', verdict: null });

  // 5. Changes requested (falls back to finding text when summary is empty).
  db.prepare("INSERT INTO reviews (agent, reviewer, round, sha, verdict, summary, findings, at) VALUES (?, ?, 1, 'sha1', 'changes', '', ?, ?)")
    .run(api, revId, JSON.stringify([{ file: 'src/api.mjs', line: 10, severity: 'high', text: 'Validate input bounds' }]), ago(0.5));
  db.prepare("UPDATE agents SET review_state = 'changes' WHERE id = ?").run(api);
  assert.deepEqual((await snapTask()).review, { reviewer: revId, round: 1, state: 'changes', verdict: 'changes', summary: 'Validate input bounds' });

  // 6. New head reported (sha2 != review_sha): stale verdict clears until round 2 starts.
  db.prepare("UPDATE agents SET sha = 'sha2' WHERE id = ?").run(api);
  assert.equal((await snapTask()).review, undefined);
  db.prepare("UPDATE agents SET review_sha = 'sha2', review_state = 'reviewing', review_round = 2 WHERE id = ?").run(api);
  assert.deepEqual((await snapTask()).review, { reviewer: revId, round: 2, state: 'reviewing', verdict: null });

  // 7. Approved on round 2, then implementer merges and reviewer closes >24h ago: still selectable via plan_only.
  db.prepare("INSERT INTO reviews (agent, reviewer, round, sha, verdict, summary, findings, at) VALUES (?, ?, 2, 'sha2', 'approve', 'Bounds validated; ready to merge.', '[]', ?)")
    .run(api, revId, ago(0.2));
  db.prepare("UPDATE agents SET state = 'merged', review_state = 'approved' WHERE id = ?").run(api);
  db.prepare("UPDATE agents SET state = 'closed', updated_at = ? WHERE id = ?").run(ago(26), revId);
  const board = await dash.snapshot();
  const approvedTask = board.plans.find(p => p.plan === plan).tasks.find(x => x.task === 'api');
  assert.deepEqual(approvedTask.review, { reviewer: revId, round: 2, state: 'approved', verdict: 'approve', summary: 'Bounds validated; ready to merge.' });
  const revAgent = board.agents.find(a => a.id === revId);
  assert.equal(revAgent?.ended, true);
  assert.equal(revAgent?.plan_only, true, 'ended reviewer older than 24h stays selectable from the plan graph');

  // 8. Goal panel tasks also carry review metadata and keep ended reviewers selectable.
  const { goal } = await goalPlan();
  const goalApi = (await dash.snapshot()).goals.find(g => g.id === goal).tasks.find(x => x.task === 'api').agent;
  const goalRev = 'agy_gemini_grev1';
  insertReviewer(goalRev, goalApi, 'closed', { vendor: 'agy', model: 'gemini-3.8-flash' });
  db.prepare("UPDATE agents SET updated_at = ? WHERE id = ?").run(ago(26), goalRev);
  db.prepare("INSERT INTO reviews (agent, reviewer, round, sha, verdict, summary, findings, at) VALUES (?, ?, 1, 'gsha1', 'approve', 'Goal API approved.', '[]', ?)")
    .run(goalApi, goalRev, ago(0.1));
  db.prepare("UPDATE agents SET sha = 'gsha1', review_sha = 'gsha1', review_state = 'approved', review_round = 1, reviewer = ? WHERE id = ?").run(goalRev, goalApi);
  const goalBoard = await dash.snapshot();
  assert.deepEqual(goalBoard.goals.find(g => g.id === goal).tasks.find(x => x.task === 'api').review, {
    reviewer: goalRev, round: 1, state: 'approved', verdict: 'approve', summary: 'Goal API approved.',
  });
  assert.equal(goalBoard.agents.find(a => a.id === goalRev)?.plan_only, true);
});

test('plan and goal snapshots derive task activity, progress, quota countdowns, vendor/host, cost, retries, test rounds and PR number server-side', async (t) => {
  const { db, core, dash, host, submit, mergeTask, goalPlan } = await setup(t);
  host.name = 'old';
  const { plan, tasks } = await submit([
    task('api', { vendor: 'agy', model: 'gemini-3.8-flash-medium' }),
    task('ui', { dependsOn: ['api'], vendor: 'claude', model: 'haiku-5-5' }),
    task('quota-t', { vendor: 'codex', model: 'gpt-6-luna' }),
  ], 'Activity plan');
  const api = tasks.find(x => x.task === 'api').id;
  const ui = tasks.find(x => x.task === 'ui').id;
  const qt = tasks.find(x => x.task === 'quota-t').id;
  const snapPlan = async () => Object.fromEntries((await dash.snapshot()).plans.find(p => p.plan === plan).tasks.map(x => [x.task, x]));

  // Initial states: api building on hub ('old'), ui waiting on dep 'api'.
  let byTask = await snapPlan();
  assert.equal(byTask.api.activity.kind, 'building');
  assert.equal(byTask.api.vendor, 'agy');
  assert.equal(byTask.api.host, 'old');
  assert.equal(byTask.ui.activity.kind, 'dep');
  assert.match(byTask.ui.activity.detail, /api/);

  // Gate progress 3/7 from prior passing full-suite job (passed=7) + running gate heartbeat (results=3).
  const nowIso = new Date().toISOString();
  db.prepare(`INSERT INTO tests (id, agent, requester, repo, sha, selector, gpu, on_host, artifacts, timeout_s, round, purpose, state, report, created_at, claimed_at, done_at)
    VALUES ('t_prev', ?, 'hauptling', 'gitgiant/demo', 'sha0', '', 0, 0, '[]', 600, 1, 'gate', 'done', ?, ?, ?, ?)`)
    .run(api, JSON.stringify({ status: 'pass', passed: 7, failed: 0, skipped: 0, duration_s: 12 }), ago(1), ago(1), ago(0.9));
  db.prepare(`INSERT INTO tests (id, agent, requester, repo, sha, selector, gpu, on_host, artifacts, timeout_s, round, purpose, state, created_at, claimed_at)
    VALUES ('t_gate1', ?, 'hauptling', 'gitgiant/demo', 'sha1', '', 0, 0, '[]', 600, 1, 'gate', 'running', ?, ?)`)
    .run(api, nowIso, nowIso);
  db.prepare(`INSERT INTO tests (id, agent, requester, repo, sha, selector, gpu, on_host, artifacts, timeout_s, round, purpose, state, report, created_at, done_at)
    VALUES ('t_ag1', ?, ?, 'gitgiant/demo', 'sha1', 'test/a.mjs', 0, 0, '[]', 600, 1, 'agent', 'done', ?, ?, ?),
           ('t_ag2', ?, ?, 'gitgiant/demo', 'sha1', 'test/b.mjs', 0, 0, '[]', 600, 2, 'agent', 'done', ?, ?, ?)`)
    .run(api, api, JSON.stringify({ status: 'pass', passed: 2, failed: 0, skipped: 0 }), ago(0.5), ago(0.4),
      api, api, JSON.stringify({ status: 'pass', passed: 3, failed: 0, skipped: 0 }), ago(0.3), ago(0.2));
  await core.call('test.heartbeat', { id: 't_gate1', progress: { step: 'tests', line: 'ok 3 - routes', results: 3 } });
  db.prepare("UPDATE agents SET state = 'done', sha = 'sha1', gate = 'tests', pr_url = 'https://github.com/gitgiant/demo/pull/48', pr_number = 48, usage = ? WHERE id = ?")
    .run(JSON.stringify({ cost_usd: 0.31, cost_estimated: true, tokens_in: 50000, tokens_out: 4000 }), api);

  // Quota wait with future reset timestamp on quota-t.
  const resetIso = new Date(Date.now() + 3 * 3600e3 + 58 * 60e3).toISOString();
  db.prepare("UPDATE agents SET state = 'queued', container = 'none' WHERE id = ?").run(qt);
  db.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run(`reset-override:${qt}`, JSON.stringify({ mode: 'wait', vendor: 'codex', window: '5h', resets_at: resetIso }));

  byTask = await snapPlan();
  assert.equal(byTask.api.activity.kind, 'gate');
  assert.deepEqual(byTask.api.activity.progress, { done: 3, total: 7, step: 'tests' });
  assert.equal(byTask.api.prNumber, 48);
  assert.equal(byTask.api.testRounds, 2);
  assert.equal(byTask.api.spent.usd, 0.31);
  assert.equal(byTask.api.spent.estimated, true);
  assert.equal(byTask['quota-t'].activity.kind, 'quota');
  assert.equal(byTask['quota-t'].activity.resets_at, resetIso);

  // Merging state via landing.merging_since, then merged.
  db.prepare("UPDATE tests SET state = 'done', report = ? WHERE id = 't_gate1'").run(JSON.stringify({ status: 'pass', passed: 7, failed: 0, skipped: 0 }));
  db.prepare("INSERT OR REPLACE INTO landing (agent, merging_since) VALUES (?, ?)").run(api, nowIso);
  byTask = await snapPlan();
  assert.equal(byTask.api.activity.kind, 'merging');
  assert.equal(byTask.api.activity.since, nowIso);

  db.prepare("DELETE FROM landing WHERE agent = ?").run(api);
  db.prepare("UPDATE agents SET state = 'working' WHERE id = ?").run(api);
  await mergeTask(api);
  byTask = await snapPlan();
  assert.equal(byTask.api.activity.kind, 'merged');

  // Satellite host name + offline host → blocked.
  db.prepare("INSERT INTO hosts (name, key_hash, online, created_at, last_seen) VALUES ('gpu-box', 'h', 1, ?, ?)").run(nowIso, nowIso);
  db.prepare("UPDATE agents SET state = 'working', host = 'gpu-box' WHERE id = ?").run(ui);
  byTask = await snapPlan();
  assert.equal(byTask.ui.host, 'gpu-box');
  assert.equal(byTask.ui.activity.kind, 'building');
  db.prepare("UPDATE hosts SET online = 0 WHERE name = 'gpu-box'").run();
  byTask = await snapPlan();
  assert.equal(byTask.ui.activity.kind, 'blocked');
  assert.equal(byTask.ui.activity.label, 'host offline');

  // Goal panel tasks also carry derived activity, vendor and host.
  const { goal } = await goalPlan();
  const goalTasks = (await dash.snapshot()).goals.find(g => g.id === goal).tasks;
  assert.equal(goalTasks.find(x => x.task === 'api').activity.kind, 'building');
  assert.equal(goalTasks.find(x => x.task === 'api').host, 'old');
  assert.equal(goalTasks.find(x => x.task === 'ui').activity.kind, 'dep');
});

