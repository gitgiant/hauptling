import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBaseImage, ensureBaseImage, imageFor, withBuildLock } from '../src/docker.mjs';

const checkout = () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-img-'));
  writeFileSync(join(dir, 'hauptling.Dockerfile'), 'ARG BASE\nFROM ${BASE}\n');
  return dir;
};

/** Fake docker: a build takes a moment; `fail` names checkouts whose build fails. */
function fakeDocker(fail = []) {
  const images = new Set();
  const builds = [];
  let active = 0;
  let peak = 0;
  const dk = async (args) => {
    if (args[0] === 'image') { if (!images.has(args[2])) throw new Error('No such image'); return {}; }
    const dir = args.at(-1);
    builds.push(dir);
    peak = Math.max(peak, ++active);
    await new Promise(r => setTimeout(r, 10));
    active--;
    if (fail.includes(dir)) throw new Error('build failed');
    images.add(args[args.indexOf('-t') + 1]);
    return {};
  };
  return { opts: { dk, baseImage: async () => 'base:1' }, builds, peak: () => peak };
}

test('concurrent jobs needing one repo image share a single build', async () => {
  const d = fakeDocker();
  const tags = await Promise.all([checkout(), checkout(), checkout()].map(dir => imageFor(dir, d.opts)));
  assert.equal(new Set(tags).size, 1);
  assert.equal(d.builds.length, 1);
});

test('a failed image build fails only its own job; the waiters build from their checkouts, one at a time', async () => {
  const [a, b, c] = [checkout(), checkout(), checkout()];
  const d = fakeDocker([a]);
  const results = await Promise.allSettled([a, b, c].map(dir => imageFor(dir, d.opts)));
  assert.deepEqual(results.map(r => r.status), ['rejected', 'fulfilled', 'fulfilled']);
  assert.deepEqual(d.builds, [a, b]);
  assert.equal(d.peak(), 1);
});

async function withTempHome(fn) {
  const prev = process.env.HAUPTLING_HOME;
  const dir = mkdtempSync(join(tmpdir(), 'hl-build-home-'));
  process.env.HAUPTLING_HOME = dir;
  try { return await fn(dir); }
  finally {
    if (prev === undefined) delete process.env.HAUPTLING_HOME;
    else process.env.HAUPTLING_HOME = prev;
  }
}

test('two concurrent base image builds get separate temp context dirs, neither fails, and both clean up (including on failure)', async () => {
  await withTempHome(async (hlHome) => {
    const ctxDirs = [];
    let active = 0, peak = 0;
    // Barrier, not a fixed sleep: each build copies the source tree before `docker build`, and under load one copy can
    // outlast a timer, so the first build would finish before the second entered. Both must be inside `docker build`
    // together; the timeout only keeps a broken build from hanging the test (then `peak` stays below 2 and fails).
    let bothIn;
    const together = new Promise(r => { bothIn = r; });
    const dk = async (args) => {
      assert.equal(args[0], 'build');
      const ctx = args.at(-1);
      ctxDirs.push(ctx);
      peak = Math.max(peak, ++active);
      if (peak === 2) bothIn();
      assert.ok(existsSync(join(ctx, 'Dockerfile')), 'Dockerfile present at build start');
      assert.ok(existsSync(join(ctx, 'hauptling', 'src', 'docker.mjs')), 'hauptling/src present at build start');
      assert.ok(existsSync(join(ctx, 'agy')), 'agy stub present at build start');
      await Promise.race([together, new Promise(r => setTimeout(r, 10e3))]);
      assert.ok(existsSync(join(ctx, 'hauptling', 'src', 'docker.mjs')), 'other build did not delete our context');
      active--;
      return {};
    };
    const agyBinary = async () => null;
    await Promise.all([
      buildBaseImage('hauptling-worker:test-a', { dk, agyBinary }),
      buildBaseImage('hauptling-worker:test-b', { dk, agyBinary }),
    ]);
    assert.equal(ctxDirs.length, 2);
    assert.notEqual(ctxDirs[0], ctxDirs[1], 'each build gets its own context dir');
    assert.equal(peak, 2, 'builds ran concurrently without interfering');
    const buildDir = join(hlHome, 'build');
    assert.deepEqual(readdirSync(buildDir), [], 'both context dirs removed after success');

    // Failed build cleans up its context dir too.
    await assert.rejects(
      buildBaseImage('hauptling-worker:test-fail', { dk: async () => { throw new Error('docker build boom'); }, agyBinary }),
      /docker build boom/,
    );
    assert.deepEqual(readdirSync(buildDir), [], 'context dir removed after failure');
  });
});

test('concurrent ensureBaseImage for the same tag deduplicates across the lock file and recovers from a stale lock', async () => {
  await withTempHome(async (hlHome) => {
    const images = new Set();
    let builds = 0;
    const dk = async (args) => {
      if (args[0] === 'image') { if (!images.has(args[2])) throw new Error('No such image'); return {}; }
      builds++;
      await new Promise(r => setTimeout(r, 20));
      images.add(args[args.indexOf('-t') + 1]);
      return {};
    };
    const agyBinary = async () => null;

    // 1. In-process concurrent calls for the same tag build once.
    const tag1 = 'hauptling-worker:same-1';
    const [r1, r2] = await Promise.all([
      ensureBaseImage({ dk, tag: tag1, agyBinary, lockPollMs: 10 }),
      ensureBaseImage({ dk, tag: tag1, agyBinary, lockPollMs: 10 }),
    ]);
    assert.equal(r1, tag1);
    assert.equal(r2, tag1);
    assert.equal(builds, 1);

    // 2. Cross-process contention: another holder builds while we wait on the lock; we recheck imageExists and skip building.
    const tag2 = 'hauptling-worker:same-2';
    let releaseOther, holding;
    const held = new Promise(r => { holding = r; });
    // Wait for the lock to be taken, not for a fixed time: taking it is async and can outlast a timer under load.
    const otherDone = withBuildLock(tag2, () => { holding(); return new Promise(r => { releaseOther = r; }); }, { pollMs: 10 });
    await held;
    const waiter = ensureBaseImage({ dk, tag: tag2, agyBinary, lockPollMs: 10 });
    await new Promise(r => setTimeout(r, 25));
    images.add(tag2); // simulate the other process finishing its docker build
    releaseOther();
    await Promise.all([otherDone, waiter]);
    assert.equal(builds, 1, 'waiter rechecked imageExists after lock release and skipped rebuilding');

    // 3. Stale lock from a dead PID is cleared and does not block the build.
    const tag3 = 'hauptling-worker:stale-3';
    const buildDir = join(hlHome, 'build');
    mkdirSync(buildDir, { recursive: true });
    writeFileSync(join(buildDir, `${tag3.replace(/[^a-zA-Z0-9._-]/g, '_')}.lock`), '99999999\n');
    await ensureBaseImage({ dk, tag: tag3, agyBinary, lockPollMs: 10 });
    assert.equal(builds, 2, 'stale lock cleared and image built');
    assert.deepEqual(readdirSync(buildDir), [], 'lock and context dir cleaned up');
  });
});
