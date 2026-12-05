import { agentWorking } from './clone-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { createDashboard, dashToken, headline } from '../src/dashboard.mjs';
import { loadModels } from '../src/models.mjs';
import { canMergeAgent } from '../web/dashboard/facts.js';

function fakeHost() {
  return {
    calls: [],
    async run(_slot, argv) {
      this.calls.push(argv);
      return { stdout: '' };
    },
    workRoot: '/hl/work',
    async startWorker() {}, async tmuxType() {}, async stopWorker() {}, async tmuxAlive() { return true; },
    async tmuxCapture() { return '\x1b[1mhello\x1b[0m world\n'; },
    attachArgv: () => [], async hostGit() { return 'main'; },
  };
}
const gh = { gitAuthEnv: async () => ({}), fileAt: async () => '{}', prFind: async () => null, prCreate: async () => ({ url: 'u', number: 1 }), requiredChecks: async () => [], prAutoMerge: async () => {}, prMerge: async () => {}, prView: async () => ({ state: 'OPEN', statusCheckRollup: [] }) };

async function setup({ now, tailnet, modelLoader, github = gh, workerInputEnabled = () => true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-dash-'));
  const dbPath = join(dir, 'hauptling.db');
  const db = openDb(dbPath);
  const host = fakeHost();
  const core = createCore({ db, host, github, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: modelLoader || (() => loadModels(join(tmpdir(), 'none.json'))), workerUrl: 'http://w', publicUrl: 'http://127.0.0.1:47800', runnerToken: 'RUN' });
  const dash = createDashboard({ db, dbPath, core, host, workerInputEnabled, ...(now ? { now } : {}), ...(tailnet ? { tailnet } : {}) });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task brief', vendor: 'claude', mode: 'cheapest' });
  await agentWorking(db, id);
  const tok = dashToken(db);
  /** Fake request through the handler. */
  async function req(path, { method = 'GET', cookie = `hl_dash=${tok}`, headers = {}, body, addr = '127.0.0.1' } = {}) {
    const chunks = body ? [JSON.stringify(body)] : [];
    const r = { method, url: path, headers: { host: '127.0.0.1:47800', ...(cookie ? { cookie } : {}), ...headers }, socket: { localAddress: addr }, on() {}, async *[Symbol.asyncIterator]() { yield* chunks; } };
    const res = { code: 0, headers: {}, body: '', writeHead(c, h) { this.code = c; this.headers = h || {}; }, end(b) { this.body += b ?? ''; }, write(b) { this.body += b; } };
    const handled = await dash.handle(r, res, new URL(path, 'http://x'));
    let json = null;
    try { json = JSON.parse(res.body); } catch {}
    return { handled, ...res, json };
  }
  return { db, core, dash, host, id, tok, req, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('dashboard snapshot reads the model source once for many queued agents', async () => {
  let reads = 0;
  const s = await setup({ modelLoader: () => { reads++; return loadModels(join(tmpdir(), 'none.json')); } });
  try {
    for (let i = 0; i < 12; i++) await s.core.call('spawn', { brief: `queued ${i}`, vendor: 'claude', mode: 'cheapest' });
    reads = 0;
    const board = await s.req('/dash/board');
    assert.equal(board.code, 200);
    assert.equal(board.json.agents.length, 13);
    assert.equal(reads, 1);
  } finally { s.done(); }
});

test('dashboard: local endpoint writes go to the local admin; a satellite-less broker without local refuses them', async () => {
  const s = await setup();
  const r = await s.req('/dash/local/add', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { name: 'd', url: 'http://d:1', key: 'sk-fake-route-key' } });
  assert.equal(r.handled, true);
  assert.notEqual(r.code, 200);
  assert.match(r.json.error, /served by the hub/);
  assert.equal(JSON.stringify(r.json).includes('sk-fake-route-key'), false);
  assert.equal((await s.req('/dash/local/add', { method: 'POST', body: { name: 'd', url: 'http://d:1' } })).code, 403, 'needs the X-Hauptling header');
  s.done();
});

test('dashboard auth: token → cookie, no cookie → 401, docker0 → 403, other paths untouched', async () => {
  const s = await setup();
  assert.equal((await s.req('/api/agents')).handled, false);
  assert.equal((await s.req('/', { cookie: null })).code, 401);
  assert.equal((await s.req('/dash/board', { cookie: null })).code, 401);
  assert.equal((await s.req(`/?k=wrong`, { cookie: null })).code, 401);
  const signIn = await s.req(`/?k=${s.tok}`, { cookie: null });
  assert.equal(signIn.code, 302);
  assert.match(signIn.headers['set-cookie'], /^hl_dash=.+; HttpOnly; SameSite=Strict; Path=\//);
  const page = await s.req('/');
  assert.equal(page.code, 200);
  assert.match(page.body, /<title>Hauptling<\/title>/);
  assert.equal((await s.req('/web/app.js')).code, 200);
  assert.equal((await s.req('/web/../../src/core.mjs')).handled, false, 'URL parsing resolves dot segments: not a dashboard path');
  assert.equal((await s.req('/web/..%2f..%2fsrc%2fcore.mjs')).code, 404, 'encoded slashes stay literal: no path escape');
  assert.equal((await s.req('/dash/board', { addr: '172.17.0.1' })).code, 403, 'containers reach the broker on docker0');
  const rotated = dashToken(s.db, { rotate: true });
  assert.notEqual(rotated, s.tok);
  assert.equal((await s.req('/dash/board')).code, 401, 'old cookie stops working after --new-token');
  s.done();
});

test('dashboard links to a public SVG favicon and serves it at the default URL', async (t) => {
  const s = await setup();
  t.after(s.done);

  const page = await s.req('/');
  assert.equal(page.code, 200);
  const iconPath = /<link rel="icon" type="image\/svg\+xml" href="([^"]+)">/.exec(page.body)?.[1];
  assert.ok(iconPath, 'dashboard declares an SVG favicon');

  const icon = await s.req(iconPath, { cookie: null });
  assert.equal(icon.code, 200);
  assert.equal(icon.headers['content-type'], 'image/svg+xml');
  assert.match(icon.body, /^<svg\b/);
  assert.equal((await s.req(iconPath, { cookie: null, addr: '172.17.0.1' })).code, 403);
  assert.equal((await s.req('/web/app.js', { cookie: null })).code, 401);

  const fallback = await s.req('/favicon.ico', { cookie: null });
  assert.equal(fallback.code, 200);
  assert.equal(fallback.headers['content-type'], 'image/svg+xml');
  assert.equal(fallback.body, icon.body);
});

test('dashboard shows the selected local task’s live statistics and the broker filters by creation date', async (t) => {
  const s = await setup();
  t.after(s.done);
  const dir = mkdtempSync(join(tmpdir(), 'hl-local-transcript-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sid = '01a236c4-8ef8-7322-a50e-07f9274ed3b2';
  copyFileSync(new URL('./fixtures/transcripts/pi-session.jsonl', import.meta.url), join(dir, `session_${sid}.jsonl`));
  s.host.transcriptSources = () => [{ dir }];
  const url = `/dash/agent/${s.id}/local-stats`;
  assert.deepEqual((await s.req(url)).json, { line: null });
  s.db.prepare("UPDATE agents SET vendor = 'local', session_id = ?, state = 'working', created_at = ? WHERE id = ?")
    .run(sid, '2026-12-02T12:39:40.000Z', s.id);
  const { line } = (await s.req(url)).json;
  assert.match(line, /turns\/round 3 .*input tokens 600 cached \/ 5,400 uncached · peak context tokens 3,000/);
  assert.deepEqual((await s.core.call('local.stats', { since: '2026-12-02' })).tasks.map(task => task.id), [s.id]);
  assert.deepEqual((await s.core.call('local.stats', { since: '2026-12-03' })).tasks, []);
  await assert.rejects(s.core.call('local.stats', { since: 'tomorrow' }), /--since: not a date/);
  // `--since` also takes a relative span, back from now.
  s.db.prepare('UPDATE agents SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 3600e3).toISOString(), s.id);
  assert.deepEqual((await s.core.call('local.stats', { since: '30m' })).tasks, []);
  assert.deepEqual((await s.core.call('local.stats', { since: '6h' })).tasks.map(task => task.id), [s.id]);
});

test('dashboard lifecycle actions require POST and show the paused headline', async () => {
  const s = await setup();
  s.host.pauseWorker = async () => {};
  s.host.unpauseWorker = async () => {};
  s.host.restartWorker = async () => true;
  const body = { agent: s.id };
  for (const action of ['pause', 'unpause', 'restart']) {
    const path = `/dash/do/${action}`;
    assert.equal((await s.req(path)).code, 404);
    assert.equal((await s.req(path, { method: 'POST', body })).code, 403);
    assert.equal((await s.req(path, { method: 'POST', headers: { 'x-hauptling': '1' }, body })).code, 200);
    const agent = (await s.req('/dash/board')).json.agents.find(a => a.id === s.id);
    assert.equal(agent.shown, action === 'pause' ? 'paused' : 'working');
    // `state` is the one to show (the Claude mod's pause key reads it to choose pause or unpause), `lifecycle` the row's.
    assert.deepEqual([agent.state, agent.lifecycle], [action === 'pause' ? 'paused' : 'working', 'working']);
    if (action === 'pause') assert.equal(agent.headline, 'Paused by you');
  }
  s.done();
});

test('dashboard board, detail and actions', async () => {
  const s = await setup();
  const who = s.core.authenticate(s.db.prepare('SELECT token FROM agents WHERE id = ?').get(s.id).token, 'ADMIN');
  await s.core.call('ask', { question: 'Which DB?', choices: ['SQLite', 'Postgres'] }, who);
  const b = (await s.req('/dash/board')).json;
  assert.equal(b.blocked, 1);
  const a = b.agents.find(x => x.id === s.id);
  assert.equal(a.ask.question, 'Which DB?');
  assert.equal(a.token, undefined, 'no worker token on the board');
  assert.ok((await s.req(`/dash/agent/${s.id}/events`)).json.items.some(i => i.kind === 'ask'));
  // Actions need POST + X-Hauptling; cross-origin is refused.
  assert.equal((await s.req('/dash/do/answer', { method: 'POST', body: { ask: a.ask.id, choice: 0 } })).code, 403);
  assert.equal((await s.req('/dash/do/answer', { method: 'POST', headers: { 'x-hauptling': '1', origin: 'http://evil.example' }, body: { ask: a.ask.id, choice: 0 } })).code, 403);
  assert.equal((await s.req('/dash/do/spawn', { method: 'POST', headers: { 'x-hauptling': '1' }, body: {} })).code, 404, 'no spawning from the dashboard');
  const ans = await s.req('/dash/do/answer', { method: 'POST', headers: { 'x-hauptling': '1', origin: 'http://127.0.0.1:47800' }, body: { ask: a.ask.id, choice: 0 } });
  assert.equal(ans.json.result.answered, 'SQLite');
  await s.req('/dash/do/kill', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { agent: s.id } });
  assert.equal(s.db.prepare('SELECT state FROM agents WHERE id = ?').get(s.id).state, 'killed');
  const [h] = (await s.req('/dash/history?q=')).json;
  assert.deepEqual([h.id, h.shown, h.state, h.lifecycle, h.is.ended], [s.id, 'killed', 'killed', 'killed', true]);
  s.done();
});

test('dashboard board: agent includes own-share points5h and pointsWeek, not account-wide windows', async () => {
  const s = await setup();
  s.db.prepare('UPDATE agents SET usage = ?, points_5h = ?, points_week = ? WHERE id = ?')
    .run(JSON.stringify({ cost_usd: 0.5, tokens_in: 1000, tokens_out: 100 }), 7.3, 24.6, s.id);
  const b = (await s.req('/dash/board')).json;
  const a = b.agents.find(x => x.id === s.id);
  assert.equal(a.points5h, 7.3, 'points5h sent as own-share');
  assert.equal(a.pointsWeek, 24.6, 'pointsWeek sent as own-share');
  assert.ok(typeof a.spend === 'string', 'spend string still present');
  s.done();
});

test('dashboard board includes idle active delegators and drops them when ended', async (t) => {
  const s = await setup();
  t.after(s.done);
  const { id } = await s.core.call('delegator.start', { repo: 'gitgiant/docs', cli: 'codex' });
  const { created_at } = s.db.prepare('SELECT created_at FROM delegators WHERE id = ?').get(id);
  const board = async () => (await s.req('/dash/board')).json;
  const initial = await board();
  assert.ok(!initial.agents.some(a => a.delegator === id));
  const idle = { id, repo: 'gitgiant/docs', cli: 'codex', gate: true, automerge: true, review: false, review_order: 'after-gate', fix_rounds: 3, rules: true, kind: null, created_at, handoff_waiting: false, max_agents: 3, auto_max_agents: 1, effective_max_agents: 3, session: null };
  assert.deepEqual(initial.delegators.find(d => d.id === id), idle);

  await s.core.call('handoff', { delegator: id, text: 'Work can resume later.' });
  assert.deepEqual((await board()).delegators.find(d => d.id === id), { ...idle, handoff_waiting: true });

  await s.core.call('delegator.end', { delegator: id });
  const after = await board();
  assert.deepEqual(after.delegators, initial.delegators.filter(d => d.id !== id));
});

test('dashboard snapshot groups a live Improve worker under Improve', async (t) => {
  const s = await setup();
  t.after(s.done);
  s.db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, created_at, updated_at, slot)
    SELECT 'improve_worker', 'improve', vendor, model, repo, base, 'hl/improve_worker', 'improve brief', 'Improve: dashboard', 'working', 'improve-token', created_at, updated_at, slot FROM agents WHERE id = ?`).run(s.id);
  const board = (await s.req('/dash/board')).json;
  assert.equal(board.agents.find(a => a.id === 'improve_worker').delegator, 'improve');
  assert.deepEqual(board.delegators.filter(d => d.id === 'improve'), [{ id: 'improve', repo: 'Improve', kind: 'improve', session: null }]);
  s.db.prepare("UPDATE agents SET state = 'merged', updated_at = datetime('now') WHERE id = 'improve_worker'").run();
  assert.ok(!(await s.req('/dash/board')).json.delegators.some(d => d.id === 'improve'));
});

test('SQLite explorer: browse + read-only SQL, secrets masked even under an alias', async () => {
  const s = await setup();
  const agentTok = s.db.prepare('SELECT token FROM agents WHERE id = ?').get(s.id).token;
  const t = (await s.req('/dash/db/table?name=agents&filter=claude')).json;
  assert.equal(t.total, 1);
  assert.equal(t.rows[0][t.columns.indexOf('token')], '•••');
  assert.equal((await s.req('/dash/db/table?name=nope')).code, 400);
  const q = (await s.req('/dash/db/query', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { sql: "SELECT token AS x, 'pre' || token AS y, id FROM agents" } })).json;
  assert.deepEqual(q.rows[0].slice(0, 2), ['•••', 'pre•••']);
  assert.ok(!JSON.stringify(q).includes(agentTok));
  const kv = (await s.req('/dash/db/query', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { sql: "SELECT value FROM kv WHERE key = 'dash:token'" } })).json;
  assert.equal(kv.rows[0][0], '•••', 'the dashboard token itself is masked');
  assert.match((await s.req('/dash/db/query', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { sql: 'DELETE FROM agents' } })).json.error, /Only SELECT/);
  const sneaky = await s.req('/dash/db/query', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { sql: 'WITH x AS (SELECT 1) DELETE FROM agents' } });
  assert.equal(sneaky.code, 400, 'read-only connection refuses writes');
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM agents').get().n, 1);
  const big = (await s.req('/dash/db/query', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { sql: 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT 5000) SELECT i FROM n' } })).json;
  assert.equal(big.rows.length, 1000);
  assert.equal(big.truncated, true);
  const slow = await s.req('/dash/db/query', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { sql: 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT COUNT(*) FROM n' } });
  assert.match(slow.json.error, /longer than 2 s/);
  s.done();
});


test('web terminal: frames from the agent pane; input off until switched on, gated keys, idle timeout', async () => {
  const s = await setup();
  const sent = [];
  s.host.tmuxScreen = async () => '\x1b[32mgreen\x1b[0m prompt> ';
  s.host.tmuxKeys = async (slot, id, args) => sent.push(args);
  const { checkKeys, createTerminals } = await import('../src/terminal.mjs');
  assert.throws(() => checkKeys([{ t: 'key', v: 'rm -rf' }]), /Bad key/);
  assert.throws(() => checkKeys([]), /1–200/);
  let t = 1_000_000;
  const terms = createTerminals({ db: s.db, host: s.host, slotDir: () => '/x', now: () => t, workerInputEnabled: () => true });
  assert.equal((await terms.screen(s.id)).text, '\x1b[32mgreen\x1b[0m prompt> ');
  assert.equal((await terms.screen(s.id)).history, null, 'no scrollback from a host without tmuxHistory');
  s.host.tmuxHistory = async () => 'older line\n';
  assert.equal((await terms.screen(s.id)).history, 'older line\n');
  await assert.rejects(terms.keys(s.id, [{ t: 'lit', v: 'y' }]), /Input is off/);
  terms.input(s.id, true);
  await terms.keys(s.id, [{ t: 'lit', v: 'yes' }, { t: 'key', v: 'Enter' }, { t: 'key', v: 'C-c' }]);
  assert.deepEqual(sent, [['-l', 'yes'], ['Enter'], ['C-c']]);
  t += 9 * 60e3;
  assert.equal(terms.inputState(s.id).input, true, 'typing extends the 10 min window');
  t += 11 * 60e3;
  assert.equal(terms.inputState(s.id).input, false, 'off after 10 min without typing');
  assert.throws(() => terms.resolve('../../etc'), /No live session/);
  await assert.rejects(terms.startLogin('hl-w1; rm', 'claude'), /slot and vendor/);
  await assert.rejects(terms.startLogin('hl-w1', 'claude'), /is running with this claude sign-in \(hl-w1\)/, 'no second sign-in while its worker runs');
  assert.equal(terms.runningOn('hl-w1', 'codex'), null, 'other vendors on the same slot are not locked');
  // Over HTTP: input + keys need the X-Hauptling header like every action.
  const on = await s.req(`/dash/term/${s.id}/input`, { method: 'POST', headers: { 'x-hauptling': '1' }, body: { on: true } });
  assert.equal(on.json.input, true);
  assert.equal((await s.req(`/dash/term/${s.id}/keys`, { method: 'POST', body: { keys: [{ t: 'lit', v: 'x' }] } })).code, 403);
  s.done();
});

test('terminal input policy refuses delegators and disabled workers while allowing enabled workers and login', async () => {
  const s = await setup();
  const { createTerminals } = await import('../src/terminal.mjs');
  const delegatorSid = 'dlg-demo-abc123';
  const terms = (workerInputEnabled) => createTerminals({ db: s.db, host: { ...s.host, async tmuxKeys() {} }, slotDir: () => '/x', workerInputEnabled,
    listDelegators: async () => [{ sid: delegatorSid }] });
  const off = terms(() => false);
  assert.equal(off.inputState(s.id).inputAllowed, false);
  assert.throws(() => off.input(s.id, true), /disabled/);
  await assert.rejects(off.keys(s.id, [{ t: 'lit', v: 'x' }]), /disabled/);
  assert.equal(off.inputState(delegatorSid).inputAllowed, false);
  assert.throws(() => off.input(delegatorSid, true), /disabled/);
  await assert.rejects(off.keys(delegatorSid, [{ t: 'lit', v: 'x' }]), /disabled/);
  assert.equal(off.inputState('login-hl-w1-claude').inputAllowed, true);
  off.input('login-hl-w1-claude', true);
  assert.equal(off.inputState('login-hl-w1-claude').input, true);
  const on = terms(() => true);
  assert.equal(on.inputState(s.id).inputAllowed, true);
  on.input(s.id, true);
  await on.keys(s.id, [{ t: 'lit', v: 'x' }]);
  assert.equal(on.inputState(s.id).input, true);
  s.done();
});

test('web terminal stream with a channel: a pane change is a frame at once, no poll; history once; the channel ends with the stream', async () => {
  const s = await setup();
  const { fakeTmux } = await import('./fake-tmux.mjs');
  const f = fakeTmux({ screen: 'first\n' });
  const host = { ...fakeHost(), tmuxControlArgv: () => ['ctl'], async tmuxScreen() { throw new Error('no process per read'); } };
  const dash = createDashboard({ db: s.db, dbPath: '', core: s.core, host, termSpawn: f.spawn });
  let onClose = null;
  const r = { method: 'GET', url: `/dash/term/${s.id}/stream`, headers: { host: '127.0.0.1:47800', cookie: `hl_dash=${s.tok}` }, socket: { localAddress: '127.0.0.1' }, on(ev, fn) { if (ev === 'close') onClose = fn; }, async *[Symbol.asyncIterator]() {} };
  const res = { body: '', writableLength: 0, writeHead() {}, write(b) { this.body += b; }, end() {} };
  await dash.handle(r, res, new URL(r.url, 'http://x'));
  const frames = () => [...res.body.matchAll(/event: frame\ndata: (.*)\n/g)].map(m => JSON.parse(m[1]).text);
  const until = async (fn, ms = 150) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await new Promise(x => setTimeout(x, 5)); return fn(); };
  assert.ok(await until(() => frames().length === 1));
  await new Promise(x => setTimeout(x, 250)); // past the old 200 ms poll: nothing changed, nothing read
  const reads = f.state.screenReads;
  assert.equal(reads, 1, 'no 5×/s poll while the channel pushes');
  f.state.screen = 'second\n';
  const t0 = Date.now();
  f.output();
  assert.ok(await until(() => frames().length === 2, 100), 'the change arrives without waiting for a poll');
  assert.ok(Date.now() - t0 < 100);
  assert.deepEqual(frames(), ['first\n', 'second\n']);
  assert.equal([...res.body.matchAll(/event: history/g)].length, 1, 'history sent once, on join');
  assert.equal(f.state.historyReads, 1, 'and read once');
  assert.equal(f.state.live.length, 1);
  onClose();
  assert.equal(f.state.live.length, 0, 'the last viewer left: the channel closes');
  s.done();
});

test('usage panel and spend: slot × vendor limits, sign-in state, totals of final usage', async () => {
  const s = await setup();
  s.db.prepare("INSERT INTO slot_usage VALUES ('hl-w1', 'claude', '5h', 42, '2026-11-24T20:00:00Z', '2026-11-24T15:00:00Z')").run();
  s.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ cost_usd: 1.5, cost_estimated: false, tokens_in: 1000, tokens_out: 100, limits: [] }), s.id);
  s.db.prepare("INSERT INTO slot_usage VALUES ('hl-w2', 'claude', '5h', 55, '2026-11-24T20:00:00Z', '2026-11-24T16:00:00Z')").run();
  const u = (await s.req('/dash/usage')).json;
  assert.deepEqual(u.vendors.map(v => v.vendor), ['claude', 'codex', 'agy'], 'one card per vendor account');
  const claude = u.vendors.find(v => v.vendor === 'claude');
  assert.deepEqual(claude.limits.map(l => [l.window, l.used_pct, l.slot]), [['5h', 55, 'hl-w2']], 'newest reading from any slot');
  assert.equal(claude.slots.find(x => x.slot === 'hl-w1').busy, s.id, 'Sign in locked for the running worker\'s vendor');
  assert.equal(u.vendors.find(v => v.vendor === 'codex').slots.find(x => x.slot === 'hl-w1').busy, null);
  // A codex worker on the same slot (one worker per slot per vendor) locks codex there and leaves claude's lock alone.
  s.db.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, created_at, updated_at, slot) SELECT 'codex_x_1', delegator, 'codex', 'm', repo, base, 'hl/codex_x_1', 'b', 't', 'working', 'tk2', created_at, created_at, 'hl-w1' FROM agents WHERE id = ?").run(s.id);
  const u2 = (await s.req('/dash/usage')).json;
  const onW1 = (v) => u2.vendors.find(x => x.vendor === v).slots.find(x => x.slot === 'hl-w1').busy;
  assert.deepEqual([onW1('claude'), onW1('codex'), onW1('agy')], [s.id, 'codex_x_1', null]);
  assert.equal(claude.slots[0].login, 'hauptling login hl-w1 claude');
  assert.equal(u.spend.total.cost_usd, 1.5);
  assert.equal(u.spend.byVendor[0].key, 'claude');
  assert.equal((await s.req('/dash/board')).json.agents[0].usage.cost_usd, 1.5);
  s.done();
});

test('host load: host name; CPU, memory and GPU as whole percents', async () => {
  const { dash, host, done } = await setup();
  host.gpuUtil = async () => 37;
  try {
    for (let i = 0; i < 1e6; i++); // some CPU between samples
    const { name, cpu, mem, gpu } = await dash.hostLoad();
    assert.equal(name, hostname(), 'the header shows the host name');
    assert.equal(gpu, 37);
    for (const v of [cpu, mem]) assert.ok(v === null || (Number.isInteger(v) && v >= 0 && v <= 100), `got ${v}`);
    assert.ok(mem > 0);
  } finally { done(); }
});

test('headline: one sentence per situation, for the human watching', () => {
  const base = { base: 'main', title: 'Add terrain LOD' };
  const gateTest = (over) => ({ purpose: 'gate', gpu: false, state: 'done', status: 'pass', passed: 9, failed: 0, ...over });
  const cases = [
    [{ state: 'blocked', ask: { question: 'Which API?' } }, 'Needs your answer: Which API?'],
    [{ state: 'blocked', status: 'blocked: idle without report' }, 'Stuck: idle without report; attach or message it'],
    [{ state: 'queued' }, 'Queued: waiting for a free worker slot'],
    [{ state: 'waiting', depends_on: 'w_1' }, 'Waiting for its spec tests from w_1'],
    [{ state: 'working' }, 'Working on it'],
    [{ state: 'working', role: 'tests' }, 'Writing the spec tests'],
    [{ state: 'working', test: { purpose: 'request', gpu: true, state: 'running' } }, 'Running GPU tests'],
    [{ state: 'working', test: { purpose: 'request', state: 'done', status: 'fail', passed: 3, failed: 2 } }, 'Working; last tests fail (3/5)'],
    [{ state: 'working', ci_note: 'abc', pr_number: 7 }, 'Fixing a CI failure on PR #7'],
    [{ state: 'done', gate: 'ci', pr_number: 7 }, 'PR #7 open, waiting for CI to merge'],
    [{ state: 'done', gate: 'tests', test: gateTest({ state: 'queued', status: null }) }, 'Waiting to run merge gate'],
    [{ state: 'done', gate: 'tests', test: gateTest({ state: 'queued', status: null, position: 2 }) }, 'Merge gate queued, 2nd in line'],
    [{ state: 'done', gate: 'tests', test: gateTest({ state: 'running', status: null }) }, 'Running merge gate'],
    [{ state: 'working', test: { purpose: 'agent', state: 'queued', position: 11 } }, 'Tests queued, 11th in line'],
    [{ state: 'done', gate: 'tests', test: gateTest({ state: 'queued', status: null, position: 1, retry: 'retrying (2/3)' }) }, 'Merge gate retrying (2/3), 1st in line'],
    [{ state: 'working', test: { purpose: 'agent', gpu: true, state: 'running', retry: 'retrying (3/3)' } }, 'Running GPU tests, retrying (3/3)'],
    [{ state: 'working', test: { purpose: 'agent', gpu: true, state: 'queued', position: 1 } }, 'GPU tests queued, 1st in line'],
    [{ state: 'done', gate: 'tests', test: gateTest() }, 'Ready to merge into main'],
    [{ state: 'done', gate: 'tests', test: gateTest(), pr_number: 7, rebaser: 'rebaser' }, 'Conflict with main: rebasing (rebaser)'],
    [{ state: 'done', gate: 'tests', test: gateTest({ status: 'fail', passed: 8, failed: 1 }) }, 'Merge gate fail (8/9); the delegator decides'],
    [{ state: 'done', gate: 'none' }, 'Done: report sent to the delegator'],
    [{ state: 'done', container: 'none', gate: 'ci', pr_number: 7 }, 'PR #7 open, waiting for CI to merge (parked)'],
    [{ state: 'done', container: 'none', gate: 'tests', test: gateTest({ state: 'running', status: null }) }, 'Running merge gate (parked)'],
    [{ state: 'queued', unpark: 'gate failed', vendor: 'codex' }, 'Unparking (gate failed): waiting for a free codex slot'],
    [{ state: 'merged' }, 'Merged into main'],
    [{ state: 'exited', report: 'r', gate: 'tests', test: gateTest({ status: 'error', passed: 0 }) }, 'Session exited; merge gate error'],
    [{ state: 'exited' }, 'Session exited without reporting'],
    [{ state: 'failed', report: 'spawn failed: no slot' }, 'Failed: spawn failed: no slot'],
  ];
  for (const [a, want] of cases) assert.equal(headline({ ...base, ...a }), want);
});

test('dashboard shows when a report has no commits over base', async (t) => {
  const s = await setup();
  t.after(s.done);
  const run = s.host.run.bind(s.host);
  s.host.run = async (slot, argv) => {
    if (argv.includes('rev-list') && argv.includes('--count')) return { stdout: '0\n' };
    if (argv.includes('rev-parse') && argv.at(-1) === 'HEAD') return { stdout: 'base-sha\n' };
    return run(slot, argv);
  };
  const { token } = s.db.prepare('SELECT token FROM agents WHERE id = ?').get(s.id);
  const result = await s.core.call('report', { text: 'Already fixed upstream' }, s.core.authenticate(token, 'ADMIN'));
  assert.equal(result.pushed, false);
  const { agents } = (await s.req('/dash/board')).json;
  const agent = agents.find(a => a.id === s.id);
  assert.equal(agent.headline, 'Done: no changes needed; the delegator closes it');
  assert.equal(canMergeAgent(agent, { automerge: false, gate: false }), false);
  assert.equal(canMergeAgent({ ...agent, repo: '/home/me/demo' }, { gate: false }), false);
});

test('dashboard Merge button requires a PR except for local branches and direct pushes', () => {
  const delegator = { automerge: false, gate: false };
  const agent = { is: { reported: true }, repo: 'gitgiant/demo', gate: 'off' };
  assert.equal(canMergeAgent(agent, delegator), false);
  assert.equal(canMergeAgent({ ...agent, pr_number: 7 }, delegator), true);
  assert.equal(canMergeAgent({ ...agent, repo: '/home/me/demo' }, delegator), true);
  assert.equal(canMergeAgent({ ...agent, gate: 'push' }, delegator), true);
});

test('dashboard labels a parked reviewer with its latest verdict', async (t) => {
  const s = await setup();
  t.after(s.done);
  s.db.prepare(`UPDATE agents SET role = 'review', depends_on = 'implementer',
    state = 'done', container = 'none', gate = 'none' WHERE id = ?`).run(s.id);
  const verdict = s.db.prepare(`INSERT INTO reviews (agent, reviewer, round, sha, verdict, at)
    VALUES ('implementer', ?, ?, 'head-sha', ?, datetime('now'))`);
  const label = async () => (await s.req('/dash/board')).json.agents.find(a => a.id === s.id).headline;
  verdict.run(s.id, 1, 'changes');
  assert.equal(await label(), 'Review done: changes requested for implementer (parked)');
  verdict.run(s.id, 2, 'approve');
  assert.equal(await label(), 'Review done: approved for implementer (parked)');
});

test('dashboard sends a rebase request instead of failing a conflicting manual merge', async (t) => {
  let mergeable = 'CONFLICTING';
  let mergeError = 'gh pr merge: Pull request #7 is not mergeable: the merge commit cannot be cleanly created.';
  const s = await setup({ github: {
    ...gh,
    prAutoMerge: async () => { throw new Error(mergeError); },
    prView: async () => ({ state: 'OPEN', mergeable }),
  } });
  t.after(s.done);
  const report = () => s.db.prepare("UPDATE agents SET state = 'done', base = 'main', gate = 'ci', sha = 'reported', pr_number = 7 WHERE id = ?").run(s.id);
  report();
  s.db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title,
    state, token, created_at, updated_at, role, depends_on)
    SELECT 'rebaser', delegator, vendor, model, repo, base, branch, brief, title,
    'queued', 'rebase-token', created_at, updated_at, 'rebaser', id FROM agents WHERE id = ?`).run(s.id);
  const rebaserState = s.db.prepare("UPDATE agents SET state = ? WHERE id = 'rebaser'");
  const agent = async () => (await s.req('/dash/board')).json.agents.find(a => a.id === s.id);
  const merge = () => s.req('/dash/do/merge', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { agent: s.id } });

  const delegator = { automerge: false, gate: true };
  assert.equal(canMergeAgent(await agent(), delegator), true);
  rebaserState.run('working');
  const rebasing = await agent();
  assert.equal(rebasing.rebaser, 'rebaser');
  assert.equal(rebasing.headline, 'Conflict with main: rebasing (rebaser)');
  assert.equal(canMergeAgent(rebasing, delegator), false);
  const running = await merge();
  assert.equal(running.code, 200);
  assert.equal(running.json.result.message, 'PR #7 conflicts with main; a rebase is running');

  rebaserState.run('handed-off');
  assert.equal((await agent()).rebaser, null);
  assert.equal((await agent()).headline, 'PR #7 open, waiting for CI to merge');
  const requested = await merge();
  assert.equal(requested.code, 200);
  assert.equal(requested.json.result.message, 'PR #7 conflicts with main; rebase requested');
  const mail = s.db.prepare("SELECT text FROM mail WHERE recipient = ? AND sender = 'hauptling' ORDER BY id DESC LIMIT 1").get(s.id);
  assert.match(mail.text, /Rebase onto origin\/main/);

  report();
  mergeable = 'MERGEABLE';
  mergeError = 'GitHub authentication failed';
  const failure = await merge();
  assert.equal(failure.code, 400);
  assert.match(failure.json.error, /GitHub authentication failed/);
});

