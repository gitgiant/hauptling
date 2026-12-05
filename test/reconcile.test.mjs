// PRD "Standing checks": the reconciler, state budgets, [stuck] once per cause, [report-failed].
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, kvGet } from '../src/db.mjs';
import { STATE_BUDGETS, START_LIMITS } from '../src/core.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import { createReconciler } from '../src/reconcile.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { settle, tempClones } from './clone-fixture.mjs';
import * as A from '../src/agents.mjs';

/**
 * Fake worker host with a Docker listing. `containers`: agent id → { cli, slot }. `docker = false` makes the listing
 * throw (Docker not answering). The clones are real (test/clone-fixture.mjs).
 */
function fakeHost() {
  const calls = [];
  const containers = new Map();
  return {
    calls, containers, workRoot: '/hl/work', docker: true,
    async run(slot, argv) {
      calls.push(argv.join(' '));
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker(o) {
      calls.push(`start ${o.id}`);
      o.onStep('starting container');
      this.containers.set(o.id, { cli: 'up', slot: o.slot });
      o.onStep('sending brief');
    },
    async restartWorker(o) {
      calls.push(`restartWorker ${o.id}`);
      const c = this.containers.get(o.id);
      if (!c || c.cli === 'stopped') return false;
      c.cli = 'up';
      return true;
    },
    async stopWorker(slot, id) { calls.push(`stop ${id}`); this.containers.delete(id); },
    async pauseWorker() {},
    async workerContainers() {
      if (!this.docker) throw new Error('Cannot connect to the Docker daemon');
      return [...this.containers].map(([agent, c]) => ({ agent, slot: c.slot, name: `hl-${agent}`, state: 'running' }));
    },
    async cliState(slot, id) { return this.docker ? this.containers.get(id)?.cli ?? 'missing' : 'unknown'; },
    async tmuxAlive(slot, id) { return this.containers.get(id)?.cli === 'up'; },
    async tmuxCapture() { return ''; },
    async tmuxType() {},
    async hostGit() { return 'main'; },
  };
}

const github = {
  gitAuthEnv: async () => ({}),
  prFind: async () => null,
  prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/5`, number: 5 }),
  requiredChecks: async () => [],
  prAutoMerge: async () => {},
  prMerge: async () => {},
  prView: async () => ({ state: 'OPEN', headRefOid: 'abc1234def', statusCheckRollup: [] }),
};
const MIN = 60e3;

async function setup({ max = 3, slots = null, initialGithub = github } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const logs = [];
  const clones = tempClones();
  const makeCore = (gh = github) => createCore({ db, host, clone: clones.clone, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => {}, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN', log: (m) => logs.push(m) });
  const core = makeCore(initialGithub);
  if (slots) await core.call('slots.set', { slots });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', max });
  const row = (x) => db.prepare('SELECT * FROM agents WHERE id = ?').get(x);
  const events = (x, kind) => db.prepare(`SELECT kind, text FROM events WHERE agent = ?${kind ? ' AND kind = ?' : ''} ORDER BY id`).all(...(kind ? [x, kind] : [x]));
  const spawn = async (brief = 'task') => { const { id } = await core.call('spawn', { brief, vendor: 'claude', mode: 'cheapest' }); await settle(); return id; };
  const who = (x) => core.authenticate(row(x).token, 'ADMIN');
  const set = (x, fields) => db.prepare(`UPDATE agents SET ${Object.keys(fields).map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(fields), x);
  const report = async (x) => { await core.call('report', { text: 'done' }, who(x)); await settle(); };
  const reconcile = async (at = Date.now()) => { const r = await core.reconcile(at); await Promise.all(r.relaunched.map(x => x.run)); await settle(); return r; };
  /** The agent's clone gone (nothing left to ask). */
  const unclone = (x) => { clones.started(row(x)); rmSync(clones.path(row(x)), { recursive: true, force: true }); };
  /** Origin refuses every push with `msg` on stderr (a pre-receive hook); null lets pushes through again. */
  const failPush = (msg) => {
    const hook = join(clones.origin, 'hooks', 'pre-receive');
    if (msg == null) return rmSync(hook, { force: true });
    writeFileSync(hook, `#!/bin/sh\necho ${JSON.stringify(msg)} >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
  };
  return { db, host, clones, core, makeCore, d, row, events, spawn, who, set, logs, report, reconcile, unclone, failPush };
}
const nothingDone = (r) => assert.deepEqual({ ...r, relaunched: r.relaunched.map(x => x.id) }, { relaunched: [], failed: [], removed: [], started: [], filled: [], stuck: [] });

test('the budget table sits beside the start limits and covers every waiting state; paused is exempt', () => {
  for (const k of ['gate queued', 'gate running', 'merge pending', 'parked awaiting a gate', 'unparking']) assert.equal(typeof STATE_BUDGETS[k], 'number', k);
  assert.equal(STATE_BUDGETS.restarting, 'start');
  assert.equal(STATE_BUDGETS.paused, null);
  assert.equal(START_LIMITS.cloning, 20);
});

test('a healthy system: no repairs, no events, no flags', async () => {
  const env = await setup({ max: 2 });
  const a = await env.spawn('one');
  const b = await env.spawn('two');
  const q = await env.spawn('three'); // held back: max_agents 2
  await env.report(b);
  assert.equal(env.row(b).state, 'done');
  assert.equal(env.row(q).state, 'queued');
  const before = env.db.prepare('SELECT COUNT(*) n FROM events').get().n;
  for (const at of [Date.now(), Date.now() + 30 * MIN]) nothingDone(await env.reconcile(at));
  assert.equal(env.db.prepare('SELECT COUNT(*) n FROM events').get().n, before);
  assert.equal(env.row(a).stuck, null);
  assert.deepEqual(env.logs.filter(l => l.startsWith('reconcile')), []);
});

test('working or blocked with no container → relaunched from its clone; a relaunch that throws → failed', async () => {
  const env = await setup();
  const a = await env.spawn('one');
  const b = await env.spawn('two');
  env.set(b, { state: 'blocked' });
  env.host.containers.delete(a);
  env.host.containers.delete(b);
  const r = await env.reconcile();
  assert.deepEqual(r.relaunched.map(x => x.id).sort(), [a, b].sort());
  assert.equal(env.row(a).state, 'working');
  assert.ok(env.host.containers.has(a) && env.host.containers.has(b));
  assert.equal(env.events(a, 'restarted').length, 1);
  assert.ok(env.logs.some(l => l === `reconcile ${a}: working, but its container is gone: relaunching from its clone`));
  nothingDone(await env.reconcile()); // idempotent

  env.host.containers.delete(a);
  env.host.startWorker = async () => { throw new Error('docker run: no space left on device'); };
  await env.reconcile();
  assert.equal(env.row(a).state, 'failed');
  assert.match(env.events(a, 'failed').at(-1).text, /container was gone and relaunching it failed: .*no space left/);
});

test('paused with no container → failed with the reason; a held (parked) pause is left alone', async () => {
  const env = await setup();
  const a = await env.spawn('one');
  const b = await env.spawn('two');
  await env.core.call('pause', { agent: a });
  env.host.containers.delete(a);
  env.set(b, { state: 'done', container: 'none', paused_at: new Date().toISOString() });
  env.host.containers.delete(b);
  const r = await env.reconcile();
  assert.deepEqual(r.failed, [a]);
  assert.equal(env.row(a).state, 'failed');
  assert.match(env.events(a, 'failed')[0].text, /container is gone while it was paused.*hauptling restart/);
  assert.equal(A.shown(env.row(b)), 'paused');
});

test('worker containers of ended, failed or unknown agents are removed (freeing the slot\'s credentials); exited keeps its own', async () => {
  const env = await setup();
  const a = await env.spawn('one');
  const b = await env.spawn('two');
  const c = await env.spawn('three');
  env.set(a, { state: 'killed' });
  env.set(b, { state: 'exited' });
  env.set(c, { state: 'failed' });
  env.host.containers.set('claude_ghost_00000', { cli: 'up', slot: 'hl-w3' });
  const r = await env.reconcile();
  assert.deepEqual(r.removed.sort(), [a, c, 'claude_ghost_00000'].sort());
  assert.deepEqual([...env.host.containers.keys()], [b]);
  assert.ok(env.host.calls.includes(`stop ${a}`));
  assert.equal(env.events(a).filter(e => e.kind === 'stuck').length, 0);
  nothingDone(await env.reconcile());
});

test('Docker not answering: container checks are skipped, nothing is relaunched or removed', async () => {
  const env = await setup();
  const a = await env.spawn('one');
  env.host.containers.delete(a);
  env.host.docker = false;
  nothingDone(await env.reconcile());
  assert.equal(env.row(a).state, 'working');
  assert.ok(env.logs.some(l => /docker not answering/.test(l)));
});

test('a launch or restart in progress is never touched', async () => {
  const env = await setup();
  const a = await env.spawn('one');
  env.host.containers.delete(a);
  let release;
  env.host.startWorker = async function (o) { o.onStep('starting container'); await new Promise(r => { release = r; }); this.containers.set(o.id, { cli: 'up', slot: o.slot }); };
  const restarting = env.core.call('restart', { agent: a });
  await settle();
  assert.equal(env.row(a).state, 'restarting');
  nothingDone(await env.reconcile(Date.now() + 2 * MIN));
  release();
  await restarting;
  assert.equal(env.row(a).state, 'working');
  assert.equal(env.events(a, 'restarted').length, 1);
});

test('free slot and a queue nothing started → started; queued with no stated reason past its budget → [stuck]', async () => {
  const env = await setup();
  const a = await env.spawn('one');
  env.set(a, { state: 'queued', slot: null, dir: null }); // as if its start never ran
  env.host.containers.delete(a);
  const r = await env.reconcile();
  assert.deepEqual(r.started, [a]);
  assert.equal(env.row(a).state, 'working');
  assert.ok(env.logs.some(l => l === `reconcile queue ${env.d}: started ${a}`));

  // A queue the core can't start and gives no reason for (the reconciler alone, the core's parts faked).
  const db = openDb(':memory:');
  db.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, created_at, updated_at) VALUES ('q1', 'd1', 'claude', 'm', 'r', '', 'hl/q1', 'b', 't', 'queued', 'tok', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z')").run();
  const emitted = [];
  let reason = null;
  const rec = createReconciler({
    db, host: { workRoot: '/w', workerContainers: async () => [] }, log: () => {}, emit: (...e) => emitted.push(e),
    agentRow: (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id), update: () => {}, synced: () => {}, isHeld: () => false,
    busy: () => false, relaunch: async () => {}, fail: () => {}, startQueued: async () => [], clone: { presence: async () => 'missing' },
    blocker: () => reason, heldMerge: () => null, gateOf: () => null, gatePending: () => false, delegatorRow: () => ({ gate: 1, automerge: 1 }), github: () => true,
  });
  const t0 = Date.now();
  await rec.reconcile(t0);
  await rec.reconcile(t0 + 9 * MIN);
  assert.deepEqual(emitted, []);
  await rec.reconcile(t0 + 10 * MIN);
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0].slice(0, 3), ['d1', 'q1', 'stuck']);
  assert.match(emitted[0][3], /^q1 stuck: queued with nothing in the way for 10 min; nothing recorded holds it back/);
  reason = 'waiting for a free claude slot (hl-w1 busy: x)';
  await rec.reconcile(t0 + 11 * MIN);
  assert.equal(db.prepare("SELECT stuck FROM agents WHERE id = 'q1'").get().stuck, null, 'a stated reason clears it');
  assert.equal(emitted.length, 1);
});

test('empty base, branch or dir: filled from the clone; what nothing tells is flagged', async () => {
  const env = await setup();
  const a = await env.spawn('one');
  const b = await env.spawn('two');
  const dir = env.row(a).dir;
  const branch = env.row(a).branch;
  env.set(a, { base: '', branch: '', dir: null });
  env.set(b, { base: '' });
  env.unclone(b); // no clone left to ask
  const r = await env.reconcile();
  assert.deepEqual(r.filled, [a]);
  assert.equal(env.row(a).dir, dir);
  assert.equal(env.row(a).branch, branch);
  assert.equal(env.row(a).base, 'main');
  assert.deepEqual(r.stuck, [{ id: b, cause: 'missing fields' }]);
  assert.match(env.events(b, 'stuck')[0].text, new RegExp(`^${b} stuck: no base recorded for 0 min; it has no clone: \`hauptling restart ${b}\``));
  nothingDone({ ...(await env.reconcile()), stuck: [] });
  assert.equal(env.events(b, 'stuck').length, 1, 'once per cause');
});

