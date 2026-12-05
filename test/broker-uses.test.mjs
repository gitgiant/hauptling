// PRD "Decision models", broker uses: failure-class fallback, gate classes, stuck screens, task difficulty, proposal
// match, report checks. `local.decide` is faked: it answers per catalogue question id and logs like the real one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { settle, tempClones } from './clone-fixture.mjs';
import * as D from '../src/decisions.mjs';
import * as BD from '../src/broker-decisions.mjs';
import * as bd from '../src/broker-decisions.mjs';
import * as judge from '../src/judge.mjs';
import { ruleFor } from '../src/rules.mjs';

const ago = (m) => new Date(Date.now() - m * 60e3).toISOString();
const qid = (q) => (typeof q === 'string' ? q : q.id);
const cat = D.loadCatalogue();

/**
 * `answers`: question id → answer (noul true/false, choice the option), or a function (id, state) → answer; none
 * (undefined) falls back. Questions in `sure` answer calibrated and sure; the rest advisory.
 */
function fakeLocal(db, answers = {}, { sure = [] } = {}) {
  const asked = [];
  return {
    asked,
    list: () => ({ endpoints: [] }),
    workerReady: () => ({ reason: 'no endpoint' }),
    async decide({ state, questions, subject, agent }) {
      asked.push({ state, subject, agent, ids: Object.values(questions).map(qid), questions });
      return Object.fromEntries(Object.entries(questions).map(([name, q]) => {
        const id = qid(q);
        const a = typeof answers === 'function' ? answers(id, state) : answers[id];
        if (a === undefined) return [name, { fallback: 'down' }];
        const type = cat.get(id).type, p = 0.95;
        const call = D.logCall(db, { question: id, version: 1, type, model: 'kev', p, answer: D.answerText({ type }, a), subject, agent, at: new Date().toISOString() });
        const cal = sure.includes(id);
        return [name, { type, answer: a, p, ...(type === 'noul' ? { p_yes: a ? p : 1 - p } : {}), id: call, model: 'kev', advisory: !cal, threshold: 0.8, sure: cal }];
      }));
    },
  };
}
const calls = (db, q) => db.prepare("SELECT * FROM decision_calls WHERE question = ? AND subject IS NOT 'seed' ORDER BY id").all(q);
/** 30 labelled answers: the question counts as calibrated (`bd.calibrated`), so its use waits for the answer. */
function seedLabels(db, q, truth = null) {
  const c = cat.get(q);
  truth ??= c.type === 'noul' ? 'yes' : c.options[0].name;
  for (let i = 0; i < D.ADVISORY_UNDER; i++) D.labelDecision(db, D.logCall(db, { question: q, version: 1, type: c.type, model: 'kev', p: 0.99, answer: truth, subject: 'seed', at: '2026-11-01T00:00:00.000Z' }), truth);
}

