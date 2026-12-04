import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));
const run = (args) => execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });

test('the CLI loads and `local --help` / `satellite --help` print that command usage', () => {
  assert.match(run(['local', '--help']), /^local /m);
  assert.match(run(['satellite', '--help']), /^satellite join/m);
});

test('`start-now --help` prints its usage without calling the broker', () => {
  assert.match(run(['start-now', '--help']), /^start-now AGENT/m);
});

test('review help names the required severities for new findings', () => {
  for (const args of [['--help'], ['review', '--help'], ['review', 'changes', '--help']]) {
    assert.match(run(args), /Each new finding requires severity blocking or minor\./);
  }
});

test('spawn help documents repeatable gate checks', () => {
  assert.match(run(['spawn', '--help']), /--check/);
});
