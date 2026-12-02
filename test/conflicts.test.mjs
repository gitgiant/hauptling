// Mechanical conflicts (PRD "Software Factory" part 3, deterministic core): the broker rebases a conflicting PR
// itself, and finishes a rebase whose conflicts are all in generated files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { existsSync } from 'node:fs';
import { settle, tempClones } from './clone-fixture.mjs';

/** The host: the repo's hauptling.json (`state.config`) and the worker's container exec; git runs in real clones. */
function fakeHost(state) {
  const calls = [];
  return {
    calls, state, workRoot: '/hl/work',
    async run(user, argv) {
      calls.push(argv.join(' '));
      if (argv[0] === 'cat' && argv[1].endsWith('hauptling.json')) { if (!state.config) throw new Error('no file'); return { stdout: JSON.stringify(state.config) }; }
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async workerExec(id, argv) { calls.push(`exec ${argv.slice(5).join(' ')} in ${argv[4]}`); }, // sh -c 'cd "$1" …' sh DIR CMD…
    async startWorker() {}, async stopWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    attachArgv: () => [], async hostGit() { return 'main'; },
  };
}

/**
 * A worker whose PR won't merge the first time (base moved under it). `mine` and `theirs` are the files the worker's
 * commit and base's new commit write: the same file with different text conflicts.
 */
async function setup({ config = null, mine = {}, theirs = { 'other.txt': 'base moved\n' } } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost({ config });
  const clones = tempClones();
  let tries = 0;
  const merged = [];
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const gh = {
    gitAuthEnv: async () => ({}), prFind: async () => null,
    prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/5`, number: 5 }),
    requiredChecks: async () => [], prAutoMerge: async () => {},
    prMerge: async (s, n, sha) => { if (tries++ === 0) throw new Error('gh: Pull request #5 is not mergeable: the merge commit cannot be cleanly created'); merged.push(sha); },
    prView: async () => ({ state: 'OPEN', headRefOid: row().sha, statusCheckRollup: [] }),
  };
  const core = createCore({ db, host, clone: clones.clone, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'gitgiant/demo', gate: false });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  clones.started(id);
  if (Object.keys(mine).length) clones.commit(id, mine);
  const before = clones.head(id);
  clones.land(theirs);
  const who = core.authenticate(row().token, 'ADMIN');
  const events = () => db.prepare('SELECT kind, text FROM events ORDER BY id').all();
  /** Whether the clone is in the middle of a rebase. */
  const rebasing = () => ['rebase-merge', 'rebase-apply'].some(d => existsSync(join(clones.path(id), '.git', d)));
  return { db, host, clones, core, id, row, who, merged, events, before, rebasing };
}

test('a PR that conflicts with base is rebased by the broker (clean), pushed and merged; the worker is not sent back', async () => {
  const s = await setup();
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(6);
  const rebased = s.clones.head(s.id);
  assert.notEqual(rebased, s.before, 'rebased onto the moved base');
  assert.equal(s.clones.git(s.id, 'merge-base', 'HEAD', 'origin/main'), s.clones.tip('main'));
  assert.deepEqual(s.merged, [rebased], 'merged at the rebased head');
  assert.equal(s.clones.tip(s.row().branch), rebased, 'the rebased head pushed');
  assert.ok(s.events().some(e => e.kind === 'rebased'));
  assert.notEqual(s.row().state, 'working');
});

test('conflicts only in a lockfile: taken from base, regenerated in the container, rebase continued', async () => {
  const s = await setup({ mine: { 'web/package-lock.json': '{"mine":1}\n' }, theirs: { 'web/package-lock.json': '{"theirs":1}\n' } });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(6);
  assert.equal(s.clones.git(s.id, 'show', 'HEAD:web/package-lock.json'), '{"theirs":1}', 'taken from base');
  assert.ok(s.host.calls.some(c => c === 'exec npm install --package-lock-only --ignore-scripts --no-audit --no-fund in web'), s.host.calls.filter(c => c.startsWith('exec')).join('\n'));
  assert.ok(!s.rebasing(), 'rebase continued to the end');
  assert.deepEqual(s.merged, [s.clones.head(s.id)]);
  assert.notEqual(s.merged[0], s.before);
});

test('the repo\'s own regenerate globs; any other conflicted file → aborted, the worker rebases as before', async () => {
  const s = await setup({ mine: { 'src/gen/api.ts': 'mine\n' }, theirs: { 'src/gen/api.ts': 'theirs\n' }, config: { regenerate: { 'src/gen/**': ['npm', 'run', 'gen'] } } });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(6);
  assert.ok(s.host.calls.some(c => c === 'exec npm run gen in src/gen'));
  assert.deepEqual(s.merged, [s.clones.head(s.id)]);
  assert.notEqual(s.merged[0], s.before);
  const t = await setup({ mine: { 'package-lock.json': 'mine\n', 'src/app.mjs': 'mine\n' }, theirs: { 'package-lock.json': 'theirs\n', 'src/app.mjs': 'theirs\n' } });
  await t.core.call('report', { text: 'done' }, t.who);
  await settle(6);
  assert.ok(!t.rebasing(), 'the rebase aborted');
  assert.equal(t.clones.head(t.id), t.before, 'the clone back where the worker left it');
  assert.ok(t.clones.log.some(([k, id]) => k === 'rebase' && id === t.id), 'the broker tried');
  assert.ok(!t.host.calls.some(c => c.startsWith('exec ')));
  assert.equal(t.row().state, 'working', 'sent back to rebase');
  assert.deepEqual(t.merged, []);
});
