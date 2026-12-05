import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import * as A from '../src/agents.mjs';
import { git, settle, tempClones } from './clone-fixture.mjs';
import { runHook } from '../bin/hauptling.mjs';
import { repoCheck } from '../src/repo-check.mjs';

/** Fake worker host: records commands; git in the workers' clones is real (test/clone-fixture.mjs). */
function fakeHost() {
  const calls = [];
  const typed = [];
  const state = {};
  return {
    calls, typed, state,
    async run(user, argv, opts = {}) {
      calls.push([user, ...argv]);
      if (opts.input !== undefined) state.input = opts.input;
      if (argv[0] === 'cat' && argv[1].endsWith('.mcp.json')) { if (!state.mcpJson) throw new Error('no file'); return { stdout: JSON.stringify(state.mcpJson) }; }
      if (argv[0] === 'cat' && argv[1].endsWith('hauptling.json')) { if (!state.config) throw new Error('no file'); return { stdout: JSON.stringify(state.config) }; }
      return { stdout: '' };
    },
    workRoot: '/hl/work',
    async startWorker({ slot, id, dir, argv, env, mcp, codegraphCache }) { calls.push(['tmux', slot, id, dir, argv, env]); state.mcp = mcp; state.codegraphCache = codegraphCache; },
    async tmuxType(user, session, text) { typed.push([session, text]); },
    async stopWorker(user, session) { calls.push(['kill', session]); },
    alive: true, screen: '',
    async tmuxAlive() { return this.alive; },
    async tmuxCapture() { return this.screen; },
    attachArgv: (u, s) => ['wsl.exe', '-u', u, 'tmux', 'attach', '-t', s],
    // The local repo: its branches are where the workers pushed them (`tip`: the clones' origin), `main` is checked out.
    tip: () => null,
    async hostGit(repo, args) {
      if (args[0] === 'show' && args[1]?.endsWith(':hauptling.json')) return JSON.stringify({ reportNeedsTest: false });
      return args[1]?.startsWith('refs/heads/') ? this.tip(args[1].slice('refs/heads/'.length)) : 'main';
    },
  };
}

/** `gh.head()`: the PR's head on GitHub (`reported` points it at the pushed branch). */
function fakeGithub({ required = [] } = {}) {
  const log = [];
  const gh = {
    log,
    head: () => undefined,
    gitAuthEnv: async () => ({ X: '1' }),
    prFind: async () => null,
    prCreate: async (slug, head, base, title) => { log.push(['create', slug, head, base, title]); return { url: `https://github.com/${slug}/pull/5`, number: 5 }; },
    requiredChecks: async () => required,
    prAutoMerge: async (s, n) => log.push(['auto', n]),
    prMerge: async (s, n) => log.push(['merge', n]),
    prView: async () => ({ state: 'MERGED', headRefOid: gh.head(), statusCheckRollup: [], mergeCommit: { oid: 'e'.repeat(40) } }),
    /** Simulated hauptling.json content; null by default (no opt-out). */
    _hauptlingJson: null,
    fileAt: async (slug, file, base) => {
      if (file !== 'hauptling.json') throw new Error('not found');
      if (!gh._hauptlingJson) throw new Error('404');
      return gh._hauptlingJson;
    },
  };
  return gh;
}

function setup(ghOrOpts = fakeGithub(), opts) {
  const gh = typeof ghOrOpts === 'object' && ghOrOpts && 'log' in ghOrOpts ? ghOrOpts : fakeGithub();
  // Most core tests exercise unrelated report flows; guard-specific tests opt in explicitly.
  if (!gh._hauptlingJson) gh._hauptlingJson = JSON.stringify({ reportNeedsTest: false });
  const clonesOpts = typeof ghOrOpts === 'object' && !('log' in ghOrOpts) ? ghOrOpts : (opts || {});
  const db = openDb(':memory:');
  const host = fakeHost();
  const toasts = [];
  const settings = staticSettings({ flakyRerun: false }); // a failed gate fails at once here (flaky reruns: test/flaky.test.mjs)
  const clones = tempClones(clonesOpts);
  host.tip = clones.tip;
  const core = createCore({ db, host, settings, clone: clones.clone, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: t => toasts.push(t), models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  return { db, host, clones, core, gh, toasts, settings };
}

test('repo check queues an admin container job and exposes its preflight before proceeding', async () => {
  const { core, host } = setup();
  const lines = [];
  let finish, running;
  const preflight = { source: 'auto', config: { test: ['cargo', 'test'] }, tools: { cargo: { state: 'available', version: 'cargo 1.2.3' } }, required: [], selector: '' };
  host.runTestJob = job => {
    running = job;
    return new Promise(resolve => { finish = resolve; });
  };
  host.testRepoCheck = (job, proceed) => {
    if (!running) return null;
    assert.equal(job.id, running.id);
    if (proceed) {
      assert.ok(lines.includes('  cargo: cargo 1.2.3'));
      finish({ sha: running.sha, status: 'pass', blockedHosts: [] });
    }
    return preflight;
  };
  assert.equal(await repoCheck({ repo: 'gitgiant/demo', base: 'stable', timeout: 25 }, {
    call: core.call, out: line => lines.push(line), pause: settle,
  }), 0);
  assert.equal(running.url, 'https://github.com/gitgiant/demo.git');
  assert.equal(running.base, 'stable');
  assert.equal(running.timeout_s, 25);
  assert.ok(lines.includes('PASS'));
});

test('pause holds its slot, hooks, mail, and CPU and GPU jobs until unpause restores the state', async () => {
  const { core, db, host } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo', max: 1 });
  host.gpuAvailable = async () => true;
  host.pauseWorker = async (slot, id) => host.calls.push(['pause', slot, id]);
  host.unpauseWorker = async (slot, id) => host.calls.push(['unpause', slot, id]);
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  await core.call('ask', { question: 'Which approach?', choices: ['A', 'B'] }, who);
  for (const action of ['pause', 'unpause', 'restart']) {
    await assert.rejects(core.call(action, { agent: id }, who), /not allowed for workers/);
  }
  const cpu = await core.call('test.request', { agent: id, sha: 'abc' });
  const gpu = await core.call('test.request', { agent: id, sha: 'abc', gpu: true });
  const other = await core.call('test.request', { repo: 'gitgiant/other', sha: 'def' });
  await core.call('pause', { agent: id });
  assert.equal(A.shown(row()), 'paused');
  assert.equal(row().slot, 'hl-w1');
  assert.deepEqual(host.calls.at(-1), ['pause', 'hl-w1', id]);

  let probes = 0;
  host.tmuxAlive = async () => { probes++; return false; };
  await core.watch(Date.now() + 3600e3);
  assert.equal(probes, 0);
  assert.equal(A.shown(row()), 'paused');
  await core.call('mail.send', { from: 'user', to: id, text: 'stay queued' });
  assert.deepEqual(await core.call('hook', { event: 'Stop' }, who), {});
  assert.equal(host.typed.length, 0);
  assert.equal(db.prepare('SELECT seen_at FROM mail WHERE recipient = ?').get(id).seen_at, null);
  assert.equal((await core.call('test.claim', { wait: 0 })).job.id, other.id);
  assert.equal((await core.call('test.claim', { wait: 0 })).job, null);
  assert.equal((await core.call('test.claim', { gpu: true, wait: 0 })).job, null);
  await assert.rejects(core.call('test.run', { id: cpu.id }), /paused/);

  await core.call('unpause', { agent: id });
  assert.equal(row().state, 'blocked');
  assert.deepEqual(host.calls.at(-1), ['unpause', 'hl-w1', id]);
  assert.equal((await core.call('test.claim', { wait: 0 })).job.id, cpu.id);
  assert.equal((await core.call('test.claim', { gpu: true, wait: 0 })).job.id, gpu.id);
  assert.deepEqual((await core.call('wait', { timeout: 0, all: true })).events.map(e => e.kind), ['question', 'paused', 'resumed']);
});

test('a running merge gate can finish during pause and applies its result on resume', async () => {
  const { core, db, host } = setup();
  host.pauseWorker = async () => {};
  host.unpauseWorker = async () => {};
  await core.call('delegator.start', { repo: 'gitgiant/demo', automerge: false });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent().token, 'ADMIN');
  await core.call('report', { text: 'ready for tests' }, who);
  await settle();
  const { job } = await core.call('test.claim', { wait: 0 });
  await core.call('pause', { agent: id });
  await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 0, failed: 1 } });
  assert.equal(A.shown(agent()), 'paused');
  assert.equal(agent().state, 'done'); // its lifecycle, kept while paused
  await core.call('unpause', { agent: id });
  assert.equal(agent().state, 'working');
  assert.ok((await core.call('wait', { timeout: 0, all: true })).events.some(e => e.kind === 'gate-failed'));
});

test('restart resumes recorded Claude and Codex sessions and keeps a fresh launch ready', async () => {
  for (const [vendor, sessionId, expected] of [
    ['claude', 'claude-session', ['--resume', 'claude-session']],
    ['codex', 'codex-session', ['resume', 'codex-session']],
    ['agy', 'agy-session', null],
    ['claude', null, null],
  ]) {
    const { core, db, host, clones } = setup();
    await core.call('delegator.start', { repo: 'gitgiant/demo' });
    const { id } = await core.call('spawn', { brief: 'original task', vendor, mode: 'cheapest' });
    await settle();
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    const who = core.authenticate(agent.token, 'ADMIN');
    if (sessionId) await core.call('hook', { vendor, event: 'SessionStart', sessionId }, who);
    await core.call('mail.send', { from: 'user', to: id, text: 'unread follow-up' });
    host.calls.length = 0;
    const seen = clones.log.length;
    let options;
    host.restartWorker = async opts => { options = opts; return vendor !== 'agy'; };
    await core.call('restart', { agent: id });
    assert.equal(options.dir, agent.dir);
    assert.equal(options.slot, agent.slot);
    assert.equal(options.env.HAUPTLING_TOKEN, agent.token);
    assert.equal(options.argv[0], vendor);
    const preamble = 'You were restarted; continue from the current state of the branch and working tree.';
    assert.ok(options.argv.at(-1).startsWith(preamble));
    assert.ok(host.state.input.startsWith(preamble));
    assert.match(host.state.input, /original task/);
    if (expected) {
      assert.equal(options.resumeArgv[0], vendor);
      assert.ok(options.resumeArgv.includes(expected[0]));
      assert.equal(options.resumeArgv.at(-2), expected[1]);
    } else assert.equal(options.resumeArgv, undefined);
    assert.deepEqual(clones.log.slice(seen).filter(([k]) => k === 'make' || k === 'checkout' || k === 'remove'), []);
    assert.equal(host.calls.some(c => c[0] === 'tmux'), vendor === 'agy', 'a missing container reuses the existing clone');
    assert.equal(db.prepare('SELECT seen_at FROM mail WHERE recipient = ?').get(id).seen_at, null);
    const updated = db.prepare('SELECT state, branch FROM agents WHERE id = ?').get(id);
    assert.equal(updated.state, 'working');
    assert.equal(updated.branch, agent.branch);
    assert.ok((await core.call('wait', { timeout: 0, all: true })).events.some(e => e.kind === 'restarted'));
    db.close();
  }
});

