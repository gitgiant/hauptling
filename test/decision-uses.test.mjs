import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as D from '../src/decisions.mjs';
import * as judge from '../src/judge.mjs';
import * as triage from '../src/triage.mjs';
import * as candidates from '../src/candidates.mjs';

// PRD "Decision models", triage first pass and lint candidates: `local.decide` and the chat model are faked.
const meta = (agent) => ({ agent, role: 'impl', brief: 'Fix the parser', metrics: {}, hits: [] });
const transcript = { messages: [{ i: 0, role: 'assistant', text: 'on it' }], tools: [], turns: [] };

/**
 * `local` with both models: decide answers p_yes per question id (`yes`), logging each call like the real one
 * (calibrated unless named in `advisory`); the chat call says every asked rubric in `chatFails` likely failed.
 */
function fakeLocal(db, { yes = {}, advisory = [], chatFails = [], down = null, chatDown = false } = {}) {
  const chat = [], asked = [];
  return {
    chat, asked,
    async decide({ state, questions, subject, agent }) {
      asked.push({ state, questions, subject, agent });
      const entries = Array.isArray(questions) ? questions.map(q => [q, q]) : Object.entries(questions);
      return Object.fromEntries(entries.map(([name, q]) => {
        if (down) return [name, { fallback: down }];
        const p = typeof yes === 'function' ? yes(q, subject) : yes[q] ?? 0.1;
        const id = D.logCall(db, { question: q, version: 1, type: 'noul', model: 'kev', p: Math.max(p, 1 - p), answer: p >= 0.5 ? 'yes' : 'no', subject, agent, at: '2026-12-02T00:00:00.000Z' });
        const adv = advisory === true || advisory.includes(q);
        return [name, { p_yes: p, id, model: 'kev', advisory: adv, threshold: 0.8 }];
      }));
    },
    async call(_job, o) {
      const rubrics = judge.RUBRICS.filter(r => o.messages[0].content.includes(`- ${r}: `));
      chat.push(rubrics);
      if (chatDown) return { fallback: 'down' };
      return { model: 'qwen', text: JSON.stringify(Object.fromEntries(rubrics.map(r => [r, { verdict: chatFails.includes(r) ? 'failed' : 'fine', note: `${r} why` }]))) };
    },
  };
}
const queued = (db, agent, reason = 'none') => judge.considerAgent(db, { agent, has_transcript: 1, flagged: false }, { rand: () => (reason === 'sample' ? 0 : 0.99) });
const row = (db, agent) => db.prepare('SELECT * FROM judge_queue WHERE agent = ?').get(agent);
async function run(db, local, agent, reason) {
  queued(db, agent, reason);
  const r = await triage.screen(db, local, transcript, meta(agent));
  return { r, escalated: r.decisions ? triage.recordTriage(db, agent, r, '2026-12-02T00:00:00.000Z') : false };
}

test('the catalogue has a noul per rubric and the lint candidate questions', () => {
  const c = D.loadCatalogue();
  for (const id of [...judge.RUBRICS.map(triage.questionId), ...candidates.QUESTIONS]) assert.equal(c.get(id)?.type, 'noul', id);
});

test('advisory: all four questions in one request, logged only; the chat model screens every agent as before', async () => {
  const db = openDb(':memory:');
  const local = fakeLocal(db, { yes: { 'triage-code': 0.99 }, advisory: true });
  const { escalated } = await run(db, local, 'a1');
  assert.equal(local.asked.length, 1);
  assert.deepEqual(Object.values(local.asked[0].questions), judge.RUBRICS.map(triage.questionId));
  assert.equal(local.asked[0].subject, 'a1');
  assert.deepEqual(local.chat, [judge.RUBRICS]);
  assert.equal(escalated, false, 'an advisory yes has no effect');
  assert.deepEqual(triage.decisionsOf(db, 'a1').map(d => [d.active, d.flagged]), Array(4).fill([0, 0]));
  assert.equal((await run(db, fakeLocal(db, { advisory: true, chatFails: ['tests'] }), 'a2')).escalated, true);
});

