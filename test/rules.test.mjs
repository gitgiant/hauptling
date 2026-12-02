// Rules engine (PRD "Software Factory" part 3, deterministic core): routine events acted on by the broker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { classifyFailure, ruleFor, RULES } from '../src/rules.mjs';

const settle = (ms = 30) => new Promise(r => setTimeout(r, ms));

function fakeHost() {
  const calls = [];
  return {
    calls, cli: 'up', restartFails: false,
    workRoot: '/hl/work',
    async run(user, argv) {
      calls.push(argv.join(' '));
      const g = argv[0] === 'git' ? argv.slice(3) : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'symbolic-ref') return { stdout: 'origin/main\n' };
      if (g?.[0] === 'rev-parse') return { stdout: 'abc1234\n' };
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker({ id }) { calls.push(`start ${id}`); if (this.restartFails && calls.some(c => c === `restartWorker ${id}`)) throw new Error('docker: no such image'); },
    async restartWorker({ id }) { calls.push(`restartWorker ${id}`); return false; },
    async stopWorker(slot, id) { calls.push(`stop ${id}`); },
    async tmuxType() {},
    async tmuxAlive() { return this.cli === 'up'; },
    async cliState() { return this.cli; },
    async tmuxCapture() { return ''; },
    attachArgv: () => [],
    async hostGit() { return 'main'; },
  };
}

