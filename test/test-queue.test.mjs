import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openDb } from '../src/db.mjs';
import { staticSettings } from '../src/settings.mjs';
import { createTestQueue } from '../src/test-queue.mjs';
import { REPO_CHECK } from '../src/repo-check.mjs';

/** All runner, config and GitHub I/O is faked. Drain the pumps' microtasks before reading their state. */
const settle = () => new Promise(setImmediate);
const pass = (job, extra = {}) => ({ id: job.id, sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1, ...extra });

/**
 * The queue alone, the core's parts faked: one agent `a1` (working, base main), a runner whose jobs block until
 * `done(x)` (x: extra report fields, a status, or null for "killed"), and recorded results, round asks and base
 * config reads. `gpu`: { free, available } adds a GPU.
 */
function setup({ settings: raw = {}, configs = {}, gpu = null, resources = null } = {}) {
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, container, token, created_at, updated_at)
    VALUES ('a1', 'd1', 'claude', 'm', 'gitgiant/demo', 'main', 'hl/a1', 'b', 't', 'working', 'running', 'tok', ?, ?)`).run(new Date().toISOString(), new Date().toISOString());
  const settings = staticSettings(raw);
  const runs = [], killed = [], results = [], rounds = [], reads = [];
  const host = {
    runTestJob: (job) => new Promise(resolve => runs.push({ job, done: (x = {}) => resolve(x === null ? { ...pass(job), status: 'error', passed: 0, notes: 'killed' } : typeof x === 'string' ? { ...pass(job), status: x } : pass(job, x)) })),
    killTestJob: async (id) => { killed.push(id); runs.findLast(r => r.job.id === id)?.done(null); },
    ...(resources ? { resources: () => resources } : {}),
  };
  if (gpu) {
    host.gpu = { free: 8000, available: true, ...gpu };
    host.gpuAvailable = async () => host.gpu.available;
    host.gpuFreeMB = async () => host.gpu.free;
  }
  const agentRow = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const q = createTestQueue({
    db, host, log: () => {}, bus: new EventEmitter(), cfg: () => settings.get(), agentRow, github: { gitAuthEnv: async () => ({}) },
    satellite: null, hub: null, cloneUrl: (a) => `https://github.com/${a.repo}.git`, remote: async () => { throw new Error('no hub'); },
    baseConfig: async (repo, base) => { reads.push([repo, base]); return configs[repo] ?? null; },
    result: (t, report) => { results.push([t.id, report.status]); },
    roundDue: (a, round) => { rounds.push([a.id, round]); },
  });
  const state = (id) => db.prepare('SELECT state, attempt, retry_note, report FROM tests WHERE id = ?').get(id);
  const states = (ids) => ids.map(id => state(id).state);
  const run = (id) => runs.findLast(r => r.job.id === id);
  /** A job of `repo` (no agent), or the worker's own (`own`). */
  const req = (o = {}) => q.request({ requester: 'user', repo: 'gitgiant/demo', sha: 's1', ...o }).id;
  const own = (o = {}) => q.request({ agent: 'a1', requester: 'a1', sha: 's1', ...o }).id;
  const gpuJob = (o = {}, repoCfg = null) => q.gpuRequest({ agent: 'a1', requester: 'a1', sha: 's1', ...o }, repoCfg).id;
  return { db, q, host, settings, runs, killed, results, rounds, reads, state, states, run, req, own, gpuJob };
}

test('repo check stays in the container queue and passes its base to the runner', async () => {
  const s = setup();
  const id = s.req({ purpose: REPO_CHECK, branch: 'preview', sha: 'HEAD', timeout_s: 600 });
  assert.equal((await s.q.claim({ wait: 0 })).job, null);
  await settle();
  const run = s.run(id);
  assert.equal(run.job.repoCheck, true);
  assert.equal(run.job.base, 'preview');
  assert.equal(run.job.timeout_s, 600);
  run.done({ blockedHosts: ['example.test'] });
  assert.deepEqual((await s.q.wait({ id })).report.blockedHosts, ['example.test']);
});

