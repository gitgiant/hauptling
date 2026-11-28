// PRD "One broker per host": the broker lock (second broker refused, stale lock taken over, restart hand-over).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'hl-lock-'));
process.env.HAUPTLING_HOME = home;
for (const k of ['HAUPTLING_AGENT', 'HAUPTLING_BROKER', 'HAUPTLING_TOKEN']) delete process.env[k];
const { acquireLock, brokerAlive, lockFile, lockHolder, releaseLock } = await import('../src/brokerfile.mjs');
const { restartBroker } = await import('../src/broker-control.mjs');
const BIN = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));

/** A live process whose command line reads like a broker (`… broker run`). */
async function brokerLike(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e3); process.send("up")', 'broker', 'run'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  await once(child, 'message');
  assert.equal(brokerAlive({ pid: child.pid }), true);
  return child;
}

test('the lock is in home() and holds the pid; taking it again in the same process is fine; release removes only our own', () => {
  assert.equal(lockFile(), join(home, 'broker.lock'));
  const release = acquireLock({ pid: 4242, isAlive: () => false });
  assert.equal(readFileSync(lockFile(), 'utf8').trim(), '4242');
  acquireLock({ pid: 4242, isAlive: () => false });
  releaseLock(999, lockFile());
  assert.equal(lockHolder(), 4242);
  release();
  assert.equal(existsSync(lockFile()), false);
});

test('a second broker is refused while the holder is a live broker; a stale lock is taken over', async (t) => {
  const first = await brokerLike(t);
  acquireLock({ pid: first.pid });
  assert.throws(() => acquireLock(), new RegExp(`another broker \\(pid ${first.pid}\\) is running`));
  assert.equal(lockHolder(), first.pid);
  first.kill('SIGKILL');
  await once(first, 'exit');
  const release = acquireLock(); // dead pid: stale
  assert.equal(lockHolder(), process.pid);
  release();
  // A live pid that is not a broker (pid reused) is stale too.
  writeFileSync(lockFile(), `${process.pid}\n`);
  acquireLock({ pid: 777, isAlive: ({ pid }) => pid !== process.pid });
  assert.equal(lockHolder(), 777);
  releaseLock(777);
});

test('taking over a stale lock that another broker just took: the live one keeps it', () => {
  writeFileSync(lockFile(), '11\n'); // stale
  let checks = 0;
  // Between our read of the stale pid and our rename, broker 22 took it over.
  const isAlive = ({ pid }) => {
    if (pid === 11 && !checks++) { writeFileSync(lockFile(), '22\n'); return false; }
    return pid === 22;
  };
  assert.throws(() => acquireLock({ pid: 33, isAlive }), /another broker \(pid 22\) is running/);
  assert.equal(lockHolder(), 22);
  releaseLock(22);
});

test('`hauptling broker run` beside a live broker exits at once with a clear message, before opening the store', async (t) => {
  const first = await brokerLike(t);
  acquireLock({ pid: first.pid });
  t.after(() => releaseLock(first.pid));
  const t0 = Date.now();
  const r = await new Promise(res => execFile(process.execPath, [BIN, 'broker', 'run'], { env: { ...process.env, HAUPTLING_PORT: '1' }, timeout: 20e3 }, (error, stdout, stderr) => res({ error, stderr })));
  assert.ok(r.error, 'exits non-zero');
  assert.match(r.stderr, new RegExp(`another broker \\(pid ${first.pid}\\) is running; one broker per host`));
  assert.ok(Date.now() - t0 < 15e3);
  assert.equal(existsSync(join(home, 'hauptling.db')), false, 'the store was not opened');
  assert.match(readFileSync(join(home, 'broker.log'), 'utf8'), /not started: another broker/);
});

test('broker restart hands over: it waits for the lock holder to exit before starting the next', async () => {
  const events = [];
  let holder = 5, alive = 2;
  const r = await restartBroker({
    readInfo: () => ({ pid: 5, port: 1 }), isHealthy: async () => alive > 0, isAlive: ({ pid }) => pid === holder && alive > 0,
    holder: () => holder, stop: async () => events.push('stop'), wait: async () => { alive--; events.push('wait'); },
    start: async () => { events.push('start'); holder = 6; return { pid: 6, port: 1 }; },
  });
  assert.equal(r, 'broker 6 on 127.0.0.1:1');
  assert.deepEqual(events, ['stop', 'wait', 'wait', 'start']);
});

test('broker restart while a broker is still starting (lock held, no broker file yet): waits for it, then replaces it', async () => {
  const events = [];
  let info = null, up = 0, alive = true;
  const r = await restartBroker({
    readInfo: () => info, holder: () => (alive ? 9 : null), isAlive: ({ pid }) => pid === 9 && alive,
    isHealthy: async (i) => Boolean(i) && alive,
    wait: async () => { events.push('wait'); if (++up === 2) info = { pid: 9, port: 1 }; else if (up > 2) alive = false; },
    stop: async () => events.push('stop'),
    start: async () => { events.push('start'); return { pid: 10, port: 1 }; },
  });
  assert.equal(r, 'broker 10 on 127.0.0.1:1');
  assert.deepEqual(events, ['wait', 'wait', 'stop', 'wait', 'start']);
  // A starting broker that never answers is not doubled.
  await assert.rejects(restartBroker({ readInfo: () => null, holder: () => 9, isAlive: () => true, isHealthy: async () => false, wait: async () => {}, timeoutMs: 1, start: async () => assert.fail('started a second broker') }),
    /A broker \(pid 9\) is starting and has not answered/);
});
