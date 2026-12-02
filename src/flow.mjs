// Flows (PRD "Flows"): a worker's model writes a short script, this runs its many calls, and only a digest of
// about 2 KB goes back into the model's context. Runs inside the worker's container (baked into the image).
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULTS = { concurrency: 8, timeout: 60, retries: 0, idempotentRetries: 2, abortAfter: 20, threshold: 0.8, backoffMs: 500 };
export const MAXIMA = { concurrency: 32, timeout: 600, retries: 5 };
export const DIGEST_MAX = 2048;
const INLINE_MAX = 256; // a result up to this many bytes of JSON stays in the ledger line; a larger one gets a file
const OUTPUT_MAX = 1 << 20; // per stream, of one sh() call
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

export const HELP = `hauptling flow — run many calls from a script; only a short digest comes back to you.

Use it when the same operation runs over many items (more than about 10). Don't loop over them with your own tool calls.

  hauptling flow run <script.mjs> [--id ID] [--fresh]   starts it and returns at once. End your turn after: the result
                                                        arrives as mail. Don't report while a flow runs.
  hauptling flow status [ID]                            progress, or the digest once it ended

The script (plain Node ESM, any path in your clone):

  export default async function ({ map, sh, http, decide, fail }) {
    const files = (await sh('git ls-files "*.md"')).stdout.trim().split('\\n');
    await map(files, async (file) => {
      const { stdout } = await sh(['wc', '-l', file]);      // an array runs without a shell: use it for item values
      if (Number(stdout.split(' ')[0]) > 500) fail('over 500 lines');
      return { file };                                      // stored in the ledger, never shown to you
    }, { concurrency: 8 });
  }

  map(items, fn, opts)   runs fn(item, { key, attempt, signal }) for every item. opts: name, id (item => key),
                         concurrency (8), timeout in s per item (60), idempotent (true: a failed item is tried
                         2 more times), retries. An item fails when fn throws. Returns [{ key, status, value, error }].
  sh(cmd, opts)          string: bash -c; array: argv. Returns { code, stdout, stderr }; throws on a non-zero exit
                         unless { check: false }. opts: cwd, input.
  http(url, opts)        fetch. Returns { status, headers, text, json() }; throws on a non-2xx status unless
                         { check: false }. opts: method, headers, body, json (sent as a JSON body).
  decide.yesno(input, test)           → { answer: true|false, p }   test: a RegExp or a function of the input
  decide.choice(input, { name: test, … })   → { answer: name, p }   first matching option; none: "needs a look"
  decide.score(input, fn, [min, max]) → { answer: number, p }       outside the range: "needs a look"
      A test may be { when: test, means: 'definition' } (when is optional). If the code test doesn't settle it, a local
      model answers from the definition (adds model to the result); p under 0.8 or no local model: "needs a look".
      yesno: a RegExp that doesn't match, or a function returning undefined, leaves it open. choice: no option's
      test matches. score: the function returns no number.
  fail(message)          fails the current item with that message (never retried).

Every item ends as ok, failed or "needs a look" in .hauptling/flows/<id>/ledger.jsonl (results there, or in out/).
Running the same script again skips the items that are ok and retries the rest; --fresh starts over.
The flow stops by itself when its first 20 items all fail. To answer a question from the results, read the ledger
with a command (jq, node), not into your context.`;

export class FlowFail extends Error {}
export class NeedsLook extends Error {}
export class FlowAbort extends Error {}

const scope = new AsyncLocalStorage(); // the running item: sh() and http() end with its timeout
const lastLine = (s) => String(s).trim().split('\n').pop().slice(0, 160);

