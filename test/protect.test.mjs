// Protected paths and diff size (PRD "Software Factory" part 3, deterministic core).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { settle, tempClones } from './clone-fixture.mjs';

/** `n` distinct lines. */
const text = (n, tag = 'line') => Array.from({ length: n }, (_, i) => `${tag} ${i}\n`).join('');

function fakeHost(state) {
  return {
    workRoot: '/hl/work',
    async run(user, argv) {
      if (argv[0] === 'cat' && argv[1].endsWith('hauptling.json')) { if (!state.config) throw new Error('no file'); return { stdout: JSON.stringify(state.config) }; }
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker() {}, async stopWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    attachArgv: () => [], async hostGit() { return 'main'; },
  };
}

/**
 * The worker's change is `state.files` ({ path: content }) committed in its clone; `state.base` lands on main first
 * (so the change can delete lines).
 */
async function setup(state, { gate = false } = {}) {
  const db = openDb(':memory:');
  const clones = tempClones({ work: () => false });
  if (state.base) clones.land(state.base);
  const merged = [];
  const toasts = [];
  const gh = {
    gitAuthEnv: async () => ({}), prFind: async () => null,
    prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/5`, number: 5 }),
    requiredChecks: async () => [], prAutoMerge: async () => {}, prMerge: async (s, n) => merged.push(n),
    prView: async () => ({ state: 'OPEN', statusCheckRollup: [] }),
  };
  const core = createCore({ db, host: fakeHost(state), github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: t => toasts.push(t), models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN', clone: clones.clone });
  await core.call('delegator.start', { repo: 'gitgiant/demo', gate });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  clones.commit(id, state.files);
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  const events = () => db.prepare('SELECT kind, text, quiet, data FROM events ORDER BY id').all();
  return { db, core, clones, id, row, who, merged, toasts, events };
}

test('a change touching .github/** is held after it passes: [protected] once, a toast; `allow` merges it', async () => {
  const s = await setup({ files: { 'src/a.mjs': text(1), '.github/workflows/ci.yml': text(1) } });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle();
  assert.deepEqual(s.merged, [], 'held');
  const ev = s.events().filter(e => e.kind === 'protected');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].quiet, 0);
  assert.match(ev[0].text, /touches protected \.github\/workflows\/ci\.yml/);
  assert.deepEqual(JSON.parse(ev[0].data).files, ['.github/workflows/ci.yml']);
  assert.equal(s.toasts.length, 1);
  assert.match(s.events().find(e => e.kind === 'report').text, /needs your OK to merge/);
  await s.core.call('allow', { agent: s.id });
  await settle();
  assert.deepEqual(s.merged, [5]);
});

test('.env files at any depth are protected by default; other files are not', async () => {
  const s = await setup({ files: { 'config/.env.local': text(1) } });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle();
  assert.deepEqual(s.merged, []);
  const t = await setup({ files: { 'src/env.mjs': text(1), 'README.md': text(1) } });
  await t.core.call('report', { text: 'done' }, t.who);
  await settle();
  assert.deepEqual(t.merged, [5]);
  assert.equal(t.row().protected, null);
  await assert.rejects(t.core.call('allow', { agent: t.id }), /not held for protected paths/);
});

test('repo config: its own protect globs and maxDiffLines', async () => {
  const s = await setup({ files: { 'migrations/001.sql': text(10) }, config: { protect: ['migrations/**'] } });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle();
  assert.deepEqual(s.merged, []);
  const t = await setup({ base: { 'src/big.mjs': text(400, 'old') }, files: { 'src/big.mjs': text(700, 'new') }, config: { maxDiffLines: 1000 } });
  await t.core.call('report', { text: 'done' }, t.who);
  await settle();
  assert.deepEqual(t.merged, []);
  assert.match(t.events().find(e => e.kind === 'protected').text, /changes 1100 lines \(max 1000\)/);
  const u = await setup({ files: { '.github/x.yml': text(1) }, config: { protect: [] } });
  await u.core.call('report', { text: 'done' }, u.who);
  await settle();
  assert.deepEqual(u.merged, [5], 'protect: [] turns the defaults off');
});

test('a new report needs a new allow (allow is per head)', async () => {
  const s = await setup({ files: { '.github/x.yml': text(1) } });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle();
  await s.core.call('allow', { agent: s.id });
  s.db.prepare("UPDATE agents SET protected = json_set(protected, '$.sha', 'zzz') WHERE id = ?").run(s.id);
  await assert.rejects(s.core.call('allow', { agent: s.id }), /not held/);
});

test('with the gate on: held after the gate passes; allow merges from the passed gate', async () => {
  const s = await setup({ files: { '.github/x.yml': text(1) } }, { gate: true });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle();
  const { job } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0 } });
  await settle();
  assert.deepEqual(s.merged, []);
  assert.equal(s.events().filter(e => e.kind === 'protected').length, 1);
  await s.core.call('allow', { agent: s.id });
  await settle();
  assert.deepEqual(s.merged, [5]);
});
