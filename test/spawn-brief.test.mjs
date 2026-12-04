import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpawnBrief, spawnBriefOptions } from '../src/spawn-brief.mjs';

test('spawn brief front matter supplies title, difficulty, paths and checks', () => {
  const parsed = parseSpawnBrief(`---
difficulty: hard
files:
  - src/a.mjs
  - test/a.test.mjs
checks:
  - ["node", "--test", "test/a.test.mjs"]
---
# Add a feature

Implement it.`);
  assert.deepEqual(spawnBriefOptions(parsed), {
    brief: '# Add a feature\n\nImplement it.',
    title: 'Add a feature', difficulty: 'hard', mode: 'rule',
    paths: ['src/a.mjs', 'test/a.test.mjs'],
    checks: [['node', '--test', 'test/a.test.mjs']],
  });
});

test('explicit spawn flags override metadata and append checks', () => {
  const parsed = parseSpawnBrief(`---\ndifficulty: easy\nchecks:\n  - ["node", "--test", "test/a.test.mjs"]\n---\n# Brief`);
  assert.deepEqual(spawnBriefOptions(parsed, {
    difficulty: '3', mode: 'cheapest', model: 'chosen-model', title: 'CLI title',
    check: ['["npm","run","lint"]'],
  }), {
    brief: '# Brief', title: 'CLI title', difficulty: 'hard', mode: 'cheapest', paths: undefined,
    checks: [['node', '--test', 'test/a.test.mjs'], ['npm', 'run', 'lint']],
  });
});

test('spawn refuses a brief without a first-level title heading', () => {
  assert.throws(() => parseSpawnBrief('A task with no heading'), /must start with a # title heading/);
  assert.throws(() => parseSpawnBrief('## Not a title\n\n# Later'), /must start with a # title heading/);
});

test('spawn validates front matter check argv arrays', () => {
  assert.throws(() => parseSpawnBrief('---\nchecks:\n  - not-an-array\n---\n# Brief'), /checks must be lists/);
  assert.throws(() => spawnBriefOptions(parseSpawnBrief('# Brief'), { check: ['{}'] }), /non-empty JSON argv array/);
});

test('spawn accepts YAML flow lists with unquoted scalar values', () => {
  const parsed = parseSpawnBrief('---\nfiles: [src/a.mjs, test/a.test.mjs]\nchecks:\n  - [node, --test, test/a.test.mjs]\n---\n# Brief');
  assert.deepEqual(parsed.files, ['src/a.mjs', 'test/a.test.mjs']);
  assert.deepEqual(parsed.checks, [['node', '--test', 'test/a.test.mjs']]);
});