test('dashboard: CPU test queue in the header, queue position in the headline, Run now', async () => {
  const s = await setup();
  const ahead = (await s.core.call('test.request', { repo: 'gitgiant/other', sha: 'o1' })).id;
  const gate = (await s.core.call('test.request', { agent: s.id, sha: 'abc', purpose: 'gate' })).id;
  let b = (await s.req('/dash/board')).json;
  assert.deepEqual(b.tests, { running: [], queued: 2, retrying: [], limit: 3, auto: false });
  let a = b.agents.find(x => x.id === s.id);
  assert.equal(a.test.position, 2);
  assert.match(a.headline, /queued, 2nd in line/);
  // Run now (POST action like kill): the agent's job starts ahead of the older one.
  s.host.runTestJob = () => new Promise(() => {});
  const r = await s.req('/dash/do/test.run', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { id: gate } });
  assert.deepEqual(r.json.result, { started: gate });
  b = (await s.req('/dash/board')).json;
  assert.deepEqual(b.tests.running.map(t => [t.id, t.agent, t.repo]), [[gate, s.id, 'gitgiant/demo']]);
  assert.equal(b.tests.queued, 1);
  a = b.agents.find(x => x.id === s.id);
  assert.equal(a.test.position, null);
  assert.match(a.headline, /^Running /);
  assert.equal((await s.req('/dash/do/test.run', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { id: gate } })).code, 400, 'queued jobs only');
  assert.equal(s.db.prepare('SELECT state FROM tests WHERE id = ?').get(ahead).state, 'queued');
  // A job the watchdog requeued shows "retrying (2/3)" in the header and the headline.
  s.db.prepare("UPDATE tests SET state = 'queued', claimed_at = NULL, attempt = 2, retry_note = 'retrying (2/3): container gone' WHERE id = ?").run(gate);
  b = (await s.req('/dash/board')).json;
  assert.deepEqual(b.tests.retrying.map(t => [t.id, t.retry]), [[gate, 'retrying (2/3)']]);
  assert.match(b.agents.find(x => x.id === s.id).headline, /^Merge gate retrying \(2\/3\)/);
  s.done();
});