test('report: the spend line counts from the previous report; a question report does not move the mark', async () => {
  const { db, core } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo', cli: 'claude' });
  const s = await core.call('spawn', { brief: 'task', model: 'haiku-5-5', vendor: 'claude' });
  await settle();
  const who = core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(s.id).token, 'ADMIN');
  const spentSoFar = (tokens, cost, points) => db.prepare('UPDATE agents SET usage = ?, points_5h = ? WHERE id = ?').run(JSON.stringify({ tokens_in: tokens, tokens_out: 100, cost_usd: cost }), points, s.id);
  const reported = async () => (await core.call('wait', { timeout: 1, all: true })).events.find(e => e.kind === 'report').text;
  spentSoFar(3000, 1, 12);
  await core.call('report', { text: 'first' }, who);
  assert.match(await reported(), /spent: 3k in\/100 out tok · \$1\.00 · 5h \+12 \(own share\) · 0 test rounds/);
  spentSoFar(4000, 1.1, 14);
  await core.call('report', { text: 'stuck', status: 'question', questions: ['which way?'] }, who);
  spentSoFar(5000, 1.25, 17);
  await core.call('report', { text: 'second' }, who);
  assert.match(await reported(), /spent: 2k in\/0 out tok · \$0\.25 · 5h \+5 \(own share\)/);
});