function fakeHost() {
  const calls = [];
  return {
    calls, screen: '', cli: 'up',
    workRoot: '/hl/work',
    async run(user, argv) {
      calls.push(argv.join(' '));
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker({ id }) { calls.push(`start ${id}`); },
    async restartWorker({ id }) { calls.push(`restartWorker ${id}`); return false; },
    async stopWorker(slot, id) { calls.push(`stop ${id}`); },
    async tmuxType() {},
    async tmuxAlive() { return this.cli === 'up'; },
    async cliState() { return this.cli; },
    async tmuxCapture() { return this.screen; },
    attachArgv: () => [], async hostGit() { return 'main'; },
  };
}

async function setup({ answers = {}, sure = [], gate = false, rules = true, local = true, seed = [], spawn = true } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const clones = tempClones();
  const merged = [];
  const gh = {
    gitAuthEnv: async () => ({}), prFind: async () => null,
    prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/5`, number: 5 }),
    requiredChecks: async () => [], prAutoMerge: async () => {}, prMerge: async (s, n) => merged.push(n),
    prView: async () => ({ state: 'OPEN', headRefOid: row()?.sha, statusCheckRollup: [] }),
  };
  for (const [q, truth] of seed) seedLabels(db, q, truth);
  for (const q of sure) if (!seed.some(([x]) => x === q)) seedLabels(db, q);
  const fl = local ? fakeLocal(db, answers, { sure }) : null;
  const core = createCore({ db, host, clone: clones.clone, github: gh, local: fl, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', gate, rules });
  let id = null;
  if (spawn) ({ id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' }));
  await settle();
  db.prepare('DELETE FROM events').run();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = id ? core.authenticate(row().token, 'ADMIN') : null;
  const events = () => db.prepare('SELECT kind, text, quiet, data FROM events ORDER BY id').all().map(e => ({ ...e, data: e.data ? JSON.parse(e.data) : null }));
  const mails = () => db.prepare("SELECT text FROM mail WHERE recipient = ? AND sender = 'hauptling' ORDER BY id").all(id).map(m => m.text);
  const quiet = (m) => {
    db.prepare('UPDATE identities SET seen_at = ? WHERE identity = ?').run(ago(m), id);
    db.prepare('UPDATE agents SET last_activity_at = ? WHERE id = ?').run(ago(m), id);
  };
  return { db, host, clones, core, fl, d, id, row, who, merged, events, mails, quiet };
}

// ---------- failure-class fallback ----------

const unknownError = 'container runtime: shim reaped the task unexpectedly';

test('failure class, advisory: the event goes out at once, unchanged (wakes); the answer is only logged', async () => {
  const s = await setup({ answers: { 'failure-class': 'network' } });
  s.core.emit(s.d, s.id, 'failed', `${s.id} failed: ${unknownError}`, new Date().toISOString(), { cause: 'failed', error: unknownError });
  const ev = s.events();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].quiet, 0);
  assert.equal(ev[0].data.class, undefined);
  await settle();
  assert.equal(calls(s.db, 'failure-class').length, 1, 'asked, logged');
  assert.equal(s.events().length, 1, 'no second event');
  assert.ok(!s.host.calls.includes(`restartWorker ${s.id}`));
});

test('failure class, calibrated: the event waits for the answer; a sure class acts as a pattern match would', async () => {
  const s = await setup({ answers: { 'failure-class': 'network' }, sure: ['failure-class'], seed: [['failure-class', 'network']] });
  s.core.emit(s.d, s.id, 'failed', `${s.id} failed: ${unknownError}`, new Date().toISOString(), { cause: 'failed', error: unknownError });
  assert.equal(s.events().length, 0, 'held for the answer');
  await settle();
  const ev = s.events();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].data.class, 'network');
  assert.equal(ev[0].data.classBy, 'decision');
  assert.equal(ev[0].data.rule, 'network');
  assert.equal(ev[0].quiet, 1);
  assert.match(ev[0].text, /class network: decision model.*→ restarting \(rules\)/);
  // `other`, or an answer under the threshold: the event goes out as before.
  const o = await setup({ answers: { 'failure-class': 'other' }, sure: ['failure-class'], seed: [['failure-class', 'other']] });
  o.core.emit(o.d, o.id, 'failed', 'x', new Date().toISOString(), { cause: 'failed', error: unknownError });
  await settle();
  assert.equal(o.events()[0].quiet, 0);
  assert.equal(o.events()[0].data.class, undefined);
  assert.equal(o.events()[0].data.classAsked, true);
  // No decision model at all (down): the deferred event still goes out, unchanged.
  const n = await setup({ answers: {}, seed: [['failure-class', 'other']] });
  n.core.emit(n.d, n.id, 'failed', 'x', new Date().toISOString(), { cause: 'failed', error: unknownError });
  await settle();
  assert.equal(n.events().length, 1);
  assert.equal(n.events()[0].quiet, 0);
});

test('failure class: a pattern match acts as before and labels the asked answer; the rules off never wait', async () => {
  const s = await setup({ answers: { 'failure-class': 'oom' }, sure: ['failure-class'], seed: [['failure-class', 'oom']] });
  s.core.emit(s.d, s.id, 'failed', 'x', new Date().toISOString(), { cause: 'failed', error: 'ECONNRESET while cloning' });
  assert.equal(s.events()[0].data.rule, 'network', 'the regex decides at once');
  await settle();
  const c = calls(s.db, 'failure-class').filter(r => r.subject === s.id);
  assert.equal(c.length, 1);
  assert.equal(c[0].truth, 'network', 'labelled with the regex class');
  const off = await setup({ answers: { 'failure-class': 'network' }, sure: ['failure-class'], rules: false, seed: [['failure-class', 'network']] });
  off.core.emit(off.d, off.id, 'failed', 'x', new Date().toISOString(), { cause: 'failed', error: unknownError });
  assert.equal(off.events().length, 1, 'rules off: out at once');
  // Without a local decision model: exactly as before.
  const none = await setup({ local: false });
  none.core.emit(none.d, none.id, 'failed', 'x', new Date().toISOString(), { cause: 'failed', error: unknownError });
  assert.equal(none.events().length, 1);
});

// ---------- gate classes ----------

async function gated(opts) {
  const s = await setup({ gate: true, ...opts });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle();
  const { job } = await s.core.call('test.claim', { wait: 0 });
  return { ...s, job };
}

test('gate class: a failed job is asked once; the flaky rerun labels it (pass → flaky, fail → tests)', async () => {
  const s = await gated({ answers: { 'gate-class': 'tests' } });
  await s.core.call('test.report', { id: s.job.id, report: { sha: s.job.sha, status: 'fail', passed: 9, failed: 1, failures: [{ test_id: 'net › retries', loc: 'test/net.test.mjs:40', message: 'timeout' }] } });
  await settle();
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  await s.core.call('test.report', { id: rerun.id, report: { sha: rerun.sha, status: 'pass', passed: 1, failed: 0 } });
  await settle();
  const c = calls(s.db, 'gate-class');
  assert.equal(c.length, 1);
  assert.equal(c[0].subject, s.job.id);
  assert.equal(c[0].truth, 'flaky');
  assert.deepEqual(s.merged, [5]);
  const f = await gated({ answers: { 'gate-class': 'flaky' } });
  await f.core.call('test.report', { id: f.job.id, report: { sha: f.job.sha, status: 'fail', passed: 9, failed: 1, failures: [{ test_id: 'a', loc: 'test/a.test.mjs:1' }] } });
  await settle();
  const { job: r2 } = await f.core.call('test.claim', { wait: 0 });
  await f.core.call('test.report', { id: r2.id, report: { sha: r2.sha, status: 'fail', passed: 0, failed: 1 } });
  await settle();
  assert.equal(calls(f.db, 'gate-class')[0].truth, 'tests');
  assert.equal(f.row().state, 'working', 'sent back as before');
});

test('gate class: an errored job (no flaky rerun) is rerun once only when a calibrated answer says infra', async () => {
  const err = { status: 'error', passed: 0, failed: 0, notes: 'npm ERR! network ETIMEDOUT registry.npmjs.org' };
  const adv = await gated({ answers: { 'gate-class': 'infra' } });
  await adv.core.call('test.report', { id: adv.job.id, report: { sha: adv.job.sha, ...err } });
  await settle();
  assert.equal(adv.row().state, 'working', 'advisory: sent back as before');
  assert.ok(adv.events().some(e => e.kind === 'gate-failed'));
  const s = await gated({ answers: { 'gate-class': 'infra' }, sure: ['gate-class'] });
  await s.core.call('test.report', { id: s.job.id, report: { sha: s.job.sha, ...err } });
  await settle();
  assert.equal(s.row().state, 'done', 'not sent back');
  const { job: rerun } = await s.core.call('test.claim', { wait: 0 });
  assert.ok(rerun, 'a rerun job');
  assert.equal(rerun.selector || '', '', 'the whole suite');
  await s.core.call('test.report', { id: rerun.id, report: { sha: rerun.sha, status: 'pass', passed: 9, failed: 0 } });
  await settle();
  assert.deepEqual(s.merged, [5]);
  assert.equal(calls(s.db, 'gate-class')[0].truth, 'infra');
  assert.equal(ruleFor({ kind: 'gate-failed', data: { class: 'infra', classBy: 'decision' }, count: () => 1 }), null, 'once per agent');
});

// ---------- stuck screens ----------

const oddPrompt = 'Some new dialog nobody wrote a pattern for\n  1. Continue\n  2. Stop\nPick one';

test('screens, advisory: a still, quiet screen no pattern reads is asked once; nothing changes before the stall budget', async () => {
  const s = await setup({ answers: { 'screen-state': 'prompt' } });
  s.host.screen = oddPrompt;
  s.quiet(3);
  await s.core.watch();
  await s.core.watch();
  await s.core.watch();
  assert.equal(s.row().state, 'working');
  assert.equal(calls(s.db, 'screen-state').length, 1, 'once per screen');
});

test('screens, calibrated: prompt blocks it as a pattern would; waiting makes it idle; a pattern match is labelled prompt', async () => {
  const s = await setup({ answers: { 'screen-state': 'prompt' }, sure: ['screen-state'] });
  s.host.screen = oddPrompt;
  s.quiet(3);
  await s.core.watch();
  await s.core.watch();
  assert.equal(s.row().state, 'blocked');
  assert.equal(JSON.parse(s.db.prepare("SELECT value FROM kv WHERE key = ?").get(`watch:${s.id}`).value).what, 'a prompt on screen (decision model)');
  const w = await setup({ answers: { 'screen-state': 'waiting' }, sure: ['screen-state'] });
  w.host.screen = '> \n  ? for shortcuts';
  w.quiet(3);
  await w.core.watch();
  await w.core.watch();
  assert.equal(w.row().idle, 1);
  assert.equal(w.row().state, 'working');
  const p = await setup({ answers: { 'screen-state': 'working' } });
  p.host.screen = 'Bash(rm -rf build)\n Do you want to proceed?\n ❯ 1. Yes\n   2. No';
  p.quiet(3);
  await p.core.watch();
  await p.core.watch();
  await settle();
  assert.equal(p.row().state, 'blocked');
  assert.equal(calls(p.db, 'screen-state').at(-1).truth, 'prompt');
});

// ---------- task difficulty ----------

test('difficulty: --mode rule without --difficulty asks; advisory keeps normal, calibrated uses the answer; a given one labels', async () => {
  const a = await setup({ answers: { 'task-difficulty': 'hard' }, spawn: false });
  await a.core.call('spawn', { brief: 'Redesign the scheduler', vendor: 'claude', mode: 'rule' });
  await settle();
  assert.equal(a.db.prepare('SELECT difficulty FROM agents').get().difficulty, 'normal');
  assert.equal(calls(a.db, 'task-difficulty').length, 1);
  const c = await setup({ answers: { 'task-difficulty': 'hard' }, sure: ['task-difficulty'], spawn: false });
  const r = await c.core.call('spawn', { brief: 'Redesign the scheduler', vendor: 'claude', mode: 'rule' });
  assert.equal(r.difficulty, 'hard');
  assert.equal(c.db.prepare('SELECT difficulty FROM agents').get().difficulty, 'hard');
  const g = await setup({ answers: { 'task-difficulty': 'normal' }, spawn: false });
  await g.core.call('spawn', { brief: 'Fix a typo', vendor: 'claude', mode: 'rule', difficulty: 'easy' });
  await settle();
  assert.equal(calls(g.db, 'task-difficulty')[0].truth, 'easy');
  // Other modes never ask.
  const m = await setup({ answers: { 'task-difficulty': 'hard' }, spawn: false });
  await m.core.call('spawn', { brief: 'x', vendor: 'claude', mode: 'cheapest' });
  assert.equal(calls(m.db, 'task-difficulty').length, 0);
});

// ---------- proposal match ----------

async function scoreSetup(opts) {
  const s = await setup({ spawn: false, ...opts });
  const at = '2026-12-01T00:00:00.000Z';
  s.db.prepare(`INSERT INTO proposals (id, title, rubric, failure_mode, cause, suggested, target, difficulty, state, count, judge, created_at, updated_at)
    VALUES ('ip_old', 'Re-reads whole files', 'efficiency', 'reads', 'no ranges', 'use ranges', 'gitgiant/hauptling', 'easy', 'open', 2, 'j0', ?, ?)`).run(at, at);
  s.db.prepare("INSERT INTO agent_metrics (agent, role, repo, ended_at) VALUES ('w1', 'impl', 'gitgiant/demo', ?)").run(at);
  s.db.prepare("INSERT INTO judge_queue (agent, reason, queued_at) VALUES ('w1', 'sample', ?)").run(at);
  return s;
}
const submission = (match = null) => ({
  scores: judge.RUBRICS.map(r => ({ agent: 'w1', rubric: r, label: r === 'efficiency' ? 0.2 : 1, reason: 'why [1]' })),
  proposals: [{ ...(match ? { match } : {}), rubric: 'efficiency', agents: ['w1'], title: 'Reads files whole again', failure_mode: 'whole reads', cause: 'no line ranges', evidence: [{ agent: 'w1', excerpt: '[1] read a.mjs' }], suggested: 'ranges', target: 'gitgiant/hauptling', difficulty: 'easy' }],
});

test('proposal match: the decision model offers the live proposals; calibrated, a new one attaches; the worker\'s own matches label it', async () => {
  for (const [sure, expectNew] of [[[], true], [['proposal-match'], false]]) {
    const s = await scoreSetup({ answers: { 'proposal-match': 'ip_old' }, sure });
    const v = judge.validateSubmission(submission(), { batch: ['w1'], repos: { w1: 'gitgiant/demo' }, known: new Map([['ip_old', { id: 'ip_old', state: 'open' }]]), hauptlingRepo: 'gitgiant/hauptling' });
    // The pre-pass alone (improve submit runs it before storing the submission).
    await s.core.matchProposals(v.proposals, 'j1');
    assert.equal(s.fl.asked.length, 1);
    const q = s.fl.asked[0].questions.match;
    assert.deepEqual(Object.keys(q.criteria), ['ip_old', 'none']);
    assert.equal(v.proposals[0].match, expectNew ? null : 'ip_old');
    assert.equal(calls(s.db, 'proposal-match')[0].truth, expectNew ? 'none' : null);
  }
  const m = await scoreSetup({ answers: { 'proposal-match': 'none' } });
  const v = judge.validateSubmission(submission('ip_old'), { batch: ['w1'], repos: { w1: 'gitgiant/demo' }, known: new Map([['ip_old', { id: 'ip_old', state: 'open' }]]), hauptlingRepo: 'gitgiant/hauptling' });
  await m.core.matchProposals(v.proposals, 'j1');
  assert.equal(v.proposals[0].match, 'ip_old', 'the worker\'s match stands');
  assert.equal(calls(m.db, 'proposal-match')[0].truth, 'ip_old');
});

// ---------- report checks ----------

test('report checks, advisory: logged on the report and diff stat; the merge goes on as today', async () => {
  const s = await setup({ answers: { 'report-unfinished': true, 'report-untested': false } });
  await s.core.call('report', { text: 'Did half; the rest is TODO' }, s.who);
  await settle();
  assert.deepEqual(s.merged, [5]);
  const sha = s.clones.head(s.id);
  const a = s.fl.asked.find(x => x.ids.includes('report-unfinished'));
  assert.deepEqual(a.ids, ['report-unfinished', 'report-untested']);
  assert.match(a.state, /Did half[\s\S]*Diff stat:[\s\S]*1 file changed/);
  assert.equal(a.subject, `${s.id}@${sha.slice(0, 12)}`);
});

test('report checks, calibrated: hold, one mail; a new report re-checks; the second hold wakes; hauptling merge overrides', async () => {
  let unfinished = true;
  const s = await setup({ answers: (id) => (id === 'report-unfinished' ? unfinished : false), sure: ['report-unfinished', 'report-untested'] });
  await s.core.call('report', { text: 'Did half; the rest is TODO' }, s.who);
  await settle();
  assert.deepEqual(s.merged, [], 'held');
  let held = s.events().filter(e => e.kind === 'held');
  assert.equal(held.length, 1);
  assert.equal(held[0].quiet, 1);
  assert.equal(held[0].data.reason, 'report check: admits unfinished work');
  assert.match(held[0].text, /report check: admits unfinished work/);
  assert.equal(s.mails().length, 1);
  assert.match(s.mails()[0], /admits unfinished work/);
  assert.equal(s.row().state, 'done', 'not brought back: the mail only asks');
  // The worker reports again (same head): checked again, held again → the delegator wakes; no second mail.
  await s.core.call('report', { text: 'Did half; the rest is TODO' }, s.who);
  await settle();
  held = s.events().filter(e => e.kind === 'held');
  assert.equal(held.length, 2);
  assert.equal(held[1].quiet, 0, 'second hold wakes');
  assert.equal(s.mails().length, 1);
  // hauptling merge overrides.
  await s.core.call('merge', { agent: s.id });
  await settle();
  assert.deepEqual(s.merged, [5]);
});

test('report checks: a new report that no longer fires merges; a partial report or changed work labels the check yes', async () => {
  let unfinished = true;
  const s = await setup({ answers: (id) => (id === 'report-unfinished' ? unfinished : false), sure: ['report-unfinished', 'report-untested'] });
  await s.core.call('report', { text: 'Did half' }, s.who);
  await settle();
  assert.deepEqual(s.merged, []);
  const sha = s.row().sha;
  unfinished = false;
  s.clones.commit(s.id);
  await s.core.call('report', { text: 'Finished the rest, npm test passes' }, s.who);
  await settle();
  assert.deepEqual(s.merged, [5]);
  const first = calls(s.db, 'report-unfinished').filter(r => r.subject === `${s.id}@${sha.slice(0, 12)}`);
  assert.equal(first.length, 1);
  assert.equal(first[0].truth, 'yes', 'the work changed after the hold');
  assert.equal(calls(s.db, 'report-untested').find(r => r.subject === `${s.id}@${sha.slice(0, 12)}`).truth, null, 'report-untested is labelled by its gate, not by the rework');
});

test('report checks: merged and not reverted for 7 days → labelled no (hourly, from poll)', async () => {
  const s = await setup({ answers: { 'report-unfinished': false, 'report-untested': false } });
  await s.core.call('report', { text: 'Done, npm test passes' }, s.who);
  await settle();
  assert.deepEqual(s.merged, [5]);
  s.db.prepare("UPDATE agents SET state = 'merged' WHERE id = ?").run(s.id);
  s.db.prepare("INSERT INTO events (delegator, agent, kind, text, at) VALUES (?, ?, 'merged', 'm', ?)").run(s.d, s.id, ago(8 * 1440));
  s.db.prepare('UPDATE decision_calls SET at = ?').run(ago(8 * 1440));
  s.core.reportMergeLabels(Date.now() + 3601e3); // hourly: the merge's own poll already ran it
  assert.deepEqual(calls(s.db, 'report-unfinished').map(r => r.truth), ['no']);
  assert.equal(bd.reportTruth({ merged: true, mergedAt: ago(3 * 1440) }), null, 'too soon');
  assert.equal(bd.reportTruth({ merged: true, mergedAt: ago(8 * 1440), reverted: true }), null, 'reverted: no label');
  assert.equal(bd.reportTruth({ laterPartial: true }), 'yes');
});

test('report-untested: its head\'s gate labels it (failed run → yes, passed → no); report-unfinished is not touched', async () => {
  const f = await gated({ answers: { 'report-untested': true, 'report-unfinished': false, 'gate-class': 'tests' } });
  const sub = `${f.id}@${f.row().sha.slice(0, 12)}`;
  await f.core.call('test.report', { id: f.job.id, report: { sha: f.job.sha, status: 'fail', passed: 9, failed: 1, failures: [{ test_id: 'a', loc: 'test/a.test.mjs:1' }] } });
  await settle();
  const { job: r2 } = await f.core.call('test.claim', { wait: 0 });
  await f.core.call('test.report', { id: r2.id, report: { sha: r2.sha, status: 'fail', passed: 0, failed: 1 } });
  await settle();
  assert.equal(calls(f.db, 'report-untested').find(r => r.subject === sub).truth, 'yes');
  assert.ok(calls(f.db, 'report-unfinished').every(r => r.subject !== sub || r.truth === null), 'report-unfinished untouched');
  const p = await gated({ answers: { 'report-untested': true } });
  const sub2 = `${p.id}@${p.row().sha.slice(0, 12)}`;
  await p.core.call('test.report', { id: p.job.id, report: { sha: p.job.sha, status: 'pass', passed: 10, failed: 0 } });
  await settle();
  assert.equal(calls(p.db, 'report-untested').find(r => r.subject === sub2).truth, 'no');
  assert.equal(bd.untestedTruth('error'), null, 'an errored run labels nothing');
});

test('calibration runs once a day from the poll: fits what has labels, then waits a day', async () => {
  const s = await setup({ local: false });
  for (let i = 0; i < D.ADVISORY_UNDER; i++) D.labelDecision(s.db, D.logCall(s.db, { question: 'screen-state', version: 1, type: 'choice', model: 'kev', p: 0.95, answer: 'waiting', subject: 'seed', at: ago(60) }), 'waiting');
  const now = Date.now();
  const first = s.core.calibrateNightly(now);
  assert.ok(first.some(r => r.question === 'screen-state' && !r.advisory), 'fitted');
  assert.ok(s.db.prepare('SELECT 1 FROM decision_calls WHERE question = ?').get('screen-state'));
  assert.equal(s.core.calibrateNightly(now + 3600e3), null, 'an hour later: not due');
  assert.ok(s.core.calibrateNightly(now + 864e5 + 1), 'a day later: due again');
  assert.equal(bd.calibrateDue(null, now), true);
  assert.equal(bd.calibrateDue(new Date(now).toISOString(), now + 864e5 - 1), false);
});

test('report checks: no decision model (or a satellite) → merges as today', async () => {
  const s = await setup({ local: false });
  await s.core.call('report', { text: 'Did half; the rest is TODO' }, s.who);
  await settle();
  assert.deepEqual(s.merged, [5]);
  const d = await setup({ answers: {}, sure: ['report-unfinished'] }); // the model is down
  await d.core.call('report', { text: 'Did half' }, d.who);
  await settle();
  assert.deepEqual(d.merged, [5]);
});

test('the catalogue has the broker questions; failure classes are rules.mjs\'s plus other', () => {
  for (const id of [bd.FAILURE_CLASS, bd.GATE_CLASS, bd.SCREEN_STATE, bd.DIFFICULTY, bd.PROPOSAL_MATCH, ...Object.keys(bd.REPORT_CHECKS)]) assert.ok(cat.has(id), id);
  assert.deepEqual(cat.get(bd.FAILURE_CLASS).options.map(o => o.name), bd.FAILURE_OPTIONS);
  assert.deepEqual(cat.get(bd.DIFFICULTY).options.map(o => o.name), ['easy', 'normal', 'hard']);
});

// ---------- no-new-tests report check (ip_db3752) ----------

const hunk = (file, body) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,1 @@\n${body}\n`;

test('untestedSrcFiles: flags src/ code with no test changes, passes on new tests or modified test bodies', () => {
  const srcEdit = hunk('src/core.mjs', '+const READ_TOOLS = new Set(["read"]);\n+if (event === "PostToolUse") nudge();');
  // No test file changed at all → flagged.
  assert.deepEqual(bd.untestedSrcFiles(srcEdit, ['src/core.mjs', 'test/core.test.mjs']), ['src/core.mjs']);

  // Modified assertion or added line inside an existing test body → passes.
  const assertEdit = hunk('test/pi-worker.test.mjs', '-  assert.deepEqual(got, { tool: null });\n+  assert.deepEqual(got, { tool: undefined });');
  assert.deepEqual(bd.untestedSrcFiles(srcEdit + assertEdit, ['src/core.mjs', 'test/pi-worker.test.mjs']), []);
  const singleLineBodyEdit = hunk('test/core.test.mjs', "-test('a', () => {});\n+test('a', () => { assert.equal(a, 2); });");
  assert.deepEqual(bd.untestedSrcFiles(srcEdit + singleLineBodyEdit, ['src/core.mjs', 'test/core.test.mjs']), []);

  // Adding a new test case → passes.
  const newTest = hunk('test/core.test.mjs', "+test('serial reads nudge after 4 turns', () => {\n+  assert.ok(true);\n+});");
  assert.deepEqual(bd.untestedSrcFiles(srcEdit + newTest, ['src/core.mjs', 'test/core.test.mjs']), []);

  // Pure renames, skipped/todo stubs, comment-only or import-only edits in test files do not satisfy the check.
  const renameTest = hunk('test/core.test.mjs', "-test('old name', () => {\n+test('new name', () => {");
  assert.deepEqual(bd.untestedSrcFiles(srcEdit + renameTest), ['src/core.mjs']);
  const singleLineRename = hunk('test/core.test.mjs', "-test('old', () => { assert.ok(1); });\n+test('new', () => { assert.ok(1); });");
  assert.deepEqual(bd.untestedSrcFiles(srcEdit + singleLineRename), ['src/core.mjs']);
  const skipped = hunk('test/core.test.mjs', "+test.skip('later', () => {});\n+test.todo('also later');");
  assert.deepEqual(bd.untestedSrcFiles(srcEdit + skipped), ['src/core.mjs']);
  const skippedBlock = hunk('test/core.test.mjs', "+test.skip('later', () => {\n+  assert.ok(true);\n+});");
  assert.deepEqual(bd.untestedSrcFiles(srcEdit + skippedBlock), ['src/core.mjs']);
  const testCommentOnly = hunk('test/core.test.mjs', '-test(\'a\', () => {});\n+test(\'a\', () => { /* tweaked */ });\n+// note');
  assert.deepEqual(bd.untestedSrcFiles(srcEdit + testCommentOnly), ['src/core.mjs']);
  const testImportOnly = hunk('test/core.test.mjs', "+import { nudge } from '../src/core.mjs';");
  assert.deepEqual(bd.untestedSrcFiles(srcEdit + testImportOnly), ['src/core.mjs']);

  // Comment-only, deletion-only, non-code under src/, co-located tests, and repos without tests pass.
  const commentsOnly = hunk('src/core.mjs', '+// just a note\n+/* block */\n+ * jsdoc\n-const dead = 1;');
  assert.deepEqual(bd.untestedSrcFiles(commentsOnly, ['src/core.mjs', 'test/a.test.mjs']), []);
  assert.deepEqual(bd.untestedSrcFiles(hunk('src/pi/APPEND_SYSTEM.md', '+Add new tests.')), []);
  const colocated = hunk('src/foo.test.ts', "+it('works', () => {});");
  assert.deepEqual(bd.untestedSrcFiles(srcEdit + colocated), []);
  assert.deepEqual(bd.untestedSrcFiles(srcEdit, ['README.md', 'src/core.mjs']), []);
  assert.deepEqual(bd.untestedSrcFiles(hunk('src/a.py', '+def f(): return 1') + hunk('tests/test_a.py', '+def test_f(): assert f() == 1')), []);
  assert.deepEqual(bd.untestedSrcFiles(hunk('src/a.rs', '+fn f() -> i32 { 1 }\n+#[test]\n+fn f_works() {}')), []);
});

test('no-new-tests report check: warns on report and holds auto-merge without a local model; adding a test merges', async () => {
  const s = await setup({ local: false, spawn: false });
  s.clones.land({ 'src/app.mjs': 'export const a = 1;\n', 'test/app.test.mjs': "test('a', () => {});\n" });
  const { id } = await s.core.call('spawn', { brief: 'add b', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const row = () => s.db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = s.core.authenticate(row().token, 'ADMIN');
  const mails = () => s.db.prepare("SELECT text FROM mail WHERE recipient = ? AND sender = 'hauptling' ORDER BY id").all(id).map(m => m.text);

  // Edit src/ with no test changes (comment-only tweak in test/ does not count).
  s.clones.commit(id, { 'src/app.mjs': 'export const a = 1;\nexport const b = 2;\n', 'test/app.test.mjs': "test('a', () => { /* tweaked */ });\n" });
  const r1 = await s.core.call('report', { text: 'added b' }, who);
  await settle();
  assert.match(r1.warning, /src\/app\.mjs.*no test changes/);
  assert.deepEqual(s.merged, [], 'auto-merge held');
  const rep = s.events().find(e => e.kind === 'report');
  assert.match(rep.text, /warning: changed src\/app\.mjs with no test changes/);
  assert.deepEqual(rep.data.untestedSrc, ['src/app.mjs']);
  let held = s.events().filter(e => e.kind === 'held');
  assert.equal(held.length, 1);
  assert.equal(held[0].quiet, 1);
  assert.equal(held[0].data.check, 'no-new-tests');
  assert.equal(mails().length, 1);
  assert.match(mails()[0], /src\/app\.mjs.*no test changes/);

  // Re-reporting without adding or updating a test holds again and wakes the delegator, with no second mail.
  await s.core.call('report', { text: 'added b (still no test)' }, who);
  await settle();
  held = s.events().filter(e => e.kind === 'held');
  assert.equal(held.length, 2);
  assert.equal(held[1].quiet, 0);
  assert.equal(mails().length, 1);

  // Adding a new test(...) block and reporting again clears the hold and merges.
  s.clones.commit(id, { 'test/app.test.mjs': "test('a', () => { /* tweaked */ });\ntest('b returns 2', () => {});\n" });
  const r2 = await s.core.call('report', { text: 'added test for b' }, who);
  await settle();
  assert.equal(r2.warning, undefined);
  assert.deepEqual(s.merged, [5]);
});

test('no-new-tests report check: modifying an existing test body does not warn or hold', async () => {
  const s = await setup({ local: false, spawn: false });
  s.clones.land({
    'src/app.mjs': 'export const a = 1;\n',
    'test/app.test.mjs': "test('a', () => {\n  assert.equal(a, 1);\n});\n",
  });
  const { id } = await s.core.call('spawn', { brief: 'update a', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const who = s.core.authenticate(s.db.prepare('SELECT token FROM agents WHERE id = ?').get(id).token, 'ADMIN');

  s.clones.commit(id, {
    'src/app.mjs': 'export const a = 2;\n',
    'test/app.test.mjs': "test('a', () => {\n  assert.equal(a, 2);\n});\n",
  });
  const r = await s.core.call('report', { text: 'updated a and its test' }, who);
  await settle();
  assert.equal(r.warning, undefined);
  assert.equal(s.events().filter(e => e.kind === 'held').length, 0);
  assert.deepEqual(s.merged, [5]);
});

test('no-new-tests report check: hauptling merge overrides; partial reports do not warn', async () => {
  const s = await setup({ local: false, spawn: false });
  s.clones.land({ 'src/app.mjs': 'export const a = 1;\n', 'test/app.test.mjs': "test('a', () => {});\n" });
  const { id } = await s.core.call('spawn', { brief: 'refactor', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const who = s.core.authenticate(s.db.prepare('SELECT token FROM agents WHERE id = ?').get(id).token, 'ADMIN');
  s.clones.commit(id, { 'src/app.mjs': 'export const a = 1 + 0;\n' });

  const p = await s.core.call('report', { text: 'wip', status: 'partial' }, who);
  await settle();
  assert.equal(p.warning, undefined);
  assert.equal(s.events().filter(e => e.kind === 'held').length, 0);

  await s.core.call('report', { text: 'pure refactor' }, who);
  await settle();
  assert.deepEqual(s.merged, [], 'held on auto-merge');
  await s.core.call('merge', { agent: id });
  await settle();
  assert.deepEqual(s.merged, [5], 'manual merge overrides');
});

// ---------- brief answers the question (PRD "Decision models for agent-to-agent traffic", item 3) ----------

const BRIEF_Q = 'brief-answers-question';
const askedRows = (db, id) => db.prepare('SELECT question FROM asks WHERE agent = ?').all(id);

test('brief answers: a brief over the size limit is not asked about (the question goes on as it is)', () => {
  assert.equal(BD.briefState('x'.repeat(BD.BRIEF_MAX + 1), 'q'), null);
  assert.equal(BD.briefState('  ', 'q'), null);
  assert.match(BD.briefState('Use src/a.mjs', 'Which file?'), /Brief:\nUse src\/a\.mjs\n\nQuestion:\nWhich file\?/);
});

test('brief answers, advisory: the question goes to the user as before, and the call is kept for its label', async () => {
  const s = await setup({ answers: { [BRIEF_Q]: 'yes' } });
  await s.core.call('ask', { question: 'Which file?', choices: ['a', 'b'] }, s.who); await settle();
  assert.equal(calls(s.db, BRIEF_Q).length, 1, 'asked, logged');
  assert.equal(askedRows(s.db, s.id).length, 1, 'advisory: sent to the user');
  assert.ok(s.db.prepare('SELECT 1 FROM kv WHERE key = ?').get(`brief-call:${s.id}`));
});

test('brief answers, calibrated: a sure yes keeps the question from the user; a --still re-ask sends it and labels the call no', async () => {
  const s = await setup({ answers: { [BRIEF_Q]: 'yes' }, sure: [BRIEF_Q] });
  const r = await s.core.call('ask', { question: 'Which file?', choices: ['a', 'b'] }, s.who); await settle();
  assert.match(r.note, /brief covers this\. Reread it/);
  assert.equal(askedRows(s.db, s.id).length, 0, 'not sent to the user');
  assert.equal(s.events().filter(e => e.kind === 'question').length, 0, 'the delegator is not woken');
  assert.equal(s.row().state, 'working', 'not blocked');
  await s.core.call('ask', { question: 'Which file?', choices: ['a', 'b'], still: true }, s.who); await settle();
  assert.equal(askedRows(s.db, s.id).length, 1, 'the --still re-ask goes through');
  assert.equal(calls(s.db, BRIEF_Q).length, 1, 'the re-ask itself asks no model');
  assert.equal(calls(s.db, BRIEF_Q)[0].truth, 'no');
});

test('brief answers, calibrated: a sure yes and no re-ask, then a report, labels the call yes', async () => {
  const s = await setup({ answers: { [BRIEF_Q]: 'yes' }, sure: [BRIEF_Q] });
  await s.core.call('ask', { question: 'Which file?', choices: ['a', 'b'] }, s.who); await settle();
  await s.core.call('report', { text: 'done' }, s.who); await settle();
  assert.equal(calls(s.db, BRIEF_Q)[0].truth, 'yes');
});

// ---------- padding flags (PRD "Decision models for agent-to-agent traffic", item 4) ----------
const RESTATES_Q = 'restates-broker-facts';
const PADDING_Q = 'padding';
const padRow = (db, id) => db.prepare("SELECT flags FROM message_sizes WHERE agent = ? AND kind = 'report' ORDER BY id DESC LIMIT 1").get(id);

test('padding: the state is the text, bounded; nothing to check for empty text', () => {
  assert.equal(BD.paddingState('  '), null);
  assert.match(BD.paddingState('Fixed the parser.'), /^Message:\nFixed the parser\.$/);
  assert.equal(BD.paddingState('x'.repeat(BD.PAD_MAX + 50)).length, 'Message:\n'.length + BD.PAD_MAX);
});

test('padding: flags are the questions answered yes; only sure ones act', () => {
  const r = { restates: { answer: 'yes', sure: true }, padding: { answer: 'yes', sure: false } };
  assert.deepEqual(BD.padFlags(r), [RESTATES_Q, PADDING_Q]);
  assert.deepEqual(BD.padActs(r), [RESTATES_Q]);
  assert.deepEqual(BD.padFlags({ restates: { answer: 'no' }, padding: { fallback: 'down' } }), []);
  assert.deepEqual(BD.padFlags(null), []);
});

test('padding, advisory: both questions are asked and logged, the flags are recorded, and no line is sent', async () => {
  const s = await setup({ answers: { [RESTATES_Q]: 'yes', [PADDING_Q]: 'yes' } });
  await s.core.call('report', { text: 'Done. Tests passed.' }, s.who); await settle();
  assert.equal(calls(s.db, RESTATES_Q).length, 1, 'restates asked, logged');
  assert.equal(calls(s.db, PADDING_Q).length, 1, 'padding asked, logged');
  assert.equal(padRow(s.db, s.id).flags, `${RESTATES_Q},${PADDING_Q}`);
  assert.deepEqual(s.mails(), [], 'advisory: nothing sent to the worker');
});

test('padding, calibrated: a sure restates yes sends one warning line; an unsure padding yes adds nothing', async () => {
  const s = await setup({ answers: { [RESTATES_Q]: 'yes', [PADDING_Q]: 'yes' }, sure: [RESTATES_Q] });
  await s.core.call('report', { text: 'Done. 12 tests pass, PR #5.' }, s.who); await settle();
  const warn = s.mails();
  assert.equal(warn.length, 1);
  assert.match(warn[0], /^Your report restates what the broker already shows \(tests, PR, cost, files\)\. Say only what changed and why/);
  assert.doesNotMatch(warn[0], /is padded/);
  assert.equal(padRow(s.db, s.id).flags, `${RESTATES_Q},${PADDING_Q}`, 'both flags recorded, advisory or not');
});

test('padding, calibrated: a no answer sends nothing and records no flags', async () => {
  const s = await setup({ answers: { [RESTATES_Q]: 'no', [PADDING_Q]: 'no' }, sure: [RESTATES_Q, PADDING_Q] });
  await s.core.call('report', { text: 'Fixed the parser: the old split dropped the last field.' }, s.who); await settle();
  assert.deepEqual(s.mails(), []);
  assert.equal(padRow(s.db, s.id).flags, null);
});