test('a parked worker with a container is flagged and a missing gate that cannot be requeued is flagged', async () => {
  const env = await setup();
  const a = await env.spawn('one');
  const b = await env.spawn('two');
  await env.report(a);
  env.set(a, { state: 'done', container: 'none' }); // parked, but its container stayed
  await env.report(b);
  env.db.prepare("DELETE FROM tests WHERE agent = ?").run(b); // the gate job is lost
  env.db.exec("CREATE TRIGGER reject_gate BEFORE INSERT ON tests WHEN NEW.purpose = 'gate' BEGIN SELECT RAISE(ABORT, 'cannot queue gate'); END;");
  const t0 = Date.now();
  await env.reconcile(t0);
  assert.equal(env.events(a, 'stuck').length, 0);
  const r = await env.reconcile(t0 + 5 * MIN);
  assert.deepEqual(r.stuck.sort((x, y) => x.id.localeCompare(y.id)), [{ id: a, cause: 'parked with its container' }, { id: b, cause: 'reported with nothing pending' }].sort((x, y) => x.id.localeCompare(y.id)));
  assert.match(env.events(a, 'stuck')[0].text, new RegExp(`parked with its container still there for 5 min; \`docker rm -f hl-${a}\``));
  assert.ok(env.events(b, 'stuck')[0].text.includes(`reported with nothing pending (no gate job for ${env.row(b).sha.slice(0, 8)}) for 5 min; \`hauptling merge`));
  assert.equal(JSON.parse(env.row(b).stuck)[0].cause, 'reported with nothing pending');
  env.db.exec('DROP TRIGGER reject_gate');
  await env.reconcile(t0 + 6 * MIN);
  assert.equal(env.row(b).stuck, null);
  assert.equal(env.events(b, 'stuck').length, 1);
});

