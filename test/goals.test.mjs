import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import * as goals from '../src/goals.mjs';

/** Goals (PRD "Software Factory", part 4) on fakes like test/plans.test.mjs's. */
function fakeHost() {
  const calls = [];
  const inputs = [];
  const typed = [];
  const state = { heads: new Map(), n: 0, base: 'b'.repeat(40), files: {}, env: {} };
  const headOf = (dir) => { if (!state.heads.has(dir)) state.heads.set(dir, `${(++state.n).toString(16).padStart(4, '0')}aaaa`); return state.heads.get(dir); };
  return {
    calls, inputs, typed, state, workRoot: '/hl/work',
    async run(user, argv, opts = {}) {
      calls.push([user, ...argv]);
      if (opts.input) inputs.push(opts.input);
      if (argv[0] === 'git' && argv[1] === 'ls-remote') return { stdout: `${state.base}\trefs/heads/main\n` };
      const dir = argv[0] === 'git' ? argv[2] : null;
      const g = dir ? argv.slice(3).filter((x, i, all) => x !== '-c' && all[i - 1] !== '-c') : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'merge-base') return { stdout: `${'f'.repeat(40)}\n` };
      if (g?.[0] === 'rev-parse') return { stdout: `${headOf(dir)}\n` };
      if (g?.[0] === 'status') return { stdout: '' };
      if (g?.[0] === 'rev-list') return { stdout: '1\n' };
      if (g?.[0] === 'diff') return { stdout: '' };
      if (argv[0] === 'cat') { if (state.files[argv[1]] != null) return { stdout: state.files[argv[1]] }; throw new Error('no file'); }
      return { stdout: '' };
    },
    async startWorker({ slot, id, dir, argv, env }) { calls.push(['tmux', slot, id, dir, argv]); state.env[id] = env; },
    async tmuxType(slot, id, text) { typed.push([id, text]); },
    async stopWorker(user, session) { calls.push(['kill', session]); },
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
    attachArgv: () => [],
    async hostGit() { return 'main'; },
    // Script maps: a job ends when a test resolves it (state.mapEnd[id]).
    mapJobs: [],
    async startMapJob(job) { this.mapJobs.push(job); state.mapEnd = state.mapEnd || {}; state.mapWait = state.mapWait || {}; state.mapWait[job.id] = new Promise(r => { state.mapEnd[job.id] = r; }); },
    async waitMapJob(id) { return state.mapWait[id]; },
  };
}

/** The squash commit a merged PR left on base. */
const mergeOid = (n) => String(n).padStart(40, 'c');

function fakeGithub() {
  const log = [];
  const merged = new Set();
  let next = 5;
  return {
    log, merged,
    gitAuthEnv: async () => ({}),
    prFind: async () => null,
    prCreate: async (slug, branch, base, title, body) => { const n = next++; log.push(['create', n, branch, body]); return { url: `https://github.com/${slug}/pull/${n}`, number: n }; },
    requiredChecks: async () => [],
    prAutoMerge: async (s, n) => log.push(['auto', n]),
    prMerge: async (s, n) => { log.push(['merge', n]); merged.add(n); },
    prView: async (s, n) => ({ state: merged.has(n) ? 'MERGED' : 'OPEN', headRefOid: 'x', statusCheckRollup: [], mergeCommit: merged.has(n) ? { oid: mergeOid(n) } : null }),
    prComment: async () => {},
    issueView: async (s, n) => ({ title: `Issue ${n}`, body: 'Make the thing.\n- R: it works', state: 'OPEN' }),
    issueComment: async (s, n, body) => log.push(['issue-comment', n, body]),
    issueClose: async (s, n) => log.push(['issue-close', n]),
  };
}

const settle = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 25)); };

