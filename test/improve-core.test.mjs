import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import * as sessions from '../src/sessions.mjs';
import { slotSources } from '../src/improve.mjs';
import * as A from '../src/agents.mjs';

// Self-improvement loop, part A, in the broker: an ended agent's transcript is kept and it is measured; a
// `delegator run` CLI's sessions are recorded and kept at `delegator end`; `improve backfill|show|stats`.
const CLAUDE = readFileSync(new URL('./fixtures/transcripts/claude-session.jsonl', import.meta.url), 'utf8');
const settle = () => new Promise(r => setTimeout(r, 30));
const put = (path, text, mtime = null) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); if (mtime) utimesSync(path, mtime, mtime); };

/** Docker and gh stubbed; slots, parked sessions, the host's own sessions and the transcripts store are real dirs. */
function fakeHost(root) {
  const slot = (s) => join(root, 'slots', s);
  const store = (id) => join(root, 'sessions', id);
  return {
    workRoot: '/hl/work', slot, home: join(root, 'host-home'),
    async run(_s, argv) { const g = argv[0] === 'git' ? argv.slice(3) : null; if (g?.[0] === 'rev-parse') return { stdout: g[1] === '--abbrev-ref' ? 'main\n' : 'abc1234def\n' }; if (g?.[0] === 'rev-list') return { stdout: '1\n' }; if (argv[0] === 'cat') throw new Error('no file'); return { stdout: '' }; },
    async startWorker() {}, async stopWorker() {}, async pauseWorker() {}, async unpauseWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; }, async tmuxScreen() { return 'screen'; },
    saveSession: ({ slot: s, vendor, id, sessionId }) => sessions.saveSession({ slotRoot: slot(s), store: store(id), vendor, sessionId }),
    restoreSession: ({ slot: s, vendor, id }) => sessions.restoreSession({ slotRoot: slot(s), store: store(id), vendor }),
    dropSession: (id) => sessions.dropSession(store(id)),
    transcriptsRoot: () => join(root, 'transcripts'),
    transcriptSources({ slot: s, vendor, id, where }) {
      if (where === 'host') return [{ dir: join(root, 'host-home/.claude/projects'), prefix: 'claude/projects' }];
      const slots = where === 'all' ? ['hl-w1', 'hl-w2'] : s ? [s] : [];
      return [...slotSources(join(store(id), 'files'), vendor), ...slots.flatMap(x => slotSources(slot(x), vendor))];
    },
    attachArgv: () => ['tmux', 'attach'],
    async hostGit() { return 'main'; },
  };
}