test('CPU queue: up to testConcurrency at once, one per repo, FIFO; Run now starts one past the limit', async () => {
  const s = setup({ settings: { testConcurrency: 2 } });
  const x1 = s.req({ repo: 'gitgiant/a' }), x2 = s.req({ repo: 'gitgiant/a' }), y1 = s.req({ repo: 'gitgiant/b' }), z1 = s.req({ repo: 'gitgiant/c' });
  await settle();
  assert.deepEqual(s.states([x1, x2, y1, z1]), ['running', 'queued', 'running', 'queued'], 'two repos run together; a\'s second job waits');
  s.run(x1).done(); await settle();
  assert.deepEqual(s.states([x1, x2, y1, z1]), ['done', 'running', 'running', 'queued'], 'a\'s jobs run in order, ahead of c');
  assert.throws(() => s.q.runNow({ id: x1 }), /not queued/);
  assert.deepEqual(s.q.runNow({ id: z1 }), { started: z1 });
  await settle();
  assert.equal(s.runs.length, 4, 'three running, past the limit of 2');
  for (const r of s.runs.slice(1)) r.done();
  await settle();
  assert.deepEqual(s.states([x2, y1, z1]), ['done', 'done', 'done']);
  assert.deepEqual(s.results.map(r => r[1]), ['pass', 'pass', 'pass', 'pass'], 'each finished job reaches the result callback once');
});

test('per-repo testConcurrency (hauptling.json on the base branch): two of a repo that allows two; not an integer: one; the host cap binds', async () => {
  const s = setup({ settings: { testConcurrency: 10 }, configs: { 'gitgiant/a': { testConcurrency: 2 }, 'gitgiant/bad': { testConcurrency: '5' } } });
  const a = [1, 2, 3].map(n => s.req({ repo: 'gitgiant/a', sha: `a${n}` }));
  const plain = [1, 2].map(n => s.req({ repo: 'gitgiant/plain', sha: `p${n}` }));
  const bad = [1, 2].map(n => s.req({ repo: 'gitgiant/bad', sha: `b${n}` }));
  await settle();
  assert.deepEqual(s.states(a), ['running', 'running', 'queued']);
  assert.deepEqual(s.states(plain), ['running', 'queued']);
  assert.deepEqual(s.states(bad), ['running', 'queued']);
  s.run(a[0]).done(); await settle();
  assert.deepEqual(s.states(a), ['done', 'running', 'running']);
  assert.equal(s.reads.filter(r => r[0] === 'gitgiant/a').length, 1, 'read once, then cached');

  const capped = setup({ settings: { testConcurrency: 2 }, configs: { 'gitgiant/a': { testConcurrency: 3 } } });
  const ids = [1, 2, 3].map(n => capped.req({ repo: 'gitgiant/a', sha: `s${n}` }));
  await settle();
  assert.deepEqual(capped.states(ids), ['running', 'running', 'queued']);
});

test('external runners: claim follows the repo limit, which the host cap does not count', async () => {
  const s = setup({ configs: { 'gitgiant/a': { testConcurrency: 2 } } });
  delete s.host.runTestJob; // no local runner
  for (const n of [1, 2, 3]) s.req({ repo: 'gitgiant/a', sha: `s${n}` });
  const claimed = [];
  for (let i = 0; i < 3; i++) claimed.push((await s.q.claim({ wait: 0 })).job?.sha ?? null);
  assert.deepEqual(claimed, ['s1', 's2', null]);
});

test('a worker\'s own rounds: every testRoundAsk-th asks through roundDue; a reused pass is done at once', async () => {
  const s = setup({ settings: { testRoundAsk: 2 } });
  s.own(); s.own(); s.own();
  assert.deepEqual(s.rounds, [['a1', 2]]);
  assert.equal(s.q.rounds('a1'), 3);
  const prior = s.req({ repo: 'gitgiant/other', sha: 'x' });
  await settle();
  s.run(prior).done(); await settle();
  const reuse = s.q.passedOn('gitgiant/other', 'x', false, false);
  assert.equal(reuse.id, prior);
  const r = s.q.request({ requester: 'user', repo: 'gitgiant/other', sha: 'x', reuse });
  assert.equal(r.reused, prior);
  assert.equal(s.state(r.id).state, 'done');
});

