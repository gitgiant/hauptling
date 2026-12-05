/**
 * Clone: a worker's git checkout, spoken to in intents (PRD "Deepen core": Clone). Core never builds git argv; it asks
 * for what it wants (head, dirty, ahead of base, rebase onto base, push to base, …) and an adapter runs git where the
 * clone lives: `hostAdapter` through the host's container exec in production, `localAdapter` on a directory in tests.
 *
 * Every intent takes the agent row: `slot` and `dir` (where the clone is), `branch` (its own branch), `base`.
 */

import { execFile } from 'node:child_process';
import { existsSync, rmSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isTest } from './affected.mjs';
import { extractConflictHunks } from './rebasebrief.mjs';

/**
 * @typedef {{ slot?: string, dir: string, branch?: string, base?: string, repo?: string, stack_base?: string|null }} CloneAgent
 * @typedef {{
 *   git(a: CloneAgent, args: string[], opts?: object): Promise<string>,
 *   fresh(a: CloneAgent): Promise<void>,
 *   exists(a: CloneAgent): Promise<boolean>,
 *   remove(a: CloneAgent): Promise<void>,
 *   lsRemote(a: CloneAgent, ref: string): Promise<string>,
 * }} CloneAdapter
 * `git` runs git in the clone and resolves its stdout, trimmed unless `opts.raw` (rejects on a non-zero exit); `fresh` replaces whatever
 * is at the clone's place with a new clone of its repo; `exists` says whether anything is there; `remove` deletes it;
 * `lsRemote` asks the repo's remote without a clone.
 */

/** The range of an agent's own change: from its stacked start point, else from where it left base. */
export const changeRange = (a, head = 'HEAD') => (a.stack_base ? `${a.stack_base.slice(0, 12)}..${head}` : `origin/${a.base}...${head}`);

const lines = (s) => s.split('\n').filter(Boolean);
const paths = (s) => s.split('\0').filter(Boolean);
export const isReportCode = (f) => !/\.md$/i.test(f) && !/^docs\//i.test(f) && !/^(?:tests?|__tests__)\//.test(f) && !isTest(f);
const IDENTITY = ['-c', 'user.name=hauptling', '-c', 'user.email=hauptling@localhost'];

