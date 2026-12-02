import { raiseBudget } from '../src/cliargs.mjs';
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
  await t.core.call('goal.verdict', { verdict: [{ id: 'R1', met: false, severity: 'blocking', reason: 'answers 500 on empty input' }] }, t.as(v)); await settle();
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

test('points: total caps on every vendor block the goal until goal raise', async () => {
  const t = await setup({ models: noAgy });
  const r = await planned(t, plan(), { budget: 'claude:5pt/total,codex:5pt/total' });
  await t.stop(r.planner);
  for (const v of ['claude', 'codex']) t.db.prepare("INSERT INTO goal_points (goal, vendor, window, signin, expires_at, points, at) VALUES (?, ?, '5h', 'hl-w1', ?, 5, ?)").run(r.goal, v, new Date(Date.now() - 3600e3).toISOString(), new Date().toISOString());
  await t.core.poll(); await settle();
  const blocks = JSON.parse(t.goal(r.goal).blocks);
  assert.equal(blocks[0].kind, 'budget', 'past periods still count toward a total');
  assert.match(blocks[0].text, /point budget is spent on every vendor/);
  await assert.rejects(t.core.call('goal.raise', { goal: r.goal, budget: '$5,claude:9pt/total' }), /can't be mixed/);
  const res = await t.core.call('goal.raise', { goal: r.goal, budget: 'claude:20pt/total' }); await settle();
  assert.deepEqual(res.blocks, []);
  assert.deepEqual(JSON.parse(t.goal(r.goal).budget_points), [{ vendor: 'codex', per: 'total', pt: 5 }, { vendor: 'claude', per: 'total', pt: 20 }]);
  assert.deepEqual(res.budget.caps.map(u => [u.vendor, u.used, u.pt, u.over]), [['codex', 5, 5, true], ['claude', 5, 20, false]]);
});

test('budget: a bare number is refused with the forms; "Run again" keeps a token budget readable', () => {
  for (const bare of ['30', '5000000', '1.5', 30]) assert.throws(() => goals.parseBudget(bare), /dollars \("\$20"\), tokens .*points/);
  assert.deepEqual(goals.parseBudget('30tok'), { tokens: 30 });
  assert.deepEqual(goals.parseBudget(goals.budgetSpec({ budget_tokens: 5e6 })), { tokens: 5e6 });
});

test('goal raise: a budget not above what is used is refused and changes nothing', async () => {
  const t = await setup();
  const r = await planned(t, plan(), { budget: '5M', max: 1 });
  const api = t.db.prepare("SELECT id FROM agents WHERE plan = ? AND task = 'api'").get(t.goal(r.goal).plan).id;
  t.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 990e3, tokens_out: 20e3, cost_usd: 40 }), api);
  await assert.rejects(t.core.call('goal.raise', { goal: r.goal, budget: '30' }), /--budget is dollars/);
  await assert.rejects(t.core.call('goal.raise', { goal: r.goal, budget: '500k' }), /already used \(1\.0M tokens are used\)/);
  await assert.rejects(t.core.call('goal.raise', { goal: r.goal, budget: '$30' }), /already used \(\$40\.00 is used\)/);
  assert.equal(t.goal(r.goal).budget_tokens, 5e6);
  await t.core.call('goal.raise', { goal: r.goal, budget: '$50' });
  assert.equal(t.goal(r.goal).budget_usd, 50);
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

/** Every working task of the plan reports, passes its gate, is approved if it has a reviewer and merges; then the final gate runs. */
async function mergeAll(t, planId) {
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
}
const verifierOf = (t, goal) => JSON.parse(t.goal(goal).final).verifier;
const reviewOf = (t, goal) => JSON.parse(t.goal(goal).review || 'null');

