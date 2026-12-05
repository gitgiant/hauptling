import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const guidance = [
  '../skills/hauptling-worker/SKILL.md',
  '../prompts/worker-rules.md',
];
const rule = 'For new behavior or a tricky parser/fixture, prove one representative case with a shared fixture or smallest input before expanding the test suite. If the same probe fails repeatedly, isolate its smallest input and inspect the exact error before rewriting.';

test('worker guidance gives the representative-case rule once in each source', () => {
  for (const path of guidance) {
    const content = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.equal(content.split(rule).length - 1, 1, `${path} should contain the rule exactly once`);
  }
});
