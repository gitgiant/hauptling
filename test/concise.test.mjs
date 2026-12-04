import { test } from 'node:test';
import assert from 'node:assert/strict';
import { briefWarning, handoffWarning } from '../src/concise.mjs';

// Concise agent-to-agent text (PRD "Concise agent-to-agent text"): warnings over the brief and handoff limits, never refusals.

test('a brief of exactly 2 KB is quiet; one byte more warns', () => {
  assert.equal(briefWarning('a'.repeat(2048)), null);
  assert.match(briefWarning('a'.repeat(2049)), /over 2 KB/);
});

test('brief size counts bytes, not characters', () => {
  // 1000 two-byte characters = 2000 bytes: quiet; 1100 = 2200 bytes: warns.
  assert.equal(briefWarning('é'.repeat(1000)), null);
  assert.match(briefWarning('é'.repeat(1100)), /2200 bytes/);
});

test('an empty or missing brief is quiet', () => {
  assert.equal(briefWarning(''), null);
  assert.equal(briefWarning(undefined), null);
});

test('a handoff within all limits is quiet', () => {
  const lines30 = Array.from({ length: 30 }, () => 'x').join('\n');
  assert.equal(handoffWarning(lines30), null);
  assert.equal(handoffWarning(Array.from({ length: 25 }, (_, i) => 'a'.repeat(i === 24 ? 76 : 100)).join('\n')), null);
});

test('a handoff over 30 lines is rejected with the violated limit', () => {
  const lines31 = Array.from({ length: 31 }, () => 'x').join('\n');
  assert.match(handoffWarning(lines31), /exceeds 30 lines.*31/);
});

test('a handoff over 2500 characters is rejected', () => {
  const w = handoffWarning('a'.repeat(2501));
  assert.match(w, /exceeds 2500 characters.*2501/);
});

test('a handoff line over 200 characters identifies the line', () => {
  assert.match(handoffWarning(`ok\n${'x'.repeat(201)}`), /line 2 exceeds 200 characters.*201/);
});

test('the repository HANDOFF.md obeys the same limits as hauptling handoff', async () => {
  const { readFile } = await import('node:fs/promises');
  const note = await readFile(new URL('../HANDOFF.md', import.meta.url), 'utf8');
  assert.equal(handoffWarning(note), null);
});
