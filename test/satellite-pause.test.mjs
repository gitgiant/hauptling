import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { staticSettings } from '../src/settings.mjs';
import { createHub } from '../src/hub.mjs';
import { joinHub, readSatellite } from '../src/satellite.mjs';
import { brokerHandler } from '../src/server.mjs';
import { createDashboard, dashToken } from '../src/dashboard.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { tempClones } from './clone-fixture.mjs';
import * as A from '../src/agents.mjs';

const execFileAsync = promisify(execFile);
const CAPS = {
  vendors: { claude: ['hl-w1', 'hl-w2'] },
  free: { claude: 2 },
  gpu: false,
  maxWorkers: 6,
  usage: [{ vendor: 'claude', window: '5h', used_pct: 12, resets_at: '2026-12-03T15:00:00Z', at: '2026-12-03T09:00:00Z' }],
};

function fakeHost(slots = ['hl-w1', 'hl-w2'], overrides = {}) {
  const started = [];
  return {
    workRoot: '/work',
    started,
    planSlots: async () => new Map(slots.map(s => [`${s}:claude`, true])),
    startWorker: async (slot, id) => { started.push({ slot, id }); return { container: `c-${id}` }; },
    stopWorker: async () => {},
    unpauseWorker: async () => {},
    run: async () => ({ stdout: '' }),
    runTestJob: async (job) => ({ id: job.id, sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 }),
    runHostJob: async (job) => ({ id: job.id, sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 }),
    ...overrides,
  };
}

