import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadLints, runLints, parseTranscript } from '../src/improve.mjs';

// Transcript lints (transcript-lints/*.mjs): deterministic failure detectors run on every ended agent's transcript.
const fixture = (v, f) => parseTranscript(v, readFileSync(new URL(`./fixtures/transcripts/${f}`, import.meta.url), 'utf8'));

let at = 0;
const call = (fields) => ({ i: at, at: new Date(Date.UTC(2026, 11, 1, 10, 0, at++)).toISOString(), id: null, name: 'Bash', kind: 'shell', args: {}, command: null, read: null, edits: null, result: '', resultChars: 0, error: false, ...fields });
const transcript = (tools) => ({ vendor: 'claude', sessionId: 's', model: 'm', cwd: '/work', start: tools[0]?.at ?? null, end: tools.at(-1)?.at ?? null, messages: [], tools, usage: null });
const bigRead = (path) => call({ name: 'Read', kind: 'read', read: { path, whole: true }, resultChars: 12000 });
const edit = (path) => call({ name: 'Edit', kind: 'edit', edits: [path] });
const sh = (command, extra = {}) => call({ command, ...extra });

const byId = async () => Object.fromEntries((await loadLints()).map(l => [l.id, l]));

test('the shipped lints load, each with an id, a description and detect', async () => {
  const lints = await loadLints();
  assert.deepEqual(lints.map(l => l.id).sort(), readdirSync(new URL('../transcript-lints/', import.meta.url)).filter(f => f.endsWith('.mjs')).map(f => f.replace(/\.mjs$/, '')).sort());
  for (const l of lints) assert.ok(l.description && typeof l.detect === 'function', l.id);
});

test('the fixtures hit no lint', async () => {
  const lints = await loadLints();
  assert.deepEqual(runLints(lints, fixture('claude', 'claude-session.jsonl'), 'impl'), []);
  assert.deepEqual(runLints(lints, fixture('codex', 'codex-rollout.jsonl'), 'impl'), []);
});

test('reread-whole-file: a large file read whole 3 times, once per file', async () => {
  const { 'reread-whole-file': l } = await byId();
  const t = transcript([bigRead('src/core.mjs'), edit('src/core.mjs'), bigRead('src/core.mjs'), bigRead('src/core.mjs'), bigRead('src/core.mjs'), bigRead('src/b.mjs')]);
  const hits = l.detect(t);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].at, t.tools[3].at, 'at the third whole read (an edit between doesn\'t excuse reading it whole again)');
  assert.match(hits[0].note, /src\/core\.mjs \(12k chars\) read whole 4 times/);
  // Small files and partial reads don't count.
  assert.deepEqual(l.detect(transcript([1, 2, 3].map(() => call({ kind: 'read', read: { path: 'x', whole: true }, resultChars: 500 })))), []);
  assert.deepEqual(l.detect(transcript([1, 2, 3].map(() => call({ kind: 'read', read: { path: 'x', whole: false }, resultChars: 20000 })))), []);
});

test('test-rerun-no-edit: the same test command 3 times with no edit between', async () => {
  const { 'test-rerun-no-edit': l } = await byId();
  assert.equal(l.detect(transcript([sh('npm test'), sh('npm  test'), sh('git status'), sh('npm test')])).length, 1);
  assert.deepEqual(l.detect(transcript([sh('npm test'), sh('npm test'), edit('a'), sh('npm test')])), [], 'an edit resets the count');
  assert.deepEqual(l.detect(transcript([sh('git status'), sh('git status'), sh('git status')])), [], 'not a test command');
});

test('codex-impl-full-suite flags a Codex implementer running npm test without a selector, and no other vendor or file-scoped run', async () => {
  const { 'codex-impl-full-suite': l } = await byId();
  assert.equal(l.detect({ ...transcript([sh('npm test > /tmp/x.log 2>&1'), sh('npm test -- --test-concurrency=8'), sh('npm test -- test/review.test.mjs'), sh('node --test test/a.test.mjs')]), vendor: 'codex' }).length, 2);
  assert.equal(l.detect({ ...transcript([sh('npm test')]), vendor: 'claude' }).length, 0);
});

