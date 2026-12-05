// Flaky tests (PRD "Software Factory" part 3, deterministic core): a failed gate reruns its failing tests once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import { detect, fill } from '../src/detect.mjs';
import { parseJunit } from '../src/junit.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { settle, tempClones } from './clone-fixture.mjs';

function fakeHost() {
  return {
    workRoot: '/hl/work',
    async run(user, argv) {
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker() {}, async stopWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    attachArgv: () => [], async hostGit() { return 'main'; },
  };
}

async function setup({ beforeMerge = () => {}, log, worker } = {}) {
  const db = openDb(':memory:');
  const clones = tempClones();
  const merged = [];
  let nextPr = 5;
  const gh = {
    gitAuthEnv: async () => ({}), prFind: async () => null,
    prCreate: async (slug) => {
      const number = nextPr++;
      return { url: `https://github.com/${slug}/pull/${number}`, number };
    },
    requiredChecks: async () => [], prAutoMerge: async () => {},
    prMerge: async (_slug, number) => { beforeMerge(); merged.push(number); },
    prView: async (_slug, number) => ({ state: merged.includes(number) ? 'MERGED' : 'OPEN', statusCheckRollup: [] }),
  };
  const core = createCore({ db, host: fakeHost(), github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN', clone: clones.clone, log });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  async function start({ vendor = 'claude', files, report = true } = {}) {
    const { id } = await core.call('spawn', { brief: 'task', vendor, mode: 'cheapest' });
    await settle();
    if (files) clones.commit(id, files);
    const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    const reportWork = async () => {
      await core.call('report', { text: 'done' }, core.authenticate(row().token, 'ADMIN'));
      await settle();
    };
    if (report) await reportWork();
    return { id, row, reportWork };
  }
  const events = () => db.prepare('SELECT kind, text, data FROM events ORDER BY id').all();
  const fail = { status: 'fail', passed: 9, failed: 1, failures: [{ test_id: 'net › retries', loc: 'test/net.test.mjs:40', message: 'timeout' }] };
  return { db, core, clones, ...await start(worker), start, merged, events, fail };
}

async function passRerun(s, failure = s.fail) {
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { ...failure, sha: job.sha } });
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: rerun.id, report: { sha: rerun.sha, status: 'pass', passed: 10, failed: 0 } });
  await settle();
  return job;
}

test('a flaky test counts once across two gated heads of the same PR', async () => {
  let attempts = 0;
  const s = await setup({ beforeMerge: () => { if (++attempts === 1) throw new Error('merge temporarily unavailable'); } });
  const first = await passRerun(s);
  assert.equal(s.row().state, 'working');
  assert.equal(s.row().pr_number, 5);
  s.clones.commit(s.id);
  await s.reportWork();
  const second = await passRerun(s);
  assert.notEqual(second.sha, first.sha);
  assert.deepEqual(s.merged, [5]);
  assert.equal(s.events().filter(e => e.kind === 'flaky').length, 2);
  const [row] = await s.core.call('flaky.list', {});
  assert.equal(row.hits, 1);
  assert.equal(row.recent, 1);
  assert.equal(s.events().filter(e => e.kind === 'test-broken').length, 0);
});

