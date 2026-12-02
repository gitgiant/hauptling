import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createLocal, listText } from '../src/local.mjs';
import * as judge from '../src/judge.mjs';
import * as triage from '../src/triage.mjs';
import { triageRows } from '../web/dashboard/improve.js';

// PRD "Local models", phase 1 triage and summary: the local model is faked (`local.call` answers or falls back).
const answer = (failed = []) => JSON.stringify(Object.fromEntries(judge.RUBRICS.map(r => [r, { verdict: failed.includes(r) ? 'likely failed' : 'fine', note: `${r} note` }])));
const fakeLocal = (reply) => { const calls = []; return { calls, async call(job, o) { calls.push({ job, ...o }); return reply(job, o); } }; };
const transcript = (n, size = 400) => ({ messages: [], tools: [], ...{ messages: Array.from({ length: n }, (_, i) => ({ i, role: 'assistant', text: `step ${i} ${'x'.repeat(size)}` })) } });
const meta = { agent: 'a1', role: 'impl', brief: 'Fix the parser', metrics: {}, hits: [{ lint: 'serial-reads', note: 'three in a row' }] };

/** A measured agent as the draw left it: reason 'sample', 'flagged' or 'none' (unpicked). */
function queued(db, agent, reason) {
  judge.considerAgent(db, { agent, has_transcript: 1, flagged: reason === 'flagged' }, { rand: () => (reason === 'sample' ? 0 : 0.99) });
}
const row = (db, agent) => db.prepare('SELECT * FROM judge_queue WHERE agent = ?').get(agent);
const verdicts = (failed = []) => ({ model: 'qwen', verdicts: triage.parseTriage(answer(failed)) });