test('cancel: queued and running jobs end cancelled, a running one is killed, and its late result is discarded', async () => {
  const s = setup({ settings: { testConcurrency: 2 } });
  const a = s.own(), b = s.own({ purpose: 'gate' }), other = s.req({ repo: 'gitgiant/other' });
  await settle();
  assert.deepEqual(s.states([a, b, other]), ['running', 'queued', 'running']);
  s.q.cancelFor('a1', 'agent killed');
  await settle();
  assert.deepEqual(s.states([a, b, other]), ['done', 'done', 'running']);
  assert.deepEqual(s.killed, [a]);
  assert.equal(JSON.parse(s.state(b).report).notes, 'agent killed');
  assert.deepEqual(s.results, [], 'cancelled jobs never reach the result callback');
});

test('gpu: needs a GPU and a "gpu" command; its own queue beside the CPU queue, one at a time', async () => {
  await assert.rejects(setup({ gpu: { available: false } }).q.checkGpu({ gpu: ['x'] }), /no GPU on this host/);
  await assert.rejects(setup({ gpu: {} }).q.checkGpu({}), /"gpu": \[argv\]/);
  const s = setup({ gpu: {} });
  const g1 = s.gpuJob(), cpu = s.own();
  await settle();
  assert.deepEqual(s.runs.map(r => r.job.gpu).sort(), [false, true], 'one GPU and one CPU job at the same time');
  const g2 = s.gpuJob();
  await settle();
  assert.equal(s.state(g2).state, 'queued');
  s.run(g1).done(); await settle();
  assert.deepEqual(s.states([g1, g2, cpu]), ['done', 'running', 'running']);
});

test('gpu: held while VRAM is short; error after the wait limit; gpuMemMB overrides the need', async () => {
  const s = setup({ gpu: { free: 1000 } });
  const t = s.gpuJob({}, { gpuMemMB: 2000 });
  await settle();
  assert.equal(s.state(t).state, 'queued');
  assert.equal(await s.q.gpu.ready(Date.now() + 29 * 60e3), false);
  assert.equal(await s.q.gpu.ready(Date.now() + 31 * 60e3), true);
  const r = s.q.get({ id: t });
  assert.equal(r.report.status, 'error');
  assert.match(r.report.notes, /GPU busy: 1000 MiB free, needs 2000 MiB/);
  const t2 = s.gpuJob({}, { gpuMemMB: 2000 });
  await settle();
  s.host.gpu.free = 2500;
  await s.q.pump(); await settle();
  assert.equal(s.state(t2).state, 'running', '2000 MiB needed, 2500 free');
});

test('gpu: the repo\'s gpuMemMB counts from the first check, so a job that fits starts at once', async () => {
  const s = setup({ gpu: { free: 3000 } });
  const t = s.gpuJob({}, { gpuMemMB: 2000 });
  await settle();
  assert.equal(s.state(t).state, 'running', '2000 MiB needed, 3000 free (the default 6144 would hold it)');
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM kv WHERE key LIKE 'gpu:wait:%'").get().n, 0, 'no wait clock started');
});

test('gpuRunner host: no GPU container; a runner claims one job at a time, behind pause and the VRAM wait', async () => {
  const s = setup({ gpu: { free: 1000 }, settings: { gpuRunner: 'host' } });
  const a = s.gpuJob({}, { gpuMemMB: 2000 }), b = s.gpuJob({}, { gpuMemMB: 2000 });
  await settle();
  assert.equal(s.runs.length, 0, 'the broker starts no GPU container');
  assert.equal((await s.q.claim({ gpu: true, wait: 0 })).job, null, 'VRAM short');
  s.host.gpu.free = 4000;
  await s.q.gpu.pause();
  assert.equal((await s.q.claim({ gpu: true, wait: 0 })).job, null, 'paused');
  s.q.gpu.resume(); await settle();
  assert.equal(s.runs.length, 0);
  const { job } = await s.q.claim({ gpu: true, wait: 0 });
  assert.deepEqual([job.id, job.gpu], [a, true]);
  assert.equal((await s.q.claim({ gpu: true, wait: 0 })).job, null, 'one GPU job at a time');
  await s.q.report({ id: a, report: pass(job) });
  assert.equal((await s.q.claim({ gpu: true, wait: 0 })).job.id, b);
});

