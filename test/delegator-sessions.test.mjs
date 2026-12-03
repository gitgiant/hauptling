import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { createDashboard, dashToken } from '../src/dashboard.mjs';
import { loadModels } from '../src/models.mjs';
import { createDelegatorSessions, parseRepo, sessionName, launchLine, hostSignedIn, SESSION_RE, ENV_SESSION } from '../src/delegators.mjs';
import { delegatorView, delegatorHead, terminalKey, newDelegatorForm, launchSteps, repoSuggestions, runLine } from '../web/dashboard/delegators.js';

/**
 * A host tmux server in memory: the commands src/delegators.mjs and src/terminal.mjs send (`;` separates
 * commands, as in real tmux). `kill(sid)` makes a pane's CLI exit.
 */
function fakeTmux() {
  const sessions = new Map();
  const calls = [];
  const flag = (args, f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
  const target = (args) => String(flag(args, '-t') || '').replace(/:$/, '');
  const must = (args) => { const s = sessions.get(target(args)); if (!s) throw new Error(`can't find session: ${target(args)}`); return s; };
  function one(args) {
    const [cmd, ...a] = args;
    if (cmd === 'new-session') {
      const name = flag(a, '-s');
      if (sessions.has(name)) throw new Error(`duplicate session: ${name}`);
      sessions.set(name, { opts: {}, wopts: {}, dead: false, clients: 0, created: 1764370000, dir: flag(a, '-c'), env: flag(a, '-e'), cmd: a.at(-1), size: [flag(a, '-x'), flag(a, '-y')], screen: `$ ${a.at(-1)}\n`, keys: [] });
      return '';
    }
    if (cmd === 'set-option') {
      const s = must(a);
      const rest = a.filter((x, i) => !x.startsWith('-') && a[i - 1] !== '-t');
      if (a.includes('-u')) delete s.wopts[rest[0]]; else (a.includes('-w') ? s.wopts : s.opts)[rest[0]] = rest[1];
      return '';
    }
    if (cmd === 'list-sessions') {
      if (!sessions.size) throw new Error('no server running');
      return [...sessions].map(([n, s]) => flag(a, '-F').replace(/#\{([^}]+)\}/g, (_, k) => (
        k === 'session_name' ? n : k === 'session_created' ? String(s.created) : k === 'pane_dead' ? (s.dead ? '1' : '0') : k === 'session_attached' ? String(s.clients) : s.opts[k] ?? ''))).join('\n') + '\n';
    }
    if (cmd === 'respawn-pane') { const s = must(a); Object.assign(s, { dead: false, dir: flag(a, '-c'), env: flag(a, '-e'), cmd: a.at(-1), screen: `$ ${a.at(-1)}\n` }); return ''; }
    if (cmd === 'kill-session') { must(a); sessions.delete(target(a)); return ''; }
    if (cmd === 'display-message') { const s = must(a); return `${s.dead ? 1 : 0}\n`; }
    if (cmd === 'capture-pane') { const s = must(a); return a.includes('-S') ? 'older\n' : s.screen; }
    if (cmd === 'send-keys') { must(a).keys.push(a.slice(a.indexOf('-t') + 2)); return ''; }
    if (cmd === 'list-clients') { const s = must(a); return s.clients ? '/dev/pts/1: client\n' : ''; }
    if (cmd === 'resize-window') { must(a).size = [flag(a, '-x'), flag(a, '-y')]; return ''; }
    throw new Error(`fake tmux: ${cmd}`);
  }
  async function tmux(args) {
    calls.push(args);
    let out = '';
    for (let i = 0, j; i < args.length; i = j + 1) {
      j = args.indexOf(';', i); if (j < 0) j = args.length;
      out += one(args.slice(i, j));
      const s = sessions.get(target(args.slice(i, j)));
      if (s?.dead && s.wopts['remain-on-exit'] === 'off') sessions.delete(target(args.slice(i, j)));
    }
    return out;
  }
  /** The CLI in `sid` exits: the pane stays (remain-on-exit on) or the session goes. */
  tmux.exit = (sid) => { const s = sessions.get(sid); s.dead = true; if (s.wopts['remain-on-exit'] !== 'on') sessions.delete(sid); };
  return Object.assign(tmux, { sessions, calls });
}