test('triage: a call with the condensed transcript and rubrics; a verdict per rubric, or a fallback', async () => {
  const local = fakeLocal(() => ({ text: `\`\`\`json\n${answer(['tests'])}\n\`\`\``, model: 'qwen' }));
  const r = await triage.triage(local, transcript(3), meta);
  assert.equal(r.model, 'qwen');
  assert.deepEqual(r.verdicts.map(v => [v.rubric, v.failed]), [['efficiency', false], ['tests', true], ['code', false], ['procedure', false]]);
  const [c] = local.calls;
  assert.deepEqual([c.job, c.agent, c.json, c.timeoutMs > 0], ['triage', 'a1', true, true]);
  for (const k of judge.RUBRICS) assert.match(c.messages[0].content, new RegExp(`- ${k}: `));
  assert.match(c.messages[1].content, /^# a1[\s\S]*lint serial-reads[\s\S]*Fix the parser/);
  assert.deepEqual(await triage.triage(fakeLocal(() => ({ fallback: 'down' })), transcript(3), meta), { fallback: 'down' });
  assert.deepEqual(await triage.triage(fakeLocal(() => ({ text: '{"efficiency":{"verdict":"fine"}}' })), transcript(3), meta), { fallback: 'bad answer' });
});

test('escalation: likely failed queues an unpicked agent; the sample, flags and judged agents stay as they are', () => {
  const db = openDb(':memory:');
  for (const [a, reason] of [['u1', 'none'], ['u2', 'none'], ['s', 'sample'], ['f', 'flagged']]) queued(db, a, reason);
  assert.equal(triage.recordTriage(db, 'u1', verdicts(['code'])), true);
  assert.deepEqual([row(db, 'u1').reason, row(db, 'u1').done_at, row(db, 'u1').outcome], ['triage', null, null]);
  assert.equal(triage.recordTriage(db, 'u2', verdicts()), false);
  assert.equal(row(db, 'u2').outcome, 'unpicked');
  for (const a of ['s', 'f']) { const before = row(db, a); assert.equal(triage.recordTriage(db, a, verdicts(['code'])), false); assert.deepEqual(row(db, a), before); }
  assert.deepEqual(judge.waiting(db).map(r => r.agent).sort(), ['f', 's', 'u1']);
  assert.deepEqual(triage.triageOf(db, 's').filter(v => v.failed).map(v => [v.rubric, v.model]), [['code', 'qwen']]);
});

test('quality on the sample; over 30% misses across the last 30 stops escalating until `local set triage on`', () => {
  const db = openDb(':memory:');
  let n = 0;
  /** A sampled agent, triaged and then judged; at: when it was judged. */
  function judged(alarm, failed, at = new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString()) {
    const a = `a${n++}`;
    queued(db, a, 'sample');
    triage.recordTriage(db, a, verdicts(alarm ? ['code'] : []));
    db.prepare("UPDATE judge_queue SET judge = 'j', done_at = ?, outcome = 'scored' WHERE agent = ?").run(at, a);
    db.prepare("INSERT INTO scores (agent, rubric, label, reason, judge, at) VALUES (?, 'tests', ?, 'r', 'j', ?)").run(a, failed ? 0.4 : 1, at);
  }
  for (let i = 0; i < 12; i++) judged(false, i < 7); // 7 misses of what will be 20 called fine: 35%
  for (let i = 0; i < 8; i++) judged(false, false);
  for (let i = 0; i < 9; i++) judged(true, i < 6);
  assert.equal(triage.checkQuality(db), null, 'only 29 so far');
  judged(true, true);
  const [m] = triage.quality(db).models;
  assert.deepEqual([m.model, m.agents, m.fine, m.missed, m.alarms, m.false_alarms], ['qwen', 30, 20, 7, 10, 3]);
  assert.deepEqual(triageRows(triage.quality(db)), [{ model: 'qwen', agents: 30, misses: '35% (7/20)', alarms: '30% (3/10)' }]);
  assert.match(triage.qualityText(triage.quality(db)), /misses 35% \(7\/20 called fine\), false alarms 30%/);

  assert.match(triage.checkQuality(db, '2026-12-02T00:00:00.000Z'), /stops escalating.*7 of the 20.*local set triage on/);
  assert.equal(triage.checkQuality(db), null, 'said once');
  queued(db, 'u', 'none');
  assert.equal(triage.recordTriage(db, 'u', verdicts(['code'])), false, 'no escalation while stopped');
  assert.equal(row(db, 'u').outcome, 'unpicked');
  const local = createLocal({ db, config: () => ({ local: { endpoints: [{ name: 'd', url: 'http://127.0.0.1:1' }] } }), now: () => Date.UTC(2026, 11, 2) });
  assert.match(listText({ ...local.list(), usage: { jobs: [] } }), /Triage doesn't escalate \(missed 7\/20/);
  assert.equal(local.setJob('triage', true).resumed, true);
  assert.equal(triage.stopped(db), null);
  assert.equal(triage.checkQuality(db), null, 'counted afresh from the re-enable');
  assert.equal(triage.recordTriage(db, 'u', verdicts(['code'])), true);
});

test('summary: a long transcript keeps its header and end verbatim and says who summarised the middle', async () => {
  const t = transcript(60);
  const local = fakeLocal(() => ({ text: 'Re-read x [3][9].', model: 'qwen' }));
  const r = await judge.condenseSummarized(t, meta, { local });
  assert.equal(r.model, 'qwen');
  assert.match(r.text, /^# a1\n[\s\S]*lint serial-reads: three in a row[\s\S]*Fix the parser[\s\S]*summarised by local model qwen[\s\S]*Re-read x \[3\]\[9\]\./);
  assert.match(r.text, /\[59\] assistant: step 59 x{400}/);
  assert.doesNotMatch(r.text, /step 5 x/);
  assert.ok(r.text.length < judge.SUMMARY_OVER + 2000, String(r.text.length));
  const [c] = local.calls;
  assert.deepEqual([c.job, c.agent], ['summary', 'a1']);
  assert.match(c.messages[1].content, /^\[0\] assistant: step 0/);
  assert.doesNotMatch(c.messages[1].content, /step 59 /);
  assert.ok(c.messages[1].content.length <= judge.SUMMARY_INPUT + 100);
});

test('summary: short transcripts are not sent; a fallback gives the condensed transcript as before', async () => {
  const local = fakeLocal(() => ({ fallback: 'timeout' }));
  const short = await judge.condenseSummarized(transcript(5), meta, { local });
  assert.deepEqual([short.text, local.calls.length], [judge.condense(transcript(5), meta), 0]);
  const long = await judge.condenseSummarized(transcript(60), meta, { local });
  assert.deepEqual([long.text, long.fallback], [judge.condense(transcript(60), meta), 'timeout']);
  assert.equal((await judge.condenseSummarized(transcript(60), meta, {})).text, judge.condense(transcript(60), meta));
});