test('calibrated: only rubrics at or over the threshold get chat triage for the reason, then the queue', async () => {
  const db = openDb(':memory:');
  const fine = fakeLocal(db, { yes: { 'triage-code': 0.79 }, chatFails: judge.RUBRICS });
  assert.equal((await run(db, fine, 'a1')).escalated, false);
  assert.deepEqual(fine.chat, []);
  const flag = fakeLocal(db, { yes: { 'triage-code': 0.8 } }); // chat disagreeing doesn't take the flag back
  assert.equal((await run(db, flag, 'a2')).escalated, true);
  assert.deepEqual(flag.chat, [['code']]);
  assert.equal(row(db, 'a2').reason, 'triage');
  assert.deepEqual(triage.triageOf(db, 'a2').map(v => [v.rubric, v.reason_only, v.note]), [['code', 1, 'code why']]);
  assert.equal((await run(db, fakeLocal(db, { yes: { 'triage-tests': 0.9 }, chatDown: true }), 'a3')).escalated, true, 'no reason, still queued');
});

test('mixed and unavailable: uncalibrated rubrics go to the chat model; no decision model leaves chat triage', async () => {
  const db = openDb(':memory:');
  const mixed = fakeLocal(db, { advisory: ['triage-tests'], yes: { 'triage-code': 0.95 }, chatFails: ['tests'] });
  assert.equal((await run(db, mixed, 'a1')).escalated, true);
  assert.deepEqual(mixed.chat, [['tests', 'code']]);
  const down = fakeLocal(db, { down: 'no model', chatFails: ['procedure'] });
  assert.equal((await run(db, down, 'a2')).escalated, true);
  assert.deepEqual(down.chat, [judge.RUBRICS]);
  assert.deepEqual((await run(db, fakeLocal(db, { down: 'down', chatDown: true }), 'a3')).r, { fallback: 'down' });
  db.prepare("INSERT INTO kv (key, value) VALUES ('local:off:triage', '1')").run();
  assert.deepEqual(await triage.screen(db, mixed, transcript, meta('a4')), { fallback: 'off' });
});

/** The paid judge's labels for an agent, as a submission stores them. */
function score(db, agent, labels, at = '2026-12-03T00:00:00.000Z') {
  db.prepare("UPDATE judge_queue SET judge = 'j', done_at = ?, outcome = 'scored' WHERE agent = ?").run(at, agent);
  for (const [r, l] of Object.entries(labels)) db.prepare('INSERT INTO scores (agent, rubric, label, reason, judge, at) VALUES (?, ?, ?, ?, ?, ?)').run(agent, r, l, 'r', 'j', at);
}

test('paid scores label the decision answers: failed under 0.5, no label for insufficient evidence', async () => {
  const db = openDb(':memory:');
  await run(db, fakeLocal(db, {}), 'a1', 'sample');
  score(db, 'a1', { efficiency: 0.4, tests: 0.8, code: null });
  assert.equal(triage.labelFromScores(db, 'a1'), 2);
  const truth = Object.fromEntries(db.prepare('SELECT question, truth FROM decision_calls').all().map(r => [r.question, r.truth]));
  assert.deepEqual(truth, { 'triage-efficiency': 'yes', 'triage-tests': 'no', 'triage-code': null, 'triage-procedure': null });
});

