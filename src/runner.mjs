import { spawn } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildGraph, gateSelectionConfig, listCode, selectTests } from './affected.mjs';
import { detect, fill } from './detect.mjs';
import { markComplete, pythonEnv, treeDirs } from './depcache.mjs';
import { parseJunit } from './junit.mjs';
import { repoCheckFailure, repoCheckPreflight } from './repo-check.mjs';

/*
 * Deterministic test execution (no LLM), inside a fresh test container (`hauptling test-exec`), or on the host
 * for an external runner and the broker's host jobs (src/host-runner.mjs).
 * The broker has already checked the sha out at /work; this runs the detected (or hauptling.json)
 * install and test commands, reads JUnit when available, collects artifacts and writes
 * /artifacts/report.json.
 */

/** A line that reports one test result: lab gate (`ok   x` / `FAIL x`), TAP (`ok 3`, `not ok 3`), node:test and mocha (✔ ✖). */
const RESULT = /^\s*(ok\b|not ok\b|FAIL\b|✔|✖|✓|✗|PASS\b)/;

/**
 * Live progress of a job, written to <out>/progress.json as output arrives (at most every `every` ms) and passed to
 * `onProgress`: { step: 'install' | 'tests', line, results: result lines seen, at }. `line` is the latest result line,
 * or before the first one the latest non-empty line.
 */
export function progressTracker(out, { onProgress = () => {}, every = 1000, now = Date.now } = {}) {
  let p = { step: 'install', line: '', results: 0, at: now() };
  let partial = ''; let last = 0;
  const emit = (force) => {
    if (!force && now() - last < every) return;
    last = now();
    p = { ...p, at: last };
    try { writeFileSync(join(out, 'progress.json'), JSON.stringify(p)); } catch {}
    onProgress(p);
  };
  return {
    step(step) { p = { ...p, step, line: '', results: 0 }; partial = ''; emit(true); },
    take(chunk) {
      const lines = (partial + chunk).split(/\r?\n|\r/);
      partial = lines.pop();
      for (const l of lines) {
        const t = l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
        if (!t) continue;
        const result = RESULT.test(t);
        if (result) p.results++;
        if (result || !p.results) p.line = t.slice(0, 160);
      }
      emit(false);
    },
    flush() { emit(true); },
    get current() { return p; },
  };
}

/** Kill functions of the commands running now (a host job's child process kills them all when it is stopped). */
const running = new Set();
/** Kills every command `execTests` is running in this process, process groups included. */
export function killRunning() { for (const kill of running) kill(); }