test('all gaps minor: the goal is done, one follow-up task starts under it and never reopens it', async () => {
  const t = await setup();
  const r = await planned(t, plan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [plan().tasks[0]] }), { issue: 7 });
  await t.stop(r.planner);
  await mergeAll(t, t.goal(r.goal).plan);
  assert.equal(t.goal(r.goal).state, 'verifying');
  const out = await t.core.call('goal.verdict', { verdict: [{ id: 'R1', met: false, severity: 'minor', reason: 'a record from v1 has no id' }] }, t.as(verifierOf(t, r.goal))); await settle();
  assert.match(out.note, /No blocking gap: the goal is done/);
  const g = t.goal(r.goal);
  assert.equal(g.state, 'done');
  const f = reviewOf(t, r.goal).followup;
  assert.deepEqual(f.gaps, [{ id: 'R1', reason: 'a record from v1 has no id' }]);
  assert.ok(f.agent, 'one follow-up task');
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM agents WHERE delegator = ? AND role = 'impl' AND plan IS NULL").get(r.goal).n, 1);
  assert.equal(t.row(f.agent).state, 'working', 'a done goal lets its follow-up start');
  assert.match(t.row(f.agent).brief, /R1: a record from v1 has no id/);
  assert.match(t.events('goal-done')[0], /every requirement met but for minor gaps.*1 minor gap\(s\) left \(follow-up task .*\): R1: a record from v1 has no id/);
  assert.match(t.gh.log.find(l => l[0] === 'issue-comment' && /goal done/.test(l[2]))[2], /Minor gaps left by the final review \(follow-up task [^)]+\):\n- R1: a record from v1 has no id/);
  const s = await t.core.call('goal.status', { goal: r.goal });
  assert.deepEqual([s.minor.length, s.followup.agent, s.followup.state], [1, f.agent, 'working']);
  const { followupLine } = await import('../web/dashboard/goals.js');
  assert.equal(followupLine(s), '1 minor gap(s) (R1), follow-up task working:');
  // Its outcome doesn't touch the goal.
  await t.core.call('kill', { agent: f.agent }); await settle();
  assert.equal(t.goal(r.goal).state, 'done');
});

test('all gaps minor with the budget spent: the gaps are listed only, nothing spawns', async () => {
  const t = await setup();
  const r = await planned(t, plan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [plan().tasks[0]] }), { budget: '$1' });
  await t.stop(r.planner);
  await mergeAll(t, t.goal(r.goal).plan);
  t.db.prepare("UPDATE agents SET usage = ? WHERE delegator = ? AND role = 'impl'").run(JSON.stringify({ cost_usd: 1.5 }), r.goal);
  await t.core.call('goal.verdict', { verdict: [{ id: 'R1', met: false, severity: 'minor', reason: 'polish' }] }, t.as(verifierOf(t, r.goal))); await settle();
  assert.equal(t.goal(r.goal).state, 'done');
  const f = reviewOf(t, r.goal).followup;
  assert.deepEqual([f.agent, f.budget], [null, false]);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM agents WHERE delegator = ? AND role = 'impl' AND plan IS NULL").get(r.goal).n, 0);
  assert.match(t.events('goal-done')[0], /no budget left for a follow-up: listed only/);
  const s = await t.core.call('goal.status', { goal: r.goal });
  const { followupLine } = await import('../web/dashboard/goals.js');
  assert.equal(followupLine(s), '1 minor gap(s) (R1), listed only: no budget left for a follow-up');
});

