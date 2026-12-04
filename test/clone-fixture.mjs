/**
 * Real git for tests (PRD "Deepen core": Clone): a bare origin with `main`, and the agents' clones under a temp root,
 * made by core through `localAdapter`. Pass `clones.clone` to `createCore({ clone })`.
 *
 * The fake worker has done its work by the time core next looks at its clone: an implementer's or test writer's new
 * branch gets one commit (`work/<id>-<n>.txt`) once started, so it reports ahead of base. `work: () => false` turns
 * that off; `clones.started(id)` does it now (before reading the clone directly).
 */
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createClone, localAdapter } from '../src/clone.mjs';

Object.assign(process.env, { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@localhost', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@localhost', GIT_CONFIG_NOSYSTEM: '1' });

const roots = [];
const realTimeout = setTimeout;
const sleep = (ms) => new Promise(r => realTimeout(r, ms));
let inflight = 0;
/**
 * The tests' wait for core's background work: `n` rounds of 25 ms, each also waiting out any git still running in a
 * clone (real git is slower than the fakes it replaced).
 */
export async function settle(n = 3) {
  for (let i = 0; i < n; i++) { await sleep(25); while (inflight) await sleep(2); }
}

/** Waits for an observable result of background work, returning the first truthy value. */
export async function waitFor(read, description) {
  const deadline = performance.now() + 30_000;
  do {
    const value = await read();
    if (value) return value;
    await sleep(10);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}
// SQLite calls this after the state write, even when the launch is detached from the public command.
const stateListeners = new WeakMap();
export function agentWorking(db, id) {
  const row = db.prepare('SELECT state, report FROM agents WHERE id = ?').get(id);
  assert.ok(row, `unknown agent ${id}`);
  assert.notEqual(row.state, 'failed', row.report);
  if (row.state === 'working') return Promise.resolve();
  if (!stateListeners.has(db)) {
    const listeners = new Map();
    stateListeners.set(db, listeners);
    db.function('test_agent_state', (id, state) => {
      if (state === 'working') listeners.get(id)?.resolve();
      else if (state === 'failed') listeners.get(id)?.reject(new Error(`${id} failed before reaching working`));
      return null;
    });
    db.exec(`CREATE TEMP TRIGGER test_agent_state AFTER UPDATE OF state ON agents
      WHEN NEW.state IN ('working', 'failed')
      BEGIN SELECT test_agent_state(NEW.id, NEW.state); END`);
  }
  const listeners = stateListeners.get(db);
  if (!listeners.has(id)) listeners.set(id, Promise.withResolvers());
  return listeners.get(id).promise.finally(() => listeners.delete(id));
}
process.on('exit', () => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

/** Synchronous git in `cwd`; trimmed stdout. */
export const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let template = null;
/** A bare repo with `main` holding one commit (README.md), made once per process and copied. */
function originTemplate() {
  if (template) return template;
  const dir = mkdtempSync(join(tmpdir(), 'hl-origin-'));
  roots.push(dir);
  const bare = join(dir, 'origin.git'), seed = join(dir, 'seed');
  execFileSync('git', ['init', '--quiet', '--bare', bare]);
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  execFileSync('git', ['clone', '--quiet', bare, seed], { stdio: 'ignore' });
  writeFileSync(join(seed, 'README.md'), '# demo\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '--quiet', '-m', 'start');
  git(seed, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main');
  return (template = bare);
}

/**
 * @param {{ work?: (a: object) => boolean, workRoot?: string }} [opts]
 */
export function tempClones({ work = (a) => a.role === 'impl' || a.role === 'tests' || !a.role, workRoot = '/hl/work' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hl-clones-'));
  roots.push(root);
  const origin = join(root, 'origin.git');
  cpSync(originTemplate(), origin, { recursive: true });
  const io = localAdapter({ root, origin });
  const inner = createClone(io);
  const log = [];
  const pending = new Set();
  /** The clone of `who`: an agent row, its id, or its dir. */
  const path = (who) => io.path(typeof who === 'object' ? who : { dir: String(who).startsWith('/') ? who : `${workRoot}/${who}` });
  const commit = (who, files = null, message = 'work') => {
    const p = path(who);
    const n = Number(git(p, 'rev-list', '--count', 'HEAD'));
    for (const [f, text] of Object.entries(files || { [`work/${p.split('/').pop()}-${n}.txt`]: `change ${n}\n` })) {
      mkdirSync(dirname(join(p, f)), { recursive: true });
      writeFileSync(join(p, f), text);
    }
    git(p, 'add', '-A');
    git(p, 'commit', '--quiet', '-m', message);
    return git(p, 'rev-parse', 'HEAD');
  };
  // Intents are logged by name (with the agent's id) so tests can see what core asked for.
  const clone = Object.fromEntries(Object.entries(inner).map(([k, f]) => [k, async (a, ...rest) => {
    log.push([k, a.id ?? a.dir, ...rest.filter(x => typeof x === 'string')]);
    inflight++;
    try {
      // The worker's work comes after its start (checkout, then any stack merges): committed before core's next look.
      if (a.dir && pending.has(path(a)) && k !== 'stack') { pending.delete(path(a)); if (existsSync(path(a))) commit(a); }
      const r = await f(a, ...rest);
      if (k === 'checkout' && rest[1]?.fetch === false && rest[0] !== a.branch && work(a)) pending.add(path(a));
      return r;
    } finally { inflight--; }
  }]));
  const seedDir = join(root, 'seed');
  return {
    clone, origin, root, log, path, commit,
    started: (who) => { if (pending.delete(path(who)) && existsSync(path(who))) commit(who); },
    /** git in `who`'s clone. */
    git: (who, ...args) => git(path(who), ...args),
    head: (who) => git(path(who), 'rev-parse', 'HEAD'),
    exists: (who) => existsSync(path(who)),
    /** An uncommitted change in `who`'s clone. */
    dirty: (who, file = 'dirty.txt', text = 'dirty\n') => { mkdirSync(dirname(join(path(who), file)), { recursive: true }); writeFileSync(join(path(who), file), text); },
    /** The tip of `branch` on origin, or null. */
    tip: (branch = 'main') => { try { return git(origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`); } catch { return null; } },
    /** Commits `files` onto origin's `branch` (someone else's change landing). Returns the new tip. */
    land(files, { branch = 'main', message = 'landed' } = {}) {
      if (!existsSync(seedDir)) execFileSync('git', ['clone', '--quiet', origin, seedDir], { stdio: 'ignore' });
      git(seedDir, 'fetch', '--quiet', 'origin');
      git(seedDir, 'checkout', '--quiet', '--force', '-B', branch, `origin/${branch}`);
      for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(seedDir, f)), { recursive: true }); writeFileSync(join(seedDir, f), text); }
      git(seedDir, 'add', '-A');
      git(seedDir, 'commit', '--quiet', '-m', message);
      git(seedDir, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
      return git(seedDir, 'rev-parse', 'HEAD');
    },
    /** Moves `who`'s clone back to base, dropping its commits (a worker with nothing to report). */
    reset: (who, ref = 'origin/main') => git(path(who), 'reset', '--quiet', '--hard', ref),
  };
}
