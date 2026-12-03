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

test('a handoff of 30 lines and 2500 characters is quiet', () => {
  const lines30 = Array.from({ length: 30 }, () => 'x').join('\n');
  assert.equal(handoffWarning(lines30), null);
  assert.equal(handoffWarning('a'.repeat(2500)), null);
});

test('a handoff over 30 lines warns with both numbers', () => {
  const lines31 = Array.from({ length: 31 }, () => 'x').join('\n');
  assert.match(handoffWarning(lines31), /31 lines/);
});

test('a handoff over 2500 characters warns even on one line', () => {
  const w = handoffWarning('a'.repeat(2501));
  assert.match(w, /2501 characters/);
  assert.match(w, /1 lines/);
});
