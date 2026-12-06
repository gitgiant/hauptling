import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { home } from './util.mjs';

/**
 * Settings (PRD "Deepen core", CONTEXT.md): `~/.hauptling/config.json`, validated against one schema. Every key has
 * a default; a missing key takes it, a bad value takes it with one warning. Readers (core, docker, setup) use the
 * values as they come and never validate. The file is read again when its mtime changes, so live edits apply.
 */

const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
/** A number in [min, max] (numeric strings count, as `Number()` did). */
const number = (min, max = Infinity, { above = false } = {}) => (v) => {
  const n = num(v);
  if (!Number.isFinite(n)) return { why: 'not a number' };
  if (above ? n <= min : n < min) return { why: `must be ${above ? 'above' : 'at least'} ${min}` };
  if (n > max) return { why: `must be at most ${max}` };
  return { value: n };
};
const integer = (min, max = Infinity) => (v) => {
  const r = number(min, max)(v);
  return r.why || Number.isInteger(r.value) ? r : { why: 'not a whole number' };
};
/** `null` (unset: the reader's automatic choice) or what `check` accepts. */
const optional = (check) => (v) => (v === null ? { value: null } : check(v));
const bool = (v) => (typeof v === 'boolean' ? { value: v } : { why: 'not true or false' });
const oneOf = (...xs) => (v) => (xs.includes(v) ? { value: v } : { why: `not one of ${xs.map(x => JSON.stringify(x)).join(', ')}` });
/** A Docker memory size: '2560m', '6g', '512k' or bytes. */
const size = (v) => ((typeof v === 'string' || typeof v === 'number') && /^\d+(\.\d+)?[bkmg]?$/i.test(String(v).trim()) && Number.parseFloat(String(v)) > 0 ? { value: String(v).trim() } : { why: "not a size like '2560m' or '6g'" });
/** `satellite`: { autoUpdate: boolean }; a missing key takes its default. */
const satelliteOptions = (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { why: 'not an object like { "autoUpdate": false }' };
  const { autoUpdate = true, ...rest } = v;
  if (typeof autoUpdate !== 'boolean') return { why: 'autoUpdate is not true or false' };
  return { value: { autoUpdate }, ...(Object.keys(rest).length ? { why: `unknown ${Object.keys(rest).join(', ')} ignored` } : {}) };
};
const strings = (v) => {
  if (!Array.isArray(v)) return { why: 'not a list' };
  const ok = v.filter(x => typeof x === 'string');
  return ok.length === v.length ? { value: ok } : { value: ok, why: `${v.length - ok.length} entr${v.length - ok.length === 1 ? 'y is' : 'ies are'} not text and ${v.length - ok.length === 1 ? 'is' : 'are'} ignored` };
};
/** A sign-in count: a whole number ≥ 1 for every vendor, or `{ vendor: n }` (a vendor left out has 1). */
const signinCount = (v) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const ok = Object.fromEntries(Object.entries(v).filter(([, n]) => !integer(1)(n).why).map(([k, n]) => [k, Number(n)]));
    const bad = Object.keys(v).filter(k => !(k in ok));
    return bad.length ? { value: ok, why: `${bad.join(', ')}: not a whole number ≥ 1, ignored` } : { value: ok };
  }
  return integer(1)(v);
};
const text = (v) => (typeof v === 'string' && v.trim() ? { value: v.trim() } : { why: 'not text' });

export const DEFAULT_RESERVE = { claude: 20, codex: 30, agy: 30 };
export const DEFAULT_HARD = ['claude', 'codex', 'gemini'];
const HARD_VENDORS = new Set(['claude', 'codex', 'gemini', 'agy']);