async function setup({ rules = true } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const toasts = [];
  const core = createCore({ db, host, github: { gitAuthEnv: async () => ({}) }, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: t => toasts.push(t), models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  const { id: d } = await core.call('delegator.start', { repo: 'x/y', rules });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  db.prepare('DELETE FROM events').run();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const events = () => db.prepare('SELECT kind, text, quiet, data FROM events ORDER BY id').all().map(e => ({ ...e, data: e.data ? JSON.parse(e.data) : null }));
  return { db, host, core, toasts, d, id, row, events };
}

test('failure classes: foreign error texts map to a fixed class; anything else to none', () => {
  assert.equal(classifyFailure('write /x: no space left on device'), 'disk');
  assert.equal(classifyFailure('container OOMKilled (exit code 137)'), 'oom');
  assert.equal(classifyFailure('429 Too Many Requests'), 'rate');
  assert.equal(classifyFailure('getaddrinfo EAI_AGAIN github.com'), 'network');
  assert.equal(classifyFailure('Error: brief is empty'), null);
  assert.equal(classifyFailure(undefined), null);
});

test('ruleFor: reads typed fields only, respects each limit, and start falls back to respawn', () => {
  const at = (n) => () => n;
  assert.equal(ruleFor({ kind: 'exited', data: null }), null, 'no data, no rule');
  assert.equal(ruleFor({ kind: 'exited', data: { noRule: true } }), null);
  assert.equal(ruleFor({ kind: 'exited', data: {} }).action, 'restart');
  assert.equal(ruleFor({ kind: 'exited', data: {}, count: at(1) }), null, 'exited: once');
  assert.equal(ruleFor({ kind: 'failed', data: { cause: 'start-stuck' } }).action, 'restart');
  const counts = { start: 1 };
  assert.equal(ruleFor({ kind: 'failed', data: { cause: 'no-cli' }, count: k => counts[k] || 0 }).action, 'respawn');
  assert.equal(ruleFor({ kind: 'failed', data: { cause: 'no-cli' }, count: () => 1 }), null);
  const net = ruleFor({ kind: 'failed', data: { cause: 'failed', error: 'ECONNRESET' } });
  assert.deepEqual([net.action, net.delayMs], ['restart', RULES.network.delayMs]);
  assert.equal(ruleFor({ kind: 'failed', data: { cause: 'failed', error: 'ENOSPC' } }).action, 'wake');
  assert.equal(ruleFor({ kind: 'failed', data: { cause: 'failed', error: 'bad brief' } }), null);
  assert.equal(ruleFor({ kind: 'stuck', data: { cause: 'stalled' } }).key, 'unstick:stalled', 'unstick counts per cause');
  assert.equal(ruleFor({ kind: 'stuck', data: { cause: 'stalled' }, count: k => (k === 'unstick:stalled' ? 1 : 0) }), null);
  assert.equal(ruleFor({ kind: 'stuck', data: { cause: 'agent-cli-gone' } }), null);
  assert.equal(ruleFor({ kind: 'gate-passed', data: { local: true } }).action, 'merge');
  assert.equal(ruleFor({ kind: 'gate-passed', data: { merged: true } }), null);
  assert.equal(ruleFor({ kind: 'report', data: { status: 'done' } }), null, 'judgment events have no rule');
});

test('[exited] with rules on: the broker restarts it and the event is quiet; the second exit wakes the delegator', async () => {
  const s = await setup();
  s.host.cli = 'gone';
  await s.core.watch();
  await settle(60);
  let ev = s.events();
  assert.equal(ev[0].kind, 'exited');
  assert.equal(ev[0].quiet, 1);
  assert.match(ev[0].text, /→ restarting \(rules\)$/);
  assert.equal(ev[0].data.rule, 'exited');
  assert.ok(s.host.calls.includes(`restartWorker ${s.id}`), 'restarted');
  assert.ok(ev.some(e => e.kind === 'restarted'));
  s.db.prepare('DELETE FROM events').run();
  await s.core.watch();
  await settle(60);
  ev = s.events();
  assert.equal(ev[0].kind, 'exited');
  assert.equal(ev[0].quiet, 0, 'limit spent: the delegator decides');
  assert.doesNotMatch(ev[0].text, /rules/);
});

test('[exited] with rules off: no action, the event wakes as before', async () => {
  const s = await setup({ rules: false });
  s.host.cli = 'gone';
  await s.core.watch();
  await settle(60);
  const ev = s.events();
  assert.equal(ev[0].kind, 'exited');
  assert.equal(ev[0].quiet, 0);
  assert.ok(!s.host.calls.includes(`restartWorker ${s.id}`));
  assert.equal(s.row().state, 'exited');
});

test('a rule whose action fails sends the event again, waking, with why; no second try', async () => {
  const s = await setup();
  s.host.cli = 'gone';
  s.host.restartFails = true;
  await s.core.watch();
  await settle(80);
  const ev = s.events().filter(e => e.kind === 'exited');
  assert.equal(ev.length, 2);
  assert.equal(ev[0].quiet, 1);
  assert.equal(ev[1].quiet, 0);
  assert.match(ev[1].text, /rules: restarting failed: .*no such image/);
  assert.equal(ev[1].data.ruleFailed, 'exited');
});

test('a disk-full failure wakes the delegator and toasts; no action', async () => {
  const s = await setup();
  s.core.emit(s.d, s.id, 'failed', `${s.id} failed: no space left on device`, new Date().toISOString(), { cause: 'failed', error: 'no space left on device' });
  const ev = s.events();
  assert.equal(ev[0].quiet, 0);
  assert.equal(s.toasts.length, 1);
  assert.match(s.toasts[0].title, /failed/);
});

test('test rounds: the rules engine answers the first "keep going?" for you; the next one asks the user', async () => {
  const s = await setup();
  const who = s.core.authenticate(s.row().token, 'ADMIN');
  for (let round = 1; round <= 10; round++) await s.core.call('test.request', { selector: 'x' }, who);
  const asks = s.toasts.map(t => Number(/test round (\d+)/.exec(t.body)?.[1])).filter(Boolean);
  assert.deepEqual(asks, [10], 'round 5 answered by the rules engine, round 10 asked');
  const tr = s.events().filter(e => e.kind === 'test-rounds');
  assert.equal(tr.length, 2);
  assert.match(tr[0].text, /round 5.*answered "Keep going" \(rules\)/);
  assert.ok(tr.every(e => e.quiet === 1));
});

test('rules setting: delegator set --rules off|on', async () => {
  const s = await setup();
  assert.equal((await s.core.call('delegator.set', { delegator: s.d, rules: false })).rules, false);
  assert.equal(s.db.prepare('SELECT rules FROM delegators WHERE id = ?').get(s.d).rules, 0);
  assert.equal((await s.core.call('delegator.set', { delegator: s.d, rules: true })).rules, true);
});

test('map leftovers: a partial report of a script map or batch gets one follow-up; a lost follow-up one more', () => {
  const none = () => 0;
  assert.equal(ruleFor({ kind: 'report', data: { status: 'partial', leftovers: true }, count: none }).action, 'followup');
  assert.equal(ruleFor({ kind: 'report', data: { status: 'partial', leftovers: true }, count: (k) => (k === 'leftovers' ? 1 : 0) }), null, 'once per agent');
  assert.equal(ruleFor({ kind: 'report', data: { status: 'partial' }, count: none }), null, 'a plain partial report wakes');
  assert.equal(ruleFor({ kind: 'report', data: { status: 'done', leftovers: true }, count: none }), null);
  for (const kind of ['killed', 'closed', 'failed']) {
    assert.equal(ruleFor({ kind, data: { leftovers: true, followupGen: 1 }, count: none })?.rule, 'leftovers-lost', kind);
    assert.equal(ruleFor({ kind, data: { leftovers: true, followupGen: 2 }, count: none }), null, `${kind}: lost twice wakes`);
    assert.equal(ruleFor({ kind, data: {}, count: none }), null);
  }
  assert.equal(ruleFor({ kind: 'failed', data: { leftovers: true, followupGen: 1, error: 'ECONNRESET' }, count: none }).rule, 'network', 'a failure class rule comes first');
  assert.equal(RULES.leftovers.action, 'followup');
});