test('reconcile quietly requeues a missing gate on the reported sha only once', async () => {
  const env = await setup();
  const a = await env.spawn();
  await env.report(a);
  const sha = env.row(a).sha;
  env.db.prepare("DELETE FROM tests WHERE agent = ? AND purpose = 'gate'").run(a);
  const gates = () => env.db.prepare("SELECT sha, state FROM tests WHERE agent = ? AND purpose = 'gate'").all(a);
  const t0 = Date.now();
  await Promise.all([env.reconcile(t0), env.reconcile(t0)]);
  await env.reconcile(t0 + 6 * MIN);
  assert.deepEqual(gates().map(({ sha, state }) => ({ sha, state })), [{ sha, state: 'queued' }]);
  assert.equal(env.events(a, 'stuck').length, 0);
  assert.equal(env.logs.filter(l => l === `reconcile ${a}: requeued gate for ${sha.slice(0, 8)}`).length, 1);
});

test('broker startup immediately resumes working sessions whose containers are missing or stopped', async () => {
  const env = await setup();
  const missing = await env.spawn('missing container');
  const stopped = await env.spawn('stopped container');
  const live = await env.spawn('running container');
  for (const id of [missing, stopped, live]) env.set(id, { session_id: `session-${id}` });
  env.host.containers.delete(missing);
  env.host.containers.get(stopped).cli = 'stopped';
  const resumed = new Map();
  const startWorker = env.host.startWorker.bind(env.host);
  env.host.startWorker = async (options) => {
    resumed.set(options.id, options.resumeArgv);
    await startWorker(options);
  };

  const { workers } = await env.makeCore().recover();
  assert.deepEqual(workers.map(({ id }) => id).sort(), [missing, stopped].sort());
  await Promise.all(workers.map(({ run }) => run));

  assert.deepEqual([...resumed.keys()].sort(), [missing, stopped].sort());
  for (const id of [missing, stopped]) {
    assert.ok(resumed.get(id)?.includes(`session-${id}`));
    assert.equal(env.row(id).state, 'working');
    assert.equal(env.host.containers.get(id).cli, 'up');
    assert.match(env.events(id, 'restarted')[0].text, /container gone after broker restart/);
  }
  assert.equal(env.row(live).session_id, `session-${live}`);
  assert.equal(env.events(live, 'restarted').length, 0);
});