/** Runs a command: a string through `bash -c`, an array as argv. Killed (with its children) when the item times out. */
export function sh(cmd, { check = true, cwd, input } = {}) {
  const signal = scope.getStore()?.signal;
  const argv = Array.isArray(cmd) ? cmd.map(String) : ['bash', '-c', String(cmd)];
  return new Promise((ok, no) => {
    if (signal?.aborted) return no(signal.reason);
    const p = spawn(argv[0], argv.slice(1), { cwd, detached: true, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => { if (stdout.length < OUTPUT_MAX) stdout += d; });
    p.stderr.on('data', (d) => { if (stderr.length < OUTPUT_MAX) stderr += d; });
    if (input != null) { p.stdin.on('error', () => {}); p.stdin.end(String(input)); }
    const kill = () => { try { process.kill(-p.pid, 'SIGKILL'); } catch {} };
    signal?.addEventListener('abort', kill, { once: true });
    p.on('error', (e) => no(new FlowFail(`${argv[0]}: ${e.code || e.message}`)));
    p.on('close', (code) => {
      signal?.removeEventListener('abort', kill);
      if (signal?.aborted) return no(signal.reason);
      if (check && code !== 0) return no(new FlowFail(`exit ${code}${stderr.trim() || stdout.trim() ? `: ${lastLine(stderr.trim() ? stderr : stdout)}` : ''}`));
      ok({ code, stdout, stderr });
    });
  });
}

/** fetch with the item's timeout. In a worker it goes through the egress allowlist like any other request. */
export async function http(url, { check = true, json, headers = {}, body, ...rest } = {}) {
  const signal = scope.getStore()?.signal;
  if (json !== undefined) { body = JSON.stringify(json); headers = { 'content-type': 'application/json', ...headers }; rest.method ||= 'POST'; }
  let r;
  try { r = await fetch(url, { ...rest, headers, body, signal }); } catch (e) {
    if (signal?.aborted) throw signal.reason;
    throw new FlowFail(`${e.cause?.code || e.message}`);
  }
  const text = await r.text();
  if (check && !r.ok) throw new FlowFail(`HTTP ${r.status}`);
  return { status: r.status, headers: Object.fromEntries(r.headers), text, json: () => JSON.parse(text) };
}

export function fail(message) { throw new FlowFail(String(message || 'failed')); }

/**
 * Typed judgments (PRD "Flows", Judgment). A test is a RegExp or a function of the input, decided by code (probability
 * 1), or `{ when: test, means: 'definition' }`: when the code test doesn't settle it (a RegExp that doesn't match, a
 * function returning undefined or null, no option matching, no `when`), `ask` gets a local model's answer from the
 * definition (PRD "Local models"; a decision model first, PRD "Decision models"). An answer under the threshold (a
 * calibrated question's own, else the flow's), or none, becomes "needs a look".
 * `ask(question)` → {answer, p, model, threshold?} or {fallback}; without it there is no model.
 */
export function createDecide({ threshold = DEFAULTS.threshold, ask = null } = {}) {
  const spec = (t) => (t && typeof t === 'object' && !(t instanceof RegExp) ? t : { when: t });
  const run = async (test, input) => {
    if (test instanceof RegExp) return test.test(String(input));
    if (typeof test === 'function') return test(input);
    throw new Error('decide needs a RegExp or a function to test with, or { means: \'definition\' } for a local model');
  };
  const settle = (r, need = threshold) => { if (!(r.p >= need)) throw new NeedsLook(`unsure (p ${r.p}${need !== threshold ? `, calibrated threshold ${need > 1 ? 'never reached' : need}` : ''})`); return r; };
  async function model(input, question) {
    if (!ask) throw new NeedsLook('no local model here');
    const left = (scope.getStore()?.deadline ?? Infinity) - Date.now() - 2000; // answer before the item times out
    let r;
    try {
      r = await ask({ ...question, input: typeof input === 'string' ? input : JSON.stringify(input) ?? String(input), ...(Number.isFinite(left) ? { timeoutMs: Math.max(1000, left) } : {}) });
    } catch (e) { throw new NeedsLook(`no local answer (${lastLine(e.message)})`); }
    if (!r || r.fallback) throw new NeedsLook(`no local answer (${r?.fallback || 'empty'})`);
    return settle({ answer: r.answer, p: r.p, model: r.model }, typeof r.threshold === 'number' ? r.threshold : threshold);
  }
  return {
    async yesno(input, test) {
      const { when, means } = spec(test);
      if (!means) return settle({ answer: Boolean(await run(when, input)), p: 1 });
      if (when !== undefined) {
        const v = await run(when, input);
        if (when instanceof RegExp ? v : v !== undefined && v !== null) return settle({ answer: Boolean(v), p: 1 });
      }
      return model(input, { kind: 'yesno', means });
    },
    async choice(input, options) {
      const all = Object.entries(options || {}).map(([name, test]) => ({ name, ...spec(test) }));
      for (const o of all) if (!(o.means && o.when === undefined) && await run(o.when, input)) return settle({ answer: o.name, p: 1 });
      if (!all.some(o => o.means)) throw new NeedsLook('no option matched');
      return model(input, { kind: 'choice', options: all.map(({ name, means }) => ({ name, means })) });
    },
    async score(input, fn, [min, max] = [0, 1]) {
      const { when, means } = spec(fn);
      const v = means && when === undefined ? undefined : await run(when, input);
      if (means && (v === undefined || v === null || !Number.isFinite(Number(v)))) return model(input, { kind: 'score', means, range: [min, max] });
      const n = Number(v);
      if (!Number.isFinite(n) || n < min || n > max) throw new NeedsLook(`score outside ${min}–${max}`);
      return settle({ answer: n, p: 1 });
    },
  };
}

const clamp = (v, lo, hi, what) => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${what} must be a number`);
  return Math.min(hi, Math.max(lo, n));
};

/** The repo's maxima: hauptling.json `"flow": { "maxConcurrency", "maxTimeout", "maxRetries" }` over the defaults. */
export function loadLimits(cwd = process.cwd()) {
  let f = {};
  try { f = JSON.parse(readFileSync(join(cwd, 'hauptling.json'), 'utf8')).flow || {}; } catch {}
  const pos = (v, d) => (Number(v) > 0 ? Number(v) : d);
  return { concurrency: pos(f.maxConcurrency, MAXIMA.concurrency), timeout: pos(f.maxTimeout, MAXIMA.timeout), retries: Number(f.maxRetries) >= 0 ? Number(f.maxRetries) : MAXIMA.retries };
}

export const flowDir = (cwd, id) => join(cwd, '.hauptling', 'flows', id);

/** key → its last ledger line. */
export function readLedger(dir) {
  let text = '';
  try { text = readFileSync(join(dir, 'ledger.jsonl'), 'utf8'); } catch {}
  return parseLedger(text);
}
/** A ledger's text → key → its last line (also the broker's, reading a script map's ledger). */
export function parseLedger(text) {
  const seen = new Map();
  for (const line of String(text || '').split('\n')) {
    if (!line) continue;
    try { const e = JSON.parse(line); seen.set(e.key, e); } catch {} // a line cut off by a killed run
  }
  return seen;
}

/**
 * One run of a flow in `dir`: the script's API, plus the counts and the ledger behind it.
 * Items that an earlier run finished as ok are skipped (their stored result is what `map` returns for them).
 * `sample`: each `map` call does only its first that many items (a script map's sample run, PRD "Software Factory" 5).
 */
export function createRun({ dir, limits = MAXIMA, defaults = DEFAULTS, sample = null, ask = null } = {}) {
  mkdirSync(join(dir, 'out'), { recursive: true });
  const ledger = readLedger(dir);
  const keys = new Set(); // every item this run was asked to do
  const c = { total: 0, skipped: 0, attempted: 0, okNow: 0 };
  let maps = 0, files = ledger.size, aborted = false;

  const record = (e) => { ledger.set(e.key, e); appendFileSync(join(dir, 'ledger.jsonl'), `${JSON.stringify(e)}\n`); };
  const stored = (e) => (e.out ? JSON.parse(readFileSync(join(dir, e.out), 'utf8')) : e.value);

  async function one(item, fn, key, { timeout, retries, backoffMs }) {
    const t0 = Date.now();
    for (let attempt = 1; ; attempt++) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error(`timeout after ${timeout}s`)), timeout * 1000);
      const gone = new Promise((_, no) => ac.signal.addEventListener('abort', () => no(ac.signal.reason), { once: true }));
      try {
        const value = await Promise.race([scope.run({ signal: ac.signal, deadline: Date.now() + timeout * 1000 }, () => fn(item, { key, attempt, signal: ac.signal })), gone]);
        const e = { key, status: 'ok', attempts: attempt, ms: Date.now() - t0 };
        const json = value === undefined ? undefined : JSON.stringify(value);
        if (json !== undefined && json.length <= INLINE_MAX) e.value = value;
        else if (json !== undefined) { e.out = `out/${++files}.json`; writeFileSync(join(dir, e.out), json); }
        return e;
      } catch (err) {
        const verdict = err instanceof NeedsLook ? 'look' : 'failed';
        // A deliberate fail() or an unsure judgment is an answer, not a fault: only faults are tried again.
        if (err instanceof NeedsLook || err instanceof FlowFail || attempt > retries || aborted) {
          return { key, status: verdict, attempts: attempt, ms: Date.now() - t0, error: String(err?.message || err).split('\n')[0].slice(0, 200) };
        }
        await new Promise(r => setTimeout(r, backoffMs * 2 ** (attempt - 1)));
      } finally { clearTimeout(timer); }
    }
  }

  async function map(items, fn, opts = {}) {
    if (typeof fn !== 'function') throw new Error('map(items, fn, opts): fn must be a function');
    if (aborted) throw new FlowAbort('flow aborted');
    const name = String(opts.name || `map${++maps}`);
    const list = Array.from(items).slice(0, sample ?? undefined);
    const concurrency = clamp(opts.concurrency ?? defaults.concurrency, 1, limits.concurrency, 'concurrency');
    const timeout = clamp(opts.timeout ?? defaults.timeout, 0.001, limits.timeout, 'timeout');
    const retries = clamp(opts.retries ?? (opts.idempotent ? defaults.idempotentRetries : defaults.retries), 0, limits.retries, 'retries');
    const backoffMs = opts.backoffMs ?? defaults.backoffMs;
    const taken = new Set();
    const named = list.map((item, i) => {
      let k = String(opts.id ? opts.id(item, i) : typeof item === 'string' || typeof item === 'number' ? item : i);
      if (taken.has(k)) k = `${k}#${i}`;
      taken.add(k);
      return `${name}/${k}`;
    });
    for (const k of named) keys.add(k);
    c.total += list.length;
    const results = new Array(list.length);
    let next = 0;
    const worker = async () => {
      while (!aborted) {
        const i = next++;
        if (i >= list.length) return;
        const key = named[i];
        const before = ledger.get(key);
        if (before?.status === 'ok') { c.skipped++; results[i] = { key, status: 'ok', value: stored(before) }; continue; }
        const e = await one(list[i], fn, key, { timeout, retries, backoffMs });
        record(e);
        c.attempted++;
        if (e.status === 'ok') c.okNow++;
        results[i] = { key, status: e.status, value: e.status === 'ok' ? stored(e) : undefined, error: e.error };
        if (c.attempted >= defaults.abortAfter && c.okNow === 0) aborted = true;
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
    if (aborted) throw new FlowAbort(`the first ${c.attempted} items all failed`);
    return results;
  }

  /** Where every item of this run stands now (an item an aborted run never reached keeps what an earlier run left). */
  function counts() {
    let ok = 0, failed = 0, look = 0;
    for (const k of keys) { const s = ledger.get(k)?.status; if (s === 'ok') ok++; else if (s === 'failed') failed++; else if (s === 'look') look++; }
    return { total: c.total, ok, failed, look, done: c.skipped + c.attempted, pending: c.total - ok - failed - look };
  }
  const unfinished = () => [...keys].map(k => ledger.get(k)).filter(e => e && e.status !== 'ok');

  return { api: { map, sh, http, fail, decide: createDecide({ threshold: defaults.threshold, ask }) }, counts, unfinished, get aborted() { return aborted; } };
}

