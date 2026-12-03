import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { parseClaude, copyTranscript, slotSources, hostSources, loadTranscript, mainFiles, saveTranscriptRow, transcriptRow, pinTranscript, pruneTranscripts, measure, outliers, quantile, stats, show, loadLints, OUTLIER } from '../src/improve.mjs';

// Self-improvement loop, part A: keeping transcripts, measuring agents, outliers, the `improve` read side.
const CLAUDE = readFileSync(new URL('./fixtures/transcripts/claude-session.jsonl', import.meta.url), 'utf8');
const SID = '11111111-2222-3333-4444-555555555555';
const tmp = () => mkdtempSync(join(tmpdir(), 'improve-'));
const put = (path, text, mtime = null) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); if (mtime) utimesSync(path, mtime, mtime); };

test('copyTranscript: the allowlisted files of the session, the newest copy of each winning', () => {
  const slot = tmp(), parked = tmp(), dest = join(tmp(), 'agent');
  put(join(slot, 'claude/projects/-work', `${SID}.jsonl`), 'old', new Date('2026-11-01'));
  put(join(slot, 'claude/projects/-work', SID, 'subagents/agent-1.jsonl'), 'sub');
  put(join(slot, 'claude/projects/-work', 'other-session-id.jsonl'), 'not this one');
  put(join(slot, 'claude/.credentials.json'), 'secret');
  put(join(parked, 'claude/projects/-work', `${SID}.jsonl`), CLAUDE, new Date('2026-11-02'));
  const sources = [...slotSources(parked, 'claude'), ...slotSources(slot, 'claude')];
  const r = copyTranscript({ sources, dest, vendor: 'claude', sessionIds: [SID] });
  assert.deepEqual(r.files, [`claude/projects/-work/${SID}.jsonl`, `claude/projects/-work/${SID}/subagents/agent-1.jsonl`]);
  assert.equal(readFileSync(join(dest, `claude/projects/-work/${SID}.jsonl`), 'utf8'), CLAUDE, 'the parked copy is newer');
  assert.ok(!existsSync(join(dest, 'claude/.credentials.json')));
  // Copying again from the slot alone (the parked copy dropped) keeps the newer kept file.
  const again = copyTranscript({ sources: slotSources(slot, 'claude'), dest, vendor: 'claude', sessionIds: [SID] });
  assert.equal(again.copied, 0);
  assert.equal(readFileSync(join(dest, `claude/projects/-work/${SID}.jsonl`), 'utf8'), CLAUDE);
  // A newer slot file replaces it.
  put(join(slot, 'claude/projects/-work', `${SID}.jsonl`), `${CLAUDE}\n`, new Date('2026-11-03'));
  assert.equal(copyTranscript({ sources: slotSources(slot, 'claude'), dest, vendor: 'claude', sessionIds: [SID] }).copied, 1);
  assert.deepEqual(mainFiles(dest, 'claude'), [`claude/projects/-work/${SID}.jsonl`], 'subagent transcripts are not main files');
  assert.equal(loadTranscript(dest, 'claude').tools.length, 8);
});

test('copyTranscript: Codex rollouts by id, symlinked roots skipped, nothing found copies nothing', () => {
  const slot = tmp(), dest = join(tmp(), 'a');
  put(join(slot, 'codex-key/sessions/2026/12/01', 'rollout-2026-12-01T11-00-00-019a0000-aaaa.jsonl'), '{}');
  put(join(slot, 'codex/sessions/2026/12/01', 'rollout-x-other.jsonl'), '{}');
  const r = copyTranscript({ sources: slotSources(slot, 'codex'), dest, vendor: 'codex', sessionIds: ['019a0000-aaaa'] });
  assert.deepEqual(r.files, ['codex-key/sessions/2026/12/01/rollout-2026-12-01T11-00-00-019a0000-aaaa.jsonl']);
  const evil = tmp();
  mkdirSync(join(evil, 'codex'));
  symlinkSync(join(slot, 'codex-key/sessions'), join(evil, 'codex/sessions'));
  assert.deepEqual(copyTranscript({ sources: slotSources(evil, 'codex'), dest: join(tmp(), 'b'), vendor: 'codex', sessionIds: ['019a0000-aaaa'] }).files, []);
  assert.deepEqual(copyTranscript({ sources: slotSources(slot, 'agy'), dest: join(tmp(), 'c'), vendor: 'agy', sessionIds: ['x1234'] }).files, []);
  assert.deepEqual(hostSources('claude', { CLAUDE_CONFIG_DIR: '/c' }, '/h'), [{ dir: '/c/projects', prefix: 'claude/projects' }]);
  assert.deepEqual(hostSources('codex', {}, '/h'), [{ dir: '/h/.codex/sessions', prefix: 'codex/sessions' }]);
});