/** Per-vendor reserve (% of each window, 0–100): `{ vendor: pct }` (omitted vendors keep their default) or one number for all. */
const reserveMap = (v) => {
  if (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) {
    const r = number(0, 100)(v);
    if (r.why) return r;
    return { value: Object.fromEntries(Object.keys(DEFAULT_RESERVE).map(k => [k, r.value])) };
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { why: 'not a { vendor: pct } map or number (0–100)' };
  const ok = { ...DEFAULT_RESERVE };
  const bad = [];
  for (const [k, pct] of Object.entries(v)) {
    const r = number(0, 100)(pct);
    if (r.why) bad.push(k);
    else ok[k] = r.value;
  }
  return bad.length ? { value: ok, why: `${bad.join(', ')}: not a number 0–100, ignored` } : { value: ok };
};

/** Vendors allowed for hard tasks: non-empty list of claude, codex, gemini (agy Gemini) or agy. */
const hardList = (v) => {
  if (!Array.isArray(v)) return { why: 'not a list' };
  const ok = [], bad = [];
  for (const x of v) {
    const s = typeof x === 'string' ? x.trim().toLowerCase() : null;
    if (s && HARD_VENDORS.has(s)) { if (!ok.includes(s)) ok.push(s); }
    else bad.push(x);
  }
  if (!ok.length) return { why: 'must name at least one of claude, codex, gemini' };
  return bad.length ? { value: ok, why: `${bad.length} entr${bad.length === 1 ? 'y is' : 'ies are'} unknown and ignored` } : { value: ok };
};

/**
 * Every config.json key: its default, its check and what it does. A check answers `{ value }` (accepted, maybe
 * cleaned), `{ why }` (rejected: the default applies) or both (partly accepted: the cleaned value applies, with a warning).
 */
export const SCHEMA = {
  // worker and test containers
  memory: { default: '2560m', check: size, doc: 'Docker memory limit of a worker or CPU test container' },
  cpus: { default: 3, check: number(0, Infinity, { above: true }), doc: 'Cores of a worker or CPU test container' },
  maxWorkers: { default: 6, check: integer(1), doc: 'Live workers on this host at most' },
  signins: { default: 1, check: signinCount, doc: 'Sign-ins per vendor: n, or { vendor: n }' },
  workerTerminalInput: { default: false, check: bool, doc: 'Allow dashboard keyboard input to worker terminals' },
  satellite: { default: { autoUpdate: true }, check: satelliteOptions, doc: 'On a satellite: { autoUpdate: false } stops it updating itself to the hub\'s commit' },
  // GPU
  gpu: { default: true, check: bool, doc: 'false: no GPU jobs on this host' },
  gpuMemory: { default: '6g', check: size, doc: 'Docker memory limit of a GPU test container' },
  gpuCpus: { default: 4, check: number(0, Infinity, { above: true }), doc: 'Cores of a GPU test container' },
  gpuMemMB: { default: 6144, check: number(0), doc: 'Free VRAM (MiB) a GPU job waits for' },
  gpuWaitMinutes: { default: 30, check: number(0), doc: 'How long a GPU job waits for that VRAM' },
  gpuConcurrency: { default: null, check: optional(integer(1)), doc: 'GPU jobs at once (unset: as many as fit, 1 when scaling is fixed)' },
  gpuRunner: { default: 'container', check: oneOf('container', 'host'), doc: '"host": GPU jobs wait for `hauptling runner --gpu`' },
  // test jobs
  testConcurrency: { default: null, check: optional(integer(1)), doc: 'CPU test jobs at once (unset: one per core, 3 when scaling is fixed)' },
  testScaling: { default: 'auto', check: oneOf('auto', 'fixed'), doc: '"fixed": no resource-based admission' },
  testShards: { default: 4, check: integer(1), doc: 'Shards a long suite is split into at most' },
  testStallSec: { default: 300, check: number(1), doc: 'A local test job silent this long is lost' },
  testRetries: { default: 2, check: integer(0), doc: 'Retries of a lost test job' },
  testRoundAsk: { default: 5, check: integer(1), doc: 'Test rounds of a worker before you are asked' },
  flakyRerun: { default: true, check: bool, doc: 'false: a failed gate is not rerun for flakes' },
  hostTests: { default: [], check: strings, doc: 'Repos whose host tests this host runs' },
  // agents and goals
  reserve: { default: DEFAULT_RESERVE, check: reserveMap, doc: 'Per-vendor window % reserved for your own use ({ claude: 20, codex: 30, agy: 30 })' },
  resetSoonMin: { default: 15, check: number(0), doc: 'Minutes before a reserve window resets that queued tasks may wait for it (0 disables)' },
  hard: { default: DEFAULT_HARD, check: hardList, doc: 'Vendors allowed for hard tasks / tier 3 (default [claude, codex, gemini]; Opus on agy counts as claude)' },
  headroomPct: { default: null, check: optional(number(0, 100, { above: true })), doc: 'Deprecated alias for reserve (100 − headroomPct for every vendor)' },
  contextPct: { default: 60, check: number(0, 100, { above: true }), doc: 'A `delegator run` delegator rotates at this % of its context' },
  localTurns: { default: 120, check: integer(1), doc: 'A local (pi) worker is escalated past this many turns per round' },
  localFixRounds: { default: 2, check: integer(0), doc: 'A local implementer whose review still requests changes after this many fix rounds is handed to a paid worker (whatever fix-rounds says)' },
  reviewStuck: { default: 'merge-if-no-blocking', check: oneOf('merge-if-no-blocking', 'ask'), doc: 'After the last review fix round, continue toward merge if only minor findings remain, or always ask' },
  reviewTurns: { default: 15, check: integer(1), doc: 'A reviewer is mailed for its verdict after this many turns of a round' },
  reviewGrace: { default: 5, check: integer(1), doc: 'A reviewer that has had its budget mail is replaced after this many more turns without a verdict' },
  reviewContextK: { default: 100, check: number(0, Infinity, { above: true }), doc: '…and once its context passes this many thousand tokens' },
  fixContextK: { default: 100, check: number(0, Infinity, { above: true }), doc: 'A reported worker woken above this many thousand tokens compacts first' },
  decisionStateLog: { default: true, check: bool, doc: 'Keep the input of each decision call (bounded, the newest 5000 calls) for benchmark replay; false logs no input' },
  smallFixUsd: { default: 0.2, check: number(0), doc: 'A goal amendment under this estimate ($) is a small fix' },
  smallFixPoints: { default: 2, check: number(0), doc: 'The same in 5h window points, for a points budget' },
  // other
  issueRepo: { default: null, check: optional(text), doc: '`owner/name` that `hauptling report` files issues in' },
  dockerDir: { default: null, check: optional(text), doc: 'Path on the Docker drive for host stats disk-free sampling' },
  modelsDir: { default: null, check: optional(text), doc: 'Path on the local models drive for host stats disk-free sampling' },
};

/** The defaults of every key. */
export const defaults = () => Object.fromEntries(Object.entries(SCHEMA).map(([k, s]) => [k, structuredClone(s.default)]));

/**
 * Validates a parsed config.json: `{ values, problems }`. `values` has every schema key; `problems` lists
 * `{ key, value, why }` for each value replaced by its default (or cleaned), and each unknown key.
 */
export function validate(raw) {
  const values = defaults();
  const problems = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw != null) problems.push({ key: '', value: raw, why: 'not a JSON object: every key takes its default' });
    return { values, problems };
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'gateFullOn') {
      if (value !== undefined) problems.push({ key, value, why: 'ignored. Set gateSelect.fullOn in the repo’s base-branch hauptling.json' });
      continue;
    }
    const s = SCHEMA[key];
    if (!s) { problems.push({ key, value, why: 'unknown key, ignored' }); continue; }
    if (value === undefined) continue;
    const r = s.check(value);
    if ('value' in r) values[key] = r.value;
    if (r.why) problems.push({ key, value, why: 'value' in r ? r.why : `${r.why}; using the default ${JSON.stringify(s.default)}` });
  }
  // Deprecated `headroomPct` alias: when set without `reserve`, sets every vendor's reserve to 100 - headroomPct.
  if (values.headroomPct != null && raw.reserve === undefined) {
    const res = Math.round((100 - values.headroomPct) * 1000) / 1000;
    values.reserve = Object.fromEntries(Object.keys(DEFAULT_RESERVE).map(k => [k, res]));
  }
  return { values, problems };
}

