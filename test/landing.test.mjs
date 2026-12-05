// Landing (src/landing.mjs): the decision table over `decide`, each merge target, and the landing rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide, gateKind, targetOf, mergeTargets, migrate, landingStore, createLanding } from '../src/landing.mjs';
import { createClone, localAdapter, repoAdapter, runGit } from '../src/clone.mjs';
import { openDb, kvGet, kvSet, kvCleanAgent, kvRenameAgent } from '../src/db.mjs';

Object.assign(process.env, { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@localhost', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@localhost', GIT_CONFIG_NOSYSTEM: '1' });

/** A reported GitHub agent with a PR, no mode chosen yet, gate and auto-merge on, no review, no holds. */
const F = { trigger: 'report', awaiting: true, stands: true, brought: false, paused: false, mode: null, github: true, pushToMain: false, pr: true, gate: true, automerge: true, review: null, round: 'none', clear: false, deps: [], protect: false };
const rv = (order, x = {}) => ({ order, approved: false, settled: false, requested: false, stuck: false, ...x });

const TABLE = [
  ['not awaiting a merge', {}, { awaiting: false }, 'stop'],
  ['brought back after its report', {}, { brought: true }, 'stop'],
  ['paused: waits for the unpause', {}, { paused: true }, 'defer'],
  ['D2: paused on the CI path waits too', { mode: 'ci' }, { paused: true }, 'defer'],
  ['pushToMain repo', {}, { pushToMain: true }, 'mode-push'],
  ['GitHub without a PR', {}, { pr: false }, 'open-pr'],
  ['pushToMain needs no PR', { mode: 'push', pr: false }, {}, 'request-gate'],
  ['review first: requested', {}, { review: rv('before-gate') }, 'request-review'],
  ['review first: waits for it', {}, { review: rv('before-gate', { requested: true }) }, 'stop'],
  ['review first, stuck: waits, its status left alone', {}, { review: rv('before-gate', { requested: true, stuck: true }) }, 'stop'],
  ['review first, approved: the mode', {}, { review: rv('before-gate', { approved: true }) }, 'choose-mode'],
  ['parallel review: requested beside the gate', {}, { review: rv('parallel') }, 'request-review'],
  ['parallel review running: the mode', {}, { review: rv('parallel', { requested: true }) }, 'choose-mode'],
  ['after-gate review: the mode first', {}, { review: rv('after-gate') }, 'choose-mode'],
  ['local repo: the mode', {}, { github: false, pr: false }, 'choose-mode'],
  ['tests: no round yet', { mode: 'tests' }, {}, 'request-gate'],
  ['tests: running', { mode: 'tests' }, { round: 'running' }, 'stop'],
  ['tests: failed (the gate result reworks it)', { mode: 'tests' }, { round: 'failed' }, 'stop'],
  ['tests passed, after-gate review: requested', { mode: 'tests', round: 'passed' }, { review: rv('after-gate') }, 'request-review'],
  ['tests passed, review running: waits', { mode: 'tests', round: 'passed' }, { review: rv('after-gate', { requested: true }) }, 'stop'],
  ['review stuck: waits for the delegator', { mode: 'tests', round: 'passed' }, { review: rv('after-gate', { requested: true, stuck: true }) }, 'stop'],
  ['D3: allow still needs the review approval', { mode: 'tests', round: 'passed', trigger: 'allow' }, { review: rv('after-gate', { requested: true }) }, 'stop'],
  ['tests passed, plan task: cleared first', { mode: 'tests', round: 'passed' }, { clear: true }, 'clear'],
  ['D6: CI never clears', { mode: 'ci' }, { clear: true }, 'merge'],
  ['stacked: waits for its dependencies', { mode: 'tests', round: 'passed' }, { deps: ['a'] }, 'wait-deps'],
  ['D1: a CI review approval waits for deps', { mode: 'ci', trigger: 'review' }, { deps: ['a'] }, 'wait-deps'],
  ['D1: a CI review approval waits for protect', { mode: 'ci', trigger: 'review' }, { protect: true }, 'wait-protect'],
  ['protected: waits for allow', { mode: 'off' }, { protect: true }, 'wait-protect'],
  ['auto-merge off: ready', { mode: 'off' }, { automerge: false }, 'ready'],
  ['GitHub tests passed: merge', { mode: 'tests', round: 'passed' }, {}, 'merge'],
  ['gate off: merge', { mode: 'off' }, {}, 'merge'],
  ['CI: arm the auto-merge', { mode: 'ci' }, {}, 'merge'],
  ['D5: local repo, tests passed: [gate-passed] (the rules merge)', { mode: 'tests', round: 'passed', github: false, pr: false }, {}, 'announce'],
  ['D5: local repo, gate off: merge at once', { mode: 'off', github: false, pr: false }, {}, 'merge'],
  ['D4: pushToMain with the gate off: merge (it pushes)', { mode: 'push', gate: false }, {}, 'merge'],
  ['pushToMain, gate on, review first', { mode: 'push' }, { review: rv('before-gate') }, 'request-review'],
  ['pushToMain, gate passed: merge', { mode: 'push', round: 'passed' }, {}, 'merge'],
];

