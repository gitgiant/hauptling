import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILD_CONTEXT_INPUTS, IMAGE_INPUTS, buildBaseImage, ensureBaseImage, imageFor, pruneWorkerImages, withBuildLock } from '../src/docker.mjs';

test('the Rust template declares the worker base and skips rustup when Cargo and rustc are present', () => {
  const template = readFileSync(new URL('../docs/templates/hauptling.Dockerfile.rust', import.meta.url), 'utf8');
  assert.match(template, /^ARG BASE(?:=\S+)?\nFROM \$\{BASE\}$/m);
  const run = template.slice(template.indexOf('\nRUN ') + '\nRUN '.length);
  assert.match(run, /^set -eu;/);
  execFileSync('/bin/sh', ['-n', '-c', run]);

  const dir = mkdtempSync(join(tmpdir(), 'hl-rust-template-'));
  for (const cmd of ['cargo', 'rustc', 'curl']) {
    writeFileSync(join(dir, cmd), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  }
  execFileSync('/bin/sh', ['-c', run], { env: { PATH: `${dir}:/usr/bin:/bin`, CARGO_HOME: join(dir, 'cache') } });
});

test('worker Dockerfile COPY sources are included in the staged and hashed image inputs', () => {
  const dockerfile = readFileSync(new URL('../docker/worker.Dockerfile', import.meta.url), 'utf8');
  const copySources = [...dockerfile.matchAll(/^COPY\b.*?\s+(?:--\S+\s+)*hauptling\/([^/\s]+)/gm)].map(m => m[1]);
  assert.ok(copySources.length > 0, 'expected at least one COPY source under hauptling/');
  for (const path of copySources) {
    assert.ok(BUILD_CONTEXT_INPUTS.includes(path), `${path} is not staged into the worker build context`);
    assert.ok(IMAGE_INPUTS.includes(path), `${path} is not included in the worker image hash`);
    assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), `${path} does not exist in the checkout`);
  }
});

const checkout = () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-img-'));
  writeFileSync(join(dir, 'hauptling.Dockerfile'), 'ARG BASE\nFROM ${BASE}\n');
  return dir;
};

/** Fake docker: a build yields to concurrent requests; `fail` names checkouts whose build fails. */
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
    await new Promise(setImmediate);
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

test('worker image pruning keeps the newest three, current, latest, and images used by stopped containers', async () => {
  const images = [
    { tag: 'hauptling-worker:latest', date: '2026-01-01', id: 'id-latest' },
    ...Array.from({ length: 6 }, (_, i) => ({
      tag: `hauptling-worker:hash-${i}`, date: `2026-01-0${i + 1}`, id: `id-${i}`,
    })),
  ];
  const removed = [];
  const messages = [];
  const dk = async (args) => {
    if (args[0] === 'image' && args[1] === 'ls') return { stdout: images.map(i => `${i.tag}\t${i.date} 00:00:00 +0000 UTC\t${i.id}`).join('\n') };
    if (args[0] === 'ps') return { stdout: 'stopped-container\n' };
    if (args[0] === 'inspect') return { stdout: 'id-1\n' };
    if (args[0] === 'image' && args[1] === 'rm') { removed.push(args[2]); return {}; }
    throw new Error(`unexpected docker call: ${args.join(' ')}`);
  };
  const count = await pruneWorkerImages('hauptling-worker:hash-0', { dk, log: line => messages.push(line) });
  assert.equal(count, 1);
  assert.deepEqual(removed, ['hauptling-worker:hash-2']);
  assert.deepEqual(messages, ['removed 1 old worker images']);
});

test('worker image pruning logs and skips failed removals without failing', async () => {
  const messages = [];
  const dk = async (args) => {
    if (args[0] === 'image' && args[1] === 'ls') return { stdout: [0, 1, 2, 3].map(i => `hauptling-worker:h${i}\t2026-01-0${4 - i} 00:00:00 +0000 UTC\tid-${i}`).join('\n') };
    if (args[0] === 'ps') return { stdout: '' };
    if (args[0] === 'image' && args[1] === 'rm') throw new Error('in use');
    throw new Error(`unexpected docker call: ${args.join(' ')}`);
  };
  const count = await pruneWorkerImages('hauptling-worker:h0', { dk, log: line => messages.push(line) });
  assert.equal(count, 0);
  assert.match(messages[0], /could not remove hauptling-worker:h3: in use/);
  assert.equal(messages.at(-1), 'removed 0 old worker images');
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

test('two concurrent base image builds get separate temp context dirs, neither fails, and both clean up (including on failure)', { timeout: 30_000 }, async () => {
  await withTempHome(async (hlHome) => {
    const ctxDirs = [];
    let active = 0, peak = 0;
    // Both calls must reach Docker before either can finish.
    const together = Promise.withResolvers();
    const dk = async (args) => {
      assert.equal(args[0], 'build');
      const ctx = args.at(-1);
      ctxDirs.push(ctx);
      peak = Math.max(peak, ++active);
      if (peak === 2) together.resolve();
      assert.ok(existsSync(join(ctx, 'Dockerfile')), 'Dockerfile present at build start');
      assert.ok(existsSync(join(ctx, 'hauptling', 'src', 'docker.mjs')), 'hauptling/src present at build start');
      assert.ok(existsSync(join(ctx, 'agy')), 'agy stub present at build start');
      await together.promise;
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
    const competingInspect = Promise.withResolvers();
    const tag2 = 'hauptling-worker:same-2';
    const dk = async (args) => {
      if (args[0] === 'image') {
        if (args[2] === tag2) competingInspect.resolve();
        if (!images.has(args[2])) throw new Error('No such image');
        return {};
      }
      builds++;
      await new Promise(setImmediate);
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
    let releaseOther, holding;
    const held = new Promise(r => { holding = r; });
    // Wait for the lock to be taken, not for a fixed time: taking it is async and can outlast a timer under load.
    const otherDone = withBuildLock(tag2, () => { holding(); return new Promise(r => { releaseOther = r; }); }, { pollMs: 10 });
    await held;
    const waiter = ensureBaseImage({ dk, tag: tag2, agyBinary, lockPollMs: 10 });
    await competingInspect.promise;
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