test('heartbeat: an external runner\'s progress is kept while its job runs, ignored for an earlier attempt, cleared on report', async () => {
  const s = setup({ gpu: {}, settings: { gpuRunner: 'host' } });
  const a = s.gpuJob();
  s.q.heartbeat({ id: a, progress: { step: 'tests', line: 'early', results: 1 } });
  assert.equal(s.q.progress(a), null, 'not running yet: dropped');
  const { job } = await s.q.claim({ gpu: true, wait: 0 });
  s.q.heartbeat({ id: job.id, progress: { step: 'tests', line: 'ok   claude-boids', results: 3 } });
  const claimed = s.db.prepare('SELECT claimed_at FROM tests WHERE id = ?').get(job.id).claimed_at;
  assert.deepEqual({ ...s.q.progress(job.id, claimed), at: 0 }, { step: 'tests', line: 'ok   claude-boids', results: 3, at: 0 });
  assert.equal(s.q.progress(job.id, new Date(Date.now() + 60e3).toISOString()), null);
  await s.q.report({ id: job.id, report: pass(job) });
  assert.equal(s.q.progress(job.id), null);
});

test('gpu pause: holds new jobs, lets the running one finish; --now kills and requeues it without a new round; resume', async () => {
  const s = setup({ gpu: {} });
  const a = s.gpuJob();
  await settle();
  const b = s.gpuJob();
  assert.deepEqual((await s.q.gpu.pause()).running, [a]);
  s.run(a).done(); await settle();
  assert.deepEqual(s.states([a, b]), ['done', 'queued'], 'paused: next job waits');
  s.q.gpu.resume(); await settle();
  assert.equal(s.state(b).state, 'running');
  const c = s.gpuJob();
  assert.deepEqual((await s.q.gpu.pause({ now: true })).requeued, [b]);
  await settle();
  assert.deepEqual(s.killed, [b]);
  assert.equal(s.state(b).state, 'queued', 'killed job is requeued, its error report discarded');
  assert.equal(s.state(b).report, null);
  const status = await s.q.gpu.status();
  assert.equal(status.paused, true);
  assert.deepEqual(status.queued.map(t => t.id), [b, c], 'requeued job is first in line');
  s.q.gpu.resume(); await settle();
  assert.equal(s.state(b).state, 'running');
  assert.equal(s.q.rounds('a1'), 3, 'no extra test round');
});

test('watchdog: a vanished container is killed and the job rerun at the front of its repo; a live one is left alone', async () => {
  const s = setup({ settings: { testConcurrency: 1, testStallSec: 300, testRetries: 2 } });
  const live = {};
  s.host.testLiveness = async (id) => live[id] || { state: 'preparing' };
  const first = s.req({ repo: 'gitgiant/a', sha: 's1' }), later = s.req({ repo: 'gitgiant/a', sha: 's2' });
  await settle();
  await s.q.watch();
  assert.equal(s.state(first).attempt, 1, 'preparing (no container yet) is not watched');
  live[first] = { state: 'gone' };
  await s.q.watch(); await settle();
  assert.deepEqual(s.killed, [first]);
  assert.deepEqual([s.state(first).state, s.state(first).attempt], ['running', 2], 'rerun at once, ahead of the later job');
  assert.match(s.state(first).retry_note, /^retrying \(2\/3\): container gone/);
  assert.equal(s.state(later).state, 'queued');
  live[first] = { state: 'running', activity: Date.now() };
  await s.q.watch();
  assert.equal(s.state(first).attempt, 2);
  s.run(first).done(); await settle();
  assert.equal(JSON.parse(s.state(first).report).status, 'pass');
  assert.equal(s.state(later).state, 'running');
});