/** @param {CloneAdapter} io */
export function createClone(io) {
  const git = (a, args, opts) => io.git(a, args, opts);
  const quiet = (p) => p.catch(() => {});
  const conflicted = (a) => git(a, ['diff', '--name-only', '--diff-filter=U']).then(lines, () => []);

  const clone = {
    /** A new clone in the agent's place (anything there is removed). Returns the repo's default branch. */
    async make(a) {
      await io.fresh(a);
      return git(a, ['rev-parse', '--abbrev-ref', 'HEAD']);
    },
    /** The clone deleted (nothing there is fine). */
    async remove(a) { await io.remove(a); },
    /** 'clone' (a git work tree), 'missing' (nothing there) or 'other' (something that is not a work tree). */
    async presence(a) {
      if (await git(a, ['rev-parse', '--is-inside-work-tree']).then(() => true, () => false)) return 'clone';
      return (await io.exists(a)) ? 'other' : 'missing';
    },
    /** The branch checked out, or '' (detached or unknown). */
    async branch(a) {
      const b = await git(a, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '');
      return b === 'HEAD' ? '' : b;
    },
    /** The remote's default branch as the clone knows it, or '' when unknown. */
    async defaultBranch(a) {
      return (await git(a, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => '')).replace(/^origin\//, '');
    },
    /** Whether the agent's branch is on the remote (as of the clone's last fetch). */
    /** The sha of `branch` on the remote, or null when the branch isn't there. */
    async remoteSha(a, branch) { const line = (await io.lsRemote(a, `refs/heads/${branch}`)).trim(); return line ? line.split(/\s/)[0] : null; },
    async pushed(a) {
      return Boolean(await git(a, ['branch', '--remotes', '--list', `origin/${a.branch}`]));
    },
    /** The agent's branch reset to the remote's `ref` (local changes dropped); `fetch` first when asked. */
    async checkout(a, ref, { fetch = true } = {}) {
      if (fetch) await git(a, ['fetch', '--quiet', 'origin']);
      await git(a, ['checkout', '--quiet', '--force', '-B', a.branch, `origin/${ref}`]);
    },
    /** Fetches the remote's `ref` (else everything). */
    async fetch(a, ref = null) {
      await git(a, ['fetch', '--quiet', 'origin', ...(ref ? [ref] : [])]);
    },
    async head(a) { return git(a, ['rev-parse', 'HEAD']); },
    /** Commits on the clone's HEAD that base (as last fetched) doesn't have. */
    async ahead(a) { return Number(await git(a, ['rev-list', '--count', `origin/${a.base}..HEAD`])); },
    /** Whether `sha` is a commit the clone has. */
    async has(a, sha) { return git(a, ['cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false); },
    /** Whether `sha` is the given ref or one of its ancestors. */
    async contains(a, sha, ref = 'HEAD') { return git(a, ['merge-base', '--is-ancestor', sha, ref]).then(() => true, () => false); },
    /** Where `sha` left base. */
    async forkPoint(a, sha) { return git(a, ['merge-base', `origin/${a.base}`, sha]); },
    /** Commits everything uncommitted (new files too). Returns true if there was anything. */
    async commitAll(a, message) {
      if (!(await git(a, ['status', '--porcelain']))) return false;
      await git(a, ['add', '-A']);
      await git(a, ['rm', '--cached', '-q', '--ignore-unmatch', '--', '.hauptling/decisions.md']);
      await git(a, ['commit', '--quiet', '-m', message]);
      return true;
    },
    /** Pushes HEAD to the agent's branch on the remote (forced). Returns the pushed sha. */
    async push(a) {
      await git(a, ['push', '--force', 'origin', `HEAD:refs/heads/${a.branch}`]);
      return git(a, ['rev-parse', 'HEAD']);
    },
    /**
     * HEAD rebased onto the latest base and pushed to base; the agent's branch is deleted on the remote. A failure
     * leaves no rebase in progress and rejects.
     */
    async pushToBase(a) {
      try {
        await git(a, ['fetch', '--quiet', 'origin', a.base]);
        await git(a, ['rebase', '--quiet', `origin/${a.base}`]);
        await git(a, ['push', 'origin', `HEAD:refs/heads/${a.base}`]);
      } catch (e) {
        await quiet(git(a, ['rebase', '--abort']));
        throw e;
      }
      const pushed = await git(a, ['rev-parse', 'HEAD']);
      await quiet(git(a, ['push', '--quiet', 'origin', '--delete', a.branch]));
      return pushed;
    },
    /**
     * Rebases HEAD onto base (as last fetched); with `from`, only the commits after `from`. A stop whose conflicts
     * are all resolved by `regenerate(file)` (taken from new base and rewritten) or `resolve(file, text)` (union
     * resolution for add-only import blocks / `unionGlobs`) is finished here and the rebase continues (up to 20 stops).
     * Before aborting a real conflict, `onConflict(conflicts)` receives the conflicted files and their hunks.
     * Returns 'clean' or 'conflict' (aborted).
     * @param {{
     *   from?: string|null,
     *   regenerate?: (file: string) => (null | (() => Promise<void>) | Promise<null | (() => Promise<void>)>),
     *   resolve?: (file: string, text: string) => (null | string | Promise<null | string>),
     *   onConflict?: (conflicts: Array<{ file: string, hunks: string }>) => void,
     *   log?: (s: string) => void,
     * }} [opts]
     */
    async rebase(a, { from = null, regenerate = null, resolve = null, onConflict = null, log = () => {} } = {}) {
      const args = from ? ['--onto', `origin/${a.base}`, from] : [`origin/${a.base}`];
      const rebaseArgs = ['-c', 'merge.conflictStyle=diff3', 'rebase'];
      try { await git(a, [...rebaseArgs, '--quiet', ...args]); return 'clean'; } catch {}
      for (let stop = 0; (regenerate || resolve) && stop < 20; stop++) {
        const files = await conflicted(a);
        if (!files.length) break;
        const plans = await Promise.all(files.map(async f => {
          if (regenerate) {
            const w = await regenerate(f);
            if (w) return { kind: 'regen', write: w };
          }
          if (resolve && io.read && io.write) {
            const text = await io.read(a, f).catch(() => null);
            if (text != null) {
              const resolved = await resolve(f, text);
              if (typeof resolved === 'string') return { kind: 'union', text: resolved };
            }
          }
          return null;
        }));
        if (plans.some(p => !p)) break;
        try {
          for (const [i, f] of files.entries()) {
            const p = plans[i];
            if (p.kind === 'regen') {
              await git(a, ['checkout', '--ours', '--', f]); // during a rebase "ours" is the new base
              await p.write();
            } else {
              await io.write(a, f, p.text);
            }
            await git(a, ['add', '--', f]);
          }
        } catch (e) {
          log(`resolving ${files.join(', ')} failed: ${e.message}`);
          break;
        }
        try {
          await git(a, [...rebaseArgs, '--continue'], { env: { GIT_EDITOR: 'true' } }); // keeps the message; GIT_EDITOR beats core.editor
          const ways = [...new Set(plans.map(p => (p.kind === 'regen' ? 'regenerated' : 'union-resolved')))].join('/');
          log(`${ways} ${files.join(', ')}`);
          return 'clean';
        } catch (e) {
          // `--continue` stopped at a later commit's conflicts: those are looked at next; anything else gives up.
          if ((await conflicted(a)).length) continue;
          log(`continuing failed: ${e.message}`);
          break;
        }
      }
      if (onConflict && io.read) {
        try {
          const files = await conflicted(a);
          const list = await Promise.all(files.map(async file => {
            const text = await io.read(a, file).catch(() => '');
            return { file, hunks: extractConflictHunks(text) };
          }));
          if (list.length) onConflict(list);
        } catch {}
      }
      await quiet(git(a, ['rebase', '--abort']));
      return 'conflict';
    },
    /**
     * Merge the given [name, branch] pairs into the current checkout. Normally the first is already checked out.
     * Returns each head's sha by name and the merged start point. A merge that conflicts is aborted and rejects with
     * `conflict` set to the name of the head that conflicted.
     */
    async stack(a, heads, { fromBase = false } = {}) {
      const shas = {};
      for (const [name, branch] of heads) shas[name] = await git(a, ['rev-parse', `origin/${branch}`]);
      for (const [name, branch] of fromBase ? heads : heads.slice(1)) {
        try { await git(a, [...IDENTITY, 'merge', '--quiet', '--no-edit', `origin/${branch}`]); }
        catch (e) {
          await quiet(git(a, ['merge', '--abort']));
          throw Object.assign(e, { conflict: name });
        }
      }
      return { shas, start: await git(a, ['rev-parse', 'HEAD']) };
    },
    /** Files changed in `range` (default: the agent's own change), optionally limited to paths. */
    async files(a, range = changeRange(a), paths = []) {
      return lines(await git(a, ['diff', '--name-only', range, '--', ...paths]));
    },
    /** Code paths changed in the report, including the source of any rename. */
    async reportCodeFiles(a, range = changeRange(a)) {
      return paths(await git(a, ['diff', '--name-only', '--no-renames', '-z', range], { raw: true })).filter(isReportCode);
    },
    /** The newest commit in `range` that changed a report code path. */
    async lastCodeCommit(a, range = changeRange(a)) {
      const commits = lines(await git(a, ['rev-list', range.replace('...', '..')]));
      for (const sha of commits) {
        const files = paths(await git(a, ['diff-tree', '--root', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', sha], { raw: true }));
        if (files.some(isReportCode)) return sha;
      }
      return null;
    },
    /** The files `range` adds (new in it, not changed). */
    async added(a, range = changeRange(a)) { return lines(await git(a, ['diff', '--name-only', '--diff-filter=A', range])); },
    /** All tracked files in the clone. */
    async lsFiles(a) { return lines(await git(a, ['ls-files'])); },
    /** Lines inserted plus deleted in `range`. */
    async size(a, range = changeRange(a)) {
      const stat = await git(a, ['diff', '--shortstat', range]);
      return [/(\d+) insertion/, /(\d+) deletion/].reduce((n, re) => n + Number(re.exec(stat)?.[1] || 0), 0);
    },
    /** `git diff --stat` of the change since base. */
    async stat(a) { return git(a, ['diff', '--stat', `origin/${a.base}...HEAD`]); },
    /** The patch of `range` (default: the agent's own change); `context` lines around each change (git's default when null). */
    async diff(a, range = changeRange(a), { context = null } = {}) {
      return git(a, ['diff', ...(context == null ? [] : [`-U${context}`]), range]);
    },
    /**
     * The change from where the clone left base to its working tree, committed and not: `base` (that commit, else
     * `origin/<base>`), git's `stat` and `patch` as printed, and the `untracked` files (in neither).
     */
    async changes(a, { timeout = 30e3 } = {}) {
      const base = await git(a, ['merge-base', `origin/${a.base}`, 'HEAD'], { timeout }).catch(() => `origin/${a.base}`);
      const raw = (args) => git(a, args, { timeout, raw: true });
      const [stat, patch, untracked] = await Promise.all([
        raw(['diff', '--stat=120', base]), raw(['diff', '--no-color', '--no-ext-diff', base]), raw(['ls-files', '--others', '--exclude-standard']),
      ]);
      return { base, stat, patch, untracked: lines(untracked) };
    },
    /** The commits in `range`, newest first. */
    async commits(a, range) { return lines(await git(a, ['rev-list', range])); },
    /** Commits in `range` (optionally touching `files`), newest first: `[{ sha, subject, body }]`. */
    async logRange(a, range, files = []) {
      const args = ['log', '--format=%H%x1f%s%x1f%b%x1e', range, ...(files.length ? ['--', ...files] : [])];
      const out = await git(a, args, { raw: true }).catch(() => '');
      return out.split('\x1e').map(s => s.trim()).filter(Boolean).map(rec => {
        const [sha = '', subject = '', body = ''] = rec.split('\x1f');
        return { sha: sha.trim(), subject: subject.trim(), body: body.trim() };
      });
    },
    /** The remote's tip of `branch` without a clone (`a` names the repo and where to ask from). Null when absent. */
    async remoteHead(a, branch) {
      const sha = (await io.lsRemote(a, `refs/heads/${branch}`)).trim().split(/\s/)[0];
      return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    },

    // A repo the user keeps on the host (local repos, through `repoAdapter`): Landing's local merge target, base reads.
    /** The commit a local branch points at. */
    async tip(a, branch) { return git(a, ['rev-parse', `refs/heads/${branch}`]); },
    /** Uncommitted changes to tracked files, with untracked files included when requested. */
    async dirty(a, { untracked = false } = {}) {
      return Boolean(await git(a, ['status', '--porcelain', untracked ? '--untracked-files=normal' : '--untracked-files=no']));
    },
    /** Files that are dirty in the worktree: tracked (modified/staged) and untracked. */
    async dirtyFiles(a) {
      const records = paths(await git(a, ['status', '--porcelain', '-z', '--untracked-files=all'], { raw: true }));
      const files = [];
      for (let i = 0; i < records.length; i++) {
        const entry = records[i];
        files.push(entry.slice(3));
        if (/[RC]/.test(entry.slice(0, 2))) files.push(records[++i]);
      }
      return files;
    },
    /** Commit `sha` merged into the checked-out branch with a merge commit; a merge that fails is aborted. */
    async mergeCommit(a, sha, message) {
      try { await git(a, ['merge', '--no-ff', '-m', message, sha]); }
      catch (e) { await quiet(git(a, ['merge', '--abort'])); throw e; }
    },
    /** Branch `to` (not checked out) moved to commit `sha`, a fast-forward only. */
    async fastForward(a, sha, to) { await git(a, ['fetch', '.', `${sha}:${to}`]); },
    /** A file's text at `ref`. */
    async show(a, ref, file) { return git(a, ['show', `${ref}:${file}`]); },
  };
  return clone;
}

/**
 * A repo on the host itself (a local repo: `a.repo` is its path), through `hostGit(repo, args)` (the broker's git).
 * Only the intents that read it or merge into it apply: it is never made, removed or asked remotely.
 * @param {(repo: string, args: string[]) => Promise<string>} hostGit
 * @returns {CloneAdapter}
 */
export function repoAdapter(hostGit) {
  const no = (what) => async () => { throw new Error(`a host repo is not ${what}`); };
  return {
    git: (a, args) => hostGit(a.repo, args).then(s => String(s).trim()),
    read: async (a, file) => readFileSync(join(a.repo, file), 'utf8'),
    write: no('written'),
    fresh: no('cloned'), exists: async (a) => existsSync(a.repo), remove: no('removed'), lsRemote: no('asked remotely'),
  };
}

/**
 * Production: git through the host's exec into the slot's container.
 * @param {{ host: { run: Function, workRoot: string }, url: (a: CloneAgent) => string, env: (a: CloneAgent) => Promise<object> }} deps
 * @returns {CloneAdapter}
 */
export function hostAdapter({ host, url, env }) {
  return {
    async git(a, args, { raw = false, ...opts } = {}) {
      const { stdout } = await host.run(a.slot, ['git', '-C', a.dir, ...args], { ...opts, env: { ...(await env(a)), ...opts.env } });
      return raw ? stdout : stdout.trim();
    },
    async read(a, file) { return (await host.run(a.slot, ['cat', `${a.dir}/${file}`])).stdout; },
    async write(a, file, content) { await host.run(a.slot, ['sh', '-c', 'cat > "$0"', `${a.dir}/${file}`], { input: content }); },
    async fresh(a) {
      // Cloned beside the place and renamed in (see localAdapter): a clone still running elsewhere can't leave half a dir.
      const tmp = `${a.dir}.cloning-${Math.random().toString(36).slice(2, 10)}`;
      await host.run(a.slot, ['mkdir', '-p', host.workRoot]);
      try {
        await host.run(a.slot, ['git', 'clone', '--quiet', url(a), tmp], { env: await env(a) });
        await host.run(a.slot, ['rm', '-rf', a.dir]);
        await host.run(a.slot, ['mv', tmp, a.dir]);
      } finally { await host.run(a.slot, ['rm', '-rf', tmp]).catch(() => {}); }
    },
    exists: (a) => host.run(a.slot, ['test', '-e', a.dir]).then(() => true, () => false),
    async remove(a) { await host.run(a.slot, ['rm', '-rf', a.dir]); },
    async lsRemote(a, ref) { return (await host.run(a.slot, ['git', 'ls-remote', url(a), ref], { env: await env(a) })).stdout; },
  };
}

/** Runs git in `cwd` (null: anywhere); resolves stdout (trimmed unless `raw`), rejects with stderr in the message. */
export function runGit(cwd, args, { timeout = 60e3, input, env = {}, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', cwd ? ['-C', cwd, ...args] : args, { timeout, maxBuffer: 32 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } }, (err, stdout, stderr) => {
      if (err) { err.message = `git ${args[0]}: ${(stderr || err.message).trim().slice(-800)}`; reject(err); }
      else resolve(raw ? stdout : stdout.trim());
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

/**
 * Tests: git on directories under `root`, every clone made from `origin` (a path or URL), whatever the agent's repo.
 * An agent's clone lives at `root` + its `dir`.
 * @param {{ root: string, origin: string }} opts
 * @returns {CloneAdapter & { path(a: CloneAgent): string }}
 */
export function localAdapter({ root, origin }) {
  const path = (a) => join(root, a.dir);
  return {
    path,
    git: (a, args, opts) => runGit(path(a), args, opts),
    read: async (a, file) => readFileSync(join(path(a), file), 'utf8'),
    write: async (a, file, content) => writeFileSync(join(path(a), file), content),
    async fresh(a) {
      // Cloned beside the place and renamed in, so a clone still running in the old broker never leaves half a dir there.
      const tmp = `${path(a)}.cloning-${Math.random().toString(36).slice(2, 10)}`;
      mkdirSync(dirname(path(a)), { recursive: true });
      try {
        await runGit(null, ['clone', '--quiet', origin, tmp]);
        rmSync(path(a), { recursive: true, force: true });
        renameSync(tmp, path(a));
      } finally { rmSync(tmp, { recursive: true, force: true }); }
    },
    exists: async (a) => existsSync(path(a)),
    remove: async (a) => rmSync(path(a), { recursive: true, force: true }),
    lsRemote: (a, ref) => runGit(null, ['ls-remote', origin, ref]),
  };
}
