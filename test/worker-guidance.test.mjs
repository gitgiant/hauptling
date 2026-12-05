import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const guidance = [
  '../skills/hauptling-worker/SKILL.md',
  '../prompts/worker-rules.md',
];
const rule = 'For new behavior or a tricky parser/fixture, prove one representative case with a shared fixture or smallest input before expanding the test suite. If the same probe fails repeatedly, isolate its smallest input and inspect the exact error before rewriting.';
const failureRule = 'When a focused test fails, surface the first failing test with its assertion message instead of piping the log to `tail` or rerunning to see metadata (node:test: `node --test <file> 2>&1 | grep -m1 -A 15 \'^not ok\'`; with the spec reporter, read the first ✖ block).';
const sharedBehaviourRule = 'When changing a default or shared behaviour, search `test/` for callers of the changed symbol or event kind and run every matching test file before reporting.';
const scopeRule = 'Name the file you changed: a glob or a directory argument (`test/*.test.mjs`, `test/`) is still the repo\'s full test suite. Never `git push`: only `hauptling report` can push.';
const wordingRule = 'Before rewording generated text (prompts, rules, docs) to satisfy a failing assertion, read the failing assertion and its neighbouring assertions in the test: change only the wording the assertion actually requires.';

function assertRule(path, rule) {
  const content = readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.equal(content.split(rule).length - 1, 1, `${path} should contain the rule exactly once`);
}

test('worker guidance gives the representative-case rule once in each source', () => {
  for (const path of guidance) assertRule(path, rule);
});

test('worker guidance gives the test-failure and generated-text rules once in each source', () => {
  for (const path of guidance) {
    assertRule(path, failureRule);
    assertRule(path, wordingRule);
  }
});

test('worker guidance requires dependent tests for default and shared behaviour changes', () => {
  for (const path of guidance) assertRule(path, sharedBehaviourRule);
});

test('worker guidance names the touched file and forbids pushing from a worker', () => {
  for (const path of guidance) assertRule(path, scopeRule);
});

test('worker rules give first-failure commands beyond node:test', () => {
  for (const hint of ['`-x -q <selector>`', '`cargo test <name>`', '`ctest -R <name> --output-on-failure`']) {
    assertRule('../prompts/worker-rules.md', hint);
  }
});