test('blocking + minor: the planner amends for the blocking gap; a small fix skips task review and the next final review is incremental', async () => {
  const t = await setup();
  const r = await planned(t);
  await t.stop(r.planner);
  const planId = t.goal(r.goal).plan;
  await mergeAll(t, planId);
  // Cost history: the merged tasks cost $0.05 each, so a like task is estimated at $0.05.
  t.db.prepare("UPDATE agents SET usage = ? WHERE plan = ? AND role = 'impl'").run(JSON.stringify({ cost_usd: 0.05, tokens_in: 1000, tokens_out: 100 }), planId);
  const gateSha = JSON.parse(t.goal(r.goal).final).sha;
  await t.core.call('goal.verdict', { verdict: [{ id: 'R1', met: false, severity: 'blocking', reason: 'answers 500 on empty input' }, { id: 'R2', met: false, severity: 'minor', reason: 'the label is cut on narrow screens' }] }, t.as(verifierOf(t, r.goal))); await settle();
  assert.equal(t.goal(r.goal).state, 'running');
  const planner = t.goal(r.goal).planner;
  const woke = t.mailTo(planner).at(-1);
  assert.match(woke, /blocking gaps: R1: answers 500 on empty input/);
  assert.match(woke, /minor ones, R2, go to a follow-up/);
  assert.match(t.events('goal-final').at(-1), /1 blocking gap\(s\): R1: .*; 1 minor, kept for the end: R2: the label is cut/);
  assert.deepEqual(reviewOf(t, r.goal), { sha: gateSha, gaps: [{ id: 'R1', reason: 'answers 500 on empty input' }], minor: [{ id: 'R2', reason: 'the label is cut on narrow screens' }], small: null });
  // The amendment: one easy task like `api` → $0.05, under $0.20.
  const p = plan();
  p.tasks.push({ name: 'empty', goal: 'Answer 400 on empty input', paths: ['src/api/**'], dependsOn: ['api'], covers: ['R1'], difficulty: 'easy', vendor: 'claude', model: 'haiku-5-5' });
  const res = await t.core.call('goal.submit', { plan: p }, t.as(planner)); await settle();
  assert.equal(res.status, 'amended');
  assert.match(t.events('goal-amended').at(-1), /small fix \(estimate \$0\.05, under \$0\.20\): no task review/);
  assert.equal(reviewOf(t, r.goal).small, true);
  const fix = t.db.prepare("SELECT id FROM agents WHERE plan = ? AND task = 'empty'").get(planId).id;
  assert.equal(t.row(fix).review, 0);
  t.host.state.base = 'd'.repeat(40); // base moved: the fix merged
  await mergeAll(t, planId);
  assert.equal(t.row(fix).reviewer, null, 'no task review in a small-fix round');
  assert.equal(t.row(fix).state, 'merged', 'the gate still ran and it merged');
  const fin = JSON.parse(t.goal(r.goal).final);
  assert.deepEqual(fin.incremental, { from: gateSha, to: 'd'.repeat(40), gaps: [{ id: 'R1', reason: 'answers 500 on empty input' }] });
  assert.match(t.events('goal-final').at(-1), /checks the previous gap\(s\) R1 and the diff since .* \(incremental\)/);
  const brief = t.host.inputs.filter(x => x.includes('# Final review of goal')).at(-1);
  assert.match(brief, /\(incremental\)/);
  assert.match(brief, /- R1 \(The API answers\): answers 500 on empty input/);
  assert.ok(brief.includes(`git diff ${gateSha.slice(0, 12)}..${'d'.repeat(12)}`), 'the diff range since the previous final review');
  assert.doesNotMatch(brief, /## Spec/);
  const v = verifierOf(t, r.goal);
  await assert.rejects(t.core.call('goal.verdict', { verdict: [{ id: 'R2', met: true }] }, t.as(v)), /misses R1: give one for each gap of the previous review/);
  await t.core.call('goal.verdict', { verdict: [{ id: 'R1', met: true, reason: 'answers 400 now' }] }, t.as(v)); await settle();
  const g = t.goal(r.goal);
  assert.equal(g.state, 'done');
  assert.deepEqual(JSON.parse(g.verdict).map(x => [x.id, x.met, x.severity ?? null]), [['R1', true, null], ['R2', false, 'minor']], 'unlisted requirements keep their verdict');
  const f = reviewOf(t, r.goal).followup;
  assert.deepEqual(f.gaps.map(x => x.id), ['R2'], 'the minor gap was carried to the end');
  assert.ok(f.agent);
});

test('a large amendment answering a final review: its tasks are reviewed and the next final review is full', async () => {
  const t = await setup();
  const r = await planned(t, plan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [plan().tasks[0]] }));
  await t.stop(r.planner);
  const planId = t.goal(r.goal).plan;
  await mergeAll(t, planId);
  t.db.prepare("UPDATE agents SET usage = ? WHERE plan = ? AND role = 'impl'").run(JSON.stringify({ cost_usd: 0.9 }), planId);
  await t.core.call('goal.verdict', { verdict: [{ id: 'R1', met: false, severity: 'blocking', reason: 'answers 500 on empty input' }] }, t.as(verifierOf(t, r.goal))); await settle();
  const p = plan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [plan().tasks[0]] });
  p.tasks.push({ name: 'empty', goal: 'Answer 400 on empty input', paths: ['src/api/**'], dependsOn: ['api'], covers: ['R1'], difficulty: 'easy', vendor: 'claude', model: 'haiku-5-5' });
  await t.core.call('goal.submit', { plan: p }, t.as(t.goal(r.goal).planner)); await settle();
  assert.doesNotMatch(t.events('goal-amended').at(-1), /small fix/);
  assert.equal(reviewOf(t, r.goal).small, false);
  const fix = t.db.prepare("SELECT id FROM agents WHERE plan = ? AND task = 'empty'").get(planId).id;
  assert.notEqual(t.row(fix).review, 0);
  t.host.state.base = 'e'.repeat(40);
  await mergeAll(t, planId);
  assert.ok(t.row(fix).reviewer, 'reviewed as usual');
  assert.equal(JSON.parse(t.goal(r.goal).final).incremental, null);
  const brief = t.host.inputs.filter(x => x.includes('# Final review of goal')).at(-1);
  assert.doesNotMatch(brief, /\(incremental\)/);
  assert.match(brief, /one entry per requirement/);
  assert.match(brief, /"severity": "blocking"[\s\S]*- "minor": an edge case unlikely in practice/);
  await assert.rejects(t.core.call('goal.verdict', { verdict: [] }, t.as(verifierOf(t, r.goal))), /misses R1: give one per requirement/);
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
});

