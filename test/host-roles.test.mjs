import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createHub } from '../src/hub.mjs';
import { createRoleTracker, decideRole, endpointLoadOn, IDLE_MS, ROLE_PINS } from '../src/host-roles.mjs';

const MIN = 60e3;

test('decideRole: a busy local model is local; agents still running there make it mixed', () => {
  assert.equal(decideRole({ loaded: true, busy: true, agentsLive: 0, now: 0 }), 'local');
  assert.equal(decideRole({ loaded: true, busy: true, agentsLive: 2, now: 0 }), 'mixed');
});

test('decideRole: idle for 10 min after local work ends, then agents', () => {
  const lastBusyEnd = 1000;
  assert.equal(decideRole({ loaded: true, busy: false, agentsLive: 0, lastBusyEnd, now: 1000 + 9 * MIN }), 'idle');
  assert.equal(decideRole({ loaded: true, busy: false, agentsLive: 0, lastBusyEnd, now: 1000 + IDLE_MS }), 'agents');
});

test('decideRole: a host with no local model, or that was never busy, takes agents', () => {
  assert.equal(decideRole({ loaded: false, busy: false, agentsLive: 0, now: 0 }), 'agents');
  assert.equal(decideRole({ loaded: true, busy: false, agentsLive: 0, lastBusyEnd: null, now: 0 }), 'agents');
});

test('decideRole: a pin overrides what is observed; paused is off', () => {
  assert.equal(decideRole({ pin: 'agents', loaded: true, busy: true, agentsLive: 3, now: 0 }), 'agents');
  assert.equal(decideRole({ pin: 'local', loaded: false, busy: false, agentsLive: 0, now: 0 }), 'local');
  assert.equal(decideRole({ pin: 'auto', loaded: true, busy: true, agentsLive: 0, now: 0 }), 'local');
  assert.equal(decideRole({ paused: true, pin: 'agents', loaded: false, busy: false, agentsLive: 0, now: 0 }), 'off');
  assert.deepEqual(ROLE_PINS, ['local', 'agents', 'mixed', 'auto', 'off']);
});

test('tracker: busy local → local; local work returns with agents → mixed; agents finish → local', () => {
  let t = 0;
  const tr = createRoleTracker({ clock: () => t });
  assert.equal(tr.observe('h', { loaded: true, busy: false }).changed, false); // first observation: no change reported
  const busy = tr.observe('h', { loaded: true, busy: true, agentsLive: 0 });
  assert.deepEqual([busy.role, busy.from, busy.changed], ['local', 'agents', true]);
  assert.equal(tr.observe('h', { loaded: true, busy: true, agentsLive: 1 }).role, 'mixed');
  assert.equal(tr.observe('h', { loaded: true, busy: true, agentsLive: 0 }).role, 'local');
  assert.equal(tr.get('h'), 'local');
});

test('tracker: 10 min idle → agents (idle first), and local work returning stops new agents again', () => {
  let t = 0;
  const tr = createRoleTracker({ clock: () => t });
  tr.observe('h', { loaded: true, busy: true });
  t = 5 * MIN;
  assert.equal(tr.observe('h', { loaded: true, busy: false }).role, 'idle');
  t = 5 * MIN + IDLE_MS;
  const r = tr.observe('h', { loaded: true, busy: false });
  assert.deepEqual([r.role, r.from, r.changed], ['agents', 'idle', true]);
  t += MIN;
  assert.equal(tr.observe('h', { loaded: true, busy: true, agentsLive: 0 }).role, 'local');
});

test('tracker: a pin changes the role at once and off reports paused', () => {
  const tr = createRoleTracker({ clock: () => 0 });
  tr.observe('h', { loaded: true, busy: false });
  assert.equal(tr.observe('h', { pin: 'mixed', loaded: true, busy: false }).role, 'mixed');
  assert.equal(tr.observe('h', { pin: null, paused: true, loaded: true, busy: false }).role, 'off');
  assert.equal(tr.observe('h', { pin: null, loaded: true, busy: false }).role, 'agents');
});

test('hub: a role pin is stored on the host row and listed; unknown host is refused', () => {
  const db = openDb(':memory:');
  const hub = createHub({ db, emit: () => {} });
  db.prepare('INSERT INTO hosts (name, key_hash, created_at, online) VALUES (?, ?, ?, ?)').run('desk', 'k', '2026-12-03T00:00:00Z', 1);
  assert.deepEqual(hub.setRolePin({ host: 'Desk', pin: 'agents' }), { host: 'desk', pin: 'agents' });
  assert.equal(hub.list().find(h => h.name === 'desk').rolePin, 'agents');
  hub.setRolePin({ host: 'desk', pin: null });
  assert.equal(hub.list().find(h => h.name === 'desk').rolePin, null);
  assert.throws(() => hub.setRolePin({ host: 'ghost', pin: 'local' }), /No satellite ghost/);
});

