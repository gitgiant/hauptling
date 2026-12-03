import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, kvSet } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { staticSettings } from '../src/settings.mjs';
import { createHub } from '../src/hub.mjs';
import { joinHub, readSatellite } from '../src/satellite.mjs';
import { brokerHandler } from '../src/server.mjs';
import { createDashboard } from '../src/dashboard.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { tempClones } from './clone-fixture.mjs';

// Placement by host role: a `local` host takes no Docker agents (spawn, start-now, handover all call placements()).
const CAPS = { vendors: { claude: ['hl-w1', 'hl-w2'] }, free: { claude: 2 }, gpu: false, maxWorkers: 6, usage: [] };
const fakeHost = () => ({
  workRoot: '/work', started: [],
  planSlots: async () => new Map([['hl-w1:claude', true], ['hl-w2:claude', true]]),
  startWorker: async (slot, id) => ({ container: `c-${id}` }), stopWorker: async () => {}, unpauseWorker: async () => {},
  run: async () => ({ stdout: '' }),
});

/** A hub whose local model endpoints are `endpoints` (what `local.list()` reports). */
async function startHub(t, endpoints = []) {
  const path = join(mkdtempSync(join(tmpdir(), 'hl-role-')), 'hauptling.db');
  const db = openDb(path);
  const clones = tempClones();
  let core;
  const hub = createHub({ db, log: () => {}, emit: (...a) => core.emit(...a), pingMs: 500 });
  const local = { list: () => ({ endpoints }), setWorkers() {} };
  core = createCore({
    db, host: fakeHost(), settings: staticSettings(), clone: clones.clone, github: {}, notify: () => false,
    hub, local, parkDelayMs: 0, log: () => {},
    keys: { ...keyStore, getKey: () => null, getBudget: () => null },
    models: () => loadModels(join(tmpdir(), 'none.json')),
    workerUrl: 'http://127.0.0.1:1', runnerToken: 'RUN',
  });
  const dash = createDashboard({ db, dbPath: path, core, host: fakeHost(), hub, log: () => {} });
  const server = createServer(brokerHandler({ core, hub, dash, adminToken: 'ADMIN', log: () => {} }));
  server.requestTimeout = 0;
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { hub.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); });
  const api = async (call, args = {}) => {
    const res = await fetch(`${url}/api/${call}`, { method: 'POST', headers: { authorization: 'Bearer ADMIN', 'content-type': 'application/json' }, body: JSON.stringify(args) });
    return { status: res.status, ...(await res.json()) };
  };
  return { db, hub, core, api, url };
}

/** Joins a satellite and marks it online with capabilities (as in satellite-pause.test.mjs). */
async function joinOnlineSat(h, name) {
  const { result } = await h.api('hub.token');
  const prev = process.env.HAUPTLING_HOME;
  process.env.HAUPTLING_HOME = mkdtempSync(join(tmpdir(), `hl-${name}-`));
  let config;
  try { await joinHub(h.url, result.token, { name }); config = readSatellite(); } finally {
    if (prev === undefined) delete process.env.HAUPTLING_HOME; else process.env.HAUPTLING_HOME = prev;
  }
  const r = await fetch(`${h.url}/hub/state`, {
    method: 'POST', headers: { authorization: `Bearer ${config.key}`, 'x-hauptling-host': name, 'content-type': 'application/json' },
    body: JSON.stringify({ capabilities: CAPS }),
  });
  assert.equal(r.status, 200);
}

const claudeAgent = { id: 'claude_opus-5-5_placeme', vendor: 'claude', model: 'opus-5-5', repo: 'gitgiant/demo', gpu: 0, want_host: null, unpark: null };
/** Names of the hosts placements() would take this agent on, after the role of `sat1` is set. */
const landsOn = (h, a = claudeAgent) => h.core.placements(a, { host: null }, false).map(p => p.name);

