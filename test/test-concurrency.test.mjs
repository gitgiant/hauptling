// `npm test` runs test files in parallel (PRD "Test audit and a leaner gate", step 1). The flag is the only
// thing keeping that on: a script without it silently runs files one at a time and the gate gets slow again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

test('npm test runs test files with --test-concurrency set to a whole number of at least 2', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const m = /--test-concurrency=(\d+)/.exec(pkg.scripts.test);
  assert.ok(m, `no --test-concurrency in: ${pkg.scripts.test}`);
  assert.ok(Number(m[1]) >= 2, `concurrency ${m[1]} is not parallel`);
  assert.match(pkg.scripts.test, /test\/\*\.test\.mjs/, 'still runs every test file');
});
