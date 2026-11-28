import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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
