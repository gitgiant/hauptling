import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, kvGet } from '../src/db.mjs';
import { createCore, PROGRESS_NOTE } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

// Worker context rotation (PRD "Leaner long sessions", part C): Docker and gh stubbed.

function fakeHost() {
  const starts = [];
  const state = { noteMtime: null, brief: null };
  return {
    starts, state,
    workRoot: '/hl/work',
    async run(slot, argv, opts = {}) {
      const g = argv[0] === 'git' ? argv.slice(3) : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'rev-parse') return { stdout: 'abc1234def\n' };
      if (argv[0] === 'cat') throw new Error('no file');
      if (argv[0] === 'stat') { if (argv.at(-1).endsWith(PROGRESS_NOTE) && state.noteMtime) return { stdout: `${state.noteMtime}\n` }; throw new Error('no such file'); }
      if (argv[0] === 'sh') state.brief = opts.input;
      return { stdout: '' };
    },
    async startWorker(o) { starts.push(o); },
    async restartWorker() { return false; },
    async stopWorker() {}, async pauseWorker() {}, async unpauseWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    saveSession() { return []; }, restoreSession() { return []; }, dropSession() {}, attachArgv: () => [],
  };
}

const settle = () => new Promise(r => setTimeout(r, 20));

async function setup() {
  const db = openDb(':memory:');
  const host = fakeHost();
  const core = createCore({ db, host, github: { gitAuthEnv: async () => ({}), prFind: async () => null }, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, models: () => loadModels(join(tmpdir(), 'none.json')),
    workerUrl: 'http://w', runnerToken: 'RUNNER', parkDelayMs: 0, log: (m) => process.env.LOG && console.error(m) });
  await core.call('slots.set', { slots: ['hl-w1'] });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'the task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'sess-1' }, who);
  const reading = (pct) => core.call('usage.report', { vendor: 'claude', payload: { context_window: { used_percentage: pct } } }, who);
  const mails = () => db.prepare('SELECT text FROM mail WHERE recipient = ?').all(id).map(m => m.text);
  const stop = async () => { await core.call('hook', { vendor: 'claude', event: 'Stop' }, who); await settle(); };
  const noteNow = () => { host.state.noteMtime = Math.ceil(Date.now() / 1000) + 1; };
  return { db, host, core, id, row, who, reading, mails, stop, noteNow };
}

test('at 60% one mail asks for the progress note', async () => {
  const s = await setup();
  await s.reading(50);
  assert.deepEqual(s.mails(), []);
  await s.reading(64);
  await s.reading(80);
  assert.equal(s.mails().length, 1);
  assert.match(s.mails()[0], /context window is at 64%.*\.hauptling\/progress\.md.*end your turn/);
  assert.ok(kvGet(s.db, `rotate-worker:${s.id}`));
});

test('idle with a note newer than the mail: restarted fresh, no session resume, brief asks for the note', async () => {
  const s = await setup();
  await s.reading(65);
  s.db.prepare('UPDATE mail SET seen_at = ? WHERE recipient = ?').run(new Date().toISOString(), s.id); // it read the mail
  const before = s.host.starts.length;
  await s.stop(); // idle, but no note yet
  assert.equal(s.host.starts.length, before, 'no note: not rotated');
  s.noteNow();
  await s.stop();
  assert.equal(s.host.starts.length, before + 1, 'restarted');
  const o = s.host.starts.at(-1);
  assert.equal(o.resumeArgv, undefined, 'fresh: the vendor session is not resumed');
  assert.match(s.host.state.brief, /restarted fresh.*progress\.md/s);
  assert.match(s.host.state.brief, /the task/);
  assert.equal(kvGet(s.db, `rotate-worker:${s.id}`), null);
});

test('not while its own test job runs, nor once it reported', async () => {
  const s = await setup();
  await s.reading(65);
  s.db.prepare('UPDATE mail SET seen_at = ? WHERE recipient = ?').run(new Date().toISOString(), s.id);
  s.noteNow();
  s.db.prepare("INSERT INTO tests (id, agent, requester, repo, sha, timeout_s, round, state, created_at) VALUES ('t1', ?, ?, 'gitgiant/demo', 'abc', 60, 1, 'running', ?)").run(s.id, s.id, new Date().toISOString());
  const before = s.host.starts.length;
  await s.stop();
  assert.equal(s.host.starts.length, before, 'test job running');
  s.db.prepare("UPDATE tests SET state = 'done'").run();
  s.db.prepare("UPDATE agents SET state = 'done' WHERE id = ?").run(s.id);
  assert.equal(await s.core.rotateWorker(s.id), false);
  assert.equal(kvGet(s.db, `rotate-worker:${s.id}`), null, 'a worker that reported is not rotated');
});

test('agy has no trigger', async () => {
  const s = await setup();
  s.db.prepare("UPDATE agents SET vendor = 'agy' WHERE id = ?").run(s.id);
  await s.core.call('usage.report', { vendor: 'agy', payload: { context_window: { used_percentage: 90 } } }, s.who);
  assert.deepEqual(s.mails(), []);
});
