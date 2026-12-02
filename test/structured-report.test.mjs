// Structured reports and auto-fix (PRD "Software Factory" part 3, deterministic core).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

const settle = (ms = 30) => new Promise(r => setTimeout(r, ms));

function fakeHost() {
  const calls = [];
  const state = { dirty: '', ahead: '1', head: 'abc1234def', config: null, fixDirty: false, fixFails: false };
  return {
    calls, state, workRoot: '/hl/work',
    async run(user, argv) {
      calls.push(argv.join(' '));
      const g = argv[0] === 'git' ? argv.slice(3) : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'rev-parse') return { stdout: `${state.head}\n` };
      if (g?.[0] === 'status') { const d = state.dirty; return { stdout: d }; }
      if (g?.[0] === 'commit') { state.dirty = ''; return { stdout: '' }; }
      if (g?.[0] === 'rev-list') return { stdout: `${state.ahead}\n` };
      if (argv[0] === 'cat' && argv[1].endsWith('hauptling.json')) { if (!state.config) throw new Error('no file'); return { stdout: JSON.stringify(state.config) }; }
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async workerExec(id, argv) {
      calls.push(`exec ${id} ${argv.join(' ')}`);
      if (state.fixFails) throw new Error('prettier: command not found');
      if (state.fixDirty) state.dirty = ' M src/a.mjs\n';
    },
    async startWorker() {}, async stopWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    attachArgv: () => [], async hostGit() { return 'main'; },
  };
}

function fakeGithub() {
  const log = [];
  return {
    log,
    gitAuthEnv: async () => ({}),
    prFind: async () => null,
    prCreate: async (slug, head, base, title, body) => { log.push(['create', body]); return { url: `https://github.com/${slug}/pull/5`, number: 5 }; },
    requiredChecks: async () => [],
    prAutoMerge: async (s, n) => log.push(['auto', n]),
    prMerge: async (s, n) => log.push(['merge', n]),
    prView: async () => ({ state: 'OPEN', headRefOid: 'abc1234def', statusCheckRollup: [] }),
  };
}

async function setup() {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub();
  const core = createCore({ db, host, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  db.prepare('DELETE FROM events').run();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  const events = () => db.prepare('SELECT kind, text, quiet, data FROM events ORDER BY id').all().map(e => ({ ...e, data: e.data ? JSON.parse(e.data) : null }));
  const gateJobs = () => db.prepare("SELECT id FROM tests WHERE agent = ? AND purpose = 'gate'").all(id);
  return { db, host, gh, core, d, id, row, who, events, gateJobs };
}

test('a plain report is status done: typed data on [report], gate as before', async () => {
  const s = await setup();
  const r = await s.core.call('report', { text: 'did it' }, s.who);
  await settle();
  assert.equal(r.status, 'done');
  assert.equal(s.row().report_status, 'done');
  const ev = s.events().find(e => e.kind === 'report');
  assert.deepEqual([ev.data.status, ev.data.sha, ev.data.commits], ['done', 'abc1234def', 1]);
  assert.equal(s.gateJobs().length, 1);
});

test('partial: pushed and a PR opened, but no gate and no merge; `merge` refuses it', async () => {
  const s = await setup();
  const r = await s.core.call('report', { text: 'half of it', status: 'partial', followups: ['wire up the CLI'] }, s.who);
  await settle();
  assert.equal(r.status, 'partial');
  assert.equal(s.row().gate, 'partial');
  assert.equal(s.row().pr_number, 5);
  assert.match(s.gh.log.find(x => x[0] === 'create')[1], /Partial/);
  assert.equal(s.gateJobs().length, 0);
  const ev = s.events().find(e => e.kind === 'report');
  assert.equal(ev.quiet, 0);
  assert.match(ev.text, /partial: not merging/);
  assert.match(ev.text, /followups: wire up the CLI/);
  assert.deepEqual(ev.data.followups, ['wire up the CLI']);
  assert.deepEqual(JSON.parse(s.row().followups), ['wire up the CLI']);
  await assert.rejects(s.core.call('merge', { agent: s.id }), /reported partial work/);
});

test('question: nothing pushed; the worker is blocked and the delegator gets [question]; a reply puts it back to work', async () => {
  const s = await setup();
  const r = await s.core.call('report', { text: 'which table?', status: 'question', questions: ['Use the users or accounts table?'] }, s.who);
  assert.equal(r.status, 'question');
  assert.equal(s.row().state, 'blocked');
  assert.ok(!s.host.calls.some(c => c.includes('push')), 'nothing pushed');
  const ev = s.events().find(e => e.kind === 'question');
  assert.equal(ev.quiet, 0);
  assert.deepEqual(ev.data.questions, ['Use the users or accounts table?']);
  await s.core.call('reply', { agent: s.id, text: 'users' });
  await s.core.call('hook', { vendor: 'claude', event: 'UserPromptSubmit' }, s.who);
  assert.equal(s.row().state, 'working');
});

test('report fields are validated', async () => {
  const s = await setup();
  await assert.rejects(s.core.call('report', { text: 'x', status: 'maybe' }, s.who), /--status is done, partial, question/);
  await assert.rejects(s.core.call('report', { text: 'x', status: 'question' }, s.who), /needs at least one --question/);
  await assert.rejects(s.core.call('report', { text: 'x', followups: 'nope' }, s.who), /list of strings/);
  await assert.rejects(s.core.call('report', { text: 'x', followups: Array(11).fill('a') }, s.who), /At most 10/);
});

test('auto-fix: the repo\'s fix command runs in the container before the push; its changes are one commit', async () => {
  const s = await setup();
  s.host.state.config = { fix: ['npx', 'prettier', '--write', '.'] };
  s.host.state.fixDirty = true;
  const r = await s.core.call('report', { text: 'done' }, s.who);
  assert.equal(r.fix, 'auto-fix committed changes');
  const i = s.host.calls.findIndex(c => c.startsWith(`exec ${s.id} npx prettier`));
  const commit = s.host.calls.findIndex((c, j) => j > i && c.includes('commit --quiet -m hauptling: auto-fix'));
  const push = s.host.calls.findIndex(c => c.includes(' push '));
  assert.ok(i >= 0 && commit > i && push > commit, s.host.calls.join('\n'));
  assert.match(s.events().find(e => e.kind === 'report').text, /auto-fix committed changes/);
});

test('auto-fix: a failing fix command is noted, never fatal; no fix config runs nothing', async () => {
  const s = await setup();
  s.host.state.config = { fix: ['prettier', '--write', '.'] };
  s.host.state.fixFails = true;
  const r = await s.core.call('report', { text: 'done' }, s.who);
  assert.match(r.fix, /auto-fix failed: .*command not found/);
  const t = await setup();
  await t.core.call('report', { text: 'done' }, t.who);
  assert.ok(!t.host.calls.some(c => c.startsWith('exec ')));
});

test('handoff/resume: the broker writes the state; the note keeps only what the delegator adds', async () => {
  const s = await setup();
  await s.core.call('report', { text: 'half', status: 'partial' }, s.who);
  await settle();
  const h = await s.core.call('handoff', { delegator: s.d, text: 'Decided: users table. Next: wire CLI.' });
  assert.match(h.state, /Reported, not merged: .*: partial/);
  const r = await s.core.call('resume', { delegator: s.d });
  assert.equal(r.delegator.handoff, 'Decided: users table. Next: wire CLI.');
  assert.match(r.state, new RegExp(`Reported, not merged: ${s.id}`));
});
