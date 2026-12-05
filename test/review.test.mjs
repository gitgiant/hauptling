import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openDb } from '../src/db.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import { brokerHandler } from '../src/server.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as D from '../src/decisions.mjs';
import { settle, tempClones } from './clone-fixture.mjs';

/** Adversarial review (PRD "Software Factory", part 1) on fakes like test/core.test.mjs's. */
function fakeHost() {
  const calls = [];
  const typed = [];
  const state = {};
  return {
    calls, typed, state, workRoot: '/hl/work',
    async run(user, argv, opts = {}) {
      calls.push([user, ...argv]);
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker({ slot, id, dir, argv, env }) { calls.push(['tmux', slot, id, dir, argv, env]); },
    async tmuxType(user, session, text) { typed.push([session, text]); },
    async stopWorker(user, session) { calls.push(['kill', session]); },
    async tmuxAlive() { return true; },
    async tmuxCapture(user, id) { return state[id] || ''; },
    attachArgv: () => [],
    async hostGit() { return 'main'; },
  };
}

function fakeGithub() {
  const log = [];
  const merged = new Set();
  let next = 5;
  return {
    log,
    gitAuthEnv: async () => ({}),
    prFind: async () => null,
    prCreate: async (slug) => { log.push(['create']); const n = next++; return { url: `https://github.com/${slug}/pull/${n}`, number: n }; },
    requiredChecks: async () => [],
    prAutoMerge: async (s, n) => log.push(['auto', n]),
    prMerge: async (s, n) => { log.push(['merge', n]); merged.add(n); },
    prView: async (s, n) => ({ state: merged.has(n) ? 'MERGED' : 'OPEN', headRefOid: 'x', statusCheckRollup: [] }),
    prComment: async (s, n, body) => log.push(['comment', n, body]),
  };
}

/** `overrides`: a models.json override of the test's own (never the user's ~/.hauptling/models.json). */
async function setup(review = { review: true }, overrides = null, mkLocal = null) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub();
  let file = join(tmpdir(), 'none.json');
  if (overrides) { file = join(mkdtempSync(join(tmpdir(), 'hl-review-')), 'models.json'); writeFileSync(file, JSON.stringify(overrides)); }
  const clones = tempClones();
  const local = mkLocal?.(db) ?? null;
  const settings = staticSettings();
  const core = createCore({ db, host, settings, clone: clones.clone, local, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => false, models: () => loadModels(file), saveVendor: () => { throw new Error('tests never write models.json'); }, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', ...review });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const as = (id) => core.authenticate(row(id).token, 'ADMIN');
  const runner = core.authenticate('RUN', 'ADMIN');
  const claim = async () => (await core.call('test.claim', { wait: 0 }, runner)).job;
  const pass = (job) => core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
  const kinds = () => db.prepare('SELECT kind FROM events ORDER BY id').all().map(e => e.kind);
  const spawnImpl = async (extra = {}) => {
    const { id } = await core.call('spawn', { brief: '# Add thing\nDo it.', vendor: 'claude', model: 'haiku-5-5', ...extra });
    await settle();
    return id;
  };
  return { db, host, gh, clones, core, d, row, as, claim, pass, kinds, spawnImpl, local, settings };
}

const findings = [{ file: 'src/x.mjs', line: 3, severity: 'blocking', text: 'Off by one in the loop bound' }];
const minor = [{ file: 'src/x.mjs', line: 8, severity: 'minor', text: 'Rename the loop counter' }];

test('a Claude Bash review changes retry is acknowledged once per round and head', async (t) => {
  const s = await setup();
  const id = await s.spawnImpl({ reviewVendor: 'claude' });
  await s.core.call('report', { text: 'done' }, s.as(id)); await settle();
  await s.pass(await s.claim()); await settle();
  const reviewer = s.row(s.row(id).reviewer);
  assert.equal(reviewer.vendor, 'claude');
  const verdict = { verdict: 'changes', summary: 'Loop bound', findings };

  const server = createServer(brokerHandler({ core: s.core, dash: { handle: async () => false }, adminToken: 'ADMIN' }));
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const cwd = mkdtempSync(join(tmpdir(), 'hl-claude-review-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));
  const env = { ...process.env, HAUPTLING_AGENT: reviewer.id, HAUPTLING_TOKEN: reviewer.token, HAUPTLING_BROKER: `http://127.0.0.1:${server.address().port}` };
  const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { cwd, env });
  const changes = () => run('review', 'changes', '--file', 'findings.json', '--summary', verdict.summary);
  const postToolUse = async (stdout) => {
    const hook = run('hook', 'claude', 'PostToolUse');
    hook.child.stdin.end(JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 'claude-review', cwd, tool_name: 'Bash',
      tool_input: { command: 'hauptling review changes --file findings.json --summary "Loop bound"' }, tool_response: { stdout, stderr: '', interrupted: false } }));
    assert.doesNotMatch((await hook).stderr, /hauptling hook:/);
    assert.equal(s.row(reviewer.id).session_id, 'claude-review');
  };

  writeFileSync(join(cwd, 'findings.json'), JSON.stringify([{ ...findings[0], severity: 'medium' }]));
  await assert.rejects(changes(), /severity must be blocking or minor/);
  writeFileSync(join(cwd, 'findings.json'), JSON.stringify(findings));
  const first = await changes();
  assert.match(first.stdout, /^Recorded/);
  await postToolUse(first.stdout);
  const retry = await changes();
  assert.match(retry.stdout, /Already recorded.*End your turn/);
  await postToolUse(retry.stdout);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM reviews').get().n, 1);
  assert.equal(s.row(id).review_fixes, 1);
  assert.equal(s.kinds().filter(k => k === 'review-changes').length, 1);
  assert.equal(s.gh.log.filter(([kind]) => kind === 'comment').length, 1);
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM mail WHERE recipient = ? AND text LIKE 'Review round % requested changes:%'").get(id).n, 1);
  await assert.rejects(s.core.call('review.submit', { ...verdict, summary: 'Different verdict' }, s.as(reviewer.id)), /No review of .* is waiting/);

  await nextRound(s, id, 'fixed');
  assert.match((await changes()).stdout, /^Recorded/);
  const rounds = s.db.prepare('SELECT round, sha FROM reviews ORDER BY id').all();
  assert.deepEqual(rounds.map(r => r.round), [1, 2]);
  assert.notEqual(rounds[0].sha, rounds[1].sha);
});

test('review after the gate: a codex reviewer is spawned once the gate passes; its approval merges and is posted on the PR', async () => {
  const { db, host, gh, core, row, as, claim, pass, kinds, spawnImpl } = await setup();
  const id = await spawnImpl();
  await core.call('report', { text: 'done' }, as(id)); await settle();
  assert.equal(row(id).reviewer, null, 'no review before the gate passes');
  await pass(await claim()); await settle();
  assert.equal(gh.log.filter(l => l[0] === 'merge').length, 0, 'held for the review');
  const r = row(row(id).reviewer);
  assert.equal(r.role, 'review');
  assert.notEqual(r.vendor, 'claude', 'another vendor reviews');
  assert.equal(r.start_from, `hl/${id}`, 'it starts at the implementer\'s head');
  assert.equal(r.want_host, 'hub');
  assert.equal(r.state, 'working');
  const brief = host.calls.find(c => c[1] === 'sh' && String(c.at(-2)).includes(r.id));
  assert.ok(brief);
  assert.equal(row(id).review_state, 'reviewing');
  await assert.rejects(core.call('report', { text: 'x' }, as(r.id)), /verdict instead of a report/);
  await assert.rejects(core.call('review.submit', { verdict: 'approve' }, as(id)), /Only a reviewer/);
  await core.call('review.submit', { verdict: 'approve', summary: 'Looks right; tests cover the edge.' }, as(r.id)); await settle();
  assert.deepEqual(gh.log.filter(l => l[0] === 'merge'), [['merge', 5]]);
  assert.match(gh.log.find(l => l[0] === 'comment')[2], /round 1.*approved/s);
  assert.equal(row(id).state, 'merged');
  assert.equal(row(r.id).state, 'closed', 'the reviewer ends with its implementer');
  assert.deepEqual(kinds().filter(k => k.startsWith('review')), ['review-requested', 'review-approved']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reviews').get().n, 1);
});

test('changes requested: the implementer is mailed and reworked; its next report is reviewed again by the same reviewer', async () => {
  const { db, clones, gh, core, row, as, claim, pass, spawnImpl } = await setup();
  const id = await spawnImpl();
  await core.call('report', { text: 'done' }, as(id)); await settle();
  const first = row(id).sha;
  await pass(await claim()); await settle();
  const rid = row(id).reviewer;
  await assert.rejects(core.call('review.submit', { verdict: 'changes', findings: [] }, as(rid)), /at least one finding/);
  await assert.rejects(core.call('review.submit', { verdict: 'changes', findings: [{ text: 'x', severity: 'urgent' }] }, as(rid)), /severity/);
  await core.call('review.submit', { verdict: 'changes', summary: 'Loop bound', findings }, as(rid)); await settle();
  assert.equal(row(id).state, 'working', 'back at work');
  assert.equal(row(id).review_state, 'changes');
  const mail = db.prepare("SELECT text FROM mail WHERE recipient = ? AND sender = 'hauptling' ORDER BY id DESC").get(id).text;
  assert.match(mail, /requested changes.*review show/s);
  const shown = await core.call('review.show', {}, as(id));
  assert.match(shown.text, /Off by one/);
  await assert.rejects(core.call('review.submit', { verdict: 'approve' }, as(rid)), /No review of .* is waiting/);
  const second = clones.commit(id);
  await core.call('report', { text: 'fixed' }, as(id)); await settle();
  await pass(await claim()); await settle();
  assert.equal(row(id).reviewer, rid, 'the same reviewer');
  assert.equal(row(rid).state, 'working');
  assert.equal(row(rid).session_id, null, 'in a fresh session');
  assert.ok(clones.log.some(([k, who, ref]) => k === 'checkout' && who === rid && ref === `hl/${id}`), 'its clone moves to the new head');
  assert.equal(clones.head(rid), second);
  await core.call('review.submit', { verdict: 'approve' }, as(rid)); await settle();
  assert.deepEqual(gh.log.filter(l => l[0] === 'merge'), [['merge', 5]]);
  assert.deepEqual(db.prepare('SELECT round, sha, verdict FROM reviews ORDER BY id').all().map(x => [x.round, x.sha, x.verdict]), [[1, first, 'changes'], [2, second, 'approve']]);
});

test('fix rounds used up: the task is held with [review-stuck] for the delegator, not merged and not reworked', async () => {
  const { clones, gh, core, d, row, as, claim, pass, kinds, spawnImpl } = await setup({ review: true, fixRounds: 1 });
  const id = await spawnImpl();
  await core.call('report', { text: 'done' }, as(id)); await settle();
  await pass(await claim()); await settle();
  const rid = row(id).reviewer;
  await core.call('review.submit', { verdict: 'changes', findings }, as(rid)); await settle();
  clones.commit(id);
  await core.call('report', { text: 'fixed' }, as(id)); await settle();
  await pass(await claim()); await settle();
  await core.call('review.submit', { verdict: 'changes', summary: 'still off', findings }, as(rid)); await settle();
  assert.equal(row(id).state, 'done', 'not sent back again');
  assert.equal(row(id).review_state, 'stuck');
  assert.ok(kinds().includes('review-stuck'));
  const ev = (await core.call('wait', { delegator: d, timeout: 1 })).events.find(e => e.kind === 'review-stuck');
  assert.match(ev.text, /after 1 fix round/);
  assert.equal(gh.log.filter(l => l[0] === 'merge').length, 0);
  // The delegator's own merge still works.
  await core.call('merge', { agent: id });
  assert.deepEqual(gh.log.filter(l => l[0] === 'merge'), [['merge', 5]]);
});

test('last review with only minor findings goes through the gate and records the merged findings quietly', async () => {
  const s = await setup({ review: true, fixRounds: 0, reviewOrder: 'before-gate' });
  const id = await s.spawnImpl();
  await s.core.call('report', { text: 'done' }, s.as(id)); await settle();
  await s.core.call('review.submit', { verdict: 'changes', findings: minor }, s.as(s.row(id).reviewer)); await settle();
  assert.equal(s.row(id).review_state, 'minor-settled');
  assert.ok(!s.kinds().includes('review-stuck'));
  assert.ok(!s.kinds().includes('review-stuck-merged'));
  assert.ok(!s.gh.log.some(([kind]) => kind === 'merge'));

  await s.pass(await s.claim()); await settle();
  assert.deepEqual(s.gh.log.filter(([kind]) => kind === 'merge'), [['merge', 5]]);
  const event = s.db.prepare("SELECT text, quiet FROM events WHERE kind = 'review-stuck-merged'").get();
  assert.equal(event.quiet, 1);
  assert.match(event.text, /src\/x\.mjs:8.*Rename the loop counter/);
});

test('reviewStuck ask leaves a minor-only review stuck', async () => {
  const s = await setup({ review: true, fixRounds: 0 });
  s.settings.set({ reviewStuck: 'ask' });
  const id = await s.spawnImpl();
  await s.core.call('report', { text: 'done' }, s.as(id)); await settle();
  await s.pass(await s.claim()); await settle();
  await s.core.call('review.submit', { verdict: 'changes', findings: minor }, s.as(s.row(id).reviewer)); await settle();
  assert.equal(s.row(id).review_state, 'stuck');
  assert.ok(s.kinds().includes('review-stuck'));
  assert.ok(!s.gh.log.some(([kind]) => kind === 'merge'));
});

for (const { name, automerge, auto, issues, moveHead, beforeGate, merges } of [
  { name: 'automatic', automerge: true, issues: minor, merges: true },
  { name: 'manual', automerge: false, issues: minor, merges: true },
  { name: 'rule', automerge: false, auto: true, issues: minor, merges: true },
  { name: 'blocking finding', automerge: true, issues: findings, merges: false },
  { name: 'different head', automerge: true, issues: minor, moveHead: true, merges: false },
  { name: 'no gate pass', automerge: true, issues: minor, beforeGate: true, merges: false },
]) {
  test(`partial report after review (${name})`, async () => {
    const s = await setup({ review: true, automerge, reviewOrder: beforeGate ? 'before-gate' : 'after-gate' });
    const id = await s.spawnImpl();
    await s.core.call('report', { text: 'done' }, s.as(id)); await settle();
    if (!beforeGate) { await s.pass(await s.claim()); await settle(); }
    await s.core.call('review.submit', { verdict: 'changes', findings: issues }, s.as(s.row(id).reviewer)); await settle();
    if (moveHead) s.clones.commit(id);
    await s.core.call('report', { text: 'The finding is still open', status: 'partial' }, s.as(id)); await settle();
    if (merges && !automerge) await s.core.call('merge', { agent: id, auto });
    if (merges) {
      assert.deepEqual(s.gh.log.filter(([kind]) => kind === 'merge'), [['merge', 5]]);
      assert.equal(s.row(id).report_status, 'done');
      assert.ok(s.kinds().includes('partial-merged'));
    } else {
      assert.equal(s.row(id).gate, 'partial');
      await assert.rejects(s.core.call('merge', { agent: id }), /reported partial work/);
      await assert.rejects(s.core.call('merge', { agent: id, auto: true }), /reported partial work/);
      assert.ok(!s.gh.log.some(([kind]) => kind === 'merge'));
    }
  });
}

// Review order (before-gate, parallel, after-gate): the decision table in landing.test.mjs.

test('review off: no reviewer; spawn --review reviews one task; turning review off releases a held report', async () => {
  const { gh, core, d, row, as, claim, pass, spawnImpl } = await setup({});
  const plain = await spawnImpl();
  await core.call('report', { text: 'done' }, as(plain)); await settle();
  await pass(await claim()); await settle();
  assert.equal(row(plain).reviewer, null);
  assert.equal(row(plain).state, 'merged');
  const asked = await spawnImpl({ review: true, reviewVendor: 'agy' });
  // Each task's work is a commit of its own: a pass on the same commit would be reused, with no job.
  await core.call('report', { text: 'done' }, as(asked)); await settle();
  await pass(await claim()); await settle();
  assert.equal(row(row(asked).reviewer).vendor, 'agy', '--review-vendor picks the reviewer');
  await core.call('delegator.set', { delegator: d, review: true });
  const held = await spawnImpl();
  await core.call('report', { text: 'done' }, as(held)); await settle();
  await pass(await claim()); await settle();
  assert.equal(row(held).state, 'done');
  await core.call('delegator.set', { delegator: d, review: false }); await settle();
  assert.equal(row(held).state, 'merged', 'released when review was turned off');
  assert.equal(row(asked).state, 'done', 'a task that asked for its own review still waits');
  assert.equal(gh.log.filter(l => l[0] === 'merge').length, 2);
  await assert.rejects(core.call('delegator.set', { delegator: d, reviewOrder: 'sometimes' }), /Review order must be/);
});

test('a killed reviewer is replaced; killing the implementer closes its reviewer', async () => {
  const { core, row, as, claim, pass, spawnImpl } = await setup();
  const id = await spawnImpl();
  await core.call('report', { text: 'done' }, as(id)); await settle();
  await pass(await claim()); await settle();
  const first = row(id).reviewer;
  await core.call('kill', { agent: first }); await settle();
  const second = row(id).reviewer;
  assert.ok(second && second !== first, 'a new reviewer takes the round');
  assert.equal(row(id).review_state, 'reviewing');
  await core.call('kill', { agent: id }); await settle();
  assert.equal(row(second).state, 'closed');
});

test('a quota-blocked reviewer is replaced on another vendor even when pinned', async () => {
  const { core, row, as, claim, pass, spawnImpl, host, db } = await setup();
  const id = await spawnImpl({ review: true, reviewVendor: 'agy', reviewModel: 'claude-opus-5-5-medium' });
  await core.call('report', { text: 'done' }, as(id)); await settle();
  await pass(await claim()); await settle();
  const first = row(id).reviewer;
  assert.equal(row(first).vendor, 'agy');
  assert.equal(row(first).state, 'working');
  host.state[first] = readFileSync(new URL('./fixtures/screens/agy-third-party-limit.txt', import.meta.url), 'utf8');
  await core.watch(Date.now() + 3 * 60e3);
  await settle();
  const next = row(row(id).reviewer);
  assert.equal(row(first).state, 'killed');
  assert.equal(row(id).review_state, 'reviewing');
  assert.notEqual(next.vendor, 'agy');
  assert.equal(next.state, 'working');
  assert.equal(db.prepare("SELECT count(*) n FROM events WHERE agent = ? AND kind = 'stuck'").get(first).n, 0);
});

test('same vendor when no other is enabled: a different model at the same or a higher tier, said in the event', async () => {
  const { core, row, as, claim, pass, spawnImpl, db } = await setup({ review: true }, { vendors: { codex: { enabled: false }, agy: { enabled: false } } });
  const id = await spawnImpl();
  await core.call('report', { text: 'done' }, as(id)); await settle();
  await pass(await claim()); await settle();
  const r = row(row(id).reviewer);
  assert.equal(r.vendor, 'claude');
  assert.notEqual(r.model, row(id).model);
  const tiers = Object.fromEntries(loadModels(join(tmpdir(), 'none.json')).vendors.claude.models.map(m => [m.id, m.tier]));
  assert.ok(tiers[r.model] >= tiers[row(id).model], 'same or higher tier');
  assert.match(db.prepare("SELECT text FROM events WHERE kind = 'review-requested'").get().text, /same vendor: no other has headroom/);
});

test('review facts flag explicit per-path test requests when no test file changed', async (t) => {
  const request = 'Add acceptance tests for both the fix-up and hand-off paths.';
  for (const { name, instructions, testChanged, flagged } of [
    { name: 'existing suite requested only', instructions: 'Run the existing tests for both paths.' },
    { name: 'test file changed', instructions: request, testChanged: true },
    { name: 'tests requested and absent', instructions: request, flagged: true },
    { name: 'delegator skill wording', instructions: '- Add an acceptance test for each path.', flagged: true },
  ]) {
    await t.test(name, async () => {
      const { core, row, as, claim, pass, spawnImpl, clones } = await setup();
      const id = await spawnImpl({ brief: `# Review handling\n${instructions}` });
      clones.started(id);
      const changes = { 'src/review.mjs': 'export const changed = true;\n' };
      if (testChanged) changes['test/review.test.mjs'] = 'test("fix-up", () => {});\n';
      clones.commit(id, changes);
      await core.call('report', { text: 'done' }, as(id)); await settle();
      await pass(await claim()); await settle();
      const rid = row(id).reviewer;
      const { text } = await core.call('review.facts', { timeout: 2 }, as(rid));
      assert.match(text, /## Acceptance coverage/);
      const warning = /The brief requests tests for each path\. No changed file matches/;
      assert.equal(warning.test(text), Boolean(flagged), text);
    });
  }
});

test('review pre-pass: facts for the head (repo commands, debug leftovers, CodeGraph) are computed once, served to the reviewer and posted on the PR', async () => {
  const { host, clones, gh, core, row, as, claim, pass, spawnImpl } = await setup();
  host.state.config = { lint: ['npm', 'run', 'lint'], typecheck: ['tsc', '--noEmit'], codegraph: false };
  const run = host.run.bind(host);
  host.run = async (user, argv, opts) => {
    if (argv[0] === 'cat' && argv[1].endsWith('hauptling.json')) return { stdout: JSON.stringify(host.state.config) };
    return run(user, argv, opts);
  };
  const execs = [];
  host.workerExec = async (id, argv) => {
    execs.push(argv.join(' '));
    if (argv[0] === 'tsc') { const e = new Error('docker exec: exit 2'); e.stdout = 'src/x.mjs(3,1): error TS2304: Cannot find name y'; throw e; }
    return { stdout: 'lint clean\n', stderr: '' };
  };
  const id = await spawnImpl();
  clones.started(id);
  clones.commit(id, { 'src/x.mjs': '  console.log("here");\n  const y = 1;\n', 'test/x.test.mjs': 'test.only("a", () => {});\n' });
  await core.call('report', { text: 'done' }, as(id)); await settle();
  await pass(await claim()); await settle();
  const rid = row(id).reviewer;
  await core.call('hook', { vendor: 'codex', event: 'SessionStart', sessionId: 's1' }, as(rid));
  const { text } = await core.call('review.facts', { timeout: 2 }, as(rid));
  assert.match(text, /## lint: passed\nlint clean/);
  assert.match(text, /## typecheck: failed\n[\s\S]*TS2304/);
  assert.match(text, /src\/x\.mjs: console\.log/);
  assert.match(text, /test\/x\.test\.mjs: \.only/);
  assert.doesNotMatch(text, /const y = 1/);
  assert.doesNotMatch(text, /CodeGraph/, 'codegraph off for this repo');
  const n = execs.length;
  await core.call('review.facts', {}, as(rid));
  assert.equal(execs.length, n, 'once per head');
  await settle();
  assert.ok(gh.log.some(l => l[0] === 'comment' && /Pre-review facts/.test(l[2])));
  await assert.rejects(core.call('review.facts', {}, as(id)), /Only reviewers/);
});

/** The reviewer a task spawned with `extra` gets, once its gate passed. */
async function reviewerFor(extra, overrides = null) {
  const t = await setup({ review: true }, overrides);
  const id = await t.spawnImpl({ allowTier: true, vendor: 'claude', model: 'haiku-5-5', ...extra });
  await t.core.call('report', { text: 'done' }, t.as(id)); await settle();
  await t.pass(await t.claim()); await settle();
  const r = t.row(t.row(id).reviewer);
  return [r.vendor, r.model];
}

test('reviewer tier follows the implementer: floor tier 2 under best, lowest price within the tier', async () => {
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5' }), ['codex', 'gpt-6.2-sol'], 'tier 1 implementer → tier 2');
  assert.deepEqual(await reviewerFor({ model: 'sonnet-5-5' }), ['codex', 'gpt-6.2-sol']);
  assert.deepEqual(await reviewerFor({ model: 'opus-5-5' }), ['codex', 'gpt-6.2-astra'], 'tier 3 → tier 3');
  const noCodex = { vendors: { codex: { enabled: false } } };
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5' }, noCodex), ['agy', 'claude-sonnet-5-5-medium'], 'cheapest tier 2 model, not the first listed');
  const alone = { vendors: { codex: { enabled: false }, agy: { enabled: false } } };
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5' }, alone), ['claude', 'sonnet-5-5'], 'same vendor: tier 2 too');
  assert.deepEqual(await reviewerFor({ model: 'opus-5-5' }, alone), ['claude', 'fable-5-2'], 'a different model of tier 3');
});

test('cheap prefer: a tier-2 implementer gets a tier-1 reviewer', async () => {
  assert.deepEqual(await reviewerFor({ model: 'sonnet-5-5' }, { prefer: 'cheap' }), ['codex', 'gpt-6-luna'], 'tier 2 implementer → tier 1 when prefer=cheap');
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5' }, { prefer: 'cheap' }), ['codex', 'gpt-6-luna'], 'tier 1 implementer → tier 1 when prefer=cheap');
});

test('balanced prefer: a tier-2 implementer gets a tier-2 reviewer', async () => {
  assert.deepEqual(await reviewerFor({ model: 'sonnet-5-5' }, { prefer: 'balanced' }), ['codex', 'gpt-6.2-sol'], 'tier 2 implementer → tier 2 when prefer=balanced');
});

test('reviewer selection skips lower vendor caps and clamps when every cap is lower', async () => {
  const caps = { claude: 'cheap', codex: 'cheap', agy: 'balanced' };
  assert.deepEqual(await reviewerFor({ model: 'opus-5-5' }, { vendorPrefer: caps }), ['agy', 'claude-sonnet-5-5-medium']);
});

test('prefer cap: no reviewer exceeds the prefer tier', async () => {
  assert.deepEqual(await reviewerFor({ model: 'opus-5-5' }, { prefer: 'cheap' }), ['codex', 'gpt-6-luna'], 'tier 3 implementer → tier 1 when prefer=cheap');
  assert.deepEqual(await reviewerFor({ model: 'opus-5-5' }, { prefer: 'balanced' }), ['codex', 'gpt-6.2-sol'], 'tier 3 implementer → tier 2 when prefer=balanced');
});

test('agy usage readings under prefer=cheap: the agy reviewer is gemini-3.8-flash-medium', async () => {
  const onlyAgy = { vendors: { claude: { enabled: false }, codex: { enabled: false } }, prefer: 'cheap' };
  const t = await setup({ review: true }, onlyAgy);
  t.db.prepare("INSERT INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES ('hl-w1', 'agy', '5h', 40, ?, ?)")
    .run(new Date(Date.now() + 3600e3).toISOString(), new Date().toISOString());
  const id = await t.spawnImpl({ allowTier: true, vendor: 'agy', model: 'gemini-4-neon-high' });
  await t.core.call('report', { text: 'done' }, t.as(id)); await settle();
  await t.pass(await t.claim()); await settle();
  const r = t.row(t.row(id).reviewer);
  assert.deepEqual([r.vendor, r.model], ['agy', 'gemini-3.8-flash-medium'], 'agy tier 3 → agy tier 1 with readings present');
});

test('floor: prefer=cheap allows tier-1 reviewer for tier-1 implementer', async () => {
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5' }, { prefer: 'cheap' }), ['codex', 'gpt-6-luna'], 'tier 1 → tier 1 (cheap)');
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5' }, { prefer: 'balanced' }), ['codex', 'gpt-6.2-sol'], 'tier 1 → tier 2 (balanced)');
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5' }, { prefer: 'best' }), ['codex', 'gpt-6.2-sol'], 'tier 1 → tier 2 (best)');
});

test('agy vendor respects tier rules', async () => {
  const onlyAgy = { vendors: { claude: { enabled: false }, codex: { enabled: false } } };
  // agy has claude-sonnet-5-5-medium (tier 2, $12) cheaper than gemini-4-neon-medium (tier 2, $18)
  assert.deepEqual(await reviewerFor({ vendor: 'agy', model: 'gemini-4-neon-medium' }, onlyAgy), ['agy', 'claude-sonnet-5-5-medium'], 'agy tier 2 → agy cheapest tier 2 when prefer=best');
  assert.deepEqual(await reviewerFor({ vendor: 'agy', model: 'gemini-4-neon-medium' }, { ...onlyAgy, prefer: 'balanced' }), ['agy', 'claude-sonnet-5-5-medium'], 'agy tier 2 → agy cheapest tier 2 when prefer=balanced');
  assert.deepEqual(await reviewerFor({ vendor: 'agy', model: 'gemini-4-neon-high' }, { ...onlyAgy, prefer: 'cheap' }), ['agy', 'gemini-3.8-flash-medium'], 'agy tier 3 → agy tier 1 when prefer=cheap');
});

test('same-vendor fallback respects prefer cap', async () => {
  // When only claude is available, fallback should respect prefer cap
  const onlyClaude = { vendors: { codex: { enabled: false }, agy: { enabled: false } } };
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5' }, onlyClaude), ['claude', 'sonnet-5-5'], 'tier 1 → tier 2 same vendor (best)');
  assert.deepEqual(await reviewerFor({ model: 'opus-5-5' }, { ...onlyClaude, prefer: 'cheap' }), ['claude', 'haiku-5-5'], 'tier 3 → tier 1 same vendor when prefer=cheap');
  assert.deepEqual(await reviewerFor({ model: 'sonnet-5-5' }, { ...onlyClaude, prefer: 'cheap' }), ['claude', 'haiku-5-5'], 'tier 2 → tier 1 same vendor when prefer=cheap');
});

test('vendor with no models at prefer tier falls back gracefully', async () => {
  // Claude with only tier-2+ models, prefer=cheap (cap=1), and no other vendor enabled.
  const noTier1Claude = {
    vendors: {
      claude: { models: [{ id: 'sonnet-5-5', tier: 2, usd_in: 2, usd_out: 10 }, { id: 'opus-5-5', tier: 3, usd_in: 4, usd_out: 20 }] }
    },
    prefer: 'cheap',
  };
  const onlyClaude = { vendors: { ...noTier1Claude.vendors, codex: { enabled: false }, agy: { enabled: false } }, prefer: 'cheap' };
  // Nothing under the cap in claude and no other vendor: the lowest-tier model, never opus (tier 3) over the cap.
  assert.deepEqual(await reviewerFor({ vendor: 'claude', model: 'sonnet-5-5' }, onlyClaude), ['claude', 'sonnet-5-5'], 'no tier-1: lowest tier, not above the cap');
});

test('--review-vendor and --review-model override the tier rule', async () => {
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5', reviewModel: 'gpt-6.2-astra' }), ['codex', 'gpt-6.2-astra']);
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5', reviewVendor: 'codex', reviewModel: 'gpt-6-luna' }), ['codex', 'gpt-6-luna']);
  assert.deepEqual(await reviewerFor({ model: 'opus-5-5', reviewVendor: 'claude' }), ['claude', 'opus-5-5'], 'a vendor alone still follows the tier');
});

test('concise findings: at most 8, text ≤200, severity blocking|minor; {still} repeats the last verdict and the event counts it', async () => {
  const { db, core, row, as, claim, pass, spawnImpl, clones, d } = await setup();
  const id = await spawnImpl();
  await core.call('report', { text: 'done' }, as(id)); await settle();
  await pass(await claim()); await settle();
  const rid = row(id).reviewer;
  const nine = Array.from({ length: 9 }, (_, i) => ({ text: `finding ${i}`, severity: 'minor' }));
  await assert.rejects(core.call('review.submit', { verdict: 'changes', findings: nine }, as(rid)), /At most 8/);
  await assert.rejects(core.call('review.submit', { verdict: 'changes', findings: [{ text: 'x'.repeat(201), severity: 'blocking' }] }, as(rid)), /over 200/);
  await assert.rejects(core.call('review.submit', { verdict: 'changes', findings: [{ text: 'x', severity: 'high' }] }, as(rid)), /blocking or minor/);
  await assert.rejects(core.call('review.submit', { verdict: 'changes', findings: [{ still: 1 }] }, as(rid)), /there is none yet/, 'no earlier verdict to repeat');
  await core.call('review.submit', { verdict: 'changes', findings: [{ file: 'src/x.mjs', line: 3, severity: 'blocking', text: 'Off by one in the loop bound' }, { file: 'b.mjs', severity: 'minor', text: 'rename x' }] }, as(rid)); await settle();
  assert.match(db.prepare("SELECT text FROM events WHERE kind = 'review-changes' ORDER BY id DESC").get().text, /1 blocking, 1 minor: Off by one in the loop bound/);
  clones.commit(id);
  await core.call('report', { text: 'fixed the bound' }, as(id)); await settle();
  await pass(await claim()); await settle();
  await assert.rejects(core.call('review.submit', { verdict: 'changes', findings: [{ still: 3 }] }, as(rid)), /"still" must be the number of a finding in the last verdict \(1–2\)/);
  await core.call('review.submit', { verdict: 'changes', findings: [{ still: 1, text: 'now bounded to 10' }, { file: 'c.mjs', severity: 'minor', text: 'new nit' }] }, as(rid)); await settle();
  const stored = JSON.parse(db.prepare('SELECT findings FROM reviews WHERE agent = ? AND round = 2').get(id).findings);
  assert.deepEqual(stored[0], { file: 'src/x.mjs', line: 3, severity: 'blocking', text: 'Off by one in the loop bound', still: 1, note: 'now bounded to 10' });
  assert.equal(stored[1].still, undefined);
  assert.match(db.prepare("SELECT text FROM events WHERE kind = 'review-changes' ORDER BY id DESC").get().text, /0 blocking, 1 minor, 1 still open: Off by one in the loop bound/);
  const shown = await core.call('review.show', {}, as(id));
  assert.match(shown.text, /still open from #1.*Off by one in the loop bound Now: now bounded to 10/s);
});

// ---------- PRD "Decision models for agent-to-agent traffic", item 2: repeated findings ----------

/** `local.decide` for finding-match: one scripted answer per call; `sure` makes the question calibrated. */
function fakeFindingLocal(db, answers, { sure = false } = {}) {
  const asked = [];
  return {
    asked,
    list: () => ({ endpoints: [] }),
    workerReady: () => ({ reason: 'no endpoint' }),
    async decide({ state, questions, subject, agent }) {
      const out = {};
      for (const [name, q] of Object.entries(questions)) {
        const id = typeof q === 'string' ? q : q.id;
        if (id !== 'finding-match') { out[name] = { fallback: 'down' }; continue; }
        asked.push(state);
        const answer = answers.shift();
        const call = D.logCall(db, { question: id, version: 1, type: 'choice', model: 'kev', p: 0.95, answer, subject, agent, at: new Date().toISOString() });
        out[name] = { type: 'choice', answer, p: 0.95, id: call, model: 'kev', advisory: !sure, threshold: 0.8, sure };
      }
      return out;
    },
  };
}

/** Calibrated: 30 labelled answers of finding-match, so its use waits for the answer and acts on a sure one. */
function calibrateFindings(db) {
  for (let i = 0; i < D.ADVISORY_UNDER; i++) {
    D.labelDecision(db, D.logCall(db, { question: 'finding-match', version: 1, type: 'choice', model: 'kev', p: 0.99, answer: 'new', subject: 'seed', at: '2026-11-01T00:00:00.000Z' }), 'new');
  }
}

/** The implementer commits a fix and reports; its reviewer is then judged again (a new round). */
async function nextRound(s, id, text) {
  s.clones.commit(id);
  await s.core.call('report', { text }, s.as(id)); await settle();
  await s.pass(await s.claim()); await settle();
}

test('repeated findings, advisory: the match is asked and logged, and the verdict goes as sent', async () => {
  const s = await setup({ review: true }, null, db => fakeFindingLocal(db, ['f1']));
  const id = await s.spawnImpl();
  await s.core.call('report', { text: 'done' }, s.as(id)); await settle();
  await s.pass(await s.claim()); await settle();
  const rid = s.row(id).reviewer;
  await s.core.call('review.submit', { verdict: 'changes', findings: [{ file: 'src/x.mjs', line: 3, severity: 'blocking', text: 'Off by one in the loop bound' }] }, s.as(rid)); await settle();
  assert.equal(s.local.asked.length, 0, 'the first round has nothing to repeat');
  await nextRound(s, id, 'fixed the bound');
  await s.core.call('review.submit', { verdict: 'changes', findings: [{ file: 'src/x.mjs', line: 3, severity: 'blocking', text: 'Loop still runs one past the end' }] }, s.as(rid)); await settle();
  assert.equal(s.local.asked.length, 1, 'the round-2 finding is asked once');
  assert.match(s.local.asked[0], /Finding: Loop still runs one past the end/);
  const stored = JSON.parse(s.db.prepare('SELECT findings FROM reviews WHERE agent = ? AND round = 2').get(id).findings);
  assert.equal(stored[0].still, undefined, 'advisory: not recorded as still');
  assert.equal(stored[0].text, 'Loop still runs one past the end');
  assert.ok(s.db.prepare("SELECT value FROM kv WHERE key = ?").get(`finding-call:${id}:2:1`), 'its answer is kept for the label');
});

test('repeated findings, calibrated: a sure match is recorded as still (matched by kev) and the next verdict labels it', async () => {
  const s = await setup({ review: true }, null, db => fakeFindingLocal(db, ['f1', 'new'], { sure: true }));
  calibrateFindings(s.db);
  const id = await s.spawnImpl();
  await s.core.call('report', { text: 'done' }, s.as(id)); await settle();
  await s.pass(await s.claim()); await settle();
  const rid = s.row(id).reviewer;
  await s.core.call('review.submit', { verdict: 'changes', findings: [{ file: 'src/x.mjs', line: 3, severity: 'blocking', text: 'Off by one in the loop bound' }] }, s.as(rid)); await settle();
  await nextRound(s, id, 'fixed the bound');
  const changes = { verdict: 'changes', findings: [
    { file: 'src/x.mjs', line: 3, severity: 'blocking', text: 'The loop bound is still off' },
    { file: 'b.mjs', severity: 'minor', text: 'Rename the helper' },
  ] };
  await s.core.call('review.submit', changes, s.as(rid)); await settle();
  const retry = await s.core.call('review.submit', changes, s.as(rid));
  assert.match(retry.note, /^Already recorded/);
  assert.equal(s.local.asked.length, 2, 'the retry does not ask the matcher again');
  const stored = JSON.parse(s.db.prepare('SELECT findings FROM reviews WHERE agent = ? AND round = 2').get(id).findings);
  assert.deepEqual(stored[0], { file: 'src/x.mjs', line: 3, severity: 'blocking', text: 'Off by one in the loop bound', still: 1, matchedBy: 'decision' });
  assert.equal(stored[1].still, undefined, 'a "new" answer records the finding as it is');
  assert.equal(stored[1].matchedBy, undefined);
  assert.match(s.db.prepare("SELECT text FROM events WHERE kind = 'review-changes' ORDER BY id DESC").get().text, /0 blocking, 1 minor, 1 still open/);
  const shown = await s.core.call('review.show', {}, s.as(id));
  assert.match(shown.text, /still open from #1, matched by kev\)/);
  const call = JSON.parse(s.db.prepare("SELECT value FROM kv WHERE key = ?").get(`finding-call:${id}:2:1`).value);
  assert.equal(call.pick, 1);
  await nextRound(s, id, 'fixed it too');
  await s.core.call('review.submit', { verdict: 'changes', findings: [{ still: 1 }] }, s.as(rid)); await settle();
  assert.equal(s.db.prepare('SELECT truth FROM decision_calls WHERE id = ?').get(call.call).truth, 'f1', 'the next verdict repeats it: the match is labelled right');
});

// Reviewer fix-ups (PRD "Small fixes from 2026-12-03"): a reviewer pushes a small fix and approves with fix-ups.
test('review fix-up: the reviewer pushes a small fix and approves; the merge waits for the gate on the new head', async () => {
  const { clones, gh, core, row, as, claim, pass, kinds, spawnImpl } = await setup();
  const id = await spawnImpl();
  await core.call('report', { text: 'done' }, as(id)); await settle();
  await pass(await claim()); await settle();
  const rid = row(id).reviewer;
  await assert.rejects(core.call('review.fixup', { summary: 'x' }, as(id)), /Only a reviewer may fix up/);
  const file = clones.git(rid, 'ls-files').split('\n')[0];
  clones.commit(rid, { [file]: 'fixed\n' }, 'Fix the typo');
  await core.call('review.fixup', { summary: 'Fixed the typo in the loop bound' }, as(rid)); await settle();
  assert.equal(row(id).review_state, 'approved');
  assert.equal(row(id).sha, clones.head(rid), 'the implementer\'s head is the fix-up');
  assert.equal(clones.tip(`hl/${id}`), row(id).sha, 'pushed to the implementer\'s branch');
  assert.ok(kinds().includes('review-fixup'));
  assert.equal(gh.log.filter(l => l[0] === 'merge').length, 0, 'the merge waits for the gate on the new head');
  await pass(await claim()); await settle();
  assert.deepEqual(gh.log.filter(l => l[0] === 'merge'), [['merge', 5]]);
  assert.match(gh.log.find(l => l[0] === 'comment' && /fix-up/.test(l[2]))[2], /Fixed the typo/);
});

test('review fix-up limits: more than 3 files, a new file, more than 30 lines or no commit is refused; the reviewer undoes it and goes on', async () => {
  const { clones, core, row, as, claim, pass, spawnImpl } = await setup();
  const id = await spawnImpl();
  clones.commit(id, { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n', 'd.txt': 'd\n' }, 'four files');
  await core.call('report', { text: 'done' }, as(id)); await settle();
  await pass(await claim()); await settle();
  const rid = row(id).reviewer;
  const prev = row(id).review_sha;
  const undo = () => clones.git(rid, 'reset', '--hard', prev);
  await assert.rejects(core.call('review.fixup', { summary: 'nothing' }, as(rid)), /needs a commit/);
  clones.commit(rid, { 'a.txt': 'A\n', 'b.txt': 'B\n', 'c.txt': 'C\n', 'd.txt': 'D\n' }, 'four');
  await assert.rejects(core.call('review.fixup', { summary: 'x' }, as(rid)), /at most 3 files \(this one changes 4\)/);
  undo();
  clones.commit(rid, { 'new/file.txt': 'new\n' }, 'new file');
  await assert.rejects(core.call('review.fixup', { summary: 'x' }, as(rid)), /must not add files \(found: new\/file.txt\)/);
  undo();
  clones.commit(rid, { 'a.txt': Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') + '\n' }, 'rewrite');
  await assert.rejects(core.call('review.fixup', { summary: 'big' }, as(rid)), /at most 30 lines \(this one changes 41\)/);
  assert.equal(row(id).review_state, 'reviewing');
  assert.equal(row(id).sha, prev, 'nothing recorded');
  assert.equal(clones.tip(`hl/${id}`), prev, 'nothing pushed');
  undo();
  clones.commit(rid, { 'a.txt': 'A\n' }, 'small');
  await core.call('review.fixup', { summary: 'small fix' }, as(rid)); await settle();
  assert.equal(row(id).review_state, 'approved');
});
