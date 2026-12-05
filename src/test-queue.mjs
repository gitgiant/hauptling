/*
 * The test-job queue (PRD "Deepen core, part 2" → "Test-job queue"): the `tests` table, the CPU, GPU and host
 * pumps, admission by measured cost, per-repo limits, sharding, the GPU queue (pause, VRAM wait, measured peaks),
 * the watchdog and runner-lost handling, external runners (`claim`, `testReport`, heartbeats), broker-start recovery
 * and the read-only views the dashboard and host info show. Core requests and cancels jobs and hears every finished
 * job through one callback (`ctx.result`). Follows the `reconcile.mjs` ctx pattern: what it needs is handed in.
 */
import { kvDel, kvGet, kvSet, tx } from './db.mjs';
import * as A from './agents.mjs';
import { hex, now, testTiming } from './util.mjs';
import { testLimits } from './settings.mjs';
import { REPO_CHECK } from './repo-check.mjs';

/** A queued job may start: its agent (if any) is neither paused nor restarting. `q` is the tests row's alias. */
export const ELIGIBLE = `NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = q.agent AND ${A.sql.pausedOrRestarting('a')})`;
/** The columns a satellite mirrors to the hub for its agents' jobs. */
export const FIELDS = ['id', 'agent', 'requester', 'repo', 'sha', 'branch', 'selector', 'gpu', 'artifacts', 'timeout_s', 'round', 'purpose', 'state', 'report', 'created_at', 'claimed_at', 'done_at', 'attempt', 'retry_note', 'gate_job'];

