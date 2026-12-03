import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliArgs } from '../src/cliargs.mjs';

test('report --open repeats like --followup (PRD "Concise agent-to-agent text")', () => {
  const a = cliArgs('report', ['done', '--open', 'docs gap', '--open', 'flaky test', '--followup', 'old flag']);
  assert.deepEqual(a.open, ['docs gap', 'flaky test']);
  assert.deepEqual(a.followup, ['old flag']);
  assert.equal(cliArgs('report', ['done']).open, undefined);
});