async function setup({ models = () => loadModels(join(tmpdir(), 'none.json')) } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub();
  const core = createCore({ db, host, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => false, models, saveVendor: () => { throw new Error('tests never write models.json'); }, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN', parkDelayMs: 5 });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const goal = (id) => db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
  const as = (id) => core.authenticate(row(id).token, 'ADMIN');
  const runner = core.authenticate('RUN', 'ADMIN');
  /** Every queued test job passes (or `status(job)` decides). */
  const runTests = async (status = () => 'pass') => {
    for (let job; (job = (await core.call('test.claim', { wait: 0 }, runner)).job);) {
      const s = status(job);
      await core.call('test.report', { id: job.id, report: { sha: job.sha, status: s, passed: s === 'pass' ? 3 : 2, failed: s === 'pass' ? 0 : 1, skipped: 0, failures: s === 'pass' ? [] : [{ test_id: 'test/x.test.mjs > it breaks', loc: 'test/x.test.mjs:3' }], duration_s: 1 } }, runner);
      await settle(1);
    }
    await settle();
  };
  const events = (kind) => db.prepare('SELECT text FROM events WHERE kind = ? ORDER BY id').all(kind).map(e => e.text);
  const mailTo = (id) => db.prepare('SELECT text FROM mail WHERE recipient = ? ORDER BY id').all(id).map(m => m.text);
  const stop = async (id) => { core.call('hook', { vendor: row(id).vendor, event: 'Stop' }, as(id)); await settle(); };
  return { db, host, gh, core, row, goal, as, runTests, events, mailTo, stop };
}

const plan = (extra = {}) => ({
  title: 'Thing',
  requirements: [{ id: 'R1', text: 'The API answers' }, { id: 'R2', text: 'The UI shows it' }],
  tasks: [
    { name: 'api', goal: 'Add the endpoint', acceptance: 'GET /x answers 200', paths: ['src/api/**'], covers: ['R1'], difficulty: 'easy', checks: [['npm', 'test', '--', 'test/api.test.mjs']], vendor: 'claude', model: 'haiku-5-5' },
    { name: 'ui', goal: 'Show it', paths: ['src/ui/**'], covers: ['R2'], dependsOn: ['api'], vendor: 'claude', model: 'haiku-5-5' },
  ],
  ...extra,
});

/** Starts a goal, lets its planner submit `p`, returns ids. */
async function planned(t, p = plan(), opts = {}) {
  const r = await t.core.call('goal.start', { spec: '# Thing\n\nThe API answers; the UI shows it.', repo: 'gitgiant/demo', ...opts });
  await settle();
  const res = await t.core.call('goal.submit', { plan: p }, t.as(r.planner));
  await settle();
  return { ...r, res };
}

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
  assert.equal(goals.checkVerdict({ requirements: [{ id: 'R1', met: true }, { id: 'R2', met: false, reason: 'no UI' }] }, reqs).length, 2);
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
  assert.equal(row(r.planner).state, 'parked');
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

test('approval: the plan waits behind a block until approved; revise goes back to the planner', async () => {
  const t = await setup();
  const { r, res } = await planned(t, plan(), { approvePlan: true }).then(x => ({ r: x, res: x.res }));
  assert.equal(res.status, 'approval');
  let g = t.goal(r.goal);
  assert.equal(g.state, 'approval');
  assert.equal(JSON.parse(g.blocks)[0].kind, 'approval');
  assert.match(t.events('plan-ready')[0], /2 tasks waits for your approval/);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM agents WHERE plan IS NOT NULL').get().n, 0, 'nothing runs before approval');
  await t.core.call('goal.revise', { goal: r.goal, text: 'split the API task' });
  await settle();
  assert.equal(t.goal(r.goal).state, 'planning');
  assert.match(t.mailTo(r.planner).at(-1), /revise the plan: split the API task/);
  await t.core.call('goal.submit', { plan: plan() }, t.as(r.planner)); await settle();
  await t.core.call('goal.approve', { goal: r.goal }); await settle();
  g = t.goal(r.goal);
  assert.equal(g.state, 'running');
  assert.deepEqual(JSON.parse(g.blocks), []);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM agents WHERE plan IS NOT NULL AND role = 'impl'").get().n, 2);
});

test('a lost task: the engine retries once, the planner decides the second time, the third loss blocks', async () => {
  const t = await setup();
  const r = await planned(t);
  const g0 = t.goal(r.goal);
  await t.stop(r.planner);
  const api = () => t.db.prepare("SELECT * FROM agents WHERE plan = ? AND task = 'api' AND role = 'impl' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(g0.plan);
  const first = api().id;
  await t.core.call('kill', { agent: first }); await settle();
  assert.notEqual(api().id, first, 'retried by the engine');
  assert.equal(JSON.parse(t.goal(r.goal).retries).api, 1);
  assert.match(t.events('goal-retry')[0], /task api killed .* retried as/);
  const second = api().id;
  await t.core.call('kill', { agent: second }); await settle();
  assert.equal(api().id, second, 'not retried again by the engine');
  assert.equal(t.row(r.planner).state, 'working', 'the planner is brought back (warm)');
  assert.match(t.mailTo(r.planner).at(-1), /Task api was lost twice/);
  await t.core.call('goal.retry', { task: 'api', model: 'sonnet-5-5' }, t.as(r.planner)); await settle();
  assert.equal(api().model, 'sonnet-5-5');
  assert.equal(JSON.parse(t.goal(r.goal).retries).api, 2);
  await t.core.call('kill', { agent: api().id }); await settle();
  const blocks = JSON.parse(t.goal(r.goal).blocks);
  assert.equal(blocks[0].kind, 'retries');
  await assert.rejects(t.core.call('goal.retry', { task: 'api' }, t.as(r.planner)), /retried 2 times, the limit/);
  await t.core.call('goal.raise', { goal: r.goal, retries: 3 }); await settle();
  assert.deepEqual(JSON.parse(t.goal(r.goal).blocks), []);
  await t.core.call('goal.retry', { task: 'api' }, t.as(r.planner)); await settle();
  assert.equal(api().state, 'working');
});

test('judgment events wake the planner; its verbs stay inside its goal', async () => {
  const t = await setup();
  const r = await planned(t);
  await t.stop(r.planner);
  const g = t.goal(r.goal);
  const api = t.db.prepare("SELECT id FROM agents WHERE plan = ? AND task = 'api'").get(g.plan).id;
  await t.core.call('report', { text: 'which port?', status: 'question', questions: ['Which port should it listen on?'] }, t.as(api)); await settle();
  assert.match(t.mailTo(r.planner).at(-1), /asks: Which port should it listen on\?/);
  await t.core.call('goal.mail', { task: 'api', text: 'Port 8080.' }, t.as(r.planner)); await settle();
  assert.match(t.mailTo(api).at(-1), /Port 8080/);
  await assert.rejects(t.core.call('goal.mail', { task: 'nope', text: 'x' }, t.as(r.planner)), /no task nope/);
  await assert.rejects(t.core.call('goal.cancelTask', { task: 'api' }, t.as(r.planner)), /has started|depend on api/);
  await assert.rejects(t.core.call('goal.submit', { plan: plan() }, t.as(api)), /Only a goal's planner/);
  await assert.rejects(t.core.call('merge', { agent: api }, t.as(r.planner)), /not allowed for workers/);
  const s = await t.core.call('goal.status', {}, t.as(r.planner));
  assert.equal(s.tasks.length, 2);
});

test('a cold planner is replaced by a fresh one that starts from the digest and the old notes', async () => {
  const t = await setup();
  const r = await planned(t);
  await t.stop(r.planner);
  const old = t.row(r.planner);
  t.host.state.files[`${old.dir}/.hauptling/notes.md`] = 'Decided: api first.';
  t.db.prepare('UPDATE identities SET seen_at = ? WHERE identity = ?').run(new Date(Date.now() - 2 * 3600e3).toISOString(), old.id);
  t.db.prepare('UPDATE agents SET last_activity_at = ? WHERE id = ?').run(new Date(Date.now() - 2 * 3600e3).toISOString(), old.id);
  await t.core.call('goal.ask', { goal: r.goal, text: 'How is it going?' }); await settle();
  const g = t.goal(r.goal);
  assert.notEqual(g.planner, old.id);
  assert.equal(t.row(old.id).state, 'closed');
  const brief = t.host.inputs.filter(x => x.includes('# Planner for goal')).at(-1);
  assert.match(brief, /state of play \(written by Hauptling\)[\s\S]*- api: working[\s\S]*Decided: api first\.[\s\S]*From the user: How is it going\?/);
});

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

test('budget: a token budget blocks new starts at the cap; a dollar budget is refused with unpriced vendors', async () => {
  const unpriced = () => { const m = loadModels(join(tmpdir(), 'none.json')); m.vendors.codex.models[0].usd_out = null; return m; };
  const u = await setup({ models: unpriced });
  await assert.rejects(u.core.call('goal.start', { spec: 'x', repo: 'gitgiant/demo', budget: '$5' }), /can't count codex/);
  const t = await setup();
  const r = await planned(t, plan(), { budget: '1M', max: 1 });
  await t.stop(r.planner);
  const g = t.goal(r.goal);
  assert.equal(g.budget_tokens, 1e6);
  const api = t.db.prepare("SELECT id FROM agents WHERE plan = ? AND task = 'api'").get(g.plan).id;
  t.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 850e3, tokens_out: 10e3, cost_usd: 3 }), api);
  await t.core.poll(); await settle();
  assert.match(t.events('goal-budget')[0], /86% of its budget/);
  t.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 990e3, tokens_out: 20e3, cost_usd: 4 }), api);
  await t.core.poll(); await settle();
  assert.equal(JSON.parse(t.goal(r.goal).blocks)[0].kind, 'budget');
  // api is killed and retried, but the retry doesn't start: the goal is out of budget.
  await t.core.call('kill', { agent: api }); await settle();
  const retry = t.db.prepare("SELECT * FROM agents WHERE plan = ? AND task = 'api' ORDER BY created_at DESC, rowid DESC").get(g.plan);
  assert.equal(retry.state, 'queued');
  await t.core.call('goal.raise', { goal: r.goal, budget: '3M' }); await settle();
  assert.equal(t.row(retry.id).state, 'working');
  assert.deepEqual(JSON.parse(t.goal(r.goal).blocks), []);
});

