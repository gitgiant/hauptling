import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSince } from '../src/util.mjs';

const NOW = Date.parse('2026-12-04T12:00:00.000Z');

test('parseSince: relative spans go back from now', () => {
  assert.equal(parseSince('90m', NOW).toISOString(), '2026-12-04T10:30:00.000Z');
  assert.equal(parseSince('6h', NOW).toISOString(), '2026-12-04T06:00:00.000Z');
  assert.equal(parseSince('2d', NOW).toISOString(), '2026-12-02T12:00:00.000Z');
  assert.equal(parseSince('1w', NOW).toISOString(), '2026-11-27T12:00:00.000Z');
  assert.equal(parseSince('0m', NOW).toISOString(), '2026-12-04T12:00:00.000Z');
});

test('parseSince: dates still parse', () => {
  assert.equal(parseSince('2026-12-04', NOW).toISOString(), '2026-12-04T00:00:00.000Z');
  assert.equal(parseSince('2026-12-04T06:00:00.000Z', NOW).toISOString(), '2026-12-04T06:00:00.000Z');
});

test('parseSince: garbage errors with the same message as before', () => {
  assert.throws(() => parseSince('tomorrow', NOW), /--since: not a date: tomorrow/);
  assert.throws(() => parseSince('', NOW), /--since: not a date:/);
  assert.throws(() => parseSince('1h ago', NOW), /--since: not a date: 1h ago/);
  assert.throws(() => parseSince('90x', NOW), /--since: not a date: 90x/);
});