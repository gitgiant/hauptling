import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { writeFileSync, appendFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { acquireLock, brokerFile, readBrokerFile, startedBy } from './brokerfile.mjs';
import { openDb } from './db.mjs';
import { createCore } from './core.mjs';
import { createDashboard } from './dashboard.mjs';
import { tailnetUrl } from './dashboard-link.mjs';
import { createHub } from './hub.mjs';
import { createSatellite, readSatellite } from './satellite.mjs';
import { createSelfUpdater, readCommit } from './self-update.mjs';
import { createHostStats } from './hoststats.mjs';
import { platform } from './platform/index.mjs';
import { createDelegatorSessions } from './delegators.mjs';
import { createLocal, localConfig } from './local.mjs';
import { loadModels } from './models.mjs';
import { hostSettings } from './settings.mjs';
import { ensureBaseImage, config as dockerConfig, dockerHost, gpuAvailable, vendorRoot, signinSlot, signOutSlot, WORKER_BROKER_URL } from './docker.mjs';
import { logins } from './setup.mjs';
import { createUpdater } from './update.mjs';
import { signingIn, stopSignin } from './terminal.mjs';
import { networkInterfaces } from 'node:os';
import * as github from './github.mjs';
import { BROKER_PORT, VENDORS, home, token } from './util.mjs';

const hostGit = (repo, args) => new Promise((resolve, reject) => {
  execFile('git', ['-C', repo, ...args], { timeout: 120e3 }, (err, stdout, stderr) => {
    if (err) reject(new Error(`git ${args[0]}: ${(stderr || err.message).trim()}`)); else resolve(stdout.trim());
  });
});

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const page = (title, body) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>
<style>body{font:16px system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#222}button{font:inherit;padding:.5rem 1rem;margin:.25rem .5rem .25rem 0;cursor:pointer}
textarea{width:100%;font:inherit;min-height:5rem}.agent{color:#666;font-size:.9rem}footer{margin-top:3rem;font-size:.9rem}</style>${body}<footer><a href="/">Open dashboard</a></footer>`;

/** The answer page: choices as buttons plus a free-text reply. Guarded by the ask's nonce. */
async function answerPage(core, req, res, url) {
  const id = url.pathname.split('/')[2];
  let params = url.searchParams;
  if (req.method === 'POST') {
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 8192) break; }
    params = new URLSearchParams(raw);
  }
  const nonce = params.get('k') || url.searchParams.get('k');
  const q = core.askForPage(id, nonce);
  const html = (code, body) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); };
  if (!q) return html(404, page('Not found', '<p>No such question (or the link is wrong).</p>'));
  if (q.answer) return html(200, page('Answered', `<p class="agent">${esc(q.agent)}</p><h2>${esc(q.question)}</h2><p>Answered: <b>${esc(q.answer)}</b></p>`));
  const choice = params.get('choice');
  const text = params.get('text')?.trim();
  if (choice !== null || text) {
    const r = await core.answer({ ask: q.id, ...(text ? { text: text.slice(0, 250) } : { choice: Number(choice) }) });
    return html(200, page('Answered', `<p class="agent">${esc(q.agent)}</p><h2>${esc(q.question)}</h2><p>Sent: <b>${esc(r.answered ?? r.already)}</b>. You can close this tab.</p>`));
  }
  const k = esc(nonce);
  const buttons = q.choices.map((c, i) => `<button name="choice" value="${i}">${esc(c)}</button>`).join('');
  return html(200, page(q.question, `<p class="agent">${esc(q.agent)} asks</p><h2>${esc(q.question)}</h2>
<form method="post"><input type="hidden" name="k" value="${k}">${buttons}</form>
<form method="post"><input type="hidden" name="k" value="${k}"><p><textarea name="text" maxlength="250" placeholder="Or answer in your own words"></textarea></p><button>Send</button></form>`));
}

/**
 * The broker's HTTP handler: /health, the hub's /hub/* (satellites), answer pages, the dashboard, then /api/<call>.
 * Exported so tests can serve a hub on a spare port.
 */
