import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';

/**
 * PATH with ~/.local/bin in front when that dir exists and isn't on it yet: the vendors' installers put claude, codex and
 * agy there, but non-login shells (install.cmd's `wsl.exe bash`, `sg docker`, services) don't add it.
 */
export function withUserBin(path = '', dir = join(homedir(), '.local', 'bin'), exists = existsSync) {
  const parts = path.split(delimiter).filter(Boolean);
  return parts.includes(dir) || !exists(dir) ? path : [dir, ...parts].join(delimiter);
}

/** Host store directory. Only meaningful on the host; workers talk to the broker over HTTP. */
export const home = () => process.env.HAUPTLING_HOME || join(homedir(), '.hauptling');

export const BROKER_PORT = Number(process.env.HAUPTLING_PORT || 47800);
export const MAIL_MAX = 300;
export const STATUS_MAX = 100;
/** Paid CLI vendors: sign-ins, keys, usage windows. */
export const VENDORS = ['claude', 'codex', 'agy'];
/** Vendors a worker can run: the paid ones and `local` (pi on a local endpoint, PRD "Local models" phase 2). */
export const WORKER_VENDORS = [...VENDORS, 'local'];

export const hex = (bytes) => randomBytes(bytes).toString('hex');
export const token = () => randomBytes(24).toString('base64url');
let lastNow = 0;
/** Monotonic ISO timestamp: never earlier than the previous return in this process (guards against WSL2 wall-clock step-backs). */
export const now = () => {
  const t = Date.now();
  if (t > lastNow) lastNow = t;
  return new Date(lastNow).toISOString();
};

export function bounded(text, max = MAIL_MAX, what = 'Text') {
  text = String(text ?? '').trim();
  if (!text || text.length > max) throw new Error(`${what} must contain 1–${max} characters; say less`);
  return text;
}

/** Like `bounded` but trims to `max` with an ellipsis when the text is too long; returns `{ text, truncated }`. */
export function boundedTrim(text, max = MAIL_MAX, what = 'Text') {
  text = String(text ?? '').trim();
  if (!text) return { text, truncated: false };
  if (text.length > max) return { text: `${text.slice(0, max - 3)}...`, truncated: true };
  return { text, truncated: false };
}

export function sanitizeModel(model) {
  const cleaned = String(model || '').toLowerCase().replace(/^claude-/, '').replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'unknown';
}

const IDENTITY = /^(claude|codex|agy|local)_([a-z0-9][a-z0-9.-]*)_([0-9a-f]{5}|[0-9a-f]{32})$/;
export const isIdentity = (name) => IDENTITY.test(name || '');
export const isFamily = (name) => VENDORS.includes(name);
export const isWorkerVendor = (name) => WORKER_VENDORS.includes(name);
export function assertIdentity(name) {
  if (!isIdentity(name)) throw new Error(`Identity must look like family_model_key (family claude|codex|agy|local), got "${name}"`);
  return name;
}

/** Identity of a hand-started session: Claude/agy use 5 session-id characters, Codex the whole UUID (its prefixes repeat). */
export function identityFor(family, model, sessionId) {
  const sid = String(sessionId).toLowerCase().replaceAll('-', '');
  if (!/^[0-9a-f]{32}$/.test(sid)) throw new Error('A session UUID is required');
  return `${family}_${sanitizeModel(model)}_${family === 'codex' ? sid : sid.slice(0, 5)}`;
}

/** POSIX shell quoting, for commands handed to tmux. */
export const sq = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
export const shellLine = (argv) => argv.map(sq).join(' ');

/** Parses `--flag value`, repeated flags into arrays, and bare `--switch`. */
export function parseArgs(argv, { repeat = [], bool = [] } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    const key = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (bool.includes(k) && inline === undefined) { out[key] = true; continue; }
    const v = inline ?? argv[++i];
    if (v === undefined || (inline === undefined && v.startsWith('--'))) throw new Error(`--${k} needs a value`);
    if (repeat.includes(k)) (out[key] ||= []).push(v); else out[key] = v;
  }
  return out;
}

/** `C:\Users\x\repo` → `/mnt/c/Users/x/repo` (WSL view of a host path). */
export function wslPath(p) {
  const m = /^([a-zA-Z]):[\\/](.*)$/.exec(p);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2].replaceAll('\\', '/')}` : p.replaceAll('\\', '/');
}

/** GitHub `owner/name` from a URL or shorthand, or null for local repos. */
export function githubSlug(repo) {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(repo || '');
  return m && !/^[a-zA-Z]:/.test(repo) && !repo.startsWith('/') && !repo.startsWith('.') ? `${m[1]}/${m[2]}` : null;
}

/**
 * Where a finished test job's time went (PRD "Faster test loop"), in seconds: waiting in the queue, setup (clone and
 * container start: what the run took beyond install and tests), install, tests. A part nobody measured is null.
 */
export function testTiming(t, report) {
  if (!t?.done_at || !report || report.reused) return null;
  const span = (a, b) => (a && b ? Math.max(0, (Date.parse(b) - Date.parse(a)) / 1000) : null);
  const part = (v) => (Number.isFinite(Number(v)) && v != null ? Number(v) : null);
  const run = span(t.claimed_at, t.done_at), install_s = part(report.install_s), test_s = part(report.test_s);
  const measured = install_s != null && test_s != null;
  return { queue_s: span(t.created_at, t.claimed_at), setup_s: run != null && measured ? Math.max(0, run - install_s - test_s) : null, install_s, test_s, run_s: run };
}
const secs = (s) => (s < 90 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`);
/** "queued 40 s, setup 12 s, install 1 min 35 s, tests 30 s"; a job from before the split: "queued 40 s, ran 2 min 17 s". */
export function timingText(x) {
  if (!x) return '';
  const parts = [['queued', x.queue_s], ...(x.setup_s == null ? [['ran', x.run_s]] : [['setup', x.setup_s], ['install', x.install_s], ['tests', x.test_s]])];
  return parts.filter(([, v]) => v != null).map(([k, v]) => `${k} ${secs(v)}`).join(', ');
}

const SINCE_UNITS = { m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 };

/**
 * `--since D` in every command: a date, or a relative span (`90m`, `6h`, `2d`, `1w` — back from `now`).
 * @returns {Date}
 * @throws {Error} `--since: not a date: X` when neither.
 */
export function parseSince(value, now = Date.now()) {
  const span = /^(\d+)(m|h|d|w)$/.exec(String(value).trim());
  if (span) return new Date(now - Number(span[1]) * SINCE_UNITS[span[2]]);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`--since: not a date: ${value}`);
  return date;
}
