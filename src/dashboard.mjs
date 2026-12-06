import { messageSizeStats } from './message-sizes.mjs';
import { execFileSync as gitSync } from 'node:child_process';
import { fileURLToPath as rootUrl } from 'node:url';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { cpus, freemem, hostname, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { kvGet, kvSet } from './db.mjs';
import * as A from './agents.mjs';
import { localTaskLine } from './local-stats.mjs';
import { createLocalAdmin } from './dash-local.mjs';
import { readOnlyQuery } from './dbquery.mjs';
import { views as testViews } from './test-queue.mjs';
import * as judge from './judge.mjs';
import * as triage from './triage.mjs';
import { trends } from './trends.mjs';
import { createTerminals, HISTORY_MAX, SCREEN_MAX } from './terminal.mjs';
import { hostSettings } from './settings.mjs';
import { token as newToken, testTiming, timingText } from './util.mjs';
import { formatCountdown } from './balance.mjs';
import { buildBody, checkImage, brokerFacts, fileIssue, issueRepo, originUrl, scrubText } from './report.mjs';

/*
 * Dashboard (phase 4a), served by the broker:
 *   GET  /?k=<token>        swaps the dashboard token for an HttpOnly SameSite=Strict cookie
 *   GET  /, /web/*          the static page (web/dashboard)
 *   GET  /favicon.ico       public alias for the SVG favicon
 *   GET  /dash/stream       Server-Sent Events: a board snapshot whenever it changes
 *   GET  /dash/agent/<id>/diff|events|local-stats, /dash/history, /dash/db/tables, /dash/db/table
 *   POST /dash/db/query     ad-hoc read-only SQL
 *   POST /dash/do/<call>    actions (see ACTIONS), need `X-Hauptling: 1`; goal plans use `goal.task`
 *   GET  /dash/improve, /dash/improve/proposal/<ip_…>, /dash/improve/trends?role&model&repo&judge&days   the Improve tab
 *   POST /dash/agents/<id>/move   reorder the queue: {before|after: id} or {top|bottom: true}, need `X-Hauptling: 1`
 *   POST /dash/report/preview|send   F2 "Report an issue": the scrubbed body, and filing it with `gh issue create`
 *   POST /dash/update/check|apply   is origin/main ahead; update to it and restart (PRD "Update from the dashboard")
 *   POST /dash/hosts/token  a satellite join token and the `hauptling satellite join` line (part 3, hub only)
 *   GET  /dash/delegators/options, /dash/delegators/launch/<id>   the "New delegator" form and its progress
 *   POST /dash/delegators/new {repo, cli}, /dash/delegators/<session>/restart|close   delegator CLIs in the host tmux
 *        (src/delegators.mjs; their terminal is /dash/term/<session>/…, PRD "Delegators on the dashboard")
 * With satellites (PRD "Part 3") the board carries host chips and offline states, the Usage page a Hosts panel,
 * and a satellite agent's terminal, diff and timeline come from its host over the link (`hub.rpc`); on a
 * satellite, `remote(op, args)` answers those requests.
 * Only requests to 127.0.0.1 are served (containers reach the broker on docker0 through the
 * egress relay and get 403). Token and nonce values are masked in everything the explorer shows.
 */

const WEB = fileURLToPath(new URL('../web/dashboard/', import.meta.url));
/** No clone to show a diff of: not started yet, or nothing runs for it any more. */
const noClone = (a) => A.unstarted(a) || A.finished(a);
/** States in which an agent still has (or waits for) a worker on its host, so that host going offline matters. */
/** A pushed terminal (its session has a channel) is still read this often when nothing says it changed. */
const TERM_SAFETY_MS = 1000;
/** A terminal relayed from a satellite ends after this many bytes; reopening starts a new one. */
export const RELAY_MAX = 32 << 20;
/** A diff a satellite sends is cut to fit in its reply. */
const DIFF_MAX = 3 << 20;
/**
 * One plain sentence for the human watching the board: what the agent is doing or waiting on now.
 * `a` is a board row (agent columns plus `status`, `test` and `ask` as the snapshot builds them).
 */
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
/** "retrying (2/3)" for an unfinished test job rerun by the watchdog (from its retry_note), else null. */
export const retryLabel = (t) => (t && t.state !== 'done' && t.attempt > 1 ? (String(t.retry_note || '').match(/^retrying \(\d+\/\d+\)/)?.[0] || `retrying (${t.attempt})`) : null);
/** "Running a flow: 420/1000 done, 3 not ok" while a flow's runner heartbeats (PRD "Flows"); null once it is quiet for a minute. */
export function flowLabel(a, at = Date.now()) {
  let f = a.flow;
  if (typeof f === 'string') { try { f = JSON.parse(f); } catch { f = null; } }
  if (!f || !(at - Date.parse(f.at) < 60e3)) return null;
  return `Running a flow: ${f.done}/${f.total} done${f.failed ? `, ${f.failed} not ok` : ''}`;
}
export function headline(a, at = Date.now()) {
  const t = a.test;
  const pr = a.pr_number ? `PR #${a.pr_number}` : null;
  const total = (t?.passed ?? 0) + (t?.failed ?? 0);
  const score = t?.status && total ? ` (${t.passed ?? 0}/${total})` : '';
  const kind = t ? `${t.host ? 'host ' : t.gpu ? 'GPU ' : ''}${t.purpose === 'gate' ? 'merge gate' : 'tests'}` : 'tests';
  const pending = t && !t.status ? (t.state === 'running' ? `Running ${kind}${t.retry ? `, ${t.retry}` : ''}` : t.retry ? `${cap(kind)} ${t.retry}${t.position ? `, ${ordinal(t.position)} in line` : ''}` : t.position ? `${cap(kind)} queued, ${ordinal(t.position)} in line` : `Waiting to run ${kind}`) : null;
  const why = (a.status || '').replace(/^[a-z-]+:\s*/, '');
  const parked = (text) => (A.parked(a) ? `${text} (parked)` : text);
  if (a.host_state === 'lost') return `Host lost: ${a.host} (offline over 24 h)`;
  if (a.host_state === 'offline') return `Host offline: ${a.host}`;
  if (a.role === 'review') {
    if (A.working(a)) return `Reviewing ${a.depends_on}`;
    if (A.reported(a)) {
      if (a.review_verdict === 'approve' || a.review_verdict === 'changes') {
        const verdict = a.review_verdict === 'approve' ? 'approved' : 'changes requested';
        return parked(`Review done: ${verdict} for ${a.depends_on}`);
      }
      return parked(cap(why || `review of ${a.depends_on} in`));
    }
    if (A.closed(a)) return `Review ended with ${a.depends_on}`;
  }
  const inReview = a.review_state && a.review_sha === a.sha;
  if (A.paused(a)) return A.held(a) && !A.pausedQueued(a) ? 'Paused by you (parked, slot freed)' : 'Paused by you';
  if (A.restarting(a)) return 'Restarting its session';
  if (A.blocked(a)) {
    if (A.parkedBlocked(a)) {
      if (a.ask) return `Parked: needs your answer: ${a.ask.question}`;
      if (a.report_status === 'question') return `Parked: asked its delegator: ${why || 'a question'}`;
      return `Parked: ${why || 'blocked'}`;
    }
    if (a.ask) return `Needs your answer: ${a.ask.question}`;
    if (a.report_status === 'question') return `Asked its delegator: ${why || 'a question'}`;
    return `Stuck${why ? `: ${why}` : ''}; attach or message it`;
  }
  if (A.queued(a)) {
    if (a.reset_wait?.waiting) {
      const cd = a.reset_wait.resets_at ? ` · ${formatCountdown(a.reset_wait.resets_at, at)}` : '';
      return `Waits for ${a.reset_wait.vendor} ${a.reset_wait.window_label} reset${cd}`;
    }
    if (a.headroom) return cap(a.headroom);
    if (A.unparking(a)) return `Unparking (${a.unpark}): ${a.blocker || `waiting for a free ${a.vendor} slot`}`;
    return `Queued: ${a.blocker || 'waiting for a free worker slot'}`;
  }
  if (A.waiting(a)) {
    if (a.plan && !a.depends_on) return `Waiting for ${a.waits_on?.length ? a.waits_on.join(', ') : 'its dependencies'} to pass gate and review`;
    return `Waiting for its spec tests${a.depends_on ? ` from ${a.depends_on}` : ''}`;
  }
  if (A.spawning(a)) return 'Starting its container';
  if (A.working(a)) {
    if (a.status === 'gate: waiting for GPU') return 'Merge gate waiting for the GPU';
    if (pending) return pending;
    if (flowLabel(a, at)) return flowLabel(a, at);
    if (a.ci_note) return `Fixing a CI failure on ${pr || 'its PR'}`;
    if (a.review_state === 'changes') return 'Fixing review findings';
    if (t?.status && t.status !== 'pass') return `Working; last ${kind} ${t.status}${score}`;
    return a.role === 'tests' ? 'Writing the spec tests' : t?.status === 'pass' ? `Working; last ${kind} passed${score}` : 'Working on it';
  }
  if (A.reported(a)) {
    if (a.rebaser) return `Conflict with ${a.base}: rebasing (${a.rebaser})`;
    if (a.status === 'gate: waiting for GPU') return parked('Merge gate waiting for the GPU');
    if (a.status?.startsWith('stacked:')) return parked(`Passed; stacked: ${why}`);
    if (a.status?.startsWith('held:')) return parked(`Passed; needs your OK to merge: ${why}`);
    if (a.gate === 'partial') return parked(a.status?.startsWith('ready:') ? `Ready to merge: ${why}` : `Partial: ${pr || 'its branch'} open, not merging; the delegator decides`);
    if (inReview && a.review_state === 'stuck') return parked('Review still requests changes after its fix rounds; the delegator decides');
    if (inReview && a.review_state === 'reviewing' && !pending) return parked(`Being reviewed${a.reviewer ? ` by ${a.reviewer}` : ''}${a.status?.startsWith('gate passed') ? ' (gate passed)' : ''}`);
    if (a.gate === 'ci') return parked(`${pr} open, waiting for CI to merge`);
    if (a.gate === 'tests' || a.gate === 'push') {
      if (pending) return parked(pending);
      if (t?.purpose === 'gate' && t.status === 'pass') return parked(a.gate === 'push' ? `Gate passed, pushing to ${a.base}` : pr ? `Gate passed, merging ${pr}` : `Ready to merge into ${a.base}`);
      if (t?.purpose === 'gate') return parked(`Merge gate ${t.status}${score}; the delegator decides`);
    }
    if (a.gate === 'off') return parked(pr ? `Gate off: ${pr} merging or ready to merge` : `Gate off: ready to merge into ${a.base}`);
    if (inReview && a.review_state === 'minor-settled') return parked('Minor review findings remain; continuing to the merge gate');
    // Ordinary reports record the head and set gate:none when the branch is zero commits ahead.
    if (!pr && a.gate === 'none' && a.sha) return parked('Done: no changes needed; the delegator closes it');
    return parked(pr ? `Done: ${pr} waiting for review` : 'Done: report sent to the delegator');
  }
  if (A.merged(a)) return `Merged into ${a.base || 'base'}`;
  if (A.closed(a)) return `${pr || 'PR'} closed without merging`;
  if (A.killed(a)) return 'Killed';
  if (A.handedOff(a)) return 'Spec tests handed to the implementer';
  if (A.exited(a)) {
    if (t?.purpose === 'gate' && t.status) return `Session exited; merge gate ${t.status === 'pass' ? 'passed' : t.status}${score}`;
    return a.report ? 'Session exited after reporting' : 'Session exited without reporting';
  }
  if (A.failed(a)) return a.report ? `Failed: ${a.report}`.slice(0, 120) : 'Failed';
  return A.shown(a);
}

const ACTIONS = new Set([
  'allow',
  'answer',
  'delegator.set',
  'goal.again',
  'goal.ask',
  'goal.approve',
  'goal.adopt',
  'goal.kill',
  'goal.pause',
  'goal.raise',
  'goal.release',
  'goal.revise',
  'goal.set',
  'goal.spec',
  'goal.task',
  'gpu.pause',
  'gpu.resume',
  'improve.approve',
  'improve.reject',
  'kill',
  'merge',
  'models.prefer',
  'pause',
  'plan.cancel',
  'plan.detach',
  'plan.retry',
  'reply',
  'restart',
  'satellite.pause',
  'satellite.role',
  'satellite.resume',
  'satellite.revoke',
  'start.now',
  'test.run',
  'unpause',
  'wait.reset',
  'unstick',
]);
/**
 * A host's headline numbers for the host switcher, the hosts panel and the band (PRD "Where it shows"): CPU, GPU and
 * memory %, VRAM % and the hottest temperature. Missing readings stay null. Takes a live or a stored sample.
 */
export function summarizeSample(s) {
  if (!s) return null;
  const temps = [s.cpuTempC, s.gpu?.tempC].filter(t => t != null);
  const vram = s.gpu?.vramPct ?? (s.gpu?.memUsedMB != null && s.gpu?.memTotalMB > 0 ? Math.round((100 * s.gpu.memUsedMB) / s.gpu.memTotalMB) : null);
  return { at: s.at ?? null, cpu: s.cpu ?? null, mem: s.mem ?? null, gpu: s.gpu?.util ?? null, vram, temp: temps.length ? Math.max(...temps) : null };
}
const COOKIE = 'hl_dash';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

/** The dashboard token (created on first use); `rotate` replaces it, logging every browser out. */
export function dashToken(db, { rotate = false } = {}) {
  let t = kvGet(db, 'dash:token');
  if (!t || rotate) { t = newToken(); kvSet(db, 'dash:token', t); }
  return t;
}

const same = (a, b) => {
  const x = createHash('sha256').update(String(a)).digest();
  const y = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(x, y);
};
const cookieOf = (req) => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p.length === 2))[COOKIE];
/** A hash of the page's files: a page that reconnects to a broker serving others reloads itself. */
const assetHash = () => readdirSync(WEB).sort().reduce((h, f) => h.update(f).update(readFileSync(join(WEB, f))), createHash('sha1')).digest('hex');

