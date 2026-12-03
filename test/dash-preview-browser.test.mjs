// scripts/dash-preview.mjs --shots finds its browser: BROWSER (or chromium on PATH), and says so when it is missing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/dash-preview.mjs', import.meta.url));
// Without NODE_TEST_CONTEXT: under `node --test` the child would speak the test runner's protocol.
const childEnv = (extra) => {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  return { ...env, ...extra };
};

test('--shots covers the agreed viewport sizes in both themes', async () => {
  const source = await import('node:fs/promises').then(fs => fs.readFile(SCRIPT, 'utf8'));
  for (const size of ['[360, 780]', '[390, 844]', '[768, 1024]', '[1366, 768]', '[1920, 1080]']) assert.ok(source.includes(size), size);
  assert.match(source, /const themes = \['dark', 'light'\]/);
});

test('--shots without a browser on PATH exits 1 with one clear message', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dp-none-'));
  const r = spawnSync(process.execPath, [SCRIPT, '--shots', join(dir, 'out'), '--only', 'board-390x844'],
    { env: childEnv({ BROWSER: 'hl-no-such-browser', PATH: '' }), encoding: 'utf8', timeout: 30e3 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /browser "hl-no-such-browser" not found/);
  assert.equal(r.stderr.split('\n').filter(l => l.startsWith('dash-preview:')).length, 1, 'one line, not one per view');
});

test('--shots runs the browser named by BROWSER and writes the PNG it is asked for', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dp-fake-'));
  const fake = join(dir, 'fake-browser');
  // Stands in for chromium: creates the file named by --screenshot=.
  writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do case "$a" in --screenshot=*) : > "${a#--screenshot=}";; esac; done\n');
  chmodSync(fake, 0o755);
  const out = join(dir, 'out');
  const r = spawnSync(process.execPath, [SCRIPT, '--shots', out, '--only', 'board-390x844'],
    { env: childEnv({ BROWSER: fake }), encoding: 'utf8', timeout: 60e3 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(out, 'board-390x844.png')));
  assert.ok(existsSync(join(out, 'light-board-390x844.png')));
  assert.deepEqual(readdirSync(out), ['board-390x844.png', 'light-board-390x844.png']);
});

test('--shots exits when the browser has exited, even if a helper it started is still running', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dp-helper-'));
  const fake = join(dir, 'fake-browser');
  // Writes the PNG, leaves a helper (inheriting stdout) running for 30 s, and exits 0.
  writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do case "$a" in --screenshot=*) : > "${a#--screenshot=}";; esac; done\nsleep 30 &\nexit 0\n');
  chmodSync(fake, 0o755);
  const started = Date.now();
  const r = spawnSync(process.execPath, [SCRIPT, '--shots', join(dir, 'out'), '--only', 'board-390x844'],
    { env: childEnv({ BROWSER: fake }), encoding: 'utf8', timeout: 20e3 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Date.now() - started < 15e3, 'waited for the helper');
  assert.ok(existsSync(join(dir, 'out', 'board-390x844.png')));
});
