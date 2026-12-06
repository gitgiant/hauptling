import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { loadModels } from '../src/models.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as keyStore from '../src/keys.mjs';
import { tempClones } from './clone-fixture.mjs';
import { fakeHost, fakeGithub } from './goal-fakes.mjs';

/** PRD "Rule limits per agent": a killed (or otherwise ended) agent gets no rule action. */

const iso = () => new Date().toISOString();

async function setup() {
  const db = openDb(':memory:');
  const core = createCore({
    db, host: fakeHost(), settings: staticSettings(), clone: tempClones().clone, github: fakeGithub(),
    keys: { ...keyStore, getKey: () => null, getBudget: () => null },
    models: () => loadModels(join(tmpdir(), 'none.json')), saveVendor: () => {},
    workerUrl: 'http://127.0.0.1:47800', runnerToken: 'RUN',
  });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const add = (id, state, host = 'hub') => db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, host, token, created_at, updated_at)
    VALUES (?, ?, 'claude', 'haiku-5-5', 'gitgiant/demo', 'main', ?, 'brief', 't', ?, ?, ?, ?, ?)`).run(id, d, `hl/${id}`, state, host, `tok-${id}`, iso(), iso());
  const count = () => db.prepare('SELECT COUNT(*) n FROM agents').get().n;
  const startFailed = (id) => core.emit(d, id, 'failed', `${id} failed: start stuck`, iso(), { cause: 'start-stuck' });
  return { db, core, d, add, count, startFailed };
}

test('a [failed] start error for an already-killed agent spawns nothing and is quiet', async (t) => {
  const { core, d, add, count, startFailed } = await setup();
  add('k1', 'killed');
  let woke = 0;
  core.bus.on(`ev:${d}`, () => { woke++; });
  assert.equal(startFailed('k1'), null);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(count(), 1, 'no respawn');
  assert.equal(woke, 0, 'quiet');
});

test('an agent killed during a delayed rule is not restarted', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  const { db, core, d, add } = await setup();
  add('k2', 'failed');
  const r = core.emit(d, 'k2', 'failed', 'k2 failed: ECONNRESET', iso(), { cause: 'failed', error: 'ECONNRESET' });
  assert.equal(r?.action, 'restart');
  db.prepare("UPDATE agents SET state = 'killed' WHERE id = 'k2'").run();
  mock.timers.tick(60e3);
  await new Promise(r2 => setImmediate(r2));
  const failedAction = db.prepare("SELECT COUNT(*) n FROM events WHERE agent = 'k2' AND data LIKE '%ruleFailed%'").get().n;
  assert.equal(failedAction, 0, 'the restart did not run');
  assert.equal(db.prepare("SELECT state FROM agents WHERE id = 'k2'").get().state, 'killed');
});

test('a [failed] arriving before the kill row update (kill command pending on the satellite) spawns nothing', async () => {
  const { db, core, add, count, startFailed } = await setup();
  add('k3', 'failed', 'old');
  db.prepare("INSERT INTO commands (host, type, body, created_at) VALUES ('old', 'kill', ?, ?)").run(JSON.stringify({ agent: 'k3' }), iso());
  assert.equal(startFailed('k3'), null);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(count(), 1, 'no respawn');
});

test('a normal hung-start [failed] still respawns', async () => {
  const { core, add, count, startFailed } = await setup();
  add('n1', 'failed');
  const r = startFailed('n1');
  assert.equal(r?.action, 'restart');
  const end = Date.now() + 5000;
  while (count() < 2 && Date.now() < end) await new Promise(r2 => setTimeout(r2, 20));
  assert.equal(count(), 2, 'a fresh agent was spawned (failed before its clone)');
});

test('non-failure waking events like [dep-lost] on a killed agent still wake the delegator', async () => {
  const { core, d, add } = await setup();
  add('k4', 'killed');
  let woke = 0;
  core.bus.on(`ev:${d}`, () => { woke++; });
  core.emit(d, 'k4', 'dep-lost', 'k4 (plan p1, task a) killed; held: b', iso(), { plan: 'p1', task: 'a', state: 'killed', held: [] });
  assert.equal(woke, 1, 'dep-lost wakes the delegator');
});