test('broker startup leaves working sessions alone when Docker is unavailable', async () => {
  const env = await setup();
  const a = await env.spawn();
  env.host.containers.delete(a);
  env.host.docker = false;
  env.host.calls.length = 0;

  await env.makeCore().recover();

  assert.deepEqual(env.host.calls, []);
  assert.equal(env.row(a).state, 'working');
  assert.equal(env.events(a, 'restarted').length, 0);
});

test('broker startup resumes a saved report interrupted before choosing a gate', async () => {
  // The old broker is interrupted while GitHub's required-checks request is in flight.
  const env = await setup({ initialGithub: { ...github, requiredChecks: () => new Promise(() => {}) } });
  const a = await env.spawn();
  await env.report(a);
  const { sha, gate, pr_number } = env.row(a);
  assert.equal(gate, null);
  assert.equal(pr_number, 5);
  await env.reconcile(); // the report is still advancing in this process
  const gateCount = () => env.db.prepare("SELECT COUNT(*) n FROM tests WHERE agent = ? AND sha = ? AND purpose = 'gate'").get(a, sha).n;
  assert.equal(gateCount(), 0);

  const restarted = env.makeCore({ ...github, prCreate: async () => assert.fail('the saved PR already exists') });
  await restarted.recover();
  assert.equal(env.row(a).gate, 'tests');
  assert.equal(gateCount(), 1);
  assert.equal(env.events(a, 'report').length, 1);
  assert.equal(env.events(a, 'stuck').length, 0);
});

test('reconcile leaves missing gates alone while reports are protected, held, partial or ungated', async () => {
  const env = await setup();
  const a = await env.spawn();
  await env.report(a);
  const { sha } = env.row(a);
  env.db.prepare('DELETE FROM tests WHERE agent = ?').run(a);
  const count = () => env.db.prepare('SELECT COUNT(*) n FROM tests WHERE agent = ?').get(a).n;
  const t0 = Date.now();
  const remainsAbsent = async () => {
    await env.reconcile(t0);
    await env.reconcile(t0 + 6 * MIN);
    assert.equal(count(), 0);
    assert.equal(env.events(a, 'stuck').length, 0);
  };

  env.set(a, { protected: JSON.stringify({ sha, files: ['.github/workflows/test.yml'] }) });
  await remainsAbsent();
  env.set(a, { protected: null });
  env.db.prepare('UPDATE landing SET held = ? WHERE agent = ?').run(JSON.stringify({ sha, why: 'new work' }), a);
  await remainsAbsent();
  env.db.prepare('UPDATE landing SET held = NULL WHERE agent = ?').run(a);
  env.set(a, { gate: 'partial', report_status: 'partial' });
  await remainsAbsent();
  env.set(a, { gate: 'tests', report_status: 'done' });
  env.db.prepare('UPDATE delegators SET gate = 0 WHERE id = ?').run(env.d);
  await remainsAbsent();
  env.db.prepare('UPDATE delegators SET gate = 1 WHERE id = ?').run(env.d);
  await env.reconcile(t0 + 7 * MIN);
  assert.equal(count(), 1);
});