for (const [name, base, change, step] of TABLE) {
  test(`decide: ${name} → ${step}`, () => assert.equal(decide({ ...F, ...base, ...change }).step, step));
}

test('decide: [ready] says what just finished (D7)', () => {
  const ready = (x) => decide({ ...F, automerge: false, ...x }).suffix;
  assert.equal(ready({ mode: 'tests', round: 'passed' }), ' (gate tests passed)');
  assert.equal(ready({ mode: 'push', round: 'passed' }), ' (gate tests passed)');
  assert.equal(ready({ mode: 'ci', trigger: 'review' }), ' (review approved)');
  assert.equal(ready({ mode: 'ci', trigger: 'review', review: rv('parallel', { settled: true }) }), '');
  assert.equal(ready({ mode: 'ci', trigger: 'allow' }), '');
  assert.equal(ready({ mode: 'off' }), '');
});

test('decide: the waits that tell why carry a status line', () => {
  assert.equal(decide({ ...F, review: rv('before-gate', { requested: true, stuck: true }) }).status, undefined, 'a stuck review keeps its blocked status');
  assert.equal(decide({ ...F, review: rv('before-gate', { requested: true }) }).status, 'review: waiting for it before the gate');
  assert.equal(decide({ ...F, mode: 'tests', round: 'passed', review: rv('after-gate', { requested: true }) }).status, 'gate passed: waiting for the review');
  assert.equal(decide({ ...F, mode: 'off', review: rv('after-gate', { requested: true }) }).status, undefined);
});

test('decide: automatic merges run the report checks; `hauptling merge` skips them, the holds and the review', () => {
  assert.equal(decide({ ...F, mode: 'off' }).auto, true);
  const manual = { ...F, trigger: 'merge', mode: 'tests', round: 'passed', protect: true, review: rv('after-gate', { requested: true, stuck: true }), paused: false };
  assert.deepEqual(decide(manual), { step: 'merge', auto: false });
  assert.deepEqual(decide({ ...manual, trigger: 'rule' }), { step: 'merge', auto: true });
  assert.deepEqual(decide({ ...F, trigger: 'merge', mode: 'ci', round: 'none' }), { step: 'merge', auto: false });
});