const isLoopback = (req) => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.localAddress);

/** Replaces token/nonce values (and strings containing them) with •••. */
export function masker(db) {
  const secrets = [
    ...db.prepare('SELECT token FROM agents').all().map(r => r.token),
    ...db.prepare('SELECT nonce FROM asks WHERE nonce IS NOT NULL').all().map(r => r.nonce),
    kvGet(db, 'dash:token'),
  ].filter(s => s && s.length >= 8);
  return (v) => {
    if (typeof v !== 'string') return v;
    let out = v;
    for (const s of secrets) if (out.includes(s)) out = out.replaceAll(s, '•••');
    return out;
  };
}

/**
 * The `hauptling satellite join` line for "Add host": the hub URL is the address the browser used (the
 * `tailscale serve` name) unless that is loopback, which a satellite can't reach; then a placeholder.
 */
export function joinLine(headers, tok) {
  const name = String(headers['x-forwarded-host'] || headers.host || '').split(',')[0].trim();
  const bare = name.replace(/:\d+$/, '');
  const ok = /^[a-z0-9.-]+(:\d{1,5})?$/i.test(name) && !/^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0)$/i.test(bare);
  const proto = String(headers['x-forwarded-proto'] || '').split(',')[0].trim() || (bare.endsWith('.ts.net') ? 'https' : 'http');
  const hubUrl = ok ? `${proto === 'https' ? 'https' : 'http'}://${name}` : null;
  return { hubUrl, line: `hauptling satellite join ${hubUrl || '<hub-url>'} ${tok}` };
}

/**
 * `hub`: on the hub, its satellites (src/hub.mjs), for the Hosts panel and the relayed terminal, diff and timeline.
 * `termSpawn`: starts a terminal channel's process (tests pass a fake tmux).
 */