test('dashboard: a host job is its own chip, marked host, not in the CPU queue', async () => {
  const s = await setup();
  const gate = (await s.core.call('test.request', { agent: s.id, sha: 'abc', purpose: 'gate' })).id;
  const hostJob = 't_host1';
  s.db.prepare(`INSERT INTO tests (id, agent, requester, repo, sha, selector, gpu, artifacts, timeout_s, round, purpose, state, created_at, on_host)
    VALUES (?, ?, 'hauptling', 'gitgiant/demo', 'abc', '', 0, '[]', 1800, 1, 'gate', 'queued', ?, 1)`).run(hostJob, s.id, new Date().toISOString());
  const b = (await s.req('/dash/board')).json;
  assert.equal(b.tests.queued, 1, 'the CPU queue counts the container job only');
  const a = b.agents.find(x => x.id === s.id);
  assert.equal(a.test.id, gate);
  assert.equal(a.test.host, undefined);
  assert.deepEqual([a.host_test.id, a.host_test.host, a.host_test.position], [hostJob, true, 1]);
  assert.match(headline({ state: 'done', gate: 'tests', test: a.host_test }), /^Host merge gate queued, 1st in line/);
  s.done();
});

test('report endpoints: need the header, scrub tokens, run gh with the stubbed argv', async () => {
  const s = await setup();
  const calls = [];
  const secret = s.tok;
  const dash = createDashboard({ db: s.db, dbPath: '', core: s.core, host: fakeHost(), report: {
    gh: async (args, o) => { calls.push({ args, o }); return args[0] === 'issue' ? 'https://github.com/o/r/issues/1' : ''; },
    facts: async () => ({ version: 'v', os: 'Linux', log: [`leak ${secret}`] }), origin: async () => 'https://github.com/o/r.git', config: () => ({}),
  } });
  const post = async (path, body, headers = { 'x-hauptling': '1' }) => {
    const r = { method: 'POST', url: path, headers: { host: '127.0.0.1:47800', cookie: `hl_dash=${secret}`, ...headers }, socket: { localAddress: '127.0.0.1' }, on() {}, async *[Symbol.asyncIterator]() { yield JSON.stringify(body); } };
    const res = { code: 0, body: '', writeHead(c) { this.code = c; }, end(b) { this.body += b ?? ''; } };
    await dash.handle(r, res, new URL(path, 'http://x'));
    return { code: res.code, json: JSON.parse(res.body) };
  };
  assert.equal((await post('/dash/report/send', { title: 't' }, {})).code, 403);
  const pv = await post('/dash/report/preview', { title: 't', description: `d ${secret}` });
  assert.equal(pv.code, 200);
  assert.ok(!pv.json.body.includes(secret));
  const sent = await post('/dash/report/send', { title: 't', description: 'd' });
  assert.equal(sent.json.url, 'https://github.com/o/r/issues/1');
  assert.deepEqual(calls.find(c => c.args[0] === 'issue').args.slice(0, 6), ['issue', 'create', '-R', 'o/r', '--title', 't']);
  assert.ok(!calls.find(c => c.args[0] === 'issue').o.input.includes(secret));
  assert.equal((await post('/dash/report/send', { title: ' ' })).code, 400);
  const n = calls.length;
  const bad = await post('/dash/report/send', { title: 't', screenshot: Buffer.from('not an image').toString('base64') });
  assert.equal(bad.code, 400);
  assert.equal(calls.length, n, 'nothing is filed for a bad image');
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(3e6)]).toString('base64');
  assert.equal((await post('/dash/report/send', { title: 't', screenshot: big })).code, 200, 'a 3 MB image passes the body limit');
  s.done();
});