test('decide: a manual merge is refused, with why', () => {
  const M = { ...F, trigger: 'merge', mode: 'tests', round: 'passed' };
  const why = (x) => decide({ ...M, ...x }).why;
  assert.equal(why({ stands: false }), 'not-reported');
  assert.equal(why({ brought: true }), 'brought');
  assert.equal(why({ mode: 'partial' }), 'partial');
  assert.equal(why({ deps: ['a'] }), 'stacked');
  assert.equal(why({ pr: false }), 'no-pr');
  assert.equal(decide({ ...M, pr: false, mode: 'push' }).step, 'merge', 'pushToMain needs no PR');
  assert.equal(why({ pr: false, mode: 'push', round: 'running' }), 'no-gate-pass');
  assert.equal(why({ round: 'running' }), 'no-gate-pass');
  assert.equal(decide({ ...M, round: 'none', gate: false, mode: 'off' }).step, 'merge');
});

test('gateKind and targetOf', () => {
  assert.equal(gateKind({ mode: 'push', gate: true }), 'tests');
  assert.equal(gateKind({ mode: 'push', gate: false }), 'off');
  assert.equal(gateKind({ mode: null }), null);
  assert.equal(targetOf({ gate: 'push' }, true), 'push');
  assert.equal(targetOf({ gate: 'ci' }, true), 'github');
  assert.equal(targetOf({ gate: 'tests' }, false), 'local');
});