const json = (s, d) => { try { return s == null ? d : JSON.parse(s); } catch { return d; } };
const median = (xs) => { const s = xs.filter(n => n != null && Number.isFinite(n)).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
export const errorReport = (job, notes) => ({ id: job.id, sha: job.sha, status: 'error', passed: 0, failed: 0, skipped: 0, failures: [], duration_s: 0, notes: String(notes).slice(0, 300) });

/**
 * Read-only views over `tests` for the dashboard (every host's jobs, as it showed them before): pure over `db`.
 */
export function views(db) {
  const lineOf = (where) => db.prepare(`SELECT id FROM tests WHERE state = 'queued' AND ${where} ORDER BY created_at, rowid`).all().map(r => r.id);
  const CARD = 'id, sha, state, gpu, on_host, purpose, repo, selector, report, created_at, claimed_at, done_at, attempt, retry_note';
  const latestContainer = db.prepare(`SELECT ${CARD}, rowid FROM tests WHERE agent = ? AND on_host = 0 ORDER BY created_at DESC, rowid DESC LIMIT 1`);
  const latestHost = db.prepare(`SELECT ${CARD}, rowid FROM tests WHERE agent = ? AND on_host = 1 ORDER BY created_at DESC, rowid DESC LIMIT 1`);
  return {
    /** Typical run time in seconds for a repo's jobs of this kind and selector: the median of the last 5 finished, or null. */
    expectedSecs(repo, gpu, selector, onHost = 0) {
      const d = db.prepare("SELECT report FROM tests WHERE repo = ? AND gpu = ? AND on_host = ? AND COALESCE(selector, '') = ? AND state = 'done' AND report IS NOT NULL ORDER BY done_at DESC LIMIT 5").all(repo, gpu ? 1 : 0, onHost ? 1 : 0, selector || '')
        .map(r => { const j = json(r.report, null); return j && ['pass', 'fail'].includes(j.status) ? Number(j.duration_s) : NaN; })
        .filter(n => n > 0).sort((a, b) => a - b);
      return d.length ? Math.round(d[Math.floor(d.length / 2)]) : null;
    },
    /** Typical test result count for a repo's jobs of this kind and selector: median of the last 5 finished, or null. */
    expectedTests(repo, gpu, selector, onHost = 0) {
      const d = db.prepare("SELECT report FROM tests WHERE repo = ? AND gpu = ? AND on_host = ? AND COALESCE(selector, '') = ? AND state = 'done' AND report IS NOT NULL ORDER BY done_at DESC LIMIT 5").all(repo, gpu ? 1 : 0, onHost ? 1 : 0, selector || '')
        .map(r => {
          const j = json(r.report, null);
          if (!j || !['pass', 'fail'].includes(j.status)) return NaN;
          const total = (Number(j.passed) || 0) + (Number(j.failed) || 0) + (Number(j.skipped) || 0);
          return total > 0 ? total : NaN;
        })
        .filter(n => n > 0).sort((a, b) => a - b);
      return d.length ? Math.round(d[Math.floor(d.length / 2)]) : null;
    },
    /** The CPU queue: running container jobs (claim order) and queued ones (line order). */
    cpu: () => ({
      running: db.prepare("SELECT id, agent, repo, selector, purpose, claimed_at, attempt, retry_note FROM tests WHERE state = 'running' AND gpu = 0 AND on_host = 0 ORDER BY claimed_at").all(),
      queued: db.prepare("SELECT id, agent, repo, purpose, attempt, retry_note FROM tests WHERE state = 'queued' AND gpu = 0 AND on_host = 0 ORDER BY created_at, rowid").all(),
    }),
    /** Queued ids in line order, per queue. */
    lines: () => ({ cpu: lineOf('gpu = 0 AND on_host = 0'), gpu: lineOf('gpu = 1'), host: lineOf('on_host = 1') }),
    /** The agent's latest container job and latest host job (card columns and rowid), each or null. */
    latest: (agent) => ({ container: latestContainer.get(agent) ?? null, host: latestHost.get(agent) ?? null }),
    /** Every job of the agent, for its timeline. */
    ofAgent: (agent) => db.prepare('SELECT id, gpu, on_host, purpose, state, report, created_at FROM tests WHERE agent = ?').all(agent),
    /** One job's row, or null. */
    row: (id) => db.prepare('SELECT * FROM tests WHERE id = ?').get(id) ?? null,
  };
}

/**
 * ctx: { db, host, log, bus (EventEmitter: 'tests', `test:<id>`), cfg() (settings), agentRow, github, cloneUrl(a),
 * baseConfig(repo, base), satellite, hub, remote(a, type, body),
 * result(t, report) (every finished job, once: goal, rerun, gate and worker mail are core's),
 * roundDue(a, round) (a worker's own job reached a multiple of `testRoundAsk`) }.
 */
export function createTestQueue(ctx) {
  const { db, host, log, bus, cfg, agentRow, github, satellite, hub } = ctx;
  const view = views(db);
  /** Satellite: the last row sent per job, so an unchanged row isn't sent again. */
  const mirrored = new Map();
  const pumpSoon = () => { pump().catch(e => log(`test pump: ${e.message}`)); };

  /** On a satellite: sends a test job row (an agent's) to the hub when it changed. Big reports lose their excerpts. */
  function testSynced(id) {
    if (!satellite) return;
    const t = db.prepare('SELECT * FROM tests WHERE id = ?').get(id);
    if (!t?.agent) return;
    const row = Object.fromEntries(FIELDS.map(k => [k, t[k] ?? null]));
    let text = JSON.stringify(row);
    if (text.length > 60e3 && row.report) {
      const r = JSON.parse(row.report);
      text = JSON.stringify({ ...row, report: JSON.stringify({ ...r, failures: (r.failures || []).slice(0, 5).map(({ excerpt: _e, ...f }) => f) }) });
    }
    if (mirrored.get(id) === text) return;
    mirrored.set(id, text);
    satellite.queue(t.agent, 'test', text);
  }
  /** Every poll on a satellite, and at start: catches test rows changed by paths that don't call testSynced. */
  function sync() {
    if (!satellite) return;
    const since = new Date(Date.now() - 3600e3).toISOString();
    for (const { id } of db.prepare("SELECT id FROM tests WHERE agent IS NOT NULL AND (state != 'done' OR done_at > ?)").all(since)) testSynced(id);
  }
  /** On the hub: a satellite's job row for its agent `agent` (from `testSynced`), stored as that host's. */
  function mirror(hostName, agent, t) {
    if (typeof t.id !== 'string' || !/^t_[0-9a-f]{4,16}$/.test(t.id)) throw new Error('bad test id');
    const mine = db.prepare('SELECT host FROM tests WHERE id = ?').get(t.id);
    if (mine && mine.host !== hostName) throw new Error(`test ${t.id} belongs to ${mine.host}`);
    const cols = FIELDS.filter(k => k !== 'id' && k in t);
    const row = { ...t, agent };
    db.prepare(`INSERT INTO tests (id, host, ${cols.join(', ')}) VALUES (?, ?, ${cols.map(() => '?').join(', ')})
      ON CONFLICT (id) DO UPDATE SET ${cols.map(k => `${k} = excluded.${k}`).join(', ')}`).run(t.id, hostName, ...cols.map(k => row[k] ?? null));
    if (t.state === 'done') bus.emit(`test:${t.id}`);
  }

  /**
   * `reuse`: a full-suite job that already passed on this commit (`passedOn`). The new job is then done at once
   * with that result and never runs (PRD "Faster test loop"). `checks`: a gate job's plan-task checks
   * ({ checks, from }), run by the container job. `gpuMemMB`: the repo's own VRAM need for a GPU job. Both are
   * stored before the queue moves, since a job may start within this call.
   */
  function requestTest({ agent, requester, sha, branch, selector = '', gpu = false, artifacts = [], timeout_s = 1800, purpose = 'agent', repo, onHost = false, reuse = null, checks = null, gpuMemMB = null, gateJob = null }) {
    const a = agent ? agentRow(agent) : null;
    const round = a && purpose === 'agent' ? rounds(a.id) + 1 : 1;
    if (a && purpose === 'gate') supersedeGates(a.id, sha);
    const id = `t_${hex(4)}`;
    db.prepare(`INSERT INTO tests (id, agent, requester, repo, sha, branch, selector, gpu, artifacts, timeout_s, round, purpose, state, created_at, on_host, gate_job)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`).run(id, a?.id ?? null, requester, repo || a.repo, sha, branch || a?.branch || null, selector, gpu ? 1 : 0, JSON.stringify(artifacts), Number(timeout_s), round, purpose, now(), onHost ? 1 : 0, gateJob);
    if (checks) kvSet(db, `checks:${id}`, JSON.stringify(checks));
    if (gpu && Number(gpuMemMB) > 0) kvSet(db, `gpu:need:${id}`, Number(gpuMemMB));
    if (reuse) {
      const report = { ...reuse.report, id, reused: reuse.id, duration_s: 0, resources: undefined, notes: `not run again: ${reuse.id} already passed on this commit` };
      db.prepare("UPDATE tests SET state = 'done', report = ?, claimed_at = ?, done_at = ? WHERE id = ?").run(JSON.stringify(report), now(), now(), id);
      testSynced(id);
      bus.emit('tests');
      return { id, round, reused: reuse.id, report };
    }
    testSynced(id);
    if (a && round % cfg().testRoundAsk === 0 && A.atWork(a)) ctx.roundDue(a, round);
    bus.emit('tests');
    pumpSoon();
    return { id, round };
  }

  /**
   * Cancels test jobs: queued ones are marked done/cancelled, running ones too and their container is
   * stopped. A cancelled job never reaches testReport or gateResult (its late result is discarded).
   */
  function cancelTests(rows, notes, { resumeQueue = true } = {}) {
    for (const { id, state } of rows) {
      const report = JSON.stringify({ id, status: 'cancelled', passed: 0, failed: 0, skipped: 0, failures: [], notes });
      db.prepare("UPDATE tests SET state = 'done', report = ?, done_at = ? WHERE id = ?").run(report, now(), id);
      testSynced(id);
      kvDel(db, `gpu:need:${id}`);
      kvDel(db, `gpu:wait:${id}`);
      bus.emit(`test:${id}`);
      if (state === 'running' && hostRuns.has(id)) hostRuns.get(id).abort();
      else if (state === 'running') Promise.resolve(host.killTestJob?.(id)).catch(e => log(`kill test ${id}: ${e.message}`));
    }
    if (rows.length && resumeQueue) pumpSoon();
  }
  /** A newer report supersedes the agent's gate jobs for other shas. */
  function supersedeGates(agentId, sha) {
    cancelTests(db.prepare(`SELECT q.id, q.state FROM tests q LEFT JOIN tests g ON g.id = q.gate_job
      WHERE q.agent = ? AND q.purpose IN ('gate', 'rerun', 'base-check') AND q.state IN ('queued', 'running')
      AND COALESCE(g.sha, q.sha) != ?`).all(agentId, sha), 'superseded by a newer report');
  }

  /**
   * Two queues, each job in a fresh container. A job starts when the host has room for what its repo's runs
   * were measured to use (PRD "Tests scale with the host"): RAM and cores for both queues, VRAM for GPU jobs
   * (`--gpus all`). `testConcurrency` (host, and per repo in hauptling.json on the base branch) and
   * `gpuConcurrency` are upper limits when set. With `"testScaling": "fixed"`: 3 CPU jobs, one per repo, one GPU
   * job. External runners use test.claim (the same rules; GPU: `hauptling runner --gpu`). With `"gpuRunner": "host"`
   * in config.json the broker starts no GPU containers and leaves GPU jobs to that runner.
   */
  /** Resource-based admission (PRD "Tests scale with the host"): on unless the host can't say what it has, or `"testScaling": "fixed"`. */
  const scaling = () => Boolean(host.resources) && cfg().testScaling !== 'fixed';
  /** Most CPU jobs at once: the host's `testConcurrency` if set; else one per core when scaling, 3 when fixed. */
  const concurrency = () => {
    const set = cfg().testConcurrency;
    if (set != null) return set;
    return scaling() ? Math.max(1, Number(host.resources().cores) || 1) : 3;
  };

  // ----- measured test cost and admission (PRD "Tests scale with the host") -----
  const COST_RUNS = 5;
  /** A job that started less than this ago hasn't claimed its memory yet: its whole estimate stays reserved. */
  const SETTLE_MS = 120e3;
  /** A job that has waited this long for room stops younger ones from starting ahead of it. */
  const STARVE_MS = 300e3;
  const costKey = (t) => `test:cost:${t.gpu ? 'gpu' : 'cpu'}:${t.repo}`;
  const costRuns = (t) => { try { return JSON.parse(kvGet(db, costKey(t)) || '[]'); } catch { return []; } };
  /** A finished run's own numbers (the runner reads its container's cgroup) join the repo's last few. */
  function recordCost(t, report) {
    const r = report.resources;
    if (!r || !['pass', 'fail'].includes(report.status)) return;
    const mem = Number(r.mem_peak_mb), secs = Number(report.duration_s);
    if (!(mem > 0 && mem < 1e6)) return;
    const cores = secs > 1 && Number(r.cpu_s) >= 0 ? Math.round((Number(r.cpu_s) / secs) * 100) / 100 : null;
    kvSet(db, costKey(t), JSON.stringify([...costRuns(t), { mem, cores }].slice(-COST_RUNS)));
  }
  /**
   * RAM (MiB) and cores a job is counted as: the highest of the repo's last measured runs plus a fifth, never
   * above its container's limits; a repo with no measured run counts as those limits.
   */
  function estimate(t) {
    const { memMB: memMax, cpus: cpuMax } = testLimits(cfg(), Boolean(t.gpu));
    const runs = costRuns(t);
    if (!runs.length) return { memMB: memMax, cores: cpuMax, measured: false };
    const cores = Math.max(...runs.map(r => r.cores ?? cpuMax));
    return { memMB: Math.min(memMax, Math.ceil(Math.max(...runs.map(r => r.mem)) * 1.2) + 128), cores: Math.min(cpuMax, Math.max(0.5, Math.round(cores * 12) / 10)), measured: true };
  }
  const localTests = () => db.prepare("SELECT id, repo, gpu, claimed_at FROM tests WHERE state = 'running' AND host = 'hub' AND on_host = 0").all();
  /**
   * What the host is short of for this job beside the running ones ({ what, need, have }), or null when it fits.
   * It always fits as the first job. RAM: what is free now, less a margin and the estimates of jobs too young to
   * have claimed theirs. CPU: cores less the higher of the load and the running jobs' estimates.
   */
  function shortOf(t, at = Date.now()) {
    if (!scaling()) return null;
    const running = localTests();
    if (!running.length) return null;
    const res = host.resources(), e = estimate(t);
    const young = running.filter(r => at - Date.parse(r.claimed_at) < SETTLE_MS).reduce((n, r) => n + estimate(r).memMB, 0);
    const margin = Math.max(1024, res.memTotalMB * 0.1);
    if (res.memFreeMB - young - margin < e.memMB) return { what: 'RAM', need: e.memMB, have: Math.max(0, Math.round(res.memFreeMB - young - margin)) };
    const busy = Math.max(Number(res.load1) || 0, running.reduce((n, r) => n + estimate(r).cores, 0));
    return res.cores - busy >= e.cores ? null : { what: 'cores', need: e.cores, have: Math.max(0, Math.round((res.cores - busy) * 10) / 10) };
  }
  const fits = (t, at = Date.now()) => !shortOf(t, at);
  /**
   * What test jobs cost per repo (host info panel): measured RAM, cores, VRAM and the usual run time.
   * [{ repo, cpu, gpu }] (each null without a finished job of that kind).
   */
  function repoTestCosts() {
    const repos = new Map();
    for (const t of db.prepare("SELECT DISTINCT repo, gpu FROM tests WHERE state = 'done'").all()) {
      const runs = db.prepare("SELECT report FROM tests WHERE repo = ? AND gpu = ? AND state = 'done' AND report IS NOT NULL ORDER BY done_at DESC LIMIT 5").all(t.repo, t.gpu)
        .map(r => { const j = json(r.report, null); return j && ['pass', 'fail'].includes(j.status) && !j.reused ? Number(j.duration_s) : null; });
      if (!repos.has(t.repo)) repos.set(t.repo, { repo: t.repo, cpu: null, gpu: null });
      repos.get(t.repo)[t.gpu ? 'gpu' : 'cpu'] = { secs: median(runs), runs: costRuns(t).length, ...estimate(t), ...(t.gpu ? { vramMB: Number(measuredNeed(t.repo)) || null } : {}) };
    }
    return [...repos.values()];
  }
  /** Test jobs on this host right now, for the host info panel. */
  const testCounts = () => ({ running: localTests().length, queued: db.prepare("SELECT COUNT(*) n FROM tests WHERE state = 'queued' AND host = 'hub'").get().n });

  /** What the queues are working from, for `hauptling test scale` and the dashboard. */
  function testScale() {
    const repos = db.prepare("SELECT key FROM kv WHERE key LIKE 'test:cost:%'").all().map(r => { const [, , kind, ...rest] = r.key.split(':'); return { repo: rest.join(':'), gpu: kind === 'gpu' ? 1 : 0 }; })
      .map(t => ({ repo: t.repo, gpu: Boolean(t.gpu), runs: costRuns(t).length, ...estimate(t), ...(t.gpu ? { vramMB: measuredNeed(t.repo) } : {}) }));
    return { scaling: scaling(), host: host.resources?.() ?? null, cpuLimit: concurrency(), gpuLimit: gpuLimit() === Infinity ? null : gpuLimit(), running: localTests().length, repos };
  }
  const pumping = { gpu: false };
  async function pump() { await Promise.all([pumpCpu(), pumpGpu(), pumpHost()]); }

  // ---------- host jobs (PRD "Host tests in the gate") ----------
  /** Running host jobs: id → AbortController (cancelTests aborts it: the child and its commands are killed). */
  const hostRuns = new Map();
  /** One host job at a time, oldest first, run by the broker itself in a child process (host.runHostJob). */
  async function pumpHost() {
    if (!host.runHostJob || satellite) return;
    const t = tx(db, () => {
      if (db.prepare("SELECT 1 FROM tests WHERE state = 'running' AND on_host = 1 AND host = 'hub'").get()) return null;
      const q = db.prepare(`SELECT q.* FROM tests q WHERE q.state = 'queued' AND q.on_host = 1 AND q.host = 'hub' AND ${ELIGIBLE} ORDER BY q.created_at, q.rowid LIMIT 1`).get();
      if (!q) return null;
      q.claimed_at = now();
      db.prepare("UPDATE tests SET state = 'running', claimed_at = ? WHERE id = ?").run(q.claimed_at, q.id);
      return q;
    });
    if (!t) return;
    bus.emit('tests');
    runHost(jobFor(t)).catch(e => log(`host job ${t.id}: ${e.message}`));
  }
  async function runHost(job) {
    const ac = new AbortController();
    hostRuns.set(job.id, ac);
    let report;
    try {
      const gitEnv = job.url.startsWith('https://github.com/') ? await github.gitAuthEnv() : {};
      report = await host.runHostJob(job, { gitEnv, signal: ac.signal, onProgress: ({ step, line, results }) => kvSet(db, `test:progress:${job.id}`, JSON.stringify({ step, line, results, at: Date.now() })) });
    } catch (e) { report = errorReport(job, e.message); }
    finally { if (hostRuns.get(job.id) === ac) hostRuns.delete(job.id); }
    const row = db.prepare('SELECT state, claimed_at FROM tests WHERE id = ?').get(job.id);
    if (!ac.signal.aborted && row?.state === 'running' && row.claimed_at === job.claimed_at) await testReport({ id: job.id, report }).catch(e => log(`test report ${job.id}: ${e.message}`));
    pumpSoon();
  }
  async function pumpCpu() {
    if (!host.runTestJob) return;
    const loading = loadLimits();
    if (loading) await loading;
    while (db.prepare("SELECT COUNT(*) n FROM tests WHERE state = 'running' AND gpu = 0 AND host = 'hub' AND on_host = 0").get().n < concurrency()) {
      const t = grab(false);
      if (!t) break;
      runJob(jobFor(t)).catch(e => log(`test run ${t.id}: ${e.message}`));
    }
  }
  async function pumpGpu() {
    if (pumping.gpu || !host.runTestJob || cfg().gpuRunner === 'host') return;
    pumping.gpu = true;
    try {
      // Up to `gpuConcurrency` at once (default 1), each only when its VRAM fits beside the running ones.
      for (;;) {
        if (!(await gpuReady())) break;
        const t = grab(true);
        if (!t) break;
        runJob(jobFor(t)).catch(e => log(`test run ${t.id}: ${e.message}`));
      }
    } finally { pumping.gpu = false; }
  }
  /** The repo's extra egress hosts for a job (hauptling.json on its agent's base branch); never fails the job. */
  async function jobEgress(job) {
    try {
      const base = db.prepare('SELECT a.base FROM tests q LEFT JOIN agents a ON a.id = q.agent WHERE q.id = ?').get(job.id)?.base || '';
      return await ctx.repoEgress(job.repo, base, await cachedConfig(job.repo, base));
    } catch (e) { log(`egress ${job.repo}: ${e.message}`); return []; }
  }
  /**
   * Runs a claimed job to its report; a job cancelled or requeued meanwhile (`gpu pause --now`, the
   * watchdog) has its result discarded. A report marked `lost` (container ended without a result) goes to
   * the watchdog. The watchdog can abandon the run, so a hung runner doesn't hold the GPU queue.
   */
  async function runJob(job, collect) {
    let report;
    const run = { claimed_at: job.claimed_at };
    const abandoned = new Promise(r => { run.abandon = () => r(null); });
    localRuns.set(job.id, run);
    try {
      const start = collect || (async () => {
        let env = {};
        if (job.url.startsWith('https://github.com/')) {
          try { env = await github.gitAuthEnv(); }
          catch (e) {
            if (!job.repoCheck) throw e;
            env = { GIT_TERMINAL_PROMPT: '0' };
          }
        }
        return host.runTestJob(job, { env, egress: await jobEgress(job) });
      });
      report = await Promise.race([start(), abandoned]);
    } catch (e) { report = { ...errorReport(job, e.message), lost: String(e.message).slice(0, 200) }; }
    finally { if (localRuns.get(job.id) === run) localRuns.delete(job.id); }
    if (run.lost) { await run.lost; report = null; } // the watchdog took it: wait until it is requeued or failed
    const row = db.prepare('SELECT state, claimed_at FROM tests WHERE id = ?').get(job.id);
    if (report && row.state === 'running' && row.claimed_at === job.claimed_at) {
      if (report.lost && !job.repoCheck) await runnerLost(job.id, job.claimed_at, report.lost).catch(e => log(`test watchdog ${job.id}: ${e.message}`));
      else await testReport({ id: job.id, report }).catch(e => log(`test report ${job.id}: ${e.message}`));
    }
    // A finished job frees RAM and cores for either queue.
    pumpSoon();
  }

  // ---------- per-repo test limit ----------
  /** `repo\0base` → { limit, at, loading }. */
  const limits = new Map();
  const LIMIT_TTL_MS = 60e3;
  const limitKey = (repo, base) => `${repo}\0${base}`;
  /** The repo's own `testConcurrency`; unset: no limit of its own when scaling (the host's resources decide), else 1. */
  const repoLimit = (t) => limits.get(limitKey(t.repo, t.base || ''))?.limit ?? (scaling() ? Infinity : 1);

  /** hauptling.json on the base branch, read at most once a minute per repo and base (shared by limit and egress). */
  const configs = new Map();
  function cachedConfig(repo, base) {
    const key = limitKey(repo, base || '');
    const c = configs.get(key);
    if (c && Date.now() - c.at < LIMIT_TTL_MS) return c.p;
    const p = Promise.resolve(ctx.baseConfig(repo, base));
    configs.set(key, { p, at: Date.now() });
    p.catch(() => configs.delete(key));
    return p;
  }

  /**
   * "testConcurrency" in hauptling.json on the base branch, read host-side: a worker controls its clone (refs
   * included), so that is never asked. Missing or invalid: null (the default applies).
   */
  async function readLimit(repo, base) {
    const n = (await cachedConfig(repo, base))?.testConcurrency;
    return Number.isInteger(n) && n >= 1 ? n : null;
  }

  /**
   * Refreshes the limits the CPU queue needs: those of queued jobs whose repo has another job queued or
   * running (a lone job may always start). Null when all are fresh, so the queue then moves synchronously.
   */
  function loadLimits() {
    const rows = db.prepare(`SELECT q.repo, COALESCE(a.base, '') base FROM tests q LEFT JOIN agents a ON a.id = q.agent
      WHERE q.state = 'queued' AND q.gpu = 0 AND q.host = 'hub' AND q.on_host = 0
      AND (SELECT COUNT(*) FROM tests r WHERE r.repo = q.repo AND r.gpu = 0 AND r.host = 'hub' AND r.on_host = 0 AND r.state IN ('queued', 'running')) > 1`).all();
    const waits = [];
    for (const { repo, base } of rows) {
      const key = limitKey(repo, base);
      const c = limits.get(key) || {};
      limits.set(key, c);
      if (!c.loading && !(Date.now() - c.at < LIMIT_TTL_MS)) {
        c.loading = readLimit(repo, base)
          .then(n => { c.limit = n; }, e => log(`testConcurrency ${repo}: ${e.message}`))
          .finally(() => { c.at = Date.now(); c.loading = null; });
      }
      if (c.loading) waits.push(c.loading);
    }
    return waits.length ? Promise.all(waits) : null;
  }

  // ---------- test watchdog ----------
  /** Locally running jobs: id → { claimed_at, abandon() }. Jobs claimed by external runners aren't watched. */
  const localRuns = new Map();
  const watchCfg = () => {
    const c = cfg();
    return { stallSec: c.testStallSec, retries: c.testRetries };
  };

  /**
   * Every poll: a local job whose container is gone or exited without a result, or whose log and runner
   * heartbeat haven't changed for `testStallSec`, is lost. Jobs still in checkout/image build aren't watched;
   * `timeout_s` stays the hard cap (the runner's own timeout, never retried).
   */
  async function watchTests(at = Date.now()) {
    if (!host.testLiveness) return;
    const { stallSec } = watchCfg();
    for (const [id, run] of [...localRuns]) {
      const t = db.prepare('SELECT state, claimed_at FROM tests WHERE id = ?').get(id);
      if (t?.state !== 'running' || t.claimed_at !== run.claimed_at) continue;
      const l = await host.testLiveness(id).catch(() => ({ state: 'unknown' }));
      const idle = Math.round((at - (l.activity ?? at)) / 1000);
      const why = l.state === 'gone' ? 'container gone'
        : l.state === 'exited' ? 'container exited without a result'
          : l.state === 'running' && idle > stallSec ? `no output or heartbeat for ${idle}s` : null;
      if (why) await runnerLost(id, run.claimed_at, why).catch(e => log(`test watchdog ${id}: ${e.message}`));
    }
  }

  /**
   * A job's runner is lost: remove its container, release its runner (for a GPU job, the GPU queue), then
   * requeue the same row at the front of its repo (same created_at, no extra round), or after `testRetries`
   * reruns report it failed through the usual path (test wait, gate-failed).
   */
  async function runnerLost(id, claimedAt, reason) {
    const t = db.prepare('SELECT * FROM tests WHERE id = ?').get(id);
    if (t?.state !== 'running' || t.claimed_at !== claimedAt) return;
    const max = t.purpose === REPO_CHECK ? 1 : watchCfg().retries + 1;
    // Its runJob (if still waiting) holds off until the row is requeued or failed: no late result, and the
    // GPU queue doesn't move on to another job while the container is being removed.
    const run = localRuns.get(id);
    let release = () => {};
    if (run?.claimed_at === claimedAt) { localRuns.delete(id); run.lost = new Promise(r => { release = r; }); }
    try {
      await host.killTestJob?.(id).catch(e => log(`kill test ${id}: ${e.message}`));
      run?.abandon(); // a hung runner that the kill didn't end
      if (t.attempt >= max) {
        log(`test ${id} killed: ${reason}; runner unresponsive (${t.attempt} attempts), failed`);
        await testReport({ id, report: errorReport(t, `runner unresponsive (${t.attempt} attempts): ${reason}`) });
        return;
      }
      const note = `retrying (${t.attempt + 1}/${max}): ${reason}`;
      const r = db.prepare("UPDATE tests SET state = 'queued', claimed_at = NULL, attempt = ?, retry_note = ? WHERE id = ? AND state = 'running' AND claimed_at = ?").run(t.attempt + 1, note.slice(0, 300), id, claimedAt);
      if (!r.changes) return;
      testSynced(id);
      kvDel(db, `gpu:wait:${id}`);
      log(`test ${id} killed: ${note}`);
      bus.emit('tests');
    } finally { release(); }
    pumpSoon();
  }

  /** Dashboard "Run now": starts a queued CPU job at once, past the host and per-repo limits. */
  function testRunNow({ id }) {
    const t = db.prepare('SELECT * FROM tests WHERE id = ?').get(id);
    if (!t) throw new Error(`No test ${id}`);
    if (t.host !== 'hub' && hub) {
      if (ctx.hostAcceptsWork && !ctx.hostAcceptsWork(t.host) && hub.isPaused?.(t.host)) {
        throw new Error(`${t.host} is paused: cannot start test ${id} on ${t.host}`);
      }
      return ctx.remote(agentRow(t.agent) || { host: t.host }, 'test-run', { agent: t.agent, test: id });
    }
    if (t.state !== 'queued') throw new Error(`Test ${id} is ${t.state}, not queued`);
    if (t.agent && A.pausedOrRestarting(agentRow(t.agent))) throw new Error(`Agent ${t.agent} is paused or restarting`);
    if (t.gpu) throw new Error('GPU jobs run one at a time; use the GPU queue controls');
    if (t.on_host) throw new Error('Host jobs run one at a time, in line');
    if (!host.runTestJob) throw new Error('No local test runner');
    t.claimed_at = now();
    db.prepare("UPDATE tests SET state = 'running', claimed_at = ? WHERE id = ? AND state = 'queued'").run(t.claimed_at, id);
    testSynced(id);
    runJob(jobFor(t)).catch(e => log(`test run ${id}: ${e.message}`));
    return { started: id };
  }

  // ---------- GPU queue ----------
  const gpuCfg = () => { const c = cfg(); return { memMB: c.gpuMemMB, waitMinutes: c.gpuWaitMinutes, concurrency: c.gpuConcurrency }; };
  /** Most GPU jobs at once: `gpuConcurrency` if set; else as many as fit when scaling, 1 when fixed. */
  const gpuLimit = () => gpuCfg().concurrency ?? (scaling() ? Infinity : 1);
  const gpuRunning = () => db.prepare("SELECT id, repo FROM tests WHERE state = 'running' AND gpu = 1 AND host = 'hub'").all();

  // ----- measured VRAM per repo (PRD "GPU jobs in parallel") -----
  /** Peaks kept per repo; the need is taken from the highest of them. */
  const GPU_PEAKS = 5;
  const GPU_SAMPLE_MS = 5000;
  /** The repo's measured peaks in MiB, newest last. */
  const gpuPeaks = (repo) => { try { return JSON.parse(kvGet(db, `gpu:measured:${repo}`) || '[]'); } catch { return []; } };
  /** A measured peak plus headroom: a fifth and 256 MiB, since the desktop's own use moves during a run. */
  const measuredNeed = (repo) => { const p = gpuPeaks(repo); return p.length ? Math.ceil(Math.max(...p) * 1.2) + 256 : null; };
  /** MiB a job is counted as: the repo's `"gpuMemMB"`, else what its runs were measured to use, else the default. */
  const gpuNeed = (t) => Number(kvGet(db, `gpu:need:${t.id}`)) || measuredNeed(t.repo) || gpuCfg().memMB;
  /** job id → { repo, startFree, minFree, shared } for running GPU jobs started by this broker process. */
  const gpuRuns = new Map();
  let gpuTimer = null;
  /** A GPU job was just claimed, `free` MiB having been free: start measuring it. */
  function gpuStarted(t, free) {
    const others = gpuRunning().filter(r => r.id !== t.id);
    // Beside another job the two can't be told apart: neither is measured.
    for (const r of others) if (gpuRuns.has(r.id)) gpuRuns.get(r.id).shared = true;
    gpuRuns.set(t.id, { repo: t.repo, startFree: free, minFree: free, shared: others.length > 0 });
    if (!others.length && free != null) kvSet(db, 'gpu:baseline', free); // free VRAM before the batch: what it has claimed since is the difference
    if (!gpuTimer && host.gpuFreeMB) { gpuTimer = setInterval(() => gpuSample().catch(() => {}), GPU_SAMPLE_MS); gpuTimer.unref?.(); }
  }
  /** One reading of free VRAM, kept as each running job's lowest. */
  async function gpuSample() {
    const live = new Set(gpuRunning().map(r => r.id));
    for (const id of gpuRuns.keys()) if (!live.has(id)) gpuRuns.delete(id);
    if (!gpuRuns.size) { clearInterval(gpuTimer); gpuTimer = null; return; }
    const free = await host.gpuFreeMB?.().catch(() => null);
    if (free == null) return;
    for (const r of gpuRuns.values()) if (r.minFree == null || free < r.minFree) r.minFree = free;
  }
  /** A GPU job ended: a run that had the GPU to itself and finished its tests adds its peak to the repo's. */
  function gpuEnded(id, status) {
    const r = gpuRuns.get(id);
    gpuRuns.delete(id);
    if (!r || r.shared || r.startFree == null || !['pass', 'fail'].includes(status)) return;
    const peak = r.startFree - r.minFree;
    if (!(peak > 0)) return;
    kvSet(db, `gpu:measured:${r.repo}`, JSON.stringify([...gpuPeaks(r.repo), peak].slice(-GPU_PEAKS)));
    log(`gpu measured ${r.repo}: ${peak} MiB (job ${id}); need now ${measuredNeed(r.repo)} MiB`);
  }
  /** VRAM (MiB) the running GPU jobs are counted as but haven't claimed yet, given what is free now. */
  const gpuReserved = (running, free) => Math.max(0, running.reduce((n, r) => n + gpuNeed(r), 0) - Math.max(0, Number(kvGet(db, 'gpu:baseline') || 0) - free));
  const nextGpuJob = () => db.prepare(`SELECT q.* FROM tests q WHERE q.state = 'queued' AND q.gpu = 1 AND q.host = 'hub' AND ${ELIGIBLE} ORDER BY q.created_at, q.rowid LIMIT 1`).get();

  /**
   * May the next GPU job start? Not while paused. Otherwise it needs enough free VRAM (your desktop
   * shares the GPU): short → wait (rechecked each minute by poll); waiting past `waitMinutes` →
   * `error: GPU busy`. Waiting doesn't count toward the job's timeout_s (that starts in the container).
   */
  /** The job the last successful `gpuReady` was for, and the free VRAM it saw. */
  let gpuCheck = null;
  async function gpuReady(at = Date.now()) {
    if (kvGet(db, 'gpu:paused')) return false;
    for (;;) {
      const t = nextGpuJob();
      if (!t) return true;
      if (gpuRunning().length >= gpuLimit()) return false;
      const need = gpuNeed(t);
      const free = await host.gpuFreeMB?.().catch(() => null);
      if (kvGet(db, 'gpu:paused')) return false;
      if (nextGpuJob()?.id !== t.id) continue;
      const running = gpuRunning();
      if (running.length >= gpuLimit() || !fits(t, at)) return false; // RAM and CPU, beside every running test job
      if (running.length) {
        // Beside running jobs: what they are counted as but haven't claimed yet stays reserved for them. Our own
        // jobs holding the memory is not "GPU busy": no wait clock.
        if (free == null) return false;
        if (free - gpuReserved(running, free) < need) return false;
        kvDel(db, `gpu:wait:${t.id}`);
        gpuCheck = { id: t.id, free };
        return true;
      }
      if (free == null || free >= need) { kvDel(db, `gpu:wait:${t.id}`); gpuCheck = { id: t.id, free }; return true; }
      const since = Number(kvGet(db, `gpu:wait:${t.id}`) || 0);
      if (!since) { kvSet(db, `gpu:wait:${t.id}`, at); log(`gpu busy: ${free} MiB free, ${t.id} needs ${need}`); return false; }
      if (at - since < gpuCfg().waitMinutes * 60e3) return false;
      kvDel(db, `gpu:wait:${t.id}`);
      db.prepare("UPDATE tests SET state = 'running', claimed_at = ? WHERE id = ?").run(now(), t.id);
      await testReport({ id: t.id, report: errorReport(t, `GPU busy: ${free} MiB free, needs ${need} MiB, waited ${gpuCfg().waitMinutes} min`) }).catch(e => log(`test report ${t.id}: ${e.message}`));
    }
  }

  /** `gpu pause [--now]`: hold the GPU queue. --now kills the running job and requeues it (same row: no extra round). */
  async function gpuPause({ now: hard = false } = {}) {
    kvSet(db, 'gpu:paused', 1);
    const running = db.prepare("SELECT id FROM tests WHERE state = 'running' AND gpu = 1 AND host = 'hub'").all();
    if (!hard) return { paused: true, running: running.map(r => r.id) };
    for (const { id } of running) {
      db.prepare("UPDATE tests SET state = 'queued', claimed_at = NULL WHERE id = ?").run(id);
      testSynced(id);
      await host.killTestJob?.(id).catch(e => log(`kill test ${id}: ${e.message}`));
    }
    return { paused: true, requeued: running.map(r => r.id) };
  }
  function gpuResume() { kvDel(db, 'gpu:paused'); pumpSoon(); return { paused: false }; }
  /**
   * An external runner's heartbeat: `{ id, progress }` for the job it runs. The progress (step, latest line, result
   * count; see runner.mjs progressTracker) is kept for the dashboard while the job runs.
   */
  function testHeartbeat({ id, progress } = {}) {
    if (!id || !progress || typeof progress !== 'object') return { ok: true };
    if (!db.prepare("SELECT 1 FROM tests WHERE id = ? AND state = 'running'").get(id)) return { ok: true };
    const { step, line, results } = progress;
    kvSet(db, `test:progress:${id}`, JSON.stringify({ step: String(step || '').slice(0, 16), line: String(line || '').slice(0, 160), results: Number(results) || 0, at: Date.now() }));
    return { ok: true };
  }

  /**
   * A running job's live progress: the external runner's last heartbeat, else the test container's progress.json.
   * Progress from before `claimedAt` belongs to an earlier attempt (requeued) and is ignored.
   */
  function testProgress(id, claimedAt) {
    const since = claimedAt ? Date.parse(claimedAt) : 0;
    let p = null;
    try { p = JSON.parse(kvGet(db, `test:progress:${id}`) || 'null'); } catch {}
    if (!p || p.at < since) p = host.testProgress?.(id) ?? null;
    return p && p.at >= since ? p : null;
  }

  async function gpuStatus() {
    const c = gpuCfg();
    const running = db.prepare("SELECT id, repo, agent, purpose, claimed_at, timeout_s FROM tests WHERE state = 'running' AND gpu = 1 AND host = 'hub'").all();
    const queued = db.prepare("SELECT id, repo, agent, purpose, created_at FROM tests WHERE state = 'queued' AND gpu = 1 AND host = 'hub' ORDER BY created_at").all()
      .map(t => ({ ...t, waiting_since: kvGet(db, `gpu:wait:${t.id}`) ? new Date(Number(kvGet(db, `gpu:wait:${t.id}`))).toISOString() : null }));
    const measured = db.prepare("SELECT key, value FROM kv WHERE key LIKE 'gpu:measured:%'").all().map(r => ({ repo: r.key.slice('gpu:measured:'.length), peaksMB: gpuPeaks(r.key.slice('gpu:measured:'.length)), needMB: measuredNeed(r.key.slice('gpu:measured:'.length)) }));
    const need = (t) => ({ ...t, needMB: gpuNeed(t) });
    return { available: Boolean(await host.gpuAvailable?.()), paused: Boolean(kvGet(db, 'gpu:paused')), freeMB: await host.gpuFreeMB?.().catch(() => null) ?? null, needMB: c.memMB, concurrency: gpuLimit() === Infinity ? null : gpuLimit(), measured, running: running.map(need), queued: queued.map(need) };
  }

  /** Checks a GPU request before it is queued: a GPU on this host and a "gpu" command in hauptling.json. */
  async function checkGpu(cfg) {
    if (!(await host.gpuAvailable?.())) throw new Error('no GPU on this host (GPU tests disabled; see `hauptling doctor`)');
    if (cfg && !Array.isArray(cfg.gpu)) throw new Error('--gpu needs a "gpu": [argv] command in hauptling.json (same {selector} and {junit} placeholders as "test")');
  }
  function gpuRequest(args, cfg) {
    return requestTest({ ...args, gpu: true, gpuMemMB: cfg?.gpuMemMB ?? null });
  }
  /** The oldest queued CPU job whose repo runs fewer CPU jobs than its limit. */
  function nextCpuJob({ external = false } = {}) {
    const running = db.prepare("SELECT COUNT(*) n FROM tests WHERE state = 'running' AND gpu = 0 AND host = 'hub' AND on_host = 0 AND repo = ?");
    const queue = db.prepare(`SELECT q.*, a.base FROM tests q LEFT JOIN agents a ON a.id = q.agent WHERE q.state = 'queued' AND q.gpu = 0 AND q.host = 'hub' AND q.on_host = 0 AND ${ELIGIBLE} ORDER BY (q.purpose = 'main'), q.created_at, q.rowid`).all();  // a full run on main waits behind the gates
    const at = Date.now();
    for (const t of queue) {
      if (external && t.purpose === REPO_CHECK) continue;
      if (running.get(t.repo).n >= repoLimit(t)) continue;
      if (fits(t, at)) return t;
      // No room for it: smaller jobs behind it may go first, until it has waited long enough.
      if (at - Date.parse(t.created_at) >= STARVE_MS) return undefined;
    }
    return undefined;
  }

  /**
   * Why the oldest queued job of each queue hasn't started (host info panel): the checks of `nextCpuJob` and
   * `gpuReady` in their order, read-only. [{ queue, id, repo, agent, waited_s, queued, reason }], a queue with
   * nothing waiting left out.
   */
  async function testWaits(at = Date.now()) {
    const out = [];
    const short = (s) => (s.what === 'RAM' ? `short on RAM: needs ${s.need} MiB, ${s.have} MiB to spare` : `short on cores: needs ${s.need}, ${s.have} idle`);
    const external = 'waits for an external runner (`hauptling runner`)';
    for (const gpu of [0, 1]) {
      const all = db.prepare(`SELECT q.*, a.base, (${A.sql.pausedOrRestarting('a')}) agent_waits, (${A.sql.paused('a')}) agent_paused FROM tests q LEFT JOIN agents a ON a.id = q.agent
        WHERE q.state = 'queued' AND q.gpu = ? AND q.host = 'hub' AND q.on_host = 0 ORDER BY q.created_at, q.rowid`).all(gpu);
      if (!all.length) continue;
      const t = all.find(q => !q.agent_waits);
      const first = t || all[0];
      let reason = null;
      if (!t) reason = `its agent is ${first.agent_paused ? 'paused' : 'restarting'}`;
      else if (!host.runTestJob) reason = external;
      else if (gpu) {
        const running = gpuRunning();
        const s = shortOf(t, at);
        if (kvGet(db, 'gpu:paused')) reason = 'the GPU queue is paused (`hauptling gpu resume`)';
        else if (cfg().gpuRunner === 'host') reason = 'left to the host GPU runner (`hauptling runner --gpu`)';
        else if (running.length >= gpuLimit()) reason = `all ${gpuLimit()} GPU job slots are in use`;
        else if (s) reason = short(s);
        else {
          const need = gpuNeed(t), free = await host.gpuFreeMB?.().catch(() => null) ?? null;
          const held = running.length && free != null ? gpuReserved(running, free) : 0;
          if (running.length && free == null) reason = 'free VRAM is unknown while another GPU job runs';
          else if (free != null && free - held < need) {
            reason = `short on VRAM: needs ${need} MiB, ${free} MiB free${held ? `, ${held} MiB of it held for running jobs` : ` (fails as "GPU busy" after ${gpuCfg().waitMinutes} min)`}`;
          }
        }
      } else {
        const s = shortOf(t, at);
        const cpu = db.prepare("SELECT COUNT(*) n FROM tests WHERE state = 'running' AND gpu = 0 AND host = 'hub' AND on_host = 0").get().n;
        const mine = db.prepare("SELECT COUNT(*) n FROM tests WHERE state = 'running' AND gpu = 0 AND host = 'hub' AND on_host = 0 AND repo = ?").get(t.repo).n;
        if (cpu >= concurrency()) reason = `all ${concurrency()} CPU job slots are in use`;
        else if (mine >= repoLimit(t)) reason = `${t.repo} already runs its limit of ${repoLimit(t)}`;
        else if (s) reason = short(s);
      }
      out.push({ queue: gpu ? 'gpu' : 'cpu', id: first.id, repo: first.repo, agent: first.agent, waited_s: Math.max(0, Math.round((at - Date.parse(first.created_at)) / 1000)), queued: all.length, reason: reason || 'nothing: it starts on the next check' });
    }
    const hostQueued = db.prepare("SELECT * FROM tests WHERE state = 'queued' AND on_host = 1 AND host = 'hub' ORDER BY created_at, rowid").all();
    if (hostQueued.length) {
      const first = hostQueued[0], busy = db.prepare("SELECT id FROM tests WHERE state = 'running' AND on_host = 1 AND host = 'hub'").get();
      const reason = busy ? `host jobs run one at a time; ${busy.id} is running` : !host.runHostJob ? 'this broker runs no host jobs' : null;
      out.push({ queue: 'host', id: first.id, repo: first.repo, agent: first.agent, waited_s: Math.max(0, Math.round((at - Date.parse(first.created_at)) / 1000)), queued: hostQueued.length, reason: reason || 'nothing: it starts on the next check' });
    }
    return out;
  }

  /** Claims the oldest queued job of a queue (CPU: skipping repos at their limit). */
  const grab = (gpu, options) => tx(db, () => {
    const t = gpu ? nextGpuJob() : nextCpuJob(options);
    if (!t) return null;
    t.claimed_at = now();
    db.prepare("UPDATE tests SET state = 'running', claimed_at = ? WHERE id = ?").run(t.claimed_at, t.id);
    if (gpu) gpuStarted(t, gpuCheck?.id === t.id ? gpuCheck.free : null);
    testSynced(t.id);
    return t;
  });
  function jobFor(t) {
    const a = t.agent ? agentRow(t.agent) : null;
    // A worker's own CPU request without a selector runs the tests for what it changed (stage 3).
    // The Docker runner reads a gate's selection policy from the base ref in its checkout.
    const gate = a && t.purpose === 'gate' && !t.selector && !t.gpu && !t.on_host && a.base ? { base: a.base, gate: true } : null;
    const select = a && t.requester === t.agent && t.purpose !== 'gate' && !t.selector && !t.gpu && !t.on_host && a.base ? { base: a.base } : gate;
    const shards = shardsFor(t);
    const checks = t.purpose === 'gate' ? json(kvGet(db, `checks:${t.id}`), null) : null;
    return { id: t.id, repo: t.repo, url: ctx.cloneUrl(a || { repo: t.repo }), sha: t.sha, selector: t.selector, timeout_s: t.timeout_s, artifacts: JSON.parse(t.artifacts), gpu: Boolean(t.gpu), ...(t.on_host ? { host: true } : {}), ...(select ? { select } : {}), ...(shards > 1 ? { shards } : {}), ...(checks ? { checks: checks.checks, checkFrom: checks.from } : {}), ...(t.purpose === REPO_CHECK ? { repoCheck: true, base: t.branch } : {}), claimed_at: t.claimed_at, attempt: t.attempt || 1 };
  }

  /** A full suite slower than this (median, a sharded run counted as its time × shards) is split into shards. */
  const SHARD_OVER_S = 180;
  /**
   * How many shards a starting job runs (PRD "Faster test loop", stage 3): 1 unless it is a full-suite run whose
   * repo and kind has a median test time over SHARD_OVER_S; then the cores free beside the other running jobs, at
   * most `testShards` (default 4). The runner ignores it when the repo declares no "shard" command.
   */
  function shardsFor(t) {
    if (t.selector || t.on_host || t.purpose === REPO_CHECK || !scaling()) return 1;
    const max = cfg().testShards;
    if (!(max > 1)) return 1;
    const times = db.prepare("SELECT report FROM tests WHERE repo = ? AND gpu = ? AND purpose != ? AND on_host = 0 AND state = 'done' AND report IS NOT NULL AND (selector IS NULL OR selector = '') ORDER BY done_at DESC LIMIT 20").all(t.repo, t.gpu ? 1 : 0, REPO_CHECK)
      .map(x => { try { const r = JSON.parse(x.report); return ['pass', 'fail'].includes(r.status) && !r.reused && Number(r.test_s) > 0 ? Number(r.test_s) * (Number(r.shards) || 1) : null; } catch { return null; } });
    const mid = median(times);
    if (mid == null || mid <= SHARD_OVER_S) return 1;
    const res = host.resources();
    const busy = Math.max(Number(res.load1) || 0, localTests().filter(r => r.id !== t.id).reduce((n, r) => n + estimate(r).cores, 0));
    const n = Math.min(max, Math.floor((Number(res.cores) || 0) - busy));
    return n >= 2 ? n : 1;
  }

  async function claim({ wait = 25, gpu = false } = {}) {
    const next = async () => {
      const loading = !gpu && loadLimits();
      if (loading) await loading;
      // GPU: the same gate as the broker's own queue (gpu pause, `gpuConcurrency`, free VRAM).
      if (gpu && !(await gpuReady())) return null;
      return grab(gpu, { external: true });
    };
    let t = await next();
    if (!t && wait > 0) {
      await new Promise(r => { const timer = setTimeout(r, wait * 1000); bus.once('tests', () => { clearTimeout(timer); r(); }); });
      t = await next();
    }
    return { job: t ? jobFor(t) : null };
  }

  async function testReport({ id, report }) {
    const t = db.prepare('SELECT * FROM tests WHERE id = ?').get(id);
    if (!t) throw new Error(`No test ${id}`);
    if (t.state === 'done') throw new Error(`Test ${id} already reported`);
    if (report.sha !== t.sha) throw new Error(`Report is for ${report.sha}, request was ${t.sha}: rejected`);
    if (!['pass', 'fail', 'error', 'timeout'].includes(report.status)) throw new Error('Bad status');
    report = { ...report, id, notes: report.notes?.slice(0, 300), failures: (report.failures || []).slice(0, 20).map(f => ({ ...f, message: String(f.message || '').slice(0, 300), excerpt: String(f.excerpt || '').split('\n').slice(0, 20).join('\n') })) };
    // A job that failed to install or gate: the hosts the egress proxy refused it meanwhile (noise left out).
    if (report.status !== 'pass') {
      let blocked = '';
      try { blocked = host.egressBlocked?.(id, Date.parse(t.claimed_at || t.created_at)) || ''; } catch { /* no attachment */ }
      if (blocked) report = { ...report, blocked, notes: `${report.notes ? `${report.notes} ` : ''}${blocked}` };
    }
    db.prepare("UPDATE tests SET state = 'done', report = ?, done_at = ? WHERE id = ?").run(JSON.stringify(report), now(), id);
    testSynced(id);
    if (t.purpose !== REPO_CHECK) recordCost(t, report);
    if (t.gpu) gpuEnded(id, report.status);
    kvDel(db, `gpu:need:${id}`);
    kvDel(db, `gpu:wait:${id}`);
    kvDel(db, `test:progress:${id}`);
    kvDel(db, `checks:${id}`);
    bus.emit(`test:${id}`);
    await ctx.result(t, report);
    return { ok: true };
  }

  /**
   * The gate jobs of the agent's latest gating of `sha` (from its latest container CPU job on; cancelled ones left
   * out), each with its parsed report (null while queued or running).
   */
  function gateRound(agentId, sha) {
    const rows = db.prepare("SELECT rowid, id, gpu, on_host, state, report FROM tests WHERE agent = ? AND purpose = 'gate' AND sha = ? ORDER BY rowid").all(agentId, sha);
    const start = rows.findLast(x => !x.gpu && !x.on_host)?.rowid ?? 0;
    return rows.filter(x => x.rowid >= start).map(x => ({ ...x, report: x.report ? JSON.parse(x.report) : null })).filter(x => x.report?.status !== 'cancelled');
  }

  /** The latest full-suite job (no selector) of this kind that passed on exactly this commit, or null. */
  function passedOn(repo, sha, gpu, onHost) {
    const rows = db.prepare("SELECT id, report FROM tests WHERE repo = ? AND sha = ? AND gpu = ? AND on_host = ? AND COALESCE(selector, '') = '' AND state = 'done' AND purpose != 'base-check' AND report IS NOT NULL ORDER BY done_at DESC, rowid DESC").all(repo, sha, gpu ? 1 : 0, onHost ? 1 : 0);
    for (const r of rows) { const report = json(r.report, null); if (report?.status === 'pass' && !report.base_failures?.length) return { id: r.id, report }; }
    return null;
  }
  /** The agent's latest finished container gate job on `sha` (its row: report and checks), or null. */
  const lastGate = (agent, sha) => db.prepare("SELECT * FROM tests WHERE agent = ? AND sha = ? AND purpose = 'gate' AND gpu = 0 AND on_host = 0 AND report IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(agent, sha) ?? null;
  /** The agent's newest gate job on `sha`, finished or not (the reconciler's "gate queued/running" checks), or null. */
  const gateOf = (agent, sha) => db.prepare("SELECT * FROM tests WHERE agent = ? AND purpose = 'gate' AND sha = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(agent, sha) ?? null;
  const baseCheck = (gateJob) => db.prepare("SELECT * FROM tests WHERE gate_job = ? AND purpose = 'base-check' ORDER BY rowid DESC LIMIT 1").get(gateJob);
  /** Any queued or running gate job, rerun or base check for this head. */
  const gatePending = (agent, sha) => Boolean(db.prepare(`SELECT 1 FROM tests q LEFT JOIN tests g ON g.id = q.gate_job
    WHERE q.agent = ? AND COALESCE(g.sha, q.sha) = ? AND q.purpose IN ('gate', 'rerun', 'base-check')
    AND q.state IN ('queued', 'running') LIMIT 1`).get(agent, sha));
  /** Queued and running jobs ([{ id, state }]), of one agent and/or of some purposes. */
  function open({ agent = null, purposes = null } = {}) {
    const where = ["state IN ('queued', 'running')"], args = [];
    if (agent) { where.push('agent = ?'); args.push(agent); }
    if (purposes) { where.push(`purpose IN (${purposes.map(() => '?').join(', ')})`); args.push(...purposes); }
    return db.prepare(`SELECT id, state FROM tests WHERE ${where.join(' AND ')}`).all(...args);
  }
  /** Cancels the open jobs of an agent (some purposes only, if given), with `notes` as the reason. */
  function cancelFor(agent, notes, { purposes = null, resumeQueue = true } = {}) {
    cancelTests(open({ agent, purposes }), notes, { resumeQueue });
  }
  /** A worker's own test rounds so far. */
  const rounds = (agent) => db.prepare("SELECT COUNT(*) n FROM tests WHERE agent = ? AND purpose = 'agent'").get(agent).n;
  /** The delegator's reported agents on the hub with queued or running gate work for their head. */
  const gating = (delegator) => db.prepare(`SELECT DISTINCT a.id FROM agents a JOIN tests q ON q.agent = a.id
    LEFT JOIN tests g ON g.id = q.gate_job WHERE a.delegator = ? AND a.host = 'hub' AND ${A.sql.reported('a')}
    AND q.purpose IN ('gate', 'rerun', 'base-check') AND q.state IN ('queued', 'running')
    AND COALESCE(g.sha, q.sha) = a.sha`).all(delegator).map(r => r.id);
  /** A finished job's report replaced (a passing rerun turns its original into a pass). */
  function amend(id, report) {
    db.prepare('UPDATE tests SET report = ? WHERE id = ?').run(JSON.stringify(report), id);
    testSynced(id);
  }

  /**
   * Where test time goes, per repo and kind (PRD "Faster test loop"): medians over the last 20 jobs that ran to a
   * pass or fail. [{ repo, kind: 'cpu'|'gpu'|'host', runs, queue_s, setup_s, install_s, test_s }], slowest first.
   */
  function testTimes() {
    const out = [];
    for (const g of db.prepare("SELECT DISTINCT repo, gpu, on_host FROM tests WHERE state = 'done'").all()) {
      const runs = db.prepare("SELECT created_at, claimed_at, done_at, report FROM tests WHERE repo = ? AND gpu = ? AND on_host = ? AND state = 'done' AND report IS NOT NULL ORDER BY done_at DESC LIMIT 60").all(g.repo, g.gpu, g.on_host)
        .map(t => { const r = json(t.report, null); return r && ['pass', 'fail'].includes(r.status) ? testTiming(t, r) : null; }).filter(Boolean).slice(0, 20);
      if (!runs.length) continue;
      const mid = (k) => median(runs.map(x => x[k]));
      out.push({ repo: g.repo, kind: g.on_host ? 'host' : g.gpu ? 'gpu' : 'cpu', runs: runs.length, queue_s: mid('queue_s'), setup_s: mid('setup_s'), install_s: mid('install_s'), test_s: mid('test_s'), run_s: mid('run_s') });
    }
    return out.sort((a, b) => (b.queue_s + b.run_s) - (a.queue_s + a.run_s));
  }

  function testGet({ id }) {
    const t = db.prepare('SELECT * FROM tests WHERE id = ?').get(id);
    if (!t) throw new Error(`No test ${id}`);
    return { ...t, artifacts: JSON.parse(t.artifacts), report: t.report ? JSON.parse(t.report) : null };
  }

  async function testWait({ id, timeout = 540 }) {
    const done = () => db.prepare('SELECT state FROM tests WHERE id = ?').get(id)?.state === 'done';
    if (!db.prepare('SELECT 1 FROM tests WHERE id = ?').get(id)) throw new Error(`No test ${id}`);
    if (!done()) await new Promise(r => {
      const event = `test:${id}`;
      const finish = () => { clearTimeout(timer); bus.off(event, finish); r(); };
      const timer = setTimeout(finish, timeout * 1000);
      bus.once(event, finish);
    });
    return done() ? testGet({ id }) : { id, state: 'pending', note: 'Still running; wait again.' };
  }

  /**
   * Broker start: cancel ended agents’ jobs; adopt the running jobs whose container still runs or left a result;
   * requeue the rest first in line and remove their containers. → { requeued, adopted? }
   */
  async function recover() {
    const over = db.prepare(`SELECT DISTINCT a.id, a.state FROM agents a JOIN tests t ON t.agent = a.id
      WHERE a.host = 'hub' AND ${A.sql.settled('a')} AND t.state IN ('queued', 'running')`).all();
    for (const a of over) cancelFor(a.id, `agent ${a.state}`, { resumeQueue: false });
    const adopted = [];
    let requeued = 0;
    for (const t of db.prepare("SELECT * FROM tests WHERE state = 'running' AND host = 'hub'").all()) {
      const job = jobFor(t);
      const found = !t.on_host && await host.adoptTestJob?.(job).catch(e => { log(`adopt test ${t.id}: ${e.message}`); return null; });
      if (found) { adopted.push({ job, collect: found.collect }); continue; }
      if (job.repoCheck) {
        await testReport({ id: t.id, report: errorReport(t, 'repo check interrupted by broker restart') });
        continue;
      }
      db.prepare("UPDATE tests SET state = 'queued', claimed_at = NULL WHERE id = ?").run(t.id);
      testSynced(t.id);
      requeued++;
    }
    await host.removeTestContainers?.(adopted.map(x => x.job.id)).catch(e => log(`remove test containers: ${e.message}`));
    if (requeued) log(`requeued ${requeued} test job(s) after restart`);
    if (adopted.length) log(`adopted ${adopted.map(x => x.job.id).join(', ')} after restart`);
    // An adopted GPU job holds the GPU queue until it ends.
    const gpu = adopted.filter(x => x.job.gpu);
    if (gpu.length) pumping.gpu = true;
    const run = ({ job, collect }) => runJob(job, collect).catch(e => log(`test run ${job.id}: ${e.message}`));
    for (const x of adopted.filter(x => !x.job.gpu)) run(x);
    if (gpu.length) Promise.all(gpu.map(run)).then(() => { pumping.gpu = false; return pump(); }).catch(e => log(`test pump: ${e.message}`));
    return { requeued, ...(adopted.length ? { adopted: adopted.length } : {}) };
  }

  return {
    // requests and cancels
    request: requestTest, gpuRequest, checkGpu, cancel: cancelTests, cancelFor, open,
    // the queues
    pump, claim, report: testReport, heartbeat: testHeartbeat, runNow: testRunNow, watch: watchTests, runnerLost, recover,
    gpu: { pause: gpuPause, resume: gpuResume, status: gpuStatus, ready: gpuReady, sample: gpuSample },
    // queries
    get: testGet, wait: testWait, row: view.row, times: testTimes, passedOn, gateRound, lastGate, gateOf, gatePending, baseCheck, rounds, gating, amend,
    // host info
    scale: testScale, waits: testWaits, progress: testProgress, costs: repoTestCosts, counts: testCounts, shardsFor,
    // satellites
    synced: testSynced, sync, mirror,
    views: view,
  };
}
