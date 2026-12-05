import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { isQuietEvent, QUIET_HOLD_MS } from '../src/core.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { settle, tempClones } from './clone-fixture.mjs';

// Quiet events and delivery counters (PRD "Leaner long sessions", part A): Docker and gh stubbed.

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

/** One running agent (its report is quiet) and one queued one (pausing and unpausing it makes two quiet events). */
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'hl-quiet-'));
  const clones = tempClones();
  const db = openDb(join(dir, 'hauptling.db'));
  const core = createCore({ db, host: host(), github: { gitAuthEnv: async () => ({}) }, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(dir, 'none.json')), workerUrl: 'http://w', publicUrl: 'http://127.0.0.1:47800', runnerToken: 'RUN', clone: clones.clone });
  const { id: delegator } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 1 });
  const ids = [];
  for (let i = 0; i < 2; i++) ids.push((await core.call('spawn', { delegator, brief: `task ${i}`, vendor: 'claude', mode: 'cheapest' })).id);
  await settle();
  db.prepare('DELETE FROM events').run(); // whatever spawning emitted
  const quiet = async () => { await core.call('pause', { agent: ids[1] }); await core.call('unpause', { agent: ids[1] }); };
  const unread = () => db.prepare('SELECT kind FROM events WHERE consumed_at IS NULL ORDER BY id').all().map(e => e.kind);
  const done = () => { db.close(); rmSync(dir, { recursive: true, force: true }); };
  return { db, core, clones, delegator, ids, quiet, unread, done };
}

test('which events are quiet: no-action kinds, and gate-passed only when the PR merged by itself', () => {
  for (const k of ['parked', 'unparked', 'paused', 'resumed', 'restarted', 'killed', 'renamed', 'held', 'updated', 'mcp-missing', 'gate-cpu-passed', 'gate-failed', 'merge-failed', 'merged-unread']) assert.equal(isQuietEvent(k, 'x'), true, k);
  for (const k of ['report', 'ready', 'merged', 'failed', 'exited', 'handoff-due', 'headroom', 'gate-error', 'report-failed', 'signin-lost', 'tests-ready', 'api-exhausted']) assert.equal(isQuietEvent(k, 'x'), false, k);
  assert.equal(isQuietEvent('gate-passed', 'a1 gate tests passed; PR https://github.com/o/r/pull/3 merged'), true);
  assert.equal(isQuietEvent('gate-passed', 'a1 tests passed; run `hauptling merge a1` to merge b into main'), false);
});

test('done reports are quiet, partial reports wake, sibling merges are quiet, and the last merge wakes', async () => {
  const s = await setup();
  const events = () => s.db.prepare('SELECT kind, quiet, data FROM events ORDER BY id').all();
  s.core.emit(s.delegator, s.ids[0], 'report', 'done', undefined, { status: 'done' });
  assert.equal(events().find(e => e.kind === 'report')?.quiet, 1);
  s.core.emit(s.delegator, s.ids[1], 'report', 'partial', undefined, { status: 'partial' });
  const partial = events().filter(e => e.kind === 'report').at(-1);
  assert.equal(partial.quiet, 0);
  // Model the broker's merged row transition before its event, as the landing flow does.
  s.db.prepare("UPDATE agents SET state = 'merged' WHERE id = ?").run(s.ids[0]);
  s.core.emit(s.delegator, s.ids[0], 'merged', 'first merged');
  assert.equal(events().filter(e => e.kind === 'merged').at(-1).quiet, 1);
  s.db.prepare("UPDATE agents SET state = 'merged' WHERE id = ?").run(s.ids[1]);
  s.core.emit(s.delegator, s.ids[1], 'merged', 'last merged');
  const last = events().filter(e => e.kind === 'merged').at(-1);
  assert.equal(last.quiet, 0);
  assert.equal(JSON.parse(last.data).wake, true);
  s.done();
});

test('quiet events do not end a wait; they come with the next waking event, in order', async () => {
  const s = await setup();
  await s.quiet();
  assert.deepEqual(s.unread(), ['paused', 'resumed']);
  const t0 = Date.now();
  assert.deepEqual((await s.core.call('wait', { delegator: s.delegator, timeout: 0.15 })).events, [], 'held back');
  assert.ok(Date.now() - t0 >= 140, 'it waited out its timeout');
  const pending = s.core.call('wait', { delegator: s.delegator, timeout: 5 });
  await settle();
  await s.quiet();
  await s.core.call('report', { text: 'done' }, { role: 'agent', agent: s.ids[0] });
  const kinds = (await pending).events.map(e => e.kind);
  assert.deepEqual(kinds.slice(0, 4), ['paused', 'resumed', 'paused', 'resumed']);
  assert.ok(kinds.includes('report'));
  s.done();
});

test('quiet events are delivered once the oldest has waited the hold time, also to a wait already running', async () => {
  const s = await setup();
  await s.quiet();
  const age = (ms) => s.db.prepare('UPDATE events SET at = ? WHERE consumed_at IS NULL').run(new Date(Date.now() - ms).toISOString());
  age(QUIET_HOLD_MS + 1000);
  assert.deepEqual((await s.core.call('wait', { delegator: s.delegator, timeout: 1 })).events.map(e => e.kind), ['paused', 'resumed']);
  await s.quiet();
  age(QUIET_HOLD_MS - 100);
  const t0 = Date.now();
  assert.equal((await s.core.call('wait', { delegator: s.delegator, timeout: 5 })).events.length, 2);
  assert.ok(Date.now() - t0 < 2000, 'returned when the hold ran out, not at the timeout');
  s.done();
});

test('delegator stats: events, bytes and wake-ups per kind; an empty timeout counts unless --until-event', async () => {
  const s = await setup();
  await s.quiet();
  s.core.emit(s.delegator, s.ids[0], 'report', 'done', undefined, { status: 'done' });
  s.core.emit(s.delegator, s.ids[0], 'ready', 'ready');
  const got = (await s.core.call('wait', { delegator: s.delegator, timeout: 1 })).events;
  let returned = 1;
  await settle(4);
  while ((await s.core.call('wait', { delegator: s.delegator, timeout: 0.01, untilEvent: true })).events.length) returned++;
  await s.core.call('wait', { delegator: s.delegator, timeout: 0.01 });
  await s.quiet();
  const r = await s.core.call('delegator.stats', { delegator: s.delegator });
  const by = Object.fromEntries(r.kinds.map(k => [k.kind, k]));
  assert.deepEqual([by.paused?.events ?? 0, by.paused?.wakes ?? 0, by.report?.events ?? 0, by.report?.wakes ?? 0, by.ready?.wakes ?? 0], [1, 0, 1, 0, 1]);
  const bytes = (kind) => got.filter(e => e.kind === kind).reduce((n, e) => n + Buffer.byteLength(`[${e.kind}] ${e.text}\n`), 0);
  assert.equal(by.paused.bytes, bytes('paused'));
  assert.equal(r.kinds.reduce((n, k) => n + k.wakes, 0), returned, 'one wake-up per wait that returned events');
  assert.equal(r.timeouts, 1);
  assert.equal(r.held, 2);
  s.done();
});