test('spawn → hooks → mail wake → report → PR without required checks → gate test → merge → slot freed', async () => {
  const { db, host, clones, core, gh } = setup();
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', cli: 'claude' });
  const s = await core.call('spawn', { brief: '# Add thing\nDo it.', model: 'haiku-5-5', vendor: 'claude' });
  assert.equal(s.state, 'spawning');
  await settle();
  const a = db.prepare('SELECT * FROM agents WHERE id = ?').get(s.id);
  assert.equal(a.state, 'working');
  assert.equal(a.slot, 'hl-w1');
  const tmux = host.calls.find(c => c[0] === 'tmux');
  assert.match(host.state.input, /explicit fallback.*authorization, not a question/i);
  assert.match(host.state.input, /Don't stop with a partial report or ask a follow-up about that fallback/);
  const argv = tmux[4];
  assert.equal(argv[0], 'claude');
  assert.equal(argv[argv.indexOf('--model') + 1], 'claude-haiku-5-5');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'low', 'tier 1 gets the tier-1 effort');
  assert.equal(tmux[5].HAUPTLING_AGENT, s.id);
  assert.ok(clones.log.some(([k, id]) => k === 'make' && id === s.id));
  assert.equal(clones.git(s.id, 'rev-parse', '--abbrev-ref', 'HEAD'), `hl/${s.id}`);

  const who = core.authenticate(a.token, 'ADMIN');
  assert.deepEqual(who, { role: 'agent', agent: s.id });
  await assert.rejects(core.call('kill', { agent: s.id }, who), /not allowed/);

  const start = await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'x' }, who);
  assert.match(start.context, /identity/);
  assert.deepEqual(await core.call('hook', { vendor: 'claude', event: 'Stop' }, who), {});
  await core.call('reply', { agent: s.id, text: 'use the fast path' });
  assert.match(host.typed[0][1], /use the fast path/);
  await core.call('mail.send', { from: 'user', to: s.id, text: 'second note' });
  assert.equal(host.typed.length, 1, 'not idle anymore: no second wake');
  const post = await core.call('hook', { vendor: 'claude', event: 'PostToolUse' }, who);
  assert.match(post.context, /second note/);

  clones.started(s.id);
  clones.dirty(s.id, 'x.js');
  db.prepare('UPDATE agents SET usage = ?, points_5h = 12 WHERE id = ?').run(JSON.stringify({ tokens_in: 3000, tokens_out: 400, cost_usd: 1 }), s.id);
  const r = await core.call('report', { text: 'Added thing with tests' }, who);
  assert.equal(r.committed, true, 'leftover changes are committed for the worker');
  assert.equal(clones.git(s.id, 'status', '--porcelain'), '');
  assert.equal(r.pushed, true);
  const head = clones.head(s.id);
  assert.equal(clones.tip(`hl/${s.id}`), head);
  await settle();
  assert.deepEqual(gh.log[0], ['create', 'gitgiant/demo', `hl/${s.id}`, 'main', 'Add thing']);
  const ev = await core.call('wait', { timeout: 1, all: true });
  assert.ok(ev.events.some(e => e.kind === 'report'));
  assert.match(ev.events.find(e => e.kind === 'report').text, /spent: 3k in\/400 out tok · \$1\.00 · 5h \+12 \(own share\) · 0 test rounds/, 'the delegator sees what the task spent');

  const runner = core.authenticate('RUN', 'ADMIN');
  const { job } = await core.call('test.claim', { wait: 0 }, runner);
  assert.equal(job.sha, head);
  await assert.rejects(core.call('test.report', { id: job.id, report: { sha: 'other', status: 'pass' } }, runner), /rejected/);
  await core.call('test.report', { id: job.id, report: { sha: head, status: 'pass', passed: 3, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
  assert.deepEqual(gh.log.at(-1), ['merge', 5]);
  const after = db.prepare('SELECT state FROM agents WHERE id = ?').get(s.id);
  assert.equal(after.state, 'merged');
  const kinds = (await core.call('wait', { timeout: 1 })).events.map(e => e.kind);
  assert.deepEqual(kinds, ['gate-passed', 'merged']);
  await settle();
  assert.deepEqual(db.prepare("SELECT requester, state, sha FROM tests WHERE purpose = 'main'").all().map(r => ({ ...r })), [{ requester: 'hauptling', state: 'queued', sha: 'e'.repeat(40) }], 'a merge into main queues the full run on the merge commit, not the PR head');
  const mainJob = (await core.call('test.claim', { wait: 0 }, runner)).job;
  assert.equal(mainJob.id, db.prepare("SELECT id FROM tests WHERE purpose = 'main'").get().id);
  assert.equal(mainJob.select, undefined, 'the full suite on main');
  await core.call('test.report', { id: mainJob.id, report: { sha: mainJob.sha, status: 'fail', passed: 2, failed: 1, skipped: 0, failures: [{ test_id: 'x', loc: '', message: 'm', excerpt: '' }], duration_s: 1 } }, runner);
  await settle();
  const red = (await core.call('wait', { timeout: 1 })).events.find(e => e.kind === 'main-red');
  assert.match(red?.text ?? '', /^\[main-red\] gitgiant\/demo main at [0-9a-f]{8}: full suite fail: 2 passed, 1 failed .*`hauptling test get t_/, red?.text);
  assert.equal(core.authenticate(a.token, 'ADMIN'), null, 'token dies with the agent');
  assert.ok(d);
});

test('single-spawn checks are persisted and included in the merge gate request', async () => {
  const { db, core, clones } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo', cli: 'claude' });
  const checks = [['node', '--test', 'test/feature.test.mjs'], ['npm', 'run', 'test:feature']];
  const spawned = await core.call('spawn', { brief: '# Add feature\nImplement it.', vendor: 'claude', model: 'haiku-5-5', checks });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(spawned.id);
  assert.deepEqual(JSON.parse(agent.checks), checks);
  const who = core.authenticate(agent.token, 'ADMIN');
  await core.call('report', { text: 'Added feature' }, who);
  await settle();
  const queued = await core.call('test.claim', { wait: 0 }, core.authenticate('RUN', 'ADMIN'));
  assert.deepEqual(queued.job.checks, checks);
  assert.equal(queued.job.checkFrom, clones.tip());
});

test('a newer report supersedes the agent\'s older gate jobs; only the newest sha merges', async () => {
  const { db, core, host, clones, gh } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  clones.started(id);
  const who = core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(id).token, 'ADMIN');
  const gates = () => db.prepare("SELECT sha, state, report FROM tests WHERE agent = ? AND purpose = 'gate' ORDER BY rowid").all(id);
  const runner = core.authenticate('RUN', 'ADMIN');
  const pass = (job) => core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
  // Queued gate for sha A is cancelled by a second report (sha B).
  const shaA = clones.head(id);
  await core.call('report', { text: 'first' }, who); await settle();
  const shaB = clones.commit(id);
  await core.call('report', { text: 'second' }, who); await settle();
  assert.deepEqual(gates().map(g => [g.sha, g.state]), [[shaA, 'done'], [shaB, 'queued']]);
  assert.equal(JSON.parse(gates()[0].report).status, 'cancelled');
  const { job } = await core.call('test.claim', { wait: 0 }, runner);
  assert.equal(job.sha, shaB, 'only the newest gate runs');
  assert.equal((await core.call('test.claim', { wait: 0 }, runner)).job, null);
  // A running gate for B is stopped when C is reported; its late result merges nothing.
  const killed = [];
  host.killTestJob = async (tid) => { killed.push(tid); };
  const shaC = clones.commit(id);
  await core.call('report', { text: 'third' }, who); await settle();
  assert.deepEqual(killed, [job.id]);
  await assert.rejects(pass(job), /already reported/);
  assert.equal(gh.log.filter(l => l[0] === 'merge').length, 0, 'cancelled gate merged nothing');
  const evs = db.prepare("SELECT kind FROM events WHERE kind LIKE 'gate-%'").all();
  assert.deepEqual(evs, []);
  const c = (await core.call('test.claim', { wait: 0 }, runner)).job;
  assert.equal(c.sha, shaC);
  await pass(c);
  assert.deepEqual(gh.log.filter(l => l[0] === 'merge'), [['merge', 5]]);
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(id).state, 'merged');
});

test('mail sent before a report does not hold its merge', async () => {
  const { db, core, clones } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  clones.started(id);
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  await core.call('mail.send', { from: 'user', to: id, text: 'please check this' });
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'mail-race' }, who);
  await core.call('report', { text: 'done' }, who);
  await settle();
  assert.equal(row().state, 'done');
  assert.equal(db.prepare('SELECT held FROM landing WHERE agent = ?').get(id)?.held ?? null, null);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE agent = ? AND kind = 'held'").get(id).n, 0);
});

test('brought-back worker that ends its turn unchanged resumes its report gate once', async () => {
  const { db, core, clones } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  clones.started(id);
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  await core.call('report', { text: 'done' }, who);
  await settle();
  const before = row();
  const start = db.prepare('SELECT COALESCE(MAX(id), 0) id FROM mail').get().id;
  await core.call('reply', { agent: id, text: 'one more look' });
  db.prepare('UPDATE mail SET seen_at = ? WHERE id > ? AND recipient = ?').run(new Date().toISOString(), start, id);
  db.prepare('UPDATE agents SET state = ?, container = ?, paused_at = NULL WHERE id = ?').run(before.state, before.container, id);
  db.prepare('UPDATE kv SET value = ? WHERE key = ?').run(JSON.stringify({ sha: before.sha, report: before.report, gate: before.gate, report_status: before.report_status, followups: before.followups, questions: before.questions }), `peer-woken-mail:${id}`);
  await core.call('hook', { vendor: 'claude', event: 'Stop' }, who);
  await settle();
  assert.equal(row().state, 'done');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tests WHERE agent = ? AND purpose = 'gate'").get(id).n, 1);
});

test('required checks → auto-merge; queue beyond 3; ask → toast → answer; round 5 blocks', async () => {
  const { db, core, gh, host, toasts } = setup(fakeGithub({ required: ['ci'] }));
  await core.call('delegator.start', { repo: 'gitgiant/demo', rules: false });
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await core.call('spawn', { brief: `task ${i}`, mode: 'cheapest' })).id);
  await settle();
  const states = ids.map(id => db.prepare('SELECT state, vendor FROM agents WHERE id = ?').get(id));
  assert.deepEqual(states.map(s => s.state), ['working', 'working', 'working', 'queued']);
  assert.deepEqual(states.map(s => s.vendor), ['claude', 'codex', 'agy', 'claude']);

  const a0 = db.prepare('SELECT token FROM agents WHERE id = ?').get(ids[0]);
  const who = core.authenticate(a0.token, 'ADMIN');
  const q = await core.call('ask', { question: 'Which DB?', choices: ['sqlite', 'postgres'] }, who);
  assert.equal(toasts[0].choices[1], 'postgres');
  const page = new URL(toasts[0].links.page);
  assert.equal(core.askForPage(q.ask, 'wrong'), null);
  assert.equal(core.askForPage(q.ask, page.searchParams.get('k')).question, 'Which DB?');
  assert.match(toasts[0].links.choice(1), /&choice=1$/);
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(ids[0]).state, 'blocked');
  await core.call('hook', { vendor: 'claude', event: 'Stop' }, who);
  await core.call('answer', { ask: q.ask, choice: 1 });
  assert.match(host.typed.at(-1)[1], /\[user .*Which DB\?": postgres/);

  const state = () => db.prepare('SELECT state FROM agents WHERE id = ?').get(ids[0]).state;
  const request = () => core.call('test.request', { selector: 'x' }, who);
  for (let round = 1; round <= 10; round++) {
    const asked = toasts.length;
    await request();
    if (round % 5) {
      assert.equal(state(), 'working', `round ${round} runs freely`);
      assert.equal(toasts.length, asked, `round ${round} asks nothing`);
      continue;
    }
    assert.equal(state(), 'blocked', `round ${round} blocks`);
    assert.match(toasts.at(-1).body, new RegExp(`round ${round}\\. Keep iterating`));
    const { id } = db.prepare('SELECT id FROM asks WHERE agent = ? AND answered_at IS NULL').get(ids[0]);
    await core.call('answer', { ask: id, choice: 0 });
    assert.equal(state(), 'working', 'Keep going');
  }

  await core.call('report', { text: 'ok' }, who);
  await settle();
  assert.deepEqual(gh.log.at(-1), ['auto', 5]);
  await core.poll();
  await settle();
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(ids[0]).state, 'merged');
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(ids[3]).state, 'working', 'queued agent took the freed slot');
});

test('testRoundAsk in the host config overrides the test-round cap; an unusable value falls back to 5', async () => {
  for (const [setting, asks] of [[2, [2, 4, 6]], ['nope', [5]], [0, [5]]]) {
    const { db, core, host, toasts, settings } = setup();
    settings.set({ testRoundAsk: setting });
    await core.call('delegator.start', { repo: 'gitgiant/demo', rules: false });
    const { id } = await core.call('spawn', { brief: 'task', mode: 'cheapest' });
    await settle();
    const who = core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(id).token, 'ADMIN');
    const before = toasts.length;
    for (let round = 1; round <= 6; round++) await core.call('test.request', { selector: 'x' }, who);
    assert.deepEqual(toasts.slice(before).map(t => Number(/test round (\d+)/.exec(t.body)?.[1])).filter(Boolean), asks, `testRoundAsk: ${setting}`);
  }
});

test('hand-started sessions use the mailbox via hooks; handoff/resume', async () => {
  const { core } = setup();
  const r = await core.call('hook', { vendor: 'codex', event: 'SessionStart', sessionId: '11111111-2222-4333-8444-555555555555', model: 'gpt-5.5', cwd: 'C:\\w\\nullpunkt' });
  assert.match(r.context, /codex_gpt-5.5_1111/);
  await core.call('delegator.start', { repo: 'x/y' });
  await core.call('handoff', { text: 'Goal: X. Next: Y.' });
  const res = await core.call('resume', { cli: 'codex' });
  assert.equal(res.delegator.handoff, 'Goal: X. Next: Y.');
  assert.equal(res.delegator.cli, 'codex');
  assert.deepEqual(await core.call('mail.peers', {}), []);
});

test('watch: stuck on a permission prompt → blocked + notified once; activity resumes; exited TUI frees the slot', async () => {
  const { db, core, host, toasts } = setup();
  await core.call('delegator.start', { repo: 'x/y' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'agy', mode: 'cheapest' });
  await settle();
  const who = core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(id).token, 'ADMIN');
  db.prepare("UPDATE identities SET seen_at = ? WHERE identity = ?").run(new Date(Date.now() - 11 * 60e3).toISOString(), id);
  host.screen = 'Requesting permission for:\n  git push\nRun this command?';
  await core.watch();
  await core.watch();
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(id).state, 'blocked');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].body, /permission prompt/);
  await core.call('hook', { vendor: 'agy', event: 'PostToolUse' }, who);
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(id).state, 'working');
  host.alive = false;
  await core.watch();
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(id).state, 'exited');
  assert.equal((await core.call('wait', { timeout: 1 })).events.at(-1).kind, 'exited');
});

test('watch: idle without reporting (nudge off) → blocked + notified once; under threshold or already reported → untouched', async () => {
  const { db, core, host, toasts } = setup();
  await core.call('delegator.start', { repo: 'x/y' });
  await core.call('delegator.set', { nudge: false });
  const a = (await core.call('spawn', { brief: 'task', vendor: 'agy', mode: 'cheapest' })).id;
  const b = (await core.call('spawn', { brief: 'task', vendor: 'agy', mode: 'cheapest' })).id;
  const c = (await core.call('spawn', { brief: 'task', vendor: 'agy', mode: 'cheapest' })).id;
  await settle();
  const ago = m => new Date(Date.now() - m * 60e3).toISOString();
  const seen = db.prepare('UPDATE identities SET seen_at = ? WHERE identity = ?');
  db.prepare('UPDATE agents SET idle = 1 WHERE id IN (?, ?, ?)').run(a, b, c);
  seen.run(ago(16), a); seen.run(ago(5), b); seen.run(ago(16), c);
  db.prepare("UPDATE agents SET state = 'done' WHERE id = ?").run(c);
  host.screen = 'line zero\nline one\n\nI am stuck, which file?\n\n  \nplease advise\n';
  await core.watch();
  await core.watch();
  const st = id => A.shown(db.prepare('SELECT * FROM agents WHERE id = ?').get(id));
  assert.equal(st(a), 'blocked');
  assert.equal(st(b), 'working');
  assert.equal(st(c), 'parked'); // reported and quiet: never blocked; it gives up its container (PRD "Parking")
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].body, /I am stuck, which file\? \| please advise/);
  assert.doesNotMatch(toasts[0].body, /line zero/);
  assert.match(toasts[0].body, new RegExp(`hauptling attach ${a}`));
  assert.deepEqual(toasts[0].choices, []);
});

test('a dependent whose dependency branch is gone starts from base when GitHub merged that dependency', async () => {
  // The race: the gate's merge deleted the dependency's branch, and the broker hasn't recorded `merged` yet.
  const gh = fakeGithub();
  const { core, db, clones } = setup(gh);
  await core.call('delegator.start', { repo: 'gitgiant/demo', max: 1 });
  const dep = (await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' })).id;
  await settle();
  await core.call('report', { text: 'done' }, core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(dep).token, 'ADMIN'));
  await settle();
  const depBranch = `hl/${dep}`;
  const mergeCommit = clones.land({ 'dep.txt': 'squash-merged\n' });
  git(clones.origin, 'update-ref', '-d', `refs/heads/${depBranch}`);
  gh.prView = async () => ({ state: 'MERGED', headRefOid: 'f'.repeat(40), statusCheckRollup: [], mergeCommit: { oid: mergeCommit } });
  const { id: app } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(app).state, 'queued', 'the slot is taken');
  db.prepare('UPDATE agents SET start_from = ? WHERE id = ?').run(depBranch, app); // a plan task released onto the dependency's head
  await core.call('kill', { agent: dep });
  await settle();
  const row = db.prepare('SELECT state, step_error FROM agents WHERE id = ?').get(app);
  assert.notEqual(row.state, 'failed', row.step_error);
  assert.equal(clones.head(app), mergeCommit, 'it starts from base, which has the dependency\'s merge');
});

test('a dependent whose dependency branch is gone and not on base fails, naming the dependency and its branch', async () => {
  const { core, db } = setup(fakeGithub());
  await core.call('delegator.start', { repo: 'gitgiant/demo', max: 1 });
  const busy = (await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' })).id;
  const { id: app } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  db.prepare('UPDATE agents SET start_from = ? WHERE id = ?').run('hl/gone-task', app);
  await core.call('kill', { agent: busy });
  await settle();
  const row = db.prepare('SELECT state, step_error FROM agents WHERE id = ?').get(app);
  assert.equal(row.state, 'failed');
  assert.match(row.step_error, /hl\/gone-task/);
});

test('pushToMain: no PR; passing gate test rebases and pushes to base', async () => {
  const { db, core, host, clones, gh } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  host.state.config = { pushToMain: true };
  const who = core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(id).token, 'ADMIN');
  await core.call('report', { text: 'done' }, who);
  await settle();
  assert.equal(gh.log.length, 0, 'no PR');
  const runner = core.authenticate('RUN', 'ADMIN');
  const { job } = await core.call('test.claim', { wait: 0 }, runner);
  const landed = clones.land({ 'other.txt': 'meanwhile\n' }); // base moved: the push rebases onto it
  await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
  await settle();
  const main = clones.tip('main');
  assert.equal(git(clones.origin, 'rev-parse', `${main}^`), landed);
  assert.equal(git(clones.origin, 'diff', '--name-only', landed, main), git(clones.origin, 'diff', '--name-only', `${job.sha}^`, job.sha));
  assert.equal(clones.exists(id), false, 'its clone is removed');
  assert.equal(clones.tip(`hl/${id}`), null, 'its branch is deleted');
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(id).state, 'merged');
});

test('pushToMain: turning the gate off while its gate job runs pushes it to base (it stays push)', async () => {
  const g = await gpuSetup({ pushToMain: true });
  await g.core.call('report', { text: 'done' }, g.who);
  await settle();
  const sha = g.db.prepare('SELECT sha FROM agents WHERE id = ?').get(g.id).sha;
  assert.equal(g.host.gpu.runs.length, 1, 'its gate job runs');
  await g.core.call('delegator.set', { gate: false });
  await settle();
  const a = g.db.prepare('SELECT state, gate FROM agents WHERE id = ?').get(g.id);
  assert.deepEqual([a.state, a.gate], ['merged', 'push']);
  assert.equal(g.clones.tip('main'), sha);
  assert.equal(g.gh.log.length, 0, 'no PR');
});

test('test writer: runs first on the task branch; implementer starts from its commits', async () => {
  const { db, core, host, clones } = setup();
  await core.call('delegator.start', { repo: 'x/y' });
  const r = await core.call('spawn', { brief: '# Save format v2\nRound-trips.', vendor: 'claude', model: 'opus-5-5', testWriter: { vendor: 'codex' } });
  await settle();
  assert.equal(r.state, 'waiting');
  assert.equal(r.testWriter.model, 'gpt-6-luna', 'cheapest model by default');
  const tw = db.prepare('SELECT * FROM agents WHERE id = ?').get(r.testWriter.id);
  assert.equal(tw.branch, `hl/${r.id}`);
  const twBrief = host.calls.find(c => c[1] === 'sh' && c.at(-2).endsWith('.hauptling/brief.md') && c.at(-2).includes(tw.id));
  assert.ok(twBrief);
  const who = core.authenticate(tw.token, 'ADMIN');
  const rep = await core.call('report', { text: 'spec tests for v2 round-trip' }, who);
  assert.match(rep.note, /handed to the implementer/);
  await settle();
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(tw.id).state, 'handed-off');
  const impl = db.prepare('SELECT * FROM agents WHERE id = ?').get(r.id);
  assert.equal(impl.state, 'working');
  assert.equal(impl.start_from, `hl/${r.id}`);
  assert.ok(clones.log.some(([k, id, ref]) => k === 'checkout' && id === r.id && ref === `hl/${r.id}`));
  const tests = clones.tip(`hl/${r.id}`);
  assert.equal(tests, rep.sha, 'the test writer pushed its commits');
  assert.notEqual(tests, clones.tip('main'));
  assert.equal(clones.head(r.id), tests);
  const kinds = (await core.call('wait', { timeout: 1 })).events.map(e => e.kind);
  assert.deepEqual(kinds, ['tests-ready']);
});

/** A worker on gitgiant/demo with hauptling.json `cfg`, and a fake GPU host that runs jobs on demand. */
async function gpuSetup(cfg, { free = 8000, available = true } = {}) {
  const env = setup();
  const { db, core, host } = env;
  host.gpu = { available, free, runs: [], killed: [] };
  host.gpuAvailable = async () => host.gpu.available;
  host.gpuFreeMB = async () => host.gpu.free;
  host.killTestJob = async (id) => { host.gpu.killed.push(id); host.gpu.runs.find(r => r.job.id === id)?.done(null); };
  // Jobs block until the test calls done(report); a killed job resolves null (→ error report, discarded).
  host.runTestJob = (job) => new Promise(resolve => host.gpu.runs.push({ job, done: (r) => resolve(r || { id: job.id, sha: job.sha, status: 'error', passed: 0, failed: 0, skipped: 0, failures: [], duration_s: 0, notes: 'killed' }) }));
  const pass = (job) => ({ id: job.id, sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  host.state.config = cfg;
  const who = core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(id).token, 'ADMIN');
  return { ...env, id, who, pass, state: (t) => db.prepare('SELECT state, gpu FROM tests WHERE id = ?').get(t) };
}

test('broker restart cancels ended agents’ tests and requeues live agents’ running jobs', async () => {
  const { db, core, host } = setup();
  let removed = 0;
  const stopped = [];
  host.removeTestContainers = async () => { removed++; };
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const killed = await core.call('spawn', { brief: 'killed task', vendor: 'claude', mode: 'cheapest' });
  const live = await core.call('spawn', { brief: 'live task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const token = db.prepare('SELECT token FROM agents WHERE id = ?');
  const gate = db.prepare('SELECT id, state, report FROM tests WHERE agent = ?');
  for (const agent of [killed, live]) {
    await core.call('report', { text: 'done' }, core.authenticate(token.get(agent.id).token, 'ADMIN'));
  }
  await settle();
  db.prepare("UPDATE tests SET state = 'running'").run();
  db.prepare("UPDATE agents SET state = 'killed' WHERE id = ?").run(killed.id);
  const runner = blockingRunner(host);
  host.killTestJob = async id => { stopped.push(id); };

  assert.deepEqual(await core.recover(), { requeued: 1 });
  assert.equal(removed, 1);
  assert.deepEqual(stopped, [gate.get(killed.id).id]);
  assert.equal(gate.get(killed.id).state, 'done');
  assert.equal(JSON.parse(gate.get(killed.id).report).status, 'cancelled');
  assert.equal(gate.get(live.id).state, 'queued');
  assert.deepEqual(runner.runs, []);
});

test('PR polling cancels a queued gate after an external merge', async () => {
  const { db, core, host, gh } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'merge externally', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT token, state FROM agents WHERE id = ?');
  await core.call('report', { text: 'done' }, core.authenticate(agent.get(id).token, 'ADMIN'));
  await settle();
  const gate = db.prepare("SELECT state, report FROM tests WHERE agent = ? AND purpose = 'gate'");
  assert.equal(gate.get(id).state, 'queued');
  const runner = blockingRunner(host);

  await core.call('poll', {});
  assert.equal(agent.get(id).state, 'merged');
  assert.equal(gate.get(id).state, 'done');
  assert.equal(JSON.parse(gate.get(id).report).status, 'cancelled');
  assert.deepEqual(runner.runs, []);
  assert.deepEqual(db.prepare("SELECT kind FROM events WHERE kind = 'merged'").all().map(e => e.kind), ['merged']);
  assert.equal(gh.log.filter(l => l[0] === 'merge').length, 0);
});

test('gateGpu: CPU gate passes → GPU gate queued ("gate: waiting for GPU") → GPU pass merges', async () => {
  const g = await gpuSetup({ pushToMain: true, gpu: ['run-gpu'], gateGpu: true });
  await g.core.call('report', { text: 'done' }, g.who);
  await settle();
  const cpu = g.host.gpu.runs.find(r => !r.job.gpu);
  cpu.done(g.pass(cpu.job));
  await settle();
  assert.equal(g.db.prepare('SELECT state FROM agents WHERE id = ?').get(g.id).state, 'done', 'not merged yet');
  assert.equal(g.db.prepare('SELECT text FROM status WHERE identity = ?').get(g.id).text, 'gate: waiting for GPU');
  const gpu = g.host.gpu.runs.find(r => r.job.gpu);
  assert.ok(gpu, 'GPU gate job started');
  gpu.done(g.pass(gpu.job));
  await settle();
  assert.equal(g.db.prepare('SELECT state FROM agents WHERE id = ?').get(g.id).state, 'merged');
});

// ---------- faster test loop (PRD "Faster test loop") ----------

test('gate: the GPU gate starts with the CPU gate, and a failing one cancels the other', async () => {
  const g = await gpuSetup({ pushToMain: true, gpu: ['run-gpu'], gateGpu: true });
  await g.core.call('report', { text: 'done' }, g.who);
  await settle();
  const cpu = g.host.gpu.runs.find(r => !r.job.gpu), gpu = g.host.gpu.runs.find(r => r.job.gpu);
  assert.ok(cpu && gpu, 'both gate jobs run before either has a result');
  gpu.done({ ...g.pass(gpu.job), status: 'fail', passed: 0, failed: 1 });
  await settle();
  assert.deepEqual(g.host.gpu.killed, [cpu.job.id]);
  assert.equal(g.db.prepare('SELECT state FROM agents WHERE id = ?').get(g.id).state, 'working');
  assert.match(g.db.prepare('SELECT text FROM mail WHERE recipient = ? ORDER BY id DESC').get(g.id).text, /GPU gate test job .* fail: 0 passed, 1 failed/);
});

test('gate: a full-suite pass on the same commit is reused; a selected run or another commit is not', async () => {
  const g = await gpuSetup({ pushToMain: true });
  const tests = () => g.db.prepare('SELECT * FROM tests ORDER BY rowid').all();
  // A worker's selected run passes: no reuse, the gate runs.
  await g.core.call('test.request', { selector: 'unit' }, g.who);
  await settle();
  g.host.gpu.runs[0].done(g.pass(g.host.gpu.runs[0].job));
  await settle();
  // Its full-suite run on the same commit passes: the gate takes that result and merges without running.
  await g.core.call('test.request', {}, g.who);
  await settle();
  g.host.gpu.runs[1].done(g.pass(g.host.gpu.runs[1].job));
  await settle();
  await g.core.call('report', { text: 'done' }, g.who);
  await settle();
  const main = tests().find(t => t.purpose === 'main');
  assert.equal(g.host.gpu.runs.filter(r => r.job.id !== main?.id).length, 2, 'no third gate or test job ran');
  const gate = tests().filter(t => t.purpose === 'gate').at(-1);
  assert.equal(gate.purpose, 'gate');
  assert.equal(gate.state, 'done');
  assert.equal(JSON.parse(gate.report).reused, tests()[1].id);
  assert.match(JSON.parse(gate.report).notes, /already passed on this commit/);
  assert.equal(g.db.prepare('SELECT state FROM agents WHERE id = ?').get(g.id).state, 'merged');
  const [times] = await g.core.call('test.times');
  assert.deepEqual([times.repo, times.kind, times.runs], ['gitgiant/demo', 'cpu', 2], 'a reused result is not a measured run');
});

test('gate: a failed full-suite run on the commit is not reused', async () => {
  const g = await gpuSetup({ pushToMain: true });
  await g.core.call('test.request', {}, g.who);
  await settle();
  g.host.gpu.runs[0].done({ ...g.pass(g.host.gpu.runs[0].job), status: 'fail', passed: 0, failed: 1 });
  await settle();
  await g.core.call('report', { text: 'done' }, g.who);
  await settle();
  assert.equal(g.host.gpu.runs.length, 2, 'the gate ran');
});

test('a worker\'s test job: the result arrives as mail, and it is not nudged while the job runs', async () => {
  const g = await gpuSetup({});
  const r = await g.core.call('test.request', { selector: 'unit' }, g.who);
  await settle();
  // It ended its turn and waits: idle for longer than the idle budget, with the job still running.
  const ago = new Date(Date.now() - 20 * 60e3).toISOString();
  g.db.prepare('UPDATE agents SET idle = 1, last_activity_at = ? WHERE id = ?').run(ago, g.id);
  g.db.prepare('UPDATE identities SET seen_at = ? WHERE identity = ?').run(ago, g.id);
  await g.core.watch();
  assert.equal(g.host.typed.length, 0, 'no nudge');
  const run = g.host.gpu.runs[0];
  run.done({ ...g.pass(run.job), status: 'fail', passed: 3, failed: 1, failures: [{ test_id: 'adds numbers', message: 'x' }] });
  await settle();
  assert.equal(g.host.typed.length, 1);
  assert.match(g.host.typed[0][1], new RegExp(`Test job ${r.id} on ${g.clones.head(g.id).slice(0, 8)} fail: 3 passed, 1 failed — adds numbers\\. \`hauptling test get ${r.id}\` for details\\.`));
  assert.equal(g.db.prepare('SELECT state FROM agents WHERE id = ?').get(g.id).state, 'working');
  // The user's own job (no agent) mails no one.
  await g.core.call('test.request', { repo: 'gitgiant/other', sha: 'def' });
  await settle();
  g.host.gpu.runs[1].done(g.pass(g.host.gpu.runs[1].job));
  await settle();
  assert.equal(g.host.typed.length, 1);
});