test('a rerun that clears six failures records one suite-level flake', async () => {
  const logs = [];
  const s = await setup({ log: line => logs.push(line) });
  // The failure total includes tests that the runner omitted from its details.
  const failures = Array.from({ length: 5 }, (_, i) => ({ ...s.fail.failures[0], test_id: `case ${i + 1}` }));
  await passRerun(s, { ...s.fail, failed: 6, failures });
  assert.deepEqual(s.merged, [5]);
  assert.deepEqual(await s.core.call('flaky.list', {}), []);
  const events = s.events().filter(e => e.kind === 'flaky' || e.kind === 'test-broken');
  assert.deepEqual(events.map(e => e.kind), ['flaky']);
  assert.match(events[0].text, /PR #5: 6 test\(s\) failed.*suite-level flake/);
  assert.equal(JSON.parse(events[0].data).suite, true);
  assert.equal(logs.filter(line => line.includes(events[0].text)).length, 1);
});

test('distinct PRs alert once on the second flaky hit and mark the third known flaky', async () => {
  const s = await setup();
  const alerts = () => s.events().filter(e => e.kind === 'test-broken');
  await passRerun(s);
  assert.equal(alerts().length, 0);

  await s.start();
  await passRerun(s);
  assert.deepEqual(alerts().map(e => e.text), ['net › retries: flaky on 2 PRs in 14 d; one fix task, not every implementer']);
  const [second] = await s.core.call('flaky.list', {});
  assert.equal(second.recent, 2);
  assert.equal(second.known, false);

  await s.start();
  await passRerun(s);
  assert.equal(alerts().length, 1);
  const [third] = await s.core.call('flaky.list', {});
  assert.equal(third.recent, 3);
  assert.equal(third.known, true);
});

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
  assert.ok(s.events().some(e => e.kind === 'flaky' && /failed, then passed when rerun: test\/net\.test\.mjs/.test(e.text)));
  const list = await s.core.call('flaky.list', {});
  assert.deepEqual(list.map(r => [r.repo, r.test, r.hits, r.known]), [['gitgiant/demo', 'net › retries', 1, false]]);
  assert.ok(!s.events().some(e => e.kind === 'gate-failed'));
});

test('flaky rerun event text shows selector for targeted reruns and whole suite for empty selectors', async () => {
  const s = await setup();
  // Targeted rerun: selector is a file, event should show the selector
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, ...s.fail } });
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  assert.equal(rerun.selector, 'test/net.test.mjs');
  await s.core.call('test.report', { id: rerun.id, report: { sha: rerun.sha, status: 'pass', passed: 3, failed: 0 } });
  await settle();
  const targetedEvent = s.events().find(e => e.kind === 'flaky');
  assert.ok(targetedEvent, 'flaky event for targeted rerun exists');
  assert.ok(targetedEvent.text.includes('test/net.test.mjs'), `targeted event shows selector: ${targetedEvent.text}`);
  assert.ok(!targetedEvent.text.includes('whole suite'), `targeted event does NOT say whole suite: ${targetedEvent.text}`);
  // Whole-suite rerun: selector is empty, event should say "whole suite"
  const s2 = await setup();
  const { job: job2 } = await s2.core.call('test.claim', { wait: 0 });
  await s2.core.call('test.report', { id: job2.id, report: { sha: job2.sha, status: 'fail', passed: 0, failed: 1, failures: [{ test_id: 'x', message: 'boom' }] } });
  const { job: rerun2 } = await s2.core.call('test.claim', { wait: 0 });
  assert.equal(rerun2.selector, '', 'rerun is whole suite');
  await s2.core.call('test.report', { id: rerun2.id, report: { sha: rerun2.sha, status: 'pass', passed: 1, failed: 0 } });
  await settle();
  const suiteEvent = s2.events().find(e => e.kind === 'flaky');
  assert.ok(suiteEvent, 'flaky event exists');
  assert.ok(suiteEvent.text.includes('whole suite'), `whole-suite event says whole suite: ${suiteEvent.text}`);
});

test('flaky rerun runs the whole suite when the failure list was truncated', async () => {
  const s = await setup();
  const { job } = await s.core.call('test.claim', { wait: 0 });
  const failures = Array.from({ length: 21 }, (_, i) => ({ test_id: `case ${i}`, loc: `test/file-${i}.test.mjs:1` }));
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 0, failed: failures.length, failures } });
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  assert.equal(rerun.selector, '');
});