test('final gate fails: bisect over the goal commits names the culprit and a fix task runs; its merge reruns the gate', async () => {
  const t = await setup();
  const r = await planned(t, plan({ tasks: [plan().tasks[0], { ...plan().tasks[1], dependsOn: [] }] }));
  await t.stop(r.planner);
  const g = t.goal(r.goal);
  const ids = Object.fromEntries(t.db.prepare("SELECT task, id FROM agents WHERE plan = ? AND role = 'impl'").all(g.plan).map(x => [x.task, x.id]));
  for (const id of [ids.api, ids.ui]) {
    await t.core.call('report', { text: 'done' }, t.as(id)); await settle();
    await t.runTests();
    await t.core.call('review.submit', { verdict: 'approve' }, t.as(t.row(id).reviewer)); await settle();
    await t.core.poll(); await settle();
  }
  assert.equal(t.goal(r.goal).state, 'final');
  const shas = [mergeOid(t.row(ids.api).pr_number), mergeOid(t.row(ids.ui).pr_number)];
  // The final gate on base fails; the first goal commit passes, the second fails.
  await t.runTests(job => (job.sha === shas[0] ? 'pass' : 'fail'));
  const fin = JSON.parse(t.goal(r.goal).final);
  assert.equal(fin.stage, 'fix');
  assert.equal(fin.culprit, shas[1]);
  const fix = t.row(fin.fix);
  assert.match(fix.brief, new RegExp(`names ${shas[1].slice(0, 12)} \\(task ui`));
  assert.match(fix.brief, /Failing: test\/x\.test\.mjs > it breaks/);
  await t.core.call('report', { text: 'fixed' }, t.as(fix.id)); await settle();
  await t.runTests(job => (job.sha === fix.sha || t.goal(r.goal).state === 'final' ? 'pass' : 'fail'));
  await t.core.call('review.submit', { verdict: 'approve' }, t.as(t.row(fix.id).reviewer)); await settle();
  await t.core.poll(); await settle();
  assert.equal(t.row(fix.id).state, 'merged');
  await t.runTests();
  assert.equal(t.goal(r.goal).state, 'verifying');
});

