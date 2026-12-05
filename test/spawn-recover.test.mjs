// PRD "Starts never stay stuck": recovery on broker start, the start watchdog, proof of life, restart/kill mid-start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { startLimit } from '../src/core.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { settle, tempClones, waitFor } from './clone-fixture.mjs';

/**
 * Fake worker host. `containers`: agent id → { cli } (up | none | dead); the clones are real (test/clone-fixture.mjs).
 * `hold()` makes the next startWorker hang at a step until the returned function is called.
 */
function fakeHost() {
  const calls = [];
  const containers = new Map();
  let held = null;
  return {
    calls, containers, workRoot: '/hl/work',
    hold(step = 'starting container') {
      let release;
      const done = new Promise(r => { release = r; });
      held = { step, done };
      return release;
    },
    async run(slot, argv) {
      calls.push(argv.join(' '));
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker(o) {
      calls.push(`start ${o.id}`);
      const pause = held;
      held = null;
      const at = async step => {
        o.onStep(step);
        if (pause?.step === step) await pause.done;
      };
      this.containers.set(o.id, { cli: 'none' });
      await at('starting container');
      await at('preparing CodeGraph');
      await at(`launching ${o.vendor} CLI`);
      const c = this.containers.get(o.id);
      if (c) c.cli = 'up';
      await at('sending brief');
    },
    async restartWorker(o) {
      calls.push(`restartWorker ${o.id}`);
      const c = this.containers.get(o.id);
      if (!c) return false;
      c.cli = 'up';
      return true;
    },
    async stopWorker(slot, id) { calls.push(`stop ${id}`); this.containers.delete(id); },
    async cliState(slot, id) { return this.containers.get(id)?.cli ?? 'missing'; },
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
function broker(db, host, clones) {
  return createCore({ db, host, clone: clones.clone, github, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => {}, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
}

/** A broker that dies mid-launch: the agent's row stays `spawning`; a new core on the same db plays the restarted broker. */
async function cutShort({ max = 1, step = 'starting container' } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const clones = tempClones();
  const old = broker(db, host, clones);
  await old.call('delegator.start', { repo: 'gitgiant/demo', max });
  const release = host.hold(step);
  const { id } = await old.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const row = (x = id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(x);
  assert.equal(row().state, 'spawning');
  assert.equal(row().step, step);
  host.calls.length = 0;
  clones.log.length = 0;
  const events = (x = id) => db.prepare('SELECT kind, text FROM events WHERE agent = ?').all(x);
  /** How many times the clone was made since the cut. */
  const made = () => clones.log.filter(([k]) => k === 'make').length;
  return { db, host, clones, id, row, events, made, old, release, fresh: () => broker(db, host, clones) };
}

test('broker restart: container and CLI up → adopted as working, no second container, no event', async () => {
  const env = await cutShort();
  env.host.containers.get(env.id).cli = 'up';
  const core = env.fresh();
  const r = await core.recover();
  assert.deepEqual(r.starts, [{ adopted: env.id, state: 'working' }]);
  assert.equal(env.row().state, 'working');
  assert.equal(env.row().step, null);
  assert.equal(env.row().base, 'main');
  assert.ok(env.row().usage_start);
  assert.deepEqual(env.host.calls.filter(c => /^(start|restartWorker|stop) /.test(c)), []);
  assert.deepEqual(env.events(), []);
});

test('broker restart: container without CLI → the launch continues (CLI started in it), clone reused', async () => {
  const env = await cutShort();
  env.db.prepare("UPDATE agents SET step = 'launching claude CLI' WHERE id = ?").run(env.id);
  const core = env.fresh();
  const r = await core.recover();
  assert.equal(r.starts[0].cli, 'none');
  await r.starts[0].run;
  assert.equal(env.row().state, 'working');
  assert.deepEqual(env.host.calls.filter(c => /^(start|restartWorker) /.test(c)), [`restartWorker ${env.id}`]);
  assert.equal(env.made(), 0, 'clone reused');
  assert.equal(env.host.containers.size, 1);
  assert.equal(env.host.containers.get(env.id).cli, 'up');
});

test('broker restart: no container → relaunched on the slot it holds, clone reused; no slot recorded → failed', async () => {
  const env = await cutShort();
  env.host.containers.clear();
  const slot = env.row().slot;
  const core = env.fresh();
  const r = await core.recover();
  assert.equal(r.starts[0].cli, 'missing');
  await r.starts[0].run;
  assert.equal(env.row().state, 'working');
  assert.equal(env.row().slot, slot);
  assert.deepEqual(env.host.calls.filter(c => /^(start|restartWorker) /.test(c)), [`start ${env.id}`]);
  assert.equal(env.made(), 0, 'clone reused');
  assert.equal(env.host.containers.size, 1);

  env.db.prepare("UPDATE agents SET state = 'spawning', slot = NULL WHERE id = ?").run(env.id);
  const again = await env.fresh().recover();
  assert.deepEqual(again.starts, [{ failed: env.id }]);
  assert.equal(env.row().state, 'failed');
  assert.match(env.events().at(-1).text, /can't be continued: no slot recorded/);
});

test('broker restart: cut short while cloning → cloned again', async () => {
  const env = await cutShort();
  env.host.containers.clear();
  env.db.prepare("UPDATE agents SET step = 'cloning' WHERE id = ?").run(env.id);
  const r = await env.fresh().recover();
  await r.starts[0].run;
  assert.equal(env.row().state, 'working');
  assert.equal(env.made(), 1);
  assert.ok(env.clones.exists(env.id));
});

test('broker restart: an unparking agent resumes its unpark; with its CLI up it is adopted', async () => {
  const env = await cutShort();
  env.host.containers.clear();
  env.db.prepare("UPDATE agents SET unpark = 'mail arrived', report = 'done before' WHERE id = ?").run(env.id);
  const r = await env.fresh().recover();
  await r.starts[0].run;
  assert.equal(env.row().state, 'working');
  assert.equal(env.row().unpark, null);
  assert.equal(env.events().at(-1).kind, 'unparked');
  assert.deepEqual(env.host.calls.filter(c => /^start /.test(c)), [`start ${env.id}`]);
  assert.equal(env.made(), 0, 'clone reused');

  env.db.prepare("UPDATE agents SET state = 'spawning', unpark = 'mail arrived' WHERE id = ?").run(env.id);
  const n = env.events().length;
  const again = await env.fresh().recover();
  assert.equal(again.starts[0].adopted, env.id);
  assert.equal(env.row().unpark, null);
  assert.equal(env.events().length, n);
});

test('proof of life: a report from an agent recorded as spawning is accepted', async () => {
  const env = await cutShort();
  const core = env.fresh();
  const who = core.authenticate(env.row().token, 'ADMIN');
  env.db.prepare("UPDATE agents SET step = 'launching claude CLI' WHERE id = ?").run(env.id);
  env.host.containers.get(env.id).cli = 'up';
  await core.call('hook', { vendor: 'claude', event: 'PostToolUse', sessionId: 's1' }, who);
  assert.equal(env.row().state, 'working');
  assert.equal(env.row().base, 'main');
  env.db.prepare("UPDATE agents SET state = 'spawning', step = 'sending brief' WHERE id = ?").run(env.id);
  const r = await core.call('report', { text: 'did it' }, who);
  assert.ok(r);
  assert.equal(env.row().state, 'done');
});

test('proof of life: the CodeGraph shell guard leaves the start in progress', async () => {
  const env = await cutShort({ step: 'preparing CodeGraph' });
  const core = env.old;
  const who = core.authenticate(env.row().token, 'ADMIN');
  await core.call('hook', { vendor: 'guard', event: 'GuardCommand' }, who);
  assert.equal(env.row().state, 'spawning');
  assert.equal(env.row().step, 'preparing CodeGraph');
  await core.watch();
  assert.equal(env.row().state, 'spawning');
  assert.equal(env.host.containers.get(env.id).cli, 'none');

  env.db.prepare("UPDATE agents SET step = 'launching claude CLI' WHERE id = ?").run(env.id);
  await core.call('hook', { vendor: 'guard', event: 'GuardCommand' }, who);
  assert.equal(env.row().state, 'spawning', 'the launching step can precede the tmux pane');

  env.release();
  await waitFor(() => env.row().state === 'working', 'the worker to finish starting');
});

test('watchdog: a tracked start owns its container even after a worker call promotes it', async () => {
  const { id, row, host, old: core, release } = await cutShort({ step: 'sending brief' });
  const who = core.authenticate(row().token, 'ADMIN');
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'session' }, who);
  assert.equal(row().state, 'working');
  host.containers.get(id).cli = 'none';
  await core.watch();
  assert.equal(row().state, 'working');
  assert.ok(!host.calls.includes(`stop ${id}`));
  host.containers.get(id).cli = 'up';
  release();
});

test('watchdog: a start past its step limit fails with "stuck at …", frees the slot, and a late finish removes its container', async () => {
  const db = openDb(':memory:');
  const host = fakeHost();
  const core = broker(db, host, tempClones());
  await core.call('delegator.start', { repo: 'gitgiant/demo', max: 1, rules: false });
  const release = host.hold();
  const { id } = await core.call('spawn', { brief: 'task one', vendor: 'claude', mode: 'cheapest' });
  const { id: next } = await core.call('spawn', { brief: 'task two', vendor: 'claude', mode: 'cheapest' });
  const row = (x) => db.prepare('SELECT * FROM agents WHERE id = ?').get(x);
  await waitFor(() => row(id).step === 'starting container', 'the first worker to reach the held start step');
  assert.equal(row(next).state, 'queued');
  await assert.rejects(core.call('restart', { agent: id }), /is starting: starting container/);

  const stepAt = Date.parse(row(id).step_at);
  await core.watch(stepAt + (startLimit('starting container') - 1) * 60e3);
  assert.equal(row(id).state, 'spawning');
  await core.watch(stepAt + 26 * 60e3);
  assert.equal(row(id).state, 'failed');
  assert.equal(row(id).step_error, 'stuck at starting container for 26 min');
  const ev = db.prepare("SELECT text FROM events WHERE agent = ? AND kind = 'failed'").all(id);
  assert.equal(ev.length, 1);
  assert.match(ev[0].text, /stuck at starting container for 26 min.*hauptling restart/);
  assert.ok(host.calls.includes(`stop ${id}`));
  await settle();
  assert.notEqual(row(next).state, 'queued', 'the freed slot goes to the next queued agent');

  release(); // the hung launch finishes after all
  await settle();
  assert.equal(row(id).state, 'failed');
  assert.equal(host.containers.has(id), false);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE agent = ? AND kind = 'failed'").get(id).n, 1);
});

test('watchdog: a worker in working with no CLI at all fails with an event; one whose CLI quit is exited', async () => {
  const db = openDb(':memory:');
  const host = fakeHost();
  const core = broker(db, host, tempClones());
  await core.call('delegator.start', { repo: 'gitgiant/demo', max: 2 });
  const { id } = await core.call('spawn', { brief: 'task one', vendor: 'claude', mode: 'cheapest' });
  const { id: other } = await core.call('spawn', { brief: 'task two', vendor: 'claude', mode: 'cheapest' });
  const row = (x) => db.prepare('SELECT * FROM agents WHERE id = ?').get(x);
  await Promise.all([id, other].map(x => waitFor(() => row(x).state === 'working', `${x} to be working`)));
  const { seen_at } = db.prepare('SELECT seen_at FROM identities WHERE identity = ?').get(id);
  const seenAt = Date.parse(seen_at);
  db.prepare("UPDATE agents SET idle = 1 WHERE id = ?").run(id);
  host.containers.delete(id);
  host.containers.get(other).cli = 'dead';
  await core.watch(seenAt + 3 * 60e3);
  assert.equal(row(id).state, 'failed');
  const reason = 'stuck in working with no claude CLI (no container) for 3 min';
  assert.equal(row(id).step_error, reason);
  const failures = () => db.prepare("SELECT text FROM events WHERE agent = ? AND kind = 'failed'").all(id);
  assert.ok(failures()[0].text.includes(reason));
  assert.equal(row(other).state, 'exited');
  await core.watch(seenAt + 4 * 60e3);
  assert.equal(failures().length, 1);
});

test('restart on a stuck spawn re-runs recovery; kill mid-start removes the container and clone', async () => {
  const env = await cutShort();
  env.host.containers.get(env.id).cli = 'up';
  const core = env.fresh();
  const r = await core.call('restart', { agent: env.id });
  assert.deepEqual(r, { restarted: env.id, state: 'working', adopted: true });

  const env2 = await cutShort();
  env2.host.containers.clear();
  const r2 = await env2.fresh().call('restart', { agent: env2.id });
  assert.equal(r2.state, 'working');
  assert.ok(env2.host.calls.includes(`start ${env2.id}`));

  // Kill while this broker is still launching it: container and clone go, and the launch cleans up after itself.
  const db = openDb(':memory:');
  const host = fakeHost();
  const clones = tempClones();
  const live = broker(db, host, clones);
  await live.call('delegator.start', { repo: 'gitgiant/demo', max: 1 });
  const release = host.hold();
  const { id } = await live.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const dir = db.prepare('SELECT dir FROM agents WHERE id = ?').get(id).dir;
  await live.call('kill', { agent: id });
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(id).state, 'killed');
  assert.equal(host.containers.has(id), false);
  assert.ok(clones.log.some(([k, who]) => k === 'remove' && who === id), 'its clone removed');
  assert.equal(clones.exists(dir), false);
  release();
  await settle();
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(id).state, 'killed');
  assert.equal(host.containers.has(id), false);
});

test('broker restart at the cloning step: the half-made clone is discarded and cloned again (once), the start goes on', async () => {
  const env = await cutShort();
  env.db.prepare("UPDATE agents SET step = 'cloning' WHERE id = ?").run(env.id);
  const dir = env.clones.path(env.row().dir);
  env.clones.started(env.id); // the fixture's pending work commit would land in the half-made clone otherwise
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, '.git'), { recursive: true }); // what the cut-short clone left: no config
  const core = env.fresh();
  const r = await core.recover();
  await r.starts[0].run;
  assert.equal(env.made(), 1, 'cloned again from scratch');
  assert.equal(env.row().state, 'working');
  assert.equal(env.host.containers.get(env.id).cli, 'up');
});
