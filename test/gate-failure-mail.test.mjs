import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateFailureMail } from '../src/core.mjs';
import { MAIL_MAX } from '../src/util.mjs';

const base = { kind: 'gate', job: 't_abc123', sha: '0123456789abcdef', summary: 'fail: 3 passed, 1 failed' };

test('a gate failure mail asks for a recorded base-SHA run before a failure is called pre-existing', () => {
  const mail = gateFailureMail(base);
  assert.match(mail, /^Gate test job t_abc123 on 01234567 fail: 3 passed, 1 failed\. `hauptling test get t_abc123` for details\. Fix, commit, then report again\./);
  assert.match(mail, /Calling a failure pre-existing needs a base-SHA run of it, recorded in your report; if you can't, report --status partial\.$/);
  assert.ok(mail.length <= MAIL_MAX, `mail is ${mail.length} characters`);
});

test('a long failure summary never pushes the base-SHA rule out of the mail', () => {
  const mail = gateFailureMail({ ...base, summary: `fail: 1 passed, 40 failed — ${'a very long test name, '.repeat(20)}` });
  assert.ok(mail.length <= MAIL_MAX, `mail is ${mail.length} characters`);
  assert.match(mail, /report --status partial\.$/);
  assert.match(mail, /`hauptling test get t_abc123` for details\./);
});