test('budgets: gate queued, then running past its timeout, then merge pending; once per cause, cleared on progress', async () => {
  const env = await setup();
  const a = await env.spawn('one');
  await env.report(a);
  const t = env.db.prepare("SELECT * FROM tests WHERE agent = ? AND purpose = 'gate'").get(a);
  assert.equal(t.state, 'queued');
  const t0 = Date.parse(t.created_at);
  await env.reconcile(t0 + 59 * MIN);
  assert.equal(env.events(a, 'stuck').length, 0);
  await env.reconcile(t0 + 61 * MIN);
  await env.reconcile(t0 + 62 * MIN);
  const stuck = env.events(a, 'stuck');
  assert.equal(stuck.length, 1);
  assert.match(stuck[0].text, new RegExp(`^${a} stuck: gate queued for 61 min; gate job ${t.id} has not started`));
  assert.equal(JSON.parse(env.row(a).stuck)[0].text, stuck[0].text);
  assert.ok(kvGet(env.db, `stuck:${a}`));

  // Progress: the gate starts. The cause clears; running gets its own budget (timeout_s + 15 min).
  const claimed = new Date(t0 + 63 * MIN).toISOString();
  env.db.prepare("UPDATE tests SET state = 'running', claimed_at = ?, timeout_s = 600 WHERE id = ?").run(claimed, t.id);
  await env.reconcile(t0 + 64 * MIN);
  assert.equal(env.row(a).stuck, null);
  await env.reconcile(t0 + 63 * MIN + 24 * MIN);
  assert.equal(env.events(a, 'stuck').length, 1);
  await env.reconcile(t0 + 63 * MIN + 25 * MIN);
  assert.match(env.events(a, 'stuck').at(-1).text, /gate running past its 10 min timeout for 25 min; `hauptling test get/);

  // The gate passed but nothing merged: merge pending after a passed gate, 60 min after it finished.
  const done = t0 + 90 * MIN;
  env.db.prepare("UPDATE tests SET state = 'done', done_at = ?, report = ? WHERE id = ?").run(new Date(done).toISOString(), JSON.stringify({ status: 'pass', passed: 3, failed: 0 }), t.id);
  await env.reconcile(done + 59 * MIN);
  assert.equal(env.row(a).stuck, null);
  await env.reconcile(done + 60 * MIN);
  assert.match(env.events(a, 'stuck').at(-1).text, /merge pending after a passed gate for 60 min; see broker.log; `hauptling merge/);
  assert.equal(env.events(a, 'stuck').length, 3);
  // Merged: everything clears.
  env.set(a, { state: 'merged' });
  await env.reconcile(done + 61 * MIN);
  assert.equal(env.row(a).stuck, null);
  assert.equal(kvGet(env.db, `stuck:${a}`), null);
});

test('broker startup resets gate and merge-pending budgets after an outage', async () => {
  const env = await setup();
  const queued = await env.spawn('queued gate');
  const parked = await env.spawn('parked gate');
  const merge = await env.spawn('pending merge');
  for (const a of [queued, parked, merge]) await env.report(a);
  env.host.containers.delete(parked);
  env.set(parked, { container: 'none' });
  const prior = Date.now() - 150 * MIN;
  const stamp = new Date(prior).toISOString();
  env.db.prepare("UPDATE tests SET created_at = ? WHERE purpose = 'gate'").run(stamp);
  env.db.prepare("UPDATE tests SET state = 'done', done_at = ?, report = ? WHERE agent = ? AND purpose = 'gate'")
    .run(stamp, JSON.stringify({ status: 'pass' }), merge);
  await env.reconcile(prior + 5 * MIN); // the previous broker had already seen these waits

  const restarted = env.makeCore();
  const at = prior + 150 * MIN;
  await restarted.recover(at);
  await restarted.reconcile(at + 59 * MIN);
  for (const a of [queued, parked, merge]) assert.equal(env.events(a, 'stuck').length, 0);
  await restarted.reconcile(at + 60 * MIN);
  assert.match(env.events(queued, 'stuck')[0].text, /gate queued for 60 min/);
  assert.match(env.events(merge, 'stuck')[0].text, /merge pending after a passed gate for 60 min/);
  assert.equal(env.events(parked, 'stuck').length, 0);
  await restarted.reconcile(at + 120 * MIN);
  assert.match(env.events(parked, 'stuck')[0].text, /parked awaiting its gate \(queued\) for 120 min/);
  for (const a of [queued, parked, merge]) assert.equal(env.events(a, 'stuck').length, 1);
});

test('budgets: parked awaiting a gate, unparking; paused is exempt', async () => {
  const env = await setup({ max: 1, slots: ['hl-w1'] });
  const a = await env.spawn('one');
  await env.report(a);
  const t = env.db.prepare("SELECT * FROM tests WHERE agent = ? AND purpose = 'gate'").get(a);
  const t0 = Date.parse(t.created_at);
  env.host.containers.delete(a);
  env.set(a, { state: 'done', container: 'none' });
  await env.reconcile(t0 + 119 * MIN);
  assert.equal(env.events(a, 'stuck').length, 0, 'no "gate queued" for a parked agent: it has its own row');
  await env.reconcile(t0 + 120 * MIN);
  assert.match(env.events(a, 'stuck')[0].text, /parked awaiting its gate \(queued\) for 120 min/);

  // Unparking, held by the slot another worker has.
  const b = await env.spawn('two');
  env.set(a, { state: 'queued', unpark: 'mail arrived' });
  env.db.prepare("UPDATE tests SET state = 'done', report = ? WHERE id = ?").run(JSON.stringify({ status: 'cancelled' }), t.id);
  const t1 = Date.now();
  await env.reconcile(t1);
  assert.equal(env.row(a).state, 'queued');
  await env.reconcile(t1 + 30 * MIN);
  assert.match(env.events(a, 'stuck').at(-1).text, new RegExp(`unparking \\(mail arrived\\) for 30 min; waiting for a free claude slot \\(hl-w1 busy: ${b}\\)`));

  // Paused: exempt from every budget, and its flags clear.
  await env.core.call('pause', { agent: a });
  await env.reconcile(t1 + 31 * MIN);
  assert.equal(env.row(a).stuck, null);
  await env.core.call('pause', { agent: b });
  await env.reconcile(t1 + 500 * MIN);
  assert.equal(env.events(b, 'stuck').length, 0);
});

