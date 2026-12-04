import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { createDashboard } from '../src/dashboard.mjs';
import { cliArgs } from '../src/cliargs.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels, setVendorEnabled, setVendorPrefer, table } from '../src/models.mjs';

const settle = () => new Promise(r => setTimeout(r, 30));
const file = () => join(mkdtempSync(join(tmpdir(), 'hl-vendor-')), 'models.json');

async function setup({ max = 6 } = {}) {
  const db = openDb(':memory:');
  const path = file();
  const host = {
    workRoot: '/hl/work', alive: true,
    async run() { return { stdout: '' }; },
    async startWorker() {}, async stopWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    attachArgv: () => [], async hostGit() { return 'main'; },
  };
  const core = createCore({ db, host, github: { gitAuthEnv: async () => ({}), prFind: async () => null }, notify: () => true,
    keys: { ...keyStore, getKey: () => null, getBudget: () => null, getExhausted: () => null },
    models: () => loadModels(path), saveVendor: (v, on) => setVendorEnabled(v, on, path),
    saveVendorPreference: (v, value) => setVendorPrefer(v, value, path), workerUrl: 'http://w', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'gitgiant/demo', max });
  const spawn = async (args = {}) => { const r = await core.call('spawn', { brief: 'task', mode: 'cheapest', ...args }); await settle(); return r; };
  const toggle = async (vendor, enabled) => { await core.call('vendor.enable', { vendor, enabled }); await settle(); };
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  return { db, core, host, path, spawn, toggle, row };
}

test('disable writes enabled: false and enable removes it, keeping the rest of the file', () => {
  const path = file();
  writeFileSync(path, JSON.stringify({ prefer: 'cheap' }));
  setVendorEnabled('codex', false, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { prefer: 'cheap', vendors: { codex: { enabled: false } } });
  assert.match(table(loadModels(path)), /^codex \(disabled\) /m);
  setVendorEnabled('codex', true, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { prefer: 'cheap' });
  assert.doesNotMatch(table(loadModels(path)), /disabled/);
});

test('the last enabled vendor and an unknown vendor are refused', () => {
  const path = file();
  setVendorEnabled('codex', false, path);
  setVendorEnabled('agy', false, path);
  assert.throws(() => setVendorEnabled('claude', false, path), /claude is the last enabled vendor/);
  assert.throws(() => setVendorEnabled('__proto__', false, path), /Unknown vendor/);
  setVendorEnabled('codex', false, path); // already off: fine
});

test('models prefer vendor flags set and clear the override, preserving the global setting', async () => {
  const { core, path } = await setup();
  writeFileSync(path, JSON.stringify({ prefer: 'balanced', vendorPrefer: { agy: 'best' } }));
  const prefer = (argv) => {
    const args = cliArgs('models', ['prefer', ...argv]);
    return core.call('models.prefer', { value: args._[1], vendor: args.vendor, clear: args.clear });
  };
  assert.equal(await prefer(['cheap', '--vendor', 'claude']), 'cheap');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { prefer: 'balanced', vendorPrefer: { agy: 'best', claude: 'cheap' } });
  const listing = table(loadModels(path));
  assert.match(listing.split('\n')[1], /claude: cheap.*codex: balanced.*global.*agy: best/);
  assert.match(listing, /^claude\s+sonnet-5-5 .*\(above prefer\)$/m);
  assert.doesNotMatch(listing, /^agy\s+.*\(above prefer\)$/m);
  await assert.rejects(prefer(['local', '--vendor', 'claude']), /Vendor prefer must be/);
  await assert.rejects(prefer(['cheap', '--vendor', 'local']), /Unknown paid vendor/);
  await assert.rejects(prefer(['--clear']), /--vendor/);
  assert.equal(await prefer(['--vendor', 'claude', '--clear']), null);
  assert.deepEqual(loadModels(path).vendorPrefer, { agy: 'best' });
  await prefer(['--vendor', 'agy', '--clear']);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { prefer: 'balanced' });
  assert.doesNotMatch(table(loadModels(path)), /vendor caps/);
});