test('hostinfo: answers under 300 ms cold and warm with slow probes, fills in when ready, isolates failures and hangs', async () => {
  const { cached } = await import('../src/docker.mjs');
  const s = await setup();
  const defer = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
  let now = 1000, statsCalls = 0;
  const gpuD = defer(), statsD = defer(), diskD = defer(), wslD = defer();
  s.host.gpuInfo = cached(4e3, () => gpuD.promise, () => now);
  s.host.containerStats = cached(4e3, () => { statsCalls++; return statsD.promise; }, () => now);
  s.host.dockerDisk = () => diskD.promise;
  s.host.wslMemory = () => wslD.promise;
  s.host.egressState = async () => ({ running: true, restarts: 0, errors: 0, blocked: [] });
  s.host.logTail = () => { throw new Error('log broken'); };

  // Cold call: slow probes do not block the response past the deadline.
  const t0 = Date.now();
  const cold = await s.req('/dash/hostinfo');
  const coldMs = Date.now() - t0;
  assert.equal(cold.code, 200);
  assert.ok(coldMs < 300, `cold /dash/hostinfo took ${coldMs} ms`);
  assert.equal(cold.json.pending, true);
  assert.equal(cold.json.gpu, null);
  assert.equal(cold.json.containers, null);
  assert.equal(cold.json.dockerDisk, null);
  assert.equal(cold.json.wsl, null);
  assert.equal(cold.json.log, null, 'failing probe only leaves its own part out');
  assert.equal(cold.json.egress.running, true, 'fast probe still included');

  // Resolve slow probes; warm call returns immediately with all parts populated.
  gpuD.resolve({ name: 'RTX', util: 10, memUsedMB: 500, memTotalMB: 8192, tempC: 50 });
  statsD.resolve([{ name: 'hl-a', kind: 'worker', id: 'a', state: 'running', cores: 0.5, memMB: 256, limitMB: 2048 }]);
  diskD.resolve([{ type: 'Images', count: 1, active: 1, sizeMB: 500, reclaimMB: 0 }]);
  wslD.resolve({ vmMB: 8192, configuredMB: 10240, winTotalMB: 16384, winFreeMB: 4096 });
  await new Promise(r => setTimeout(r, 10));

  const t1 = Date.now();
  const warm = await s.req('/dash/hostinfo');
  const warmMs = Date.now() - t1;
  assert.equal(warm.code, 200);
  assert.ok(warmMs < 300, `warm /dash/hostinfo took ${warmMs} ms`);
  assert.equal(warm.json.pending, false);
  assert.equal(warm.json.gpu.name, 'RTX');
  assert.equal(warm.json.containers[0].name, 'hl-a');
  assert.equal(warm.json.dockerDisk[0].type, 'Images');
  assert.equal(warm.json.wsl.vmMB, 8192);

  // Stale cached probe still answers at once with the previous value and triggers one background refresh.
  now += 5000;
  const statsRefresh = defer();
  s.host.containerStats = cached(4e3, () => { statsCalls++; return statsRefresh.promise; }, () => now);
  // Prime with a value, then make it stale:
  statsRefresh.resolve([{ name: 'hl-b', kind: 'worker', id: 'b', state: 'running', cores: 1, memMB: 512, limitMB: 2048 }]);
  await s.host.containerStats();
  now += 5000;
  const slowRefresh = defer();
  s.host.gpuInfo = cached(4e3, () => slowRefresh.promise, () => now);
  // Hanging probe on wslMemory only leaves wsl out; other parts still return under 300 ms.
  s.host.wslMemory = () => new Promise(() => {});
  const t2 = Date.now();
  const stale = await s.req('/dash/hostinfo');
  const staleMs = Date.now() - t2;
  assert.equal(stale.code, 200);
  assert.ok(staleMs < 300, `stale/hanging /dash/hostinfo took ${staleMs} ms`);
  assert.equal(stale.json.pending, true);
  assert.equal(stale.json.wsl, null, 'hanging probe leaves its own part out');
  assert.equal(stale.json.containers[0].name, 'hl-b', 'stale cached probe still returned at once');
  assert.equal(stale.json.egress.running, true);
  s.done();
});