/** git and gh: answers per repo dir, every call recorded. `repos[dir]` = { origin, dirty, branch, behind }. */
function fakeRun(repos = {}) {
  const calls = [];
  async function run(cmd, args) {
    calls.push([cmd, ...args]);
    if (cmd === 'gh') {
      if (args[0] === 'repo' && args[1] === 'clone') { mkdirSync(join(args[3], '.git'), { recursive: true }); repos[args[3]] = { origin: `https://github.com/${args[2]}.git` }; return { code: 0, stdout: '', stderr: '' }; }
      if (args[0] === 'auth') return { code: run.ghSignedIn === false ? 1 : 0, stdout: '', stderr: '' };
      if (args[0] === 'repo' && args[1] === 'list') return { code: 0, stdout: 'me/alpha\nme/beta\n-bad/x\n', stderr: '' };
    }
    if (cmd === 'git') {
      const r = repos[args[1]] || {};
      const g = args.slice(2);
      const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
      if (g[0] === 'remote') return r.origin ? ok(`${r.origin}\n`) : { code: 2, stdout: '', stderr: 'no origin' };
      if (g[0] === 'status') return ok(r.dirty ? ' M file.js\n' : '');
      if (g[0] === 'fetch') return ok();
      if (g[0] === 'symbolic-ref') return ok('origin/main\n');
      if (g[0] === 'rev-parse' && g[1] === '--abbrev-ref') return ok(`${r.branch || 'main'}\n`);
      if (g[0] === 'rev-parse') return ok(`${r.merged ? 'new' : 'old'}\n`);
      if (g[0] === 'merge') { r.merged = Boolean(r.behind); return ok(); }
    }
    return { code: 1, stdout: '', stderr: `fake run: ${cmd} ${args.join(' ')}` };
  }
  return Object.assign(run, { calls, repos });
}

