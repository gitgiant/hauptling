import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSelfUpdater, readCommit } from '../src/self-update.mjs';
import { gitIn } from '../src/update.mjs';
import { staticSettings } from '../src/settings.mjs';
import { versionLabel } from '../web/dashboard/hostmenu.js';

// Real git on throwaway repos; the image build and the broker restart are always fakes.
const sh = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function commit(dir, text) {
  writeFileSync(join(dir, 'f'), text);
  sh(dir, 'add', 'f');
  sh(dir, 'commit', '-qm', text);
  return sh(dir, 'rev-parse', 'HEAD');
}

/** An origin, a satellite checkout of it, and a newer commit on origin (what the hub runs). */
function setup(opts = {}) {
  const base = mkdtempSync(join(tmpdir(), 'hl-selfup-'));
  const origin = join(base, 'origin'), sat = join(base, 'sat');
  execFileSync('git', ['init', '-q', origin]);
  sh(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const old = commit(origin, 'one');
  execFileSync('git', ['clone', '-q', origin, sat]);
  const hub = commit(origin, 'two');
  const calls = [], logs = [];
  const real = gitIn(sat);
  const git = (args) => { if (args[0] === 'merge') calls.push('merge'); return real(args); };
  let now = 1e12;
  const u = createSelfUpdater({
    root: sat, git, log: (m) => logs.push(m), clock: () => now,
    build: async () => { calls.push('image'); }, restart: async () => { calls.push('restart'); }, ...opts,
  });
  return { origin, sat, old, hub, u, calls, logs, later: (ms) => { now += ms; }, head: () => sh(sat, 'rev-parse', 'HEAD') };
}

test('a newer hub commit is fast-forwarded: merge, image, restart, in that order', async () => {
  const s = setup();
  writeFileSync(join(s.sat, 'untracked'), 'x'); // untracked files don't make it dirty
  assert.equal(await s.u.commit(), s.old);
  await s.u.onHubCommit(s.hub);
  assert.deepEqual(s.calls, ['merge', 'image', 'restart']);
  assert.equal(s.head(), s.hub);
  assert.equal(s.u.note(), 'updating');
  assert.equal(await s.u.commit(), s.old, 'reports the commit it runs until the restart');
  await s.u.onHubCommit(s.hub); // waiting for the restart
  assert.deepEqual(s.calls, ['merge', 'image', 'restart']);
});

test('one update at a time', async () => {
  const gate = Promise.withResolvers();
  let builds = 0;
  const s = setup({ build: () => { builds++; return gate.promise; } });
  const a = s.u.onHubCommit(s.hub), b = s.u.onHubCommit(s.hub);
  assert.equal(a, b);
  gate.resolve();
  await a;
  assert.equal(builds, 1);
});

for (const [name, reason, spoil] of [
  ['a dirty checkout', 'dirty', (s) => writeFileSync(join(s.sat, 'f'), 'edited')],
  ['a diverged checkout', 'diverged', (s) => commit(s.sat, 'local work')],
  ['another branch', 'branch', (s) => sh(s.sat, 'checkout', '-qb', 'side')],
]) {
  test(`${name} is not updated and reports "${reason}"`, async () => {
    const s = setup();
    spoil(s);
    const before = s.head(), file = readFileSync(join(s.sat, 'f'), 'utf8');
    // A diverged checkout's broker runs that local commit.
    await s.u.onHubCommit(s.hub);
    assert.equal(s.u.note(), reason);
    assert.deepEqual(s.calls, []);
    assert.equal(s.head(), before);
    assert.equal(readFileSync(join(s.sat, 'f'), 'utf8'), file);
  });
}

test('a folder that is not a git checkout reports it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-nogit-'));
  const git = gitIn(dir);
  assert.equal(await readCommit(git), null);
  const calls = [];
  const u = createSelfUpdater({ root: dir, git, build: async () => calls.push('image'), restart: async () => calls.push('restart') });
  await u.onHubCommit('a'.repeat(40));
  assert.equal(u.note(), 'not a checkout');
  assert.deepEqual(calls, []);
});

test('the same commit does nothing', async () => {
  const s = setup();
  await s.u.onHubCommit(s.old);
  assert.deepEqual(s.calls, []);
  assert.equal(s.u.note(), null);
  assert.equal(s.head(), s.old);
});

test('a failed image step is not retried for the same hub commit within the hour', async () => {
  let builds = 0, restarts = 0;
  const s = setup({ build: async () => { if (++builds === 1) throw new Error('no docker'); }, restart: async () => { restarts++; } });
  await s.u.onHubCommit(s.hub);
  assert.equal(restarts, 0, 'the old broker keeps running');
  assert.match(s.u.note(), /^update failed: no docker/);
  assert.ok(s.logs.some(l => /no docker/.test(l)));
  s.later(59 * 60e3);
  await s.u.onHubCommit(s.hub);
  assert.equal(builds, 1);
  assert.match(s.u.note(), /^update failed/);
  s.later(2 * 60e3);
  await s.u.onHubCommit(s.hub); // HEAD already merged: the image and restart still run
  assert.equal(builds, 2);
  assert.equal(restarts, 1);
});

test('a newer hub commit is tried at once after another failed; a restart that never happens counts as failed', async () => {
  let builds = 0;
  const s = setup({ build: async () => { if (++builds === 1) throw new Error('boom'); } });
  await s.u.onHubCommit(s.hub);
  const newer = commit(s.origin, 'three');
  await s.u.onHubCommit(newer);
  assert.equal(builds, 2);
  assert.equal(s.u.note(), 'updating');
  s.later(11 * 60e3);
  await s.u.onHubCommit(newer);
  assert.match(s.u.note(), /did not restart/);
  assert.equal(builds, 2);
});

test('satellite.autoUpdate false skips the update', async () => {
  const settings = staticSettings({ satellite: { autoUpdate: false } });
  const s = setup({ enabled: () => settings.get().satellite.autoUpdate });
  await s.u.onHubCommit(s.hub);
  assert.deepEqual(s.calls, []);
  assert.equal(s.head(), s.old);
  assert.equal(staticSettings().get().satellite.autoUpdate, true);
});

test('the version label', () => {
  assert.equal(versionLabel({ short: 'abc1234', status: 'behind hub' }), 'abc1234 · behind hub');
  assert.equal(versionLabel({ short: 'abc1234', status: null }), 'abc1234');
  assert.equal(versionLabel(null), '–');
});
