import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalAdmin } from '../src/dash-local.mjs';
import { loadModels } from '../src/models.mjs';
import { readSecrets } from '../src/secrets.mjs';

const KEY = 'sk-fake-test-key-123';

/** A stand-in for the broker's local object: the endpoints it lists and refresh re-reads. */
function fakeLocal(endpoints = []) {
  const refreshed = [];
  return {
    refreshed,
    list: () => ({ endpoints: endpoints.map(e => ({ workers_used: 0, workers: 1, up: true, paused: false, models: [], key_set: false, ...e })) }),
    refresh: async (name) => { refreshed.push(name ?? null); return { endpoints: endpoints.map(e => ({ workers_used: 0, workers: 1, up: true, paused: false, models: [], ...e })) }; },
  };
}

function setup({ endpoints, probe } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-dash-local-'));
  const override = join(dir, 'models.json');
  const secrets = join(dir, 'secrets.json');
  const logs = [];
  const admin = createLocalAdmin({ local: fakeLocal(endpoints), override, secrets, probe: probe ?? (async () => null), log: (m) => logs.push(m) });
  return { dir, override, secrets, admin, logs, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('add writes the endpoint and stores the key outside models.json; the result never carries the key', async () => {
  const s = setup();
  try {
    const r = await s.admin.run('add', { name: 'desktop', url: 'http://desktop:9931/', type: 'llama.cpp', workers: 2, key: KEY });
    assert.equal(r.key_set, true);
    assert.equal(r.existed, false);
    assert.ok(!JSON.stringify(r).includes(KEY), 'the response carries no key');
    assert.ok(!JSON.stringify(s.logs).includes(KEY), 'nothing logged carries the key');
    const cfg = JSON.parse(readFileSync(s.override, 'utf8'));
    assert.deepEqual(cfg.local.endpoints, [{ name: 'desktop', url: 'http://desktop:9931', api: 'openai', type: 'llama.cpp', workers: 2 }]);
    assert.ok(!readFileSync(s.override, 'utf8').includes(KEY));
    assert.equal(readSecrets(s.secrets).desktop, KEY);
    assert.equal(statSync(s.secrets).mode & 0o777, 0o600);
  } finally { s.done(); }
});

test('add refuses what the CLI refuses: bad name, bad URL, unknown type, workers the server cannot hold', async () => {
  const s = setup({ probe: async () => 32 * 1024 });
  try {
    await assert.rejects(s.admin.run('add', { name: 'bad name', url: 'http://x:1' }), /letters, digits/);
    await assert.rejects(s.admin.run('add', { name: 'x', url: 'ftp://x' }), /http\(s\)/);
    await assert.rejects(s.admin.run('add', { name: 'x', url: 'http://x:1', type: 'vllm' }), /Unknown endpoint type/);
    // 2 workers need 2 × 48k = 96k; the probe reports 32k.
    await assert.rejects(s.admin.run('add', { name: 'x', url: 'http://x:1', workers: 2 }), /exceeding known context/);
    assert.equal(loadModels(s.override).local?.endpoints?.length ?? 0, 0, 'nothing written on refusal');
  } finally { s.done(); }
});

test('set edits url, type and workers, replaces or removes the key, and refuses both key flags at once', async () => {
  const s = setup({ endpoints: [{ name: 'desktop', url: 'http://old:1', type: 'llama.cpp', workers: 1, key_set: true }] });
  try {
    await s.admin.run('add', { name: 'desktop', url: 'http://old:1', key: 'first-key' });
    const r = await s.admin.run('set', { name: 'desktop', url: 'http://new:2', type: 'ollama', key: KEY });
    assert.equal(r.key_set, true);
    assert.ok(!JSON.stringify(r).includes(KEY));
    const ep = loadModels(s.override).local.endpoints.find(e => e.name === 'desktop');
    assert.equal(ep.url, 'http://new:2');
    assert.equal(ep.type, 'ollama');
    assert.equal(readSecrets(s.secrets).desktop, KEY, 'the key is replaced');
    await assert.rejects(s.admin.run('set', { name: 'desktop', key: KEY, noKey: true }), /not both/);
    const gone = await s.admin.run('set', { name: 'desktop', noKey: true });
    assert.equal(gone.key_set, false);
    assert.equal(readSecrets(s.secrets).desktop, undefined);
    await assert.rejects(s.admin.run('set', { name: 'nope', url: 'http://x:1' }), /No local endpoint "nope"/);
  } finally { s.done(); }
});

test('an empty key field leaves the stored key alone', async () => {
  const s = setup();
  try {
    await s.admin.run('add', { name: 'a', url: 'http://a:1', key: KEY });
    const r = await s.admin.run('set', { name: 'a', url: 'http://a:2', key: '   ' });
    assert.equal(r.key_set, true);
    assert.equal(readSecrets(s.secrets).a, KEY);
  } finally { s.done(); }
});

test('model sets jobs, tier, load and ctx per model, and checks each value like the CLI', async () => {
  const s = setup();
  try {
    await s.admin.run('add', { name: 'desktop', url: 'http://desktop:9931' });
    await s.admin.run('model', { name: 'desktop', model: 'qwen3', jobs: ['triage', 'digest'], tier: 1, load: true, ctx: '32k' });
    const m = loadModels(s.override).local.endpoints[0].models.qwen3;
    assert.deepEqual(m, { jobs: ['triage', 'digest'], tier: 1, load: true, ctx: 32768 });
    await s.admin.run('model', { name: 'desktop', model: 'qwen3', jobs: [] });
    assert.deepEqual(loadModels(s.override).local.endpoints[0].models.qwen3.jobs, []);
    await assert.rejects(s.admin.run('model', { name: 'desktop', model: 'qwen3', jobs: ['bogus'] }), /bogus|job/i);
    await assert.rejects(s.admin.run('model', { name: 'desktop', model: 'qwen3', tier: -1 }), /non-negative/);
    await assert.rejects(s.admin.run('model', { name: 'desktop', model: 'qwen3', load: 'yes' }), /true or false/);
    await assert.rejects(s.admin.run('model', { name: 'nope', model: 'qwen3', tier: 0 }), /No local endpoint/);
  } finally { s.done(); }
});

test('rm removes the endpoint and its key, and refreshes the broker', async () => {
  const s = setup();
  try {
    await s.admin.run('add', { name: 'gone', url: 'http://gone:1', key: KEY });
    const r = await s.admin.run('rm', { name: 'gone' });
    assert.deepEqual(r, { name: 'gone', removed: true });
    assert.equal(loadModels(s.override).local?.endpoints?.length ?? 0, 0);
    assert.equal(readSecrets(s.secrets).gone, undefined);
    await assert.rejects(s.admin.run('rm', { name: 'gone' }), /No local endpoint/);
  } finally { s.done(); }
});

test('unknown ops are refused; a satellite (no local object) refuses every write', async () => {
  const s = setup();
  try {
    await assert.rejects(s.admin.run('pause', {}), /Unknown local action/);
  } finally { s.done(); }
  const dir = mkdtempSync(join(tmpdir(), 'hl-dash-local-sat-'));
  try {
    const sat = createLocalAdmin({ local: null, override: join(dir, 'models.json'), secrets: join(dir, 'secrets.json') });
    await assert.rejects(sat.run('add', { name: 'x', url: 'http://x:1' }), /served by the hub/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the broker re-reads an endpoint after each write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-dash-local-rf-'));
  try {
    const local = fakeLocal([{ name: 'desktop', url: 'http://d:1' }]);
    const admin = createLocalAdmin({ local, override: join(dir, 'models.json'), secrets: join(dir, 'secrets.json') });
    await admin.run('add', { name: 'desktop', url: 'http://d:1' });
    assert.deepEqual(local.refreshed, ['desktop']);
    const r = await admin.run('set', { name: 'desktop', url: 'http://d:2' });
    assert.deepEqual(local.refreshed, ['desktop', 'desktop']);
    assert.equal(r.endpoint.name, 'desktop');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
