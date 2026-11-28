#!/usr/bin/env node
// `npm run test:mod`: checks the Claude CLI mod (claude-mod/, PRD "Claude CLI mod") with Claude Code's own tools,
// `claude plugin validate` and `claude plugin test`. Skips cleanly where `claude` is not installed, and skips
// the tests where Claude Code has hooks modules turned off (a Hauptling worker's managed settings do).
// `--strict` (the host job's command, PRD "Host tests in the gate"): where it would skip, it fails instead.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MOD = join(dirname(fileURLToPath(import.meta.url)), '..', 'claude-mod');
const strict = process.argv.includes('--strict');
/** A skip: exit 0, or with --strict a failure (a suite that didn't run is not a pass). */
function skip(message) {
  if (strict) { console.error(`${message} (--strict: a skipped suite fails)`); process.exit(1); }
  console.log(message);
  process.exit(0);
}
const claude = (...args) => spawnSync('claude', args, { encoding: 'utf8', shell: process.platform === 'win32' });

const version = claude('--version');
if (version.error || version.status !== 0) {
  skip('test:mod skipped: claude is not installed');
}

const validate = claude('plugin', 'validate', MOD);
if (validate.status !== 0) {
  process.stdout.write(validate.stdout + validate.stderr);
  console.error('test:mod: claude plugin validate failed');
  process.exit(1);
}
console.log('claude plugin validate: passed');

const tests = claude('plugin', 'test', MOD);
const out = tests.stdout + tests.stderr;
if (/hooks modules are turned off/.test(out)) {
  skip(`test:mod: claude plugin test skipped: ${out.trim().replace(/^claude plugin test:\s*/, '')}`);
}
process.stdout.write(out);
process.exit(tests.status ?? 1);
