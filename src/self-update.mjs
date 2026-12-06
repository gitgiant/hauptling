import { fileURLToPath } from 'node:url';
import { gitIn, restartDetached, runCli } from './update.mjs';

/*
 * A satellite brings its own checkout to the hub's commit (PRD "Satellites update themselves"): the hub answers
 * each heartbeat with the commit it runs; a satellite running another one fast-forwards, rebuilds the worker image
 * and restarts its broker. The egress proxy is left alone.
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SHA = /^[0-9a-f]{40,64}$/;

/** The commit of the checkout at `root`, or null when it is not a git checkout. */
export const readCommit = async (git = gitIn(ROOT)) => {
  try { return (await git(['rev-parse', 'HEAD'])).trim() || null; } catch { return null; }
};

/**
 * `running`: the commit this broker started from (a promise or value). `enabled()`: `satellite.autoUpdate`.
 * `git`, `build` and `restart` are injectable. `retryMs`: how long a failed hub commit is left alone.
 * `restartTimeoutMs`: how long this broker may live on after asking for a restart before that counts as failed.
 */
export function createSelfUpdater({ root = ROOT, git = gitIn(root), build = () => runCli(['image'], { root }), restart = () => restartDetached(root),
  running = readCommit(git), enabled = () => true, log = () => {}, clock = Date.now, retryMs = 3600e3, restartTimeoutMs = 10 * 60e3 } = {}) {
  let note = null; // 'updating', why this host is not updating, or null
  let busy = null;
  let restarting = null; // { sha, at }
  let failed = null; // { sha, at, note }

  const fail = (sha, message) => {
    note = `update failed: ${String(message).replace(/\s+/g, ' ').slice(0, 150)}`;
    failed = { sha, at: clock(), note };
    log(`self-update to ${sha.slice(0, 7)} failed (retried in ${Math.round(retryMs / 60e3)} min): ${message}`);
  };
  const skip = (why) => {
    if (note !== why) log(`self-update: not updating: ${why}`);
    note = why;
  };
  const has = (sha) => git(['cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false);

  /** Why this checkout must not be moved to `sha`, or null. Fetches origin first. */
  async function blocker(sha) {
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const main = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).then(r => r.trim().replace(/^origin\//, ''), () => 'main');
    if (branch.trim() !== main) return 'branch';
    if ((await git(['status', '--porcelain', '--untracked-files=no'])).trim()) return 'dirty';
    await git(['fetch', '--quiet', 'origin']);
    if (!(await has(sha))) throw new Error(`hub commit ${sha.slice(0, 7)} is not on origin`);
    return git(['merge-base', '--is-ancestor', 'HEAD', sha]).then(() => null, () => 'diverged');
  }

  async function update(sha) {
    const from = await running;
    if (!from) return skip('not a checkout');
    if (from === sha) { note = null; return; }
    if (!enabled()) { note = null; return; }
    if (restarting) {
      if (clock() - restarting.at < restartTimeoutMs) return;
      const { sha: asked } = restarting;
      restarting = null;
      fail(asked, 'the broker did not restart');
    }
    if (failed?.sha === sha && clock() - failed.at < retryMs) { note = failed.note; return; }
    try {
      const why = await blocker(sha);
      if (why) return skip(why);
      note = 'updating';
      log(`self-update: ${from.slice(0, 7)} → ${sha.slice(0, 7)}`);
      await git(['merge', '--ff-only', sha]);
      await build();
      restarting = { sha, at: clock() };
      await restart();
    } catch (e) {
      restarting = null;
      fail(sha, e.message);
    }
  }

  return {
    commit: () => Promise.resolve(running),
    note: () => note,
    /** The hub runs `sha`. One update at a time: calls while one runs get its promise. */
    onHubCommit(sha) {
      if (typeof sha !== 'string' || !SHA.test(sha)) return Promise.resolve();
      busy ||= update(sha).catch(e => log(`self-update: ${e.message}`)).finally(() => { busy = null; });
      return busy;
    },
  };
}
