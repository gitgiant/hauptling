import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { recordMessageSize, messageSizeStats, percentile, formatMessageSizes } from '../src/message-sizes.mjs';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const at = (daysAgo) => new Date(NOW - daysAgo * 864e5).toISOString();
const rec = (db, o) => recordMessageSize(db, { at: at(o.daysAgo ?? 0), ...o });

test('records lengths only, with agent, vendor and model; the table comes from the schema', () => {
  const db = openDb(':memory:');
  assert.equal(rec(db, { kind: 'report', chars: 180, agent: 'a1', vendor: 'claude', model: 'claude-opus-5-5' }), true);
  const row = db.prepare('SELECT * FROM message_sizes').get();
  assert.deepEqual({ kind: row.kind, chars: row.chars, agent: row.agent, vendor: row.vendor, model: row.model }, { kind: 'report', chars: 180, agent: 'a1', vendor: 'claude', model: 'claude-opus-5-5' });
  assert.equal(Object.keys(row).includes('text'), false);
});

test('refuses unknown kinds and bad lengths without throwing', () => {
  const db = openDb(':memory:');
  assert.equal(recordMessageSize(db, { kind: 'essay', chars: 10 }), false);
  assert.equal(recordMessageSize(db, { kind: 'mail', chars: NaN }), false);
  assert.equal(recordMessageSize(null, { kind: 'mail', chars: 1 }), false);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM message_sizes').get().n, 0);
});

test('percentile is nearest-rank and null when empty', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([1, 2, 3, 4], 90), 4);
  assert.equal(percentile([5], 90), 5);
});

test('stats: per kind over the last 7 days, median and p90', () => {
  const db = openDb(':memory:');
  for (const n of [10, 20, 30, 40, 100]) rec(db, { kind: 'mail', chars: n, daysAgo: 1 });
  rec(db, { kind: 'mail', chars: 9999, daysAgo: 8 }); // outside the window
  const s = messageSizeStats(db, { now: NOW });
  assert.deepEqual(s.kinds, [{ kind: 'mail', n: 5, median: 30, p90: 100 }]);
});

test('stats: top 5 models by median, models with no messages left out', () => {
  const db = openDb(':memory:');
  const models = [['m1', 100], ['m2', 900], ['m3', 500], ['m4', 50], ['m5', 700], ['m6', 300]];
  for (const [model, chars] of models) rec(db, { kind: 'brief', chars, vendor: 'claude', model, agent: model });
  rec(db, { kind: 'handoff', chars: 5000 }); // no model
  const s = messageSizeStats(db, { now: NOW });
  assert.deepEqual(s.models.map(m => m.model), ['m2', 'm5', 'm3', 'm6', 'm1']);
  assert.equal(s.models[0].median, 900);
  assert.equal(s.models[0].vendor, 'claude');
});

test('empty store: no kinds, no models, and a plain text line', () => {
  const db = openDb(':memory:');
  const s = messageSizeStats(db, { now: NOW });
  assert.deepEqual(s.kinds, []);
  assert.match(formatMessageSizes(s), /^No messages in the last 7 days\./);
});

test('formatter lists each kind and the top models', () => {
  const text = formatMessageSizes({ days: 7, kinds: [{ kind: 'report', n: 3, median: 180, p90: 290 }], models: [{ vendor: 'codex', model: 'gpt-5.5-codex', n: 2, median: 640 }] });
  assert.match(text, /report\s+n=3\s+median 180\s+p90 290/);
  assert.match(text, /codex gpt-5\.5-codex\s+n=2\s+median 640/);
});
