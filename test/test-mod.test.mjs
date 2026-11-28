import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// scripts/test-mod.mjs against a fake `claude` on PATH (PRD "Host tests in the gate": a skipped suite is not a pass).
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'test-mod.mjs');

/** A PATH holding node and, unless `claude` is null, a fake claude whose `plugin test` prints `testOut`. */
function fakePath(testOut) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-fakeclaude-'));
  if (testOut !== null) {
    const p = join(dir, 'claude');
    writeFileSync(p, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 9.9.9; exit 0; fi\nif [ "$2" = "validate" ]; then exit 0; fi\necho ${JSON.stringify(testOut)}\nexit 0\n`);
    chmodSync(p, 0o755);
  }
  symlinkSync(process.execPath, join(dir, 'node')); // node's own dir may hold the real claude
  return dir;
}
const run = (path, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: path } });

test('test:mod: a skip exits 0, with --strict it fails (claude missing; hooks modules off)', { skip: process.platform === 'win32' }, () => {
  const none = fakePath(null);
  assert.equal(run(none).status, 0);
  const strictNone = run(none, '--strict');
  assert.equal(strictNone.status, 1);
  assert.match(strictNone.stderr, /skipped: claude is not installed.*--strict/);

  const off = fakePath('claude plugin test: hooks modules are turned off by managed settings');
  assert.equal(run(off).status, 0);
  const strictOff = run(off, '--strict');
  assert.equal(strictOff.status, 1);
  assert.match(strictOff.stderr, /skipped: hooks modules are turned off/);

  const ran = run(fakePath('80 passed'), '--strict');
  assert.equal(ran.status, 0, 'a suite that ran passes under --strict');
  assert.match(ran.stdout, /80 passed/);
});