test('a rerun that fails too checks the same selector at the PR start point and passes when base reproduces it', async () => {
  const s = await setup();
  const start = s.clones.tip();
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, ...s.fail } });
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  s.clones.land({ 'other.txt': 'unrelated change' });
  await s.core.call('test.report', { id: rerun.id, report: { sha: rerun.sha, ...s.fail } });
  const { job: base } = await s.core.call('test.claim', { wait: 0 });
  assert.notEqual(job.sha, start);
  assert.equal(base?.sha, start);
  assert.equal(base.selector, rerun.selector);
  await s.core.call('test.report', { id: base.id, report: { sha: base.sha, ...s.fail } });
  await settle();
  assert.deepEqual(s.merged, [5]);
  assert.match(s.events().find(e => e.kind === 'gate-passed')?.text ?? '', /fails on base too: net › retries/);
  assert.equal((await s.core.call('flaky.list', {}))[0].base_hits, 1);
});

test('a test that passes on base fails the gate as before', async () => {
  const s = await setup();
  const { mail } = await failGateWithPassingBase(s);
  assert.equal(s.row().state, 'working', 'back to work');
  assert.ok(s.events().some(e => e.kind === 'gate-failed'));
  assert.equal((await s.core.call('test.claim', { wait: 0 })).job, null, 'no further rerun');
  assert.equal((await s.core.call('flaky.list', {})).length, 0);
  assert.match(mail.join(' '), /Fix, commit, then report again/);
});

async function failGateWithPassingBase(s, failure = s.fail) {
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { ...failure, sha: job.sha } });
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: rerun.id, report: { ...failure, sha: rerun.sha } });
  const { job: base } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: base.id, report: { sha: base.sha, status: 'pass', passed: 10, failed: 0 } });
  const mail = s.db.prepare('SELECT text FROM mail WHERE recipient = ? ORDER BY id').all(s.id).map(m => m.text);
  return { job, base, mail };
}

test('Codex gate mail about an unchanged failing test requires evidence and names overlapping work', async () => {
  const s = await setup({ worker: { vendor: 'codex' } });
  const peer = await s.start({ files: { 'test/net.test.mjs': 'peer test' }, report: false });
  const unrelated = await s.start({ files: { 'test/other.test.mjs': 'unrelated test' }, report: false });
  const failure = { ...s.fail, failures: [{ ...s.fail.failures[0], test_id: 'long test name '.repeat(50) }] };
  const { job, base, mail } = await failGateWithPassingBase(s, failure);
  const text = mail.join(' ');
  assert.ok(mail.every(line => line.length <= 300));
  assert.ok(text.includes(`hauptling test get ${job.id}`));
  assert.match(text, /Before editing a failing test outside your diff, reproduce it with the gate command or check it on base/);
  assert.ok(text.includes(`Base check job ${base.id}.`));
  assert.ok(text.includes(`${peer.row().branch} also changes a failing test outside your diff`));
  assert.ok(!text.includes(unrelated.row().branch));
});

test('Codex gate mail for a failing test inside the reported diff keeps the usual fix instruction', async () => {
  const s = await setup({ worker: { vendor: 'codex', files: { 'test/net.test.mjs': 'changed test' } } });
  const { mail } = await failGateWithPassingBase(s);
  assert.match(mail.join(' '), /Fix, commit, then report again/);
});

test('a mixed base result waives only the reproduced failure', async () => {
  const s = await setup();
  const regression = { test_id: 'net › opens', loc: 'test/net.test.mjs:50', message: 'refused' };
  const mixed = { ...s.fail, failed: 2, failures: [...s.fail.failures, regression] };
  async function report(result) {
    const { job } = await s.core.call('test.claim', { wait: 0 });
    await s.core.call('test.report', { id: job.id, report: { sha: job.sha, ...result } });
  }
  await report(mixed);
  await report(mixed);
  await report(s.fail);
  const failure = s.events().find(e => e.kind === 'gate-failed');
  assert.match(failure.text, /1 failed.*fails on base too: net › retries/);
  assert.deepEqual(JSON.parse(failure.data).tests, ['net › opens']);
  assert.deepEqual(s.merged, []);
});

