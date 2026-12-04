import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { parseTranscript, parseCodex, mergeTranscripts, transcriptMetrics, turnCount, measure, backfillTurns, outliers, stats, loadLints, runLints } from '../src/improve.mjs';
import { condense } from '../src/judge.mjs';

// Fewer, smaller turns, measures: turns, context per turn, parallel calls, big outputs, the serial-reads lint.
const path = (f) => fileURLToPath(new URL(`./fixtures/transcripts/${f}`, import.meta.url));
const load = (vendor) => parseTranscript(vendor, readFileSync(path(`${vendor}-turns.jsonl`), 'utf8'));
const pick = (m) => [m.turns, m.ctx_avg, m.ctx_max, m.parallel_share, m.big_outputs];

test('Claude: one turn per message id, context with cache reads and writes, parallel vs serial turns', () => {
  const t = load('claude');
  assert.deepEqual(t.turns.map(u => u.ctx), [1000, 2000, 3000, 4000, 5000]);
  assert.deepEqual(t.tools.map(c => c.turn), [0, 0, 1, 2, 3]);
  assert.deepEqual(pick(transcriptMetrics(t)), [5, 3000, 5000, 0.25, 1]);
});

test('Codex: one turn per token_count with new totals; the request in progress is not counted', () => {
  const t = load('codex');
  assert.deepEqual(t.turns.map(u => u.ctx), [1000, 2000, 3000, 4000, 5000]);
  assert.deepEqual(t.tools.map(c => c.turn), [0, 0, 1, 2, 3, null]);
  assert.deepEqual(pick(transcriptMetrics(t)), [5, 3000, 5000, 0.25, 1]);
});

test('Codex impl lint catches repeated empty write_stdin polls from rollout tool payloads', async () => {
  const rows = [
    { type: 'session_meta', payload: { id: 's', cwd: '/work' } },
    ...[1000, 1001, 1002].map((yield_time_ms, n) => ({
      timestamp: `2026-12-02T10:00:0${n + 1}.000Z`, type: 'response_item',
      payload: { type: 'function_call', name: 'write_stdin', call_id: `c${n}`, arguments: JSON.stringify({ session_id: 75297, chars: '', yield_time_ms }) },
    })),
  ].map(x => JSON.stringify(x)).join('\n');
  const t = parseCodex(rows);
  assert.deepEqual(t.tools.map(c => [c.name, c.args.session_id, c.args.chars]), [
    ['write_stdin', 75297, ''], ['write_stdin', 75297, ''], ['write_stdin', 75297, ''],
  ]);
  const lint = (await loadLints()).find(x => x.id === 'codex-pty-polling');
  assert.equal(runLints([lint], t, 'impl').length, 1);
  assert.equal(runLints([lint], t, 'review').length, 0);
  assert.deepEqual(lint.detect({ ...t, vendor: 'claude' }), []);
  const withWait = { ...t, tools: [t.tools[0], { ...t.tools[1], name: 'exec_command' }, t.tools[2]] };
  assert.deepEqual(lint.detect(withWait), [], 'a non-poll call breaks the repeated polling run');
});

test('no usage data: the turn measures are null, big outputs are still counted', () => {
  const bare = readFileSync(path('claude-turns.jsonl'), 'utf8').replace(/,"usage":\{[^}]*\}/g, '');
  assert.deepEqual(pick(transcriptMetrics(parseTranscript('claude', bare))), [null, null, null, null, 1]);
});

test('turnCount: a file or a Transcript, optionally since a time; resumed sessions count a message once', () => {
  for (const v of ['claude', 'codex']) assert.equal(turnCount(path(`${v}-turns.jsonl`)), 5, v);
  assert.equal(turnCount(path('claude-turns.jsonl'), { since: '2026-12-02T10:00:07.000Z' }), 3);
  assert.equal(turnCount(load('codex'), { since: Date.parse('2026-12-02T10:00:08.000Z') }), 3);
  assert.equal(turnCount(path('missing.jsonl')), null);
  const merged = mergeTranscripts('claude', [load('claude'), load('claude')]);
  assert.equal(turnCount(merged), 5);
  assert.ok(merged.tools.every(c => c.turn < 4));
});

test('serial-reads: three single read-only turns in a row, once per streak', async () => {
  const l = (await loadLints()).find(x => x.id === 'serial-reads');
  for (const v of ['claude', 'codex']) {
    const hits = runLints([l], load(v), 'impl');
    assert.equal(hits.length, 1, v);
    assert.match(hits[0].note, /^3 turns in a row/);
  }
  const t = (...turns) => {
    const tools = turns.flatMap((calls, turn) => calls.map(c => ({ at: null, kind: 'shell', edits: null, read: null, turn, ...c })));
    tools.forEach((c, i) => { c.i = i * 2; });
    return { tools, turns: turns.map(() => ({})), messages: [] };
  };
  const ls = [{ command: 'cd x && ls' }];
  assert.equal(l.detect(t(ls, ls, ls, ls)).length, 1);
  assert.deepEqual(l.detect(t(ls, ls, [{ command: 'npm test' }], ls)), []);
  assert.deepEqual(l.detect(t(ls, ls, [{ kind: 'edit', edits: ['a'] }], ls)), []);
  assert.deepEqual(l.detect(t(ls, ls, [...ls, ...ls], ls)), [], 'a parallel turn is what the lint asks for');
  for (const command of ['cat a > b', 'sed -i s/a/b/ f', 'find . -delete', 'ls && rm a']) assert.deepEqual(l.detect(t(ls, ls, [{ command }])), [], command);
  const asked = t(ls, ls, ls);
  asked.messages.push({ i: 3, role: 'user' });
  assert.deepEqual(l.detect(asked), [], 'a user message in between');
});

test('stored, backfilled, shown to the judge, and flagged as outliers', () => {
  const db = openDb(':memory:');
  const a = { id: 'a1', role: 'impl', vendor: 'claude', model: 'm', state: 'merged', created_at: '2026-12-02T10:00:00.000Z', usage: null };
  const row = measure(db, a, load('claude'));
  assert.deepEqual(pick(row), [5, 3000, 5000, 0.25, 1]);
  db.prepare('UPDATE agent_metrics SET turns = NULL, ctx_avg = NULL, ctx_max = NULL, parallel_share = NULL, big_outputs = NULL').run();
  assert.equal(backfillTurns(db, () => load('claude')), 1);
  assert.equal(backfillTurns(db, () => load('claude')), 0);
  const stored = db.prepare('SELECT * FROM agent_metrics').get();
  assert.deepEqual(pick(stored), [5, 3000, 5000, 0.25, 1]);
  assert.equal(stored.ended_at, row.ended_at);
  assert.equal(stats(db).groups[0].median.parallel_share, 0.25);
  assert.match(condense(null, { agent: 'a1', metrics: stored }), /turns 5, context per turn avg 3000 \/ max 5000 tokens, .*parallel calls 25%, .*10k chars 1/);
  const past = Array.from({ length: 10 }, () => ({ turns: 2, ctx_avg: 100 }));
  assert.deepEqual(outliers(stored, past).map(o => o.metric), ['turns', 'ctx_avg']);
});
