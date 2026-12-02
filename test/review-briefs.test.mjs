import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { diffBlock, diffStat, BATCH_RULES } from '../src/reviewbrief.mjs';
import { liveTranscriptFile } from '../src/improve.mjs';

// Leaner reviewers (PRD "Fewer, smaller turns" items 1–4): the brief carries the diff and the facts, each round's
// file the diff since the last verdict, and a turn budget mails the reviewer once per round.

const fileDiff = (name, hunks) => [`diff --git a/${name} b/${name}`, 'index 1..2 100644', `--- a/${name}`, `+++ b/${name}`,
  ...hunks.flatMap((n, i) => [`@@ -${i * 100},1 +${i * 100},${n} @@`, ...Array.from({ length: n }, (_, k) => `+line ${name} ${i} ${k} ${'x'.repeat(40)}`)])].join('\n');

test('diffBlock: a diff under the cap goes in whole, fenced', () => {
  const d = fileDiff('src/a.mjs', [2]);
  const out = diffBlock(d, { cap: 10000, more: '`git diff X -- <file>`' });
  assert.match(out, /^```diff\ndiff --git a\/src\/a\.mjs/);
  assert.ok(out.includes('+line src/a.mjs 0 1'));
  assert.equal(diffBlock('', { more: 'x' }), 'The diff is empty.');
  assert.match(diffBlock('```\n' + d, { cap: 10000, more: 'x' }), /^````diff/, 'a longer fence than any backtick run in the diff');
});

test('diffBlock over the cap: the stat, the largest hunks that fit, what is left out and how to read it', () => {
  const d = [fileDiff('src/big.mjs', [200, 5]), fileDiff('src/mid.mjs', [60]), fileDiff('src/tiny.mjs', [1])].join('\n');
  const out = diffBlock(d, { cap: 8000, more: '`git diff origin/main...HEAD -- <file>`' });
  assert.ok(out.length < 8000 + 500, `capped (${out.length})`);
  assert.match(out, /over this brief's cap of 8000/);
  assert.match(out, /src\/big\.mjs\s+\| \+205 -0/, 'the stat');
  assert.match(out, /3 files changed, \+266 -0/);
  assert.match(out, /Read the rest with `git diff origin\/main\.\.\.HEAD -- <file>`/);
  assert.ok(out.includes('+line src/mid.mjs 0 59'), 'the largest hunk that fits is shown');
  assert.match(out, /Shown in part: src\/big\.mjs|Not shown: src\/big\.mjs/);
  assert.equal(diffStat(fileDiff('a', [3])).split('\n').at(-1), ' 1 file changed, +3 -0');
});

function fakeHost({ launch = true } = {}) {
  const calls = [];
  const files = new Map(); // path → text written through `cat > path`
  const state = { head: 'aaaa1111', diffs: {} };
  const host = {
    calls, files, state, typed: [], workRoot: '/hl/work',
    async run(user, argv, opts = {}) {
      calls.push([user, ...argv]);
      if (argv[0] === 'sh' && opts.input != null) files.set(argv[3], opts.input);
      const g = argv[0] === 'git' ? argv.slice(3) : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'rev-parse') return { stdout: `${state.head}\n` };
      if (g?.[0] === 'status') return { stdout: '' };
      if (g?.[0] === 'rev-list') return { stdout: '1\n' };
      if (g?.[0] === 'diff' && g[1] === '-U0') return { stdout: '+++ b/src/x.mjs\n+  console.log("here");\n' };
      if (g?.[0] === 'diff' && g[1] === '--name-only') return { stdout: 'src/x.mjs\n' };
      if (g?.[0] === 'diff') return { stdout: state.diffs[g[1]] ?? '' };
      if (argv[0] === 'cat' && argv[1].endsWith('hauptling.json')) return { stdout: JSON.stringify({ lint: ['npm', 'run', 'lint'], codegraph: false }) };
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    workerExec: async () => ({ stdout: 'lint clean\n', stderr: '' }),
    async startWorker(o) { calls.push(['tmux', o.slot, o.id]); if (launch && o.beforeLaunch) await o.beforeLaunch(); },
    async tmuxType(user, session, text) { host.typed.push([session, text]); },
    async stopWorker(user, session) { calls.push(['kill', session]); },
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
    attachArgv: () => [],
    async hostGit() { return 'main'; },
  };
  return host;
}

function fakeGithub() {
  let next = 5;
  return {
    gitAuthEnv: async () => ({}), prFind: async () => null, requiredChecks: async () => [],
    prCreate: async (slug) => { const n = next++; return { url: `https://github.com/${slug}/pull/${n}`, number: n }; },
    prAutoMerge: async () => {}, prMerge: async () => {}, prComment: async () => {},
    prView: async () => ({ state: 'OPEN', headRefOid: 'x', statusCheckRollup: [] }),
  };
}

const settle = () => new Promise(r => setTimeout(r, 30));

/** A task with review on, reported and its gate passed: its reviewer has started. */
async function reviewed(hostOpts) {
  const db = openDb(':memory:');
  const host = fakeHost(hostOpts);
  host.state.diffs['origin/main...HEAD'] = fileDiff('src/x.mjs', [3]);
  const settings = staticSettings();
  const core = createCore({ db, host, settings, github: fakeGithub(), keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => false, models: () => loadModels(join(tmpdir(), 'none.json')), saveVendor: () => { throw new Error('no'); }, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'gitgiant/demo', review: true });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const as = (id) => core.authenticate(row(id).token, 'ADMIN');
  const runner = core.authenticate('RUN', 'ADMIN');
  const passGate = async () => { const { job } = await core.call('test.claim', { wait: 0 }, runner); await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner); await settle(); };
  const { id } = await core.call('spawn', { brief: '# Add thing\nDo the thing carefully.', vendor: 'claude', model: 'haiku-5-5' });
  await settle();
  await core.call('report', { text: 'done' }, as(id)); await settle();
  await passGate();
  const rid = row(id).reviewer;
  const brief = () => host.files.get(`${row(rid).dir}/.hauptling/brief.md`);
  return { db, host, core, row, as, id, rid, brief, passGate, settings };
}

test('reviewer brief: the implementer\'s brief, the review facts (run before the CLI starts) and the full diff', async () => {
  const { brief } = await reviewed();
  const b = brief();
  assert.match(b, /## Task brief\n\n# Add thing\nDo the thing carefully\./);
  assert.match(b, /## Review facts\n\nFacts for \S+ at aaaa1111[\s\S]*## lint: passed\nlint clean/);
  assert.match(b, /src\/x\.mjs: console\.log/);
  assert.match(b, /## The change \(`git diff origin\/main\.\.\.HEAD`\)\n\n```diff\ndiff --git a\/src\/x\.mjs/);
  assert.ok(b.includes(BATCH_RULES), 'the batching rules');
  assert.match(b, /`hauptling review facts` refreshes/);
});

test('reviewer brief when the facts are not ready by launch: it says so and points to `hauptling review facts`', async () => {
  const { brief } = await reviewed({ launch: false });
  const b = brief();
  assert.match(b, /## Review facts\n\nNot ready when this was written[^\n]*`hauptling review facts` waits for them/);
  assert.match(b, /```diff\ndiff --git a\/src\/x\.mjs/, 'the diff is there all the same');
});

test('round 2: the reviewer starts with no resume; its brief has the last sha, the findings, the report and the new diff', async () => {
  const { db, host, core, row, as, id, rid, brief, passGate } = await reviewed();
  const starts = [];
  const start = host.startWorker;
  host.startWorker = async (o) => { starts.push(o); return start(o); };
  await core.call('hook', { vendor: row(rid).vendor, event: 'SessionStart', sessionId: 'sess-old' }, as(rid));
  await core.call('review.submit', { verdict: 'changes', summary: 'bound', findings: [{ file: 'src/x.mjs', line: 1, severity: 'high', text: 'Off by one' }] }, as(rid)); await settle();
  host.state.head = 'bbbb2222';
  host.state.diffs['aaaa1111..HEAD'] = fileDiff('src/x.mjs', [1]).replace('+line', '+fixed line');
  await core.call('report', { text: 'fixed the bound' }, as(id)); await settle();
  await passGate(); await settle();
  assert.equal(row(id).reviewer, rid, 'the same reviewer row');
  const [o, ...more] = starts.filter(s => s.id === rid);
  assert.equal(more.length, 0);
  assert.ok(o, 'started again');
  assert.equal(o.resumeArgv, undefined);
  assert.equal(row(rid).state, 'working');
  const b = brief();
  assert.match(b, /^# Review round 2/, 'no restart preamble');
  assert.match(b, /Review only `git diff aaaa1111\.\.HEAD`/);
  assert.match(b, /## Task brief\n\n# Add thing/);
  assert.match(b, /1\. high `src\/x\.mjs:1`: Off by one/);
  assert.match(b, /## The implementer's report since\n\nfixed the bound/);
  assert.match(b, /## The change \(`git diff aaaa1111\.\.HEAD`\)\n\n```diff[\s\S]*\+fixed line/);
  assert.match(b, /Facts for \S+ at bbbb2222[\s\S]*lint clean/, 'facts for the new head');
  assert.match(b, /Start with `git diff --stat`/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ?').get(rid).n, 0, 'the brief says it all');
});

for (const [name, from, to, line] of [
  ['a high round 1 drops to medium', { vendor: 'claude', model: 'opus-5-5', effort: 'high' }, { model: 'opus-5-5', effort: 'medium' }, /\(effort medium\)/],
  ['an agy -high reviewer moves to -medium', { vendor: 'agy', model: 'claude-opus-5-5-high', effort: null }, { model: 'claude-opus-5-5-medium', effort: null }, /\(effort medium\)/],
  ['a medium round 1 stays', { vendor: 'claude', model: 'sonnet-5-5', effort: 'medium' }, { model: 'sonnet-5-5', effort: 'medium' }, /\(effort medium\)/],
]) {
  test(`round 2 effort: ${name}`, async () => {
    const { db, host, core, row, as, id, rid, passGate } = await reviewed();
    db.prepare('UPDATE agents SET vendor = ?, model = ?, effort = ? WHERE id = ?').run(from.vendor, from.model, from.effort, rid);
    const starts = [];
    const start = host.startWorker;
    host.startWorker = async (o) => { starts.push(o); return start(o); };
    await core.call('review.submit', { verdict: 'changes', summary: 'bound', findings: [{ file: 'src/x.mjs', line: 1, severity: 'high', text: 'Off by one' }] }, as(rid)); await settle();
    host.state.head = 'bbbb2222';
    await core.call('report', { text: 'fixed' }, as(id)); await settle();
    await passGate(); await settle();
    const r = row(rid);
    assert.deepEqual({ model: r.model, effort: r.effort }, to);
    assert.equal(starts.filter(s => s.id === rid).length, 1, 'started again');
    assert.match(db.prepare("SELECT text FROM events WHERE kind = 'review-requested' ORDER BY id DESC").get().text, line);
  });
}

test('context budget: a reviewer past reviewContextK is mailed once per round', async () => {
  const { db, host, core, row, as, rid } = await reviewed();
  db.prepare('UPDATE agents SET vendor = ? WHERE id = ?').run('claude', rid);
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'sess-ctx' }, as(rid));
  const read = (pct) => core.call('usage.report', { vendor: 'claude', payload: { session_id: 'sess-ctx', context_window: { used_percentage: pct, context_window_size: 200000 } } }, as(rid));
  const mails = () => db.prepare("SELECT text FROM mail WHERE recipient = ? AND text LIKE 'Context budget%'").all(rid);
  host.reviewContextK = () => undefined;
  await read(49); await core.poll();
  assert.equal(mails().length, 0, 'under the default of 100k');
  await read(60); await core.poll();
  await read(70); await core.poll();
  assert.equal(mails().length, 1);
  assert.match(mails()[0].text, /120k tokens of context on this review round \(budget 100k\)\. Give your verdict now/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE kind = 'review-turns'").get().n, 1);
  assert.equal(row(rid).state, 'working');
});

/** Claude transcript lines: `n` assistant turns from `at` on, a second apart. */
function turns(file, n, at = Date.now()) {
  const lines = Array.from({ length: n }, (_, i) => JSON.stringify({ sessionId: 'sess-1234', type: 'assistant', timestamp: new Date(at + i * 1000).toISOString(), message: { id: `m${at}-${i}`, role: 'assistant', content: [{ type: 'text', text: 'hm' }], usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 } } }));
  appendFileSync(file, lines.join('\n') + '\n');
}

test('turn budget: the reviewer is mailed once at reviewTurns turns; a new round counts afresh', async () => {
  const { db, host, core, row, as, id, rid, passGate, settings } = await reviewed();
  const dir = mkdtempSync(join(tmpdir(), 'hl-turns-'));
  mkdirSync(join(dir, '-work'));
  const file = join(dir, '-work', 'sess-1234.jsonl');
  writeFileSync(file, '');
  host.transcriptSources = () => [{ dir, prefix: 'claude/projects' }];
  settings.set({ reviewTurns: 4 });
  assert.equal(liveTranscriptFile({ sources: host.transcriptSources(), vendor: 'claude', sessionId: 'sess-1234' }), file);
  const vendor = row(rid).vendor;
  db.prepare('UPDATE agents SET vendor = ? WHERE id = ?').run('claude', rid); // the fixture is a Claude transcript
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'sess-1234' }, as(rid));
  const budgetMail = () => db.prepare("SELECT text FROM mail WHERE recipient = ? AND text LIKE 'Turn budget%'").all(rid);
  turns(file, 3, Date.now() - 60e3);
  await core.poll();
  assert.equal(budgetMail().length, 0, 'under the budget');
  turns(file, 1, Date.now() - 30e3);
  await core.poll();
  assert.equal(budgetMail().length, 1);
  assert.match(budgetMail()[0].text, /4 turns on this review round \(budget 4\)\. Give your verdict now with what you have/);
  assert.ok(db.prepare("SELECT 1 FROM events WHERE kind = 'review-turns'").get(), 'a quiet event for stats');
  turns(file, 2, Date.now() - 20e3);
  await core.poll();
  assert.equal(budgetMail().length, 1, 'once per round');
  // Round 2: the count starts again from the round's start.
  await core.call('review.submit', { verdict: 'changes', summary: 'x', findings: [{ file: 'a', severity: 'low', text: 'y' }] }, as(rid)); await settle();
  host.state.head = 'cccc3333';
  db.prepare('UPDATE agents SET vendor = ? WHERE id = ?').run(vendor, rid); // it starts again as what it is
  await core.call('report', { text: 'fixed' }, as(id)); await settle();
  await passGate(); await settle();
  db.prepare('UPDATE agents SET vendor = ? WHERE id = ?').run('claude', rid);
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'sess-1234' }, as(rid));
  await new Promise(r => setTimeout(r, 1100));
  turns(file, 3, Date.now());
  await core.poll();
  assert.equal(budgetMail().length, 1, 'the earlier turns do not count in round 2');
  turns(file, 1, Date.now() + 5000);
  await core.poll();
  assert.equal(budgetMail().length, 2);
  db.prepare('UPDATE agents SET vendor = ? WHERE id = ?').run(vendor, rid);
});
