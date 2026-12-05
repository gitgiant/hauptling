import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';

/*
 * Dependency cache for test jobs (PRD "Faster test loop", stage 2). Per repo on the host:
 *   <root>/dl/                 download caches (npm, pnpm store, yarn, pip, uv, Go modules, Cargo), mounted at /deps
 *   <root>/trees/<key>/tree/   an installed tree, copied into a job's checkout before its container starts
 *   <root>/trees/<key>/complete.json   written last: only a complete tree is used
 * On a miss the runner installs, then copies the trees into /tree-out (a staging dir) before the tests run; the
 * broker keeps the staging dir as the key's tree when it is complete. Runs on the host and inside the runner.
 */

/** Files whose content decides what an install produces (with the image and the install command). */
const MANIFEST = /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.npmrc|\.yarnrc(\.yml)?|requirements.*\.txt|constraints.*\.txt|pyproject\.toml|setup\.py|setup\.cfg|poetry\.lock|uv\.lock|Pipfile(\.lock)?|hauptling\.json)$/;
const SKIP = new Set(['node_modules', '.git', '.hauptling-py', '.codegraph', '.venv', 'venv', '__pycache__', 'target', 'dist', 'build']);
const MAX_DEPTH = 6;

export const PY_BASE = '.hauptling-py';
export const TREES_KEPT = 3;
/** Download caches inside the container (mounted from <root>/dl). Rustup keeps toolchains in RUSTUP_HOME. */
export const DL_ENV = {
  npm_config_cache: '/deps/npm',
  npm_config_store_dir: '/deps/pnpm',
  YARN_CACHE_FOLDER: '/deps/yarn',
  PIP_CACHE_DIR: '/deps/pip',
  UV_CACHE_DIR: '/deps/uv',
  GOMODCACHE: '/deps/go',
  CARGO_HOME: '/deps/cargo',
};

/** Python installs go to a user base inside the checkout, so they can be cached (Ubuntu's pip refuses system installs). */
export function pythonEnv(work = '/work', path = process.env.PATH || '') {
  const base = posix.join(work, PY_BASE);
  return { PYTHONUSERBASE: base, PIP_USER: '1', PIP_BREAK_SYSTEM_PACKAGES: '1', PATH: `${base}/bin${path ? `:${path}` : ''}` };
}

/** Repo-relative paths of the manifest files, sorted (dependency and build dirs skipped). */
export function manifestFiles(dir) {
  const out = [];
  const walk = (rel, depth) => {
    let entries;
    try { entries = readdirSync(join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP.has(e.name) && depth < MAX_DEPTH) walk(r, depth + 1); }
      else if (e.isFile() && MANIFEST.test(e.name)) out.push(r);
    }
  };
  walk('', 0);
  return out.sort();
}

/** A relative path that stays inside the checkout, or null. */
export function safeRel(p) {
  if (typeof p !== 'string' || !p || p.startsWith('/') || p.includes('\\') || p.includes('\0')) return null;
  const n = posix.normalize(p).replace(/\/+$/, '');
  return n && n !== '.' && !n.startsWith('..') && !n.split('/').includes('.git') ? n : null;
}

/**
 * 'tree' (installed trees and download caches), 'dl' (download caches only) or null (no cache): needs an install
 * step, and the repo not opting out with `"depCache": false`.
 */
export function cacheMode(cfg) {
  if (!cfg?.install || cfg.depCache === false) return null;
  return Array.isArray(cfg.cacheDirs) || cfg.deps === 'node' || cfg.deps === 'python' ? 'tree' : 'dl';
}

/** The cache key: image, install command, cacheDirs and every manifest's path and content. */
export function depKey(dir, { image, cfg }) {
  const h = createHash('sha256');
  h.update(JSON.stringify({ image, install: cfg.install, cacheDirs: cfg.cacheDirs ?? null, deps: cfg.deps ?? null }));
  for (const f of manifestFiles(dir)) { h.update(`\0${f}\0`); h.update(readFileSync(join(dir, f))); }
  return h.digest('hex').slice(0, 20);
}

/** The installed trees to save after an install, relative to the checkout (only those that exist). */
export function treeDirs(dir, cfg) {
  const exists = (r) => { try { return statSync(join(dir, r)).isDirectory(); } catch { return false; } };
  if (Array.isArray(cfg.cacheDirs)) return [...new Set(cfg.cacheDirs.map(safeRel).filter(Boolean))].filter(exists);
  if (cfg.deps === 'python') return exists(PY_BASE) ? [PY_BASE] : [];
  if (cfg.deps === 'node') {
    return manifestFiles(dir).filter(f => posix.basename(f) === 'package.json')
      .map(f => posix.join(posix.dirname(f), 'node_modules')).filter(exists);
  }
  return [];
}

const repoDir = (root, repo) => join(root, String(repo).replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || 'repo');

/**
 * Host side, before a job's container starts. `copy(src, dst)` copies a directory's contents (`cp -a src/. dst`).
 * Returns { cache: 'hit'|'miss'|'dl'|null, docker: [...run args], exec: [...test-exec args], save: {staging, final}|null }.
 */
export async function prepare({ root, repo, jobId, dir, image, cfg, copy }) {
  const mode = cacheMode(cfg);
  if (!mode) return { cache: null, docker: [], exec: [], save: null };
  const base = repoDir(root, repo);
  const dl = join(base, 'dl');
  mkdirSync(dl, { recursive: true });
  const docker = ['-v', `${dl}:/deps`, ...Object.entries(DL_ENV).flatMap(([k, v]) => ['-e', `${k}=${v}`])];
  if (mode === 'dl') return { cache: 'dl', docker, exec: [], save: null };
  const key = depKey(dir, { image, cfg });
  const final = join(base, 'trees', key);
  if (existsSync(join(final, 'complete.json'))) {
    try {
      await copy(join(final, 'tree'), dir);
      const t = new Date();
      utimesSync(final, t, t); // least recently used goes first
      return { cache: 'hit', docker, exec: ['--deps-ready'], save: null };
    } catch { /* a broken copy: install as on a miss */ }
  }
  const staging = `${final}.tmp-${String(jobId).replace(/[^\w.-]/g, '_')}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(join(staging, 'tree'), { recursive: true });
  return { cache: 'miss', docker: [...docker, '-v', `${staging}:/tree-out`], exec: ['--tree-out', '/tree-out'], save: { staging, final } };
}

/** Host side, once the job ended: a complete staging dir becomes the key's tree; the oldest trees past TREES_KEPT go. */
export function promote(save, { keep = TREES_KEPT } = {}) {
  if (!save) return false;
  const { staging, final } = save;
  let kept = false;
  try {
    if (existsSync(join(staging, 'complete.json')) && !existsSync(join(final, 'complete.json'))) {
      rmSync(final, { recursive: true, force: true });
      renameSync(staging, final);
      kept = true;
    }
  } catch { /* another job promoted the same key meanwhile */ }
  rmSync(staging, { recursive: true, force: true });
  const trees = join(final, '..');
  try {
    const all = readdirSync(trees).filter(n => !n.includes('.tmp-')).map(n => ({ n, at: statSync(join(trees, n)).mtimeMs })).sort((a, b) => b.at - a.at);
    for (const { n } of all.slice(keep)) rmSync(join(trees, n), { recursive: true, force: true });
  } catch {}
  return kept;
}

/** Runner side, after a successful install: marks the staging dir complete once the trees are copied in. */
export function markComplete(out, dirs) {
  writeFileSync(join(out, 'complete.json'), JSON.stringify({ dirs, at: new Date().toISOString() }));
}
