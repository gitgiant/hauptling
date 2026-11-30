import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore, isQuietEvent, QUIET_HOLD_MS } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

// Quiet events and delivery counters (PRD "Leaner long sessions", part A): Docker and gh stubbed.

const host = () => ({
  workRoot: '/hl/work',
  async run(slot, argv) {
    if (argv[0] === 'git' && argv[3] === 'rev-parse') return { stdout: 'main\n' };
    if (argv[0] === 'cat') throw new Error('no file');
    return { stdout: '' };
  },
  async startWorker() {}, async stopWorker() {}, async tmuxType() {}, async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
  async pauseWorker() { throw new Error('nothing to freeze'); }, async unpauseWorker() { throw new Error('nothing to thaw'); },
  dropSession() {}, saveSession() { return []; }, attachArgv: () => [],
});
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

/** One running agent (its report wakes) and one queued one (pausing and unpausing it makes two quiet events). */
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'hl-quiet-'));
  const db = openDb(join(dir, 'hauptling.db'));
  const core = createCore({ db, host: host(), github: { gitAuthEnv: async () => ({}) }, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(dir, 'none.json')), workerUrl: 'http://w', publicUrl: 'http://127.0.0.1:47800', runnerToken: 'RUN' });
  const { id: delegator } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 1 });
  const ids = [];
  for (let i = 0; i < 2; i++) ids.push((await core.call('spawn', { delegator, brief: `task ${i}`, vendor: 'claude', mode: 'cheapest' })).id);
  await tick();
  db.prepare('DELETE FROM events').run(); // whatever spawning emitted
  const quiet = async () => { await core.call('pause', { agent: ids[1] }); await core.call('unpause', { agent: ids[1] }); };
  const unread = () => db.prepare('SELECT kind FROM events WHERE consumed_at IS NULL ORDER BY id').all().map(e => e.kind);
  const done = () => { db.close(); rmSync(dir, { recursive: true, force: true }); };
  return { db, core, delegator, ids, quiet, unread, done };
}

test('which events are quiet: no-action kinds, and gate-passed only when the PR merged by itself', () => {
  for (const k of ['parked', 'unparked', 'paused', 'resumed', 'restarted', 'killed', 'renamed', 'held', 'updated', 'mcp-missing', 'gate-cpu-passed', 'gate-failed', 'merge-failed', 'merged-unread']) assert.equal(isQuietEvent(k, 'x'), true, k);
  for (const k of ['report', 'ready', 'merged', 'failed', 'exited', 'handoff-due', 'headroom', 'gate-error', 'report-failed', 'signin-lost', 'tests-ready', 'api-exhausted']) assert.equal(isQuietEvent(k, 'x'), false, k);
  assert.equal(isQuietEvent('gate-passed', 'a1 gate tests passed; PR https://github.com/o/r/pull/3 merged'), true);
  assert.equal(isQuietEvent('gate-passed', 'a1 tests passed; run `hauptling merge a1` to merge b into main'), false);
});

test('quiet events do not end a wait; they come with the next waking event, in order', async () => {
  const s = await setup();
  await s.quiet();
  assert.deepEqual(s.unread(), ['paused', 'resumed']);
  const t0 = Date.now();
  assert.deepEqual((await s.core.call('wait', { delegator: s.delegator, timeout: 0.15 })).events, [], 'held back');
  assert.ok(Date.now() - t0 >= 140, 'it waited out its timeout');
  const pending = s.core.call('wait', { delegator: s.delegator, timeout: 5 });
  await tick();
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
  await s.core.call('report', { text: 'done' }, { role: 'agent', agent: s.ids[0] });
  const got = (await s.core.call('wait', { delegator: s.delegator, timeout: 1 })).events;
  let returned = 1; // what the report set off (its gate) may follow
  await tick(100);
  while ((await s.core.call('wait', { delegator: s.delegator, timeout: 0.01, untilEvent: true })).events.length) returned++;
  await s.core.call('wait', { delegator: s.delegator, timeout: 0.01 });
  await s.quiet();
  const r = await s.core.call('delegator.stats', { delegator: s.delegator });
  const by = Object.fromEntries(r.kinds.map(k => [k.kind, k]));
  assert.deepEqual([by.paused.events, by.paused.wakes, by.report.events, by.report.wakes], [1, 0, 1, 1]);
  const bytes = (kind) => got.filter(e => e.kind === kind).reduce((n, e) => n + Buffer.byteLength(`[${e.kind}] ${e.text}\n`), 0);
  assert.equal(by.paused.bytes, bytes('paused'));
  assert.equal(r.kinds.reduce((n, k) => n + k.wakes, 0), returned, 'one wake-up per wait that returned events');
  assert.equal(r.timeouts, 1);
  assert.equal(r.held, 2);
  s.done();
});