test('two distinct PRs with the same base failure wake the delegator once per recurrence', async () => {
  const s = await setup();
  const alerts = () => s.events().filter(event => event.kind === 'test-broken');
  async function reproduce() {
    for (let i = 0; i < 3; i++) {
      const { job } = await s.core.call('test.claim', { wait: 0 });
      await s.core.call('test.report', { id: job.id, report: { sha: job.sha, ...s.fail } });
    }
  }

  await reproduce();
  assert.equal(alerts().length, 0);
  await s.start();
  await reproduce();
  assert.deepEqual(alerts().map(event => event.text), ['net › retries: failed on base for 2 PRs in 14 d; one fix task, not every implementer']);
  await s.start();
  await reproduce();
  assert.equal(alerts().length, 1);
  assert.equal((await s.core.call('flaky.list', {}))[0].base_recent, 3);

  const old = new Date(Date.now() - 15 * 864e5).toISOString();
  s.db.prepare("UPDATE flaky SET last_at = ?, base_hits = (SELECT json_group_array(json_set(value, '$.at', ?)) FROM json_each(flaky.base_hits))").run(old, old);
  await s.start();
  await reproduce();
  assert.equal(alerts().length, 1);
  await s.start();
  await reproduce();
  assert.equal(alerts().length, 2);
  assert.equal((await s.core.call('flaky.list', {}))[0].base_recent, 2);
});

test('a legacy timestamp-only hit counts toward the delegator alert', async () => {
  const s = await setup();
  const now = new Date().toISOString();
  s.db.prepare('INSERT INTO flaky (repo, test_id, hits, last_at) VALUES (?, ?, ?, ?)').run('gitgiant/demo', 'net › retries', JSON.stringify([now]), now);
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, ...s.fail } });
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: rerun.id, report: { sha: rerun.sha, status: 'pass', passed: 10, failed: 0 } });
  assert.match(s.events().find(e => e.kind === 'test-broken').text, /flaky on 2 PRs in 14 d/);
  const [row] = await s.core.call('flaky.list', {});
  assert.equal(row.known, false);
  assert.equal(row.base_hits, 0);
});

test('reconcile waits for a queued or running whole-suite gate rerun', async () => {
  const s = await setup();
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: {
    sha: job.sha, status: 'fail', passed: 0, failed: 1, failures: [{ test_id: 'x', message: 'boom' }],
  } });
  const rerun = s.db.prepare("SELECT id, state, selector FROM tests WHERE agent = ? AND purpose = 'rerun'").get(s.id);
  assert.equal(rerun?.state, 'queued');
  assert.equal(rerun.selector, '');
  const start = Date.now();
  const later = (minutes) => s.core.reconcile(start + minutes * 60e3);
  await later(0);
  await later(6);
  assert.equal(s.events().filter(e => e.kind === 'stuck').length, 0, 'queued rerun');
  const { job: claimed } = await s.core.call('test.claim', { wait: 0 });
  assert.equal(claimed.id, rerun.id);
  await later(12);
  assert.equal(s.events().filter(e => e.kind === 'stuck').length, 0, 'running rerun');
  const gateCount = () => s.db.prepare("SELECT COUNT(*) n FROM tests WHERE agent = ? AND purpose = 'gate'").get(s.id).n;
  assert.equal(gateCount(), 1);
  s.db.prepare('DELETE FROM tests WHERE id = ?').run(job.id);
  await later(18);
  await later(24);
  assert.equal(gateCount(), 0, 'the running rerun still covers this head');
  assert.equal(s.events().filter(e => e.kind === 'stuck').length, 0);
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

test('flakyRerun: selector with node: path falls back to whole suite', async () => {
  const s = await setup();
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 0, failed: 1, failures: [{ test_id: 'x', loc: 'node:internal/process/task_queues:100', message: 'boom' }] } });
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  assert.equal(rerun.selector, '', 'whole suite for node: selector');
});