test('gate: a result that can\'t be handled is reported to the delegator, not only logged', async () => {
  const g = await gpuSetup({ pushToMain: true });
  await g.core.call('report', { text: 'done' }, g.who);
  await settle();
  g.db.prepare('DELETE FROM delegators').run(); // makes handling the result throw
  const run = g.host.gpu.runs[0];
  run.done(g.pass(run.job));
  await settle();
  const e = g.db.prepare("SELECT text FROM events WHERE agent = ? AND kind = 'gate-error'").get(g.id);
  assert.match(e.text, new RegExp(`its gate job ${run.job.id} ended \\(pass\\), but handling the result failed: .*hauptling unstick ${g.id}`));
  assert.equal(g.db.prepare('SELECT state FROM tests WHERE id = ?').get(run.job.id).state, 'done');
});

test('brief: with the gate on, workers run targeted tests and leave the full suite to the gate', async () => {
  const { host, core } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  await core.call('spawn', { brief: '# A\nDo it.', model: 'haiku-5-5', vendor: 'claude' });
  await settle();
  assert.match(host.state.input, /run only the tests for what you changed/);
  assert.match(host.state.input, /Don't run the whole suite before you report/);
  assert.match(host.state.input, /the result arrives as a message/);
  assert.doesNotMatch(host.state.input, /test wait/);
  assert.match(host.state.input, /When a shell command runs in the background, start one `Monitor` \(or use `run_in_background`\) and end your turn/);
  assert.match(host.state.input, /Never poll its output with `cat` or `sleep`/);
  assert.match(host.state.input, /don't start duplicate watchers for the same job/);
  assert.match(host.state.input, /guard startup and import its real handler/);
  assert.match(host.state.input, /don't copy it into fixtures/);
  assert.match(host.state.input, /Use `--open` only for follow-ups outside this task or live checks of code you built/);
  assert.match(host.state.input, /An HTTP\/served-page assertion proves the response, not what a screenshot looks like/);
  assert.match(host.state.input, /Claim visual inspection only after opening and inspecting the screenshot/);
  assert.match(host.state.input, /if no browser run was available, say so and leave the visual check open with `--open`/);
  assert.match(host.state.input, /Served-page assertion passed; screenshot was not visually inspected/);
  assert.match(host.state.input, /If any in-scope brief deliverable is omitted, report `--status partial`/);
  assert.match(host.state.input, /If a script owns both an HTTP handler and process startup, make its server importable before writing tests; import and request the real handler instead of copying serving logic into a test fixture/);
  assert.match(host.state.input, /do not report complete with `--open`/);
  const off = setup();
  await off.core.call('delegator.start', { repo: 'gitgiant/demo', gate: false });
  await off.core.call('spawn', { brief: '# A\nDo it.', model: 'haiku-5-5', vendor: 'claude' });
  await settle();
  assert.match(off.host.state.input, /Run them with your usual commands\./);
  assert.doesNotMatch(off.host.state.input, /whole suite/);
  assert.match(off.host.state.input, /When a shell command runs in the background/);
  assert.match(off.host.state.input, /guard startup and import its real handler/);
  assert.match(off.host.state.input, /If any in-scope brief deliverable is omitted, report `--status partial`/);
  assert.match(off.host.state.input, /If a script owns both an HTTP handler and process startup, make its server importable before writing tests; import and request the real handler instead of copying serving logic into a test fixture/);
});

test('CodeGraph: on by default (MCP server, cache, brief line); hauptling.json turns it off and allowlists repo servers', async () => {
  const { db, host, core } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo', cli: 'claude' });
  await core.call('spawn', { brief: '# A\nDo it.', model: 'haiku-5-5', vendor: 'claude' });
  await settle();
  assert.deepEqual(Object.keys(host.state.mcp.mcpServers), ['codegraph']);
  assert.match(host.state.codegraphCache, /codegraph[\\/]gitgiant_demo$/);
  assert.match(host.state.input, /codegraph_explore/);

  host.state.config = { codegraph: false, mcp: ['db', 'nope'] };
  host.state.mcpJson = { mcpServers: { db: { command: 'node', args: ['db.mjs'] }, other: { command: 'x' } } };
  const b = await core.call('spawn', { brief: '# B\nDo it.', model: 'haiku-5-5', vendor: 'claude' });
  await settle();
  assert.deepEqual(host.state.mcp, { mcpServers: { db: { command: 'node', args: ['db.mjs'] } } });
  assert.equal(host.state.codegraphCache, null);
  assert.doesNotMatch(host.state.input, /codegraph/);
  assert.ok(db.prepare("SELECT 1 FROM events WHERE agent = ? AND kind = 'mcp-missing' AND text LIKE '%nope%'").get(b.id));
});

test('several delegators: no --delegator is refused when ambiguous; each session keeps its own repo, agents and events; end', async () => {
  const { db, core } = setup();
  const { id: a } = await core.call('delegator.start', { repo: 'gitgiant/one', cli: 'claude' });
  await core.call('spawn', { brief: 'one task', vendor: 'claude', mode: 'cheapest' });
  const { id: b } = await core.call('delegator.start', { repo: 'gitgiant/two', cli: 'claude' });
  await assert.rejects(core.call('spawn', { brief: 'x', vendor: 'claude', mode: 'cheapest' }), new RegExp(`Several delegators are active: ${a} \\(gitgiant/one\\), ${b} \\(gitgiant/two\\)`));
  await assert.rejects(core.call('wait', { timeout: 0, all: true }), /Pass --delegator ID/);
  await assert.rejects(core.call('agents', {}), /Several delegators/);
  await assert.rejects(core.call('resume', {}), /Several delegators/);
  const sa = await core.call('spawn', { delegator: a, brief: 'two', vendor: 'claude', mode: 'cheapest' });
  const sb = await core.call('spawn', { delegator: b, brief: 'three', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const repo = (id) => db.prepare('SELECT repo, delegator FROM agents WHERE id = ?').get(id);
  assert.deepEqual({ ...repo(sa.id) }, { repo: 'gitgiant/one', delegator: a });
  assert.deepEqual({ ...repo(sb.id) }, { repo: 'gitgiant/two', delegator: b }, 'B spawns into B\'s repo');
  assert.equal((await core.call('agents', { delegator: a })).length, 2);
  assert.equal((await core.call('agents', { delegator: b })).length, 1);
  await assert.rejects(core.call('delegator.end', { delegator: b }), new RegExp(`${b} still has agents: ${sb.id}`));
  await core.call('kill', { agent: sb.id });
  await core.call('delegator.end', { delegator: b });
  assert.equal(db.prepare('SELECT active FROM delegators WHERE id = ?').get(b).active, 0);
  assert.equal((await core.call('agents', {})).length, 2, 'one active again: no flag needed');
});

test('clones exclude the brief, pnpm\'s store and node_modules from git, so `hauptling report` never commits them', async () => {
  const { host, core } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const sh = host.calls.find(c => c[1] === 'sh' && String(c[3]).includes('info/exclude'));
  assert.match(sh[3], /printf '%s\\n' \.hauptling\/ \.pnpm-store\/ node_modules\/ >> "\$1\/\.git\/info\/exclude"/);
});

test('resume --repo continues only that repo\'s delegator; another repo\'s session gets none', async () => {
  const { core } = setup();
  const { id: space } = await core.call('delegator.start', { repo: '/w/nullpunkt' });
  const { id: hl } = await core.call('delegator.start', { repo: 'gitgiant/hauptling' });
  assert.equal((await core.call('resume', { repo: ['/w/nullpunkt'] })).delegator.id, space);
  assert.equal((await core.call('resume', { repo: ['/w/hauptling', 'gitgiant/hauptling'] })).delegator.id, hl, 'a local clone matches its GitHub owner/name');
  assert.deepEqual(await core.call('resume', { repo: ['/w/other'] }), { delegator: null, repo: '/w/other' });
  await core.call('delegator.end', { delegator: hl });
  assert.equal((await core.call('resume', { repo: ['gitgiant/hauptling'] })).delegator, null, 'ended delegators are not resumed');
});

/** Jobs block until the test finishes them; killTestJob ends a run like `docker rm -f` would. */
function blockingRunner(host) {
  const runs = [];
  const killed = [];
  host.runTestJob = (job) => new Promise(resolve => runs.push({ job, done: (status = 'pass') => resolve({ id: job.id, sha: job.sha, status, passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 }) }));
  host.killTestJob = async (id) => { killed.push(id); runs.find(r => r.job.id === id)?.done('error'); };
  return { runs, killed };
}

test('kill cancels the agent\'s queued and running test jobs; cancelled gates emit nothing', async () => {
  const { db, core, host, gh, settings } = setup();
  settings.set({ testConcurrency: 1 });
  const r = blockingRunner(host);
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const a = (await core.call('spawn', { brief: 'task a', vendor: 'claude', mode: 'cheapest' })).id;
  const b = (await core.call('spawn', { brief: 'task b', vendor: 'claude', mode: 'cheapest' })).id;
  await settle();
  const who = (id) => core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(id).token, 'ADMIN');
  await core.call('report', { text: 'a done' }, who(a)); await settle();
  await core.call('report', { text: 'b done' }, who(b)); await settle();
  const gate = (id) => db.prepare("SELECT id, state, report FROM tests WHERE agent = ? AND purpose = 'gate'").get(id);
  assert.equal(gate(a).state, 'running');
  assert.equal(gate(b).state, 'queued');
  await db.prepare('DELETE FROM events').run();

  // Queued: cancelled, never runs.
  await core.call('kill', { agent: b }); await settle();
  assert.equal(gate(b).state, 'done');
  assert.equal(JSON.parse(gate(b).report).status, 'cancelled');
  // Running: container stopped, its late result discarded.
  await core.call('kill', { agent: a }); await settle();
  assert.deepEqual(r.killed, [gate(a).id]);
  assert.equal(JSON.parse(gate(a).report).status, 'cancelled');
  assert.equal(r.runs.length, 1, 'b\'s gate never started');
  assert.deepEqual(db.prepare("SELECT kind FROM events WHERE kind LIKE 'gate-%'").all(), []);
  assert.equal(gh.log.filter(l => l[0] === 'merge').length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tests WHERE state != 'done'").get().n, 0);
});

test('delegator merge settings: default gated; gate off merges at once; toggling off cancels a queued gate; auto-merge off stops at [ready]', async () => {
  const kinds = (db) => db.prepare('SELECT kind FROM events ORDER BY id').all().map(e => e.kind);
  const spawnReport = async (ctx, d) => {
    const { db, core } = ctx;
    const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest', delegator: d });
    await settle();
    const who = core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(id).token, 'ADMIN');
    await core.call('report', { text: 'done' }, who); await settle();
    return id;
  };
  const state = (db, id) => db.prepare('SELECT state FROM agents WHERE id = ?').get(id).state;
  const gateJobs = (db) => db.prepare("SELECT state FROM tests WHERE purpose = 'gate'").all().map(t => t.state);

  // Default stays gated.
  let ctx = setup();
  const { id: dd } = await ctx.core.call('delegator.start', { repo: 'gitgiant/demo' });
  assert.deepEqual({ ...ctx.db.prepare('SELECT gate, automerge FROM delegators WHERE id = ?').get(dd) }, { gate: 1, automerge: 1 });
  await spawnReport(ctx, dd);
  assert.deepEqual(gateJobs(ctx.db), ['queued']);
  assert.equal(ctx.gh.log.filter(l => l[0] === 'merge').length, 0);

  // Gate off at start: the report merges, no test job, no gate-* events.
  ctx = setup();
  const { id: d1 } = await ctx.core.call('delegator.start', { repo: 'gitgiant/demo', gate: false });
  const a1 = await spawnReport(ctx, d1);
  assert.deepEqual(gateJobs(ctx.db), []);
  assert.deepEqual(ctx.gh.log.filter(l => l[0] === 'merge'), [['merge', 5]]);
  assert.equal(state(ctx.db, a1), 'merged');
  assert.deepEqual(kinds(ctx.db), ['report', 'merged']);

  // Toggling off cancels the queued gate and merges.
  ctx = setup();
  const { id: d2 } = await ctx.core.call('delegator.start', { repo: 'gitgiant/demo' });
  const a2 = await spawnReport(ctx, d2);
  assert.deepEqual(gateJobs(ctx.db), ['queued']);
  assert.deepEqual(await ctx.core.call('delegator.set', { delegator: d2, gate: false }), { delegator: d2, gate: false, automerge: true, nudge: true, review: false, reviewOrder: 'after-gate', fixRounds: 3, rules: true });
  assert.deepEqual(gateJobs(ctx.db), ['done']);
  assert.equal(JSON.parse(ctx.db.prepare("SELECT report FROM tests WHERE purpose = 'gate'").get().report).status, 'cancelled');
  assert.deepEqual(ctx.gh.log.filter(l => l[0] === 'merge'), [['merge', 5]]);
  assert.equal(state(ctx.db, a2), 'merged');
  assert.deepEqual(kinds(ctx.db), ['report', 'merged']);
  // Turning it back on only affects later reports.
  await ctx.core.call('delegator.set', { delegator: d2, gate: true });
  assert.equal(ctx.db.prepare('SELECT gate FROM delegators WHERE id = ?').get(d2).gate, 1);

  // Local repo, gate off: merges like `hauptling merge`.
  ctx = setup();
  const localGit = ctx.host.hostGit.bind(ctx.host);
  ctx.host.hostGit = async (repo, args) => args[0] === 'status' ? '' : localGit(repo, args);
  const { id: d3 } = await ctx.core.call('delegator.start', { repo: '/tmp/demo', gate: false });
  const a3 = await spawnReport(ctx, d3);
  assert.equal(state(ctx.db, a3), 'merged');
  assert.deepEqual(gateJobs(ctx.db), []);

  // Auto-merge off: [ready], no merge, then a manual merge.
  ctx = setup();
  const { id: d4 } = await ctx.core.call('delegator.start', { repo: 'gitgiant/demo', gate: false, automerge: false });
  const a4 = await spawnReport(ctx, d4);
  assert.equal(state(ctx.db, a4), 'done');
  assert.deepEqual(ctx.gh.log.filter(l => l[0] === 'merge'), []);
  assert.deepEqual(kinds(ctx.db), ['report', 'ready']);
  await ctx.core.call('merge', { agent: a4 });
  assert.deepEqual(ctx.gh.log.filter(l => l[0] === 'merge'), [['merge', 5]]);
  assert.equal(state(ctx.db, a4), 'merged');
});

test('migration: a delegators table from before the merge settings gains gate and automerge (default on)', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'hl-mig-')), 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE delegators (id TEXT PRIMARY KEY, cli TEXT, repo TEXT, max_agents INTEGER NOT NULL DEFAULT 3,
    handoff TEXT, handoff_at TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
    INSERT INTO delegators (id, created_at) VALUES ('d_old', 'x');`);
  old.close();
  const db = openDb(path);
  assert.deepEqual({ ...db.prepare('SELECT gate, automerge FROM delegators WHERE id = ?').get('d_old') }, { gate: 1, automerge: 1 });
  db.close();
});

/** Test watchdog: jobs block until finished; liveness per job is set by the test (docker and clock stubbed). */

test('slots per vendor: with claude on hl-w1 and codex on hl-w2/hl-w3, a new claude agent starts on hl-w2', async () => {
  const { core, db } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo', max: 6 });
  const slotOf = (id) => db.prepare('SELECT slot FROM agents WHERE id = ?').get(id).slot;
  const c1 = await core.call('spawn', { brief: 'c1', vendor: 'claude', mode: 'cheapest' });
  const x1 = await core.call('spawn', { brief: 'x1', vendor: 'codex', mode: 'cheapest' });
  const x2 = await core.call('spawn', { brief: 'x2', vendor: 'codex', mode: 'cheapest' });
  await settle();
  assert.equal(slotOf(c1.id), 'hl-w1');
  assert.deepEqual([slotOf(x1.id), slotOf(x2.id)], ['hl-w1', 'hl-w2'], 'codex takes hl-w1 beside the claude worker');
  db.prepare("UPDATE agents SET slot = 'hl-w2' WHERE id = ?").run(x1.id);
  db.prepare("UPDATE agents SET slot = 'hl-w3' WHERE id = ?").run(x2.id);
  const c2 = await core.call('spawn', { brief: 'c2', vendor: 'claude', mode: 'cheapest' });
  assert.equal(c2.state, 'spawning');
  assert.equal(slotOf(c2.id), 'hl-w2');
});

test('slots per vendor: a second claude agent never shares a slot with an active claude agent', async () => {
  const { core, db } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo', max: 6 });
  const row = (id) => db.prepare('SELECT slot, state FROM agents WHERE id = ?').get(id);
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await core.call('spawn', { brief: `c${i}`, vendor: 'claude', mode: 'cheapest' })).id);
  await settle();
  assert.deepEqual(ids.slice(0, 3).map(id => row(id).slot), ['hl-w1', 'hl-w2', 'hl-w3']);
  assert.deepEqual({ ...row(ids[3]) }, { slot: null, state: 'queued' }, 'every slot holds a claude worker: the fourth waits');
  // A restart must not move onto another claude worker's slot either.
  db.prepare("UPDATE agents SET state = 'exited', slot = NULL WHERE id = ?").run(ids[0]);
  db.prepare("UPDATE agents SET state = 'working', slot = 'hl-w1' WHERE id = ?").run(ids[3]);
  await assert.rejects(core.call('restart', { agent: ids[0] }), /No slot free for claude/);
  await core.call('kill', { agent: ids[1] });
  await settle();
  await core.call('restart', { agent: ids[0] });
  assert.equal(row(ids[0]).slot, 'hl-w2');
  const slots = db.prepare("SELECT slot FROM agents WHERE vendor = 'claude' AND slot IS NOT NULL AND state IN ('spawning','restarting','working','blocked','done','paused')").all().map(r => r.slot);
  assert.equal(new Set(slots).size, slots.length, `claude slots overlap: ${slots}`);
});

test('maxWorkers caps live workers across every delegator; freeing one starts the next', async () => {
  const { core, db, host, settings } = setup();
  settings.set({ maxWorkers: 2 });
  await core.call('delegator.start', { repo: 'gitgiant/demo', max: 6 });
  await core.call('delegator.start', { repo: 'gitgiant/other', max: 6 });
  const d = db.prepare('SELECT id, repo FROM delegators').all();
  const mine = d.find(x => x.repo === 'gitgiant/demo').id;
  const theirs = d.find(x => x.repo === 'gitgiant/other').id;
  const a = await core.call('spawn', { delegator: mine, brief: 'a', vendor: 'claude', mode: 'cheapest' });
  const b = await core.call('spawn', { delegator: mine, brief: 'b', vendor: 'codex', mode: 'cheapest' });
  const c = await core.call('spawn', { delegator: theirs, brief: 'c', vendor: 'agy', mode: 'cheapest' });
  await settle();
  assert.deepEqual([a.state, b.state, c.state], ['spawning', 'spawning', 'queued'], 'slots are free for agy, but the host is at maxWorkers');
  await core.call('kill', { agent: a.id });
  await core.call('poll');
  await settle();
  assert.equal(db.prepare('SELECT state FROM agents WHERE id = ?').get(c.id).state, 'working');
});

/** A GitHub worker that has reported; `gate(status)` runs its gate job to the end. */
async function reported(gh = fakeGithub()) {
  const env = setup(gh);
  const { core, db, host } = env;
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  gh.head = () => env.clones.tip(row().branch);
  await core.call('report', { text: 'done' }, core.authenticate(row().token, 'ADMIN'));
  await settle();
  const events = () => db.prepare('SELECT kind, text FROM events ORDER BY id').all();
  const mails = () => db.prepare("SELECT text FROM mail WHERE recipient = ? AND sender = 'hauptling'").all(id).map(m => m.text);
  const passGate = async () => {
    const { job } = await core.call('test.claim', { wait: 0 });
    await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0 } });
    await settle();
  };
  return { ...env, id, row, events, mails, passGate };
}

const refusing = (opts) => {
  const gh = fakeGithub(opts);
  const refuse = async () => { throw new Error('gh pr merge: Pull request #5 is not mergeable: the merge commit cannot be cleanly created.'); };
  Object.assign(gh, { prMerge: refuse, prAutoMerge: refuse, prView: async () => ({ state: 'OPEN', headRefOid: gh.head(), statusCheckRollup: [] }) });
  return gh;
};

function assertRefused(env) {
  const failed = env.events().filter(e => e.kind === 'merge-failed');
  assert.equal(failed.length, 1);
  assert.match(failed[0].text, /not mergeable/);
  assert.equal(env.row().state, 'working');
  assert.equal(env.mails().length, 1);
  assert.match(env.mails()[0], /Rebase onto origin\/main/);
  assert.deepEqual(env.events().filter(e => ['gate-passed', 'merged', 'gate-error'].includes(e.kind)), []);
}

test('prMerge refused after a passing gate: delegator event, worker working again and mailed', async () => {
  const env = await reported(refusing());
  await env.passGate();
  assertRefused(env);
});

test('prAutoMerge refused (required checks): same handling', async () => {
  const env = await reported(refusing({ required: ['ci'] }));
  assertRefused(env);
});

test('hauptling merge: a refused PR merge fails the call and tells the delegator', async () => {
  const gh = refusing();
  const env = await reported(gh);
  await env.core.call('delegator.set', { delegator: env.row().delegator, automerge: false });
  await env.passGate();
  await assert.rejects(env.core.call('merge', { agent: env.id }), /not mergeable/);
  assertRefused(env);
});

test('a gh error on a PR that did merge counts as merged', async () => {
  const gh = refusing();
  gh.prView = async () => ({ state: 'MERGED', headRefOid: gh.head(), statusCheckRollup: [] });
  const env = await reported(gh);
  await env.passGate();
  assert.equal(env.row().state, 'merged');
  assert.deepEqual(env.events().filter(e => e.kind === 'merge-failed'), []);
});

test('local merge failures reach the delegator: conflict sends the worker back, a dirty base leaves it done', async () => {
  const { core, db, host } = setup();
  await core.call('delegator.start', { repo: '/home/me/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  await core.call('report', { text: 'done' }, core.authenticate(row().token, 'ADMIN'));
  await settle();
  const { job } = await core.call('test.claim', { wait: 0 });
  await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0 } });
  let dirty = ' M file';
  const git = [];
  host.hostGit = async (repo, args) => {
    git.push(args.join(' '));
    if (args[0] === 'rev-parse') return args[1].startsWith('refs/heads/') ? row().sha : 'main';
    if (args[0] === 'status') return dirty;
    if (args[0] === 'merge' && args[1] !== '--abort') throw new Error('CONFLICT (content): file');
    return '';
  };
  const kinds = () => db.prepare("SELECT text FROM events WHERE kind = 'merge-failed' ORDER BY id").all().map(e => e.text);

  await assert.rejects(core.call('merge', { agent: id }), /uncommitted changes/);
  assert.equal(row().state, 'done');
  assert.match(kinds()[0], /uncommitted changes/);

  dirty = '';
  await assert.rejects(core.call('merge', { agent: id }), /CONFLICT/);
  assert.equal(row().state, 'working');
  assert.match(kinds()[1], /CONFLICT/);
  assert.ok(git.includes('merge --abort'));
  assert.match(db.prepare("SELECT text FROM mail WHERE recipient = ? AND sender = 'hauptling'").get(id).text, /Rebase onto origin\/main/);
});

/** Per-repo test limit: hauptling.json on the base branch, per `repo@base` in `files`. */
function baseConfigs(gh, files) {
  const reads = [];
  gh.fileAt = async (slug, path, ref) => {
    reads.push([slug, path, ref]);
    const f = files[`${slug}@${ref}`];
    if (f === undefined) throw new Error('gh api: HTTP 404: Not Found');
    return JSON.stringify(f);
  };
  return reads;
}
const states = (db, ids) => ids.map(id => db.prepare('SELECT state FROM tests WHERE id = ?').get(id).state);

test('per-repo testConcurrency: read from the base branch host-side, never the agent\'s clone or branch', async () => {
  for (const [onBase, second] of [[1, 'queued'], [2, 'running']]) {
    const gh = fakeGithub();
    const reads = baseConfigs(gh, { 'gitgiant/demo@main': { testConcurrency: onBase }, 'gitgiant/demo@hl/x': { testConcurrency: 5 } });
    const { db, core, host, settings } = setup(gh);
    settings.set({ testConcurrency: 5 });
    host.state.config = { testConcurrency: 5 }; // the worker's clone
    blockingRunner(host);
    await core.call('delegator.start', { repo: 'gitgiant/demo' });
    const a = (await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' })).id;
    await settle();
    const ids = [];
    for (const sha of ['s1', 's2']) ids.push((await core.call('test.request', { agent: a, sha })).id);
    await settle();
    assert.deepEqual(states(db, ids), ['running', second]);
    assert.deepEqual(reads, [['gitgiant/demo', 'hauptling.json', 'main']], 'read once, then cached');
  }
});

test('per-repo testConcurrency: a local-path repo is read from the host checkout', async () => {
  const { db, core, host, settings } = setup();
  settings.set({ testConcurrency: 5 });
  const shown = [];
  host.hostGit = async (repo, args) => { shown.push([repo, ...args]); return JSON.stringify({ testConcurrency: 2 }); };
  blockingRunner(host);
  const ids = [];
  for (const sha of ['s1', 's2', 's3']) ids.push((await core.call('test.request', { repo: '/tmp/demo', sha })).id);
  await settle();
  assert.deepEqual(states(db, ids), ['running', 'running', 'queued']);
  assert.deepEqual(shown, [['/tmp/demo', 'show', 'HEAD:hauptling.json']]);
});

test('spawn --vendor local starts a pi worker on the local endpoint\'s model; restart resumes its session', async () => {
  const db = openDb(':memory:');
  const host = fakeHost();
  const local = { endpoints: [{ name: 'desktop', url: 'http://desktop:9931', models: { 'Qwen3.6-35B-A3B': { ctx: 65536 }, 'gemma4-12b': { ctx: 8192 } } }] };
  const core = createCore({ db, host, github: fakeGithub(), keys: { ...keyStore, getBudget: () => null }, models: () => ({ ...loadModels(join(tmpdir(), 'none.json')), local }), workerUrl: 'http://hauptling-egress:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  await assert.rejects(core.call('spawn', { brief: 'task', vendor: 'local', model: 'gemma4-12b' }), /8192 tokens of context; a worker needs at least 49152/);
  await assert.rejects(core.call('spawn', { brief: 'task', vendor: 'locals', model: 'x' }), /claude, codex, agy or local/);
  const r = await core.call('spawn', { brief: '# Fix the parser\nDo it.', vendor: 'local', model: 'Qwen3.6-35B-A3B' });
  assert.match(r.id, /^local_qwen3\.6-35b-a3b_[0-9a-f]{5}$/);
  assert.equal(r.billing, 'plan');
  await settle();
  const [, , id, , argv, env] = host.calls.find(c => c[0] === 'tmux');
  assert.equal(id, r.id);
  assert.deepEqual(argv.slice(0, 5), ['pi', '--provider', 'hauptling-local', '--model', 'Qwen3.6-35B-A3B']);
  assert.match(argv.at(-1), /brief/);
  assert.deepEqual(JSON.parse(env.HAUPTLING_LOCAL), { endpoint: 'desktop', models: [{ id: 'Qwen3.6-35B-A3B', ctx: 65536, reasoning: true }, { id: 'gemma4-12b', ctx: 8192, reasoning: false }] });
  assert.equal(env.HAUPTLING_BROKER, 'http://hauptling-egress:47800');
  // A lean brief: the task and the rules it can't do without (the rest is its skill and appended prompt).
  assert.match(host.state.input, /^# Fix the parser/);
  assert.match(host.state.input, /hauptling report/);
  assert.match(host.state.input, /guard startup and import its real handler/);
  assert.doesNotMatch(host.state.input, /Token budget|subagent/);
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(r.id);
  const who = core.authenticate(agent.token, 'ADMIN');
  const start = await core.call('hook', { vendor: 'local', event: 'SessionStart', sessionId: 'pi-sess-1', model: 'Qwen3.6-35B-A3B', cwd: '/work' }, who);
  assert.match(start.context, new RegExp(`identity: ${r.id}`));
  const u = await core.call('usage.report', { vendor: 'local', payload: { session_id: 'pi-sess-1', tokens_in: 3000, tokens_out: 100, context_pct: 85 } }, who);
  assert.equal(typeof u.text, 'string');
  const usage = JSON.parse(db.prepare('SELECT usage FROM agents WHERE id = ?').get(r.id).usage);
  assert.equal(usage.tokens_in, 3000);
  assert.equal(usage.cost_usd, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM kv WHERE key LIKE 'rotate-worker:%'").get().n, 0, 'pi compacts its own context: no rotation');
  let options;
  host.restartWorker = async (o) => { options = o; return true; };
  await core.call('restart', { agent: r.id });
  assert.deepEqual(options.resumeArgv.slice(-3, -1), ['--session', 'pi-sess-1']);
  assert.equal(options.resumeArgv[0], 'pi');
  db.close();
});

test('report: truncated body returns a warning', async () => {
  const { core, db } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  const longText = 'x'.repeat(400);
  const r = await core.call('report', { text: longText }, who);
  assert.ok(r.warning, 'Should have a truncation warning');
  assert.match(r.warning, /Report truncated to 300/);
});

test('report: an over-long question report is trimmed and still warns the worker', async () => {
  const { core, db } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  const r = await core.call('report', { text: 'y'.repeat(400), status: 'question', questions: ['which one?'] }, who);
  assert.equal(r.status, 'question');
  assert.match(r.warning, /Report truncated to 300/);
  const stored = db.prepare('SELECT text FROM events WHERE agent = ? AND kind = ?').get(id, 'question');
  assert.ok(!stored.text.includes('y'.repeat(301)), 'the question event carries the trimmed text');
});

test('report: followup claiming push failed is dropped when branch exists at reported sha', async () => {
  const { core, db, host, clones } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  clones.commit(agent);
  const r = await core.call('report', { text: 'done', followups: ['Push failed, I\'m on main'] }, who);
  // The branch was pushed successfully at the reported sha, so the followup is dropped
  assert.ok(!r.note?.includes('Push failed'), 'Followup about push failure should be dropped');
  // Check the followup was replaced with a note
  const agentRow = db.prepare('SELECT followups FROM agents WHERE id = ?').get(id);
  assert.ok(agentRow.followups, 'Should have followups recorded');
  const followups = JSON.parse(agentRow.followups);
  assert.ok(!followups.some(f => f.toLowerCase().includes('push failed')), 'Push failed followup should be dropped');
});

test('report: push failure followup is kept when remote branch differs from reported sha', async () => {
  const { core, db, clones } = setup();
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  clones.commit(agent);
  clones.clone.remoteSha = async () => 'f'.repeat(40);

  await core.call('report', { text: 'done', followups: ['Push failed; verify the branch'] }, who);

  const { followups } = db.prepare('SELECT followups FROM agents WHERE id = ?').get(id);
  assert.deepEqual(JSON.parse(followups), ['Push failed; verify the branch']);
});

test('report --status done refuses when code changed without a test run', async () => {
  const { core, db, clones, gh } = setup({ work: () => false });
  gh._hauptlingJson = JSON.stringify({ reportNeedsTest: true });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  // Commit code changes (not docs)
  clones.commit(agent, { 'src/util.mjs': 'new code\n' }, 'code change');
  // No test ran at this sha, so report --status done should refuse
  await assert.rejects(
    core.call('report', { text: 'done' }, who),
    /Branch changed .* code file\(s\) without a test/
  );
});

// Improve ip_5556be: the report refusal must hand the worker the exact committed-head test request and
// stop it treating local test output as a record. Same message for every vendor (the check is vendor-agnostic).
function assertRecoveryGuidance(err, vendor, sha) {
  assert.ok(err, `${vendor}: report --status done should be refused`);
  assert.match(err.message, new RegExp(`hauptling test request --sha ${sha} --selector <test files>`), vendor);
  assert.match(err.message, /Test output from running the suite yourself is not a record/, vendor);
  assert.match(err.message, /rerunning the tests locally leaves this refusal unchanged/, vendor);
}

test('report refusal names the committed-head test request (codex)', async () => {
  const { core, db, clones, gh } = setup({ work: () => false });
  gh._hauptlingJson = JSON.stringify({ reportNeedsTest: true });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'codex', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  const sha = clones.commit(agent, { 'src/util.mjs': 'new code\n' }, 'code change');
  const err = await core.call('report', { text: 'done' }, who).then(() => null, e => e);
  assertRecoveryGuidance(err, 'codex', sha);
});

test('report refusal names the committed-head test request (local)', async () => {
  const db = openDb(':memory:');
  const host = fakeHost();
  const clones = tempClones({ work: () => false });
  host.tip = clones.tip;
  const gh = fakeGithub();
  gh._hauptlingJson = JSON.stringify({ reportNeedsTest: true });
  const local = { endpoints: [{ name: 'desktop', url: 'http://desktop:9931', models: { 'Qwen3.6-35B-A3B': { ctx: 65536 } } }] };
  const core = createCore({ db, host, settings: staticSettings({ flakyRerun: false }), clone: clones.clone, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, models: () => ({ ...loadModels(join(tmpdir(), 'none.json')), local }), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'local', model: 'Qwen3.6-35B-A3B' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  const sha = clones.commit(agent, { 'src/util.mjs': 'new code\n' }, 'code change');
  const err = await core.call('report', { text: 'done' }, who).then(() => null, e => e);
  assertRecoveryGuidance(err, 'local', sha);
});

test('report refusal uses a HEAD placeholder when the head is unknown or code is uncommitted', async () => {
  // The CLI requires --sha; a pre-commit or unknown head must not be named as if it were the recorded commit
  // (review round 1, minor): the placeholder tells the worker to name the head after committing.
  for (const mode of ['dirty', 'no-head']) {
    const { core, db, clones, gh } = setup({ work: () => false });
    gh._hauptlingJson = JSON.stringify({ reportNeedsTest: true });
    await core.call('delegator.start', { repo: 'gitgiant/demo' });
    const { id } = await core.call('spawn', { brief: 'task', vendor: 'codex', mode: 'cheapest' });
    await settle();
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    const who = core.authenticate(agent.token, 'ADMIN');
    clones.commit(agent, { 'src/util.mjs': 'new code\n' }, 'code change');
    if (mode === 'dirty') {
      const { writeFileSync, mkdirSync } = await import('node:fs');
      const dir = clones.path(agent.id);
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src', 'dirty.mjs'), 'uncommitted code\n');
    } else {
      clones.clone.head = async () => { throw new Error('no head'); };
    }
    const err = await core.call('report', { text: 'done' }, who).then(() => null, e => e);
    assert.ok(err, mode);
    assert.match(err.message, /--sha <HEAD \(git rev-parse HEAD\)>/, mode);
    assert.doesNotMatch(err.message, /--sha [0-9a-f]{7,}/, mode);
  }
});

test('report --status done allows when a test ran at the current head', async () => {
  const { core, db, clones, gh } = setup({ work: () => false });
  gh._hauptlingJson = JSON.stringify({ reportNeedsTest: true });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  clones.commit(agent, { 'src/util.mjs': 'new code\n' }, 'code change');
  const sha = clones.head(agent);
  // Manually record a completed test at the current sha
  db.prepare(`INSERT INTO tests (id, agent, requester, repo, sha, branch, timeout_s, round, purpose, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 600, 1, 'agent', 'done', datetime('now'))`).run(
    'test-' + sha.slice(0, 8), agent.id, agent.id, 'gitgiant/demo', sha, `hl/${agent.id}`
  );
  // Now report should succeed
  const result = await core.call('report', { text: 'done' }, who);
  assert.ok(result.sha);
});

test('report counts a completed focused shell run at its starting commit', async () => {
  const { core, db, clones, gh } = setup({ work: () => false });
  gh._hauptlingJson = JSON.stringify({ test: ['node', '--test', '{selector}', '--test-reporter-destination={junit}'] });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'codex', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  const call = (name, args) => core.call(name, args, who);
  const shell = (event, command, toolUseId = '41') => runHook('guard', event,
    { command, tool_use_id: toolUseId }, call, { cwd: agent.dir });
  const report = () => call('report', { text: 'done' });

  const first = clones.commit(agent, { 'src/util.mjs': 'first version\n' });
  const refusal = /Run a focused test of the changed code, or have the broker record one with `hauptling test request --sha [0-9a-f]+ --selector <test files>`/;
  await assert.rejects(report(), refusal);
  db.prepare(`INSERT INTO tests (id, agent, requester, repo, sha, timeout_s, round, purpose, state, created_at)
    VALUES ('gate-only', ?, 'hauptling', 'gitgiant/demo', ?, 600, 1, 'gate', 'done', datetime('now'))`).run(id, first);
  await assert.rejects(report(), refusal);
  assert.match((await shell('GuardCommand', 'node --test')).block, /full test suite/);
  await shell('GuardResult');
  await assert.rejects(report(), refusal);
  assert.deepEqual(await shell('GuardCommand', 'node --test test/util.test.mjs'), { trackTest: true });
  await assert.rejects(report(), refusal);
  const second = clones.commit(agent, { 'src/util.mjs': 'second version\n' });
  await shell('GuardResult');
  assert.deepEqual(db.prepare('SELECT sha FROM focused_test_runs WHERE agent = ?').all(id).map(r => r.sha), [first]);
  await assert.rejects(report(), refusal);
  assert.deepEqual(await shell('GuardCommand', 'node --test test/util.test.mjs | tail -n 8', '42'), { trackTest: true });
  await shell('GuardResult', undefined, '42');
  clones.commit(agent, { 'test/util.test.mjs': 'test changes\n' });
  assert.equal(await clones.clone.lastCodeCommit(agent), second);
  assert.ok((await report()).sha);
});

test('report counts a Claude Bash test only after the matching post-use hook', async () => {
  const { core, db, clones } = setup({ work: () => false });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const sha = clones.commit(agent, { 'src/util.mjs': 'code\n' });
  const who = core.authenticate(agent.token, 'ADMIN');
  const bash = (event, id) => runHook('claude', event, {
    hook_event_name: event, session_id: 'session', tool_use_id: id, tool_name: 'Bash',
    tool_input: { command: 'node --test test/util.test.mjs' }, cwd: agent.dir,
  }, (name, args) => core.call(name, args, who));
  const runs = () => db.prepare('SELECT sha FROM focused_test_runs WHERE agent = ?').all(id).map(r => r.sha);
  await bash('PreToolUse', 'test-call');
  await bash('PostToolUse', 'different-call');
  assert.deepEqual(runs(), []);
  await bash('PostToolUseFailure', 'test-call');
  assert.deepEqual(runs(), [sha]);
});

test('report --status done allows a test at the last code commit after a docs-only commit', async () => {
  const { core, db, clones, gh } = setup({ work: () => false });
  gh._hauptlingJson = JSON.stringify({ reportNeedsTest: true });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  clones.commit(agent, { 'src/util.mjs': 'new code\n' }, 'code change');
  const testedSha = clones.head(agent);
  db.prepare(`INSERT INTO tests (id, agent, requester, repo, sha, branch, timeout_s, round, purpose, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 600, 1, 'agent', 'done', datetime('now'))`).run(
    'test-' + testedSha.slice(0, 8), agent.id, agent.id, 'gitgiant/demo', testedSha, `hl/${agent.id}`
  );
  clones.commit(agent, { 'README.md': 'updated docs\n' }, 'docs change');
  const result = await core.call('report', { text: 'done' }, who);
  assert.ok(result.sha);
});

test('report --status done is exempt for partial status', async () => {
  const { core, db, clones, gh } = setup({ work: () => false });
  gh._hauptlingJson = JSON.stringify({ reportNeedsTest: true });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  clones.commit(agent, { 'src/util.mjs': 'new code\n' }, 'code change');
  // Partial report should not be subject to the test check
  const result = await core.call('report', { text: 'partial', status: 'partial' }, who);
  assert.equal(result.status, 'partial');
});

test('report --status done is exempt for question status', async () => {
  const { core, db, clones, gh } = setup({ work: () => false });
  gh._hauptlingJson = JSON.stringify({ reportNeedsTest: true });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  clones.commit(agent, { 'src/util.mjs': 'new code\n' }, 'code change');
  // Question report should not be subject to the test check
  const result = await core.call('report', { text: 'stuck', status: 'question', questions: ['which way?'] }, who);
  assert.equal(result.status, 'question');
});

test('report --status done allows docs-only changes', async () => {
  const { core, db, clones, gh } = setup({ work: () => false });
  gh._hauptlingJson = JSON.stringify({ reportNeedsTest: true });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  // Only docs changes
  clones.commit(agent, { 'README.md': 'updated docs\n' }, 'docs change');
  // Should not refuse since only docs changed
  const result = await core.call('report', { text: 'done' }, who);
  assert.ok(result.sha);
});

test('report --status done refuses when uncommitted code exists in worktree', async () => {
  const { core, db, clones, gh } = setup({ work: () => false });
  gh._hauptlingJson = JSON.stringify({ reportNeedsTest: true });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  // Write uncommitted code changes (not committed — simulate editing without git add)
  const dir = clones.path(agent.id);
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'dirty.mjs'), 'uncommitted code\n');
  // Should refuse because uncommitted code exists
  await assert.rejects(
    core.call('report', { text: 'done' }, who),
    /Branch changed .* code file\(s\) without a test/
  );
});

test('report --status done is skipped when reportNeedsTest is false', async () => {
  const { core, db, clones, gh } = setup({ work: () => false });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(agent.token, 'ADMIN');
  clones.commit(agent, { 'src/util.mjs': 'new code\n' }, 'code change');
  // Simulate opt-out: baseConfig reads hauptling.json from the base branch via github.fileAt.
  gh._hauptlingJson = JSON.stringify({ reportNeedsTest: false });
  // With opt-out, report should succeed despite code changes without tests
  const result = await core.call('report', { text: 'done' }, who);
  assert.ok(result.sha);
});