test('miss rate and auto-off per path: the decision path stops on its own and the chat model screens again', async () => {
  const db = openDb(':memory:');
  for (let i = 0; i < triage.WINDOW; i++) {
    await run(db, fakeLocal(db, {}), `a${i}`, 'sample'); // calibrated, all fine
    score(db, `a${i}`, { code: i < 12 ? 0.2 : 1 });
  }
  const q = triage.quality(db);
  assert.deepEqual(q.models, [], 'the chat model screened none of them');
  assert.deepEqual([q.decision.models[0].model, q.decision.models[0].missed, q.decision.models[0].fine], ['kev', 12, 30]);
  assert.equal(triage.checkQuality(db), null);
  assert.match(triage.checkQuality(db, '2026-12-04T00:00:00.000Z', 'decision'), /decision triage stops escalating.*12 of the 30/);
  assert.equal(triage.stopped(db), null);
  assert.match(triage.qualityText(triage.quality(db)), /Decision model triage[\s\S]*misses 40%[\s\S]*Decision triage escalation is off/);
  const local = fakeLocal(db, { yes: { 'triage-code': 0.99 } });
  assert.equal((await run(db, local, 'b1')).escalated, false);
  assert.deepEqual(local.chat, [judge.RUBRICS]);
  assert.equal(triage.resume(db), true);
  assert.equal((await run(db, local, 'b2')).escalated, true);
});

const call = (i, turn, kind, command, extra = {}) => ({ i, turn, kind, name: kind, command, args: {}, read: null, edits: null, result: 'out', resultChars: 100, error: false, ...extra });
const session = {
  messages: [], turns: [{}, {}, {}, {}],
  tools: [call(0, 0, 'read', 'cat a.mjs', { read: { path: 'a.mjs', whole: true } }), call(1, 1, 'edit', null, { edits: ['b.mjs'] }), call(2, 3, 'read', 'cat a.mjs', { read: { path: 'a.mjs', whole: true } })],
};

test('lint candidates: one request per non-trivial turn; turns at or over the threshold grouped per question', async () => {
  const db = openDb(':memory:');
  assert.deepEqual(candidates.turnsOf(session).map(x => x.turn), [0, 3], 'edit-only and tool-less turns are skipped');
  const local = fakeLocal(db, { advisory: true, yes: (q, subject) => (q === 'lint-redundant-reread' && subject === 'a1#3' ? 0.9 : q === 'lint-big-output' ? 0.85 : 0.3) });
  assert.deepEqual(await candidates.scan(db, local, session, { agent: 'a1', endedAt: 'e1' }), { asked: 2, found: 3 });
  assert.deepEqual(local.asked.map(a => [a.subject, a.questions]), [['a1#0', candidates.QUESTIONS], ['a1#3', candidates.QUESTIONS]]);
  assert.match(local.asked[1].state, /Before this turn[\s\S]*\[0\] read cat a\.mjs[\s\S]*## This turn\n\[2\]/);
  const groups = candidates.grouped(db);
  assert.deepEqual(groups.map(g => [g.question, g.turns, g.agents, g.advisory]), [['lint-big-output', 2, 1, true], ['lint-redundant-reread', 1, 1, true]]);
  assert.equal(groups[1].examples[0].turn, 3);
  assert.match(candidates.candidatesText({ groups }), /redundant re-read \(lint-redundant-reread\): 1 turn\(s\) in 1 agent\(s\), advisory\n  a1 turn 3 p 0\.9/);
  assert.equal(candidates.scanned(db, 'a1', 'e1'), true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM scores').get().n, 0);
  assert.match(judge.scoreBrief({ items: [{ agent: 'a1', file: 'a1.md' }], proposals: [], candidates: groups }), /## Lint candidates[\s\S]*redundant re-read: 1 turn\(s\)[\s\S]*- a1: \[2\]/);
  assert.doesNotMatch(judge.scoreBrief({ items: [], proposals: [] }), /Lint candidates/);
});

test('lint candidates: a model that cannot be asked leaves the transcript for later', async () => {
  const db = openDb(':memory:');
  assert.deepEqual(await candidates.scan(db, fakeLocal(db, { down: 'paused' }), session, { agent: 'a1', endedAt: 'e1' }), { fallback: 'paused' });
  assert.equal(candidates.scanned(db, 'a1', 'e1'), false);
});
