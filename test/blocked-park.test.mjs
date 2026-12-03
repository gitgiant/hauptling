// Blocked workers give up their place (PRD): uncleared user/reset blocks park the worker, free slot / maxWorkers /
// max_agents and start queued work; answer/reply/mail, sign-in, or quota reset unparks ahead of new tasks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as A from '../src/agents.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { createDashboard } from '../src/dashboard.mjs';
import { tempClones, waitFor } from './clone-fixture.mjs';
import { QUIET_BUDGETS } from '../src/screens.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/screens/${name}.txt`, import.meta.url), 'utf8');
const ago = (m, base = Date.now()) => new Date(base - m * 60e3).toISOString();

function fakeHost() {
  const calls = [];
  const starts = [];
  const sessions = { saved: [], restored: [] };
  const screens = new Map();
  return {
    calls, starts, sessions, screens,
    screen: '',
    workRoot: '/hl/work',
    async run(slot, argv) {
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker(o) { starts.push(o); calls.push(['start', o.slot, o.id]); },
    async restartWorker({ id }) { calls.push(['restart', id]); return false; },
    async stopWorker(slot, id) { calls.push(['stop', slot, id]); },
    async pauseWorker(slot, id) { calls.push(['pause', slot, id]); },
    async unpauseWorker(slot, id) { calls.push(['unpause', slot, id]); },
    async tmuxType(slot, id, text) { calls.push(['type', id, text]); },
    async tmuxAlive() { return true; },
    async cliState() { return 'up'; },
    async tmuxCapture(slot, id) { return screens.has(id) ? screens.get(id) : this.screen; },
    async tmuxScreen(slot, id) { return screens.has(id) ? screens.get(id) : (this.screen || `screen of ${id}`); },
    saveSession(o) { sessions.saved.push(o); return [`${o.vendor}/${o.sessionId}.jsonl`]; },
    restoreSession(o) { sessions.restored.push(o); return [`${o.vendor}/restored.jsonl`]; },
    dropSession(id) { calls.push(['dropSession', id]); },
    attachArgv: () => [],
    async hostGit() { return 'main'; },
  };
}

async function setup({ slots = ['hl-w1'], rules = true, maxAgents = 1, vendor = 'claude', onlyVendor = false, work } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const clones = tempClones({ work });
  const models = loadModels(join(tmpdir(), 'none.json'));
  if (onlyVendor) {
    for (const [name, spec] of Object.entries(models.vendors)) if (name !== vendor) spec.enabled = false;
  }
  const core = createCore({
    db, host, clone: clones.clone, github: { gitAuthEnv: async () => ({}) },
    keys: { ...keyStore, getKey: () => null, getBudget: () => null },
    notify: () => {}, models: () => models,
    workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN', parkDelayMs: 0,
  });
  await core.call('slots.set', { slots });
  await core.call('delegator.start', { repo: 'x/y', rules, maxAgents });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const status = (id) => db.prepare('SELECT text FROM status WHERE identity = ?').get(id)?.text;
  const who = (id) => core.authenticate(row(id).token, 'ADMIN');
  const quiet = (id, m, base = Date.now()) => {
    db.prepare('UPDATE identities SET seen_at = ? WHERE identity = ?').run(ago(m, base), id);
    db.prepare('UPDATE agents SET last_activity_at = ? WHERE id = ?').run(ago(m, base), id);
  };
  const spawnOne = async (brief, v = vendor) => {
    const r = await core.call('spawn', { brief, vendor: v, mode: 'cheapest', allowTier: true });
    // A working agent is started in the background: wait until its start is recorded before the test drives it.
    if (r.state !== 'queued') await waitFor(() => host.starts.some(s => s.id === r.id), `${r.id} started`);
    return r;
  };
  return { db, host, clones, core, row, status, who, quiet, spawnOne };
}

test('login block → parked after budget + rules check → slot and max_agents freed, queued task starts; sign-in unparks ahead of new tasks with session', async () => {
  const { db, host, core, row, status, who, quiet, spawnOne } = await setup({ slots: ['hl-w1'], maxAgents: 1, rules: true });
  let stamp = 1000;
  host.signinStamp = () => stamp;

  const { id: a } = await spawnOne('first');
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'sess-a' }, who(a));
  const { id: b, state: bState } = await spawnOne('second');
  assert.equal(bState, 'queued');

  host.screens.set(a, fixture('claude-login'));
  quiet(a, 3);
  await core.watch();
  await core.watch();
  assert.equal(A.blockedRunning(row(a)), true);

  // First reconcile fires [stuck] and runs rules `unstick`; not parked yet.
  await core.reconcile();
  assert.equal(A.blockedRunning(row(a)), true, 'waits for rules action next check');
  assert.equal(row(b).state, 'queued');

  // Each round runs the next check; the rules action from the previous round finishes in the background.
  await waitFor(async () => {
    await core.watch();
    await core.reconcile();
    return A.parkedBlocked(row(a)) && row(b).state === 'working';
  }, 'a parked and b started');

  // Parked: screen + session saved, container stopped, slot/max_agents freed, b started!
  assert.equal(A.parkedBlocked(row(a)), true);
  assert.equal(A.shown(row(a)), 'parked');
  assert.equal(status(a), 'parked: login prompt');
  assert.ok(host.calls.some(c => c[0] === 'stop' && c[2] === a));
  assert.deepEqual(host.sessions.saved, [{ slot: 'hl-w1', vendor: 'claude', id: a, sessionId: 'sess-a' }]);
  assert.match(db.prepare('SELECT value FROM kv WHERE key = ?').get(`screen:${a}`).value, /Select login method/);
  assert.equal(row(b).state, 'working');
  assert.equal(row(b).slot, 'hl-w1');

  // Both waking rules escalation and [parked] with reason were emitted.
  const stuckEvs = db.prepare("SELECT text, quiet FROM events WHERE agent = ? AND kind = 'stuck' ORDER BY id").all(a);
  assert.deepEqual(stuckEvs.map(e => e.quiet), [1, 0]);
  assert.match(stuckEvs[1].text, /rules: unstick did not clear it/);
  const parkedEv = db.prepare("SELECT text FROM events WHERE agent = ? AND kind = 'parked'").get(a);
  assert.match(parkedEv.text, /parked: login prompt/);

  // Dashboard headline shows "Parked: login prompt".
  const dash = createDashboard({ db, core, queue: core.tests, host });
  const snap = await dash.snapshot();
  assert.equal(snap.agents.find(x => x.id === a).headline, 'Parked: login prompt');

  // Another new task c queues behind b; when sign-in is restored, a unparks AHEAD of c with its saved session.
  const { id: c } = await spawnOne('third');
  assert.equal(row(c).state, 'queued');

  stamp = 2000; // sign-in restored
  await core.watch();
  await waitFor(() => row(a).state === 'queued' && row(a).unpark === 'sign-in restored', 'a unparked to queued');
  assert.equal(row(a).state, 'queued');
  assert.equal(row(a).unpark, 'sign-in restored');

  // Free b's slot: a starts before c, with its saved session restored.
  host.screens.set(a, fixture('claude-working'));
  await core.call('kill', { agent: b });
  await waitFor(() => row(a).state === 'working', 'a resumed');
  assert.equal(row(a).state, 'working');
  assert.equal(row(c).state, 'queued');
  assert.equal(host.sessions.restored.length, 1);
  assert.equal(host.sessions.restored[0].id, a);
  assert.ok(host.starts.at(-1).resumeArgv?.includes('sess-a'));
});