test('final review gaps go to the planner as an amendment; adopt and release; kill stops everything but merged work', async () => {
  const t = await setup();
  const r = await planned(t, plan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [plan().tasks[0]] }), { issue: 7 });
  assert.equal(t.goal(r.goal).issue, 7);
  await t.stop(r.planner);
  const g = t.goal(r.goal);
  const api = t.db.prepare("SELECT id FROM agents WHERE plan = ? AND task = 'api'").get(g.plan).id;
  await t.core.call('report', { text: 'done' }, t.as(api)); await settle();
  await t.runTests();
  await t.core.call('review.submit', { verdict: 'approve' }, t.as(t.row(api).reviewer)); await settle();
  await t.core.poll(); await settle();
  await t.runTests();
  const v = JSON.parse(t.goal(r.goal).final).verifier;
  await t.core.call('goal.verdict', { verdict: [{ id: 'R1', met: false, reason: 'answers 500 on empty input' }] }, t.as(v)); await settle();
  assert.equal(t.goal(r.goal).state, 'running');
  assert.match(t.mailTo(t.goal(r.goal).planner).at(-1), /gaps: R1: answers 500 on empty input/);
  // Adopted: a delegator session drives it; its events are left for that session's `wait`.
  const a = await t.core.call('goal.adopt', { goal: r.goal });
  assert.match(a.note, /resume --delegator/);
  t.core.emit(r.goal, null, 'note', 'for the session');
  assert.equal((await t.core.call('wait', { delegator: r.goal, timeout: 0 })).events.at(-1).text, 'for the session');
  await t.core.call('goal.release', { goal: r.goal }); await settle();
  assert.notEqual(t.goal(r.goal).state, 'adopted');
  const k = await t.core.call('goal.kill', { goal: r.goal }); await settle();
  assert.equal(t.goal(r.goal).state, 'killed');
  assert.equal(t.row(api).state, 'merged', 'merged work is never touched');
  assert.ok(k.killed.includes(t.goal(r.goal).planner));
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
  assert.deepEqual(taskActions({ state: 'killed', agent: 'x', dependsOn: ['a'] }), ['retry', 'detach', 'cancel']);
  assert.deepEqual(taskActions({ state: 'working', agent: 'x', dependsOn: [] }), []);
  assert.deepEqual(taskActions({ state: 'waiting', agent: 'x', dependsOn: ['a'] }), ['detach', 'cancel']);
  assert.deepEqual(endedGoals([{ id: 'g_1' }, { id: 'g_2' }], new Map([['g_1', {}]])).map(g => g.id), ['g_2']);
});