async function setup(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'improve-core-'));
  const db = openDb(':memory:');
  const host = fakeHost(root);
  const gh = { gitAuthEnv: async () => ({}), prFind: async () => null, prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/5`, number: 5 }), requiredChecks: async () => [], prAutoMerge: async () => {}, prMerge: async () => {}, prView: async () => ({ state: 'OPEN', headRefOid: 'abc1234def', statusCheckRollup: [] }) };
  const settings = staticSettings({ flakyRerun: false });
  const core = createCore({ db, host, settings, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUNNER', parkDelayMs: 0, ...extra });
  await core.call('slots.set', { slots: ['hl-w1'] });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', tmux: 'dlg-demo-ab12' });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = (id) => core.authenticate(row(id).token, 'ADMIN');
  /** A working agent whose CLI wrote the fixture transcript into its slot. */
  async function working(sessionId) {
    const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
    await settle();
    await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId }, who(id));
    put(join(host.slot('hl-w1'), 'claude/projects/-work', `${sessionId}.jsonl`), CLAUDE, new Date('2026-12-01T10:02:00Z'));
    return id;
  }
  return { root, db, host, core, d, row, who, working };
}

test('a killed agent: its transcript kept, measured, its lint hits stored; improve show and stats', async () => {
  const { root, db, core, row, working } = await setup();
  const a = await working('sess-kill-1');
  await core.call('kill', { agent: a });
  await settle();
  assert.equal(row(a).state, 'killed');
  const kept = join(root, 'transcripts', a, 'claude/projects/-work/sess-kill-1.jsonl');
  assert.equal(readFileSync(kept, 'utf8'), CLAUDE);
  const t = db.prepare('SELECT * FROM transcripts WHERE agent = ?').get(a);
  assert.deepEqual([t.kind, t.vendor, JSON.parse(t.session_ids)[0], t.pinned], ['agent', 'claude', 'sess-kill-1', 0]);
  const s = await core.call('improve.show', { agent: a });
  assert.equal(s.metrics.state, 'killed');
  assert.equal(s.metrics.role, 'impl');
  assert.equal(s.metrics.tool_calls, 8);
  assert.equal(s.metrics.has_transcript, 1);
  assert.equal(s.transcript.files.length, 1);
  const st = await core.call('improve.stats', { role: 'impl' });
  assert.equal(st.agents, 1);
  await assert.rejects(core.call('improve.show', { agent: 'nobody' }), /Nothing measured for nobody/);
});

test('a parked agent that ends: its saved session is kept, not the older copy left in its slot', async () => {
  const { root, host, core, row, who, working } = await setup();
  const a = await working('sess-park-1');
  await core.call('report', { text: 'did it' }, who(a));
  await settle();
  await core.call('hook', { vendor: 'claude', event: 'Stop' }, who(a));
  await settle();
  assert.equal(A.shown(row(a)), 'parked');
  // The slot's copy is older than the saved one (another start in the slot replaced it, say).
  put(join(host.slot('hl-w1'), 'claude/projects/-work/sess-park-1.jsonl'), '{}\n', new Date('2026-11-01'));
  await core.call('kill', { agent: a });
  await settle();
  assert.equal(readFileSync(join(root, 'transcripts', a, 'claude/projects/-work/sess-park-1.jsonl'), 'utf8'), CLAUDE);
  assert.ok(!existsSync(join(root, 'sessions', a)), 'the parked copy is dropped as before');
  assert.equal((await core.call('improve.show', { agent: a })).metrics.tool_calls, 8);
});

test('a delegator run CLI: its sessions are recorded from hook calls and kept at delegator end', async () => {
  const { root, db, host, core, d } = await setup();
  put(join(host.home, '.claude/projects/-home-u-demo', 'aaaaaaaa-0000-4000-8000-000000000001.jsonl'), CLAUDE);
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'aaaaaaaa-0000-4000-8000-000000000001', model: 'claude-opus-5-5', cwd: '/home/u/demo', tmux: 'dlg-demo-ab12' });
  await core.call('hook', { vendor: 'claude', event: 'PostToolUse', sessionId: 'aaaaaaaa-0000-4000-8000-000000000001', tmux: 'dlg-demo-ab12' });
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'aaaaaaaa-0000-4000-8000-000000000002', tmux: 'dlg-elsewhere-1' });
  assert.deepEqual(JSON.parse(db.prepare('SELECT value FROM kv WHERE key = ?').get(`dlg-sessions:${d}`).value).map(x => x.sessionId), ['aaaaaaaa-0000-4000-8000-000000000001']);
  await core.call('delegator.end', { delegator: d });
  await settle();
  assert.ok(existsSync(join(root, 'transcripts', d, 'claude/projects/-home-u-demo/aaaaaaaa-0000-4000-8000-000000000001.jsonl')));
  const m = db.prepare('SELECT * FROM agent_metrics WHERE agent = ?').get(d);
  assert.deepEqual([m.kind, m.role, m.vendor, m.tool_calls], ['delegator', 'delegator', 'claude', 8]);
});

test('improve backfill: ended agents whose transcripts are still in some slot', async () => {
  const { root, db, host, core, row, working } = await setup();
  const a = await working('sess-old-1');
  // Ended before this was built: nothing kept, its transcript is in another slot dir by now.
  db.prepare("UPDATE agents SET state = 'merged', slot = NULL WHERE id = ?").run(a);
  const moved = join(host.slot('hl-w2'), 'claude/projects/-work/sess-old-1.jsonl');
  put(moved, CLAUDE);
  await settle();
  db.prepare('DELETE FROM agent_metrics').run();
  db.prepare('DELETE FROM transcripts').run();
  const r = await core.call('improve.backfill', {});
  assert.deepEqual(r, { agents: 1, kept: 1, measured: 1, filled: 0 });
  assert.ok(existsSync(join(root, 'transcripts', a, 'claude/projects/-work/sess-old-1.jsonl')));
  assert.equal(db.prepare('SELECT tool_calls FROM agent_metrics WHERE agent = ?').get(a).tool_calls, 8);
  assert.deepEqual(await core.call('improve.backfill', {}), { agents: 1, kept: 0, measured: 0, filled: 0 }, 'nothing twice');
  assert.equal(row(a).state, 'merged');
});

test('an ended agent is triaged locally after its metrics: verdicts stored, likely failed queued; a backfill is not', async () => {
  const calls = [];
  const verdict = JSON.stringify(Object.fromEntries(['efficiency', 'tests', 'code', 'procedure'].map(r => [r, { verdict: r === 'code' ? 'failed' : 'fine', note: 'n' }])));
  const local = { async call(job, o) { calls.push([job, o.agent]); return { text: verdict, model: 'qwen' }; } };
  const { db, core, working } = await setup({ local, judgeRand: () => 0.99 });
  await core.call('improve.set', { sample: 0 });
  const a = await working('sess-triage-1');
  await core.call('kill', { agent: a });
  await settle();
  await settle();
  assert.deepEqual(calls, [['triage', a]]);
  const s = await core.call('improve.show', { agent: a });
  assert.equal(s.triage.find(v => v.rubric === 'code').failed, 1);
  assert.ok(['triage', 'flagged'].includes(s.queue.reason), s.queue.reason);
  assert.equal(s.queue.outcome, null);
  assert.deepEqual((await core.call('improve.stats', {})).triage, { models: [], stopped: null });
  db.prepare('DELETE FROM agent_metrics').run();
  await core.call('improve.backfill', {});
  await settle();
  assert.equal(calls.length, 1);
});

test('lint candidates: at agent end, and `improve candidates --since` for ones not looked through', async () => {
  const subjects = [];
  const local = {
    async call() { return { fallback: 'off' }; },
    async decide({ questions, subject }) {
      const lint = Array.isArray(questions);
      if (lint) subjects.push(subject);
      return Object.fromEntries(lint ? questions.map(q => [q, { p_yes: q === 'lint-big-output' ? 0.9 : 0.1, advisory: true, model: 'kev' }]) : []);
    },
  };
  const { db, core, working } = await setup({ local });
  const a = await working('sess-cand-1');
  await core.call('kill', { agent: a });
  for (let i = 0; i < 5; i++) await settle();
  assert.ok(subjects.length && subjects.every(s => s.startsWith(`${a}#`)), subjects.join());
  const list = await core.call('improve.candidates', {});
  assert.deepEqual([list.queued, list.groups[0].question, list.groups[0].agents], [0, 'lint-big-output', 1]);
  const since = '2000-01-01T00:00:00.000Z';
  assert.equal((await core.call('improve.candidates', { since })).queued, 0, 'looked through already');
  db.prepare("DELETE FROM kv WHERE key LIKE 'lint-candidates:%'").run();
  const n = subjects.length;
  assert.equal((await core.call('improve.candidates', { since })).queued, 1);
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(subjects.length, 2 * n);
});