const warning = (p) => `config.json: ${p.key ? `"${p.key}": ${JSON.stringify(p.value)} ` : ''}${p.why}`;

/**
 * Settings read from a config.json. `get()` returns the validated values; it checks the file's mtime on every call
 * and reads it again when it changed. Each problem is warned about once while the file keeps it. A file that
 * doesn't parse (say, half saved) keeps the last good values, with one warning.
 * @param {{ path?: string, warn?: (msg: string) => void }} o
 */
export function createSettings({ path = join(home(), 'config.json'), warn = (m) => process.stderr.write(`${m}\n`) } = {}) {
  let stamp = null, values = defaults(), warned = new Set();
  const self = {
    path,
    warn,
    get() {
      let st = null;
      try { st = statSync(path); } catch { /* no file: the defaults */ }
      const now = st ? `${st.mtimeMs}:${st.size}` : 'none';
      if (now === stamp) return values;
      stamp = now;
      if (!st) { values = defaults(); warned = new Set(); return values; }
      let raw;
      try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (e) {
        const msg = `config.json: does not parse (${e.message}); keeping the settings read before`;
        if (!warned.has(msg)) self.warn(msg);
        warned = new Set([...warned, msg]);
        return values;
      }
      const r = validate(raw);
      const now2 = new Set(r.problems.map(warning));
      for (const m of now2) if (!warned.has(m)) self.warn(m);
      warned = now2;
      values = r.values;
      return values;
    },
  };
  return self;
}

/**
 * Fixed settings, no file: the defaults with `raw` on top, validated the same way. Tests change them with
 * `set({ key: value })`; createCore uses the plain defaults when no settings are passed.
 */
export function staticSettings(raw = {}) {
  let cur = { ...raw };
  let values = validate(cur).values;
  return {
    get: () => values,
    set(more) { cur = { ...cur, ...more }; values = validate(cur).values; return values; },
  };
}

let shared = null;
/**
 * This host's settings (~/.hauptling/config.json), one reader per process. The broker passes `warn` (its log);
 * a later call with `warn` replaces it.
 */
export function hostSettings({ warn } = {}) {
  const path = join(home(), 'config.json'); // HAUPTLING_HOME may change (tests): a new home has its own file
  if (!shared || shared.path !== path) shared = createSettings({ path, ...(warn || shared?.warn ? { warn: warn || shared.warn } : {}) });
  else if (warn) shared.warn = warn;
  return shared;
}

/** A Docker memory size ('2560m', '6g', '512k', bytes) in MiB, or null. */
export function sizeMB(v) {
  const m = /^([\d.]+)\s*([bkmg]?)$/i.exec(String(v).trim());
  return m ? Math.round(Number(m[1]) * ({ b: 1 / 2 ** 20, k: 1 / 1024, m: 1, g: 1024 }[m[2].toLowerCase()] ?? 1 / 2 ** 20)) : null;
}

/** A test container's limits: RAM (MiB) and cores of a GPU or CPU one. */
export const testLimits = (s, gpu) => ({ memMB: sizeMB(gpu ? s.gpuMemory : s.memory), cpus: gpu ? s.gpuCpus : s.cpus });