test('review-full-suite flags full-suite runs for reviewers, across vendors and command shapes', async () => {
  const { 'review-full-suite': l } = await byId();
  const commands = [
    'npm test', // bare npm test
    'npm test -- --test-concurrency=8', // flags only, no selector
    'npm test &', // backgrounded (codex PTY evidence)
    'npm run test',
    'node --test',
    'node --test test/', // suite-wide broad path
    'make test',
  ];
  const focused = ['npm test -- test/review.test.mjs', 'node --test test/review-briefs.test.mjs', 'git status'];
  for (const vendor of ['claude', 'codex']) {
    const hits = l.detect({ ...transcript([...commands, ...focused].map(sh)), vendor });
    assert.equal(hits.length, commands.length, vendor);
  }
  assert.deepEqual(runLints([l], transcript([sh('npm test')]), 'impl'), [], 'implementers are outside this lint');
});

test('repeated-failing-command: the same command failing 3 times with no edit between', async () => {
  const { 'repeated-failing-command': l } = await byId();
  const fail = (c) => sh(c, { error: true, result: '\nError: nope\n' });
  const hits = l.detect(transcript([fail('make build'), fail('make build'), fail('make build')]));
  assert.equal(hits.length, 1);
  assert.match(hits[0].note, /`make build` failed 3 times .*Error: nope/);
  assert.deepEqual(l.detect(transcript([fail('x'), fail('x'), edit('a'), fail('x')])), []);
  assert.deepEqual(l.detect(transcript([fail('x'), sh('x'), fail('x')])), [], 'only failures count');
});

test('long-command-output: 3 shell commands printing 12k+ chars', async () => {
  const { 'long-command-output': l } = await byId();
  const loud = (c) => sh(c, { resultChars: 30000 });
  assert.equal(l.detect(transcript([loud('npm test'), loud('git log'), loud('cat x | grep y')].map((c, i) => (i === 2 ? { ...c, read: null } : c)))).length, 1);
  assert.deepEqual(l.detect(transcript([loud('a'), loud('b')])), []);
  assert.equal(l.detect(transcript([0, 1, 2].map(i => sh('c' + i, { resultChars: 12000 })))).length, 1);
});

test('background-output-polling: repeated reads and duplicate Claude monitors', async () => {
  const l = (await import('../transcript-lints/background-output-polling.mjs')).default;
  const monitor = (name) => call({ name, kind: 'mcp' });
  const repeated = transcript([sh('cat /tmp/run.output'), sh('sleep 1'), sh('tail -n 5 /tmp/run.output')]);
  assert.equal(l.detect(repeated).length, 1);
  assert.match(l.detect(repeated)[0].note, /one Monitor and end the turn/);
  assert.equal(l.detect(transcript([monitor('Monitor'), monitor('Monitor'), monitor('ScheduleWakeup')])).length, 1);
  assert.deepEqual(l.detect({ ...repeated, vendor: 'codex' }), [], 'other vendors are unaffected');
  assert.deepEqual(l.detect(transcript([sh('cat /tmp/a.output'), sh('cat /tmp/b.output')])), [], 'isolated reads are not a polling loop');
});

test('polling-loops flags repeated wait plus PR checks and Codex empty write_stdin loops', async () => {
  const { 'polling-loops': l } = await byId();
  const codex = transcript([sh('sleep 55'), sh('gh pr checks 149'), sh('sleep 55'), sh('git ls-remote origin')]);
  codex.vendor = 'codex';
  assert.equal(l.detect(codex).length, 1);
  const stdin = transcript([1, 2, 3].map(() => call({ name: 'write_stdin', args: { session_id: 4, chars: '' } })));
  stdin.vendor = 'codex';
  assert.match(l.detect(stdin)[0].note, /write_stdin/);
  assert.deepEqual(l.detect(transcript([sh('sleep 5'), sh('git status')])), []);
  assert.deepEqual(l.detect(transcript([1, 2, 3].map(() => call({ name: 'write_stdin', args: { chars: '' } })))), []);
});

test('post-report-work: flags Codex tool calls and sleeps after a successful report', async () => {
  const l = (await import('../transcript-lints/post-report-work.mjs')).default;
  const report = sh('hauptling report "done"');
  const tests = sh('npm test');
  const gh = call({ name: 'mcp__codex_apps__github_get_pr_info', kind: 'mcp', command: null });
  const sleep = sh('sleep 55');
  const hits = l.detect(transcript([report, tests, gh, sleep]));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].at, tests.at);
  assert.match(hits[0].note, /after hauptling report/);
  assert.deepEqual(l.detect(transcript([report])), []);
  assert.deepEqual(l.detect(transcript([sh('echo "hauptling report"'), tests])), []);
});

