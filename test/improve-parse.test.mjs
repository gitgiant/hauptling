import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseClaude, parseCodex, parseTranscript, mergeTranscripts, transcriptMetrics, shellRead, shellEdits, isTestCommand, toolKind } from '../src/improve.mjs';

// Self-improvement loop, part A (PRD "Self-improvement loop"): vendor transcripts → one normalized shape.
const fixture = (f) => readFileSync(new URL(`./fixtures/transcripts/${f}`, import.meta.url), 'utf8');

test('a Claude session: messages, tool calls with results and errors, token totals; sidechain and meta left out', () => {
  const t = parseClaude(fixture('claude-session.jsonl'));
  assert.equal(t.vendor, 'claude');
  assert.equal(t.sessionId, '11111111-2222-3333-4444-555555555555');
  assert.equal(t.model, 'claude-opus-5-5');
  assert.equal(t.cwd, '/work');
  assert.equal(t.start, '2026-12-01T10:00:05.000Z');
  assert.deepEqual(t.messages.map(m => [m.role, m.text]), [
    ['user', 'Read your brief at .hauptling/brief.md and carry it out.'], ['assistant', 'Reading the brief.'], ['assistant', 'Done: a is 2.'],
  ]);
  assert.deepEqual(t.tools.map(c => c.name), ['Read', 'Bash', 'Edit', 'Read', 'Read', 'Bash', 'Bash', 'mcp__codegraph__codegraph_explore']);
  const [read, failing, edit] = t.tools;
  assert.deepEqual(read.read, { path: 'src/a.mjs', whole: true }, 'paths relative to the session cwd');
  assert.equal(failing.command, 'npm test');
  assert.equal(failing.error, true);
  assert.match(failing.result, /# fail 1/);
  assert.deepEqual(edit.edits, ['src/a.mjs']);
  assert.equal(t.tools[4].read.whole, false, 'offset/limit: a partial read');
  assert.equal(t.tools.at(-1).kind, 'mcp');
  // One assistant message split over two lines counts its usage once; tokens_in includes the cached ones.
  assert.deepEqual(t.usage, { in: 9950, out: 120, cached: 9000 });
  // Messages and tool calls share one order.
  const order = [...t.messages, ...t.tools].map(x => x.i).sort((a, b) => a - b);
  assert.deepEqual(order, [...new Set(order)]);
});

test('a Codex rollout: shell, exec_command and apply_patch calls, exit codes, the last token_count', () => {
  const t = parseTranscript('codex', fixture('codex-rollout.jsonl'));
  assert.equal(t.vendor, 'codex');
  assert.equal(t.sessionId, '019a0000-aaaa-7bbb-8ccc-dddddddddddd');
  assert.equal(t.model, 'gpt-5.5-codex');
  assert.deepEqual(t.messages.map(m => m.role), ['user', 'assistant'], 'injected environment context left out');
  assert.deepEqual(t.tools.map(c => [c.kind, c.command, c.error]), [
    ['shell', 'cat src/a.mjs', false], ['edit', null, false], ['shell', 'node --test test/a.test.mjs', true], ['shell', 'node --test test/a.test.mjs', false],
  ]);
  assert.deepEqual(t.tools[0].read, { path: 'src/a.mjs', whole: true });
  assert.deepEqual(t.tools[1].edits, ['src/a.mjs']);
  assert.deepEqual(t.usage, { in: 5000, out: 300, cached: 4000 });
});

test('metrics from a transcript: re-reads without an edit between, repeated commands, test runs', () => {
  const m = transcriptMetrics(parseClaude(fixture('claude-session.jsonl')));
  assert.equal(m.tool_calls, 8);
  assert.equal(m.tool_errors, 1);
  assert.deepEqual(m.tools, { read: { calls: 3, errors: 0 }, shell: { calls: 3, errors: 1 }, edit: { calls: 1, errors: 0 }, mcp: { calls: 1, errors: 0 } });
  assert.equal(m.repeated_reads, 1, 'the read right after the edit is not a re-read; the one after it is');
  assert.equal(m.repeated_commands, 1, '`npm test` twice after the edit (whitespace ignored)');
  assert.equal(m.test_runs, 3);
  assert.equal(m.duration_s, 100);
  const c = transcriptMetrics(parseCodex(fixture('codex-rollout.jsonl')));
  assert.equal(c.repeated_commands, 1);
  assert.equal(c.tokens_cached, 4000);
});

test('garbage and empty input give an empty transcript', () => {
  for (const v of ['claude', 'codex']) {
    const t = parseTranscript(v, 'not json\n{"type":1}\n');
    assert.deepEqual([t.messages.length, t.tools.length, t.usage, t.start], [0, 0, null, null]);
  }
});

test('several sessions merge in time order, usage summed', () => {
  const a = parseCodex(fixture('codex-rollout.jsonl'));
  const b = parseClaude(fixture('claude-session.jsonl'));
  const m = mergeTranscripts('claude', [a, b]);
  assert.equal(m.tools.length, 12);
  assert.equal(m.tools[0].name, 'Read', 'the earlier session first');
  assert.equal(m.usage.in, 14950);
  assert.equal(m.end, a.end);
});

test('shell reads, edits and test commands', () => {
  assert.deepEqual(shellRead('cat /work/src/x.mjs', '/work'), { path: 'src/x.mjs', whole: true });
  assert.deepEqual(shellRead("cd /work && sed -n '10,40p' src/x.mjs"), { path: 'src/x.mjs', whole: false });
  assert.deepEqual(shellRead('head -n 20 a.txt'), { path: 'a.txt', whole: false });
  assert.deepEqual(shellRead('cat a.txt | grep x'), { path: 'a.txt', whole: false });
  assert.equal(shellRead('ls -la'), null);
  assert.deepEqual(shellEdits("sed -i 's/a/b/' src/x.mjs"), ['src/x.mjs']);
  assert.deepEqual(shellEdits("apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: n.txt\n+x\n*** End Patch\nEOF"), ['n.txt']);
  assert.deepEqual(shellEdits("cat > notes.md <<'EOF'\nx\nEOF"), ['notes.md']);
  assert.equal(shellEdits('git status'), null);
  for (const c of ['npm test', 'node --test test/a.test.mjs', 'pytest -q', 'hauptling test request --sha abc', 'cargo test']) assert.ok(isTestCommand(c), c);
  for (const c of ['npm install', 'git log --oneline', 'cat test/a.test.mjs']) assert.ok(!isTestCommand(c), c);
  assert.equal(toolKind('codex', 'apply_patch'), 'edit');
  assert.equal(toolKind('claude', 'Glob'), 'search');
  assert.equal(toolKind('claude', 'Whatever'), 'other');
});

test('pi (local) session: messages, tool calls with results, a turn per request with its context, usage', async () => {
  const { parsePi, turnCount, loadTranscript } = await import('../src/improve.mjs');
  const text = fixture('pi-session.jsonl');
  const t = parsePi(text);
  assert.equal(t.vendor, 'local');
  assert.equal(t.sessionId, '01a236c4-8ef8-7322-a50e-07f9274ed3b2');
  assert.equal(t.model, 'Qwen3.6-35B-A3B');
  assert.equal(t.cwd, '/work');
  assert.deepEqual(t.messages.map(m => [m.role, m.text]), [['user', 'Read your brief'], ['assistant', 'All done.']], 'injected Hauptling messages left out');
  assert.deepEqual(t.tools.map(c => [c.name, c.kind, c.turn, c.error]), [['bash', 'shell', 0, false], ['read', 'read', 1, false]]);
  assert.equal(t.tools[0].command, 'seq 1 3000');
  assert.deepEqual(t.tools[1].read, { path: 'a.txt', whole: true });
  assert.equal(t.tools[1].result, 'hello\n', 'mail appended to a tool result is not its output');
  assert.deepEqual(t.turns.map(u => u.ctx), [1000, 2000, 3000]);
  assert.deepEqual(t.usage, { in: 6000, out: 150, cached: 600 });
  assert.deepEqual(parseTranscript('local', text), t);
  assert.equal(toolKind('local', 'grep'), 'search');
  assert.equal(turnCount(new URL('./fixtures/transcripts/pi-session.jsonl', import.meta.url).pathname), 3, 'told apart from Claude by its header');
  const m = transcriptMetrics(t);
  assert.equal(m.tool_calls, 2);
  // A kept transcript dir: the slot-relative layout parking and copyTranscript write.
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'hl-kept-'));
  mkdirSync(join(dir, 'pi', 'sessions'), { recursive: true });
  writeFileSync(join(dir, 'pi', 'sessions', `2026-12-02T12-39-41-049Z_${t.sessionId}.jsonl`), text);
  assert.deepEqual(loadTranscript(dir, 'local').usage, t.usage);
});
