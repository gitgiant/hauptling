import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { kvGet, openDb } from '../src/db.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { diffBlock, diffStat, BATCH_RULES } from '../src/reviewbrief.mjs';
import { liveTranscriptFile } from '../src/improve.mjs';
import { tempClones, waitFor } from './clone-fixture.mjs';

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
  const host = {
    calls, files, typed: [], workRoot: '/hl/work',
    async run(user, argv, opts = {}) {
      calls.push([user, ...argv]);
      if (argv[0] === 'sh' && opts.input != null) files.set(argv[3], opts.input);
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

/** The implementer's src/x.mjs: three lines, one of them a console.log. */
const X = 'line 1\nline 2\n  console.log("here");\n';

/** A task with review on, reported and its gate passed: its reviewer has started. */
async function reviewed(hostOpts) {
  const db = openDb(':memory:');
  const host = fakeHost(hostOpts);
  const clones = tempClones({ work: () => false });
  const settings = staticSettings();
  const core = createCore({ db, host, settings, clone: clones.clone, github: fakeGithub(), keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => false, models: () => loadModels(join(tmpdir(), 'none.json')), saveVendor: () => { throw new Error('no'); }, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'gitgiant/demo', review: true });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const as = (id) => core.authenticate(row(id).token, 'ADMIN');
  const runner = core.authenticate('RUN', 'ADMIN');
  const waitWorking = (id) => waitFor(() => row(id)?.state === 'working', `${id} to be working`);
  const passGate = async (id, round) => {
    const job = await waitFor(async () => (await core.call('test.claim', { wait: 0 }, runner)).job, `gate for review round ${round}`);
    assert.equal(job.sha, row(id).sha);
    await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
    return waitFor(() => {
      const { reviewer, review_round } = row(id);
      return review_round === round && reviewer && row(reviewer)?.state === 'working' && reviewer;
    }, `reviewer to start round ${round}`);
  };
  const { id } = await core.call('spawn', { brief: '# Add thing\nDo the thing carefully.', vendor: 'claude', model: 'haiku-5-5' });
  await waitWorking(id);
  const head = clones.commit(id, { 'src/x.mjs': X });
  await core.call('report', { text: 'done' }, as(id));
  const rid = await passGate(id, 1);
  const brief = () => host.files.get(`${row(rid).dir}/.hauptling/brief.md`);
  return { db, host, clones, core, row, as, id, rid, head, brief, passGate, waitWorking, settings };
}

test('reviewer brief: the implementer\'s brief, the review facts (run before the CLI starts) and the full diff', async () => {
  const { brief, head } = await reviewed();
  const b = brief();
  assert.match(b, /^- Each new finding requires severity blocking or minor\./m);
  assert.match(b, /## Task brief\n\n# Add thing\nDo the thing carefully\./);
  assert.match(b, new RegExp(`## Review facts\\n\\nFacts for \\S+ at ${head.slice(0, 8)}[\\s\\S]*## lint: passed\\nlint clean`));
  assert.match(b, /## Acceptance coverage[\s\S]*Map every explicit acceptance requirement to a behavior test[\s\S]*replay enabled stores input, opt-out stores no input, and overflow evicts records beyond the cap/);
  assert.match(b, /src\/x\.mjs: console\.log/);
  assert.match(b, /## The change \(`git diff origin\/main\.\.\.HEAD`\)\n\n```diff\ndiff --git a\/src\/x\.mjs/);
  assert.ok(b.includes(BATCH_RULES), 'the batching rules');
  assert.match(b, /Leave the repo's full test suite to the merge gate/);
  assert.match(b, /use the repo's test command with a file or selector for a focused run/);
  assert.match(b, /arm one `Monitor` \(or `run_in_background`\) and end the turn; never poll PTY sessions with repeated `write_stdin` calls/);
  assert.match(b, /`hauptling review facts` refreshes/);
});

test('reviewer brief when the facts are not ready by launch: it says so and points to `hauptling review facts`', async () => {
  const { brief } = await reviewed({ launch: false });
  const b = brief();
  assert.match(b, /## Review facts\n\nNot ready when this was written[^\n]*`hauptling review facts` waits for them/);
  assert.match(b, /```diff\ndiff --git a\/src\/x\.mjs/, 'the diff is there all the same');
});

test('round 2: the reviewer starts with no resume; its brief has the last sha, the findings, the report and the new diff', async () => {
  const { db, host, clones, core, row, as, id, rid, brief, head, passGate, waitWorking } = await reviewed();
  const starts = [];
  const start = host.startWorker;
  host.startWorker = async (o) => { starts.push(o); return start(o); };
  await core.call('hook', { vendor: row(rid).vendor, event: 'SessionStart', sessionId: 'sess-old' }, as(rid));
  await core.call('review.submit', { verdict: 'changes', summary: 'bound', findings: [{ file: 'src/x.mjs', line: 1, severity: 'blocking', text: 'Off by one' }] }, as(rid));
  await waitWorking(id);
  const fixed = clones.commit(id, { 'src/x.mjs': X.replace('line 1', 'fixed line 1') });
  const since = head.slice(0, 12);
  await core.call('report', { text: 'fixed the bound' }, as(id));
  await passGate(id, 2);
  assert.equal(row(id).reviewer, rid, 'the same reviewer row');
  const [o, ...more] = starts.filter(s => s.id === rid);
  assert.equal(more.length, 0);
  assert.ok(o, 'started again');
  assert.equal(o.resumeArgv, undefined);
  assert.equal(row(rid).state, 'working');
  const b = brief();
  assert.match(b, /^# Review round 2/, 'no restart preamble');
  assert.match(b, /^- Each new finding requires severity blocking or minor\./m);
  assert.ok(b.includes(`Review only \`git diff ${since}..HEAD\``));
  assert.match(b, /## Task brief\n\n# Add thing/);
  assert.match(b, /1\. \*\*blocking\*\* `src\/x\.mjs:1`: Off by one/);
  assert.match(b, /## The implementer's report since\n\nfixed the bound/);
  assert.match(b, new RegExp(`## The change \\(\`git diff ${since}\\.\\.HEAD\`\\)\\n\\n\`\`\`diff[\\s\\S]*\\+fixed line`));
  assert.match(b, new RegExp(`Facts for \\S+ at ${fixed.slice(0, 8)}[\\s\\S]*lint clean`), 'facts for the new head');
  assert.match(b, /Start with `git diff --stat`/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ?').get(rid).n, 0, 'the brief says it all');
});

for (const [name, from, to, line] of [
  ['a high round 1 drops to medium', { vendor: 'claude', model: 'opus-5-5', effort: 'high' }, { model: 'opus-5-5', effort: 'medium' }, /\(effort medium\)/],
  ['an agy -high reviewer moves to -medium', { vendor: 'agy', model: 'claude-opus-5-5-high', effort: null }, { model: 'claude-opus-5-5-medium', effort: null }, /\(effort medium\)/],
  ['a medium round 1 stays', { vendor: 'claude', model: 'sonnet-5-5', effort: 'medium' }, { model: 'sonnet-5-5', effort: 'medium' }, /\(effort medium\)/],
]) {
  test(`round 2 effort: ${name}`, async () => {
    const { db, host, clones, core, row, as, id, rid, passGate, waitWorking } = await reviewed();
    db.prepare('UPDATE agents SET vendor = ?, model = ?, effort = ? WHERE id = ?').run(from.vendor, from.model, from.effort, rid);
    const starts = [];
    const start = host.startWorker;
    host.startWorker = async (o) => { starts.push(o); return start(o); };
    await core.call('review.submit', { verdict: 'changes', summary: 'bound', findings: [{ file: 'src/x.mjs', line: 1, severity: 'blocking', text: 'Off by one' }] }, as(rid));
    await waitWorking(id);
    clones.commit(id);
    await core.call('report', { text: 'fixed' }, as(id));
    await passGate(id, 2);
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
function turns(file, n, at) {
  const lines = Array.from({ length: n }, (_, i) => JSON.stringify({ sessionId: 'sess-1234', type: 'assistant', timestamp: new Date(at + i * 1000).toISOString(), message: { id: `m${at}-${i}`, role: 'assistant', content: [{ type: 'text', text: 'hm' }], usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 } } }));
  appendFileSync(file, lines.join('\n') + '\n');
}

test('turn budget: the reviewer is mailed once at reviewTurns turns; a new round counts afresh', async (t) => {
  const { db, host, clones, core, row, as, id, rid, passGate, waitWorking, settings } = await reviewed();
  const dir = mkdtempSync(join(tmpdir(), 'hl-turns-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
  await core.call('review.submit', { verdict: 'changes', summary: 'x', findings: [{ file: 'a', severity: 'minor', text: 'y' }] }, as(rid));
  await waitWorking(id);
  clones.commit(id);
  db.prepare('UPDATE agents SET vendor = ? WHERE id = ?').run(vendor, rid); // it starts again as what it is
  await core.call('report', { text: 'fixed' }, as(id));
  assert.equal(await passGate(id, 2), rid);
  db.prepare('UPDATE agents SET vendor = ? WHERE id = ?').run('claude', rid);
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'sess-1234' }, as(rid));
  const { since } = JSON.parse(kvGet(db, `review-turns:${rid}`));
  const roundStart = Date.parse(since);
  assert.ok(Number.isFinite(roundStart), 'round 2 has a recorded start time');
  turns(file, 3, roundStart);
  await core.poll();
  assert.equal(budgetMail().length, 1, 'the earlier turns do not count in round 2');
  turns(file, 1, roundStart + 3000);
  await core.poll();
  assert.equal(budgetMail().length, 2);
  assert.ok(budgetMail().every(({ text }) => text.startsWith('Turn budget: 4 turns')));
  turns(file, 1, roundStart + 4000);
  await core.poll();
  assert.equal(budgetMail().length, 2, 'once in round 2 as well');
  db.prepare('UPDATE agents SET vendor = ? WHERE id = ?').run(vendor, rid);
});

// A reviewer past its budget is replaced (PRD "Replace a reviewer that runs past its budget").
async function overrunSetup(t) {
  const s = await reviewed();
  const dir = mkdtempSync(join(tmpdir(), 'hl-grace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '-work'));
  const file = join(dir, '-work', 'sess-1234.jsonl');
  writeFileSync(file, '');
  s.host.transcriptSources = () => [{ dir, prefix: 'claude/projects' }];
  s.settings.set({ reviewTurns: 4, reviewGrace: 3 });
  s.db.prepare('UPDATE agents SET vendor = ? WHERE id = ?').run('claude', s.rid);
  await s.core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'sess-1234' }, s.as(s.rid));
  let at = Date.now() - 600e3;
  const more = (n) => { turns(file, n, at); at += n * 1000 + 1000; };
  const events = (kind) => s.db.prepare('SELECT * FROM events WHERE kind = ?').all(kind);
  more(4);
  await s.core.poll();
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM mail WHERE recipient = ? AND text LIKE 'Turn budget%'").get(s.rid).n, 1);
  return { ...s, more, events, file };
}

test('review grace: a reviewer giving no verdict within reviewGrace turns of the budget mail is replaced on another vendor', async (t) => {
  const { db, core, row, id, rid, more, events } = await overrunSetup(t);
  more(2);
  await core.poll();
  assert.equal(row(rid).state, 'working', 'still within the grace');
  assert.equal(events('review-replaced').length, 0);
  more(1);
  await core.poll();
  assert.equal(row(rid).state, 'killed');
  const next = await waitFor(() => { const r = row(id).reviewer; return r && r !== rid && row(r)?.state === 'working' && r; }, 'a successor reviewer');
  assert.notEqual(row(next).vendor, 'claude', 'not the implementer\'s nor the replaced reviewer\'s vendor');
  const [ev] = events('review-replaced');
  assert.ok(ev, 'review-replaced event');
  assert.equal(ev.quiet, 1, 'the replacement event is quiet');
  assert.match(ev.text, new RegExp(`${rid} replaced by ${next}.*no verdict 3 turns after the budget mail`));
  assert.equal(JSON.parse(ev.data || '{}').old ?? rid, rid);
  assert.equal(row(id).review_state, 'reviewing');
});

test('review grace: a reviewer that blocks after the budget mail is replaced', async (t) => {
  const { db, core, row, id, rid, events } = await overrunSetup(t);
  db.prepare("UPDATE agents SET state = 'blocked' WHERE id = ?").run(rid);
  await core.poll();
  assert.equal(row(rid).state, 'killed');
  assert.match(events('review-replaced')[0].text, /went blocked after the budget mail/);
  await waitFor(() => { const r = row(id).reviewer; return r && r !== rid; }, 'a successor');
});

test('review grace: a verdict within the grace leaves the reviewer alone', async (t) => {
  const { core, row, as, id, rid, more, events } = await overrunSetup(t);
  more(2);
  await core.poll();
  await core.call('review.submit', { verdict: 'approve', summary: 'ok' }, as(rid));
  more(5);
  await core.poll();
  assert.equal(events('review-replaced').length, 0);
  assert.equal(row(id).review_state, 'approved');
});

test('review grace: a successor that also overruns ends in review-stuck, not another replacement', async (t) => {
  const { db, core, row, as, id, rid, more, events } = await overrunSetup(t);
  more(3);
  await core.poll();
  const next = await waitFor(() => { const r = row(id).reviewer; return r && r !== rid && row(r)?.state === 'working' && r; }, 'a successor reviewer');
  // The successor runs on its own session; once it is past its budget mail it is blocked.
  await core.call('hook', { vendor: row(next).vendor, event: 'SessionStart', sessionId: 'sess-next' }, as(next));
  const key = `review-turns:${next}`;
  db.prepare("UPDATE kv SET value = ? WHERE key = ?").run(JSON.stringify({ round: 2, since: null, mailed: true }), key);
  db.prepare("UPDATE agents SET state = 'blocked' WHERE id = ?").run(next);
  await core.poll();
  assert.equal(events('review-replaced').length, 1, 'only one replacement');
  assert.equal(events('review-stuck').length, 1);
  assert.equal(row(id).review_state, 'stuck');
  assert.equal(row(id).reviewer, null);
});

test('review grace: without a turn count (no transcript) the grace is minutes after the budget mail', async (t) => {
  const { db, core, row, host, id, rid, events } = await overrunSetup(t);
  host.transcriptSources = undefined; // a vendor with no transcripts: turns stay unknown
  const key = `review-turns:${rid}`;
  const st = JSON.parse(db.prepare('SELECT value FROM kv WHERE key = ?').get(key).value);
  db.prepare('UPDATE kv SET value = ? WHERE key = ?').run(JSON.stringify({ ...st, base: null, turns: null, mailedAt: new Date(Date.now() - 2 * 60e3).toISOString() }), key);
  await core.poll();
  assert.equal(row(rid).state, 'working', 'inside the grace');
  db.prepare('UPDATE kv SET value = ? WHERE key = ?').run(JSON.stringify({ ...st, base: null, turns: null, mailedAt: new Date(Date.now() - 7 * 60e3).toISOString() }), key);
  await core.poll();
  assert.equal(row(rid).state, 'killed');
  assert.match(events('review-replaced')[0]?.text || (await waitFor(() => events('review-replaced')[0]?.text, 'announcement')), /no verdict 6 minutes after the budget mail/);
  assert.equal(row(id).review_state, 'reviewing');
});
