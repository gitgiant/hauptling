import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, kvGet } from '../src/db.mjs';
import { createCore, ROTATE_QUIET_MS } from '../src/core.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

// Context rotation of `delegator run` delegators (PRD "Leaner long sessions", part C): tmux sessions faked.

const SID = 'dlg-gitgiant-demo-1a2b';

async function setup({ contextPct } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-rotate-'));
  const db = openDb(join(dir, 'hauptling.db'));
  const sessions = { pane: 'idle prompt', restarts: [], async screen() { return sessions.pane; }, async restart(sid) { sessions.restarts.push(sid); return { sid }; }, async endAfterExit() {}, async list() { return []; } };
  const host = { async run() { return { stdout: '' }; } };
  const core = createCore({ db, host, settings: staticSettings(contextPct == null ? {} : { contextPct }), sessions, github: { gitAuthEnv: async () => ({}) }, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(dir, 'none.json')), workerUrl: 'http://w', publicUrl: 'http://127.0.0.1:47800', runnerToken: 'RUN' });
  const { id: delegator } = await core.call('delegator.start', { repo: 'gitgiant/demo', cli: 'claude', tmux: SID });
  const reading = (pct, session = SID) => core.call('usage.host', { vendor: 'claude', payload: { context_window: { used_percentage: pct } }, session });
  const dues = () => db.prepare("SELECT text FROM events WHERE kind = 'handoff-due'").all().map(e => e.text);
  const done = () => { db.close(); rmSync(dir, { recursive: true, force: true }); };
  return { db, core, sessions, delegator, reading, dues, done };
}

test('a reading at 60% sends one [handoff-due]; below it, or from another session, none', async () => {
  const s = await setup();
  await s.reading(59);
  await s.reading(90, 'dlg-other-ffff'); // no delegator paired with it
  await s.reading(70, null); // a host CLI without the marker
  assert.deepEqual(s.dues(), []);
  await s.reading(61);
  await s.reading(75);
  assert.equal(s.dues().length, 1, 'once per session');
  assert.match(s.dues()[0], /context window at 61%.*end your turn/);
  assert.ok(kvGet(s.db, `rotate:${s.delegator}`));
  s.done();
});

test('contextPct in the config moves the threshold', async () => {
  const s = await setup({ contextPct: 40 });
  await s.reading(45);
  assert.equal(s.dues().length, 1);
  s.done();
});

test('restarts only after the handoff and a pane quiet for 20 s', async () => {
  const s = await setup();
  await s.reading(65);
  const t = Date.now();
  assert.deepEqual(await s.core.rotateDue(t + ROTATE_QUIET_MS * 2), [], 'no handoff yet');
  await s.core.call('handoff', { delegator: s.delegator, text: 'goal, state, next' });
  assert.deepEqual(await s.core.rotateDue(t), [], 'first look at the pane');
  s.sessions.pane = 'still typing';
  assert.deepEqual(await s.core.rotateDue(t + ROTATE_QUIET_MS), [], 'pane changed: the clock starts again');
  assert.deepEqual(await s.core.rotateDue(t + ROTATE_QUIET_MS + 5e3), [], 'quiet, but not long enough');
  assert.deepEqual(await s.core.rotateDue(t + 2 * ROTATE_QUIET_MS), [s.delegator]);
  assert.deepEqual(s.sessions.restarts, [SID]);
  assert.equal(kvGet(s.db, `rotate:${s.delegator}`), null, 'cleared: the next session can be rotated again');
  await s.reading(10);
  await s.reading(62);
  assert.equal(s.dues().length, 2);
  s.done();
});

test('a handoff written before the trigger does not count', async () => {
  const s = await setup();
  await s.core.call('handoff', { delegator: s.delegator, text: 'old note' });
  s.db.prepare("UPDATE delegators SET handoff_at = '2000-01-01T00:00:00.000Z'").run();
  await s.reading(65);
  const t = Date.now();
  await s.core.rotateDue(t);
  assert.deepEqual(await s.core.rotateDue(t + ROTATE_QUIET_MS), []);
  assert.deepEqual(s.sessions.restarts, []);
  s.done();
});

test('a low reading while a rotation waits (a fresh CLI started otherwise) clears it', async () => {
  const s = await setup();
  await s.reading(65);
  await s.reading(20);
  assert.equal(kvGet(s.db, `rotate:${s.delegator}`), null);
  s.done();
});

test('an ended delegator is not rotated', async () => {
  const s = await setup();
  await s.reading(65);
  await s.core.call('handoff', { delegator: s.delegator, text: 'note' });
  await s.core.call('delegator.end', { delegator: s.delegator });
  const t = Date.now();
  await s.core.rotateDue(t);
  assert.deepEqual(await s.core.rotateDue(t + ROTATE_QUIET_MS), []);
  assert.deepEqual(s.sessions.restarts, []);
  s.done();
});