const dur = (s) => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

/** The digest's first line: also the mail that tells the worker the flow ended (≤ 300 characters). */
export function headline({ id, state, seconds, counts: n, crash }) {
  const parts = [`${n.ok} ok`, `${n.failed} failed`, n.look ? `${n.look} need a look` : null, n.pending ? `${n.pending} not attempted` : null].filter(Boolean);
  const why = state === 'aborted' ? ' (stopped early: its first items all failed)' : state === 'crashed' ? ` (the script threw: ${String(crash?.message || crash).split('\n')[0].slice(0, 80)})` : '';
  return `Flow ${id} ${state} in ${dur(seconds)}${why}: ${n.total} item${n.total === 1 ? '' : 's'}: ${parts.join(', ')}.`;
}

/**
 * What the worker reads back: totals, the unfinished items grouped by error (up to 10 examples in all) and where the
 * rest is. Never over DIGEST_MAX characters, whatever the script did.
 */
export function digest({ id, state, seconds, counts: n, unfinished = [], crash = null, script = '<script>', rel = `.hauptling/flows/${id}` }) {
  const tail = [
    `Ledger (one line per item): ${rel}/ledger.jsonl; larger results: ${rel}/out/. Query them with a command, don't read them whole.`,
    n.failed || n.look || n.pending ? `To retry what isn't ok: hauptling flow run ${script} (finished items are skipped).` : null,
  ].filter(Boolean);
  const groups = new Map();
  for (const e of unfinished) {
    const item = e.key.slice(e.key.indexOf('/') + 1);
    // An error that names its item (a path, a URL) would make every item its own group; short keys are left alone.
    const error = String(e.error || 'unknown');
    const what = `${e.status === 'look' ? 'needs a look' : 'failed'}: ${item.length >= 4 ? error.replaceAll(item, '<item>') : error}`;
    if (!groups.has(what)) groups.set(what, []);
    groups.get(what).push(item);
  }
  const body = [];
  let examples = 10;
  const sorted = [...groups].sort((a, b) => b[1].length - a[1].length);
  for (const [what, items] of sorted.slice(0, 8)) {
    const eg = items.slice(0, Math.min(3, examples));
    examples -= eg.length;
    body.push(`  ${items.length}× ${what}${eg.length ? ` (e.g. ${eg.map(s => s.slice(0, 60)).join(', ')})` : ''}`.slice(0, 240));
  }
  if (sorted.length > 8) body.push(`  … and ${sorted.length - 8} more kinds of error (${sorted.slice(8).reduce((s, g) => s + g[1].length, 0)} items)`);
  const lines = [headline({ id, state, seconds, counts: n, crash })];
  const room = DIGEST_MAX - tail.join('\n').length - 1;
  for (const l of body) {
    if (lines.join('\n').length + l.length + 4 > room) { lines.push('  …'); break; }
    lines.push(l);
  }
  return [...lines, ...tail].join('\n').slice(0, DIGEST_MAX);
}

