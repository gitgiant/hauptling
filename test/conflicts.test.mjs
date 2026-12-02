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

const settle = (ms = 30) => new Promise(r => setTimeout(r, ms));

/** git in the clone: `rebase` conflicts while `state.conflicts` lists files, until they are added and continued. */
function fakeHost(state) {
  const calls = [];
  return {
    calls, state, workRoot: '/hl/work',
    async run(user, argv) {
      calls.push(argv.join(' '));
      const g = argv[0] === 'git' ? argv.slice(3) : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'rev-parse') return { stdout: `${state.head}\n` };
      if (g?.[0] === 'rev-list') return { stdout: '1\n' };
      if (g?.[0] === 'rebase' && g.includes('--abort')) { state.unmerged = []; return { stdout: '' }; }
      if (g?.[0] === 'rebase' && !g.includes('--continue')) {
        if (state.conflicts.length) { state.unmerged = [...state.conflicts]; throw new Error('git failed: CONFLICT (content): could not apply abc'); }
        state.head = state.rebasedHead; return { stdout: '' };
      }
      if (g?.[0] === '-c' && g.includes('--continue')) {
        if (state.unmerged.length) throw new Error('git failed: you must edit all merge conflicts');
        state.head = state.rebasedHead; return { stdout: '' };
      }
      if (g?.[0] === 'add') { state.unmerged = state.unmerged.filter(f => f !== g.at(-1)); return { stdout: '' }; }
      if (g?.[0] === 'diff' && g.includes('--diff-filter=U')) return { stdout: `${state.unmerged.join('\n')}\n` };
      if (g?.[0] === 'diff') return { stdout: '' };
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

async function setup(state) {
  const db = openDb(':memory:');
  const host = fakeHost({ head: 'aaaa1111', rebasedHead: 'bbbb2222', conflicts: [], unmerged: [], ...state });
  let tries = 0;
  const merged = [];
  const gh = {
    gitAuthEnv: async () => ({}), prFind: async () => null,
    prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/5`, number: 5 }),
    requiredChecks: async () => [], prAutoMerge: async () => {},
    prMerge: async (s, n, sha) => { if (tries++ === 0) throw new Error('gh: Pull request #5 is not mergeable: the merge commit cannot be cleanly created'); merged.push(sha); },
    prView: async () => ({ state: 'OPEN', headRefOid: host.state.head, statusCheckRollup: [] }),
  };
  const core = createCore({ db, host, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'gitgiant/demo', gate: false });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  const events = () => db.prepare('SELECT kind, text FROM events ORDER BY id').all();
  return { db, host, core, id, row, who, merged, events };
}

test('a PR that conflicts with base is rebased by the broker (clean), pushed and merged; the worker is not sent back', async () => {
  const s = await setup();
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(60);
  assert.deepEqual(s.merged, ['bbbb2222'], 'merged at the rebased head');
  assert.ok(s.events().some(e => e.kind === 'rebased'));
  assert.notEqual(s.row().state, 'working');
});

test('conflicts only in a lockfile: taken from base, regenerated in the container, rebase continued', async () => {
  const s = await setup({ conflicts: ['web/package-lock.json'] });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(60);
  assert.ok(s.host.calls.some(c => c.includes('checkout --ours -- web/package-lock.json')));
  assert.ok(s.host.calls.some(c => c === 'exec npm install --package-lock-only --ignore-scripts --no-audit --no-fund in web'), s.host.calls.filter(c => c.startsWith('exec')).join('\n'));
  assert.deepEqual(s.merged, ['bbbb2222']);
});

test('the repo\'s own regenerate globs; any other conflicted file → aborted, the worker rebases as before', async () => {
  const s = await setup({ conflicts: ['src/gen/api.ts'], config: { regenerate: { 'src/gen/**': ['npm', 'run', 'gen'] } } });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(60);
  assert.ok(s.host.calls.some(c => c === 'exec npm run gen in src/gen'));
  assert.deepEqual(s.merged, ['bbbb2222']);
  const t = await setup({ conflicts: ['package-lock.json', 'src/app.mjs'] });
  await t.core.call('report', { text: 'done' }, t.who);
  await settle(60);
  assert.ok(t.host.calls.some(c => c.includes('rebase --abort')));
  assert.ok(!t.host.calls.some(c => c.startsWith('exec ')));
  assert.equal(t.row().state, 'working', 'sent back to rebase');
  assert.deepEqual(t.merged, []);
});
