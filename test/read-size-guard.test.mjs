import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BIG_RESULT, readSizeGuard } from '../src/vendors.mjs';
import { runHook } from '../bin/hauptling.mjs';

function workerClone(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-read-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.hauptling'));
  writeFileSync(join(dir, '.hauptling', 'brief.md'), '# Brief\n');
  writeFileSync(join(dir, 'big.md'), 'x'.repeat(BIG_RESULT + 1));
  writeFileSync(join(dir, 'small.md'), 'x'.repeat(100));
  return dir;
}

const read = (cwd, input) => ({ cwd, tool_name: 'Read', tool_input: input });

test('readSizeGuard blocks a whole-file Read of a big file for a paid worker, not ranges or small files', (t) => {
  const dir = workerClone(t);
  const reason = readSizeGuard('claude', 'PreToolUse', read(dir, { file_path: 'big.md' }));
  assert.match(reason, /big\.md is \d+ bytes; .*Read a range/);
  assert.equal(readSizeGuard('claude', 'PreToolUse', read(dir, { file_path: join(dir, 'big.md') })) !== null, true, 'absolute paths too');
  assert.equal(readSizeGuard('claude', 'PreToolUse', read(dir, { file_path: 'big.md', offset: 1 })), null);
  assert.equal(readSizeGuard('claude', 'PreToolUse', read(dir, { file_path: 'big.md', limit: 200 })), null);
  assert.equal(readSizeGuard('claude', 'PreToolUse', read(dir, { file_path: 'small.md' })), null);
  assert.equal(readSizeGuard('claude', 'PreToolUse', read(dir, { file_path: 'missing.md' })), null);
  assert.equal(readSizeGuard('claude', 'PreToolUse', { cwd: dir, tool_name: 'Edit', tool_input: { file_path: 'big.md' } }), null);
});

test('readSizeGuard leaves other vendors, events and non-worker directories alone', (t) => {
  const dir = workerClone(t);
  const input = { file_path: 'big.md' };
  assert.equal(readSizeGuard('codex', 'PreToolUse', read(dir, input)), null);
  assert.equal(readSizeGuard('claude', 'PostToolUse', read(dir, input)), null);
  const plain = mkdtempSync(join(tmpdir(), 'hl-plain-'));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  writeFileSync(join(plain, 'big.md'), 'x'.repeat(BIG_RESULT + 1));
  assert.equal(readSizeGuard('claude', 'PreToolUse', read(plain, input)), null);
});

test('runHook denies a whole-file Read of a big file before it runs', async (t) => {
  const dir = workerClone(t);
  const out = await runHook('claude', 'PreToolUse', { hook_event_name: 'PreToolUse', ...read(dir, { file_path: 'big.md' }) }, async () => ({}));
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /Read a range/);
});
