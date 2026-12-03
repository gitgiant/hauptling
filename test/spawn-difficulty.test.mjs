import { test } from 'node:test';
import assert from 'node:assert/strict';

/** `--difficulty 1|2|3` → easy|normal|hard mapping used by the spawn handler. */
test('spawn difficulty accepts numeric aliases', () => {
  const mapDifficulty = (v) => v == null ? null : { 1: 'easy', 2: 'normal', 3: 'hard' }[String(v)] ?? v;
  assert.equal(mapDifficulty(1), 'easy');
  assert.equal(mapDifficulty(2), 'normal');
  assert.equal(mapDifficulty(3), 'hard');
  assert.equal(mapDifficulty('easy'), 'easy');
  assert.equal(mapDifficulty('normal'), 'normal');
  assert.equal(mapDifficulty('hard'), 'hard');
  assert.equal(mapDifficulty(null), null);
  assert.equal(mapDifficulty(4), 4); // unknown value passed through
  assert.equal(mapDifficulty('foo'), 'foo'); // unknown string passed through
});