test('hostinfo: blocking imageTag is computed off the request path, fills on a later fetch, and is cached for 60 s', async () => {
  let now = 1000, calls = 0;
  const s = await setup({ now: () => now });
  s.host.imageTag = () => {
    calls++;
    const end = Date.now() + 300;
    while (Date.now() < end) {}
    return `hauptling-worker:tag${calls}`;
  };

  // Cold: replies immediately without blocking on imageTag, leaving broker.image null and pending true.
  const t0 = Date.now();
  const cold = await s.req('/dash/hostinfo');
  const coldMs = Date.now() - t0;
  assert.equal(cold.code, 200);
  assert.ok(coldMs < 300, `cold /dash/hostinfo took ${coldMs} ms`);
  assert.equal(cold.json.broker.image, null);
  assert.equal(cold.json.pending, true);
  assert.equal(calls, 0, 'imageTag not computed on the request path');

  // Let the deferred setImmediate run; the tag appears on the next fetch.
  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls, 1);

  const t1 = Date.now();
  const warm = await s.req('/dash/hostinfo');
  const warmMs = Date.now() - t1;
  assert.equal(warm.code, 200);
  assert.ok(warmMs < 300, `warm /dash/hostinfo took ${warmMs} ms`);
  assert.equal(warm.json.broker.image, 'hauptling-worker:tag1');
  assert.equal(warm.json.pending, false);
  assert.equal(calls, 1);

  // Within 60 s: reuses cached tag without recomputing.
  now += 59_999;
  const stillFresh = await s.req('/dash/hostinfo');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(stillFresh.json.broker.image, 'hauptling-worker:tag1');
  assert.equal(calls, 1, 'computed at most once per 60 s');

  // At 60 s: replies immediately with previous tag and refreshes off the request path.
  now += 1;
  const t2 = Date.now();
  const stale = await s.req('/dash/hostinfo');
  const staleMs = Date.now() - t2;
  assert.ok(staleMs < 300, `stale /dash/hostinfo took ${staleMs} ms`);
  assert.equal(stale.json.broker.image, 'hauptling-worker:tag1');
  assert.equal(calls, 1, 'refresh deferred off the request path');

  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls, 2);
  const refreshed = await s.req('/dash/hostinfo');
  assert.equal(refreshed.json.broker.image, 'hauptling-worker:tag2');
  s.done();
});