test('capped spawns rotate at the task tier, with an explicit model pin requiring --allow-tier', async () => {
  const { core, path, spawn } = await setup();
  writeFileSync(path, JSON.stringify({ vendorPrefer: { claude: 'cheap', codex: 'balanced', agy: 'cheap' } }));
  const pair = { vendor: 'claude', model: 'opus-5-5', forceVendor: true };
  await assert.rejects(core.call('spawn', { brief: 'task', ...pair }), /vendorPrefer\.claude=cheap.*--allow-tier/);
  assert.equal((await spawn({ ...pair, allowTier: true })).model, 'opus-5-5');
  for (const opts of [{ mode: 'rule', difficulty: 'normal' }, { model: 'opus-5-5' }]) {
    const result = await spawn(opts);
    assert.deepEqual([result.vendor, result.model], ['codex', 'gpt-6.2-sol']);
  }
  const withTests = await spawn({ testWriter: { vendor: 'claude', model: 'opus-5-5' } });
  assert.deepEqual([withTests.testWriter.vendor, withTests.testWriter.model], ['codex', 'gpt-6.2-sol']);
});

test('a plan task re-ranks at its difficulty when a cap changes while it is queued', async () => {
  const { core, db, path, row, spawn } = await setup({ max: 1 });
  writeFileSync(path, JSON.stringify({ vendorPrefer: { claude: 'best', agy: 'cheap' } }));
  await spawn({ vendor: 'agy', forceVendor: true });
  const plan = await core.call('plan.submit', { plan: { tasks: [{ name: 'cap-test', brief: 'Add a test', difficulty: 'hard', paths: ['test/**'] }] } });
  const task = plan.tasks[0];
  assert.equal(row(task.id).vendor, 'claude');
  assert.equal(row(task.id).state, 'queued');
  await core.call('models.prefer', { vendor: 'claude', value: 'cheap' });
  db.prepare('UPDATE delegators SET max_agents = 6').run();
  await core.startAll();
  await settle();
  const moved = db.prepare("SELECT * FROM agents WHERE task = 'cap-test' AND vendor = 'codex'").get();
  assert.ok(moved);
  assert.notEqual(moved.state, 'queued');
  assert.equal(moved.model, 'gpt-6.2-astra');
});

test('the rotation and test writers skip a disabled vendor and carry on in order', async () => {
  const { spawn, toggle } = await setup();
  assert.equal((await spawn()).vendor, 'claude');
  assert.equal((await spawn()).vendor, 'codex');
  await toggle('codex', false);
  const got = [];
  for (const mode of ['cheapest', 'rule', 'cheapest']) got.push((await spawn({ mode })).vendor);
  assert.deepEqual(got, ['agy', 'claude', 'agy']);
  const r = await spawn({ testWriter: true });
  assert.deepEqual([r.vendor, r.testWriter.vendor], ['claude', 'agy']);
});

test('a spawn naming a disabled vendor, or a model only it has, is refused', async () => {
  const { spawn, toggle, path, db } = await setup();
  const model = loadModels(path).vendors.codex.models[0].id;
  await toggle('codex', false);
  const refused = /codex is disabled; enable it with `hauptling vendor enable codex` or the Usage page/;
  await assert.rejects(spawn({ vendor: 'codex' }), refused);
  await assert.rejects(spawn({ model }), refused);
  await assert.rejects(spawn({ testWriter: { vendor: 'codex' } }), refused);
  await assert.rejects(spawn({ testWriter: { model } }), refused);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM agents').get().n, 0);
});