test('watchdog: no heartbeat past testStallSec → rerun; a long test with heartbeats is not; lost runs are rerun too', async () => {
  const s = setup({ settings: { testStallSec: 300, testRetries: 2 } });
  const live = {};
  s.host.testLiveness = async (id) => live[id] || { state: 'preparing' };
  const id = s.req();
  await settle();
  const t0 = Date.now();
  for (let sec = 30; sec <= 2400; sec += 30) {
    live[id] = { state: 'running', activity: t0 + sec * 1000 };
    await s.q.watch(t0 + (sec + 29) * 1000);
  }
  assert.deepEqual(s.killed, []);
  await s.q.watch(t0 + 2400e3 + 299e3);
  assert.deepEqual(s.killed, []);
  await s.q.watch(t0 + 2400e3 + 301e3); await settle();
  assert.deepEqual(s.killed, [id]);
  assert.match(s.state(id).retry_note, /^retrying \(2\/3\): no output or heartbeat for 301s/);
  // The rerun comes back lost (its container ended without a result): rerun again.
  s.run(id).done({ status: 'error', passed: 0, lost: 'container ended without a result: exit 137' }); await settle();
  assert.equal(s.state(id).attempt, 3);
  s.run(id).done(); await settle();
  assert.equal(JSON.parse(s.state(id).report).status, 'pass');
});

test('watchdog: retries exhausted → the job ends "runner unresponsive (3 attempts)" through the result callback', async () => {
  const s = setup({ settings: { testStallSec: 300, testRetries: 2 } });
  const live = {};
  s.host.testLiveness = async (id) => live[id] || { state: 'preparing' };
  const id = s.own({ purpose: 'gate' });
  await settle();
  for (let i = 0; i < 3; i++) {
    assert.equal(s.state(id).state, 'running');
    live[id] = { state: 'exited' };
    await s.q.watch(); await settle();
  }
  const report = JSON.parse(s.state(id).report);
  assert.equal(report.status, 'error');
  assert.match(report.notes, /^runner unresponsive \(3 attempts\): container exited without a result/);
  assert.deepEqual(s.killed, [id, id, id]);
  assert.deepEqual(s.results, [[id, 'error']]);
});

test('watchdog: a hung GPU job releases the GPU queue before it is requeued', async () => {
  const s = setup({ gpu: {}, settings: { testStallSec: 300, testRetries: 2 } });
  s.host.killTestJob = async (id) => { s.killed.push(id); }; // never makes the old run return
  const live = {};
  s.host.testLiveness = async (id) => live[id] || { state: 'preparing' };
  const t = s.gpuJob(), next = s.gpuJob();
  await settle();
  live[t] = { state: 'running', activity: Date.now() - 400e3 };
  await s.q.watch(); await settle();
  assert.deepEqual(s.killed, [t]);
  assert.deepEqual(s.runs.map(r => [r.job.id, r.job.attempt]), [[t, 1], [t, 2]], 'requeued first in line and rerun');
  assert.equal(s.state(next).state, 'queued', 'still one GPU job at a time');
  s.runs[1].done(); await settle();
  assert.deepEqual(s.states([t, next]), ['done', 'running']);
});

test('scaling: jobs start while measured RAM and cores fit; unmeasured repos count as their container limits', async () => {
  const res = { memFreeMB: 6200, memTotalMB: 8000, cores: 8, load1: 0 };
  const s = setup({ resources: res, settings: { memory: '2560m', cpus: 3 } });
  const [a, b, c] = [s.own(), s.own(), s.own()];
  await settle();
  assert.deepEqual(s.states([a, b, c]), ['running', 'running', 'queued'], 'no one-per-repo rule; the third has no room');
  s.run(a).done({ duration_s: 100, resources: { mem_peak_mb: 400, cpu_s: 150 } }); await settle();
  assert.deepEqual(s.q.scale().repos, [{ repo: 'gitgiant/demo', gpu: false, runs: 1, memMB: 608, cores: 1.8, measured: true }]);
  assert.equal(s.state(c).state, 'running', 'counted as 608 MiB now');
  const more = [1, 2, 3, 4].map(() => s.own());
  await settle();
  assert.deepEqual(s.states(more), ['running', 'running', 'queued', 'queued'], 'cores: 4 × 1.8 fit in 8, a fifth does not');
  res.load1 = 7.5;
  s.run(b).done(); s.run(c).done(); await settle();
  assert.equal(s.state(more[2]).state, 'queued', 'a loaded host holds jobs back');
  res.load1 = 0; res.memFreeMB = 1200;
  await s.q.pump(); await settle();
  assert.equal(s.state(more[2]).state, 'queued', 'so does short RAM');
  s.settings.set({ testScaling: 'fixed' });
  assert.equal(s.q.scale().scaling, false);
});