async function startHub(t, { dbPath = null, host = fakeHost(), clones = tempClones() } = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), 'hl-pause-'));
  const path = dbPath || join(homeDir, 'hauptling.db');
  const db = openDb(path);
  const logs = [];
  const log = (m) => logs.push(m);
  let core;
  const hub = createHub({ db, log, emit: (...a) => core.emit(...a), pingMs: 500 });
  core = createCore({
    db, host, settings: staticSettings(), clone: clones.clone, github: {}, notify: () => false,
    hub, parkDelayMs: 0, log,
    keys: { ...keyStore, getKey: () => null, getBudget: () => null },
    models: () => loadModels(join(tmpdir(), 'none.json')),
    workerUrl: 'http://127.0.0.1:1', runnerToken: 'RUN',
  });
  const dash = createDashboard({ db, dbPath: path, core, host, hub, log });
  const server = createServer(brokerHandler({ core, hub, dash, adminToken: 'ADMIN', log }));
  server.requestTimeout = 0;
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  const close = () => { hub.close(); server.closeAllConnections(); return new Promise(r => server.close(r)); };
  t.after(async () => { if (server.listening) await close(); });
  const api = async (call, args = {}) => {
    const res = await fetch(`${url}/api/${call}`, {
      method: 'POST',
      headers: { authorization: 'Bearer ADMIN', 'content-type': 'application/json' },
      body: JSON.stringify(args),
    });
    return { status: res.status, ...(await res.json()) };
  };
  const dashReq = async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(`${url}${p}`, {
      method,
      headers: { cookie: `hl_dash=${dashToken(db)}`, ...(method === 'POST' ? { 'x-hauptling': '1', 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { homeDir, dbPath: path, db, hub, core, dash, url, api, dashReq, logs, close, host };
}

/** Joins a satellite row and marks it online with capabilities (no separate satellite broker needed). */
async function joinOnlineSat(h, name = 'sat1', caps = CAPS) {
  const { result } = await h.api('hub.token');
  const satHome = mkdtempSync(join(tmpdir(), `hl-${name}-`));
  const prev = process.env.HAUPTLING_HOME;
  process.env.HAUPTLING_HOME = satHome;
  let config;
  try {
    await joinHub(h.url, result.token, { name });
    config = readSatellite();
  } finally {
    if (prev === undefined) delete process.env.HAUPTLING_HOME; else process.env.HAUPTLING_HOME = prev;
  }
  const r = await fetch(`${h.url}/hub/state`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.key}`, 'x-hauptling-host': name, 'content-type': 'application/json' },
    body: JSON.stringify({ capabilities: caps }),
  });
  assert.equal(r.status, 200);
  return config;
}

function insertAgent(db, { id, delegator, host = 'sat1', state = 'working', container = 'running', paused_at = null, want_host = null, sha = 'abc1234', review_state = null, review_sha = null, review_round = 0 }) {
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, container, paused_at, want_host, sha, review_state, review_sha, review_round, token, created_at, updated_at, host)
    VALUES (?, ?, 'claude', 'opus-5-5', 'gitgiant/demo', 'main', ?, 'do work', 'work', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, delegator, `hl/${id}`, state, container, paused_at, want_host, sha, review_state, review_sha, review_round, `tok-${id}`, at, at, host);
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
}

test('satellite pause/resume: unknown host errors, idempotent, logs events, and persists across broker restart', async (t) => {
  const h = await startHub(t);
  await joinOnlineSat(h, 'sat1');
  const d = (await h.api('delegator.start', { repo: 'gitgiant/demo' })).result.id;

  // Unknown host errors
  const unkPause = await h.api('satellite.pause', { host: 'ghost' });
  assert.equal(unkPause.status, 400);
  assert.match(unkPause.error, /No satellite ghost/);
  const unkResume = await h.api('satellite.resume', { host: 'ghost' });
  assert.equal(unkResume.status, 400);
  assert.match(unkResume.error, /No satellite ghost/);

  // Pause: sets flag, logs event
  const p1 = await h.api('satellite.pause', { host: 'sat1' });
  assert.deepEqual(p1.result, { host: 'sat1', paused: true, changed: true });
  assert.equal(h.hub.acceptsWork('sat1'), false);
  const pausedEvents = h.db.prepare("SELECT * FROM events WHERE delegator = ? AND kind = 'host-paused'").all(d);
  assert.equal(pausedEvents.length, 1);
  assert.match(pausedEvents[0].text, /sat1 paused/);

  // Idempotent pause: succeeds, no duplicate event
  const p2 = await h.api('satellite.pause', { host: 'sat1' });
  assert.deepEqual(p2.result, { host: 'sat1', paused: true, changed: false });
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM events WHERE kind = 'host-paused'").get().n, 1);

  // Persists across broker restart (new hub/core over same DB file)
  const dbPath = h.dbPath;
  await h.close();
  const h2 = await startHub(t, { dbPath });
  const list = (await h2.api('satellite.list')).result;
  assert.equal(list.length, 1);
  assert.equal(list[0].paused, true);
  assert.equal(h2.hub.acceptsWork('sat1'), false);

  // Resume: clears flag, logs event, idempotent
  const r1 = await h2.api('satellite.resume', { host: 'sat1' });
  assert.deepEqual(r1.result, { host: 'sat1', paused: false, changed: true });
  assert.equal(h2.hub.acceptsWork('sat1'), true);
  assert.equal(h2.db.prepare("SELECT COUNT(*) n FROM events WHERE kind = 'host-resumed'").get().n, 1);
  const r2 = await h2.api('satellite.resume', { host: 'sat1' });
  assert.deepEqual(r2.result, { host: 'sat1', paused: false, changed: false });
  assert.equal(h2.db.prepare("SELECT COUNT(*) n FROM events WHERE kind = 'host-resumed'").get().n, 1);
});

test('spawn placement and start-now skip paused satellites; running work finishes; resume places queued work', async (t) => {
  const h = await startHub(t, { host: fakeHost(['hl-w1']) });
  await joinOnlineSat(h, 'sat1');
  const d = (await h.api('delegator.start', { repo: 'gitgiant/demo' })).result.id;

  // Running work on sat1 before pause stays untouched
  insertAgent(h.db, { id: 'claude_opus-5-5_11111', delegator: d, host: 'sat1', state: 'working', container: 'running' });
  await h.api('satellite.pause', { host: 'sat1' });
  const running = h.db.prepare('SELECT * FROM agents WHERE id = ?').get('claude_opus-5-5_11111');
  assert.equal(running.state, 'working');
  assert.equal(running.host, 'sat1');
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM commands WHERE host = 'sat1'").get().n, 0, 'nothing killed or moved');

  // Auto-placed spawn goes to hub, not paused sat1
  const auto = (await h.api('spawn', { delegator: d, repo: 'gitgiant/demo', vendor: 'claude', model: 'opus-5-5', brief: 'auto task' })).result;
  assert.equal(h.db.prepare('SELECT host FROM agents WHERE id = ?').get(auto.id).host, 'hub');
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM commands WHERE host = 'sat1' AND type = 'spawn'").get().n, 0);

  // Pinned spawn to paused sat1 stays queued on hub with blocker note
  const pinned = (await h.api('spawn', { delegator: d, repo: 'gitgiant/demo', vendor: 'claude', model: 'opus-5-5', brief: 'pinned task', host: 'sat1' })).result;
  const pinnedRow = h.db.prepare('SELECT * FROM agents WHERE id = ?').get(pinned.id);
  assert.equal(pinnedRow.host, 'hub');
  assert.equal(A.queued(pinnedRow), true);
  assert.match(h.core.blockerNote(pinnedRow), /sat1 is paused/);

  // start-now on pinned agent does not place on paused sat1
  const sn = (await h.api('start.now', { agent: pinned.id })).result;
  assert.equal(sn.started, false);
  assert.equal(h.db.prepare('SELECT host FROM agents WHERE id = ?').get(pinned.id).host, 'hub');
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM commands WHERE host = 'sat1' AND type = 'spawn'").get().n, 0);

  // Resume sat1: queued pinned agent is placed on sat1
  await h.api('satellite.resume', { host: 'sat1' });
  // Wait a tick for later('placement', startAll)
  await new Promise(r => setTimeout(r, 50));
  assert.equal(h.db.prepare('SELECT host FROM agents WHERE id = ?').get(pinned.id).host, 'sat1');
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM commands WHERE host = 'sat1' AND type = 'spawn'").get().n, 1);
});

test('gate and test placement: test.run refused on paused satellite; hub tests stay on hub', async (t) => {
  const h = await startHub(t);
  await joinOnlineSat(h, 'sat1');
  const d = (await h.api('delegator.start', { repo: 'gitgiant/demo' })).result.id;
  insertAgent(h.db, { id: 'claude_opus-5-5_22222', delegator: d, host: 'sat1', state: 'working' });
  const at = new Date().toISOString();
  h.db.prepare(`INSERT INTO tests (id, agent, requester, repo, sha, timeout_s, round, purpose, state, created_at, host)
    VALUES ('t_deadbeef', 'claude_opus-5-5_22222', 'hauptling', 'gitgiant/demo', 'abc1234', 60, 1, 'gate', 'queued', ?, 'sat1')`).run(at);

  await h.api('satellite.pause', { host: 'sat1' });

  // Running a satellite test job on a paused satellite is refused
  const res = await h.api('test.run', { id: 't_deadbeef' });
  assert.equal(res.status, 400);
  assert.match(res.error, /sat1 is paused/);
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM commands WHERE host = 'sat1' AND type = 'test-run'").get().n, 0);

  // Hub test request runs on hub, never placed on paused sat1
  const hubTest = (await h.api('test.request', { repo: 'gitgiant/demo', sha: 'abc1234' })).result;
  assert.equal(h.db.prepare('SELECT host FROM tests WHERE id = ?').get(hubTest.id).host, 'hub');
});

test('unpark/restart and rework: refused or deferred on paused satellite, running frozen resume still works', async (t) => {
  const h = await startHub(t);
  await joinOnlineSat(h, 'sat1');
  const d = (await h.api('delegator.start', { repo: 'gitgiant/demo' })).result.id;

  const parked = insertAgent(h.db, { id: 'claude_opus-5-5_aaaa1', delegator: d, host: 'sat1', state: 'done', container: 'none', sha: 'sha1111' });
  const gaveWay = insertAgent(h.db, { id: 'claude_opus-5-5_bbbb1', delegator: d, host: 'sat1', state: 'working', container: 'none', paused_at: new Date().toISOString() });
  const frozen = insertAgent(h.db, { id: 'claude_opus-5-5_cccc1', delegator: d, host: 'sat1', state: 'working', container: 'frozen', paused_at: new Date().toISOString() });
  const reviewer = insertAgent(h.db, { id: 'codex_gpt-5-4_dddd1', delegator: d, host: 'hub', state: 'working', container: 'running' });
  h.db.prepare("UPDATE agents SET role = 'review', depends_on = ? WHERE id = ?").run(parked.id, reviewer.id);
  h.db.prepare("UPDATE agents SET reviewer = ?, review_state = 'reviewing', review_sha = ?, review_round = 1 WHERE id = ?").run(reviewer.id, parked.sha, parked.id);

  await h.api('satellite.pause', { host: 'sat1' });

  // restart on paused satellite refused
  const rRestart = await h.api('restart', { agent: parked.id });
  assert.equal(rRestart.status, 400);
  assert.match(rRestart.error, /sat1 is paused: cannot restart/);

  // unpause of gave-way (unpark) on paused satellite refused
  const rUnpark = await h.api('unpause', { agent: gaveWay.id });
  assert.equal(rUnpark.status, 400);
  assert.match(rUnpark.error, /sat1 is paused: cannot unpark/);

  // reply to parked agent on paused satellite refused
  const rReply = await h.api('reply', { agent: parked.id, text: 'try again' });
  assert.equal(rReply.status, 400);
  assert.match(rReply.error, /sat1 is paused: cannot unpark/);

  // unpause of frozen (container still running) is allowed — resumes running work
  const rFrozen = await h.api('unpause', { agent: frozen.id });
  assert.equal(rFrozen.status, 200);
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM commands WHERE host = 'sat1' AND type = 'resume'").get().n, 1);

  // Rework (review requests changes) on parked agent on paused satellite: deferred, no unpark/mail command sent
  const revWho = h.core.authenticate(reviewer.token, 'ADMIN');
  await h.core.call('review.submit', { verdict: 'changes', summary: 'fix bug', findings: [{ file: 'a.mjs', line: 1, severity: 'blocking', text: 'fix bug' }] }, revWho);
  assert.equal(h.db.prepare('SELECT state, container FROM agents WHERE id = ?').get(parked.id).state, 'done');
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM commands WHERE host = 'sat1' AND type = 'mail'").get().n, 0, 'rework mail deferred while sat1 paused');
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(parked.id).n, 1, 'mail stays unread on hub');

  // Resuming sat1 flushes the deferred rework mail
  await h.api('satellite.resume', { host: 'sat1' });
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM commands WHERE host = 'sat1' AND type = 'mail'").get().n, 1, 'deferred rework mail sent on resume');
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(parked.id).n, 0);
});

test('dashboard board/usage/actions and CLI satellite pause/resume/list show paused', async (t) => {
  const h = await startHub(t);
  await joinOnlineSat(h, 'sat1');

  // Dashboard action pauses sat1
  const p = await h.dashReq('/dash/do/satellite.pause', { method: 'POST', body: { host: 'sat1' } });
  assert.equal(p.status, 200);
  assert.equal(p.json.result.paused, true);

  // Board snapshot includes paused on hosts
  const board = (await h.dashReq('/dash/board')).json;
  assert.deepEqual(board.hosts, [
    { name: 'hub', online: true, lost: false, paused: false, role: 'agents', stats: null },
    { name: 'sat1', online: true, lost: false, paused: true, role: 'off', stats: null },
  ]);

  // Usage snapshot includes paused in hosts panel; shared vendor limits carry sat1's reading without per-host rows
  const usage = (await h.dashReq('/dash/usage')).json;
  assert.equal(usage.hosts[0].name, 'sat1');
  assert.equal(usage.hosts[0].paused, true);
  const claude = usage.vendors.find(v => v.vendor === 'claude');
  assert.equal('hosts' in claude, false);
  assert.equal(claude.limits[0].host, 'sat1');

  // CLI satellite list, resume, pause against this broker
  const cli = (args) => execFileAsync(process.execPath, [join(process.cwd(), 'bin/hauptling.mjs'), ...args], {
    env: { ...process.env, HAUPTLING_BROKER: h.url, HAUPTLING_TOKEN: 'ADMIN', HAUPTLING_HOME: h.homeDir },
  });
  const listed = (await cli(['satellite', 'list'])).stdout;
  assert.match(listed, /sat1\s+paused\b/);

  const resumed = (await cli(['satellite', 'resume', 'sat1'])).stdout;
  assert.match(resumed, /sat1: resumed/);
  const listedOnline = (await cli(['satellite', 'list'])).stdout;
  assert.match(listedOnline, /sat1\s+online\b/);

  const pausedAgain = (await cli(['satellite', 'pause', 'sat1'])).stdout;
  assert.match(pausedAgain, /sat1: paused/);
});