// ---------- merge targets ----------
const roots = [];
process.on('exit', () => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function tempDir() { const d = mkdtempSync(join(tmpdir(), 'hl-landing-')); roots.push(d); return d; }
/** A repo with `main` (one commit) and `feature` (one more), `main` checked out. */
function repo() {
  const dir = join(tempDir(), 'repo');
  execFileSync('git', ['init', '--quiet', dir]);
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  writeFileSync(join(dir, 'README.md'), '# demo\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '--quiet', '-m', 'start');
  git(dir, 'checkout', '--quiet', '-b', 'feature');
  writeFileSync(join(dir, 'f.txt'), 'f\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '--quiet', '-m', 'feature');
  git(dir, 'checkout', '--quiet', 'main');
  return dir;
}
const hostRepo = () => createClone(repoAdapter((r, args) => runGit(r, args)));
const localAgent = (dir, x = {}) => ({ id: 'a1', repo: dir, branch: 'feature', base: 'main', title: 'Feature', sha: git(dir, 'rev-parse', 'feature'), ...x });

test('local target, base checked out: a merge commit of the reported commit', async () => {
  const dir = repo();
  const t = mergeTargets({ repoClone: hostRepo() }).local;
  const a = localAgent(dir);
  const r = await t.merge(a);
  assert.deepEqual(r, { merged: 'a1 merged into main', sha: git(dir, 'rev-parse', 'HEAD') }, 'the merge commit is what landed on main');
  assert.equal(git(dir, 'rev-parse', 'HEAD^2'), a.sha);
  assert.match(git(dir, 'log', '-1', '--format=%s'), /^Merge feature: Feature$/);
});

test('local target, base not checked out: a fast-forward', async () => {
  const dir = repo();
  git(dir, 'checkout', '--quiet', '--detach');
  const a = localAgent(dir);
  assert.deepEqual(await mergeTargets({ repoClone: hostRepo() }).local.merge(a), { merged: 'a1 merged into main', sha: a.sha });
  assert.equal(git(dir, 'rev-parse', 'main'), a.sha);
});

test('local target: uncommitted changes on base refuse (no rework); a moved branch says so; a conflict is aborted', async () => {
  const dir = repo();
  const t = mergeTargets({ repoClone: hostRepo() }).local;
  writeFileSync(join(dir, 'README.md'), 'edited\n');
  const r = await t.merge(localAgent(dir));
  assert.equal(r.rework, false);
  assert.match(r.failed, /main is checked out with uncommitted changes/);
  git(dir, 'checkout', '--quiet', '--', 'README.md');
  assert.deepEqual(await t.merge(localAgent(dir, { sha: git(dir, 'rev-parse', 'main') })), { moved: git(dir, 'rev-parse', 'feature') });
  writeFileSync(join(dir, 'f.txt'), 'other\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '--quiet', '-m', 'conflicting');
  const c = await t.merge(localAgent(dir));
  assert.equal(c.rework, true);
  assert.match(c.failed, /merge/);
  assert.equal(git(dir, 'status', '--porcelain'), '', 'the failed merge was aborted');
});

/** A bare origin with `main`, and a worker clone on `feature` one commit ahead (pushed). */
function workerClone() {
  const root = tempDir();
  const seed = repo();
  const origin = join(root, 'origin.git');
  execFileSync('git', ['clone', '--quiet', '--bare', seed, origin]);
  const clone = createClone(localAdapter({ root, origin }));
  const a = { id: 'a1', dir: 'w', branch: 'feature', base: 'main' };
  execFileSync('git', ['clone', '--quiet', '--branch', 'feature', origin, join(root, 'w')]);
  return { root, origin, clone, a: { ...a, sha: git(join(root, 'w'), 'rev-parse', 'HEAD') } };
}

test('push target: the reported commit goes onto base and the branch is deleted; a moved head is not pushed', async () => {
  const w = workerClone();
  const t = mergeTargets({ clone: w.clone }).push;
  assert.deepEqual(await t.merge({ ...w.a, sha: 'f'.repeat(40) }), { moved: w.a.sha });
  const pushed = await t.merge(w.a);
  assert.deepEqual(pushed, { merged: 'a1 pushed to main (pushToMain)', sha: git(w.origin, 'rev-parse', 'main') }, 'the sha pushed to main, after any rebase');
  assert.equal(git(w.origin, 'rev-parse', 'main'), w.a.sha);
  assert.throws(() => git(w.origin, 'rev-parse', '--verify', 'refs/heads/feature'));
});

test('push target: a branch that no longer applies on base fails as a push failure', async () => {
  const w = workerClone();
  const other = join(w.root, 'other');
  execFileSync('git', ['clone', '--quiet', w.origin, other]);
  writeFileSync(join(other, 'f.txt'), 'theirs\n');
  git(other, 'add', '-A'); git(other, 'commit', '--quiet', '-m', 'theirs'); git(other, 'push', '--quiet', 'origin', 'HEAD:main');
  const r = await mergeTargets({ clone: w.clone }).push.merge(w.a);
  assert.equal(r.push, true);
  assert.match(r.failed, /^pushing to main failed: /);
});

test('GitHub target: merges or arms auto-merge pinned to the reported commit; reads the PR when gh fails', async () => {
  const calls = [];
  let fail = null, view = null;
  const github = {
    async prMerge(...x) { calls.push(['merge', ...x]); if (fail) throw new Error(fail); },
    async prAutoMerge(...x) { calls.push(['auto', ...x]); if (fail) throw new Error(fail); },
    async prView() { return view; },
  };
  const t = mergeTargets({ github, slug: () => 'o/r' }).github;
  const a = { id: 'a1', pr_number: 7, sha: 'a'.repeat(40), gate: 'tests' };
  assert.deepEqual(await t.merge(a), { handed: true });
  assert.deepEqual(await t.merge({ ...a, gate: 'ci' }), { handed: true });
  assert.deepEqual(calls, [['merge', 'o/r', 7, a.sha], ['auto', 'o/r', 7, a.sha]]);
  fail = 'failed to delete branch'; view = { state: 'MERGED' };
  assert.deepEqual(await t.merge(a), { handed: true }, 'merged after all');
  fail = 'head moved'; view = { state: 'OPEN', headRefOid: 'b'.repeat(40) };
  assert.deepEqual(await t.merge(a), { moved: 'b'.repeat(40) });
  fail = 'Pull request is not mergeable'; view = { state: 'OPEN', headRefOid: a.sha, mergeable: 'CONFLICTING' };
  assert.deepEqual(await t.merge(a), { failed: fail, rework: true, conflict: true });
});

// ---------- landing rows ----------
test('migrate: the kv key families become landing rows; the keys go', () => {
  const db = openDb(':memory:');
  const keys = { 'held-merge': '{"sha":"s1","why":"mail"}', 'held-gate': 't_1', 'held-land': 's1', cleared: 's1', allowed: 's1', 'protected-told': 's1', 'stack-wait': '2026-12-02T00:00:00Z', 'checks-told': 's1', rebased: 's2' };
  for (const [k, v] of Object.entries(keys)) kvSet(db, `${k}:a1`, v);
  kvSet(db, 'cleared:a2', 's9');
  assert.equal(migrate(db), 10);
  const row = landingStore(db).get('a1');
  assert.deepEqual({ held: row.held, held_gate: row.held_gate, held_land: row.held_land, cleared: row.cleared, allowed: row.allowed, protected_told: row.protected_told, stack_wait: row.stack_wait, checks_told: row.checks_told, rebased: row.rebased },
    { held: keys['held-merge'], held_gate: 't_1', held_land: 's1', cleared: 's1', allowed: 's1', protected_told: 's1', stack_wait: keys['stack-wait'], checks_told: 's1', rebased: 's2' });
  assert.equal(landingStore(db).get('a2').cleared, 's9');
  for (const k of Object.keys(keys)) assert.equal(kvGet(db, `${k}:a1`), null);
  assert.equal(migrate(db), 0);
  db.close();
});

test('migrate into a new table: an agent whose gate ran on its reported head counts it as asked for (no second gate)', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, sha, created_at, updated_at) VALUES ('a1', 'd', 'claude', 'm', 'r', 'main', 'b', 'x', 't', 'done', 'tok', 's1', 'now', 'now')").run();
  const job = db.prepare("INSERT INTO tests (id, agent, requester, repo, sha, timeout_s, round, purpose, state, created_at) VALUES (?, 'a1', 'hauptling', 'r', ?, 60, 1, 'gate', 'running', 'now')");
  job.run('t1', 's1');
  job.run('t0', 's0');
  migrate(db);
  assert.equal(landingStore(db).get('a1').gated, null, 'only into a new table');
  migrate(db, { created: true });
  assert.equal(landingStore(db).get('a1').gated, 's1');
  db.close();
});

test('landing rows: set and clear, deferred, merging cleared at start, renamed and dropped with the agent', () => {
  const db = openDb(':memory:');
  const s = landingStore(db);
  assert.equal(s.get('a1').cleared, null);
  s.set('a1', { held_land: 'sha', merging_since: 'now' });
  assert.equal(s.deferred('a1'), true);
  assert.equal(s.merging('a1'), true);
  createLanding({ db, log() {}, now: () => 'now', emit() {}, update() {}, agentRow() {}, A: {} });
  assert.equal(s.merging('a1'), false, 'a merge in flight died with the process before');
  s.set('a1', { held_land: null });
  assert.equal(s.deferred('a1'), false);
  assert.throws(() => s.set('a1', { nope: 1 }), /unknown column/);
  kvRenameAgent(db, 'a1', 'b1');
  assert.equal(s.get('b1').agent, 'b1');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM landing').get().n, 1);
  kvCleanAgent(db, 'b1');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM landing').get().n, 0);
  db.close();
});

// ---------- createLanding over a fake core ----------
/** Landing on a stub ctx: one reported GitHub agent `a1`, gate tests passed on its head, auto-merge on. */
function harness({ agent = {}, delegator = {}, round = [{ report: { status: 'pass' } }], ctx = {} } = {}) {
  const db = openDb(':memory:');
  const rows = new Map([['a1', { id: 'a1', delegator: 'd', repo: 'o/r', base: 'main', branch: 'b', title: 'T', sha: 's1', gate: 'tests', pr_number: 5, pr_url: 'u', state: 'done', role: 'impl', report: 'done', ...agent }]]);
  const events = [], calls = [];
  const h = { db, rows, events, calls, kinds: () => events.map(e => e[0]) };
  const base = {
    db, log() {}, now: () => 'now', emit: (d, id, kind, text) => events.push([kind, text]), update: (id, f) => rows.set(id, { ...rows.get(id), ...f }), agentRow: (id) => rows.get(id),
    A: { ended: () => false, paused: () => false, restarting: () => false, shown: (a) => a.state },
    toast() {}, setStatus() {}, sendMail: async () => {}, delegatorRow: () => ({ gate: 1, automerge: 1, ...delegator }),
    awaitingMerge: () => true, reportStands: () => true, slug: (a) => (a.repo.includes('/') ? a.repo : null), repoConfig: async () => ({}), stackedNote: () => '',
    reviewOf: () => null, approved: () => false, requestReview: async () => {}, gateRound: () => round, requestGate: async () => {}, openDeps: () => [],
    minorReviewSettled: () => false, partialReviewClear: () => false, noteReviewStuckMerged: () => {},
    protectOf: () => null, protectWhy: () => '', releasePlan() {}, reportHeld: async () => false, headMoved: async () => 'moved', unreadNote: () => null, emitUnread() {},
    cleanup: async () => {}, reworkAgent() {}, rebaseReported: async () => null, gateResult: async () => {}, testGet: ({ id }) => ({ id, sha: 's1', report: { status: 'pass' } }),
    poll: async () => calls.push('poll'), mailMax: 1000, statusMax: 200, publicUrl: '',
    targets: { github: { merge: async () => { calls.push('merge'); return { handed: true }; } } },
    ...ctx,
  };
  h.landing = createLanding(base);
  h.landing.store.set('a1', { gated: 's1' });
  return h;
}

test('advance: a report check holding the rules\' merge ends with step held (no merge, no error)', async () => {
  const h = harness({ ctx: { reportHeld: async () => true } });
  assert.deepEqual(await h.landing.advance('a1', 'rule'), { step: 'held' });
  assert.deepEqual(await h.landing.advance('a1', 'gate'), { step: 'held' });
  assert.deepEqual(h.calls, []);
  assert.deepEqual(await harness({ ctx: { reportHeld: async () => true } }).landing.advance('a1', 'merge'), { step: 'merge', failed: null }, '`hauptling merge` skips the checks');
});

test('advance: [gate-passed] only when Hauptling\'s gate passed, never for `hauptling merge`', async () => {
  const auto = harness();
  assert.deepEqual(await auto.landing.advance('a1', 'gate'), { step: 'merge', failed: null });
  assert.deepEqual(auto.kinds(), ['gate-passed']);
  assert.deepEqual(auto.calls, ['merge', 'poll']);
  // The gate failed, then was turned off: the user's merge goes through and says nothing about tests.
  const manual = harness({ delegator: { gate: 0 }, round: [{ report: { status: 'fail' } }] });
  assert.deepEqual(await manual.landing.advance('a1', 'merge'), { step: 'merge', failed: null });
  assert.deepEqual(manual.kinds(), []);
  assert.deepEqual(manual.calls, ['merge', 'poll']);
});

test('resume: a gate result and a landing step both waiting for the unpause advance it once', async () => {
  let h = null;
  h = harness({ delegator: { automerge: 0 }, ctx: { gateResult: async () => { h.calls.push('gateResult'); await h.landing.advance('a1', 'gate'); } } });
  h.landing.store.set('a1', { held_gate: 't1', held_land: 's1' });
  await h.landing.resume('a1');
  assert.deepEqual(h.calls, ['gateResult']);
  assert.deepEqual(h.kinds(), ['ready'], 'one [ready], not two');
  assert.equal(h.landing.store.deferred('a1'), false);
  // A landing step alone goes on at the unpause.
  h.landing.store.set('a1', { held_land: 's1' });
  await h.landing.resume('a1');
  assert.deepEqual(h.kinds(), ['ready', 'ready']);
});