test('pruning: older than 30 days and not pinned', () => {
  const db = openDb(':memory:');
  const root = tmp();
  const old = new Date(Date.now() - 31 * 86400e3).toISOString();
  for (const id of ['a1', 'a2', 'a3']) { put(join(root, id, 'f.jsonl'), 'x'); saveTranscriptRow(db, { agent: id, vendor: 'claude', sessionIds: ['s'], files: ['f.jsonl'], bytes: 1, at: id === 'a3' ? new Date().toISOString() : old }); }
  assert.equal(pinTranscript(db, 'a2'), true, 'part B pins what an open proposal cites');
  assert.equal(pruneTranscripts(db, root), 1);
  assert.ok(!existsSync(join(root, 'a1')));
  assert.ok(existsSync(join(root, 'a2')) && existsSync(join(root, 'a3')));
  assert.ok(transcriptRow(db, 'a1').pruned_at, 'its row stays');
  assert.equal(pruneTranscripts(db, root), 0);
  // Re-keeping refreshes it but keeps the pin.
  saveTranscriptRow(db, { agent: 'a2', vendor: 'claude', sessionIds: ['s'], files: [], bytes: 0 });
  assert.equal(transcriptRow(db, 'a2').pinned, 1);
});

test('the outlier rule: above the p90 of the group, with at least 10 before it', () => {
  assert.equal(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9);
  const history = Array.from({ length: 10 }, (_, i) => ({ tool_calls: i + 1, cost_usd: 1, repeated_reads: 0 }));
  assert.deepEqual(outliers({ tool_calls: 10, cost_usd: 1.5, repeated_reads: 0 }, history), [{ metric: 'cost_usd', value: 1.5, p90: 1 }, { metric: 'tool_calls', value: 10, p90: 9 }]);
  assert.deepEqual(outliers({ tool_calls: 99 }, history.slice(0, OUTLIER.min - 1)), [], 'too little history');
});

test('measure: metrics from the usage, the transcript and the store; lint hits; outliers; show and stats', async () => {
  const db = openDb(':memory:');
  const lints = await loadLints();
  const ts = (i) => new Date(Date.UTC(2026, 10, 1 + i)).toISOString();
  const base = { role: 'impl', vendor: 'claude', model: 'claude-opus-5-5', repo: 'gitgiant/demo', delegator: 'd_1', state: 'merged', created_at: ts(0) };
  for (let i = 0; i < 12; i++) measure(db, { ...base, id: `h${i}`, created_at: ts(i), usage: JSON.stringify({ tokens_in: 1000, tokens_out: 100, cost_usd: 0.5 }) }, null, { lints, at: ts(i + 1) });
  db.prepare("INSERT INTO mail (recipient, sender, text, at) VALUES ('a1', 'hauptling', 'CI failed on abc: lint', 'x'), ('a1', 'd_1', 'hi', 'x'), ('d_1', 'a1', 'done', 'x')").run();
  db.prepare("INSERT INTO events (delegator, agent, kind, text, at) VALUES ('d_1', 'a1', 'gate-failed', 'x', 'x')").run();
  db.prepare("INSERT INTO tests (id, agent, requester, repo, sha, timeout_s, round, purpose, state, created_at) VALUES ('t1', 'a1', 'a1', 'r', 's', 60, 1, 'agent', 'done', 'x'), ('t2', 'a1', 'a1', 'r', 's', 60, 1, 'gate', 'done', 'x')").run();
  const t = parseClaude(CLAUDE);
  // A lint hit: the same test command 3 times with no edit (appended to the fixture's tools).
  t.tools.push(...[0, 1].map(k => ({ ...t.tools.at(-2), i: 100 + k })));
  const r = measure(db, { ...base, id: 'a1', review_round: 2, points_5h: 1.5, usage: JSON.stringify({ tokens_in: 5000, tokens_out: 900, cache_read_tokens: 4000, cost_usd: 2.5 }) }, t, { lints, at: ts(20) });
  assert.equal(r.tokens_in, 5000, 'the usage the broker recorded wins over the transcript totals');
  assert.equal(r.tokens_cached, 4000);
  assert.equal(r.cost_usd, 2.5);
  assert.equal(r.points_5h, 1.5);
  assert.equal(r.duration_s, 100, 'from the transcript');
  assert.deepEqual([r.test_rounds, r.gate_failures, r.ci_failures, r.review_rounds, r.mail_in, r.mail_out], [1, 1, 1, 2, 2, 1]);
  assert.deepEqual(r.hits.map(h => h.lint), ['test-rerun-no-edit']);
  assert.ok(r.outliers.some(o => o.metric === 'cost_usd' && o.p90 === 0.5));
  assert.equal(r.flagged, 1);
  // Measured again (a restarted agent ending again): replaced, not added.
  measure(db, { ...base, id: 'a1', usage: null }, t, { lints, at: ts(21) });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM lint_hits WHERE agent = 'a1'").get().n, 1);
  const s = show(db, 'a1');
  assert.equal(s.metrics.tools.shell.calls, 5);
  assert.equal(s.hits[0].lint, 'test-rerun-no-edit');
  assert.equal(s.transcript, null);
  assert.equal(show(db, 'nobody'), null);
  const st = stats(db, {});
  assert.equal(st.agents, 13);
  assert.equal(st.flagged, 1);
  assert.deepEqual(st.groups.map(g => [g.role, g.model, g.agents]), [['impl', 'claude-opus-5-5', 13]]);
  assert.deepEqual(st.lints.map(l => ({ ...l })), [{ lint: 'test-rerun-no-edit', hits: 1, agents: 1 }]);
  assert.equal(stats(db, { since: ts(15) }).agents, 1);
  assert.equal(stats(db, { role: 'review' }).agents, 0);
  assert.equal(stats(db, { repo: 'gitgiant/demo' }).agents, 13);
});