test('[stuck] reaches the delegator through wait', async () => {
  const env = await setup();
  const a = await env.spawn('one');
  env.unclone(a);
  env.set(a, { base: '' });
  await env.core.call('wait', { delegator: env.d, timeout: 0, all: true }); // drain the spawn's events
  const waiting = env.core.call('wait', { delegator: env.d, timeout: 5 });
  await env.reconcile();
  const { events } = await waiting;
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'stuck');
  assert.match(events[0].text, new RegExp(`^${a} stuck: no base recorded`));
});

test('[report-failed]: a refused or failing report reaches the delegator once per error, the worker still gets it', async () => {
  const env = await setup();
  const a = await env.spawn('one');
  env.failPush('Permission to gitgiant/demo.git denied');
  await assert.rejects(env.core.call('report', { text: 'done' }, env.who(a)), /Permission .* denied/);
  await assert.rejects(env.core.call('report', { text: 'done' }, env.who(a)), /Permission .* denied/);
  let ev = env.events(a, 'report-failed');
  assert.equal(ev.length, 1);
  assert.match(ev[0].text, new RegExp(`^${a}: git push: remote: Permission to gitgiant/demo\\.git denied`));

  env.failPush('unable to access github.com');
  await assert.rejects(env.core.call('report', { text: 'done' }, env.who(a)));
  assert.equal(env.events(a, 'report-failed').length, 2, 'a new error is told');

  env.failPush(null);
  await env.core.call('report', { text: 'done' }, env.who(a));
  assert.equal(env.row(a).state, 'done');
  assert.equal(kvGet(env.db, `callfail:${a}`), null, 'the report went through: cleared');

  // Refused: an agent that isn't in a state to report.
  env.set(a, { state: 'done', container: 'none' });
  await assert.rejects(env.core.call('ask', { question: 'Which?' }, env.who(a)), /Agent is parked/);
  ev = env.events(a, 'report-failed');
  assert.equal(ev.at(-1).text, `${a}: ask: Agent is parked`);
});

test('on a satellite, [stuck] and the open causes go to the hub', async () => {
  const db = openDb(':memory:');
  const host = fakeHost();
  const sent = [];
  const clones = tempClones();
  const core = createCore({ db, host, clone: clones.clone, github, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => {}, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN',
    satellite: { queue: (id, kind, text) => sent.push({ id, kind, text }) } });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  db.prepare("UPDATE agents SET base = '' WHERE id = ?").run(id);
  clones.started(id);
  rmSync(clones.path(id), { recursive: true, force: true });
  sent.length = 0;
  await core.reconcile();
  assert.match(sent.find(s => s.kind === 'stuck').text, new RegExp(`^${id} stuck: no base recorded`));
  assert.equal(JSON.parse(JSON.parse(sent.find(s => s.kind === 'state').text).stuck)[0].cause, 'missing fields');
});

test('docker host: the worker container listing reads labels, and skips names that are not the agent\'s', async () => {
  const { dockerHost } = await import('../src/docker.mjs');
  const runs = [];
  const out = 'claude_a_1\thl-w1\thl-claude_a_1\trunning\ncodex_b_2\thl-w2\tsomething-else\texited\n\t\thl-x\trunning\n';
  const host = dockerHost({ docker: async (args) => { runs.push(args); return { stdout: out }; } });
  assert.deepEqual(await host.workerContainers(), [{ agent: 'claude_a_1', slot: 'hl-w1', name: 'hl-claude_a_1', state: 'running' }]);
  assert.deepEqual(runs[0].slice(0, 4), ['ps', '-a', '--filter', 'label=hauptling.agent']);
});

// PRD "Waiting isn't stuck": legitimate waits don't emit [stuck].
function makeReconciler(db, blockerFn) {
  const emitted = [];
  const rec = createReconciler({
    db, host: { workRoot: '/w', workerContainers: async () => [] }, log: () => {}, emit: (...e) => emitted.push(e),
    agentRow: (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id), update: () => {}, synced: () => {}, isHeld: () => false,
    busy: () => false, relaunch: async () => {}, fail: () => {}, startQueued: async () => [], clone: { presence: async () => 'missing' },
    blocker: blockerFn, heldMerge: () => null, gateOf: () => null, gatePending: () => false, delegatorRow: () => ({ gate: 1, automerge: 1 }), github: () => true,
  });
  return { emitted, rec };
}

function twoPasses(rec, base) {
  rec.reconcile(base);  // sets 'since' but budget not yet elapsed
  return rec.reconcile(base + 30 * MIN);  // budget elapsed
}

