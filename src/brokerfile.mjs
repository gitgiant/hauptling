import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { home } from './util.mjs';

export const brokerFile = () => join(home(), 'broker.json');
export const readBrokerFile = () => (existsSync(brokerFile()) ? JSON.parse(readFileSync(brokerFile(), 'utf8')) : null);

/**
 * Is the recorded broker's process alive, and still a broker (pids get reused)? A live one that doesn't answer is
 * busy, not down. When the command line can't be read, a live pid counts as the broker.
 * @param {{ pid?: number } | null} info the broker file's content
 */
export function brokerAlive(info) {
  const pid = info?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  try {
    const cmd = existsSync('/proc/self/cmdline')
      ? readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
      : execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    return /\bbroker run\b/.test(cmd); // empty for a zombie
  } catch (e) { return e.code !== 'ENOENT'; }
}

// ---------- a restart is announced (PRD "A restart is announced") ----------
export const restartMarkerFile = () => join(home(), 'broker.restarting');
export const RESTART_STALE_MS = 60e3;

/** Says this process is restarting the broker. Returns a function that withdraws it (only while it is still ours). */
export function announceRestart({ pid = process.pid, at = Date.now() } = {}) {
  const path = restartMarkerFile();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.${pid}`, JSON.stringify({ pid, at }), { mode: 0o600 });
  renameSync(`${path}.${pid}`, path); // never read half-written
  return () => { if (readMarker()?.pid === pid) rmSync(path, { force: true }); };
}

function readMarker() {
  try { return JSON.parse(readFileSync(restartMarkerFile(), 'utf8')); } catch { return null; }
}

/** Another process's restart in progress, or null: no marker, our own, older than a minute, or its pid is dead. */
export function restartingElsewhere({ self = process.pid, now = Date.now() } = {}) {
  const m = readMarker();
  if (!Number.isInteger(m?.pid) || m.pid <= 0 || m.pid === self || !(now - m.at < RESTART_STALE_MS)) return null;
  try { process.kill(m.pid, 0); } catch (e) { if (e.code !== 'EPERM') return null; }
  return m;
}

/** The "started by" log line of a starting broker: its parent, and why it was started (HAUPTLING_START_REASON). */
export function startedBy({ pid = process.pid, ppid = process.ppid, reason = process.env.HAUPTLING_START_REASON } = {}) {
  let cmd = '';
  try { cmd = readFileSync(`/proc/${ppid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim().slice(0, 200); } catch {} // no /proc, or gone
  return `broker ${pid} started by pid ${ppid}${cmd ? ` (${cmd})` : ''}${reason ? `; reason: ${reason}` : ''}`;
}

// ---------- one broker per host (PRD "Standing checks" → "One broker per host") ----------
export const lockFile = () => join(home(), 'broker.lock');

/** The pid in the lock file, or null (no lock, or not a pid). */
export function lockHolder(path = lockFile()) {
  try {
    const pid = Number.parseInt(readFileSync(path, 'utf8'), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}

/**
 * Takes the broker lock for `pid`, before the store or the port are touched. The file is created exclusively (a
 * hard link of a temp file holding the pid: atomic, never half-written). A lock whose pid is a live `broker run`
 * refuses; a stale one (dead pid, or no longer a broker) is renamed away and taken over: of two brokers taking it
 * over at once, the one whose rename finds the other's fresh lock puts it back and refuses.
 * Returns a function that releases the lock (only while it is still this pid's).
 * @param {{ pid?: number, path?: string, isAlive?: (info: { pid: number }) => boolean }} [opts]
 */
export function acquireLock({ pid = process.pid, path = lockFile(), isAlive = brokerAlive } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${pid}.${process.hrtime.bigint()}`;
  writeFileSync(tmp, `${pid}\n`, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { linkSync(tmp, path); return () => releaseLock(pid, path); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      const holder = lockHolder(path);
      if (holder === pid) return () => releaseLock(pid, path);
      if (holder && isAlive({ pid: holder })) throw new Error(`another broker (pid ${holder}) is running; one broker per host (\`hauptling broker restart\` replaces it)`);
      // Stale: move it aside, then check it was the stale one (another broker may have just taken it over).
      const aside = `${path}.stale.${pid}.${attempt}`;
      try { renameSync(path, aside); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      const moved = lockHolder(aside);
      if (moved !== holder && moved && isAlive({ pid: moved })) {
        try { linkSync(aside, path); } catch {}
        rmSync(aside, { force: true });
        throw new Error(`another broker (pid ${moved}) is running; one broker per host (\`hauptling broker restart\` replaces it)`);
      }
      rmSync(aside, { force: true });
    }
    throw new Error(`could not take ${path}`);
  } finally { rmSync(tmp, { force: true }); }
}

/** Removes the lock if `pid` still holds it. */
export function releaseLock(pid = process.pid, path = lockFile()) {
  if (lockHolder(path) === pid) rmSync(path, { force: true });
}
