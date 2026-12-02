import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execTests, HEARTBEAT_MS } from './runner.mjs';

/*
 * `hauptling runner [--gpu]`: an external test runner on the host itself, no container. It claims jobs
 * from the broker (test.claim, runner token), checks the sha out in its own work dir, runs the repo's
 * hauptling.json command through the same execTests as a test container, and reports (test.report).
 * Meant for GPU jobs that a container can't run, such as WebGPU in Chrome on WSL2 (no Vulkan driver
 * there): run it on Windows, set `"gpuRunner": "host"` in the broker's config.json. Repo code then runs
 * unsandboxed on the host, so use it for repos you trust.
 */

const errorReport = (job, notes) => ({ id: job.id, sha: job.sha, status: 'error', passed: 0, failed: 0, skipped: 0, failures: [], duration_s: 0, notes: String(notes).slice(0, 300) });

function git(args, cwd, env) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${(r.stderr || r.error?.message || '').trim().split('\n').pop()}`);
}

/** Runs one claimed job to a report (never throws: failures become an error report). */
export async function runClaimed(job, { root, exec = execTests, checkout = defaultCheckout, onProgress }) {
  const dir = join(root, job.id), out = join(root, `${job.id}-artifacts`);
  rmSync(dir, { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  try { checkout(job, dir); } catch (e) { return errorReport(job, `checkout failed: ${e.message}`); }
  try {
    const report = await exec(dir, { selector: job.selector || '', timeout_s: job.timeout_s || 1800, artifacts: job.artifacts || [], gpu: job.gpu, host: job.host, checks: job.checks || null, checkFrom: job.checkFrom || null }, out, { onProgress });
    return { ...report, id: job.id, sha: job.sha };
  } catch (e) {
    return errorReport(job, `runner: ${e.message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Clones the job's repo into `dir` and checks its sha out. `env` (git credentials) reaches the clone only. */
export function defaultCheckout(job, dir, env) {
  git(['clone', '--quiet', '--no-checkout', job.url, dir], undefined, env);
  git(['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', job.sha], dir);
}

/**
 * Claim → run → report, until `once` has run a job or `stop()` returns true. `call` is the broker client.
 * Heartbeats (test.heartbeat, with the job id and its progress) go out while a job runs: every HEARTBEAT_MS,
 * and on new progress at most every `progressMs`.
 */
export async function runnerLoop({ call, gpu = false, once = false, root, log = () => {}, stop = () => false, ...opts }) {
  mkdirSync(root, { recursive: true });
  log(`runner: claiming ${gpu ? 'GPU' : 'CPU'} jobs; work dir ${root}`);
  while (!stop()) {
    let job;
    try { ({ job } = await call('test.claim', { gpu, wait: 25 })); } catch (e) {
      log(`runner: ${e.message}`);
      await new Promise(r => setTimeout(r, opts.retryMs ?? 10e3));
      continue;
    }
    if (!job) continue;
    log(`runner: ${job.id} ${job.url} ${job.sha.slice(0, 7)}${job.selector ? ` (${job.selector})` : ''}`);
    let progress = null; let sent = 0;
    const beat = () => { sent = Date.now(); call('test.heartbeat', { id: job.id, ...(progress ? { progress } : {}) }).catch(() => {}); };
    const timer = setInterval(beat, HEARTBEAT_MS);
    const onProgress = (p) => { progress = p; if (Date.now() - sent >= (opts.progressMs ?? 5e3)) beat(); };
    let report;
    try { report = await runClaimed(job, { root, ...opts, onProgress }); } finally { clearInterval(timer); }
    log(`runner: ${job.id} ${report.status} (${report.passed} passed, ${report.failed} failed) ${report.notes || ''}`);
    try { await call('test.report', { id: job.id, report }); } catch (e) { log(`runner: report ${job.id}: ${e.message}`); }
    if (once) return report;
  }
}

// ---------- host jobs (PRD "Host tests in the gate") ----------

/** Environment variables a host job keeps (on Windows also what its shell needs); everything else is dropped. */
const KEEP_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_\w+|TZ|TERM|TMPDIR|TMP|TEMP|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\))$/i;
/** Never passed on, even when the name is on the allowlist above. */
const SECRET_ENV = /TOKEN|KEY|SECRET|PASSW|CREDENTIAL|AUTH|HAUPTLING|ANTHROPIC|OPENAI|GEMINI|CLAUDE|CODEX|GITHUB|GH_|GIT_CONFIG/i;

/** The environment a host job runs in: an allowlist of `env` with nothing that looks like a credential. */
export function hostJobEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => v != null && KEEP_ENV.test(k) && !SECRET_ENV.test(k)));
}

const CHILD = join(dirname(fileURLToPath(import.meta.url)), 'host-job.mjs');
/** Install's own cap in execTests, plus slack: the whole child is killed if it outlives the job's timeout by this. */
const HOST_SLACK_S = 900 + 60;
const children = new Set();
let exitHook = false;

/**
 * Runs one host job in a child process (`node src/host-job.mjs`), so the caller's event loop never waits on
 * it: a fresh clone of the sha in `<root>/<id>`, then the repo's "host" command through `execTests`, with a
 * minimal environment (hostJobEnv). `gitEnv` (clone credentials) goes to the child on stdin and is used only
 * for `git clone`. The command is killed at `timeout_s`; the whole child at `timeout_s` + install + slack.
 * `signal` cancels it (the child and its commands are killed). Resolves to the report; never rejects.
 */
export function runHostJob(job, { root, gitEnv = {}, signal, onProgress = () => {}, slackS = HOST_SLACK_S, killGraceMs = 5e3 } = {}) {
  mkdirSync(root, { recursive: true });
  if (!exitHook) { exitHook = true; process.on('exit', () => { for (const c of children) try { c.kill('SIGTERM'); } catch {} }); }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHILD], { env: hostJobEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    children.add(child);
    let report = null, stopped = null, buf = '', err = '';
    const stop = (why) => {
      if (stopped || report) return;
      stopped = why;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, killGraceMs).unref();
    };
    const limit = ((Number(job.timeout_s) || 1800) + slackS) * 1000;
    const timer = setTimeout(() => stop({ status: 'timeout', notes: `host job killed after ${Math.round(limit / 1000)}s` }), limit);
    const onAbort = () => stop({ status: 'error', notes: 'cancelled' });
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.progress) onProgress(m.progress);
        if (m.report) report = m.report;
      }
    });
    child.stderr.on('data', (d) => { err = (err + d).slice(-600); });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ job, root, gitEnv }));
    const done = (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      children.delete(child);
      // A killed child leaves its checkout behind.
      rmSync(join(root, job.id), { recursive: true, force: true, maxRetries: 3 });
      if (report && !stopped) return resolve({ ...report, id: job.id, sha: job.sha });
      const log_path = join(root, `${job.id}-artifacts`, 'test.log');
      if (stopped) return resolve({ ...errorReport(job, stopped.notes), status: stopped.status, log_path });
      resolve({ ...errorReport(job, `host job exited (${code}) without a report: ${err.trim().split('\n').pop() || ''}`), log_path });
    };
    child.on('error', (e) => { err += e.message; });
    child.on('close', done);
  });
}
