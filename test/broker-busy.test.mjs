import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const home = mkdtempSync(join(tmpdir(), 'hl-busy-'));
process.env.HAUPTLING_HOME = home;
for (const k of ['HAUPTLING_AGENT', 'HAUPTLING_BROKER', 'HAUPTLING_TOKEN']) delete process.env[k];
const { call, ensureBroker } = await import('../src/client.mjs');
const { brokerAlive } = await import('../src/brokerfile.mjs');
const { restartBroker } = await import('../src/broker-control.mjs');
const { IMAGE_INPUTS, baseImageTag, baseImageTagAsync } = await import('../src/docker.mjs');

/** A process that looks like a broker (`… broker run`): writes the broker file and can block its event loop. */
const FAKE = join(home, 'fake.mjs');
writeFileSync(FAKE, `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const [stallMs, mode] = [Number(process.argv[4]), process.argv[5]];
let waits = 0, healths = 0;
const server = createServer((req, res) => {
  if (req.url === '/api/wait' && mode === 'drop' && !waits++) { req.socket.destroy(); setImmediate(block, stallMs); return; }
  if (req.url === '/health' && mode !== 'drop' && stallMs > 0 && !healths++) {
    block(stallMs);
    // Even if the client was descheduled long enough to miss its timeout, it has to retry.
    res.writeHead(503).end();
    return;
  }
  res.end(JSON.stringify(req.url === '/health' ? { ok: true } : { ok: true, result: { events: [process.pid] } }));
});
server.listen(0, '127.0.0.1', () => {
  writeFileSync(${JSON.stringify(join(home, 'broker.json'))}, JSON.stringify({ port: server.address().port, pid: process.pid, adminToken: 't', startedAt: new Date().toISOString() }));
  process.send('up');
});
`);

async function fakeBroker(t, stallMs = 0, mode = 'stall') {
  const child = spawn(process.execPath, [FAKE, 'broker', 'run', String(stallMs), mode], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  await once(child, 'message');
  return child;
}
const noSpawn = () => assert.fail('spawned a second broker');

test('a live broker that answers /health only after 2.5 s (past the 1.5 s probe) is waited for, not replaced', async (t) => {
  const child = await fakeBroker(t, 2500);
  assert.equal((await ensureBroker({ graceMs: 60_000, spawn: noSpawn })).pid, child.pid);
});

test('a live broker that stays unresponsive is reported with its pid and not replaced', async (t) => {
  const child = await fakeBroker(t, 60e3);
  await assert.rejects(ensureBroker({ graceMs: 2000, spawn: noSpawn }), new RegExp(`pid ${child.pid}\\) is running but has not answered`));
});

test('a dead pid is replaced', async (t) => {
  const dead = await fakeBroker(t);
  dead.kill('SIGKILL');
  await once(dead, 'exit');
  assert.equal(brokerAlive({ pid: dead.pid }), false);
  let next;
  const info = await ensureBroker({ spawn: async () => { next = await fakeBroker(t); } });
  assert.equal(info.pid, next.pid);
});

test('a live pid that is not a broker does not count', () => {
  assert.equal(brokerAlive({ pid: process.pid }), false);
  assert.equal(brokerAlive(null), false);
});

test('wait survives a broker that drops the connection and stalls for a few seconds', async (t) => {
  const child = await fakeBroker(t, 2500, 'drop');
  assert.deepEqual(await call('wait', { timeout: 30 }, { retryMs: 100 }), { events: [child.pid] });
});

test('restart stops a busy broker and waits for its process to exit', async () => {
  const events = [];
  let alive = 3;
  await restartBroker({
    readInfo: () => ({ pid: 1, port: 1 }), isHealthy: async () => false, isAlive: () => alive > 0,
    stop: async () => events.push('stop'), wait: async () => { alive--; events.push('wait'); },
    start: async () => { events.push('start'); return { pid: 2, port: 1 }; },
  });
  assert.deepEqual(events, ['stop', 'wait', 'wait', 'wait', 'start']);
});

test('baseImageTag: cached, and a changed input gives a new tag', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hl-tag-'));
  for (const p of IMAGE_INPUTS) {
    if (p.endsWith('.json')) writeFileSync(join(root, p), '{}');
    else { mkdirSync(join(root, p)); writeFileSync(join(root, p, 'a'), 'one'); }
  }
  const tag = baseImageTag(root);
  assert.equal(await baseImageTagAsync(root), tag);
  writeFileSync(join(root, 'src', 'a'), 'two'); // same size: only the mtime tells
  utimesSync(join(root, 'src', 'a'), new Date(), new Date(Date.now() + 5000));
  const changed = await baseImageTagAsync(root);
  assert.notEqual(changed, tag);
  assert.equal(baseImageTag(root), changed);
  writeFileSync(join(root, 'bin', 'b'), 'new file');
  assert.notEqual(baseImageTag(root), changed);
  // The cache doesn't change the hash: an identical tree read cold gives the same tag.
  const copy = mkdtempSync(join(tmpdir(), 'hl-tag2-'));
  cpSync(root, copy, { recursive: true, preserveTimestamps: true });
  assert.equal(await baseImageTagAsync(copy), baseImageTag(root));
});
