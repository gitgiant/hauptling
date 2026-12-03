import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bounded, boundedTrim } from '../src/util.mjs';

test('bounded: rejects empty text', () => {
  assert.throws(() => bounded('', 300, 'Report'), /must contain 1–300/);
  assert.throws(() => bounded(null, 300, 'Report'), /must contain 1–300/);
  assert.throws(() => bounded('   ', 300, 'Report'), /must contain 1–300/);
});

test('bounded: rejects text over max', () => {
  assert.throws(() => bounded('x'.repeat(301), 300, 'Report'), /must contain 1–300/);
});

test('bounded: accepts text at max', () => {
  const result = bounded('x'.repeat(300), 300, 'Report');
  assert.equal(result.length, 300);
});

test('bounded: accepts text under max', () => {
  const result = bounded('hello', 300, 'Report');
  assert.equal(result, 'hello');
});

test('boundedTrim: returns { text, truncated: false } for short text', () => {
  const result = boundedTrim('hello', 300, 'Report');
  assert.equal(result.text, 'hello');
  assert.equal(result.truncated, false);
});

test('boundedTrim: returns { text, truncated: false } for text at max', () => {
  const result = boundedTrim('x'.repeat(300), 300, 'Report');
  assert.equal(result.text.length, 300);
  assert.equal(result.truncated, false);
});

test('boundedTrim: truncates text over max with ellipsis', () => {
  const longText = 'x'.repeat(500);
  const result = boundedTrim(longText, 300, 'Report');
  assert.equal(result.text.length, 300);
  assert.ok(result.text.endsWith('...'));
  assert.equal(result.truncated, true);
  // Verify the original content is preserved (minus the trailing chars)
  assert.equal(result.text.slice(0, 297), longText.slice(0, 297));
});

test('boundedTrim: trims whitespace before checking length', () => {
  const padded = '  ' + 'x'.repeat(305) + '  ';
  const result = boundedTrim(padded, 300, 'Report');
  assert.equal(result.truncated, true);
  assert.equal(result.text.length, 300);
  assert.equal(result.text, 'x'.repeat(297) + '...');
});

test('boundedTrim: returns empty text for empty/whitespace input (no truncation)', () => {
  const r1 = boundedTrim('', 300, 'Report');
  assert.equal(r1.text, '');
  assert.equal(r1.truncated, false);

  const r2 = boundedTrim('   ', 300, 'Report');
  assert.equal(r2.text, '');
  assert.equal(r2.truncated, false);

  const r3 = boundedTrim(null, 300, 'Report');
  assert.equal(r3.text, '');
  assert.equal(r3.truncated, false);
});

test('boundedTrim: respects custom max', () => {
  const result = boundedTrim('hello world', 10, 'Test');
  assert.equal(result.text.length, 10);
  assert.ok(result.text.endsWith('...'));
  assert.equal(result.truncated, true);
});
