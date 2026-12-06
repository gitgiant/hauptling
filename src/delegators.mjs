import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve as pathResolve } from 'node:path';
import { kvGet, kvSet } from './db.mjs';
import { detect as detectConfig } from './detect.mjs';
import { VENDORS, githubSlug, home, shellLine } from './util.mjs';
import { dismissAutoModeOffer } from './vendors.mjs';

/*
 * Delegator sessions on the host (PRD "Delegators on the dashboard"): a vendor CLI running the /delegator skill in
 * Hauptling's host tmux (`-L hauptling`), one session per repo, named `dlg-<slug>-<hash>`. The session's tmux
 * options (@hl_repo, @hl_cli, @hl_dir) are the only record of it, so a restarted broker finds it in `list-sessions`.
 * `delegators.tmux` (set by `delegator start`/`resume` from HAUPTLING_DELEGATOR_SESSION) pairs it with a delegator.
 * Everything runs as argv arrays; the launch line reaches tmux as one shell-quoted string.
 */

export const SESSION_RE = /^dlg-[a-z0-9][a-z0-9-]{0,80}$/;
/** GitHub owner (≤39, no leading dash) / repo name (no leading dot or dash). */
export const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
export const ENV_SESSION = 'HAUPTLING_DELEGATOR_SESSION';
/** The window a new session starts with (a web viewer or an attached client resizes it). */
export const SESSION_SIZE = { cols: 200, rows: 50 };
const SOCKET = ['-L', 'hauptling'];
const FIELDS = ['session_name', '@hl_repo', '@hl_cli', '@hl_dir', 'session_created', 'pane_dead', 'session_attached'];

