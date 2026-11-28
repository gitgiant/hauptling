import { brokerAlive, readBrokerFile } from './brokerfile.mjs';
import { ensureBroker } from './client.mjs';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function healthy(info) {
  if (!info) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/health`, { signal: AbortSignal.timeout(500) });
    return response.ok;
  } catch { return false; }
}

/** Stop a running (or busy) broker, wait for its process to exit, then start it. */
export async function restartBroker({ readInfo = readBrokerFile, isHealthy = healthy, stop = async info => {
  await fetch(`http://127.0.0.1:${info.port}/api/shutdown`, {
    method: 'POST', headers: { authorization: `Bearer ${info.adminToken}` },
    signal: AbortSignal.timeout(30e3), // a busy broker takes the request once it is free
  });
}, start = ensureBroker, wait = sleep, timeoutMs = 10_000, isAlive = brokerAlive } = {}) {
  const info = readInfo();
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
  }
  const started = await start();
  return `broker ${started.pid} on 127.0.0.1:${started.port}`;
}
