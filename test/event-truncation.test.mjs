import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { settle, tempClones } from './clone-fixture.mjs';

const host = () => ({
  workRoot: '/hl/work',
  async run(slot, argv) {
    if (argv[0] === 'cat') throw new Error('no file');
    return { stdout: '' };
  },
  async startWorker() {}, async stopWorker() {}, async tmuxType() {}, async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
  async pauseWorker() { throw new Error('nothing to freeze'); }, async unpauseWorker() { throw new Error('nothing to thaw'); },
  dropSession() {}, saveSession() { return []; }, attachArgv: () => [],
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'hl-event-trunc-'));
  const clones = tempClones();
  const db = openDb(join(dir, 'hauptling.db'));
  const core = createCore({ db, host: host(), github: { gitAuthEnv: async () => ({}) }, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(dir, 'none.json')), workerUrl: 'http://w', publicUrl: 'http://127.0.0.1:47800', runnerToken: 'RUN', clone: clones.clone });
  return { dir, db, core, clones, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** Build a flaky-event-like payload that exceeds 4000 bytes. */
function bigPayload() {
  const tests = [];
  for (let i = 0; i < 50; i++) {
    tests.push(`test/quiet-events.test.mjs: test case ${i} - this is a very long test description that goes on for a while and keeps going`);
  }
  return { status: 'flaky', tests, summary: 'Multiple tests exhibit flaky behaviour across different PRs and various environments with different configurations' };
}

test('oversized event data round-trips as valid JSON under the limit', async () => {
  const s = setup();
  const { id: delegator } = await s.core.call('delegator.start', { repo: 'gitgiant/demo', max: 1 });
  await settle();
  const payload = bigPayload();
  s.core.emit(delegator, 'a1', 'flaky', 'flaky tests detected', undefined, payload);

  // Check the stored data is valid JSON and under the limit
  const row = s.db.prepare('SELECT data FROM events WHERE kind = ?').get('flaky');
  assert.ok(row.data, 'event data was stored');
  assert.ok(row.data.length <= 4000, `stored data is ≤ 4000 bytes (got ${row.data.length})`);
  const parsed = JSON.parse(row.data);
  assert.equal(typeof parsed, 'object', 'stored data is valid JSON');
  assert.ok(parsed.tests?.more !== undefined, 'arrays were truncated (has more marker)');
  assert.ok(parsed.tests?.items?.length < payload.tests.length, 'array was shortened');

  // Check it round-trips through wait
  const { events } = await s.core.call('wait', { delegator, timeout: 0, all: true });
  assert.ok(events.some(e => e.kind === 'flaky'), 'flaky event reached wait');
  const flakyEvent = events.find(e => e.kind === 'flaky');
  assert.equal(flakyEvent.data.status, 'flaky', 'data parsed correctly through wait');
  s.done();
});

test('stored invalid JSON data does not break wait', async () => {
  const s = setup();
  const { id: delegator } = await s.core.call('delegator.start', { repo: 'gitgiant/demo', max: 1 });
  await settle();

  // Manually insert an invalid JSON data row (simulating a pre-existing bad row)
  s.db.prepare("INSERT INTO events (delegator, agent, kind, text, at, quiet, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(delegator, 'a1', 'bad-event', 'this event has broken data', new Date().toISOString(), 0, '{"broken": "string');

  // wait should still work and return the event with data: null
  const { events } = await s.core.call('wait', { delegator, timeout: 0, all: true });
  assert.ok(events.some(e => e.kind === 'bad-event'), 'wait returned the bad-event');
  const badEvent = events.find(e => e.kind === 'bad-event');
  assert.equal(badEvent.data, undefined, 'invalid JSON data yields no data property');

  // Also verify a normal event alongside it still works fine
  s.core.emit(delegator, 'a1', 'normal-event', 'all good', undefined, { status: 'ok', count: 42 });
  const { events: events2 } = await s.core.call('wait', { delegator, timeout: 0, all: true });
  assert.ok(events2.some(e => e.kind === 'normal-event'), 'normal events still parse correctly');
  const normalEvent = events2.find(e => e.kind === 'normal-event');
  assert.equal(normalEvent.data.status, 'ok');
  assert.equal(normalEvent.data.count, 42);
  s.done();
});

test('null fields in oversized payloads do not crash emit()', async () => {
  const s = setup();
  const { id: delegator } = await s.core.call('delegator.start', { repo: 'gitgiant/demo', max: 1 });
  await settle();

  // Build a payload that is oversized and has null fields (triggers the typeof null === 'object' path)
  const hugePayload = { items: [] };
  for (let i = 0; i < 200; i++) {
    hugePayload.items.push({ id: i, name: `test ${i}`, description: `This is a detailed description for item number ${i} that makes the payload much larger than the limit to ensure truncation happens`, value: null });
  }
  hugePayload.extra = `padding string ${'x'.repeat(800)}`;

  s.core.emit(delegator, 'a1', 'null-event', 'null fields in large payload', undefined, hugePayload);

  const row = s.db.prepare('SELECT data FROM events WHERE kind = ?').get('null-event');
  assert.ok(row.data, 'event data was stored');
  assert.ok(row.data.length <= 4000, `stored data is ≤ 4000 bytes (got ${row.data.length})`);
  const parsed = JSON.parse(row.data);
  // The null values are preserved as-is; the key assertion is that it round-trips without crashing
  assert.equal(typeof parsed, 'object');
  assert.equal(parsed.items?.more, 190, 'array was truncated with more marker');
  assert.ok(parsed.items?.items?.every(i => i.value === null), 'null values preserved in truncated array');
  s.done();
});

test('very large object falls back to truncated marker when structure itself exceeds limit', async () => {
  const s = setup();
  const { id: delegator } = await s.core.call('delegator.start', { repo: 'gitgiant/demo', max: 1 });
  await settle();

  // Create a payload with many top-level keys that would be huge even truncated
  const hugePayload = {};
  for (let i = 0; i < 100; i++) {
    hugePayload[`key_${i}`] = `this is a very long string value that contributes significantly to the total size of the payload object and ensures it exceeds the event data limit by a lot`;
  }

  s.core.emit(delegator, 'a1', 'big-event', 'huge payload', undefined, hugePayload);

  const row = s.db.prepare('SELECT data FROM events WHERE kind = ?').get('big-event');
  assert.ok(row.data, 'event data was stored');
  assert.ok(row.data.length <= 4000, `stored data is ≤ 4000 bytes (got ${row.data.length})`);
  const parsed = JSON.parse(row.data);
  assert.ok(parsed.truncated, 'very large objects get the truncated marker');
  s.done();
});