test('points budget at submit: a total cap refuses, a rate cap only informs; smallFixPoints decides small fixes', async () => {
  const history = (t) => {
    const { id } = t.db.prepare("SELECT id FROM agents ORDER BY created_at LIMIT 1").get();
    for (const [n, model] of [['h1', 'haiku-5-5'], ['h2', 'sonnet-5-5']]) {
      t.db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, test_writer, state, token, created_at, updated_at, role, difficulty, usage, points_5h, points_week)
        SELECT ?, delegator, 'claude', ?, repo, base, branch, brief, title, 0, 'merged', ?, created_at, updated_at, 'impl', 'easy', ?, 40, 4 FROM agents WHERE id = ?`).run(n, model, `tok-${n}`, JSON.stringify({ cost_usd: 1, tokens_in: 100, tokens_out: 10 }), id);
    }
  };
  const t = await setup({ models: noAgy });
  const only = plan({ tasks: [{ ...plan().tasks[0], covers: ['R1', 'R2'], vendor: 'claude', model: 'haiku-5-5' }] });
  const r = await t.core.call('goal.start', { spec: '# Thing\n\nBuild it', repo: 'gitgiant/demo', budget: 'claude:30pt/total' });
  await settle();
  history(t);
  await assert.rejects(t.core.call('goal.submit', { plan: only }, t.as(r.planner)), /≈ 40 claude points, over the 30 left of its 30pt total/);
  assert.equal(t.goal(r.goal).plan, null);
  await t.core.call('goal.raise', { goal: r.goal, budget: 'claude:100pt/total,claude:30pt/5h' });
  await t.core.call('goal.submit', { plan: only }, t.as(r.planner)); await settle();
  assert.match(t.events('goal-planned').at(-1), /estimate ≈ 40 claude 5h points \(100pt total, ~2 windows at 30pt\/5h\)/);
  assert.match((await t.core.call('goal.status', { goal: r.goal })).estimate, /≈ 40 claude 5h points/);

  // A small fix: the amendment answering a final review is judged by its 5h points.
  const amended = async (max) => {
    t.host.smallFixPoints = () => max;
    t.db.prepare('UPDATE goals SET review = ? WHERE id = ?').run(JSON.stringify({ sha: 'a'.repeat(40), gaps: [{ id: 'R1', reason: 'x' }], minor: [], small: null }), r.goal);
    const p = structuredClone(only);
    p.tasks.push({ name: `fix${max}`, goal: 'Fix', paths: [`src/f${max}/**`], covers: ['R1'], difficulty: 'easy', vendor: 'claude', model: 'haiku-5-5' });
    only.tasks = p.tasks;
    await t.core.call('goal.submit', { plan: p }, t.as(t.goal(r.goal).planner)); await settle();
    return JSON.parse(t.goal(r.goal).review).small;
  };
  assert.equal(await amended(50), true);
  assert.match(t.events('goal-amended').at(-1), /small fix \(estimate 40 5h points, under 50\)/);
  assert.equal(await amended(10), false);
});
