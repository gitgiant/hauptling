import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

// PRD "Host tests in the gate": a repo's "host" suite runs on the host as a second gate job, for allowed repos only.

const settle = () => new Promise(r => setTimeout(r, 20));

/** Fake host: git answers from a tiny model; container and host jobs block until the test finishes them. */
function fakeHost(config) {
  const state = { head: 'abc1234def', config };
  const runs = [], hostRuns = [], killed = [];
  const finish = (list) => (job, status = 'pass', failures = []) => {
    const r = list.find(x => x.job.id === job.id);
    r.done({ id: job.id, sha: job.sha, status, passed: status === 'pass' ? 3 : 1, failed: status === 'pass' ? 0 : 1, skipped: 0, failures, duration_s: 1 });
  };
  return {
    state, runs, hostRuns, killed,
    async run(user, argv) {
      const g = argv[0] === 'git' ? argv.slice(3) : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'rev-parse') return { stdout: `${state.head}\n` };
      if (g?.[0] === 'rev-list') return { stdout: '1\n' };
      if (argv[0] === 'cat' && argv[1].endsWith('hauptling.json')) { if (!state.config) throw new Error('no file'); return { stdout: JSON.stringify(state.config) }; }
      return { stdout: '' };
    },
    workRoot: '/hl/work',
    async startWorker() {}, async tmuxType() {}, async stopWorker() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    attachArgv: () => [], async hostGit() { return 'main'; },
    killTestJob: async (id) => { killed.push(id); runs.find(r => r.job.id === id)?.done(null); },
    runTestJob: (job) => new Promise(resolve => runs.push({ job, done: (r) => resolve(r || { id: job.id, sha: job.sha, status: 'error', passed: 0, failed: 0, skipped: 0, failures: [], duration_s: 0, notes: 'killed' }) })),
    runHostJob: (job, opts) => new Promise(resolve => {
      const r = { job, opts, done: resolve };
      hostRuns.push(r);
      opts.signal.addEventListener('abort', () => { r.aborted = true; resolve({ id: job.id, sha: job.sha, status: 'error', passed: 0, failed: 0, skipped: 0, failures: [], duration_s: 0, notes: 'cancelled' }); });
    }),
    passCpu: null, passHost: null,
    _finish: finish,
  };
}