test('queued: a rotation-chosen spawn moves off a disabled vendor, an explicit one stays', async () => {
  const { core, spawn, toggle, row, db } = await setup({ max: 1 });
  const running = await spawn({ vendor: 'agy' });
  const auto = await spawn(); // claude, queued behind max_agents
  const chosen = await spawn({ vendor: 'claude' });
  assert.deepEqual([auto.vendor, auto.state, chosen.state], ['claude', 'queued', 'queued']);
  await toggle('claude', false);
  assert.match(core.blockerNote(row(auto.id)), /max_agents/);
  db.prepare('UPDATE delegators SET max_agents = 6').run();
  await core.startAll();
  await settle();
  const renamed = db.prepare("SELECT text FROM events WHERE kind = 'renamed'").get().text;
  assert.match(renamed, /\(claude is disabled, now codex /);
  const moved = row(renamed.split(' → ')[1].split(' ')[0]);
  assert.deepEqual([moved.vendor, moved.state === 'queued'], ['codex', false]);
  assert.notEqual(row(chosen.id).state, 'queued');
  assert.equal(row(chosen.id).vendor, 'claude');
  assert.equal(row(running.id).vendor, 'agy');
});

test('a rotation-chosen spawn never starts on a disabled vendor while no other can take it', async () => {
  const { core, host, spawn, toggle, row, db } = await setup();
  host.signedIn = undefined;
  db.prepare('UPDATE delegators SET max_agents = 1').run();
  const first = await spawn({ vendor: 'agy' });
  const auto = await spawn();
  await toggle('claude', false);
  // Every other vendor is full: it stays, and says why.
  for (const v of ['codex', 'agy']) db.prepare("INSERT INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES ('hl-w1', ?, '5h', 100, NULL, ?)").run(v, new Date().toISOString());
  db.prepare('UPDATE delegators SET max_agents = 6').run();
  await core.startAll();
  await settle();
  assert.deepEqual([row(auto.id).state, row(auto.id).vendor], ['queued', 'claude']);
  assert.match(core.headroomNote(row(auto.id)), /^waiting for headroom \(codex 100% 5h, agy 100% 5h;/);
  assert.ok(row(first.id));
});

test('vendor.enable: admin only, boolean only', async () => {
  const { core } = await setup();
  await assert.rejects(core.call('vendor.enable', { vendor: 'codex', enabled: 'no' }), /true or false/);
  await assert.rejects(core.call('vendor.enable', { vendor: 'codex', enabled: false }, { role: 'agent', agent: 'x' }), /not allowed for workers/);
});

test('POST /dash/vendor toggles a vendor; /dash/usage reports it', async (t) => {
  const { db, core, host, path } = await setup();
  const dashboard = createDashboard({ db, core, host, github: {}, logins: () => [] });
  const server = createServer((req, res) => dashboard.handle(req, res, new URL(req.url, 'http://x')));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const { dashToken } = await import('../src/dashboard.mjs');
  const headers = { cookie: `hl_dash=${dashToken(db)}`, 'x-hauptling': '1', 'content-type': 'application/json' };
  const post = (body) => fetch(`${base}/dash/vendor`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await post({ vendor: 'codex', enabled: false })).status, 200);
  assert.equal(loadModels(path).vendors.codex.enabled, false);
  const usage = await dashboard.usage();
  assert.deepEqual(usage.vendors.map(v => v.enabled), [true, false, true]);
  await post({ vendor: 'claude', enabled: false });
  const last = await post({ vendor: 'agy', enabled: false });
  assert.equal(last.status, 400);
  assert.match((await last.json()).error, /last enabled vendor/);
  // `local` (pi workers) toggles too; it isn't a paid vendor, so it never counts as the last one; its own card.
  assert.equal(usage.localVendor, null, 'no endpoints, not disabled: no card');
  assert.equal((await post({ vendor: 'local', enabled: false })).status, 200);
  assert.equal(loadModels(path).vendors.local.enabled, false);
  assert.deepEqual((await dashboard.usage()).localVendor, { vendor: 'local', enabled: false, endpoints: [] });
  assert.equal((await post({ vendor: 'local', enabled: true })).status, 200);
  assert.equal(loadModels(path).vendors.local, undefined);
});

test('Usage reads a cap set or cleared through the dashboard action', async (t) => {
  const { db, core, host } = await setup();
  const dashboard = createDashboard({ db, core, host, github: {}, logins: () => [] });
  const server = createServer((req, res) => dashboard.handle(req, res, new URL(req.url, 'http://x')));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { dashToken } = await import('../src/dashboard.mjs');
  const headers = { cookie: `hl_dash=${dashToken(db)}`, 'x-hauptling': '1', 'content-type': 'application/json' };
  const base = `http://127.0.0.1:${server.address().port}`;
  const set = (args) => fetch(`${base}/dash/do/models.prefer`, { method: 'POST', headers, body: JSON.stringify({ vendor: 'codex', ...args }) });
  assert.equal((await set({ value: 'cheap' })).status, 200);
  const read = async () => (await (await fetch(`${base}/dash/usage`, { headers })).json()).vendors.find(v => v.vendor === 'codex').vendorPrefer;
  assert.equal(await read(), 'cheap');
  assert.equal((await set({ clear: true })).status, 200);
  assert.equal(await read(), null);
});