test('no [stuck] for vendor reset and local endpoint waits; real stalls still do', async () => {
  // Vendor reset wait: no [stuck].
  const db = openDb(':memory:');
  db.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, unpark, token, created_at, updated_at) VALUES ('q1', 'd1', 'claude', 'm', 'r', '', 'hl/q1', 'b', 't', 'queued', 'mail arrived', 'tok', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z')").run();
  const { emitted, rec } = makeReconciler(db, () => 'waiting for the claude plan to reset');
  const t0 = Date.now();
  await twoPasses(rec, t0);
  assert.equal(emitted.length, 0, 'no [stuck] for vendor reset wait');
  const stuckData = JSON.parse(db.prepare("SELECT stuck FROM agents WHERE id = 'q1'").get().stuck);
  assert.equal(stuckData[0].cause, 'unparking');
  assert.equal(stuckData[0].noStuck, true, 'dashboard knows this is a wait, not stuck');

  // Paused local endpoint: also no [stuck].
  const db2 = openDb(':memory:');
  db2.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, unpark, token, created_at, updated_at) VALUES ('q2', 'd1', 'claude', 'm', 'r', '', 'hl/q2', 'b', 't', 'queued', 'mail', 'tok', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z')").run();
  const { emitted: emitted2, rec: rec2 } = makeReconciler(db2, () => 'waiting for local: hl-w1 is paused');
  await twoPasses(rec2, t0);
  assert.equal(emitted2.length, 0, 'no [stuck] for local endpoint wait');
  const stuckData2 = JSON.parse(db2.prepare("SELECT stuck FROM agents WHERE id = 'q2'").get().stuck);
  assert.equal(stuckData2[0].noStuck, true);

  // Real stall (waiting for a free slot): should still emit [stuck].
  const db3 = openDb(':memory:');
  db3.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, unpark, token, created_at, updated_at) VALUES ('q3', 'd1', 'claude', 'm', 'r', '', 'hl/q3', 'b', 't', 'queued', 'mail', 'tok', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z')").run();
  const { emitted: emitted3, rec: rec3 } = makeReconciler(db3, () => 'waiting for a free claude slot (hl-w1 busy: x)');
  await twoPasses(rec3, t0);
  assert.equal(emitted3.length, 1, 'real stall still emits [stuck]');
  assert.deepEqual(emitted3[0].slice(0, 3), ['d1', 'q3', 'stuck']);
  const stuckData3 = JSON.parse(db3.prepare("SELECT stuck FROM agents WHERE id = 'q3'").get().stuck);
  assert.equal(stuckData3[0].noStuck, false);
});

test('no [stuck] for headroom/waiting for headroom and API credit waits', async () => {
  // Headroom/waiting for reserve: no [stuck].
  const db = openDb(':memory:');
  db.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, unpark, token, created_at, updated_at) VALUES ('q1', 'd1', 'claude', 'm', 'r', '', 'hl/q1', 'b', 't', 'queued', 'mail', 'tok', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z')").run();
  const { emitted, rec } = makeReconciler(db, () => 'waiting for headroom (claude in reserve)');
  const t0 = Date.now();
  await twoPasses(rec, t0);
  assert.equal(emitted.length, 0, 'no [stuck] for headroom/waiting for reserve');
  const stuckData = JSON.parse(db.prepare("SELECT stuck FROM agents WHERE id = 'q1'").get().stuck);
  assert.equal(stuckData[0].noStuck, true);

  // API credit ran out: also no [stuck].
  const db2 = openDb(':memory:');
  db2.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, unpark, token, created_at, updated_at) VALUES ('q2', 'd1', 'claude', 'm', 'r', '', 'hl/q2', 'b', 't', 'queued', 'mail', 'tok', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z')").run();
  const { emitted: emitted2, rec: rec2 } = makeReconciler(db2, () => 'waiting: claude API credit ran out');
  await twoPasses(rec2, t0);
  assert.equal(emitted2.length, 0, 'no [stuck] for API credit wait');
  const stuckData2 = JSON.parse(db2.prepare("SELECT stuck FROM agents WHERE id = 'q2'").get().stuck);
  assert.equal(stuckData2[0].noStuck, true);
});

test('no [stuck] for the real reset-wait, paused-endpoint and busy-endpoint strings; down endpoints still do', async () => {
  const cases = [
    ['waits for codex 5h reset · 1h 36m (needs ~18 pts)', false],
    ['waits for agy Gemini 5h reset · 15m', false],
    ['waiting for local: hl-w1 is paused', false],
    ['waiting for local: hl-w1 runs hl-w2-job', false],
    ['waiting for local: hl-w1 is down (ECONNREFUSED)', true],
  ];
  for (const [blocker, quiet] of cases) {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, unpark, token, created_at, updated_at) VALUES ('q1', 'd1', 'claude', 'm', 'r', '', 'hl/q1', 'b', 't', 'queued', 'mail', 'tok', '2026-11-28T10:00:00Z', '2026-11-28T10:00:00Z')").run();
    const { emitted, rec } = makeReconciler(db, () => blocker);
    await twoPasses(rec, Date.now());
    assert.equal(emitted.length, quiet ? 1 : 0, blocker);
    const row = JSON.parse(db.prepare("SELECT stuck FROM agents WHERE id = 'q1'").get().stuck)[0];
    assert.equal(row.noStuck, !quiet, blocker);
  }
});