async function setup(config = { pushToMain: true, host: ['npm', 'run', 'test:mod', '--', '--strict'] }, { gh = {}, satellite } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost(config);
  const github = {
    gitAuthEnv: async () => ({ GIT_CONFIG_COUNT: '1' }), prFind: async () => null,
    prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/5`, number: 5 }), requiredChecks: async () => [],
    prMerge: async () => {}, prAutoMerge: async () => {}, prView: async () => ({ state: 'MERGED', headRefOid: 'abc1234def', statusCheckRollup: [] }),
    fileAt: async () => { throw new Error('HTTP 404'); }, ...gh,
  };
  const settings = staticSettings({ flakyRerun: false, hostTests: ['gitgiant/demo'] });
  const core = createCore({ db, host, settings, github, ...(satellite ? { satellite } : {}), keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => {}, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const who = core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(id).token, 'ADMIN');
  const agent = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const events = () => db.prepare('SELECT kind, text FROM events WHERE agent = ? ORDER BY id').all(id);
  const tests = () => db.prepare('SELECT id, on_host, gpu, purpose, state, report FROM tests WHERE agent = ? ORDER BY rowid').all(id).map(t => ({ ...t, report: t.report ? JSON.parse(t.report) : null }));
  const report = async () => { await core.call('report', { text: 'done' }, who); await settle(); };
  return { db, host, core, id, who, agent, events, tests, report, settings, finishCpu: host._finish(host.runs), finishHost: host._finish(host.hostRuns) };
}

test('allowed repo with "host": the gate is a container job and a host job on the same sha; it merges only when both pass', async () => {
  const g = await setup();
  await g.report();
  const [cpu, hj] = g.tests();
  assert.deepEqual([cpu.on_host, hj.on_host, cpu.purpose, hj.purpose], [0, 1, 'gate', 'gate']);
  assert.equal(g.host.runs.length, 1, 'the container job runs');
  assert.equal(g.host.hostRuns.length, 1, 'the host job runs beside it');
  assert.equal(g.host.hostRuns[0].job.host, true);
  assert.equal(g.host.hostRuns[0].job.sha, g.host.runs[0].job.sha);
  assert.deepEqual(g.host.hostRuns[0].opts.gitEnv, { GIT_CONFIG_COUNT: '1' }, 'GitHub clone credentials go to the runner for the clone');
  g.finishCpu(g.host.runs[0].job);
  await settle();
  assert.equal(g.agent().state, 'done', 'not merged while the host job runs');
  assert.equal(g.db.prepare('SELECT text FROM status WHERE identity = ?').get(g.id).text, 'gate: waiting for host tests');
  g.finishHost(g.host.hostRuns[0].job);
  await settle();
  assert.equal(g.agent().state, 'merged');
});

test('host job passes first, container job last: merges once both have passed', async () => {
  const g = await setup();
  await g.report();
  g.finishHost(g.host.hostRuns[0].job);
  await settle();
  assert.equal(g.agent().state, 'done');
  g.finishCpu(g.host.runs[0].job);
  await settle();
  assert.equal(g.agent().state, 'merged');
});

test('host job fails: [gate-failed] with its failures to the worker, the container job cancelled, no merge', async () => {
  const g = await setup();
  await g.report();
  g.finishHost(g.host.hostRuns[0].job, 'fail', [{ test_id: 'npm run test:mod -- --strict', loc: '', message: 'exit code 1', excerpt: 'test:mod skipped (--strict: a skipped suite fails)' }]);
  await settle();
  assert.equal(g.agent().state, 'working', 'back to work');
  const failed = g.events().find(e => e.kind === 'gate-failed');
  assert.match(failed.text, /host gate tests fail: 1 passed, 1 failed — npm run test:mod -- --strict/);
  const mail = g.db.prepare('SELECT text FROM mail WHERE recipient = ? ORDER BY id DESC').get(g.id).text;
  assert.match(mail, /^Host gate test job t_\w+ on abc1234d fail/);
  const [cpu] = g.tests();
  assert.equal(cpu.report.status, 'cancelled');
  assert.deepEqual(g.host.killed, [cpu.id], 'the running container job is stopped');
  assert.ok(!g.events().some(e => ['merged', 'gate-passed'].includes(e.kind)));
});

test('container job fails while the host job runs: [gate-failed], the host job is cancelled (child killed)', async () => {
  const g = await setup();
  await g.report();
  g.finishCpu(g.host.runs[0].job, 'fail', [{ test_id: 'test/a.test.mjs', loc: '', message: 'boom' }]);
  await settle();
  assert.match(g.events().find(e => e.kind === 'gate-failed').text, /gate tests fail/);
  assert.equal(g.host.hostRuns[0].aborted, true);
  assert.equal(g.tests()[1].report.status, 'cancelled');
  assert.equal(g.agent().state, 'working');
});

test('repo not allowed: container job only, and the delegator is told once how to allow it', async () => {
  const g = await setup();
  g.settings.set({ hostTests: [] });
  await g.report();
  assert.equal(g.tests().length, 1);
  assert.equal(g.tests()[0].on_host, 0);
  assert.equal(g.host.hostRuns.length, 0);
  const notes = () => g.events().filter(e => e.kind === 'host-tests');
  assert.equal(notes().length, 1);
  assert.match(notes()[0].text, /gitgiant\/demo has host tests .*hauptling host-tests allow gitgiant\/demo/);
  g.finishCpu(g.host.runs[0].job, 'fail');
  await settle();
  await g.report();
  assert.equal(notes().length, 1, 'once per delegator');
  g.finishCpu(g.host.runs[1].job);
  await settle();
  assert.equal(g.agent().state, 'merged', 'the container job alone gates it, as before');
});

test('"host" on the base branch counts even when the branch drops it (a worker cannot skip the suite)', async () => {
  const g = await setup({ pushToMain: true }, { gh: { fileAt: async () => JSON.stringify({ host: ['npm', 'run', 'test:mod'] }) } });
  await g.report();
  assert.deepEqual(g.tests().map(t => t.on_host), [0, 1]);
});

test('no "host" anywhere: one container job, no note', async () => {
  const g = await setup({ pushToMain: true });
  await g.report();
  assert.deepEqual(g.tests().map(t => t.on_host), [0]);
  assert.ok(!g.events().some(e => e.kind === 'host-tests'));
});

test('test request --host: a host job for the worker\'s HEAD (allowed repos only); never claimed by runners or container queues', async () => {
  const g = await setup({ host: ['run-host'] });
  const r = await g.core.call('test.request', { host: true }, g.who);
  await settle();
  const row = g.tests().find(t => t.id === r.id);
  assert.deepEqual([row.on_host, row.purpose], [1, 'agent']);
  assert.equal(g.host.hostRuns.length, 1);
  assert.equal(g.host.hostRuns[0].job.sha, 'abc1234def');
  assert.equal(g.host.runs.length, 0, 'no container ran it');
  // A second one waits: one host job at a time; an external runner gets nothing.
  const second = await g.core.call('test.request', { host: true }, g.who);
  await settle();
  assert.equal(g.host.hostRuns.length, 1);
  assert.equal((await g.core.call('test.claim', { wait: 0 })).job, null);
  g.finishHost(g.host.hostRuns[0].job);
  await settle();
  assert.equal(g.host.hostRuns.length, 2);
  assert.equal(g.host.hostRuns[1].job.id, second.id);
  const got = await g.core.call('test.get', { id: r.id }, g.who);
  assert.equal(got.on_host, 1);
  assert.equal(got.report.status, 'pass');

  g.settings.set({ hostTests: [] });
  await assert.rejects(g.core.call('test.request', { host: true }, g.who), /aren't allowed for gitgiant\/demo.*hauptling host-tests allow gitgiant\/demo/);
  g.host.state.config = {};
  await assert.rejects(g.core.call('test.request', { host: true }, g.who), /No "host": \[argv\]/);
});

test('a worker brought back after its report: the held gate cancels the host job too', async () => {
  const g = await setup();
  await g.report();
  assert.equal(g.host.hostRuns.length, 1);
  await g.core.call('mail.send', { from: 'user', to: g.id, text: 'one more thing' });
  await settle();
  assert.equal(g.host.hostRuns[0].aborted, true, 'the host job is killed');
  assert.deepEqual(g.tests().map(t => t.report?.status), ['cancelled', 'cancelled']);
  assert.ok(g.events().some(e => e.kind === 'held'));
  assert.notEqual(g.agent().state, 'merged');
});

test('manual merge needs every gate job of the report passed, the host job included', async () => {
  const g = await setup({ host: ['run-host'] });
  g.db.prepare('UPDATE delegators SET automerge = 0').run();
  await g.report();
  g.finishCpu(g.host.runs[0].job);
  await settle();
  await assert.rejects(g.core.call('merge', { agent: g.id }), /No passing gate test job/);
  g.finishHost(g.host.hostRuns[0].job);
  await settle();
  assert.ok(g.events().some(e => e.kind === 'ready'), 'auto-merge off: ready once both passed');
});

test('agent on a satellite: no host job, the one-time note says host tests run on the hub only', async () => {
  const sent = [];
  const satellite = { queue: (...a) => sent.push(a), mirror: () => {}, state: () => {} };
  const g = await setup(undefined, { satellite });
  await g.report();
  assert.deepEqual(g.tests().map(t => t.on_host), [0]);
  const notes = sent.filter(([, kind]) => kind === 'host-tests');
  assert.equal(notes.length, 1, 'sent up to the hub once');
  assert.match(notes[0][2], /run only for agents on the hub/);
});
