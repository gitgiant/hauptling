// Flaky tests (PRD "Software Factory" part 3, deterministic core): a failed gate reruns its failing tests once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

const settle = (ms = 30) => new Promise(r => setTimeout(r, ms));

function fakeHost() {
  return {
    workRoot: '/hl/work',
    async run(user, argv) {
      const g = argv[0] === 'git' ? argv.slice(3) : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'rev-parse') return { stdout: 'abc1234def\n' };
      if (g?.[0] === 'rev-list') return { stdout: '1\n' };
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker() {}, async stopWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    attachArgv: () => [], async hostGit() { return 'main'; },
  };
}

async function setup() {
  const db = openDb(':memory:');
  const merged = [];
  const gh = {
    gitAuthEnv: async () => ({}), prFind: async () => null,
    prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/5`, number: 5 }),
    requiredChecks: async () => [], prAutoMerge: async () => {}, prMerge: async (s, n) => merged.push(n),
    prView: async () => ({ state: 'OPEN', headRefOid: 'abc1234def', statusCheckRollup: [] }),
  };
  const core = createCore({ db, host: fakeHost(), github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  await core.call('report', { text: 'done' }, who);
  await settle();
  const events = () => db.prepare('SELECT kind, text, data FROM events ORDER BY id').all();
  const fail = { status: 'fail', passed: 9, failed: 1, failures: [{ test_id: 'net › retries', loc: 'test/net.test.mjs:40', message: 'timeout' }] };
  return { db, core, id, row, merged, events, fail };
}

test('a failed gate job reruns its failing test files once; a pass there passes the gate and records the test as flaky', async () => {
  const s = await setup();
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, ...s.fail } });
  assert.equal(s.row().state, 'done', 'not sent back to work yet');
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  assert.equal(rerun.selector, 'test/net.test.mjs');
  await s.core.call('test.report', { id: rerun.id, report: { sha: rerun.sha, status: 'pass', passed: 3, failed: 0 } });
  await settle();
  assert.deepEqual(s.merged, [5], 'merged');
  const orig = JSON.parse(s.db.prepare('SELECT report FROM tests WHERE id = ?').get(job.id).report);
  assert.equal(orig.status, 'pass');
  assert.deepEqual(orig.flaky, ['net › retries']);
  assert.ok(s.events().some(e => e.kind === 'flaky' && /failed, then passed when rerun: net › retries/.test(e.text)));
  const list = await s.core.call('flaky.list', {});
  assert.deepEqual(list.map(r => [r.repo, r.test, r.hits, r.known]), [['gitgiant/demo', 'net › retries', 1, false]]);
  assert.ok(!s.events().some(e => e.kind === 'gate-failed'));
});

test('a rerun that fails too fails the gate as before; no second rerun', async () => {
  const s = await setup();
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, ...s.fail } });
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: rerun.id, report: { sha: rerun.sha, ...s.fail } });
  await settle();
  assert.equal(s.row().state, 'working', 'back to work');
  assert.ok(s.events().some(e => e.kind === 'gate-failed'));
  assert.equal((await s.core.call('test.claim', { wait: 0 })).job, null, 'no further rerun');
  assert.equal((await s.core.call('flaky.list', {})).length, 0);
});

test('failures without a file, and errors, are handled: no file → whole suite rerun; error → no rerun', async () => {
  const s = await setup();
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 0, failed: 1, failures: [{ test_id: 'x', message: 'boom' }] } });
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  assert.equal(rerun.selector, '', 'whole suite');
  const t = await setup();
  const { job: j2 } = await t.core.call('test.claim', { wait: 0 });
  await t.core.call('test.report', { id: j2.id, report: { sha: j2.sha, status: 'error', passed: 0, failed: 0, notes: 'install failed' } });
  await settle();
  assert.equal(t.row().state, 'working');
});

test('known flaky after 3 reruns in 14 days; flaky clear', async () => {
  const s = await setup();
  s.db.prepare('INSERT INTO flaky (repo, test_id, hits, last_at) VALUES (?, ?, ?, ?)').run('gitgiant/demo', 'net › retries', JSON.stringify([new Date().toISOString(), new Date().toISOString()]), new Date().toISOString());
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, ...s.fail } });
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: rerun.id, report: { sha: rerun.sha, status: 'pass', passed: 1, failed: 0 } });
  await settle();
  assert.equal((await s.core.call('flaky.list', {}))[0].known, true);
  assert.match(s.events().find(e => e.kind === 'flaky').text, /known flaky: net › retries/);
  assert.deepEqual(await s.core.call('flaky.clear', { repo: 'gitgiant/demo' }), { cleared: 1 });
});