test('headlines for part 3: a question to the delegator, a partial report, a merge held for protected paths', async () => {
  const { headline } = await import('../src/dashboard.mjs');
  assert.equal(headline({ state: 'blocked', report_status: 'question', status: 'question: Which table?' }), 'Asked its delegator: Which table?');
  assert.equal(headline({ state: 'done', gate: 'partial', pr_number: 7 }), 'Partial: PR #7 open, not merging; the delegator decides');
  assert.equal(headline({ state: 'done', gate: 'tests', status: 'held: touches protected .github/ci.yml' }), 'Passed; needs your OK to merge: touches protected .github/ci.yml');
  assert.equal(headline({ state: 'done', gate: 'partial', status: 'ready: gate passed and review has no blocking findings' }), 'Ready to merge: gate passed and review has no blocking findings');
  assert.equal(headline({ state: 'done', sha: 'abc', review_sha: 'abc', review_state: 'minor-settled' }), 'Minor review findings remain; continuing to the merge gate');
});

test('Recent: the board sends ended goals and completed plans only from the last 24 h, with their end time', async () => {
  const s = await setup();
  const ago = (hours) => new Date(Date.now() - hours * 3600e3).toISOString();
  const delegator = s.db.prepare('SELECT id FROM delegators').get().id;
  const plan = s.db.prepare("INSERT INTO plans (id, delegator, tasks, state, created_at, ended_at) VALUES (?, ?, '[]', ?, ?, ?)");
  plan.run('p_open', delegator, 'active', ago(100), null);
  plan.run('p_done', delegator, 'done', ago(100), ago(23));
  plan.run('p_cancelled', delegator, 'cancelled', ago(99), ago(1));
  plan.run('p_old', delegator, 'done', ago(98), ago(25));
  // A delegator that has ended: its recently completed plans still show, its unfinished and old ones don't.
  s.db.prepare("INSERT INTO delegators (id, created_at, active) VALUES ('d_gone', ?, 0)").run(ago(100));
  plan.run('p_gone_done', 'd_gone', 'done', ago(97), ago(2));
  plan.run('p_gone_open', 'd_gone', 'active', ago(96), null);
  plan.run('p_gone_old', 'd_gone', 'done', ago(95), ago(25));
  const goal = s.db.prepare("INSERT INTO goals (id, title, spec, repo, state, created_at, updated_at, done_at) VALUES (?, ?, 'x', 'gitgiant/demo', ?, ?, ?, ?)");
  goal.run('g_live', 'live', 'running', ago(100), ago(90), null);
  goal.run('g_done', 'done', 'done', ago(100), ago(1), ago(23));
  goal.run('g_old', 'old', 'killed', ago(100), ago(1), ago(25));
  const board = (await s.req('/dash/board')).json;
  assert.deepEqual(board.plans.map(p => p.plan).sort(), ['p_cancelled', 'p_done', 'p_gone_done', 'p_open']);
  assert.equal(board.plans.find(p => p.plan === 'p_open').ended_at, null);
  assert.ok(board.plans.find(p => p.plan === 'p_done').ended_at);
  assert.deepEqual(board.goals.map(g => g.id).sort(), ['g_done', 'g_live']);
  assert.ok(board.goals.find(g => g.id === 'g_done').done_at);

  const { endedPlans } = await import('../web/dashboard/plans.js');
  assert.deepEqual(endedPlans(board.plans).map(p => p.plan), ['p_cancelled', 'p_gone_done', 'p_done']);
  s.done();
});