const readState = (dir) => { try { return JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const mustId = (id) => { if (!ID.test(id)) throw new Error(`A flow id is 1–40 letters, digits, ".", "_" or "-", got "${id}"`); return id; };

/**
 * Runs the script to its end in this process (`hauptling flow exec`, started detached by `startFlow`).
 * `call`: the broker call of a worker (heartbeat with done/total while it runs, the mail when it ends), or null.
 * A script map's run (the broker's, no worker): `items` (the map's list, handed to the script as `items`) and
 * `sample` (see createRun).
 */
export async function execFlow({ script, id, cwd = process.cwd(), call = null, limits = loadLimits(cwd), defaults = DEFAULTS, beatMs = 10e3, log = () => {}, sample = null, items = null }) {
  const dir = flowDir(cwd, mustId(id));
  const run = createRun({ dir, limits, defaults, sample, ask: call ? (q) => call('flow.decide', q) : null });
  const started = Date.now();
  const save = (state) => writeFileSync(join(dir, 'state.json'), JSON.stringify({ id, pid: process.pid, script, state, started: new Date(started).toISOString(), ...run.counts() }));
  const beat = () => { const n = run.counts(); return call?.('flow.beat', { id, done: n.done, total: n.total, failed: n.failed + n.look }).catch(e => log(`flow.beat: ${e.message}`)); };
  save('running');
  await beat();
  const timer = setInterval(() => { save('running'); beat(); }, beatMs);
  let state = 'finished', crash = null;
  try {
    const mod = await import(`${pathToFileURL(resolve(cwd, script)).href}?run=${started}`);
    if (typeof mod.default !== 'function') throw new Error('the script must `export default async function ({ map, sh, http, decide, fail }) { … }`');
    await mod.default(items ? { ...run.api, items } : run.api);
  } catch (e) {
    if (e instanceof FlowAbort) state = 'aborted'; else { state = 'crashed'; crash = e; log(e.stack || String(e)); }
  } finally { clearInterval(timer); }
  if (run.aborted) state = 'aborted';
  const facts = { id, state, seconds: (Date.now() - started) / 1000, counts: run.counts(), crash };
  const text = digest({ ...facts, unfinished: run.unfinished(), script });
  writeFileSync(join(dir, 'digest.txt'), `${text}\n`);
  save(state);
  const mail = `${headline(facts)} Read ${relative(cwd, join(dir, 'digest.txt'))}`.slice(0, 300);
  await call?.('flow.done', { id, text: mail }).catch(e => log(`flow.done: ${e.message}`));
  return { state, text, mail };
}

/** `hauptling flow run`: starts the runner detached (a vendor CLI ends long commands) and says what happens next. */
export function startFlow({ script, id, fresh = false, cwd = process.cwd(), bin, start = spawn }) {
  if (!script) throw new Error('hauptling flow run <script.mjs> [--id ID] [--fresh]');
  if (!existsSync(resolve(cwd, script))) throw new Error(`No script at ${script}`);
  id = mustId(id || basename(script).replace(/\.[cm]?js$/, '').replace(/[^A-Za-z0-9._-]/g, '-'));
  const dir = flowDir(cwd, id);
  const s = readState(dir);
  if (s?.state === 'running' && alive(s.pid)) throw new Error(`Flow ${id} is still running (${s.done}/${s.total}). \`hauptling flow status ${id}\`; its result arrives as mail.`);
  if (fresh) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  rmSync(join(dir, 'digest.txt'), { force: true });
  const log = openSync(join(dir, 'log.txt'), 'a');
  const child = start(process.execPath, [bin, 'flow', 'exec', id, script], { cwd, detached: true, stdio: ['ignore', log, log] });
  child.unref?.();
  closeSync(log);
  const kept = [...readLedger(dir).values()].filter(e => e.status === 'ok').length;
  return `Flow ${id} started${kept ? ` (${kept} items already ok are skipped)` : ''}. End your turn now: its result arrives as mail when it ends. Don't report or poll meanwhile; \`hauptling flow status ${id}\` shows progress if you need it.`;
}

/** `hauptling flow status [ID]`: one flow's progress or digest, or a line per flow. */
export function flowStatus({ id, cwd = process.cwd() } = {}) {
  const line = (s) => `${s.id}: ${s.state === 'running' && !alive(s.pid) ? 'died (its runner is gone; run it again to continue)' : s.state}, ${s.done}/${s.total} done, ${s.failed + s.look} not ok`;
  if (!id) {
    let ids = [];
    try { ids = readdirSync(join(cwd, '.hauptling', 'flows')); } catch {}
    const rows = ids.map(i => readState(flowDir(cwd, i))).filter(Boolean);
    return rows.length ? rows.map(line).join('\n') : 'No flows here.';
  }
  const dir = flowDir(cwd, mustId(id));
  const s = readState(dir);
  if (!s) throw new Error(`No flow ${id} here (hauptling flow status lists them)`);
  if (s.state !== 'running') { try { return readFileSync(join(dir, 'digest.txt'), 'utf8').trim(); } catch {} }
  return line(s);
}