test('unanswered ask → parked after 20 min → slot freed, queued task starts; answer/reply unparks with session', async () => {
  const { host, core, row, status, who, spawnOne } = await setup({ slots: ['hl-w1'], maxAgents: 1, rules: true });
  const { id: a } = await spawnOne('first');
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'sess-ask' }, who(a));
  const { id: b } = await spawnOne('second');
  assert.equal(row(b).state, 'queued');

  await core.call('ask', { question: 'Which DB?', choices: ['sqlite', 'postgres'] }, who(a));
  assert.equal(A.blockedRunning(row(a)), true);

  // Before 20 min budget: still running, not parked.
  await core.reconcile(Date.now() + 19 * 60e3);
  assert.equal(A.blockedRunning(row(a)), true);
  assert.equal(row(b).state, 'queued');

  // Past 20 min budget: parked, b takes the slot.
  await waitFor(async () => {
    await core.reconcile(Date.now() + 21 * 60e3);
    return A.parkedBlocked(row(a)) && row(b).state === 'working';
  }, 'a parked and b started');
  assert.equal(A.parkedBlocked(row(a)), true);
  assert.match(status(a), /^parked: question: Which DB\?/);
  assert.equal(row(b).state, 'working');

  // Kill b to free the slot, then reply to a: a unparks and resumes its saved session.
  await core.call('kill', { agent: b });
  await waitFor(() => core.freeSlots('claude').includes('hl-w1'), 'slot freed');
  await core.call('reply', { agent: a, text: 'sqlite' });
  await waitFor(() => row(a).state === 'working', 'a resumed after reply');
  assert.equal(row(a).state, 'working');
  assert.equal(host.sessions.restored.at(-1).id, a);
  assert.ok(host.starts.at(-1).resumeArgv?.includes('sess-ask'));
});