test('a person\'s task verbs pass the retry limit; cost per role; an ended goal runs again with its settings', async () => {
  const t = await setup();
  const r = await planned(t);
  const g0 = t.goal(r.goal);
  await t.stop(r.planner);
  const api = () => t.db.prepare("SELECT * FROM agents WHERE plan = ? AND task = 'api' AND role = 'impl' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(g0.plan);
  t.db.prepare("UPDATE goals SET retry_limit = 0 WHERE id = ?").run(r.goal);
  await assert.rejects(t.core.call('goal.retry', { task: 'api' }, t.as(r.planner)), /the limit/);
  const before = api().id;
  await t.core.call('kill', { agent: before }); await settle();
  assert.equal(api().id, before, 'at the limit: not retried by the engine');
  assert.equal(JSON.parse(t.goal(r.goal).blocks)[0].kind, 'retries');
  const res = await t.core.call('goal.task', { goal: r.goal, task: 'api', action: 'retry' });
  assert.equal(res.action, 'retry');
  assert.notEqual(api().id, before, 'retried by the person');
  assert.match(t.events('goal-task')[0], /the user ran retry on task api/);
  assert.deepEqual(JSON.parse(t.goal(r.goal).blocks), [], 'the retries block it answered is gone');
  await assert.rejects(t.core.call('goal.task', { goal: r.goal, task: 'nope', action: 'retry' }), /no task nope/);
  t.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 1000, tokens_out: 0, cost_usd: 0.5 }), r.planner);
  const s = await t.core.call('goal.status', { goal: r.goal });
  assert.deepEqual(s.byRole.plan, { usd: 0.5, tokens: 1000, n: 1 });
  assert.ok(s.byRole.impl.n >= 2);
  await assert.rejects(t.core.call('goal.again', { goal: r.goal }), /still running/);
  await t.core.call('goal.kill', { goal: r.goal }); await settle();
  const again = await t.core.call('goal.again', { goal: r.goal });
  assert.notEqual(again.goal, r.goal);
  const g2 = t.goal(again.goal);
  assert.equal(g2.spec, g0.spec);
  assert.equal(g2.repo, g0.repo);
  assert.ok(t.core.goalPanel().some(x => x.id === r.goal && x.state === 'killed'), 'an ended goal stays in the panel data (history)');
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