test('dashboard: reset_wait on board, waiting/unused on usage, and start.now / wait.reset actions', async () => {
  const s = await setup();
  const d = s.db.prepare('SELECT id FROM delegators').get().id;
  const now = Date.now();
  const iso = (ms) => new Date(now + ms).toISOString();
  // Seed finished codex history (18 pts in 36 min) so unused headroom and fit checks activate.
  s.db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, container, token, created_at, updated_at, role, difficulty, billing, points_5h)
    VALUES ('h_dash_c', ?, 'codex', 'gpt-6.2-sol', 'gitgiant/demo', 'main', 'hl/h_dash_c', 'b', 't', 'merged', 'none', 'tok_dc', ?, ?, 'impl', 'normal', 'plan', 18)`).run(d, iso(-90 * 60e3), iso(-54 * 60e3));
  s.db.prepare('INSERT OR REPLACE INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('hl-w1', 'codex', '5h', 45, iso(40 * 60e3), iso(-1000)); // 25 pts unused above 30% reserve
  s.db.prepare('INSERT OR REPLACE INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('hl-w1', 'claude', '5h', 10, iso(50 * 60e3), iso(-1000));

  const u1 = (await s.req('/dash/usage')).json;
  const codexU = u1.vendors.find(v => v.vendor === 'codex');
  assert.equal(codexU.waiting, 0);
  assert.equal(codexU.unused.length, 1);
  assert.equal(codexU.unused[0].pts, 25);

  // Queue a task on claude (max_agents = 0) and hold it via POST /dash/do/wait.reset.
  s.db.prepare('UPDATE delegators SET max_agents = 0, auto_max_agents = 0 WHERE id = ?').run(d);
  const q = await s.core.call('spawn', { delegator: d, brief: '# Dash wait\nWork', mode: 'rule', vendor: 'claude', model: 'sonnet-5-5' });
  const hold = await s.req('/dash/do/wait.reset', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { agent: q.id } });
  assert.equal(hold.code, 200);
  assert.equal(hold.json.ok, true);

  const b1 = (await s.req('/dash/board')).json;
  const qa = b1.agents.find(x => x.id === q.id);
  assert.equal(qa.reset_wait.waiting, true);
  assert.equal(qa.reset_wait.manual, true);
  assert.equal(qa.reset_wait.start_now.vendor, 'claude');
  assert.match(qa.headline, /^Waits for claude 5h reset · /);

  const u2 = (await s.req('/dash/usage')).json;
  assert.equal(u2.vendors.find(v => v.vendor === 'claude').waiting, 1);

  // POST /dash/do/start.now starts it once max_agents allows.
  s.db.prepare('UPDATE delegators SET max_agents = 6 WHERE id = ?').run(d);
  const go = await s.req('/dash/do/start.now', { method: 'POST', headers: { 'x-hauptling': '1' }, body: { agent: q.id } });
  assert.equal(go.code, 200);
  assert.equal(go.json.result.started, true);
  await new Promise(r => setTimeout(r, 50));
  s.done();
});

test('dashboard board reports dashboard_url: prefers tailscale serve URL (cached), falls back to loopback, never includes token', async (t) => {
  let clock = 1_000_000;
  let remote = 'https://box.tail1.ts.net';
  const ports = [];
  const s = await setup({
    now: () => clock,
    tailnet: async (port) => { ports.push(port); return remote; },
  });
  t.after(s.done);

  const b1 = (await s.req('/dash/board')).json;
  assert.equal(b1.dashboard_url, 'https://box.tail1.ts.net');
  assert.ok(!b1.dashboard_url.includes(s.tok), 'never leaks dashboard token');
  assert.deepEqual(ports, [47800]);

  // Cached within 60 s: does not probe tailscale again.
  clock += 30e3;
  const b2 = (await s.req('/dash/board')).json;
  assert.equal(b2.dashboard_url, 'https://box.tail1.ts.net');
  assert.equal(ports.length, 1);

  // After 60 s, refreshes and falls back to loopback when no tailnet URL exists.
  clock += 31e3;
  remote = null;
  const b3 = (await s.req('/dash/board')).json;
  assert.equal(b3.dashboard_url, 'http://127.0.0.1:47800');
  assert.ok(!b3.dashboard_url.includes(s.tok));
  assert.equal(ports.length, 2);

  // Without a tailnet resolver (or when it throws), uses the broker's loopback URL.
  clock += 61e3;
  const s2 = await setup({ tailnet: async () => { throw new Error('boom'); } });
  t.after(s2.done);
  const b4 = (await s2.req('/dash/board')).json;
  assert.equal(b4.dashboard_url, 'http://127.0.0.1:47800');
});