test('waits: why the next queued job of each queue has not started', async () => {
  const res = { memFreeMB: 6200, memTotalMB: 8000, cores: 8, load1: 0 };
  const s = setup({ gpu: { free: 7000 }, resources: res, settings: { gpuMemory: '2000m', gpuCpus: 2, memory: '2560m', cpus: 3 } });
  assert.deepEqual(await s.q.waits(), [], 'nothing queued');
  const [, , c] = [s.own(), s.own(), s.own(), s.own()];
  await settle();
  let [w] = await s.q.waits();
  assert.deepEqual([w.queue, w.id, w.repo, w.agent, w.queued], ['cpu', c, 'gitgiant/demo', 'a1', 2]);
  assert.equal(w.reason, 'short on RAM: needs 2560 MiB, 56 MiB to spare');
  res.memFreeMB = 30000; res.load1 = 7;
  assert.equal((await s.q.waits())[0].reason, 'short on cores: needs 3, 1 idle');
  res.load1 = 0;
  s.settings.set({ testConcurrency: 2 });
  assert.equal((await s.q.waits())[0].reason, 'all 2 CPU job slots are in use');
  s.settings.set({ testConcurrency: 0 });
  assert.equal((await s.q.waits())[0].reason, 'short on cores: needs 3, 2 idle');
  res.cores = 16;
  assert.equal((await s.q.waits())[0].reason, 'nothing: it starts on the next check');
  const x = s.gpuJob(), y = s.gpuJob();
  await settle();
  assert.deepEqual(s.states([x, y]), ['running', 'queued']);
  const gpu = async () => (await s.q.waits()).find(t => t.queue === 'gpu');
  assert.equal((await gpu()).reason, 'short on VRAM: needs 6144 MiB, 7000 MiB free, 6144 MiB of it held for running jobs');
  await s.q.gpu.pause();
  assert.equal((await gpu()).reason, 'the GPU queue is paused (`hauptling gpu resume`)');
  s.db.prepare('UPDATE agents SET paused_at = ? WHERE id = ?').run(new Date().toISOString(), 'a1');
  assert.equal((await s.q.waits())[0].reason, 'its agent is paused');
  s.db.prepare("UPDATE agents SET paused_at = NULL, state = 'restarting' WHERE id = ?").run('a1');
  assert.equal((await s.q.waits())[0].reason, 'its agent is restarting');
});

test('gpu in parallel: a repo measured alone is counted by its VRAM peak; another job starts only when it fits beside', async () => {
  const s = setup({ gpu: { free: 7000 }, resources: { memFreeMB: 30000, memTotalMB: 32000, cores: 16, load1: 0 }, settings: { gpuMemory: '2000m', gpuCpus: 2, memory: '2000m', cpus: 2 } });
  const a = s.gpuJob(), b = s.gpuJob();
  await settle();
  assert.deepEqual(s.states([a, b]), ['running', 'queued'], 'unmeasured: 6144 MiB each, 7000 free');
  s.host.gpu.free = 5000; await s.q.gpu.sample();
  s.host.gpu.free = 6500; await s.q.gpu.sample();
  s.host.gpu.free = 7000;
  s.run(a).done(); await settle();
  const st = await s.q.gpu.status();
  assert.deepEqual(st.measured, [{ repo: 'gitgiant/demo', peaksMB: [2000], needMB: 2656 }], 'peak = free at start − lowest free seen');
  assert.equal(st.concurrency, null);
  assert.equal(s.state(b).state, 'running');
  const c = s.gpuJob(), d = s.gpuJob();
  await settle();
  assert.deepEqual(s.states([c, d]), ['running', 'queued'], 'b has claimed nothing yet: room for c, not d');
  s.host.gpu.free = 3000; await s.q.gpu.sample();
  s.run(b).done(); await settle();
  assert.deepEqual((await s.q.gpu.status()).measured[0].peaksMB, [2000], 'a run that shared the GPU is not measured');
  assert.equal(s.state(d).state, 'running');
  s.settings.set({ gpuConcurrency: 1 });
  const e = s.gpuJob();
  s.host.gpu.free = 8000;
  await s.q.pump(); await settle();
  assert.equal(s.state(e).state, 'queued', 'gpuConcurrency caps it');
});

