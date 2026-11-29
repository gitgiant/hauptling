import { announceRestart, brokerAlive, lockHolder, readBrokerFile } from './brokerfile.mjs';
import { ensureBroker } from './client.mjs';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function healthy(info) {
  if (!info) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/health`, { signal: AbortSignal.timeout(500) });
    return response.ok;
  } catch { return false; }
}

/**
 * Stop a running (or busy) broker, wait for its process to exit, then start it. The restart is announced for as long,
 * so no other `hauptling` process starts a broker in the gap.
 */
export async function restartBroker({ announce = announceRestart, ...opts } = {}) {
  const withdraw = announce();
  try { return await replaceBroker(opts); } finally { withdraw(); }
}

async function replaceBroker({ readInfo = readBrokerFile, isHealthy = healthy, stop = async info => {
  await fetch(`http://127.0.0.1:${info.port}/api/shutdown`, {
    method: 'POST', headers: { authorization: `Bearer ${info.adminToken}` },
    signal: AbortSignal.timeout(30e3), // a busy broker takes the request once it is free
  });
}, start = () => ensureBroker({ reason: 'broker restart' }), wait = sleep, timeoutMs = 10_000, isAlive = brokerAlive, holder = lockHolder } = {}) {
  const info = readInfo();
  // The lock's holder is a broker too: one still starting has no broker file yet.
  const locked = () => { const pid = holder(); return Boolean(pid) && isAlive({ pid }); };
  if (info && (isAlive(info) || await isHealthy(info))) {
    await stop(info);
    // One missed health check is not an exit: the old process must be gone. Another broker that a client
    // started in the meantime counts as stopped.
    const stopped = async () => {
      if (isAlive(info)) return false;
      const current = readInfo();
      return !current || current.pid !== info.pid || !(await isHealthy(current));
    };
    const deadline = Date.now() + timeoutMs;
    let done = await stopped();
    while (!done && Date.now() < deadline) {
      await wait(Math.min(200, Math.max(1, deadline - Date.now())));
      done = await stopped();
    }
    if (!done) throw new Error(`Broker did not stop within ${timeoutMs} ms; refusing to start another broker`);
  } else if (locked()) {
    // No live broker file, but the lock's holder lives: a broker still starting. Once it answers, it is stopped as
    // above; if it exits instead, the new one just starts.
    const pid = holder();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!locked()) break;
      const current = readInfo();
      if (current?.pid === pid && await isHealthy(current)) return replaceBroker({ readInfo, isHealthy, stop, start, wait, timeoutMs, isAlive, holder });
      if (Date.now() >= deadline) throw new Error(`A broker (pid ${pid}) is starting and has not answered within ${timeoutMs} ms; try again, or kill ${pid}`);
      await wait(200);
    }
  }
  const started = await start();
  return `broker ${started.pid} on 127.0.0.1:${started.port}`;
}
