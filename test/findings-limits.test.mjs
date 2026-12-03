import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FINDINGS_LIMITS } from '../src/core.mjs';

// PRD "Concise agent-to-agent text", round-1 brief: the limits the briefs state must be the validator's own (no drift).
test('the findings limits in the briefs name the validator\'s severities, count and text cap', () => {
  assert.match(FINDINGS_LIMITS, /severity blocking or minor/);
  assert.match(FINDINGS_LIMITS, /at most 8\b/);
  assert.match(FINDINGS_LIMITS, /text ≤200 characters/);
});

test('both the round-1 and later-round briefs use the shared limits, and none states the old severity scale', () => {
  const src = readFileSync(new URL('../src/core.mjs', import.meta.url), 'utf8');
  assert.ok((src.match(/\$\{FINDINGS_LIMITS\}/g) || []).length >= 2);
  assert.doesNotMatch(src, /high, medium or low/);
});