// PRD "Stuck timer from gate start": the parked timer starts at the later of report and gate state change.
test('parked awaiting a gate: queued age does not carry into a recently running gate', async () => {
  // Gate queued long ago (160 min) but started running only 2 min ago → no [stuck].
  const db = openDb(':memory:');
  const now = Date.now();
  const gateCreatedAt = new Date(now - 160 * MIN); // 160 min ago
  const gateClaimedAt = new Date(now - 2 * MIN); // 2 min ago
  db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, sha, dir, container, token, created_at, updated_at) VALUES ('p1', 'd1', 'claude', 'm', 'r', 'main', 'hl/p1', 'b', 't', 'done', 'abc123', '/hl/work/p1', 'none', 'tok', ?, ?)`).run(new Date(now - 180 * MIN).toISOString(), new Date(now - 180 * MIN).toISOString());

  const gateOf = (id, sha) => (id === 'p1' && sha === 'abc123') ? { state: 'running', created_at: gateCreatedAt.toISOString(), claimed_at: gateClaimedAt.toISOString(), id: 'g1' } : null;
  const emitted = [];
  const rec = createReconciler({
    db, host: { workRoot: '/w', workerContainers: async () => [] }, log: () => {}, emit: (...e) => emitted.push(e),
    agentRow: (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id), update: () => {}, synced: () => {}, isHeld: () => false,
    busy: () => false, relaunch: async () => {}, fail: () => {}, startQueued: async () => [],
    blocker: () => null, heldMerge: () => null, gateOf, gatePending: () => true, delegatorRow: () => ({ gate: 1, automerge: 1 }),
    github: () => true, clone: { presence: async () => 'missing' },
  });
  await rec.reconcile(now);
  const r2 = await rec.reconcile(now + 16 * MIN); // 120 min budget + 16 min; should NOT emit because claimed_at is recent
  for (const x of r2.relaunched) await x.run();
  assert.equal(emitted.length, 0, 'no [stuck]: running gate started only 2 min ago');
});

test('parked awaiting a gate: gate timestamps older than the report count from the report', async () => {
  for (const state of ['queued', 'running']) {
    const db = openDb(':memory:');
    const now = Date.now();
    const reported = new Date(now - 10 * MIN).toISOString();
    const old = new Date(now - 300 * MIN).toISOString(); // past the 120 min budget on its own
    db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, sha, dir, container, token, created_at, updated_at) VALUES ('p3', 'd1', 'claude', 'm', 'r', 'main', 'hl/p3', 'b', 't', 'done', 'abc123', '/hl/work/p3', 'none', 'tok', ?, ?)`).run(old, reported);
    const gate = { id: 'g3', state, created_at: old, claimed_at: state === 'running' ? old : null, timeout_s: 86400 };
    const emitted = [];
    const rec = createReconciler({
      db, host: { workRoot: '/w', workerContainers: async () => [] }, log: () => {}, emit: (...e) => emitted.push(e),
      agentRow: (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id), update: () => {}, synced: () => {}, isHeld: () => false,
      busy: () => false, relaunch: async () => {}, fail: () => {}, startQueued: async () => [],
      blocker: () => null, heldMerge: () => null, gateOf: () => gate, gatePending: () => true, delegatorRow: () => ({ gate: 1, automerge: 1 }),
      github: () => true, clone: { presence: async () => 'missing' },
    });
    await rec.reconcile(now);
    await rec.reconcile(now + 109 * MIN); // 119 min since the report
    assert.equal(emitted.length, 0, `${state}: no [stuck] before 120 min from the report`);
    await rec.reconcile(now + 110 * MIN);
    assert.deepEqual(emitted.map(e => e[5]?.cause), ['parked awaiting a gate'], state);
  }
});

test('parked awaiting a gate: running gate past budget → [stuck]', async () => {
  // Gate started 100 min ago, budget is 120 min → [stuck] after 20+1 min. Gate running budget (45 min) not yet exceeded.
  const db = openDb(':memory:');
  const now = Date.now();
  const gateCreatedAt = new Date(now - 100 * MIN);
  const gateClaimedAt = new Date(now - 100 * MIN); // same as created_at (running for 100 min)
  db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, sha, dir, container, token, created_at, updated_at) VALUES ('p2', 'd1', 'claude', 'm', 'r', 'main', 'hl/p2', 'b', 't', 'done', 'def456', '/hl/work/p2', 'none', 'tok', ?, ?)`).run(new Date(now - 180 * MIN).toISOString(), new Date(now - 180 * MIN).toISOString());

  const gateOf = (id, sha) => (id === 'p2' && sha === 'def456') ? { state: 'running', created_at: gateCreatedAt.toISOString(), claimed_at: gateClaimedAt.toISOString(), id: 'g2' } : null;
  const emitted = [];
  const rec = createReconciler({
    db, host: { workRoot: '/w', workerContainers: async () => [] }, log: () => {}, emit: (...e) => emitted.push(e),
    agentRow: (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id), update: () => {}, synced: () => {}, isHeld: () => false,
    busy: () => false, relaunch: async () => {}, fail: () => {}, startQueued: async () => [],
    blocker: () => null, heldMerge: () => null, gateOf, gatePending: () => true, delegatorRow: () => ({ gate: 1, automerge: 1 }),
    github: () => true, clone: { presence: async () => 'missing' },
  });
  await rec.reconcile(now);
  const r2 = await rec.reconcile(now + 21 * MIN); // 120 min budget passed since claimed_at (100 + 21 = 121)
  for (const x of r2.relaunched) await x.run();
  assert.equal(emitted.length, 2, 'both [stuck] fired: parked gate past 120 min + gate running past 45 min');
  const causes = emitted.map(e => e[5]?.cause);
  assert.ok(causes.includes('parked awaiting a gate'), 'parked awaiting a gate stuck emitted');
  assert.ok(causes.includes('gate running'), 'gate running stuck emitted');
});
