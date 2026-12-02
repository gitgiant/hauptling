import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

/** Adversarial review (PRD "Software Factory", part 1) on fakes like test/core.test.mjs's. */
function fakeHost() {
  const calls = [];
  const typed = [];
  const state = { dirty: '', ahead: '1', head: 'aaaa1111' };
  return {
    calls, typed, state, workRoot: '/hl/work',
    async run(user, argv, opts = {}) {
      calls.push([user, ...argv]);
      const g = argv[0] === 'git' ? argv.slice(3) : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'rev-parse') return { stdout: `${state.head}\n` };
      if (g?.[0] === 'status') return { stdout: state.dirty };
      if (g?.[0] === 'rev-list') return { stdout: `${state.ahead}\n` };
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker({ slot, id, dir, argv, env }) { calls.push(['tmux', slot, id, dir, argv, env]); },
    async tmuxType(user, session, text) { typed.push([session, text]); },
    async stopWorker(user, session) { calls.push(['kill', session]); },
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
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

const settle = () => new Promise(r => setTimeout(r, 20));

/** `overrides`: a models.json override of the test's own (never the user's ~/.hauptling/models.json). */
async function setup(review = { review: true }, overrides = null) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub();
  let file = join(tmpdir(), 'none.json');
  if (overrides) { file = join(mkdtempSync(join(tmpdir(), 'hl-review-')), 'models.json'); writeFileSync(file, JSON.stringify(overrides)); }
  const core = createCore({ db, host, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => false, models: () => loadModels(file), saveVendor: () => { throw new Error('tests never write models.json'); }, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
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
  return { db, host, gh, core, d, row, as, claim, pass, kinds, spawnImpl };
}

const findings = [{ file: 'src/x.mjs', line: 3, severity: 'high', text: 'Off by one in the loop bound' }];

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
  const { db, host, gh, core, row, as, claim, pass, spawnImpl } = await setup();
  const id = await spawnImpl();
  await core.call('report', { text: 'done' }, as(id)); await settle();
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
  host.state.head = 'bbbb2222';
  await core.call('report', { text: 'fixed' }, as(id)); await settle();
  await pass(await claim()); await settle();
  assert.equal(row(id).reviewer, rid, 'the same reviewer');
  assert.equal(row(rid).state, 'working');
  assert.ok(host.calls.some(c => c.includes('checkout') && c.includes(`origin/hl/${id}`) && c.includes(row(rid).dir)), 'its clone moves to the new head');
  assert.match(db.prepare('SELECT text FROM mail WHERE recipient = ? ORDER BY id DESC').get(rid).text, /Review round 2/);
  await core.call('review.submit', { verdict: 'approve' }, as(rid)); await settle();
  assert.deepEqual(gh.log.filter(l => l[0] === 'merge'), [['merge', 5]]);
  assert.deepEqual(db.prepare('SELECT round, sha, verdict FROM reviews ORDER BY id').all().map(x => [x.round, x.sha, x.verdict]), [[1, 'aaaa1111', 'changes'], [2, 'bbbb2222', 'approve']]);
});

test('fix rounds used up: the task is held with [review-stuck] for the delegator, not merged and not reworked', async () => {
  const { host, gh, core, d, row, as, claim, pass, kinds, spawnImpl } = await setup({ review: true, fixRounds: 1 });
  const id = await spawnImpl();
  await core.call('report', { text: 'done' }, as(id)); await settle();
  await pass(await claim()); await settle();
  const rid = row(id).reviewer;
  await core.call('review.submit', { verdict: 'changes', findings }, as(rid)); await settle();
  host.state.head = 'bbbb2222';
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

test('review before the gate: no gate job until the approval; then the gate runs and merges', async () => {
  const { db, gh, core, row, as, claim, pass, spawnImpl } = await setup({ review: true, reviewOrder: 'before-gate' });
  const id = await spawnImpl();
  await core.call('report', { text: 'done' }, as(id)); await settle();
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tests WHERE agent = ?").get(id).n, 0, 'the gate waits for the review');
  assert.ok(gh.log.some(l => l[0] === 'create'), 'the PR exists for the review comment');
  await core.call('review.submit', { verdict: 'approve' }, as(row(id).reviewer)); await settle();
  await pass(await claim()); await settle();
  assert.deepEqual(gh.log.filter(l => l[0] === 'merge'), [['merge', 5]]);
});

test('review in parallel: gate and reviewer start together; the merge waits for both', async () => {
  const { gh, core, row, as, claim, pass, spawnImpl } = await setup({ review: true, reviewOrder: 'parallel' });
  const id = await spawnImpl();
  await core.call('report', { text: 'done' }, as(id)); await settle();
  const rid = row(id).reviewer;
  assert.ok(rid, 'the reviewer starts at the report');
  const job = await claim();
  assert.ok(job, 'and the gate too');
  await core.call('review.submit', { verdict: 'approve' }, as(rid)); await settle();
  assert.equal(gh.log.filter(l => l[0] === 'merge').length, 0, 'the gate is still running');
  await pass(job); await settle();
  assert.deepEqual(gh.log.filter(l => l[0] === 'merge'), [['merge', 5]]);
});

test('review off: no reviewer; spawn --review reviews one task; turning review off releases a held report', async () => {
  const { host, gh, core, d, row, as, claim, pass, spawnImpl } = await setup({});
  const plain = await spawnImpl();
  await core.call('report', { text: 'done' }, as(plain)); await settle();
  await pass(await claim()); await settle();
  assert.equal(row(plain).reviewer, null);
  assert.equal(row(plain).state, 'merged');
  const asked = await spawnImpl({ review: true, reviewVendor: 'agy' });
  host.state.head = 'bbbb2222'; // a commit of its own: a pass on the same commit would be reused, with no job
  await core.call('report', { text: 'done' }, as(asked)); await settle();
  await pass(await claim()); await settle();
  assert.equal(row(row(asked).reviewer).vendor, 'agy', '--review-vendor picks the reviewer');
  await core.call('delegator.set', { delegator: d, review: true });
  const held = await spawnImpl();
  host.state.head = 'cccc3333';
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

test('review pre-pass: facts for the head (repo commands, debug leftovers, CodeGraph) are computed once, served to the reviewer and posted on the PR', async () => {
  const { host, gh, core, row, as, claim, pass, spawnImpl } = await setup();
  host.state.config = { lint: ['npm', 'run', 'lint'], typecheck: ['tsc', '--noEmit'], codegraph: false };
  const run = host.run.bind(host);
  host.run = async (user, argv, opts) => {
    if (argv[0] === 'cat' && argv[1].endsWith('hauptling.json')) return { stdout: JSON.stringify(host.state.config) };
    const g = argv[0] === 'git' ? argv.slice(3) : null;
    if (g?.[0] === 'diff' && g[1] === '-U0') return { stdout: '+++ b/src/x.mjs\n+  console.log("here");\n+  const y = 1;\n+++ b/test/x.test.mjs\n+test.only("a", () => {});\n' };
    if (g?.[0] === 'diff' && g[1] === '--name-only') return { stdout: 'src/x.mjs\ntest/x.test.mjs\n' };
    return run(user, argv, opts);
  };
  const execs = [];
  host.workerExec = async (id, argv) => {
    execs.push(argv.join(' '));
    if (argv[0] === 'tsc') { const e = new Error('docker exec: exit 2'); e.stdout = 'src/x.mjs(3,1): error TS2304: Cannot find name y'; throw e; }
    return { stdout: 'lint clean\n', stderr: '' };
  };
  const id = await spawnImpl();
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
  const id = await t.spawnImpl({ allowTier: true, ...extra });
  await t.core.call('report', { text: 'done' }, t.as(id)); await settle();
  await t.pass(await t.claim()); await settle();
  const r = t.row(t.row(id).reviewer);
  return [r.vendor, r.model];
}

test('reviewer tier follows the implementer, at least tier 2, at the lowest price within it', async () => {
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5' }), ['codex', 'gpt-6.2-sol'], 'tier 1 implementer → tier 2');
  assert.deepEqual(await reviewerFor({ model: 'sonnet-5-5' }), ['codex', 'gpt-6.2-sol']);
  assert.deepEqual(await reviewerFor({ model: 'opus-5-5' }), ['codex', 'gpt-6.2-astra'], 'tier 3 → tier 3');
  const noCodex = { vendors: { codex: { enabled: false } } };
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5' }, noCodex), ['agy', 'claude-sonnet-5-5-medium'], 'cheapest tier 2 model, not the first listed');
  const alone = { vendors: { codex: { enabled: false }, agy: { enabled: false } } };
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5' }, alone), ['claude', 'sonnet-5-5'], 'same vendor: tier 2 too');
  assert.deepEqual(await reviewerFor({ model: 'opus-5-5' }, alone), ['claude', 'fable-5-2'], 'a different model of tier 3');
});

test('--review-vendor and --review-model override the tier rule', async () => {
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5', reviewModel: 'gpt-6.2-astra' }), ['codex', 'gpt-6.2-astra']);
  assert.deepEqual(await reviewerFor({ model: 'haiku-5-5', reviewVendor: 'codex', reviewModel: 'gpt-6-luna' }), ['codex', 'gpt-6-luna']);
  assert.deepEqual(await reviewerFor({ model: 'opus-5-5', reviewVendor: 'claude' }), ['claude', 'opus-5-5'], 'a vendor alone still follows the tier');
});