function run(argv, { cwd, timeout, log, onData = () => {}, env: extra = {} }) {
  return new Promise((resolve) => {
    const started = Date.now();
    // Windows (host runner): npm & co. are .cmd shims, so go through the shell; no process groups there.
    const win = process.platform === 'win32';
    const child = win
      ? spawn(argv.map(a => (/[\s"&|<>^]/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a)).join(' '), [], { cwd, env: { ...process.env, CI: '1', ...extra }, stdio: ['ignore', 'pipe', 'pipe'], shell: true, windowsHide: true })
      : spawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, CI: '1', ...extra }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const kill = () => { try { if (win) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); else process.kill(-child.pid, 'SIGKILL'); } catch {} };
    running.add(kill);
    let out = '', stdout = '';
    // The log grows as output arrives, so the watchdog and the dashboard see a live job.
    const take = (d) => { out += d; if (out.length > 4 << 20) out = out.slice(-2 << 20); try { appendFileSync(log, d); } catch {} onData(String(d)); };
    child.stdout.on('data', (d) => { stdout += d; if (stdout.length > 4 << 20) stdout = stdout.slice(-2 << 20); take(d); });
    child.stderr.on('data', take);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeout * 1000);
    child.on('error', (e) => { out += `\n${e.message}`; });
    child.on('close', (code) => {
      running.delete(kill);
      clearTimeout(timer);
      resolve({ code, timedOut, out, stdout, secs: (Date.now() - started) / 1000 });
    });
  });
}

/** Copies files matching the job's artifact globs (relative to the checkout) into <root>/<id>-artifacts. */
export function collectArtifacts(dir, globs, dest) {
  const out = [];
  for (const pattern of globs || []) {
    if (pattern.startsWith('/') || pattern.includes('..')) continue;
    for (const rel of globSync(pattern, { cwd: dir })) {
      mkdirSync(dirname(join(dest, rel)), { recursive: true });
      cpSync(join(dir, rel), join(dest, rel), { recursive: true });
      out.push(join(dest, rel));
      if (out.length >= 200) return out;
    }
  }
  return out;
}

export const HEARTBEAT_MS = 30e3;

/**
 * Touches <out>/heartbeat now and every `every` ms until the returned stop() is called: the broker's
 * test watchdog takes a job whose log and heartbeat both stay unchanged for `testStallSec` as hung.
 */
export function heartbeat(out, every = HEARTBEAT_MS) {
  const beat = () => { try { writeFileSync(join(out, 'heartbeat'), `${Date.now()}\n`); } catch {} };
  beat();
  const timer = setInterval(beat, every);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Runs install + tests in `dir`; writes the log, progress.json and artifacts into `out`, with a heartbeat while it
 * runs. `onProgress(p)` gets each progress update (see progressTracker).
 */
export async function execTests(dir, opts, out, { onProgress } = {}) {
  mkdirSync(out, { recursive: true });
  const stop = heartbeat(out);
  const progress = progressTracker(out, { onProgress });
  try {
    let report = await runTests(dir, opts, out, progress);
    // A plan task's checks (PRD "Software Factory" part 4): only worth running once the suite passed.
    if (opts.checks?.length && opts.checkFrom && report.status === 'pass') {
      progress.step('checks');
      report = applyChecks(report, await runChecks(dir, { checks: opts.checks, from: opts.checkFrom, timeout_s: opts.timeout_s }, out));
    }
    return { ...report, ...cgroupUsage() };
  } finally { stop(); progress.flush(); }
}

/** Output that says a test command ran no tests (node:test, pytest, jest/vitest, mocha, cargo, unittest). */
const ZERO_TESTS = /^\s*#\s*tests\s+0\b|collected 0 items|no tests ran|no tests found|no test files found|^\s*0 passing\b|running 0 tests|\bRan 0 tests\b/im;
/** Test files: kept from the head when the checks run on the start point. */
export const TESTISH = /(^|\/)(tests?|spec|specs|__tests__)\/|[._-](test|spec)s?\.[a-z0-9]+$/i;

/**
 * Honest checks: each check command runs on the head (it must pass) and on the task's start point `from` with the
 * head's test files and the files the checks name (so the tests the task added run against the old code; there it
 * must fail). Returns { checks: [{argv, head, start, zero, tail?}], checks_changed: check files that existed at
 * `from` and the task changed }. The working tree is put back to the head afterwards.
 */
export async function runChecks(dir, { checks, from, timeout_s = 600 }, out) {
  const log = join(out, 'checks.log');
  const step = (argv) => run(argv, { cwd: dir, timeout: Math.min(Number(timeout_s) || 600, 1800), log });
  const git = async (args) => { const r = await run(['git', ...args], { cwd: dir, timeout: 120, log }); if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.out.trim().split('\n').pop()}`); return r.stdout; };
  const results = checks.map(argv => ({ argv }));
  for (const c of results) {
    const r = await step(c.argv);
    c.head = r.code === 0 && !r.timedOut ? 'pass' : 'fail';
    c.zero = ZERO_TESTS.test(r.out);
    if (c.head === 'fail') c.tail = r.out.trim().split('\n').slice(-15).join('\n');
  }
  const named = new Set(checks.flat());
  const keep = (f) => TESTISH.test(f) || named.has(f);
  let changed;
  try {
    changed = (await git(['diff', '--name-status', '--no-renames', from, 'HEAD'])).split('\n').filter(Boolean).map(l => { const [st, ...f] = l.split('\t'); return { st: st[0], f: f.join('\t') }; });
  } catch (e) { return { checks: results, checks_error: `start point ${String(from).slice(0, 12)}: ${e.message}`.slice(0, 300) }; }
  const back = changed.filter(x => !keep(x.f));
  try {
    for (const x of back.filter(y => y.st === 'A')) rmSync(join(dir, x.f), { force: true });
    const restore = back.filter(y => y.st !== 'A').map(y => y.f);
    for (let i = 0; i < restore.length; i += 200) await git(['checkout', '--quiet', from, '--', ...restore.slice(i, i + 200)]);
    for (const c of results) { const r = await step(c.argv); c.start = r.code === 0 && !r.timedOut ? 'pass' : 'fail'; }
  } catch (e) { results.forEach(c => { c.start ??= null; }); results.error = e.message; }
  finally { await git(['checkout', '--quiet', '--force', 'HEAD', '--', '.']).catch(() => {}); }
  return { checks: results, checks_changed: changed.filter(x => x.st === 'M' && keep(x.f)).map(x => x.f).slice(0, 50), ...(results.error ? { checks_error: String(results.error).slice(0, 300) } : {}) };
}

/** A passing suite's report with its checks: a check failing on the head fails the gate; one proving nothing is a note. */
export function applyChecks(report, c) {
  const failed = c.checks.filter(x => x.head !== 'pass');
  const weak = c.checks.filter(x => x.head === 'pass' && (x.zero || x.start === 'pass')).map(x => `${x.argv.join(' ')}: ${x.zero ? 'ran zero tests' : 'passes on the start point too'}`);
  const out = { ...report, checks: c.checks.map(({ tail: _t, ...x }) => x), ...(c.checks_changed?.length ? { checks_changed: c.checks_changed } : {}), ...(weak.length ? { checks_weak: weak } : {}), ...(c.checks_error ? { checks_error: c.checks_error } : {}) };
  if (!failed.length) return out;
  return { ...out, status: 'fail', failed: (report.failed || 0) + failed.length, failures: [...(report.failures || []), ...failed.map(x => ({ test_id: `check: ${x.argv.join(' ')}`, loc: '', message: 'the task\'s check fails on its head', excerpt: x.tail || '' }))] };
}

/**
 * What this job's container used, from its cgroup (v2): `{ resources: { mem_peak_mb, cpu_s } }`, or nothing
 * outside a container. The broker sizes the repo's next jobs from it (PRD "Tests scale with the host").
 */
export function cgroupUsage(root = '/sys/fs/cgroup') {
  try {
    const peak = Number(readFileSync(join(root, 'memory.peak'), 'utf8'));
    const usec = Number(/^usage_usec (\d+)/m.exec(readFileSync(join(root, 'cpu.stat'), 'utf8'))?.[1]);
    if (!(peak > 0) || !(usec >= 0)) return {};
    return { resources: { mem_peak_mb: Math.ceil(peak / 2 ** 20), cpu_s: Math.round(usec / 1e4) / 100 } };
  } catch { return {}; }
}

/** JUnit of several shards → one result: summed counts, failures in shard order. */
function mergeShards(results) {
  const sum = { passed: 0, failed: 0, skipped: 0, failures: [] };
  for (const r of results) { sum.passed += r.passed || 0; sum.failed += r.failed || 0; sum.skipped += r.skipped || 0; sum.failures.push(...(r.failures || [])); }
  return sum;
}

/**
 * Selection for a worker's own request (stage 3): the repo's "related" command, else CodeGraph's `affected`,
 * with the changed files; { selector, selected } or null (run the full suite).
 */
async function select(dir, cfg, changedFile, step) {
  let files;
  try { files = readFileSync(changedFile, 'utf8').split('\n').map(f => f.trim()).filter(Boolean); } catch { return null; }
  if (!files.length) return null;
  // stdout only: a warning on stderr (Node behind a proxy prints one) is not a picked test.
  const lines = (r) => (r.code === 0 && !r.timedOut ? r.stdout.split('\n').map(l => l.trim()).filter(Boolean) : []);
  if (cfg.related) {
    const picked = lines(await step(fill(cfg.related, { files }), 120));
    return picked.length ? { selector: picked.join(' '), selected: `related: ${picked.length}` } : null;
  }
  if (existsSync(join(dir, '.codegraph', 'codegraph.db'))) {
    await step(['codegraph', 'sync', '.'], 300);
    const picked = lines(await step(['codegraph', 'affected', '--quiet', ...files], 120)).filter(l => !l.includes(' '));
    return picked.length ? { selector: picked.join(' '), selected: `codegraph: ${picked.length}` } : null;
  }
  return null;
}

/**
 * Gate selection (PRD "Test audit and a leaner gate", picked 3): the test files that reach the changed files through
 * the import graph; `{ selector, selected }`, or `{ selected: 'full suite: why' }` for the full suite.
 */
export function gateSelect(dir, changedFile, { roots, fullOn }) {
  let changed;
  try { changed = readFileSync(changedFile, 'utf8').split('\n').map(f => f.trim()).filter(Boolean); } catch { return { selected: 'full suite: no changed list' }; }
  const read = (f) => readFileSync(join(dir, f), 'utf8');
  const graph = buildGraph(listCode(dir, roots), read);
  const r = selectTests({ changed, graph, fullOn, read });
  if (r.full) return { selected: `full suite: ${r.why}` };
  return { selected: r.selected, ...(r.tests.length ? { selector: r.tests.join(' ') } : {}) };
}

async function runTests(dir, { selector = '', timeout_s = 1800, artifacts = [], gpu = false, host = false, depsReady = false, treeOut = null, shards = 1, changedFile = null, gatePolicy = null, repoCheck = false }, out, progress) {
  const log = join(out, 'test.log');
  const t0 = Date.now();
  const base = { passed: 0, failed: 0, skipped: 0, failures: [], artifacts: [], log_path: log };
  let cfg;
  try { cfg = detect(dir); }
  catch (e) {
    if (!repoCheck) throw e;
    cfg = { error: e.message.slice(0, 300) };
  }
  if (repoCheck) {
    for (const key of ['install', 'test']) {
      if (cfg[key] != null && (!Array.isArray(cfg[key]) || !cfg[key].length || cfg[key].some(arg => typeof arg !== 'string'))) {
        cfg = { error: `"${key}" must be an argv array in hauptling.json` };
        break;
      }
    }
    const preflight = { ...repoCheckPreflight(dir, cfg), error: cfg.error };
    writeFileSync(join(out, 'repo-check.json'), JSON.stringify(preflight));
    // Keep the preflight visible to the caller before running any checkout command.
    const proceed = join(out, 'repo-check-proceed');
    const deadline = Date.now() + 60e3;
    while (!existsSync(proceed) && Date.now() < deadline) await delay(100);
    if (!existsSync(proceed)) return { ...base, status: 'error', duration_s: 0, notes: 'repo check preflight was not acknowledged' };
    if (cfg.error) return { ...base, status: 'error', duration_s: 0, notes: cfg.error };
    selector = preflight.selector;
  }
  // Python installs into a user base in the checkout (cacheable; Ubuntu's pip refuses system installs). Containers only.
  const env = cfg.deps === 'python' && !host ? pythonEnv(dir) : {};
  const step = async (argv, timeout) => run(argv, { cwd: dir, timeout, log, env, onData: progress.take });
  const finish = (report) => ({ ...report, artifacts: artifacts.length ? collectArtifacts(dir, artifacts, out) : [] });
  const testArgv = host ? cfg.host : gpu ? cfg.gpu : cfg.test;
  let r, install_s = 0;
  const noTests = () => {
    const notes = host ? 'No "host": [argv] command in hauptling.json' : gpu ? 'No "gpu": [argv] command in hauptling.json' : 'No test command detected; add hauptling.json with "test": [argv]';
    return { ...base, status: 'error', duration_s: install_s, notes };
  };
  if (!testArgv && !repoCheck) return noTests();
  if (depsReady) base.deps = 'cached';
  else if (cfg.install) {
    progress.step('install');
    r = await step(cfg.install, 900);
    install_s = (Date.now() - t0) / 1000;
    if (r.code !== 0) {
      const status = repoCheck && r.timedOut ? 'timeout' : 'error';
      const details = repoCheck ? repoCheckFailure(cfg.install, r) : null;
      return { ...base, status, duration_s: install_s, install_s, test_s: 0,
        notes: `install failed (${cfg.install.join(' ')}): ${r.out.trim().split('\n').pop()}`.slice(0, 300),
        ...(details ? { checkFailure: `Install: ${details.failure}`, missingTools: details.missing } : {}) };
    }
    // Saved before any test runs, so nothing a test writes ends up in the cache (PRD "Faster test loop", stage 2).
    if (treeOut) {
      const dirs = treeDirs(dir, cfg);
      const c = dirs.length ? await run(['cp', '-a', '--parents', ...dirs, join(treeOut, 'tree')], { cwd: dir, timeout: 600, log: join(out, 'cache.log') }) : null;
      if (c?.code === 0) { markComplete(treeOut, dirs); base.deps = 'saved'; }
    }
  }
  if (!testArgv) return noTests();
  if (!selector && changedFile && !gpu && !host) {
    let picked;
    if (gatePolicy) {
      const policy = gateSelectionConfig(gatePolicy);
      if (!policy) picked = { selected: 'full suite: invalid gate selection policy' };
      else if (!testArgv.some(arg => arg.includes('{selector}'))) picked = { selected: 'full suite: test command has no selector' };
      else picked = await Promise.resolve().then(() => gateSelect(dir, changedFile, policy)).catch(() => ({ selected: 'full suite: selection failed' }));
      if (picked.selected.startsWith('gate: 0 of')) {
        return finish({ ...base, status: 'pass', duration_s: 0, selected: picked.selected, notes: 'no tests selected for this change' });
      }
    } else picked = await select(dir, cfg, changedFile, step).catch(() => null);
    if (picked) { selector = picked.selector; base.selected = picked.selected; }
    else base.selected = 'full suite';
  }
  const junit = join(dir, '.hauptling-junit.xml');
  const n = !selector && cfg.shard && shards > 1 ? Math.floor(shards) : 1;
  progress.step('tests');
  if (n > 1) {
    // Shards (stage 3): the repo's own --shard, N at once in this container; one merged report.
    const parts = await Promise.all(Array.from({ length: n }, (_, i) => {
      const jx = join(dir, `.hauptling-junit-${i + 1}.xml`);
      const argv = fill(cfg.shard, { junit: jx, index: i + 1, total: n });
      return step(argv, timeout_s).then(res => ({ res, argv, jx }));
    }));
    const duration_s = (Date.now() - t0) / 1000;
    Object.assign(base, { install_s, test_s: Math.max(0, duration_s - install_s), shards: n });
    if (parts.some(p => p.res.timedOut)) return finish({ ...base, status: 'timeout', duration_s, notes: `a shard timed out after ${timeout_s}s` });
    const results = parts.map(({ res, argv, jx }) => {
      const path = cfg.junit ? cfg.junit.replaceAll('{junit}', jx) : null;
      const resolved = path && !isAbsolute(path) ? join(dir, path) : path;
      if (resolved && existsSync(resolved)) return { ...parseJunit(readFileSync(resolved, 'utf8'), { log: res.out }), code: res.code, junit: true };
      return { passed: 0, failed: res.code === 0 ? 0 : 1, skipped: 0, code: res.code, junit: false, failures: res.code === 0 ? [] : [{ test_id: argv.join(' '), loc: '', message: `exit code ${res.code}`, excerpt: res.out.trim().split('\n').slice(-20).join('\n') }] };
    });
    const m = mergeShards(results);
    const status = results.every(x => x.code === 0) && m.failed === 0 ? 'pass' : m.failed ? 'fail' : 'error';
    return finish({ ...base, ...m, status, duration_s, notes: `${n} shards: ${cfg.shard.join(' ')}`.slice(0, 300) });
  }
  const argv = fill(testArgv, { selector: selector || cfg.defaultSelector || '', junit });
  r = await step(argv, timeout_s);
  const duration_s = (Date.now() - t0) / 1000;
  // Where the job's time went (PRD "Faster test loop"): the broker adds the wait in the queue and the clone.
  Object.assign(base, { install_s, test_s: Math.max(0, duration_s - install_s) });
  if (r.timedOut) return finish({ ...base, status: 'timeout', duration_s, notes: `timed out after ${timeout_s}s` });
  const details = repoCheck && r.code !== 0 ? repoCheckFailure(argv, r) : null;
  if (details) base.missingTools = details.missing;
  const junitPath = cfg.junit ? cfg.junit.replaceAll('{junit}', junit) : null;
  const resolved = junitPath && !isAbsolute(junitPath) ? join(dir, junitPath) : junitPath;
  if (resolved && existsSync(resolved)) {
    const j = parseJunit(readFileSync(resolved, 'utf8'), { log: r.out });
    const status = r.code === 0 && j.failed === 0 ? 'pass' : j.failed ? 'fail' : 'error';
    if (details && !j.failed) base.checkFailure = details.failure;
    return finish({ ...base, ...j, status, duration_s, notes: status === 'error' ? `exit ${r.code} with no failing tests in JUnit` : `${cfg.source}: ${argv.join(' ')}`.slice(0, 300) });
  }
  const tail = r.out.trim().split('\n').slice(-20).join('\n');
  if (details) base.checkFailure = details.failure;
  return finish({ ...base, status: r.code === 0 ? 'pass' : 'fail', duration_s, failures: r.code === 0 ? [] : [{ test_id: argv.join(' '), loc: '', message: `exit code ${r.code}`, excerpt: tail }], notes: 'no JUnit output; result from exit code' });
}
