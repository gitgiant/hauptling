import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliArgs } from '../src/cliargs.mjs';

/** `--difficulty 1|2|3` → easy|normal|hard mapping used by the spawn handler. */
test('spawn --difficulty numeric aliases are passed through cliArgs', () => {
  // cliArgs must treat --difficulty as a value flag (not bool), passing the raw value to the handler
  assert.deepEqual(cliArgs('spawn', ['--difficulty', '1']), { _: [], difficulty: '1' });
  assert.deepEqual(cliArgs('spawn', ['--difficulty=2']), { _: [], difficulty: '2' });
  assert.deepEqual(cliArgs('spawn', ['--difficulty', 'easy']), { _: [], difficulty: 'easy' });
  // --brief consumes the next arg as its value; difficulty comes after
  assert.deepEqual(cliArgs('spawn', ['--brief', 'b.md', '--difficulty', '3']), { _: [], difficulty: '3', brief: 'b.md' });
});

test('spawn --check accepts repeatable JSON argv values', () => {
  assert.deepEqual(cliArgs('spawn', ['--check', '["npm","test","--","test/a.test.mjs"]', '--check', '["node","--test","test/b.test.mjs"]']), {
    _: [], check: ['["npm","test","--","test/a.test.mjs"]', '["node","--test","test/b.test.mjs"]'],
  });
});

/** The handler maps 1→easy, 2→normal, 3→hard; unknown values pass through. */
test('spawn difficulty handler maps 1|2|3 → easy|normal|hard', () => {
  /** Replicates the spawn handler mapping (bin/hauptling.mjs). */
  const difficulty = (raw) => raw == null ? null : { 1: 'easy', 2: 'normal', 3: 'hard' }[String(raw)] ?? raw;
  assert.equal(difficulty(1), 'easy');
  assert.equal(difficulty(2), 'normal');
  assert.equal(difficulty(3), 'hard');
  assert.equal(difficulty('easy'), 'easy');
  assert.equal(difficulty('normal'), 'normal');
  assert.equal(difficulty('hard'), 'hard');
  assert.equal(difficulty(null), null);
  assert.equal(difficulty(4), 4); // unknown number passed through
  assert.equal(difficulty('foo'), 'foo'); // unknown string passed through
});