test('permission and trust prompts park after rules check; reply unparks with session', async () => {
  for (const [name, expected] of [['claude-permission', 'permission prompt'], ['claude-trust', 'trust-this-folder dialog']]) {
    const { host, core, row, status, who, quiet, spawnOne } = await setup({ slots: ['hl-w1'], maxAgents: 2, rules: true });
    const { id: a } = await spawnOne('first');
    await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: `sess-${name}` }, who(a));
    host.screens.set(a, fixture(name));
    quiet(a, 3);
    await core.watch();
    await core.watch();
    await waitFor(async () => {
      await core.watch();
      await core.reconcile();
      return A.parkedBlocked(row(a));
    }, 'a parked');
    assert.equal(A.parkedBlocked(row(a)), true, name);
    assert.equal(status(a), `parked: ${expected}`, name);
    assert.ok(core.freeSlots('claude').includes('hl-w1'), name);

    // Reply unparks it with its saved session.
    host.screens.set(a, fixture('claude-working'));
    await core.call('reply', { agent: a, text: 'go ahead' });
    await waitFor(() => row(a).state === 'working', 'a resumed after reply');
    assert.equal(row(a).state, 'working', name);
    assert.ok(host.starts.at(-1).resumeArgv?.includes(`sess-${name}`), name);
  }
});

test('quota block → parked, slot freed, reset → unparks; moves vendor only when clean', async (t) => {
  // Clean tree, 0 commits ahead: moves to another vendor immediately.
  {
    const { db, host, core, clones, row, quiet, spawnOne } = await setup({ slots: ['hl-w1'], maxAgents: 2, vendor: 'claude', work: () => false });
    const { id: a } = await spawnOne('clean task', 'claude');
    const before = row(a);
    host.screens.set(a, fixture('claude-limit'));
    quiet(a, 3);
    await waitFor(async () => {
      await core.watch();
      return db.prepare('SELECT new FROM aliases WHERE old = ?').get(a);
    }, 'alias created');
    const alias = db.prepare('SELECT new FROM aliases WHERE old = ?').get(a);
    assert.ok(alias, 'clean worker moved to another vendor');
    assert.notEqual(row(alias.new).vendor, before.vendor);
    await waitFor(() => row(alias.new).state === 'working', 'moved worker started');
    assert.equal(row(alias.new).dir, before.dir);
    assert.equal(clones.head(row(alias.new)), clones.head(before));
  }

  // Dirty tree or committed work: stays on its vendor until reset, then unparks with session.
  for (const commit of [false, true]) {
    const at = Date.parse('2026-12-03T14:00:00Z');
    t.mock.method(Date, 'now', () => at);
    const { db, host, core, clones, row, who, quiet, spawnOne } = await setup({ slots: ['hl-w1'], maxAgents: 2, vendor: 'claude', work: () => false });
    const { id: a } = await spawnOne('dirty task', 'claude');
    await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'sess-quota' }, who(a));
    const before = row(a);
    if (commit) clones.commit(before, { 'work.txt': 'committed' });
    else writeFileSync(join(clones.path(before), 'work.txt'), 'uncommitted');

    host.screens.set(a, fixture('claude-limit'));
    quiet(a, 3, at);
    await core.watch(at);
    await waitFor(() => row(a).state === 'queued', 'a re-queued');

    assert.equal(row(a).state, 'queued');
    assert.equal(row(a).vendor, 'claude');
    assert.equal(db.prepare('SELECT new FROM aliases WHERE old = ?').get(a), undefined);
    assert.ok(core.freeSlots('claude').includes('hl-w1'));

    // Reset arrives (claude-limit resets at 16:00 UTC): unparks with session.
    t.mock.method(Date, 'now', () => Date.parse('2026-12-03T16:00:01Z'));
    host.screens.set(a, fixture('claude-working'));
    await core.startQueued(before.delegator);
    await waitFor(() => row(a).state === 'working', 'a resumed at reset');
    assert.equal(row(a).state, 'working');
    assert.equal(row(a).vendor, 'claude');
    assert.ok(host.starts.at(-1).resumeArgv?.includes('sess-quota'));
  }
});