test('satellite role: off is the pause; a pin resumes a paused host; auto clears the pin', async () => {
  const { createCore } = await import('../src/core.mjs');
  const { staticSettings } = await import('../src/settings.mjs');
  const { loadModels } = await import('../src/models.mjs');
  const { tempClones } = await import('./clone-fixture.mjs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const db = openDb(':memory:');
  let core;
  const hub = createHub({ db, emit: (...a) => core.emit(...a) });
  db.prepare('INSERT INTO hosts (name, key_hash, created_at, online) VALUES (?, ?, ?, ?)').run('desk', 'k', '2026-12-03T00:00:00Z', 1);
  core = createCore({ db, host: null, settings: staticSettings(), clone: tempClones().clone, github: null, hub, keys: { getKey: () => null, getBudget: () => null }, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://127.0.0.1:1', runnerToken: 'RUN' });
  assert.equal((await core.call('satellite.role', { host: 'desk', role: 'local' })).role, 'local');
  assert.equal(hub.list().find(h => h.name === 'desk').rolePin, 'local');
  const off = await core.call('satellite.role', { host: 'desk', role: 'off' });
  assert.deepEqual([off.role, hub.isPaused('desk')], ['off', true]);
  assert.equal((await core.call('satellite.role', { host: 'desk', role: 'agents' })).role, 'agents');
  assert.equal(hub.isPaused('desk'), false);
  await core.call('satellite.role', { host: 'desk', role: 'auto' });
  assert.equal(hub.list().find(h => h.name === 'desk').rolePin, null);
  await assert.rejects(core.call('satellite.role', { host: 'desk', role: 'loud' }), /role takes/);
});

test('endpointLoadOn: an endpoint counts for the host its URL names; hub also takes loopback', async () => {
  const { endpointLoadOn } = await import('../src/host-roles.mjs');
  const eps = [
    { url: 'http://desktop:9931', busy: true, models: [{ id: 'q', loaded: true }] },
    { url: 'http://127.0.0.1:9932', busy: false, models: [{ id: 'r', loaded: true }] },
    { url: 'http://old:9931', busy: false, models: [{ id: 's', loaded: false }] },
    { url: 'not a url' },
  ];
  // An in-flight request alone (a decision call) is not work: only a holding worker makes the endpoint busy.
  assert.deepEqual(endpointLoadOn('desktop', eps), { busy: false, loaded: true });
  assert.deepEqual(endpointLoadOn('old', eps), { busy: false, loaded: false });
  assert.deepEqual(endpointLoadOn('hub', eps), { busy: false, loaded: false });
  assert.deepEqual(endpointLoadOn('hub', eps, { isHub: true }), { busy: false, loaded: true });
  assert.deepEqual(endpointLoadOn('desktop', []), { busy: false, loaded: false });
});

test('endpointLoadOn: a live worker holding the endpoint is busy between requests', () => {
  const eps = [{ name: 'desktop', url: 'http://desktop:9931', busy: false, models: [{ id: 'q', loaded: true }] }];
  assert.deepEqual(endpointLoadOn('desktop', eps), { busy: false, loaded: true });
  assert.deepEqual(endpointLoadOn('desktop', eps, { holding: new Set(['desktop']) }), { busy: true, loaded: true });
  assert.deepEqual(endpointLoadOn('desktop', eps, { holding: new Set(['other']) }), { busy: false, loaded: true });
});

test('roles: a worker holding its endpoint stays local between calls; once it ends, idle 10 min, then agents', () => {
  let t = 0;
  const tr = createRoleTracker({ clock: () => t });
  const eps = [{ name: 'hub', url: 'http://127.0.0.1:9931', busy: false, models: [{ id: 'q', loaded: true }] }];
  const observe = (holding) => {
    const { busy, loaded } = endpointLoadOn('hub', eps, { isHub: true, holding: new Set(holding) });
    return tr.observe('hub', { loaded, busy, agentsLive: 0 });
  };
  assert.equal(observe(['hub']).role, 'local');
  t = MIN; assert.equal(observe(['hub']).role, 'local'); // idle between requests: still local
  t = 5 * MIN; assert.equal(observe([]).role, 'idle'); // worker ended
  t = 5 * MIN + IDLE_MS - 1; assert.equal(observe([]).role, 'idle');
  t = 5 * MIN + IDLE_MS; const r = observe([]);
  assert.deepEqual([r.role, r.from, r.changed], ['agents', 'idle', true]);
});