test('unchanged-baseline flags a local implementer who claims an empty stash proved a baseline', async () => {
  const lint = (await byId())['unchanged-baseline'];
  const say = (text, role = 'assistant') => ({ role, content: [{ type: 'text', text }] });
  // Pi stores bash calls in assistant content and results in separate toolResult messages.
  const bash = (id, command, text, isError = false) => [
    { role: 'assistant', content: [{ type: 'toolCall', name: 'bash', id, arguments: { command } }] },
    { ...say(text, 'toolResult'), toolCallId: id, toolName: 'bash', isError },
  ];
  const session = (messages) => parseTranscript('local', messages.map((message, i) => JSON.stringify({
    type: 'message', message, timestamp: new Date(i * 1000).toISOString(),
  })).join('\n'));
  const commit = bash('commit', 'git commit -m fix', '[worker abc1234] fix');
  const stash = bash('stash', 'git stash', 'No local changes to save');
  const rerun = bash('rerun', 'node --test test/example.test.mjs', '# fail 12', true);
  const assertion = 'The 12 test failures are pre-existing.';
  const unchanged = session([...commit, ...stash, ...rerun, say(assertion), say(assertion)]);
  const hits = runLints([lint], unchanged, 'impl');
  assert.deepEqual(hits.map(({ lint, at }) => [lint, at]), [['unchanged-baseline', unchanged.messages[0].at]]);
  assert.match(hits[0].note, /task base SHA/);
  assert.deepEqual(runLints([lint], unchanged, 'review'), []);
  assert.deepEqual(runLints([lint], { ...unchanged, vendor: 'codex' }, 'impl'), []);

  const atRevision = (sha) => bash('worktree', `git worktree add --detach /tmp/base ${sha}`,
    `Preparing worktree (detached HEAD ${sha})\nHEAD is now at ${sha} example`);
  const rerunAtBase = bash('baseline', 'cd /tmp/base && node --test test/example.test.mjs', '# fail 12', true);
  assert.deepEqual(lint.detect(session([...commit, ...stash, ...atRevision('def1234'), ...rerunAtBase, say(assertion)])), []);
  assert.equal(lint.detect(session([...commit, ...stash, ...atRevision('abc1234'), ...rerunAtBase, say(assertion)])).length, 1);
  const failedCheckout = bash('worktree', 'git worktree add --detach /tmp/base missing', 'fatal: invalid reference: missing', true);
  assert.equal(lint.detect(session([...commit, ...stash, ...failedCheckout, say(assertion)])).length, 1);

  const report = bash('report', `hauptling report "${assertion}"`, '');
  assert.equal(lint.detect(session([...commit, ...stash, ...rerun, ...report])).length, 1);
  assert.deepEqual(lint.detect(session([...stash, say(assertion)])), []);
  assert.deepEqual(lint.detect(session([...commit, ...stash, say(assertion, 'user'), say('The failures may be pre-existing.')])), []);
  const savedStash = bash('stash', 'git stash', 'Saved working directory and index state WIP on worker');
  assert.deepEqual(lint.detect(session([...commit, ...savedStash, say(assertion)])), []);
});

test('role-scoped lints and a lint that throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lints-'));
  writeFileSync(join(dir, 'a-review.mjs'), "export default { id: 'review-only', role: 'review', description: 'x', detect: () => [{ at: null, note: 'hit' }] };\n");
  writeFileSync(join(dir, 'b-throws.mjs'), "export default { id: 'throws', description: 'x', detect() { throw new Error('boom'); } };\n");
  writeFileSync(join(dir, 'c-broken.mjs'), 'export default { id: 3 };\n');
  const logged = [];
  const lints = await loadLints(dir, m => logged.push(m));
  assert.deepEqual(lints.map(l => l.id), ['review-only', 'throws']);
  assert.match(logged.join('\n'), /c-broken\.mjs: needs a default export/);
  assert.deepEqual(runLints(lints, transcript([]), 'impl', m => logged.push(m)), []);
  assert.deepEqual(runLints(lints, transcript([]), 'review'), [{ lint: 'review-only', at: null, note: 'hit' }]);
  assert.match(logged.join('\n'), /throws: boom/);
});