test('not parked: stalled, quiet, background work, and paused workers keep their state', async () => {
  // Stalled: rules run unstick, next check wakes delegator, NOT parked.
  {
    const { host, core, row, quiet, spawnOne } = await setup({ slots: ['hl-w1'], maxAgents: 1, rules: true });
    const { id: a } = await spawnOne('stalled');
    host.screens.set(a, fixture('claude-working'));
    const t0 = Date.now();
    quiet(a, 11, t0);
    await core.watch(t0 - 11 * 60e3);
    await waitFor(async () => {
      await core.watch(t0);
      return A.blockedRunning(row(a));
    }, 'a flagged as blocked');
    await core.reconcile(t0);
    await core.watch(t0 + 60e3);
    await core.reconcile(t0 + 60e3);
    assert.equal(A.parkedBlocked(row(a)), false, 'stalled is not parked');
    assert.ok(!host.calls.some(c => c[0] === 'stop' && c[2] === a));
  }

  // Quiet (changing screen past busy budget): NOT parked.
  {
    const { host, core, row, quiet, spawnOne } = await setup({ slots: ['hl-w1'], maxAgents: 1, rules: false });
    const { id: a } = await spawnOne('quiet');
    host.screens.set(a, 'step 1');
    quiet(a, QUIET_BUDGETS.busy + 1);
    await core.watch();
    assert.equal(A.blockedRunning(row(a)), true);
    await core.reconcile();
    assert.equal(A.parkedBlocked(row(a)), false, 'quiet is not parked');
    assert.ok(!host.calls.some(c => c[0] === 'stop' && c[2] === a));
  }

  // Background work: NOT parked.
  {
    const { db, host, core, row, quiet, spawnOne } = await setup({ slots: ['hl-w1'], maxAgents: 1, rules: false });
    const { id: a } = await spawnOne('bg');
    db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(a);
    host.screens.set(a, fixture('claude-shells'));
    quiet(a, QUIET_BUDGETS.background + 1);
    await core.watch();
    assert.equal(A.blockedRunning(row(a)), true);
    await core.reconcile();
    assert.equal(A.parkedBlocked(row(a)), false, 'background work is not parked');
    assert.ok(!host.calls.some(c => c[0] === 'stop' && c[2] === a));
  }

  // Paused worker blocked on a login prompt: NOT parked by reconcile.
  {
    const { host, core, row, quiet, spawnOne } = await setup({ slots: ['hl-w1'], maxAgents: 2, rules: false });
    const { id: a } = await spawnOne('paused');
    host.screens.set(a, fixture('claude-login'));
    quiet(a, 3);
    await core.watch();
    await core.watch();
    await core.call('pause', { agent: a });
    await core.reconcile();
    assert.equal(A.frozen(row(a)), true, 'paused worker stays frozen');
    assert.ok(!host.calls.some(c => c[0] === 'stop' && c[2] === a));
  }
});