const hostTmux = (args, { timeout = 10e3 } = {}) => new Promise((resolve, reject) => {
  execFile('tmux', [...SOCKET, ...args], { timeout }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout)));
});
/** Runs a command (argv, no shell); never rejects: `{ code, stdout, stderr }`. */
const runCmd = (cmd, args, { cwd, timeout = 10 * 60e3 } = {}) => new Promise((resolve) => {
  execFile(cmd, args, { cwd, timeout, maxBuffer: 8 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') }));
});

/**
 * What the user typed as a repo → `{ kind: 'github', slug }` or `{ kind: 'path', path }` (absolute). Throws for
 * anything else: option-like strings, control characters, relative paths, `..` in a slug.
 */
export function parseRepo(raw, { homeDir = homedir() } = {}) {
  let r = String(raw ?? '').trim();
  if (!r) throw new Error('repo: a local path or owner/name');
  if (r.length > 1024 || /[\x00-\x1f\x7f]/.test(r)) throw new Error('repo: too long, or holds control characters');
  if (r.startsWith('-')) throw new Error('repo: may not start with "-"');
  if (r === '~' || r.startsWith('~/')) r = join(homeDir, r.slice(1));
  if (r.startsWith('/')) return { kind: 'path', path: pathResolve(r) };
  const s = r.replace(/\.git$/, '');
  if (SLUG_RE.test(s) && !s.split('/')[1].startsWith('..')) return { kind: 'github', slug: s };
  throw new Error(`repo: "${r.slice(0, 80)}" is neither owner/name nor an absolute path`);
}

/** The tmux session for a repo key (owner/name or absolute path): readable tail plus 4 hex of the whole key. */
export function sessionName(key) {
  const slug = String(key).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(-40).replace(/^-+/, '') || 'repo';
  return `dlg-${slug}-${createHash('sha1').update(String(key)).digest('hex').slice(0, 4)}`;
}

/** The CLI with the delegator skill invoked for `repo` (Codex names skills with `$`; agy takes its first prompt with -i). */
export function launchLine(cli, repo) {
  if (!VENDORS.includes(cli)) throw new Error(`cli: one of ${VENDORS.join(', ')}`);
  const ask = `${cli === 'codex' ? '$' : '/'}delegator ${repo}`;
  return cli === 'agy' ? ['agy', '-i', ask] : [cli, ask];
}

const onPath = (bin, path = process.env.PATH || '') => path.split(delimiter).some(d => d && existsSync(join(d, bin)));
/**
 * Is this vendor's CLI usable on the host: on PATH, and signed in (its credential file) or holding an API key.
 * Returns `{ ok, why }`.
 */
export function hostSignedIn(cli, { env = process.env, homeDir = homedir(), has = onPath } = {}) {
  if (!has(cli)) return { ok: false, why: `${cli} is not on PATH` };
  const nonEmpty = (p) => { try { return statSync(p).size > 0; } catch { return false; } };
  if (cli === 'claude') {
    const dir = env.CLAUDE_CONFIG_DIR || join(homeDir, '.claude');
    const account = () => { try { return Boolean(JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || homeDir, '.claude.json'), 'utf8')).oauthAccount); } catch { return false; } };
    if (env.ANTHROPIC_API_KEY || nonEmpty(join(dir, '.credentials.json')) || account()) return { ok: true };
  }
  if (cli === 'codex' && (env.OPENAI_API_KEY || nonEmpty(join(env.CODEX_HOME || join(homeDir, '.codex'), 'auth.json')))) return { ok: true };
  if (cli === 'agy' && (env.GEMINI_API_KEY || nonEmpty(join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')))) return { ok: true };
  return { ok: false, why: `${cli} is not signed in on this host` };
}

/**
 * Turns off Claude Code's "Teach auto mode" offer in the host's .claude.json before a delegator session starts. An
 * unreadable file is left alone (throws); the write replaces it in one step, since a running claude may read it.
 */
export function quietHostClaude({ env = process.env, homeDir = homedir() } = {}) {
  const path = join(env.CLAUDE_CONFIG_DIR || homeDir, '.claude.json');
  const had = existsSync(path);
  const state = had ? JSON.parse(readFileSync(path, 'utf8')) : {};
  if (state.autoModeEnvSetup?.dismissed) return false;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.hauptling-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(dismissAutoModeOffer(state), null, 2), { mode: had ? statSync(path).mode & 0o777 : 0o600 });
  renameSync(tmp, path);
  return true;
}

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

/**
 * `db`: for known checkouts (kv `checkout:<owner/name>`) and recent repos. `ensureImage()` resolves to 'built' or
 * 'ready'. Tests pass fakes for `tmux`, `run`, `ensureImage`, `signedIn` and `detect`.
 */
export function createDelegatorSessions({ db, tmux = hostTmux, run = runCmd, reposDir = join(home(), 'repos'), ensureImage = async () => 'ready', signedIn = (cli) => hostSignedIn(cli), detect = detectConfig, quietClaude = quietHostClaude, log = () => {}, now = () => Date.now() }) {
  const launches = new Map(); // launch id → { id, steps, done, error, sid, at }
  let ghCache = { at: -Infinity, repos: [] };

  /** The live delegator sessions on the host tmux; [] when its server isn't running. */
  async function list() {
    const out = await tmux(['list-sessions', '-F', FIELDS.map(f => `#{${f}}`).join('\t')]).catch(() => '');
    return out.split('\n').map(l => l.split('\t')).filter(f => SESSION_RE.test(f[0]))
      .map(([sid, repo, cli, dir, created, dead, attached]) => ({ sid, repo: repo || null, cli: cli || null, dir: dir || null, created: created ? new Date(Number(created) * 1000).toISOString() : null, alive: dead !== '1', attached: Number(attached) > 0 }));
  }
  const find = async (sid) => (await list()).find(s => s.sid === sid) || null;
  const mustSession = (sid) => { if (!SESSION_RE.test(String(sid))) throw new Error(`Not a delegator session: ${String(sid).slice(0, 80)}`); return sid; };

  const git = (dir, args) => run('git', ['-C', dir, ...args]);
  /** The repo key (owner/name, else the path) and its directory, without touching the repo. */
  async function locate(r) {
    if (r.kind === 'path') {
      if (!isDir(r.path)) throw new Error(`${r.path} is not a directory`);
      const url = (await git(r.path, ['remote', 'get-url', 'origin'])).stdout.trim();
      const slug = url ? githubSlug(url) : null;
      return { key: slug || r.path, slug, dir: r.path, inPlace: true };
    }
    const known = db ? kvGet(db, `checkout:${r.slug}`) : null;
    if (known && isDir(known)) return { key: r.slug, slug: r.slug, dir: known, inPlace: true };
    const [owner, name] = r.slug.split('/');
    return { key: r.slug, slug: r.slug, dir: join(reposDir, owner, name), inPlace: false };
  }

  /** Clone, or fetch and fast-forward the default branch of a clean Hauptling-owned clone. */
  async function syncRepo(at, step) {
    const { slug, dir } = at;
    if (at.inPlace) {
      if (slug && db) kvSet(db, `checkout:${slug}`, dir);
      return step(`Repo ${dir}${slug ? ` (${slug})` : ''}: used in place`);
    }
    if (!existsSync(join(dir, '.git'))) {
      mkdirSync(dirname(dir), { recursive: true });
      const c = await run('gh', ['repo', 'clone', slug, dir, '--', '--quiet']);
      if (c.code) throw new Error(`gh repo clone ${slug} failed: ${c.stderr.trim().split('\n').at(-1) || `exit ${c.code}`}`);
      return step(`Cloned ${slug} into ${dir}`);
    }
    if ((await git(dir, ['status', '--porcelain'])).stdout.trim()) return step(`${dir} has uncommitted changes: left as it is`, true);
    const f = await git(dir, ['fetch', '--quiet', 'origin']);
    if (f.code) return step(`git fetch in ${dir} failed (${f.stderr.trim().split('\n').at(-1) || `exit ${f.code}`}): left as it is`, true);
    const head = (await git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim().replace(/^origin\//, '') || 'main';
    const branch = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    const before = (await git(dir, ['rev-parse', head])).stdout.trim();
    // Not on the default branch: update it without switching (a plain refspec only fast-forwards).
    const m = branch === head ? await git(dir, ['merge', '--ff-only', '--quiet', `origin/${head}`]) : await git(dir, ['fetch', '--quiet', 'origin', `${head}:${head}`]);
    if (m.code) return step(`${head} in ${dir} can't be fast-forwarded to origin/${head}: left as it is`, true);
    const after = (await git(dir, ['rev-parse', head])).stdout.trim();
    return step(`${slug}: ${head} ${before && before === after ? 'already up to date' : 'fast-forwarded to origin'}${branch !== head ? ` (checkout stays on ${branch})` : ''}`);
  }

  /** What the delegator needs around the repo: test config (detected, not written), the worker image, gh. */
  async function environment(dir, step) {
    try {
      const cfg = detect(dir);
      const own = cfg.source === 'hauptling.json';
      if (cfg.test) step(`Tests: ${cfg.test.join(' ')} (${own ? "the repo's hauptling.json" : 'detected; `hauptling init` writes it'})`);
      else step('No test command found: add hauptling.json with "test": [argv] (`hauptling init` shows the detected one)', true);
    } catch (e) { step(`hauptling.json: ${e.message}`, true); }
    try { step((await ensureImage()) === 'built' ? 'Worker image built' : 'Worker image present'); }
    catch (e) { step(`Worker image: ${e.message}`, true); }
    const gh = await run('gh', ['auth', 'status']);
    if (gh.code) step('gh is not signed in: run `gh auth login` (pushes, PRs and merges need it)', true);
    else step('gh signed in');
  }

  const quiet = (cli) => {
    if (cli !== 'claude') return;
    try { quietClaude(); } catch (e) { log(`delegator session: could not turn off the auto mode offer: ${e.message}`); }
  };

  /** Starts the CLI in a new session (`remain-on-exit` set in the same tmux command, so a CLI that exits at once leaves its screen). */
  async function newSession(sid, { repo, cli, dir }) {
    quiet(cli);
    await tmux(['new-session', '-d', '-s', sid, '-x', String(SESSION_SIZE.cols), '-y', String(SESSION_SIZE.rows), '-c', dir, '-e', `${ENV_SESSION}=${sid}`, ...(process.env.PATH ? ['-e', `PATH=${process.env.PATH}`] : []), shellLine(launchLine(cli, repo)), // PATH: a running tmux server keeps its old one
      ';', 'set-option', '-w', '-t', `${sid}:`, 'remain-on-exit', 'on',
      ';', 'set-option', '-t', sid, '@hl_repo', repo, ';', 'set-option', '-t', sid, '@hl_cli', cli, ';', 'set-option', '-t', sid, '@hl_dir', dir]);
    log(`delegator session ${sid}: ${cli} in ${dir}`);
  }

  /**
   * `delegator run` and the dashboard's "New delegator": prepares the repo and starts the CLI, or finds the repo's
   * session (an exited one is restarted). `onStep({ text, note })` hears each step. Resolves `{ sid, repo, dir, cli, created, steps }`.
   */
  async function start({ repo: raw, cli = 'claude', onStep = () => {}, strict = false }) {
    launchLine(cli, 'x'); // checks cli
    const r = parseRepo(raw);
    const steps = [];
    const step = (text, note = false) => { const s = { text, note }; steps.push(s); onStep(s); };
    const at = await locate(r);
    const sid = sessionName(at.key);
    const had = await find(sid);
    if (had) {
      if (had.alive) step(`${sid} is already running ${had.cli || 'a CLI'} for ${had.repo || at.key}`);
      else { await restart(sid); step(`${sid}: its CLI had exited; started ${had.cli} again`); }
      return { sid, repo: had.repo || at.key, dir: had.dir || at.dir, cli: had.cli || cli, created: false, steps };
    }
    const signed = signedIn(cli);
    if (!signed.ok) { if (strict) throw new Error(signed.why); step(`${signed.why}: it may ask you to sign in`, true); }
    await syncRepo(at, step);
    await environment(at.dir, step);
    try { await newSession(sid, { repo: at.key, cli, dir: at.dir }); }
    catch (e) {
      if (!/duplicate session/.test(e.message)) throw e;
      step(`${sid} was just started by another request`); // two starts for one repo at once
      return { sid, repo: at.key, dir: at.dir, cli, created: false, steps };
    }
    step(`Started ${cli} in tmux session ${sid}`);
    return { sid, repo: at.key, dir: at.dir, cli, created: true, steps };
  }

  /** Runs the session's CLI again with the same repo and launch line (the skill resumes the repo's delegator). */
  async function restart(sid) {
    const s = await find(mustSession(sid));
    if (!s) throw new Error(`No delegator session ${sid}`);
    if (!s.cli || !s.repo || !s.dir) throw new Error(`${sid} lacks its @hl_ options; close it and start a new one`);
    quiet(s.cli);
    await tmux(['respawn-pane', '-k', '-t', `${sid}:`, '-c', s.dir, '-e', `${ENV_SESSION}=${sid}`, shellLine(launchLine(s.cli, s.repo)), ';', 'set-option', '-w', '-t', `${sid}:`, 'remain-on-exit', 'on']);
    log(`delegator session ${sid}: restarted ${s.cli}`);
    return { sid };
  }

  /** The pane's visible text ('' when the session is gone): the broker compares two reads to see a quiet pane. */
  async function screen(sid) {
    return tmux(['capture-pane', '-p', '-t', `${mustSession(sid)}:`]).catch(() => '');
  }

  async function close(sid) {
    await tmux(['kill-session', '-t', mustSession(sid)]).catch(() => {});
    log(`delegator session ${sid}: closed`);
    return { sid };
  }

  /** `delegator end`: the session closes when its CLI exits (now, if it already has). */
  async function endAfterExit(sid) {
    if (!sid || !SESSION_RE.test(sid)) return;
    const s = await find(sid);
    if (!s) return;
    if (!s.alive) return close(sid);
    await tmux(['set-option', '-w', '-t', `${sid}:`, 'remain-on-exit', 'off']).catch(e => log(`delegator session ${sid}: ${e.message}`));
  }

  /** Starts in the background (dashboard, `delegator run`); `progress(id)` follows it. */
  /** `strict` (the dashboard): refused unless the CLI is signed in here; else that is only a note. */
  function launch({ repo, cli = 'claude', strict = true }) {
    parseRepo(repo);
    launchLine(cli, 'x');
    const signed = signedIn(cli);
    if (strict && !signed.ok) throw new Error(signed.why);
    for (const [k, l] of launches) if (l.done && now() - l.at > 15 * 60e3) launches.delete(k);
    const l = { id: randomUUID().slice(0, 8), steps: [], done: false, error: null, sid: null, at: now() };
    launches.set(l.id, l);
    l.promise = start({ repo, cli, strict, onStep: (s) => l.steps.push(s) }).then(r => { l.sid = r.sid; l.done = true; }, e => { l.error = e.message; l.done = true; log(`delegator launch ${l.id}: ${e.message}`); });
    return { launch: l.id };
  }
  function progress(id) {
    const l = launches.get(String(id));
    if (!l) throw new Error(`No launch ${String(id).slice(0, 20)}`);
    return { launch: l.id, steps: l.steps, done: l.done, error: l.error, sid: l.sid };
  }

  /** The "New delegator" form: recent repos, the user's GitHub repos (cached 5 min), and the CLIs signed in here. */
  async function options() {
    const recent = db ? db.prepare('SELECT repo FROM delegators WHERE repo IS NOT NULL GROUP BY repo ORDER BY MAX(created_at) DESC LIMIT 15').all().map(r => r.repo) : [];
    if (now() - ghCache.at > 5 * 60e3) {
      const r = await run('gh', ['repo', 'list', '--limit', '100', '--json', 'nameWithOwner', '--jq', '.[].nameWithOwner'], { timeout: 20e3 });
      ghCache = { at: now(), repos: r.code ? [] : r.stdout.split('\n').map(s => s.trim()).filter(s => SLUG_RE.test(s)) };
    }
    return { recent, github: ghCache.repos, clis: VENDORS.map(v => ({ cli: v, ...signedIn(v) })) };
  }

  return { list, find, start, restart, screen, close, endAfterExit, launch, progress, options, launches };
}
