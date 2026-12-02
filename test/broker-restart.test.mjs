// PRD "A restart is announced": one `broker restart` starts one broker; read-only commands start none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'hl-restart-'));
process.env.HAUPTLING_HOME = home;
for (const k of ['HAUPTLING_AGENT', 'HAUPTLING_BROKER', 'HAUPTLING_TOKEN', 'HAUPTLING_START_REASON']) delete process.env[k];
const { ensureBroker } = await import('../src/client.mjs');
const { acquireLock, announceRestart, restartingElsewhere, restartMarkerFile } = await import('../src/brokerfile.mjs');
const { restartBroker } = await import('../src/broker-control.mjs');
const BIN = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const noSpawn = () => assert.fail('spawned a second broker');

/** A process that looks like a broker (`… broker run`): serves /health and writes the broker file. */
const FAKE = join(home, 'fake.mjs');
writeFileSync(FAKE, `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const server = createServer((req, res) => res.end('{"ok":true}'));
server.listen(0, '127.0.0.1', () => {
  writeFileSync(${JSON.stringify(join(home, 'broker.json'))}, JSON.stringify({ port: server.address().port, pid: process.pid, adminToken: 't', startedAt: new Date().toISOString() }));
  process.send('up');
});
`);

async function fakeBroker(t) {
  const child = spawn(process.execPath, [FAKE, 'broker', 'run'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  await once(child, 'message');
  return child;
}
async function kill(child) { child.kill('SIGKILL'); await once(child, 'exit'); }
function clean() { for (const f of ['broker.json', 'broker.restarting']) rmSync(join(home, f), { force: true }); }

/** Restarts a fake broker, with a second caller arriving in the gap between the old one and the new one. */
async function restartWithCaller(t, { announce, callerSpawn }) {
  clean();
  const old = await fakeBroker(t);
  let next, caller;
  await restartBroker({
    ...(announce ? { announce } : {}),
    stop: () => kill(old),
    start: async () => {
      // `self: 0`: the caller stands for another process, so our marker counts for it.
      caller = ensureBroker({ self: 0, spawn: callerSpawn });
      caller.catch(() => {});
      await sleep(700);
      next = await fakeBroker(t);
      return { pid: next.pid, port: 1 };
    },
  });
  return { caller: await caller, next };
}

test('without the announcement, a caller in the restart gap starts a second broker (the cause)', async (t) => {
  let spawned = 0;
  await restartWithCaller(t, { announce: () => () => {}, callerSpawn: async () => { spawned++; await sleep(800); } });
  assert.equal(spawned, 1);
});

test('a concurrent ensureBroker during a restart spawns nothing and returns the new broker', async (t) => {
  const { caller, next } = await restartWithCaller(t, { callerSpawn: noSpawn });
  assert.equal(caller.pid, next.pid);
  assert.equal(existsSync(restartMarkerFile()), false, 'the marker is withdrawn');
});

test('a failed restart withdraws its marker', async () => {
  clean();
  await assert.rejects(restartBroker({ readInfo: () => null, holder: () => null, start: async () => { assert.ok(existsSync(restartMarkerFile())); throw new Error('no start'); } }), /no start/);
  assert.equal(existsSync(restartMarkerFile()), false);
});

test('a stale marker (old, or its pid dead) is ignored', async (t) => {
  clean();
  const other = await fakeBroker(t); // any live pid that is not ours
  const dead = await fakeBroker(t);
  await kill(dead);
  rmSync(join(home, 'broker.json'));
  announceRestart({ pid: other.pid });
  assert.equal(restartingElsewhere().pid, other.pid);
  assert.equal(restartingElsewhere({ self: other.pid }), null);
  for (const marker of [{ pid: other.pid, at: Date.now() - 61e3 }, { pid: dead.pid }]) {
    clean();
    announceRestart(marker);
    assert.equal(restartingElsewhere(), null);
    let next, reason;
    const info = await ensureBroker({ reason: 'wait', spawn: async (o) => { reason = o.reason; next = await fakeBroker(t); } });
    assert.equal(info.pid, next.pid);
    assert.equal(reason, 'wait');
    await kill(next);
  }
});

test('autoStart: false never spawns: no broker, or a restart that outlasts the grace', async (t) => {
  clean();
  await assert.rejects(ensureBroker({ autoStart: false, spawn: noSpawn }), /does not start one/);
  const other = await fakeBroker(t);
  rmSync(join(home, 'broker.json'));
  announceRestart({ pid: other.pid });
  await assert.rejects(ensureBroker({ autoStart: false, graceMs: 300, spawn: noSpawn }), /restarting/);
});

const cli = (args, { input = '', env = {} } = {}) => new Promise(resolve => {
  const child = execFile(process.execPath, [BIN, ...args], { env: { ...process.env, HAUPTLING_PORT: '1', ...env }, timeout: 20e3 },
    (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  child.stdin.end(input);
});

test('the status line and `dashboard --print` start no broker', async () => {
  clean();
  rmSync(join(home, 'broker.log'), { force: true });
  const line = await cli(['usage', 'claude', '--host'], { input: '{}' });
  assert.equal(line.error, null);
  assert.match(line.stdout.trim(), /^[\w.-]+$/, 'just the machine name: the payload is empty');
  const print = await cli(['dashboard', '--print']);
  assert.ok(print.error);
  assert.match(print.stderr, /No broker is running, and this command does not start one/);
  await sleep(1000); // a spawned broker would have logged by now
  assert.equal(existsSync(join(home, 'broker.log')), false);
});

test('a starting broker logs who started it and why, also when it is refused', async (t) => {
  clean();
  const first = await fakeBroker(t);
  t.after(acquireLock({ pid: first.pid }));
  const r = await cli(['broker', 'run'], { env: { HAUPTLING_START_REASON: 'wait (caller pid 42)' } });
  assert.ok(r.error);
  const log = readFileSync(join(home, 'broker.log'), 'utf8');
  assert.match(log, new RegExp(`broker \\d+ started by pid ${process.pid}${existsSync('/proc/self/cmdline') ? ' \\([^\\n]+\\)' : ''}; reason: wait \\(caller pid 42\\)\\n[^\\n]*not started: another broker`));
});