function rig({ repos, signed = { claude: true, codex: true, agy: false } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-dlg-'));
  const db = openDb(':memory:');
  const tmux = fakeTmux();
  const run = fakeRun(repos);
  const opts = { db, tmux, run, reposDir: join(dir, 'repos'), ensureImage: async () => 'ready', signedIn: (cli) => (signed[cli] ? { ok: true } : { ok: false, why: `${cli} is not signed in on this host` }), detect: () => ({ test: ['npm', 'test'], source: 'auto' }) };
  const sessions = createDelegatorSessions(opts);
  return { dir, db, tmux, run, sessions, opts, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('repo strings: owner/name and absolute paths only; options, shell and dot segments are refused', () => {
  assert.deepEqual(parseRepo('gitgiant/hauptling'), { kind: 'github', slug: 'gitgiant/hauptling' });
  assert.deepEqual(parseRepo(' me/my.app.git '), { kind: 'github', slug: 'me/my.app' });
  assert.deepEqual(parseRepo('/home/me/x/../repo'), { kind: 'path', path: '/home/me/repo' });
  assert.deepEqual(parseRepo('~/code/app', { homeDir: '/home/me' }), { kind: 'path', path: '/home/me/code/app' });
  for (const bad of ['', '-oProxyCommand=x', '--upload-pack=x/y', 'me/..', 'me/.hidden', 'me/-x', '-me/x', 'me/x;rm -rf /', '$(id)/x', 'me/x y', 'relative/dir/x', 'repo', '../x',
    'me/x\nother', '/tmp/x\0', 'https://github.com/me/x', `${'a'.repeat(40)}/x`]) {
    assert.throws(() => parseRepo(bad), /repo:/, JSON.stringify(bad));
  }
});

test('session names, launch lines, host sign-in', () => {
  const a = sessionName('gitgiant/hauptling');
  assert.match(a, SESSION_RE);
  assert.match(a, /^dlg-gitgiant-hauptling-[0-9a-f]{4}$/);
  assert.equal(sessionName('gitgiant/hauptling'), a, 'stable');
  assert.notEqual(sessionName('/home/me/Hauptling'), sessionName('/home/me/hauptling'), 'the hash keeps distinct keys apart');
  assert.match(sessionName('/'), SESSION_RE);
  assert.match(sessionName(`/home/${'x'.repeat(300)}`), SESSION_RE);
  assert.deepEqual(launchLine('claude', 'me/app'), ['claude', '/delegator me/app']);
  assert.deepEqual(launchLine('codex', 'me/app'), ['codex', '$delegator me/app']);
  assert.deepEqual(launchLine('agy', 'me/app'), ['agy', '-i', '/delegator me/app']);
  assert.throws(() => launchLine('sh', 'x'), /cli: one of/);
  const home = mkdtempSync(join(tmpdir(), 'hl-home-'));
  const has = () => true;
  assert.deepEqual(hostSignedIn('claude', { env: {}, homeDir: home, has: () => false }), { ok: false, why: 'claude is not on PATH' });
  assert.equal(hostSignedIn('codex', { env: {}, homeDir: home, has }).ok, false);
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(home, '.codex', 'auth.json'), '{"tokens":{}}');
  assert.equal(hostSignedIn('codex', { env: {}, homeDir: home, has }).ok, true);
  assert.equal(hostSignedIn('agy', { env: { GEMINI_API_KEY: 'k' }, homeDir: home, has }).ok, true);
  rmSync(home, { recursive: true, force: true });
});

test('run for a local path: used in place, CLI started in tmux with the session in its env; a second run attaches', async (t) => {
  const r = rig();
  t.after(r.done);
  const repo = join(r.dir, 'mine');
  mkdirSync(repo);
  r.run.repos[repo] = { origin: 'git@github.com:me/mine.git' };
  const steps = [];
  const a = await r.sessions.start({ repo, cli: 'claude', onStep: (s) => steps.push(s.text) });
  assert.equal(a.created, true);
  assert.equal(a.repo, 'me/mine', "a GitHub clone's delegator repo is its owner/name");
  assert.equal(a.sid, sessionName('me/mine'));
  const s = r.tmux.sessions.get(a.sid);
  assert.equal(s.dir, repo);
  assert.equal(s.env, `${ENV_SESSION}=${a.sid}`);
  assert.equal(s.cmd, "'claude' '/delegator me/mine'", 'one shell-quoted string');
  assert.equal(s.wopts['remain-on-exit'], 'on');
  assert.deepEqual([s.opts['@hl_repo'], s.opts['@hl_cli'], s.opts['@hl_dir']], ['me/mine', 'claude', repo]);
  assert.match(steps[0], /used in place/);
  assert.ok(steps.some(x => /Tests: npm test/.test(x)) && steps.some(x => /Worker image present/.test(x)) && steps.some(x => /gh signed in/.test(x)), steps.join(' | '));
  assert.ok(!r.run.calls.some(c => c[1] === 'repo' && c[2] === 'clone'), 'no clone for a local path');
  assert.equal(r.sessions.find && (await r.sessions.find(a.sid)).alive, true);
  // owner/name now finds that checkout too.
  const news = r.tmux.calls.filter(c => c[0] === 'new-session').length;
  const b = await r.sessions.start({ repo: 'me/mine', cli: 'codex' });
  assert.equal(b.created, false);
  assert.equal(b.sid, a.sid);
  assert.equal(b.cli, 'claude', 'the running session is kept');
  assert.equal(r.tmux.calls.filter(c => c[0] === 'new-session').length, news, 'no second session');
  // A path that is not a GitHub clone keeps its path as the repo.
  const local = join(r.dir, 'plain');
  mkdirSync(local);
  const c = await r.sessions.start({ repo: local, cli: 'codex' });
  assert.equal(c.repo, local);
  assert.equal(r.tmux.sessions.get(c.sid).cmd, `'codex' '$delegator ${local}'`);
  await assert.rejects(r.sessions.start({ repo: join(r.dir, 'missing') }), /is not a directory/);
});

test('owner/name: cloned when missing, fast-forwarded when clean, left alone when dirty', async (t) => {
  const r = rig();
  t.after(r.done);
  const steps = [];
  const a = await r.sessions.start({ repo: 'me/app', cli: 'claude', onStep: (s) => steps.push(s) });
  const dir = join(r.dir, 'repos', 'me', 'app');
  assert.deepEqual(r.run.calls.find(c => c[1] === 'repo' && c[2] === 'clone'), ['gh', 'repo', 'clone', 'me/app', dir, '--', '--quiet']);
  assert.equal(steps[0].text, `Cloned me/app into ${dir}`);
  assert.equal(r.tmux.sessions.get(a.sid).dir, dir);
  await r.sessions.close(a.sid);

  // Clean and behind: fetched and fast-forwarded on main.
  Object.assign(r.run.repos[dir], { behind: true });
  r.run.calls.length = 0;
  const s2 = [];
  await r.sessions.start({ repo: 'me/app', cli: 'claude', onStep: (s) => s2.push(s) });
  const git = r.run.calls.filter(c => c[0] === 'git').map(c => c.slice(3).join(' '));
  assert.ok(git.includes('fetch --quiet origin') && git.includes('merge --ff-only --quiet origin/main'), git.join(' | '));
  assert.ok(!r.run.calls.some(c => c[2] === 'clone'));
  assert.equal(s2[0].text, 'me/app: main fast-forwarded to origin');
  await r.sessions.close(sessionName('me/app'));

  // On another branch: main is updated without switching.
  Object.assign(r.run.repos[dir], { branch: 'feature', merged: false });
  r.run.calls.length = 0;
  const s3 = [];
  await r.sessions.start({ repo: 'me/app', cli: 'claude', onStep: (s) => s3.push(s) });
  assert.ok(r.run.calls.some(c => c.slice(3).join(' ') === 'fetch --quiet origin main:main'));
  assert.ok(!r.run.calls.some(c => c[3] === 'merge' || c[3] === 'checkout'));
  assert.match(s3[0].text, /checkout stays on feature/);
  await r.sessions.close(sessionName('me/app'));

  // Dirty: nothing fetched or merged, said so, started anyway.
  Object.assign(r.run.repos[dir], { dirty: true });
  r.run.calls.length = 0;
  const s4 = [];
  const d = await r.sessions.start({ repo: 'me/app', cli: 'claude', onStep: (s) => s4.push(s) });
  assert.ok(!r.run.calls.some(c => ['fetch', 'merge'].includes(c[3])), 'a dirty tree is never touched');
  assert.deepEqual(s4[0], { text: `${dir} has uncommitted changes: left as it is`, note: true });
  assert.equal(d.created, true);
});

test('environment notes: no test command, image build, gh signed out; an unsigned CLI is refused only in strict mode', async (t) => {
  const r = rig();
  t.after(r.done);
  r.run.ghSignedIn = false;
  const s = createDelegatorSessions({ ...r.opts, detect: () => ({ test: null, source: 'auto' }), ensureImage: async () => 'built' });
  const steps = [];
  await s.start({ repo: 'me/app', cli: 'agy', onStep: (x) => steps.push(x) });
  assert.deepEqual(steps.filter(x => x.note).map(x => x.text.split(':')[0]), ['agy is not signed in on this host', 'No test command found', 'gh is not signed in']);
  assert.ok(steps.some(x => x.text === 'Worker image built'));
  await assert.rejects(s.start({ repo: 'me/other', cli: 'agy', strict: true }), /agy is not signed in/);
  assert.throws(() => s.launch({ repo: 'me/other', cli: 'agy' }), /agy is not signed in/, 'the dashboard offers signed-in CLIs only');
});

test('lifecycle: exit leaves the session ended; restart reruns the launch line; end closes it once the CLI exits; rediscovery', async (t) => {
  const r = rig();
  t.after(r.done);
  const a = await r.sessions.start({ repo: 'me/app', cli: 'codex' });
  r.tmux.exit(a.sid);
  assert.equal((await r.sessions.find(a.sid)).alive, false, 'remain-on-exit keeps an exited CLI');
  await r.sessions.restart(a.sid);
  const s = r.tmux.sessions.get(a.sid);
  assert.equal(s.dead, false);
  assert.equal(s.cmd, "'codex' '$delegator me/app'");
  assert.equal(s.env, `${ENV_SESSION}=${a.sid}`);
  // A run while it has exited restarts it rather than starting another.
  r.tmux.exit(a.sid);
  const again = await r.sessions.start({ repo: 'me/app' });
  assert.equal(again.created, false);
  assert.equal(r.tmux.sessions.get(a.sid).dead, false);

  // Nothing is killed because no one is attached; a broker restart (a new module on the same tmux) finds it again.
  const later = createDelegatorSessions(r.opts);
  assert.deepEqual((await later.list()).map(x => [x.sid, x.repo, x.cli, x.alive]), [[a.sid, 'me/app', 'codex', true]]);

  // delegator end: closes after the CLI exits, not before.
  await later.endAfterExit(a.sid);
  assert.ok(r.tmux.sessions.has(a.sid));
  r.tmux.exit(a.sid);
  assert.ok(!r.tmux.sessions.has(a.sid), 'gone once the CLI exits');
  // Already exited: closed at once.
  const b = await later.start({ repo: 'me/b', cli: 'claude' });
  r.tmux.exit(b.sid);
  await later.endAfterExit(b.sid);
  assert.ok(!r.tmux.sessions.has(b.sid));
  await assert.rejects(later.restart('dlg-; kill-server'), /Not a delegator session/);
  await assert.rejects(later.close('../x'), /Not a delegator session/);
  assert.deepEqual(await later.list(), [], 'no tmux server: no sessions');
});

function coreFor(db, sessions) {
  const host = { workRoot: '/hl/work', async run() { return { stdout: '' }; }, async hostGit() { return 'main'; }, async startWorker() {}, async stopWorker() {}, async tmuxAlive() { return true; }, async tmuxType() {}, async tmuxCapture() { return ''; }, attachArgv: () => [] };
  const gh = { gitAuthEnv: async () => ({}), prFind: async () => null };
  return { host, core: createCore({ db, host, github: gh, sessions, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://w', publicUrl: 'http://p', runnerToken: 'RUN' }) };
}

test('pairing: delegator start and resume record the tmux session; end closes it after exit; attach finds it', async (t) => {
  const r = rig();
  t.after(r.done);
  const { core } = coreFor(r.db, r.sessions);
  const a = await r.sessions.start({ repo: 'me/app', cli: 'claude' });
  const { id } = await core.call('delegator.start', { repo: 'me/app', cli: 'claude', tmux: a.sid });
  assert.equal(r.db.prepare('SELECT tmux FROM delegators WHERE id = ?').get(id).tmux, a.sid);
  const { id: other } = await core.call('delegator.start', { repo: 'me/x', tmux: 'not a session; rm' });
  assert.equal(r.db.prepare('SELECT tmux FROM delegators WHERE id = ?').get(other).tmux, null, 'anything but a dlg- name is ignored');
  assert.equal((await core.call('delegator.session', { target: id })).sid, a.sid);
  assert.equal((await core.call('delegator.session', { target: a.sid })).sid, a.sid);
  await assert.rejects(core.call('delegator.session', { target: other }), /not running under Hauptling: start it with `hauptling delegator run`/);
  // A resumed delegator takes the session over.
  await core.call('resume', { delegator: other, tmux: a.sid });
  assert.deepEqual(r.db.prepare('SELECT id, tmux FROM delegators ORDER BY id').all().filter(d => d.tmux).map(d => d.id), [other]);
  await core.call('delegator.end', { delegator: other });
  await new Promise(res => setTimeout(res, 10));
  assert.equal(r.tmux.sessions.get(a.sid).wopts['remain-on-exit'], 'off');
  r.tmux.exit(a.sid);
  await assert.rejects(core.call('delegator.session', { target: other }), /is gone/);
  // Workers can't start host CLIs.
  const { core: c2 } = coreFor(openDb(':memory:'), null);
  await assert.rejects(c2.call('delegator.launch', { repo: 'me/app' }), /no delegator sessions/);
});

test('delegator max auto follows joined hosts while fixed max stays fixed', async (t) => {
  const r = rig();
  t.after(r.done);
  const { core } = coreFor(r.db, r.sessions);
  const { id: automatic } = await core.call('delegator.start', { repo: 'me/auto' });
  const { id: fixed } = await core.call('delegator.start', { repo: 'me/fixed', max: 7 });
  const caps = async () => new Map((await core.call('delegator.list')).map(d => [d.id, [d.effective_max_agents, Boolean(d.auto_max_agents)]]));
  assert.deepEqual((await caps()).get(automatic), [3, true]);
  assert.deepEqual((await caps()).get(fixed), [7, false]);
  r.db.prepare("INSERT INTO hosts (name, key_hash, created_at) VALUES ('desktop', 'key', 'now'), ('old', 'key2', 'now')").run();
  assert.deepEqual((await caps()).get(automatic), [9, true]);
  r.db.prepare("UPDATE hosts SET key_hash = NULL WHERE name = 'old'").run();
  assert.deepEqual((await caps()).get(automatic), [6, true]);
  await core.call('delegator.set', { delegator: fixed, max: 'auto' });
  assert.deepEqual((await caps()).get(fixed), [6, true]);
  await core.call('delegator.set', { delegator: automatic, max: 5 });
  assert.deepEqual((await caps()).get(automatic), [5, false]);
});

async function dashRig() {
  const r = rig();
  const { core, host } = coreFor(r.db, r.sessions);
  const dash = createDashboard({ db: r.db, dbPath: ':memory:', core, host, sessions: r.sessions, hostTmux: r.tmux });
  const tok = dashToken(r.db);
  async function req(path, { method = 'GET', headers = {}, body, wait = 0 } = {}) {
    const chunks = body ? [JSON.stringify(body)] : [];
    const closers = [];
    const q = { method, url: path, headers: { host: '127.0.0.1:47800', cookie: `hl_dash=${tok}`, ...headers }, socket: { localAddress: '127.0.0.1' }, on(ev, fn) { if (ev === 'close') closers.push(fn); }, async *[Symbol.asyncIterator]() { yield* chunks; } };
    const res = { code: 0, body: '', ended: false, writableLength: 0, writeHead(c) { this.code = c; }, end(b) { this.body += b ?? ''; this.ended = true; }, write(b) { this.body += b; } };
    await dash.handle(q, res, new URL(path, 'http://x'));
    if (wait) { await new Promise(x => setTimeout(x, wait)); for (const fn of closers) fn(); }
    let json = null;
    try { json = JSON.parse(res.body); } catch {}
    return { ...res, json };
  }
  const post = (path, body) => req(path, { method: 'POST', headers: { 'x-hauptling': '1' }, body });
  return { ...r, core, dash, req, post };
}
const events = (body, kind) => body.split('\n\n').filter(b => b.startsWith(`event: ${kind}\n`)).map(b => JSON.parse(b.slice(b.indexOf('data: ') + 6)));

test('dashboard: options, create with progress, board pairing, terminal frames, keys only with input on', async (t) => {
  const r = await dashRig();
  t.after(r.done);
  const opts = (await r.req('/dash/delegators/options')).json;
  assert.deepEqual(opts.github, ['me/alpha', 'me/beta'], 'only valid owner/name suggestions');
  assert.deepEqual(opts.clis.filter(c => c.ok).map(c => c.cli), ['claude', 'codex']);

  assert.equal((await r.req('/dash/delegators/new', { method: 'POST', body: { repo: 'me/app', cli: 'claude' } })).code, 403, 'needs X-Hauptling');
  for (const repo of ['-x/y', 'me/app; id', 'me/..']) assert.match((await r.post('/dash/delegators/new', { repo, cli: 'claude' })).json.error, /repo:/);
  assert.match((await r.post('/dash/delegators/new', { repo: 'me/app', cli: 'agy' })).json.error, /not signed in/);
  assert.match((await r.post('/dash/delegators/new', { repo: 'me/app', cli: 'bash' })).json.error, /cli: one of/);

  const { launch } = (await r.post('/dash/delegators/new', { repo: 'me/app', cli: 'claude' })).json;
  await r.sessions.launches.get(launch).promise;
  const p = (await r.req(`/dash/delegators/launch/${launch}`)).json;
  assert.equal(p.done, true);
  assert.equal(p.error, null);
  assert.equal(p.sid, sessionName('me/app'));
  assert.deepEqual(p.steps.map(s => s.text.split(' ')[0]), ['Cloned', 'Tests:', 'Worker', 'gh', 'Started']);
  assert.equal((await r.req('/dash/delegators/launch/nope')).code, 400);

  // Before `delegator start` runs in it: a loose session on the board; after: on its delegator.
  let b = (await r.req('/dash/board')).json;
  assert.deepEqual(b.sessions.map(s => [s.sid, s.repo, s.cli, s.alive]), [[p.sid, 'me/app', 'claude', true]]);
  const { id } = await r.core.call('delegator.start', { repo: 'me/app', cli: 'claude', tmux: p.sid });
  await r.core.call('delegator.start', { repo: 'me/plain' });
  b = (await r.req('/dash/board')).json;
  assert.deepEqual(b.sessions, []);
  assert.deepEqual(b.delegators.map(d => [d.effective_max_agents, Boolean(d.auto_max_agents)]), [[3, true], [3, true]]);
  assert.equal(b.delegators.find(d => d.id === id).session.sid, p.sid);
  assert.equal(b.delegators.find(d => d.repo === 'me/plain').session, null);

  // The terminal: frames from the host tmux, keys refused until input is on, then sent to the session.
  const tmuxSession = r.tmux.sessions.get(p.sid);
  tmuxSession.screen = '\x1b[1m> \x1b[0mdelegating\n';
  const st = await r.req(`/dash/term/${p.sid}/stream`, { wait: 60 });
  assert.equal(events(st.body, 'frame')[0].text, '\x1b[1m> \x1b[0mdelegating\n');
  assert.equal(events(st.body, 'history')[0].text, 'older\n');
  assert.equal(events(st.body, 'input')[0].input, false);
  assert.equal((await r.req(`/dash/term/${p.sid}/keys`, { method: 'POST', body: { keys: [{ t: 'lit', v: 'x' }] } })).code, 403);
  assert.match((await r.post(`/dash/term/${p.sid}/keys`, { keys: [{ t: 'lit', v: 'x' }] })).json.error, /Input is off/);
  assert.equal((await r.post(`/dash/term/${p.sid}/input`, { on: true })).json.input, true);
  await r.post(`/dash/term/${p.sid}/keys`, { keys: [{ t: 'lit', v: 'go on' }, { t: 'key', v: 'Enter' }] });
  assert.deepEqual(tmuxSession.keys, [['-l', '--', 'go on'], ['Enter']], 'text after --: a leading - is not a flag');
  assert.match((await r.post(`/dash/term/${p.sid}/keys`, { keys: [{ t: 'key', v: 'kill-server' }] })).json.error, /Bad key/);
  // Its window follows a web viewer (the size lease), like an agent's.
  const viewer = events(st.body, 'viewer')[0].id;
  assert.ok(viewer);
  const st2 = await r.req(`/dash/term/${p.sid}/stream`, { wait: 0 });
  const v2 = events(st2.body, 'viewer')[0].id;
  await r.post(`/dash/term/${p.sid}/size`, { viewer: v2, size: { cols: 90, rows: 30 } });
  await new Promise(x => setTimeout(x, 20));
  assert.deepEqual(tmuxSession.size, ['90', '30']);
  assert.equal((await r.req('/dash/term/dlg-nope-0000/stream', { wait: 30 })).body.includes('event: end'), true, 'a missing session ends its stream');
});

test('dashboard: an exited CLI shows as ended with Restart and Close; Close kills the session', async (t) => {
  const r = await dashRig();
  t.after(r.done);
  const a = await r.sessions.start({ repo: 'me/app', cli: 'codex' });
  const { id } = await r.core.call('delegator.start', { repo: 'me/app', cli: 'codex', tmux: a.sid });
  r.tmux.exit(a.sid);
  const st = await r.req(`/dash/term/${a.sid}/stream`, { wait: 30 });
  assert.equal(events(st.body, 'end')[0].reason, 'CLI exited');
  assert.ok(events(st.body, 'frame').length, 'the last screen is still sent');
  let b = (await r.req('/dash/board')).json;
  const v = delegatorView(b, `dlg:${id}`);
  assert.equal(v.state, 'ended');
  const h = (tag, props = {}, ...kids) => ({ tag, ...props, kids: kids.flat(Infinity).filter(k => k != null && k !== false) });
  const labels = (nodes) => JSON.stringify(nodes).match(/"kids":\["(Restart|Close)"\]/g)?.map(x => x.slice(9, -2)) || [];
  assert.deepEqual(labels(delegatorHead(h, v, {})), ['Restart', 'Close']);
  assert.equal((await r.post(`/dash/delegators/${a.sid}/restart`)).json.sid, a.sid);
  assert.equal(r.tmux.sessions.get(a.sid).dead, false);
  b = (await r.req('/dash/board')).json;
  assert.equal(delegatorView(b, `dlg:${id}`).state, 'running');
  assert.deepEqual(labels(delegatorHead(h, delegatorView(b, `dlg:${id}`), {})), []);
  await r.post(`/dash/delegators/${a.sid}/close`);
  assert.ok(!r.tmux.sessions.has(a.sid));
  b = (await r.req('/dash/board')).json;
  assert.equal(delegatorView(b, `dlg:${id}`).state, 'outside');
  assert.match((await r.post('/dash/delegators/dlg-x;y/close')).json?.error || 'Not found', /Not found/);
});

test('dashboard after a broker restart: a new broker finds the sessions and their pairing', async (t) => {
  const r = await dashRig();
  t.after(r.done);
  const a = await r.sessions.start({ repo: 'me/app', cli: 'claude' });
  const { id } = await r.core.call('delegator.start', { repo: 'me/app', tmux: a.sid });
  const sessions = createDelegatorSessions(r.opts);
  const { core, host } = coreFor(r.db, sessions);
  const dash = createDashboard({ db: r.db, dbPath: ':memory:', core, host, sessions, hostTmux: r.tmux });
  const b = await dash.snapshot();
  assert.equal(b.delegators.find(d => d.id === id).session.sid, a.sid);
  assert.equal(b.delegators.find(d => d.id === id).session.alive, true);
});

test('web: delegator view states, terminal key, form and launch steps', () => {
  const h = (tag, props = {}, ...kids) => ({ tag, ...props, kids: kids.flat(Infinity).filter(k => k != null && k !== false) });
  const s = { sid: 'dlg-me-app-1a2b', repo: 'me/app', cli: 'claude', alive: true, attached: false, created: '2026-11-28T10:00:00Z' };
  const board = { delegators: [{ id: 'd_1', repo: 'me/app', cli: 'claude', session: s }, { id: 'd_2', repo: 'me/old', cli: 'codex', session: null }], sessions: [{ ...s, sid: 'dlg-me-new-0000', repo: 'me/new', alive: false }] };
  assert.equal(delegatorView(board, 'dlg:d_1').state, 'running');
  assert.equal(delegatorView(board, `dlg:${s.sid}`).d.id, 'd_1', 'a session selected before pairing follows its delegator');
  assert.equal(delegatorView(board, 'dlg:d_2').state, 'outside');
  assert.equal(delegatorView(board, 'dlg:dlg-me-new-0000').state, 'ended');
  assert.equal(delegatorView(board, 'dlg:gone'), null);
  assert.equal(delegatorView(board, 'claude_x'), null);
  assert.equal(terminalKey(delegatorView(board, 'dlg:d_1')), `${s.sid}|running`);
  const outside = JSON.stringify(delegatorHead(h, delegatorView(board, 'dlg:d_2')));
  assert.match(outside, /Not running under Hauptling: start it with `hauptling delegator run --repo me\/old --cli codex`/);
  assert.equal(runLine('me/app', 'claude'), 'hauptling delegator run --repo me/app');
  assert.deepEqual(repoSuggestions({ recent: ['me/a', 'me/b'], github: ['me/b', 'me/c'] }), ['me/a', 'me/b', 'me/c']);
  const form = JSON.stringify(newDelegatorForm(h, { recent: [], github: ['me/x'], clis: [{ cli: 'claude', ok: true }, { cli: 'agy', ok: false, why: 'agy is not signed in on this host' }] }, {}));
  assert.match(form, /"value":"claude"/);
  assert.doesNotMatch(form, /"value":"agy"/, 'only signed-in CLIs are offered');
  assert.match(form, /Not offered: agy is not signed in on this host/);
  const steps = JSON.stringify(launchSteps(h, { steps: [{ text: 'Cloned', note: false }, { text: 'dirty', note: true }], done: false, error: null }, () => ({ tag: 'spin' })));
  assert.match(steps, /"class":"ok".*Cloned.*"class":"note".*dirty.*"class":"busy"/);
});
