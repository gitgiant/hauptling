import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { brokerAlive, lockHolder, readBrokerFile } from './brokerfile.mjs';
import { BROKER_PORT } from './util.mjs';

const BIN = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export async function healthy(port, timeoutMs = 1500) {
  try { const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) }); return r.ok; } catch { return false; }
}

async function spawnBroker() {
  // Right after setup adds you to the docker group, this shell doesn't have it yet: start the broker via `sg docker`.
  const { hasDockerGroup } = await import('./docker.mjs');
  const argv = hasDockerGroup() ? [process.execPath, BIN, 'broker', 'run'] : ['sg', 'docker', '-c', `'${process.execPath}' '${BIN}' broker run`];
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: 'ignore' });
  child.unref();
}

/**
 * Host: make sure the broker runs (spawning it detached if needed) and return its address + admin token.
 * A broker whose process is alive but misses a health check is busy: it is retried with backoff for `graceMs`,
 * and no second one is spawned while it lives.
 */
export async function ensureBroker({ graceMs = 30e3, spawn: start = spawnBroker, holder = lockHolder } = {}) {
  let info = readBrokerFile();
  if (info && await healthy(info.port)) return info;
  if (process.env.HAUPTLING_AGENT) throw new Error('Broker unreachable; workers do not start it (ask the user to check `hauptling broker status`)');
  const deadline = Date.now() + graceMs;
  // A live lock holder is a broker too (one still starting has written no broker file yet): wait for it as well.
  const live = () => (brokerAlive(info) ? info.pid : (holder() && brokerAlive({ pid: holder() }) ? holder() : null));
  for (let delay = 200, pid; (pid = live()); delay = Math.min(delay * 2, 2000)) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`Broker (pid ${pid}) is running but has not answered /health for ${Math.round(graceMs / 1000)} s; see ~/.hauptling/broker.log (if it is stuck: kill ${pid})`);
    await sleep(Math.min(delay, left));
    info = readBrokerFile();
    if (info && await healthy(info.port, Math.max(100, Math.min(1500, deadline - Date.now())))) return info;
  }
  await start();
  const t0 = Date.now() - 1000;
  for (let i = 0; i < 50; i++) {
    await sleep(200);
    info = readBrokerFile();
    if (info && info.startedAt && Date.parse(info.startedAt) > t0 && await healthy(info.port)) return info;
  }
  throw new Error('Broker did not start; see ~/.hauptling/broker.log');
}

export async function endpoint() {
  if (process.env.HAUPTLING_BROKER && process.env.HAUPTLING_TOKEN) return { url: process.env.HAUPTLING_BROKER, token: process.env.HAUPTLING_TOKEN, worker: true };
  const info = await ensureBroker();
  return { url: `http://127.0.0.1:${info.port || BROKER_PORT}`, token: process.env.HAUPTLING_TOKEN || info.adminToken, worker: false };
}

/** Long polls: safe to send again when the connection drops (a stalled or restarting broker). */
const RESUMABLE = new Set(['wait', 'test.wait']);

export async function call(name, args = {}, { retries = RESUMABLE.has(name) ? 5 : 0, retryMs = 1000 } = {}) {
  const t0 = Date.now();
  for (let lost = 0; ;) {
    let url, token, res, body;
    try {
      ({ url, token } = await endpoint());
      // A resent long poll only waits for what is left of its timeout.
      const send = lost && args.timeout ? { ...args, timeout: Math.max(1, Math.round(args.timeout - (Date.now() - t0) / 1000)) } : args;
      res = await fetch(`${url}/api/${name}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(send) });
      body = await res.json().catch((e) => { if (e instanceof SyntaxError) return { error: `HTTP ${res.status}` }; throw e; });
    } catch (e) {
      if (lost++ < retries) { await sleep(retryMs * lost); continue; }
      if (!url) throw e;
      throw new Error(`Broker unreachable at ${url} (${e.cause?.code || e.message}). Check \`hauptling broker status\`.`);
    }
    if (!res.ok || body.error) throw new Error(body.error || `HTTP ${res.status}`);
    return body.result;
  }
}