export function createDashboard({ db, dbPath, core, host, hub = null, local = null, hostStats = null, updater = null, sessions = null, hostTmux, log = () => {}, slotDir = () => { throw new Error('no slots'); }, signinSlot = (slot) => slot, logins = () => [], report = {}, now = Date.now, termSpawn, workerInputEnabled = () => hostSettings({ warn: log }).get().workerTerminalInput, publicUrl = core?.publicUrl || 'http://127.0.0.1:47800', tailnet = null }) {
  const terms = createTerminals({ db, host, slotDir, signinSlot, log, hostTmux, listDelegators: async () => (sessions ? sessions.list() : []), rpc: hub ? (name, op, args) => hub.rpc(name, op, args) : null, hold: core.holdSignin, spawn: termSpawn, workerInputEnabled });
  const localAdmin = createLocalAdmin({ local, log });
  const satellites = () => db.prepare('SELECT name, online, lost_at, paused FROM hosts ORDER BY name').all();
  /** Each joined satellite's effective role by name (`satellite.list`); the hub's role is not reported to the dashboard. */
  const roleMap = () => core.call('host.roles').then(list => Object.fromEntries(list.map(x => [x.name, x.role ?? null])), () => ({}));
  const offline = (e) => /is offline/.test(e.message);
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const agentRow = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  async function mergeFromDashboard(body) {
    try { return await core.call('merge', body); }
    catch (e) {
      if (!e.prConflict) throw e;
      const { agent, base, pr } = e.prConflict;
      const running = db.prepare(`SELECT 1 FROM agents WHERE role = 'rebaser' AND depends_on = ? AND ${A.sql.working()} LIMIT 1`).get(agent);
      return { message: `PR #${pr} conflicts with ${base}; ${running ? 'a rebase is running' : 'rebase requested'}` };
    }
  }
  /** Scrubbed title and body for "Report an issue"; preview and send both come through here, so the preview is exactly what is sent. */
  async function reportBody(b) {
    const secrets = [...(report.secrets?.() || []), ...db.prepare('SELECT token FROM agents').all().map(r => r.token),
      ...db.prepare('SELECT nonce FROM asks WHERE nonce IS NOT NULL').all().map(r => r.nonce), kvGet(db, 'dash:token')];
    const include = b.include !== false;
    const facts = include ? await (report.facts || brokerFacts)(report.logPath) : {};
    const clean = (t) => scrubText(t, secrets);
    const client = b.client && typeof b.client === 'object' ? b.client : {};
    const repo = issueRepo(report.config?.(), await (report.origin || originUrl)());
    return {
      repo,
      title: clean(String(b.title || '').slice(0, 256)),
      body: clean(buildBody({ description: String(b.description || '').slice(0, 20000), include, client, facts })),
    };
  }
  const pub = ({ token: _t, brief: _b, ...a }) => a;

  // ---------- board snapshot ----------
  let gpuCache = { at: 0, value: null };
  async function gpu() {
    if (Date.now() - gpuCache.at > 10e3) gpuCache = { at: Date.now(), value: await core.call('gpu.status').catch(() => null) };
    return gpuCache.value;
  }
  const DASH_URL_TTL_MS = 60e3;
  let dashUrlCache = { at: -Infinity, value: null, pending: null };
  /**
   * The dashboard's remote URL (the `tailscale serve` HTTPS URL proxying to this broker, matching
   * `hauptling dashboard`), or the broker's loopback `publicUrl` when none exists. Cached for 60 s; never carries
   * the dashboard token.
   */
  async function dashboardUrl() {
    if (!tailnet) return publicUrl;
    if (now() - dashUrlCache.at < DASH_URL_TTL_MS) return dashUrlCache.value || publicUrl;
    if (!dashUrlCache.pending) {
      let port = 80;
      try { const u = new URL(publicUrl); port = Number(u.port || (u.protocol === 'https:' ? 443 : 80)); } catch {}
      dashUrlCache.pending = Promise.resolve().then(() => tailnet(port)).then(v => (typeof v === 'string' && v ? v : null), () => null).then((v) => {
        dashUrlCache = { at: now(), value: v, pending: null };
        return v;
      });
    }
    const v = await dashUrlCache.pending;
    return v || publicUrl;
  }

  // Host name and load: CPU % since the previous sample (summed over cores), memory % in use, GPU utilization %.
  // Sampled every 5 s from the first dashboard visit on; the last 10 min feed the header's graphs.
  const cpuTimes = () => cpus().reduce((t, c) => { const v = c.times; t.idle += v.idle; t.all += v.user + v.nice + v.sys + v.idle + v.irq; return t; }, { idle: 0, all: 0 });
  let cpuPrev = cpuTimes();
  const HIST = 120;
  const hist = { cpu: [], mem: [], gpu: [] };
  async function hostLoad() {
    const s = hostStats?.latest('hub');
    if (s) return { name: hostname(), cpu: s.cpu ?? null, mem: s.mem ?? null, gpu: s.gpu?.util ?? null };
    const now = cpuTimes();
    const all = now.all - cpuPrev.all;
    const cpu = all > 0 ? Math.round(100 * (1 - (now.idle - cpuPrev.idle) / all)) : null;
    cpuPrev = now;
    const gpu = await host.gpuUtil?.().catch(() => null) ?? null;
    return { name: hostname(), cpu, mem: Math.round(100 * (1 - freemem() / totalmem())), gpu };
  }
  /** The host info panel (PRD "Host info"): this host's load, disks and GPU, the broker, and what work costs per repo. */
  const startedAt = Date.now();
  /** The commit this broker runs, read once. */
  const version = (() => { try { return gitSync('git', ['-C', rootUrl(new URL('..', import.meta.url)), 'log', '-1', '--format=%h %cs'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } })();
  let lastLoad = null;
  const PROBE_DEADLINE_MS = 150;
  const IMAGE_TAG_TTL_MS = 60e3;
  const TIMEOUT = Symbol('timeout');
  const probeState = new Map();
  const imageState = { has: false, at: 0, value: null, running: false };
  /**
   * Computes `host.imageTag()` off the request path and reuses its answer for 60 s: it walks (and, after a
   * change, hashes) the checkout, too slow for the reply. Cold callers get `null`
   * with `pending: true` and schedule one deferred computation after replying; stale callers get the previous
   * tag immediately and refresh in the background.
   */
  function deferredImageTag() {
    if (typeof host.imageTag !== 'function') return { value: null, pending: false };
    const stale = !imageState.has || now() - imageState.at >= IMAGE_TAG_TTL_MS;
    if (stale && !imageState.running) {
      imageState.running = true;
      const t = setImmediate(() => {
        Promise.resolve().then(() => host.imageTag()).then(v => v ?? null, () => null).then((v) => {
          imageState.value = v;
          imageState.has = true;
          imageState.at = now();
          imageState.running = false;
        });
      });
      t.unref?.();
    }
    return { value: imageState.has ? imageState.value : null, pending: !imageState.has };
  }
  async function hostInfo() {
    const sys = host.sysInfo?.() || {};
    let pending = false;
    // Each probe on its own with a short deadline: one that fails, hangs or is still warming up leaves
    // its part out (and marks the reply pending) instead of blocking the panel.
    const probe = async (key, f) => {
      let s = probeState.get(key);
      if (!s) { s = { running: null, arrived: null }; probeState.set(key, s); }
      if (s.arrived) { const { v } = s.arrived; s.arrived = null; return v; }
      let p = s.running;
      const started = !p;
      if (!p) p = Promise.resolve().then(f).then(v => v ?? null, () => null);
      const v = await new Promise((resolve) => {
        const t = setTimeout(() => resolve(TIMEOUT), PROBE_DEADLINE_MS);
        p.then((r) => { clearTimeout(t); resolve(r); });
      });
      if (v !== TIMEOUT) {
        if (!started) { s.running = null; s.arrived = null; }
        return v;
      }
      pending = true;
      if (started) {
        s.running = p;
        p.then((r) => { if (s.running === p) { s.running = null; s.arrived = { v: r }; } });
      }
      return null;
    };
    const [gpu, containers, egress, dockerDisk, wsl, waits, log] = await Promise.all([
      probe('gpu', () => host.gpuInfo?.()),
      probe('containers', () => host.containerStats?.()),
      probe('egress', () => host.egressState?.()),
      probe('dockerDisk', () => host.dockerDisk?.()),
      probe('wsl', () => host.wslMemory?.()),
      probe('waits', () => core.tests?.waits()),
      probe('log', () => host.logTail?.(20)),
    ]);
    const img = deferredImageTag();
    if (img.pending) pending = true;
    return {
      pending,
      containers, egress, dockerDisk, wsl, waits, log,
      name: hostname(), ...sys, cpu: lastLoad?.cpu ?? null, gpu,
      broker: { pid: process.pid, uptime_s: Math.round((Date.now() - startedAt) / 1000), node: process.versions.node, version, image: img.value },
      ...(core.hostCounts?.() || { workers: { running: 0, max: 0, slots: 0, queued: 0 }, tests: { running: 0, queued: 0 } }),
      scale: core.tests?.scale() ?? null, repos: core.repoCosts?.() ?? [],
    };
  }
  let sampler = null;
  let lastHost = '';
  async function sample() {
    const l = await hostLoad();
    lastLoad = l;
    for (const k of Object.keys(hist)) { hist[k].push(l[k]); if (hist[k].length > HIST) hist[k].shift(); }
    lastHost = JSON.stringify({ ...l, every_s: 5, hist });
    for (const res of clients) res.write(`event: host\ndata: ${lastHost}\n\n`);
  }
  function startSampler() {
    if (sampler) return;
    sampler = setInterval(() => sample().catch(e => log(`host sample: ${e.message}`)), 5000);
    sampler.unref?.();
    sample().catch(() => {});
  }

  /** The test queue's read-only views over `tests` (src/test-queue.mjs). */
  const queue = testViews(db);
  /** Live fields for a running job: progress (step, latest line, results so far) and the typical run time. */
  const live = (t) => ({ claimed_at: t.claimed_at, progress: core.tests?.progress(t.id, t.claimed_at) ?? null, expect_s: queue.expectedSecs(t.repo, t.gpu, t.selector, t.on_host) });

  /** CPU test queue for the header: running jobs and queued ids in line order (GPU jobs are in gpu.status; host jobs apart). */
  function testQueue() {
    const cpu = queue.cpu();
    const running = cpu.running.map(({ attempt, retry_note, ...r }) => ({ ...r, ...live({ ...r, gpu: 0 }), retry: retryLabel({ state: 'running', attempt, retry_note }) }));
    const queuedRows = cpu.queued;
    const retrying = queuedRows.filter(r => r.attempt > 1).map(({ attempt, retry_note, ...r }) => ({ ...r, retry: retryLabel({ state: 'queued', attempt, retry_note }) }));
    const scale = core.tests?.scale() ?? { cpuLimit: 3, scaling: false };
    return { running, queued: queuedRows.length, retrying, limit: scale.cpuLimit, auto: scale.scaling, line: queuedRows.map(r => r.id) };
  }

  async function snapshot() {
    const tq = testQueue();
    const { gpu: gpuLine, host: hostLine } = queue.lines();
    /** A test row as the card shows it (`host` marks a host job). */
    const testOf = (t) => {
      if (!t) return null;
      const r = t.report ? JSON.parse(t.report) : null;
      return { id: t.id, state: t.state, gpu: Boolean(t.gpu), ...(t.on_host ? { host: true } : {}), purpose: t.purpose, status: r?.status || null, passed: r?.passed ?? null, failed: r?.failed ?? null, blocked: r?.blocked || null, at: t.done_at || t.created_at,
        timing: r?.reused ? `not run again: ${r.reused} passed on this commit` : timingText(testTiming(t, r)) || null,
        position: t.state === 'queued' ? ((t.on_host ? hostLine : t.gpu ? gpuLine : tq.line).indexOf(t.id) + 1 || null) : null, retry: retryLabel(t),
        ...(t.state === 'running' ? live(t) : {}) };
    };
    const since = new Date(Date.now() - 24 * 3600e3).toISOString();
    const plans = core.planPanel ? core.planPanel() : [];
    // Goals (PRD "Software Factory" part 4): live ones, and those that ended in the last 24 h (the board's Recent).
    const goals = core.goalPanel ? core.goalPanel() : [];
    const planAgents = new Set();
    for (const plan of plans) for (const task of plan.tasks) {
      for (const id of [task.agent, task.testWriter, task.review?.reviewer, task.map?.followup?.agent]) if (id) planAgents.add(id);
      for (const batch of task.map?.batches || []) if (batch.agent) planAgents.add(batch.agent);
    }
    for (const goal of goals) for (const task of goal.tasks || []) {
      for (const id of [task.agent, task.review?.reviewer]) if (id) planAgents.add(id);
    }
    const rows = db.prepare(`
      SELECT * FROM agents
      WHERE NOT ${A.sql.ended()} OR updated_at >= ?
        OR id IN (SELECT value FROM json_each(?))
      ORDER BY created_at
    `).all(since, JSON.stringify([...planAgents]));
    // With satellites: agents on a host that is offline (or lost) say so instead of their last state.
    const sats = satellites();
    const down = new Map(sats.filter(h => !h.online).map(h => [h.name, h.lost_at ? 'lost' : 'offline']));
    // Place in the delegator's queue (hub only: satellites' queues aren't reordered).
    const places = new Map(), counts = new Map();
    for (const q of db.prepare(`SELECT id, delegator FROM agents WHERE host = 'hub' AND ${A.sql.inQueue()} ORDER BY ${A.sql.queueOrder()}`).all()) {
      counts.set(q.delegator, (counts.get(q.delegator) || 0) + 1);
      places.set(q.id, counts.get(q.delegator));
    }
    const latestAsk = db.prepare('SELECT id, question, choices, at FROM asks WHERE agent = ? AND answered_at IS NULL ORDER BY id DESC LIMIT 1');
    const oldAliases = db.prepare('SELECT old FROM aliases WHERE new = ?');
    const agentStatus = db.prepare('SELECT text FROM status WHERE identity = ?');
    const reviewVerdict = db.prepare('SELECT verdict FROM reviews WHERE agent = ? AND reviewer = ? ORDER BY id DESC LIMIT 1');
    const rebasers = new Map();
    for (const row of rows) {
      if (row.role === 'rebaser' && A.working(row)) rebasers.set(row.depends_on, row.id);
    }
    const buildAgents = () => rows.map(a => {
      // The latest container job, and the agent's latest host job beside it when it is newer or for the same sha.
      const { container: t, host: ht } = queue.latest(a.id);
      const hostTest = ht && (!t || ht.rowid > t.rowid || ht.sha === t.sha) ? ht : null;
      const ask = latestAsk.get(a.id);
      return {
        ...pub(a),
        queue: places.get(a.id) ?? null,
        aliases: oldAliases.all(a.id).map(r => r.old),
        ended: A.ended(a),
        shown: A.shown(a), // the state to show: the lifecycle, or paused/parked
        is: A.flags(a), // computed checks (live, ended, held, paused, parked, …): the browser keeps no state lists
        rank: A.rank(a), // where its card sorts
        ...(A.ended(a) && a.updated_at < since ? { plan_only: true } : {}),
        usage: a.usage ? JSON.parse(a.usage) : null,
        stuck: a.stuck ? JSON.parse(a.stuck) : null, // open [stuck] causes (PRD "No stuck agents, part 2")
        spend: a.usage_start != null && core.spend ? core.spend(a) : null,
        points5h: a.points_5h ?? null, pointsWeek: a.points_week ?? null,
        headroom: core.headroomNote?.(a) ?? null,
        reset_wait: core.resetWaitInfo?.(a) ?? null,
        blocker: core.blockerNote?.(a) ?? null,
        waits_on: core.planWaits?.(a) ?? null, // a plan task's open dependencies (PRD "Software Factory" part 2)
        map: a.plan ? core.mapPanel?.(a) ?? null : null, // a map task's progress, digest and ledger (part 5)
        status: agentStatus.get(a.id)?.text || null,
        ...(a.role === 'review' && A.reported(a) ? { review_verdict: reviewVerdict.get(a.depends_on, a.id)?.verdict ?? null } : {}),
        rebaser: rebasers.get(a.id) ?? null,
        test: testOf(t) || testOf(hostTest),
        host_test: t && hostTest ? testOf(hostTest) : null,
        ask: ask ? { id: ask.id, question: ask.question, choices: JSON.parse(ask.choices), at: ask.at } : null,
        ...(down.has(a.host) && A.live(a) ? { host_state: down.get(a.host) } : {}),
      };
    // `state` is the one to show (paused, parked or the lifecycle; the Claude mod's pause key reads it), `lifecycle` the
    // row's own: headline() reads the row's checks, so it runs before.
    }).map(a => ({ ...a, headline: headline(a), state: A.shown(a), lifecycle: a.state }));
    const agents = core.dashboardSnapshot ? core.dashboardSnapshot(buildAgents) : buildAgents();
    // Delegator CLIs in the host tmux: `session` on the delegator paired with one; unpaired ones (still starting,
    // or their delegator ended) as `sessions`.
    const onTmux = sessions ? await sessions.list().catch(() => []) : [];
    const bySid = new Map(onTmux.map(x => [x.sid, x]));
    const delegators = db.prepare(`
      SELECT id, repo, cli, gate, automerge, review, review_order, fix_rounds, rules, kind, created_at, handoff IS NOT NULL AS handoff_waiting, tmux, max_agents, auto_max_agents
      FROM delegators WHERE active = 1 ORDER BY created_at
    `).all().map(({ tmux, ...d }) => ({ ...d, effective_max_agents: d.auto_max_agents ? 3 * (1 + db.prepare('SELECT COUNT(*) n FROM hosts WHERE key_hash IS NOT NULL').get().n) : d.max_agents, gate: Boolean(d.gate), automerge: Boolean(d.automerge), review: Boolean(d.review), rules: d.rules !== 0, handoff_waiting: Boolean(d.handoff_waiting), session: (tmux && bySid.get(tmux)) || null }));
    if (agents.some(a => a.delegator === 'improve' && !a.ended)) {
      delegators.push({ id: 'improve', repo: 'Improve', kind: 'improve', session: null });
    }
    const paired = new Set(delegators.map(d => d.session?.sid).filter(Boolean));
    const loose = onTmux.filter(x => !paired.has(x.sid));
    const { line: _l, ...tests } = tq;
    const g = await gpu();
    // GPU status is cached for 10 s; the running job's progress is read fresh.
    const gpuNow = g?.running ? { ...g, running: g.running.map(r => { const t = queue.row(r.id); return { ...r, ...live({ ...r, repo: t?.repo, selector: t?.selector, gpu: 1 }) }; }) } : g;
    const update = updater?.available();
    const dashboard_url = await dashboardUrl();
    // Local-down state for the banner: all worker endpoints are down/paused.
    let localDown = null;
    if (local) {
      try {
        const eps = local.list()?.endpoints || [];
        const allDown = eps.length > 0 && eps.every(e => e.paused || e.up === false);
        if (allDown) {
          localDown = eps.filter(e => e.paused || e.up === false).map(e => ({ name: e.name, paused: Boolean(e.paused), down: e.up === false }));
        }
      } catch {
        // ignore
      }
    }
    const roles = await roleMap();
    return { agents, delegators, goals, plans, sessions: loose, gpu: gpuNow, tests, blocked: agents.filter(a => A.blocked(a)).length, dashboard_url,
      ...(update ? { update } : {}),
      ...(sats.length ? { hosts: [{ name: 'hub', online: true, lost: false, paused: false, role: roles.hub ?? null, stats: summarizeSample(hostStats?.latest('hub')) }, ...sats.map(h => ({ name: h.name, online: Boolean(h.online), lost: Boolean(h.lost_at), paused: Boolean(h.paused), role: roles[h.name] ?? null, stats: summarizeSample(hostStats?.latest(h.name)) }))] } : {}),
      ...(localDown ? { localDown } : {}),
    };
  }

  // One ticker for all open streams; it only runs while someone is watching.
  const clients = new Set();
  // This broker process and the page it serves, told to every new stream.
  const hello = JSON.stringify({ boot: randomUUID(), assets: assetHash() });
  updater?.onChange((s) => { for (const res of clients) res.write(`event: update\ndata: ${JSON.stringify(s)}\n\n`); });
  let last = '';
  let timer = null;
  async function tick() {
    try {
      const body = JSON.stringify(await snapshot());
      if (body !== last) { last = body; for (const res of clients) res.write(`event: board\ndata: ${body}\n\n`); }
      else for (const res of clients) res.write(': ping\n\n');
    } catch (e) { log(`dashboard tick: ${e.message}`); }
  }
  function stream(req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    res.write(`event: hello\ndata: ${hello}\n\n`);
    clients.add(res);
    const progress = updater?.status();
    if (progress) res.write(`event: update\ndata: ${JSON.stringify(progress)}\n\n`);
    if (last) res.write(`event: board\ndata: ${last}\n\n`);
    if (lastHost) res.write(`event: host\ndata: ${lastHost}\n\n`);
    startSampler();
    if (!timer) { timer = setInterval(tick, 2000); timer.unref?.(); tick(); }
    req.on('close', () => { clients.delete(res); if (!clients.size) { clearInterval(timer); timer = null; last = ''; } });
  }

  // ---------- agent detail ----------
  async function diff(a) {
    if (a.host && a.host !== 'hub') {
      if (!hub) return { stat: '', files: [], note: `Runs on ${a.host}; its clone is there` };
      if (noClone(a)) return { stat: '', files: [], note: `No clone (${A.shown(a)})` };
      try { return await hub.rpc(a.host, 'diff', { agent: a.id }); }
      catch (e) { return { stat: '', files: [], note: offline(e) ? `${a.host} is offline; the diff is on that host` : e.message }; }
    }
    if (!a.dir || !a.slot || noClone(a)) return { stat: '', files: [], note: `No clone (${A.shown(a)})` };
    const { base, stat, patch, untracked } = await core.clone.changes(a);
    const files = [];
    for (const chunk of patch.split(/^(?=diff --git )/m).filter(Boolean)) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
      files.push({ path: m ? m[2] : '?', patch: chunk.length > 200e3 ? `${chunk.slice(0, 200e3)}\n… (truncated)` : chunk });
      if (files.length >= 200) break;
    }
    return { base: base.slice(0, 12), stat, files, untracked: untracked.slice(0, 100) };
  }

  function timeline(a) {
    const mask = masker(db);
    const items = [
      ...db.prepare('SELECT kind, text, at FROM events WHERE agent = ?').all(a.id).map(e => ({ at: e.at, kind: `event:${e.kind}`, text: e.text })),
      ...db.prepare('SELECT sender, recipient, text, at FROM mail WHERE recipient = ? OR sender = ?').all(a.id, a.id).map(m => ({ at: m.at, kind: 'mail', text: `${m.sender} → ${m.recipient}: ${m.text}` })),
      ...db.prepare('SELECT question, answer, at, answered_at FROM asks WHERE agent = ?').all(a.id).flatMap(q => [
        { at: q.at, kind: 'ask', text: q.question },
        ...(q.answered_at ? [{ at: q.answered_at, kind: 'answer', text: q.answer }] : []),
      ]),
      // Review verdicts (PRD "Software Factory"), on the implementer's and the reviewer's timeline.
      ...db.prepare('SELECT * FROM reviews WHERE agent = ? OR reviewer = ?').all(a.id, a.id).map(r => {
        const found = JSON.parse(r.findings || '[]').map(f => `[${f.severity}] ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} ` : ''}${f.text}`);
        return { at: r.at, kind: 'review', text: `round ${r.round} on ${r.sha.slice(0, 8)} by ${r.reviewer}: ${r.verdict === 'approve' ? 'approved' : 'changes requested'}${r.summary ? ` — ${r.summary}` : ''}${found.length ? `\n${found.join('\n')}` : ''}` };
      }),
      ...queue.ofAgent(a.id).map(t => {
        const r = t.report ? JSON.parse(t.report) : null;
        return { at: t.created_at, kind: t.gpu ? 'test:gpu' : 'test', text: `${t.id}${t.on_host ? ' host' : ''} ${t.purpose} ${r ? `${r.status}: ${r.passed} passed, ${r.failed} failed${r.notes ? ` — ${r.notes}` : ''}` : t.state}`, test: t.id };
      }),
    ].map(i => ({ ...i, text: mask(i.text) }));
    return { items: items.sort((x, y) => (x.at < y.at ? 1 : -1)).slice(0, 500), report: a.report, brief: a.brief };
  }

  /** The Events pane: for a satellite agent, the hub's timeline plus the mail its host holds (not twice). */
  async function events(a) {
    const t = timeline(a);
    if (!a.host || a.host === 'hub' || !hub) return t;
    let theirs;
    try { theirs = (await hub.rpc(a.host, 'timeline', { agent: a.id }))?.items || []; }
    catch (e) { return { ...t, note: offline(e) ? `${a.host} is offline: mail kept on that host is not shown` : e.message }; }
    const mask = masker(db);
    const known = new Set(t.items.map(i => `${i.kind}\n${i.text}`));
    const more = theirs.filter(i => i && typeof i.text === 'string' && !known.has(`${i.kind}\n${mask(i.text)}`))
      .map(i => ({ at: String(i.at), kind: String(i.kind).slice(0, 20), text: mask(i.text.slice(0, 4000)), host: a.host }));
    return { ...t, items: [...t.items, ...more].sort((x, y) => (x.at < y.at ? 1 : -1)).slice(0, 500) };
  }

  /**
   * On a satellite: the hub's `rpc`s for one of this host's agents (terminal, diff, timeline). Never a login
   * session or another sid: only agent rows this broker has.
   */
  async function remote(op, { agent, since = null, sinceHistory = null, keys, size = null } = {}) {
    const a = typeof agent === 'string' && agentRow(agent);
    if (!a) throw new Error(`No agent ${agent} on this host`);
    if (op === 'term.screen') {
      const s = await terms.screen(a.id);
      const sha = (t) => createHash('sha1').update(t).digest('hex');
      const history = typeof s.history === 'string' ? s.history.slice(-HISTORY_MAX) : null;
      const historyHash = history === null ? null : sha(history);
      const hist = history !== null && historyHash !== sinceHistory ? { history, historyHash } : {};
      if (s.text == null) return { text: null, alive: s.alive, ...hist };
      const text = s.text.slice(0, SCREEN_MAX);
      const hash = sha(text);
      return hash === since ? { same: true, alive: s.alive, ...hist } : { text, hash, alive: s.alive, ...hist };
    }
    if (op === 'term.keys') return terms.relayKeys(a.id, keys);
    if (op === 'term.resize') return terms.relayResize(a.id, size);
    if (op === 'diff') {
      const d = await diff(a);
      let size = (d.stat?.length || 0) + 1000;
      const files = [];
      for (const f of d.files || []) { size += f.patch.length + f.path.length + 50; if (size > DIFF_MAX) break; files.push(f); }
      return files.length < (d.files?.length || 0) ? { ...d, files, truncated: `${d.files.length - files.length} more files not shown (too big to relay)` } : d;
    }
    if (op === 'timeline') return { items: timeline(a).items.filter(i => i.kind === 'mail') };
    throw new Error(`Unknown rpc ${op}`);
  }

  function history(q = '') {
    const like = `%${q}%`;
    return db.prepare(`SELECT * FROM agents WHERE ${A.sql.ended()}
      AND (id LIKE ? OR title LIKE ? OR repo LIKE ? OR branch LIKE ? OR IFNULL(report, '') LIKE ?) ORDER BY updated_at DESC LIMIT 200`).all(like, like, like, like, like)
      .map(a => ({ ...pub(a), headline: headline(a), shown: A.shown(a), is: A.flags(a), state: A.shown(a), lifecycle: a.state }));
  }

  // ---------- improve: the self-improvement loop (PRD "Self-improvement loop", part C) ----------
  /** The proposals (every state) and what happened to the loop's workers lately, which no delegator CLI reads. */
  function improvePanel() {
    const mask = masker(db);
    const events = db.prepare('SELECT agent, kind, text, at FROM events WHERE delegator = ? ORDER BY id DESC LIMIT 50').all(judge.DELEGATOR);
    return { proposals: judge.listProposals(db, { state: 'all' }), triage: triage.quality(db), events: events.map(e => ({ ...e, text: mask(e.text) })) };
  }
  /** A proposal with its evidence; `known`: the agent has a row to open (delegators and hosts' agents don't). */
  async function improveProposal(id) {
    const p = judge.showProposal(db, id);
    const known = (a) => Boolean(a && agentRow(a));
    const worker_models = await core.call('improve.models');
    return { ...p, worker_models, worker_known: known(p.worker), evidence: p.evidence.map(e => ({ ...e, known: known(e.agent) })) };
  }
  const improveTrends = (q) => trends(db, { role: q.role, model: q.model, repo: q.repo, judge: q.judge, days: q.days, hauptlingRepo: judge.settings(db).repo });

  // ---------- usage: vendors panel + spend ----------
  const VENDOR_LIST = ['claude', 'codex', 'agy'];
  async function usage() {
    await core.refreshUsage?.().catch(() => {});
    const slotNames = await core.call('slots.get');
    const all = logins(slotNames, VENDOR_LIST);
    const signedIn = new Map(all.map(l => [`${l.slot}:${l.vendor}`, l.ok]));
    const keyOf = new Map(all.filter(l => l.key).map(l => [l.vendor, l.key]));
    // A slot runs one worker per vendor: key by both, or a codex worker would hide the claude one on the same slot.
    const busy = new Map(db.prepare(`SELECT slot, id, vendor FROM agents WHERE slot IS NOT NULL AND host = 'hub' AND ${A.sql.active()}`).all().map(r => [`${r.slot}:${r.vendor}`, r.id]));
    const summary = core.usageSummary?.();
    const bySummary = new Map((summary?.vendors || []).map(v => [v.vendor, v]));
    const vendors = VENDOR_LIST.map(vendor => {
      const sv = bySummary.get(vendor);
      return {
        vendor,
        vendorPrefer: sv?.vendorPrefer ?? null,
        enabled: !core.vendorOff(vendor), // off: no new workers (PRD "Disabling a vendor")
        plan: sv?.plan || null,
        reserve: sv?.reserve ?? null,
        waiting: sv?.waiting ?? 0,
        unused: sv?.unused || [],
        pools: sv?.pools || [],
        key: keyOf.get(vendor) || null,
        budget: core.budgetState?.(vendor) || null, // API first, then the plan: { usd, spent, stop_at, until, … }
        up_to: core.ceiling?.(vendor) || null, // the key pays for models up to this tier: { tier, name }
        out_of_credit: core.keyOut?.(vendor) || null, // the API refused the key: { at, until }
        limits: sv?.limits || [],
        refresh: core.lastRefresh?.(vendor) || null, // the Refresh button's last result: { status, note, at }
        // One row per sign-in (PRD "Shared sign-ins"): the slot that holds it, busy while any slot using it runs a worker.
        signins: { count: Math.min(host.signins?.(vendor) ?? slotNames.length, slotNames.length), max: slotNames.length, adjustable: Boolean(host.setSignins) },
        slots: [...new Set(slotNames.map(s => signinSlot(s, vendor)))].map(slot => ({
          slot,
          serves: slotNames.filter(s => signinSlot(s, vendor) === slot),
          signed_in: Boolean(signedIn.get(`${slot}:${vendor}`)),
          busy: slotNames.filter(s => signinSlot(s, vendor) === slot).map(s => busy.get(`${s}:${vendor}`)).find(Boolean) || null,
          login: `hauptling login ${slot} ${vendor}`,
        })),
      };
    });
    const sats = hub && satellites().length ? hub.list() : [];
    const roles = await roleMap();
    // Vendor `local` (pi workers, PRD "Local models" phase 2): its own card, not a paid vendor (no sign-ins or windows).
    const chips = local?.chips() || [];
    const localVendor = chips.length || core.vendorOff('local') ? { vendor: 'local', enabled: !core.vendorOff('local'), endpoints: chips } : null;
    return { vendors, local: chips, decisions: local?.decisionChips?.() || [], localVendor, localEndpoints: local ? local.list().endpoints : null, spend: spend(), messages: messageSizeStats(db), prefer: await core.call('models.prefer'), ...(sats.length ? { hosts: hostsPanel(sats, roles), hub_stats: summarizeSample(hostStats?.latest('hub')) } : {}) };
  }

  /** The Hosts panel: each satellite's link state, sign-ins, free slots, GPU and live workers against its cap. */
  function hostsPanel(sats, roles = {}) {
    const live = db.prepare(`SELECT COUNT(*) n FROM agents WHERE host = ? AND slot IS NOT NULL AND ${A.sql.active()}`);
    return sats.map(h => {
      const c = h.capabilities || {};
      return {
        name: h.name, online: h.online, revoked: h.revoked, lost: h.lost, paused: Boolean(h.paused), lastSeen: h.lastSeen, offlineSince: h.offlineSince, joinedAt: h.joinedAt,
        role: roles[h.name] ?? null, pin: h.rolePin ?? null, stats: summarizeSample(hostStats?.latest(h.name)),
        vendors: c.vendors && typeof c.vendors === 'object' ? c.vendors : {}, free: c.free && typeof c.free === 'object' ? c.free : {},
        gpu: c.gpu ?? null, maxWorkers: c.maxWorkers ?? null, workers: live.get(h.name).n, pendingCommands: h.pendingCommands,
        version: h.version ?? null,
        revoke: `hauptling satellite revoke ${h.name}`,
      };
    });
  }

  /** Totals of agents' (final) usage per day, vendor and repo; API-equivalent where vendors don't report cost. */
  function spend(days = 30) {
    const since = new Date(Date.now() - days * 86400e3).toISOString();
    const rows = db.prepare('SELECT id, vendor, repo, created_at, usage FROM agents WHERE usage IS NOT NULL AND created_at >= ?').all(since);
    const add = (map, key, u) => {
      const t = map.get(key) || { key, agents: 0, cost_usd: 0, unknown: 0, estimated: 0, tokens_in: 0, tokens_out: 0 };
      t.agents++;
      if (u.cost_usd == null) t.unknown++; else { t.cost_usd += u.cost_usd; if (u.cost_estimated) t.estimated++; }
      t.tokens_in += u.tokens_in || 0;
      t.tokens_out += u.tokens_out || 0;
      map.set(key, t);
    };
    const byDay = new Map(); const byVendor = new Map(); const byRepo = new Map(); const total = new Map();
    for (const r of rows) {
      const u = JSON.parse(r.usage);
      add(byDay, r.created_at.slice(0, 10), u); add(byVendor, r.vendor, u); add(byRepo, r.repo, u); add(total, 'all', u);
    }
    const list = (m) => [...m.values()].map(t => ({ ...t, cost_usd: Math.round(t.cost_usd * 100) / 100 }));
    return { days, total: list(total)[0] || null, byDay: list(byDay).sort((a, b) => (a.key < b.key ? 1 : -1)), byVendor: list(byVendor), byRepo: list(byRepo).sort((a, b) => b.cost_usd - a.cost_usd) };
  }

  const mustSessions = () => { if (!sessions) throw new Error('This broker runs no delegator sessions'); return sessions; };

  // ---------- web terminal ----------
  /**
   * SSE: this stream's `viewer` id (for `size`), a frame whenever the screen changes, the input state, and `end`.
   * A local session's frames are pushed: its channel says when the pane changed (at most 30×/s), with a 1 s poll
   * as the safety net; without a channel the screen is polled ~5×/s as before.
   *
   * A satellite agent's screen comes over the link (`term.screen` with the last hash, so an unchanged screen costs
   * a few bytes), one request at a time, at most RELAY_MAX bytes per stream; polling stops when the browser closes.
   */
  function termStream(req, res, sid) {
    const first = terms.resolve(sid);
    const remote = first.kind === 'remote';
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    let lastText = null; let lastHash = null; let lastHistory = null; let lastHistoryHash = null; let lastInput = ''; let closed = false; let busy = false; let again = false; let errors = 0; let relayed = 0; let away = false; let readAt = 0;
    const send = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
    const viewer = randomUUID();
    terms.join(sid, viewer, () => step(true));
    send('viewer', { id: viewer });
    const step = async (change = false) => {
      if (closed) return;
      terms.sync(sid);
      if (busy) { again ||= change; return; } // a change while reading: read once more after this one
      again = false; readAt = Date.now();
      if (remote && res.writableLength > 1 << 20) return; // the browser is behind: skip, the next frame replaces this one
      busy = true;
      try {
        const s = await terms.screen(sid, lastHash, lastHistoryHash);
        if (closed) return;
        errors = 0;
        if (away) { away = false; send('note', { text: '' }); }
        if (s.text !== null && s.text !== lastText) {
          lastText = s.text; lastHash = s.hash ?? null;
          send('frame', { text: s.text });
          if (remote && (relayed += Buffer.byteLength(s.text)) > RELAY_MAX) { send('end', { reason: `relay limit reached (${RELAY_MAX >> 20} MB); reopen the terminal` }); stop(); return; }
        }
        if (typeof s.history === 'string' && s.history !== lastHistory) {
          lastHistory = s.history; lastHistoryHash = s.historyHash ?? null;
          send('history', { text: s.history });
          if (remote) relayed += Buffer.byteLength(s.history);
        }
        const inp = JSON.stringify(terms.inputState(sid));
        if (inp !== lastInput) { lastInput = inp; send('input', JSON.parse(inp)); }
        if (!s.alive) {
          if (sid.startsWith('login-')) {
            await terms.stopLogin(sid);
            const m = /^login-(.+)-(claude|codex|agy)$/.exec(sid);
            send('end', { reason: 'sign-in finished', signed_in: Boolean(logins([m[1]], [m[2]])[0]?.ok) });
          } else send('end', { reason: first.kind === 'delegator' ? (s.gone ? 'session closed' : 'CLI exited') : 'session exited' });
          stop();
        }
      } catch (e) {
        if (closed) return;
        if (remote && offline(e)) { if (!away) { away = true; send('note', { text: `${first.host} is offline; waiting for it to reconnect` }); } return; }
        if (++errors >= 5) { send('end', { reason: e.message }); stop(); }
      } finally {
        busy = false;
        if (again && !closed) step(true);
      }
    };
    const poll = () => {
      if (!remote && terms.pushing(sid) && Date.now() - readAt < TERM_SAFETY_MS) { terms.sync(sid); return; }
      step();
    };
    const timer = setInterval(poll, remote ? 250 : 200);
    timer.unref?.();
    const quit = () => { closed = true; clearInterval(timer); terms.leave(sid, viewer); };
    const stop = () => { quit(); res.end(); };
    req.on('close', quit);
    step();
  }

  // ---------- SQLite explorer ----------
  const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(t => ({ name: t.name, rows: db.prepare(`SELECT COUNT(*) n FROM "${t.name}"`).get().n, columns: db.prepare(`PRAGMA table_info("${t.name}")`).all().map(c => c.name) }));

  function table({ name, offset = 0, limit = 100, sort, dir = 'asc', filter = '' }) {
    const t = tables().find(x => x.name === name);
    if (!t) throw new Error(`No table ${name}`);
    const where = filter ? `WHERE ${t.columns.map(c => `CAST("${c}" AS TEXT) LIKE ?`).join(' OR ')}` : '';
    const args = filter ? t.columns.map(() => `%${filter}%`) : [];
    const order = t.columns.includes(sort) ? `ORDER BY "${sort}" ${dir === 'desc' ? 'DESC' : 'ASC'}` : 'ORDER BY rowid';
    const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const total = db.prepare(`SELECT COUNT(*) n FROM "${name}" ${where}`).get(...args).n;
    const mask = masker(db);
    const rows = db.prepare(`SELECT * FROM "${name}" ${where} ${order} LIMIT ? OFFSET ?`).all(...args, n, Math.max(Number(offset) || 0, 0));
    return { name, columns: t.columns, total, offset: Number(offset) || 0, rows: rows.map(r => t.columns.map(c => mask(r[c]))) };
  }

  async function query(sql) {
    const r = await readOnlyQuery(dbPath, String(sql || ''));
    const mask = masker(db);
    return { ...r, rows: r.rows.map(row => row.map(v => (typeof v === 'bigint' ? String(v) : mask(v)))) };
  }

  // ---------- HTTP ----------
  function serveFile(res, rel) {
    const p = normalize(join(WEB, rel));
    if (!p.startsWith(WEB) || !existsSync(p)) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'content-type': TYPES[p.slice(p.lastIndexOf('.'))] || 'application/octet-stream', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    res.end(readFileSync(p));
  }

  const SIGN_IN = `<!doctype html><meta charset="utf-8"><title>Hauptling</title><link rel="icon" type="image/svg+xml" href="/web/favicon.svg"><style>body{font:16px system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem}</style>
<h1>Hauptling dashboard</h1><p>Not signed in. Run <code>hauptling dashboard</code> in a terminal on this machine: it opens this page with a sign-in link.</p>`;

  async function readBody(req, max = 64e3) {
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > max) throw new Error('Body too large'); }
    return raw ? JSON.parse(raw) : {};
  }

  /** Handles dashboard routes; returns false for anything else. */
  async function handle(req, res, url) {
    const p = url.pathname;
    if (!(p === '/' || p === '/favicon.ico' || p.startsWith('/web/') || p.startsWith('/dash/'))) return false;
    if (!isLoopback(req)) { json(res, 403, { error: 'The dashboard is only served on 127.0.0.1' }); return true; }
    if (req.method === 'GET' && (p === '/favicon.ico' || p === '/web/favicon.svg')) {
      serveFile(res, 'favicon.svg');
      return true;
    }
    const tok = dashToken(db);
    if (p === '/' && url.searchParams.get('k')) {
      if (!same(url.searchParams.get('k'), tok)) { res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' }); res.end(SIGN_IN.replace('Not signed in.', 'That sign-in link is old or wrong.')); return true; }
      res.writeHead(302, { location: '/', 'set-cookie': `${COOKIE}=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`, 'cache-control': 'no-store' });
      res.end();
      return true;
    }
    const c = cookieOf(req);
    if (!c || !same(c, tok)) {
      if (p === '/') { res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' }); res.end(SIGN_IN); }
      else json(res, 401, { error: 'Not signed in: run `hauptling dashboard`' });
      return true;
    }
    try {
      if (req.method === 'GET') {
        if (p === '/') { serveFile(res, 'index.html'); return true; }
        if (p.startsWith('/web/')) { serveFile(res, p.slice(5)); return true; }
        if (p === '/dash/stream') { stream(req, res); return true; }
        if (p === '/dash/board') { json(res, 200, await snapshot()); return true; }
        if (p === '/dash/history') { json(res, 200, history(url.searchParams.get('q') || '')); return true; }
        if (p === '/dash/usage') { json(res, 200, await usage()); return true; }
        if (p === '/dash/improve') { json(res, 200, improvePanel()); return true; }
        if (p === '/dash/improve/trends') { json(res, 200, improveTrends(Object.fromEntries(url.searchParams))); return true; }
        const ip = /^\/dash\/improve\/proposal\/(ip_\w+)$/.exec(p);
        if (ip) { json(res, 200, await improveProposal(ip[1])); return true; }
        if (p === '/dash/hostinfo') { json(res, 200, await hostInfo()); return true; }
        if (p === '/dash/host-stats') {
          const h = url.searchParams.get('host') || null;
          const r = url.searchParams.get('res') || '5s';
          const lim = url.searchParams.get('limit');
          const [stats, roles] = await Promise.all([core.call('host.stats', { host: h, res: r, limit: lim != null ? Number(lim) : null }), roleMap()]);
          // Each host carries its headline numbers (`summary`) and role; a single host's reply has them at top level.
          const withSummary = (o) => ({ ...o, summary: summarizeSample(o.latest) });
          const body = stats.hosts
            ? { ...stats, hosts: Object.fromEntries(Object.entries(stats.hosts).map(([k, v]) => [k, withSummary(v)])) }
            : withSummary(stats);
          json(res, 200, { ...body, roles });
          return true;
        }
        const ts = /^\/dash\/term\/([\w.-]+)\/stream$/.exec(p);
        if (ts) { try { termStream(req, res, ts[1]); } catch (e) { json(res, 404, { error: e.message }); } return true; }
        if (p === '/dash/delegators/options') { json(res, 200, await mustSessions().options()); return true; }
        const lp = /^\/dash\/delegators\/launch\/([\w-]+)$/.exec(p);
        if (lp) { json(res, 200, mustSessions().progress(lp[1])); return true; }
        if (p === '/dash/db/tables') { json(res, 200, tables()); return true; }
        if (p === '/dash/db/table') { json(res, 200, table(Object.fromEntries(url.searchParams))); return true; }
        const m = /^\/dash\/agent\/([\w.-]+)\/(diff|events|screen|local-stats)$/.exec(p);
        if (m) {
          const a = agentRow(m[1]);
          if (!a) { json(res, 404, { error: `No agent ${m[1]}` }); return true; }
          if (m[2] === 'local-stats') {
            const stats = await core.call('local.stats', { agent: a.id });
            json(res, 200, { line: stats ? localTaskLine(stats, { id: false }) : null });
            return true;
          }
          // screen: the last screen saved when a worker was parked (PRD "Parking").
          json(res, 200, m[2] === 'diff' ? await diff(a) : m[2] === 'events' ? await events(a) : { text: kvGet(db, `screen:${a.id}`) ?? null });
          return true;
        }
      }
      if (req.method === 'POST') {
        // Custom header: a cross-site form can't set it, and fetch() from another origin would need CORS we never grant.
        if (req.headers['x-hauptling'] !== '1') { json(res, 403, { error: 'Missing X-Hauptling header' }); return true; }
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) { json(res, 403, { error: 'Cross-origin request' }); return true; }
        const body = await readBody(req, p === '/dash/report/send' ? 8e6 : 64e3);
        if (p === '/dash/db/query') { json(res, 200, await query(body.sql)); return true; }
        if (p === '/dash/usage/refresh') {
          const r = await core.call('usage.refresh');
          tick();
          json(res, 200, r);
          return true;
        }
        if (updater && p === '/dash/update/check') { json(res, 200, await updater.check()); tick(); return true; }
        if (updater && p === '/dash/update/apply') {
          const { run, ...r } = await updater.start();
          json(res, run ? 202 : 200, r);
          run?.(); // after the response: it ends with this broker restarting
          return true;
        }
        if (p.startsWith('/dash/local/')) { json(res, 200, await localAdmin.run(p.slice('/dash/local/'.length), body)); return true; }
        if (p === '/dash/vendor') { const r = await core.call('vendor.enable', { vendor: body.vendor, enabled: body.enabled }); tick(); json(res, 200, r); return true; }
        if (p === '/dash/signins') { json(res, 200, await core.call('signin.count', { vendor: body.vendor, n: body.n })); return true; }
        if (p === '/dash/signout') { json(res, 200, await core.call('signin.out', { slot: body.slot, vendor: body.vendor })); return true; }
        if (p === '/dash/delegators/new') { const r = mustSessions().launch({ repo: body.repo, cli: body.cli }); json(res, 200, r); return true; }
        const dp = /^\/dash\/delegators\/([\w-]+)\/(restart|close)$/.exec(p);
        if (dp) {
          const r = dp[2] === 'restart' ? await mustSessions().restart(dp[1]) : await mustSessions().close(dp[1]);
          if (dp[2] === 'close') terms.forget(dp[1]);
          tick();
          json(res, 200, r);
          return true;
        }
        if (p === '/dash/term/login') { json(res, 200, await terms.startLogin(body.slot, body.vendor)); return true; }
        if (p === '/dash/hosts/token') {
          if (!hub) throw new Error('This broker is a satellite: add hosts on the hub');
          const t = await core.call('hub.token');
          json(res, 200, { ...t, ...joinLine(req.headers, t.token) });
          return true;
        }
        const tp = /^\/dash\/term\/([\w.-]+)\/(input|keys|size|stop)$/.exec(p);
        if (tp) {
          const [, sid, what] = tp;
          const r = what === 'input' ? terms.input(sid, Boolean(body.on)) : what === 'keys' ? await terms.keys(sid, body.keys) : what === 'size' ? void terms.resize(sid, String(body.viewer), body.size ?? null) : await terms.stopLogin(sid);
          json(res, 200, r ?? { ok: true });
          return true;
        }
        if (p === '/dash/report/preview' || p === '/dash/report/send') {
          const b = await reportBody(body);
          if (p.endsWith('preview')) { json(res, 200, b); return true; }
          if (!String(body.title || '').trim()) throw new Error('Title is required');
          if (body.screenshot) checkImage(body.screenshot); // reject a bad image before anything is filed
          const r = await fileIssue({ gh: report.gh, repo: b.repo, title: b.title, body: b.body, screenshot: body.screenshot });
          json(res, 200, typeof r === 'string' ? { ok: true, url: r } : { ok: true, ...r });
          return true;
        }
        const mv = /^\/dash\/agents\/([\w.-]+)\/move$/.exec(p);
        if (mv) {
          const { before, after, top, bottom } = body;
          const result = await core.call('queue.move', { agent: mv[1], before, after, top, bottom });
          tick();
          json(res, 200, { ok: true, result });
          return true;
        }
        const m = /^\/dash\/do\/([\w.]+)$/.exec(p);
        if (m && ACTIONS.has(m[1])) {
          if (m[1].startsWith('plan.')) {
            const planId = String(body.plan || '');
            const isGoalPlan = db.prepare(`
              SELECT 1 FROM goals WHERE plan = ?
              UNION ALL
              SELECT 1 FROM plans p JOIN delegators d ON d.id = p.delegator
              WHERE p.id = ? AND d.kind = 'goal'
              LIMIT 1
            `).get(planId, planId);
            if (isGoalPlan) throw new Error('Use goal.task for a goal plan');
          }
          const result = await (m[1] === 'merge' ? mergeFromDashboard(body) : core.call(m[1], body));
          gpuCache.at = 0;
          tick();
          json(res, 200, { ok: true, result: result ?? null });
          return true;
        }
      }
      json(res, 404, { error: 'Not found' });
    } catch (e) {
      log(`dashboard ${p}: ${e.message}`);
      json(res, e.status || 400, { error: e.message });
    }
    return true;
  }

  return { handle, snapshot, hostLoad, table, query, timeline, events, history, usage, spend, terms, remote };
}
