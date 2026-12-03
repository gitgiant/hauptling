import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb } from '../src/db.mjs';
import { localTurnStats, measure, parsePi, toolCounts, toolKind, toolSummary, transcriptMetrics } from '../src/improve.mjs';
import { localStatsSummary, localStatsText, localTaskStats, PI_HARNESS_MERGED_AT } from '../src/local-stats.mjs';

const fixture = readFileSync(new URL('./fixtures/transcripts/pi-session.jsonl', import.meta.url), 'utf8');

test('local stats measures pi work by report round and retains measurements without the transcript', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const agent = {
    id: 'local_worker', vendor: 'local', state: 'merged',
    created_at: '2026-12-02T12:39:40.000Z', updated_at: '2026-12-02T12:40:00.000Z',
  };
  for (const at of ['2026-12-02T12:39:41.330Z', '2026-12-02T12:39:42.000Z']) {
    db.prepare("INSERT INTO events (delegator, agent, kind, text, at) VALUES ('d', ?, 'report', '', ?)").run(agent.id, at);
  }
  const job = db.prepare(`INSERT INTO tests (id, agent, sha, gpu, on_host, purpose, report, state, requester, repo, timeout_s, round, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'done', 'd', 'repo', 10, 1, ?)`);
  for (const [id, sha, gpu, onHost, purpose, status] of [
    ['cpu', 'first', 0, 0, 'gate', 'fail'],
    ['gpu', 'first', 1, 0, 'gate', 'pass'],
    ['host', 'second', 0, 1, 'gate', 'pass'],
    ['cancelled', 'third', 0, 0, 'gate', 'cancelled'],
    ['manual', 'fourth', 0, 0, 'agent', 'pass'],
  ]) job.run(id, agent.id, sha, gpu, onHost, purpose, JSON.stringify({ status }), agent.created_at);

  const transcript = parsePi(fixture);
  const row = localTaskStats(db, agent, transcript);
  assert.deepEqual(row, {
    id: agent.id, createdAt: agent.created_at, rounds: [2, 1], turns: 3, tools: 2, rereads: 0, streak: 1,
    cached: 600, uncached: 5400, peak: 3000, wall: 20, gateRounds: 2, outcome: 'merged', settled: true,
  });
  measure(db, agent, transcript, { at: agent.updated_at });
  assert.deepEqual(localTaskStats(db, agent, null), row);

  const later = localTaskStats(db, {
    ...agent, id: 'local_later', created_at: PI_HARNESS_MERGED_AT,
    escalated: JSON.stringify({ at: '2026-12-03T02:33:00.000Z', to: 'paid_worker' }),
    usage: JSON.stringify({ tokens_in: 15, cache_read_tokens: 5 }),
  }, null);
  assert.equal(later.outcome, 'escalated');
  assert.equal(later.wall, 12);
  assert.equal(later.uncached, 10);
  const tasks = [row, later];
  const summary = localStatsSummary(tasks);
  assert.deepEqual(summary.map(c => [c.count, c.merged, c.medians.turnsPerRound]), [[1, 1, 1.5], [1, 0, null]]);
  assert.match(localStatsText({ tasks, summary }), /local_worker · turns\/round 2\/1 .*merge rate 100% \(1\/1\).*merge rate 0% \(0\/1\)/s);
});

test('batched file reads count re-reads and break the serial streak, and edits reset re-reads', () => {
  const more = [
    ['read', { path: 'a.txt' }],
    ['read', { path: 'a.txt' }],
    ['read_many', { reads: [{ path: 'a.txt' }, { path: 'b.txt' }] }],
    ['edit', { path: 'a.txt' }],
    ['read_many', { reads: [{ path: 'a.txt' }] }],
  ].map(([name, args], i) => JSON.stringify({
    type: 'message', id: `extra-${i}`, timestamp: `2026-12-02T12:39:4${i + 2}.000Z`,
    message: { role: 'assistant', content: [{ type: 'toolCall', id: `call-${i}`, name, arguments: args }] },
  }));
  const transcript = parsePi([fixture, ...more].join('\n'));
  assert.deepEqual(localTurnStats(transcript, [{ at: '2026-12-02T12:39:43.000Z' }]), { rounds: [5, 3], streak: 2 });
  assert.equal(transcriptMetrics(transcript).repeated_reads, 3);
});

test('transcript metrics count calls and failed calls per tool kind', () => {
  const line = (o) => JSON.stringify(o);
  const call = (id, name, args) => line({ type: 'message', timestamp: '2026-12-02T10:00:00.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }] } });
  const result = (id, name, text, isError) => line({ type: 'message', timestamp: '2026-12-02T10:00:01.000Z', message: { role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text }], isError } });
  const text = [
    call('c1', 'bash', { command: 'npm test' }), result('c1', 'bash', 'not ok', true),
    call('c2', 'bash', { command: 'ls' }), result('c2', 'bash', 'a.mjs', false),
    call('c3', 'read', { path: 'src/a.mjs' }), result('c3', 'read', 'code', false),
  ].join('\n');
  const m = transcriptMetrics(parsePi(text));
  assert.equal(m.tool_calls, 3);
  assert.equal(m.tool_errors, 1);
  const kinds = Object.values(m.tools);
  assert.equal(kinds.reduce((s, k) => s + k.calls, 0), 3);
  assert.equal(kinds.reduce((s, k) => s + k.errors, 0), 1);
  const shell = Object.entries(m.tools).find(([kind]) => kind === toolKind('local', 'bash'))[1];
  assert.deepEqual(shell, { calls: 2, errors: 1 });
  assert.deepEqual(m.tools[toolKind('local', 'read')], { calls: 1, errors: 0 });
});

test('stored tools read back with errors, and rows from before the errors were kept still read', () => {
  assert.deepEqual(toolCounts({ shell: { calls: 4, errors: 2 } }), { shell: { calls: 4, errors: 2 } });
  assert.deepEqual(toolCounts({ shell: 4 }), { shell: { calls: 4, errors: null } });
  assert.deepEqual(toolCounts(null), {});
});

test('improve show prints tool calls with failures; rows from before the errors were kept print the count only', () => {
  assert.equal(toolSummary({ read: { calls: 9, errors: 1 }, shell: { calls: 4, errors: 0 } }), 'read 9 (1 failed), shell 4');
  assert.equal(toolSummary({ read: 9, shell: 4 }), 'read 9, shell 4');
  assert.equal(toolSummary(null), 'none');
});
