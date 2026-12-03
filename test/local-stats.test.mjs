import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb } from '../src/db.mjs';
import { localTurnStats, measure, parsePi, transcriptMetrics } from '../src/improve.mjs';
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