test('role: an in-flight decision call on a satellite endpoint does not make it local; agents pin still takes agents', async (t) => {
  const h = await startHub(t, [{ name: 'desktop', url: 'http://sat1:9931', busy: true, models: [{ id: 'q', loaded: true }] }]);
  await joinOnlineSat(h, 'sat1');
  await h.api('satellite.role', { host: 'sat1', role: 'auto' });
  assert.equal((await h.api('satellite.list')).result.find(r => r.name === 'sat1').role, 'agents');
  assert.ok(landsOn(h).includes('sat1'), 'a decision call is not a worker: the satellite still takes agents');
  await h.api('satellite.role', { host: 'sat1', role: 'agents' });
  assert.ok(landsOn(h).includes('sat1'), 'agents pin takes agents');
});

test('host.roles: every host role, the hub included', async (t) => {
  const h = await startHub(t);
  await joinOnlineSat(h, 'sat1');
  const roles = (await h.api('host.roles')).result;
  assert.deepEqual(roles.map(r => r.name).sort(), ['hub', 'sat1']);
  assert.ok(roles.every(r => typeof r.role === 'string'), 'the hub has a role too, not a dash');
});

test('role mixed: local work with agents still running takes no new agents on that host', async (t) => {
  const h = await startHub(t);
  await joinOnlineSat(h, 'sat1');
  await h.api('satellite.role', { host: 'sat1', role: 'mixed' });
  assert.equal((await h.api('satellite.list')).result.find(r => r.name === 'sat1').role, 'mixed');
  assert.ok(!landsOn(h).includes('sat1'));
});

test('an in-flight decision call on a hub endpoint leaves the hub taking Docker agents', async (t) => {
  const h = await startHub(t, [{ name: 'hub-llm', url: 'http://127.0.0.1:9931', busy: true, models: [{ id: 'q', loaded: true }] }]);
  await joinOnlineSat(h, 'sat1');
  await h.api('satellite.role', { host: 'sat1', role: 'agents' });
  assert.equal(h.core.placements({ ...claudeAgent }, { host: null }, false).some(p => p.name === 'hub'), true, 'no worker holds it: the hub takes agents');
});


/** A live local worker in a hub container, holding the endpoint `endpoint` (between requests too). */
const localWorker = (h, id, endpoint) => {
  const now = new Date().toISOString();
  h.db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, container, token, created_at, updated_at, role, host)
    VALUES (?, 'd', 'local', 'q', 'gitgiant/demo', 'main', ?, 'b', 't', 'working', 'c', ?, ?, ?, 'impl', 'hub')`).run(id, `hl/${id}`, `tok_${id}`, now, now);
  kvSet(h.db, `local-worker:${id}`, JSON.stringify({ endpoint }));
};
const rolesOf = async (h) => Object.fromEntries((await h.api('host.roles')).result.map(r => [r.name, r.role]));

test('role: a local worker in a hub container on a satellite endpoint makes that satellite local, not the hub', async (t) => {
  const h = await startHub(t, [{ name: 'desktop', url: 'http://sat1:9931', busy: false, models: [{ id: 'q', loaded: true }] }]);
  await joinOnlineSat(h, 'sat1');
  localWorker(h, 'local_qwen_w1', 'desktop');
  await h.api('satellite.role', { host: 'sat1', role: 'auto' });
  const roles = await rolesOf(h);
  assert.equal(roles.sat1, 'local', 'the worker holds the satellite endpoint');
  assert.equal(roles.hub, 'agents', 'its container on the hub does not make the hub local');
  assert.ok(landsOn(h).includes('hub'), 'the hub still takes Docker agents');
});

test('role: hub-pinned role work starts on the hub while the hub is local; other Docker work waits', async (t) => {
  const h = await startHub(t, [{ name: 'hub-llm', url: 'http://127.0.0.1:9931', busy: false, models: [{ id: 'q', loaded: true }] }]);
  await joinOnlineSat(h, 'sat1');
  localWorker(h, 'local_qwen_w2', 'hub-llm');
  await h.api('satellite.role', { host: 'sat1', role: 'agents' });
  assert.equal((await rolesOf(h)).hub, 'local', 'a worker holds the hub endpoint');
  assert.ok(!landsOn(h).includes('hub'), 'an impl waits for the hub to be in role agents');
  for (const role of ['review', 'rebaser', 'plan', 'score', 'verify']) {
    assert.ok(landsOn(h, { ...claudeAgent, role, depends_on: null }).includes('hub'), `${role} runs on the hub whatever its role`);
  }
});