test('flakyRerun: zero-tests rerun falls back to another whole-suite rerun', async () => {
  const s = await setup();
  // First failure: has a valid loc so selector is set
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 0, failed: 1, failures: [{ test_id: 'x', loc: 'test/foo.test.mjs:10', message: 'boom' }] } });
  // First rerun: selector from valid loc
  const { job: rerun1 } = await s.core.call('test.claim', { wait: 0 });
  assert.equal(rerun1.selector, 'test/foo.test.mjs');
  // First rerun runs 0 tests → should NOT fail gate, should trigger another rerun
  await s.core.call('test.report', { id: rerun1.id, report: { sha: rerun1.sha, status: 'fail', passed: 0, failed: 0, failures: [], notes: 'could not find tests' } });
  await settle();
  // Agent stays done (gate not yet re-evaluated for zero-tests rerun)
  assert.equal(s.row().state, 'done');
  // A second whole-suite rerun should be queued
  const { job: rerun2 } = await s.core.call('test.claim', { wait: 0 });
  assert.ok(rerun2, 'second rerun queued');
  assert.equal(rerun2.selector, '', 'second rerun is whole suite');
});


test('flakyRerun: file-level after-test-end async failure selects that file, not the whole suite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-flaky-async-'));
  let parsed;
  try {
    mkdirSync(join(dir, 'test'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    writeFileSync(join(dir, 'test/quiet-events.test.mjs'), [
      'import { test } from "node:test";',
      'test("quiet events do not end a wait", () => {',
      '  setTimeout(() => { Promise.reject(new Error("database is not open")); }, 10);',
      '});',
    ].join('\n'));
    const junit = join(dir, 'report.xml');
    const argv = fill(detect(dir).test, { junit });
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const res = spawnSync(argv[0], argv.slice(1), { cwd: dir, encoding: 'utf8', env });
    assert.notEqual(res.status, 0);
    parsed = parseJunit(readFileSync(junit, 'utf8'), { log: (res.stdout || '') + (res.stderr || '') });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const s = await setup();
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', ...parsed } });
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  assert.equal(rerun.selector, 'test/quiet-events.test.mjs');
});

test('a gate job whose image build errors is requeued and not sent to the worker as a failure', async () => {
  const db = openDb(':memory:');
  const clones = tempClones();
  const merged = [];
  const attempts = [];
  let releaseRetry;
  const retryReady = new Promise(r => { releaseRetry = r; });
  const host = {
    ...fakeHost(),
    runTestJob: async (job) => {
      attempts.push(job.attempt);
      if (job.attempt === 1) {
        return { id: job.id, sha: job.sha, status: 'error', passed: 0, failed: 0, skipped: 0, failures: [], duration_s: 0, notes: 'image build failed: ENOTEMPTY', lost: 'image build failed: ENOTEMPTY' };
      }
      await retryReady;
      return { id: job.id, sha: job.sha, status: 'pass', passed: 5, failed: 0, skipped: 0, failures: [], duration_s: 1 };
    },
    killTestJob: async () => {},
  };
  const gh = {
    gitAuthEnv: async () => ({}), prFind: async () => null,
    prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/9`, number: 9 }),
    requiredChecks: async () => [], prAutoMerge: async () => {}, prMerge: async (s, n) => merged.push(n),
    prView: async () => ({ state: 'OPEN', statusCheckRollup: [] }),
  };
  const core = createCore({ db, host, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN', clone: clones.clone });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  await core.call('report', { text: 'done' }, who);
  await settle(8);
  assert.deepEqual(attempts, [1, 2], 'requeued after image build error');
  assert.equal(row().state, 'done', 'worker is NOT sent back to working');
  const events = db.prepare('SELECT kind FROM events ORDER BY id').all().map(e => e.kind);
  assert.ok(!events.includes('gate-failed'), 'no gate-failed event emitted');
  const mail = db.prepare('SELECT text FROM mail WHERE recipient = ?').all(id);
  assert.equal(mail.length, 0, 'no gate failure mail sent to worker');
  releaseRetry();
  await settle(8);
  assert.deepEqual(merged, [9], 'retry passes and merges');
});