export function brokerHandler({ core, hub, dash, local = null, adminToken, log = () => {}, recovery = Promise.resolve() }) {
  return async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/health') return send(200, { ok: true, pid: process.pid });
      if (hub && await hub.handle(req, res, url)) return;
      await recovery;
      if (/^\/ask\/\d+$/.test(url.pathname)) return await answerPage(core, req, res, url);
      if (await dash.handle(req, res, url)) return;
      const who = core.authenticate((req.headers.authorization || '').replace(/^Bearer /, ''), adminToken, req.headers['x-hauptling-host']);
      if (!who) return send(401, { error: 'Bad or expired token' });
      // Local models (PRD "Local models"): workers' OpenAI-compatible requests, passed through in the endpoint's queue.
      if (url.pathname.startsWith('/local/')) {
        if (!local) return send(404, { error: 'Local models are served by the hub' });
        if (who.role === 'satellite') return send(403, { error: 'Not for satellites' });
        return await local.handle(req, res, url, who);
      }
      const m = /^\/api\/([\w.-]+)$/.exec(url.pathname);
      if (who.role === 'satellite') log(`hub ${who.host} ${req.method} ${url.pathname}`);
      if (req.method !== 'POST' || !m) return send(404, { error: 'Not found' });
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > 1 << 20) throw new Error('Body too large'); }
      if (m[1] === 'shutdown' && who.role === 'admin') { send(200, { ok: true }); log(`broker ${process.pid} stopping (shutdown request)`); setTimeout(() => process.exit(0), 50); return; }
      if (m[1].startsWith('local.')) {
        if (who.role !== 'admin') return send(403, { error: `${m[1]} is for the host CLI` });
        if (!local) throw new Error('Local models are served by the hub, not a satellite');
        const args = raw ? JSON.parse(raw) : {};
        const result = m[1] === 'local.stats' ? await core.call(m[1], args, who) : await local.api(m[1], args);
        return send(200, { ok: true, result: result ?? null });
      }
      const result = await core.call(m[1], raw ? JSON.parse(raw) : {}, who);
      send(200, { ok: true, result: result ?? null });
    } catch (e) {
      log(`error ${req.url}: ${e.message}`);
      if (!res.headersSent) send(400, { error: e.message }); else res.destroy();
    }
  };
}

/** A satellite's newest local usage reading per vendor and window, for the hub's shared account readings. */
export const usageReadings = (db) => {
  const seen = new Set();
  return db.prepare('SELECT vendor, window, used_pct, resets_at, at FROM slot_usage ORDER BY at DESC, used_pct DESC').all()
    .filter(r => !seen.has(`${r.vendor}:${r.window}`) && seen.add(`${r.vendor}:${r.window}`)).slice(0, 30);
};

/**
 * docker0 can appear after the broker started (Docker or WSL restarted under it, PRD "Decided (2026-12-04)"): while it
 * has no IPv4 address, `listen` hasn't run, so it is re-checked every `intervalMs`. `listen(addr)` binds the broker
 * there; when it rejects or throws, the error goes to `onError` and the next check retries. Once bound, the re-checks
 * stop. Returns a function that stops them. docker0 present at the first check binds without ever leaving a timer
 * running (the first `listen` may still be in flight, so checks in between are skipped, not doubled).
 */
export function watchDocker0({ networkInterfaces, listen, onError = () => {}, intervalMs = 10e3 }) {
  const address = () => networkInterfaces().docker0?.find(a => a.family === 'IPv4')?.address;
  let timer = null;
  let bound = false;
  let pending = false;
  const stop = () => { if (timer) clearInterval(timer); timer = null; };
  const attempt = () => {
    const addr = address();
    if (!addr || bound || pending) return;
    pending = true;
    Promise.resolve().then(() => listen(addr)).then(
      () => { bound = true; pending = false; stop(); },
      (e) => { pending = false; onError(e); }, // keep the timer: the next check retries
    );
  };
  attempt();
  if (!bound) { timer = setInterval(attempt, intervalMs); timer.unref(); }
  return stop;
}