test('sharding: a slow full suite is split by free cores; a worker\'s own request carries its base for selection', async () => {
  const s = setup({ resources: { memFreeMB: 30000, memTotalMB: 32000, cores: 8, load1: 0 }, settings: { memory: '2560m', cpus: 3 } });
  const first = s.own();
  await settle();
  assert.equal(s.run(first).job.shards, undefined, 'no timing yet: one process');
  assert.deepEqual(s.run(first).job.select, { base: 'main' });
  s.run(first).done({ duration_s: 400, test_s: 390 }); await settle();
  const second = s.own();
  await settle();
  assert.equal(s.run(second).job.shards, 4, 'median 390 s: as many as free cores allow, at most testShards (4)');
  assert.equal(s.q.shardsFor(s.q.row(second)), 4);
  s.run(second).done({ duration_s: 110, test_s: 100, shards: 4 }); await settle();
  s.settings.set({ testShards: 2 });
  const third = s.own();
  await settle();
  assert.equal(s.run(third).job.shards, 2, 'a sharded run counts as its time × shards');
  s.run(third).done(); await settle();
  const picked = s.own({ selector: 'test/a.test.mjs' });
  await settle();
  assert.equal(s.run(picked).job.shards, undefined, 'a selector is not the full suite');
  assert.equal(s.run(picked).job.select, undefined);
});

test('a gate job\'s checks travel with it to the runner', async () => {
  const s = setup();
  const id = s.own({ purpose: 'gate', checks: { checks: ['npm run lint'], from: 'abc' } });
  await settle();
  assert.deepEqual([s.run(id).job.checks, s.run(id).job.checkFrom], [['npm run lint'], 'abc']);
  s.run(id).done(); await settle();
  assert.deepEqual(s.q.gateRound('a1', 's1').map(x => [x.id, x.report.status]), [[id, 'pass']]);
  assert.equal(s.q.lastGate('a1', 's1').id, id);
});

test('a gate job whose image build throws is requeued, not reported as a gate failure', async () => {
  const s = setup({ settings: { testRetries: 2 } });
  let attempts = 0;
  s.host.runTestJob = async (job) => {
    attempts++;
    if (attempts === 1) throw new Error("ENOTEMPTY: directory not empty, rmdir '/home/x/.hauptling/build/worker/hauptling/src'");
    return pass(job);
  };
  const id = s.own({ purpose: 'gate' });
  await settle();
  assert.equal(attempts, 2, 'requeued and retried after image build error');
  assert.equal(s.state(id).attempt, 2);
  assert.match(s.state(id).retry_note, /ENOTEMPTY/);
  assert.deepEqual(s.results, [[id, 'pass']], 'only the passing retry reaches the gate result callback');
});

test('a gate carries its base for test selection and a full run on main waits behind it', async () => {
  const s = setup({ settings: { testConcurrency: 1, gateFullOn: ['old.mjs'] } });
  const first = s.req();
  await settle();
  const main = s.q.request({ agent: 'a1', requester: 'hauptling', sha: 's1', branch: 'main', purpose: 'main', repo: 'gitgiant/demo' }).id;
  const gate = s.own({ purpose: 'gate' });
  await settle();
  s.run(first).done(); await settle();
  assert.deepEqual(s.run(gate).job.select, { base: 'main', gate: true });
  assert.equal(s.state(main).state, 'queued', 'the main run did not jump the gate');
  s.run(gate).done(); await settle();
  assert.equal(s.run(main).job.select, undefined, 'a main run is the full suite: no selection');
  assert.equal(s.run(main).job.sha, 's1');
  s.run(main).done({ status: 'fail' }); await settle();
  assert.deepEqual(s.results.filter(([id]) => id === main), [[main, 'fail']]);
});