/** Runs the broker in this process (normally started detached by `ensureBroker`). */
export async function runBroker({ port = BROKER_PORT } = {}) {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  const logPath = join(home(), 'broker.log');
  const log = (m) => appendFileSync(logPath, `${new Date().toISOString()} ${m}\n`);
  log(startedBy());
  delete process.env.HAUPTLING_START_REASON; // not for the processes this broker starts
  // One broker per host: the lock comes before the store and the port (PRD "One broker per host").
  let unlock;
  try { unlock = acquireLock(); } catch (e) { log(`broker ${process.pid} not started: ${e.message}`); throw e; }
  process.on('exit', unlock);
  const prev = readBrokerFile() || {};
  const adminToken = prev.adminToken || token();
  const runnerToken = prev.runnerToken || token();
  const dbPath = join(home(), 'hauptling.db');
  const db = openDb(dbPath);
  const settings = hostSettings({ warn: log }); // first, so config.json warnings reach the log
  const plat = await platform();
  const signedIn = (slots, vendor) => logins(slots, [vendor]).filter(l => l.ok).map(l => l.slot);
  const docker = dockerHost({ log });
  // A sign-in session left open after it signed in is closed, so it doesn't hold the sign-in for good.
  const host = { ...docker, hostGit, signingIn: (slot, vendor) => signingIn(slot, vendor, { writtenAt: docker.signinStamp(slot, vendor) }), signedIn, signOut: signOutSlot, stopSignin };
  const base = `http://127.0.0.1:${port}`;
  // The commit this broker runs, read before anything can move the checkout.
  const commit = await readCommit();
  const hub = createHub({ db, log, commit, emit: (...a) => core.emit(...a) });
  // Satellite mode (PRD "Several hosts"): `hauptling satellite join` left a key, so dial the hub, run the agents it
  // places here and send their events up. The link starts once recovery is done.
  const joined = readSatellite();
  let satellite = null;
  if (joined) {
    const gpu = await gpuAvailable().catch(() => false);
    const capabilities = async () => {
      const vendors = {};
      for (const l of logins(await core.call('slots.get'), VENDORS)) if (l.ok || l.covered) (vendors[l.vendor] ||= []).push(l.slot);
      const free = Object.fromEntries(Object.entries(vendors).map(([v, signed]) => [v, core.freeSlots(v).filter(s => signed.includes(s)).length]));
      return { vendors, free, gpu, maxWorkers: dockerConfig().maxWorkers, usage: usageReadings(db) };
    };
    // rpc: the hub's dashboard asking for one of this host's agents' terminal, diff or timeline (PRD "Part 3").
    satellite = createSatellite({ db, config: joined, capabilities, onCommand: (c) => core.command(c), onRpc: (op, args) => dash.remote(op, args), log,
      updater: createSelfUpdater({ running: commit, log, enabled: () => settings.get().satellite.autoUpdate }) });
  }
  // Delegator CLIs in the host tmux (PRD "Delegators on the dashboard"); the worker image is built if missing.
  const sessions = createDelegatorSessions({ db, log, ensureImage: async () => { let built = false; await ensureBaseImage({ log, onBuild: () => { built = true; } }); return built ? 'built' : 'ready'; } });
  // Workers' status lines name this machine (its Tailscale name), which they can't see from their containers.
  if (!process.env.HAUPTLING_MACHINE) {
    const { machineName } = await import('./statusline.mjs');
    process.env.HAUPTLING_MACHINE = machineName(join(home(), 'statusline'));
  }
  // Local model endpoints (hub only): checked every minute once recovery is done.
  const local = joined ? null : createLocal({ db, log, config: loadModels, restart: (endpoint) => core.call('local.restart', { endpoint }) });
  // Host stats (PRD "Host stats and satellite roles"): sampled every 5 s on hub and satellites alike.
  const localLlmEndpoint = () => {
    try {
      const eps = localConfig(loadModels()).endpoints;
      return eps.find((e) => {
        try {
          const h = new URL(e.url).hostname.toLowerCase();
          return h === 'localhost' || h === '127.0.0.1' || h === '::1' || (joined && h === joined.host);
        } catch { return false; }
      }) || null;
    } catch { return null; }
  };
  const tsTarget = () => {
    if (!joined) return null;
    try { return new URL(joined.hub).hostname; } catch { return null; }
  };
  const hostStats = createHostStats({
    db,
    hostName: joined ? joined.host : 'hub',
    log,
    diskDockerPath: () => settings.get().dockerDir || (existsSync('/var/lib/docker') ? '/var/lib/docker' : '/'),
    diskModelsPath: () => settings.get().modelsDir || process.env.HAUPTLING_MODELS_DIR || null,
    llmEndpoint: localLlmEndpoint,
    tailscaleTarget: tsTarget,
    onSample: satellite ? (s) => satellite.pushStats(s) : null,
  });
  const core = createCore({ db, host, github, notify: plat.notify, workerUrl: WORKER_BROKER_URL, publicUrl: base, runnerToken, hub, satellite, sessions, local, hostStats, settings, log });
  const updater = createUpdater({ log, announce: (from, to) => core.call('update.announce', { from, to }) });
  // The dashboard's host features (Hosts panel, relayed terminal/diff) are the hub's; a joined satellite has none.
  const dash = createDashboard({ db, dbPath, core, host, hub: joined ? null : hub, local, hostStats, updater, sessions, log, slotDir: vendorRoot, signinSlot, logins, publicUrl: base, tailnet: tailnetUrl, report: { gh: github.gh, logPath, config: dockerConfig, secrets: () => [adminToken, runnerToken] } });

  // Recovery acts on containers and the queue, so it waits for the port: a second broker must fail before touching anything.
  let bound;
  const listening = new Promise(r => { bound = r; });
  const recovery = listening.then(() => core.recover());
  recovery.then(() => dash.terms.restoreSizes()).catch(e => log(`terminal sizes: ${e.message}`)); // nobody is watching yet
  const handler = brokerHandler({ core, hub, dash, local, adminToken, log, recovery });
  // 127.0.0.1 for you; the docker0 bridge address for the egress proxy's relay (containers never reach it directly).
  const servers = [];
  const server = createServer((req, res) => listening.then(() => handler(req, res)));
  server.requestTimeout = 0;
  server.headersTimeout = 30e3;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); })
    .catch((e) => { server.close(); log(`broker ${process.pid} not started: ${e.message}`); throw e; });
  servers.push(server);
  writeFileSync(brokerFile(), JSON.stringify({ port, pid: process.pid, adminToken, runnerToken, startedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  chmodSync(brokerFile(), 0o600);
  log(`broker ${process.pid} listening on 127.0.0.1:${port}`);
  // docker0 may not exist yet (Docker or WSL restarted under the broker): bind it whenever it appears (PRD
  // "Decided (2026-12-04)"). It joins `servers`, so a failed start closes it like the others; a normal stop ends the
  // process, which closes it too.
  watchDocker0({
    networkInterfaces,
    listen: (addr) => {
      const s = createServer((req, res) => listening.then(() => handler(req, res)));
      s.requestTimeout = 0;
      s.headersTimeout = 30e3;
      return new Promise((resolve, reject) => { s.once('error', reject); s.listen(port, addr, resolve); })
        .then(() => { servers.push(s); log(`broker ${process.pid} now also listening on ${addr}:${port}`); });
    },
    onError: (e) => log(`broker ${process.pid} docker0 listen failed: ${e.message}`),
  });
  bound();
  await recovery;
  setInterval(() => core.poll().catch(e => log(`poll: ${e.message}`)), 60e3).unref();
  core.startUsageRefreshTimer();
  setInterval(() => { try { hub.tick(); } catch (e) { log(`hub tick: ${e.message}`); } }, 30e3).unref();
  core.tests.pump().catch(e => log(`test pump: ${e.message}`));
  local?.start();
  hostStats.start();
  // Is main ahead? Quietly, for the dot on the dashboard's ⋯ button (PRD "Update from the dashboard").
  const lookForUpdate = () => updater.check().catch(e => log(`update check: ${e.message}`));
  setTimeout(lookForUpdate, 30e3).unref();
  setInterval(lookForUpdate, 6 * 3600e3).unref();
  if (satellite) {
    satellite.start();
    log(`satellite mode: dialling ${joined.hub} as ${joined.host}`);
  }
  return { core, servers, db, hub, satellite };
}
