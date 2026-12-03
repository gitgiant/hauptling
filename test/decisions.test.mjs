import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { createLocal } from '../src/local.mjs';
import * as D from '../src/decisions.mjs';
import { decide, systemOneQuestion } from '../src/decide.mjs';
import { createDecide } from '../src/flow.mjs';

// PRD "Decision models": the decision job against a fake llama.cpp router answering /v1/systemone.

const BIN = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));

/** Router: kev-4b loaded, openjev unloaded (loads on request), qwen loaded (chat). Answers by question type. */
async function fakeRouter({ status = 200 } = {}) {
  const seen = [];
  let jevLoaded = false;
  const s = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const models = () => ({ data: [{ id: 'openjev', status: { value: jevLoaded ? 'loaded' : 'unloaded' } }, { id: 'kev-4b', status: { value: 'loaded' } }, { id: 'qwen', status: { value: 'loaded' } }] });
    if (url.pathname === '/v1/models' || url.pathname === '/models') return json(200, models());
    if (url.pathname === '/props') return json(200, {});
    if (url.pathname === '/models/load') { jevLoaded = true; return json(200, { success: true }); }
    if (url.pathname === '/v1/systemone') {
      const body = JSON.parse(raw);
      seen.push(body);
      if (status !== 200) return json(status, { error: { message: 'no scoring runner' } });
      // llama.cpp b12887 (probed live): criteria must be an object (noul, choice) or a list of strings (score).
      for (const [name, q] of Object.entries(body.questions)) {
        const ok = q.type === 'score' ? Array.isArray(q.criteria) && q.criteria.every(c => typeof c === 'string') : q.criteria?.constructor === Object;
        if (!ok || 'options' in q || 'levels' in q) return json(400, { error: { message: `questions.${name}: bad "criteria"` } });
      }
      const answers = {};
      for (const [name, q] of Object.entries(body.questions)) {
        if (q.type === 'noul') answers[name] = { noul: /bad/.test(body.state) ? 0.93 : 0.2 };
        if (q.type === 'choice') { const keys = Object.keys(q.criteria); answers[name] = { choice: keys[1], probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 1 ? 0.85 : 0.15 / (keys.length - 1)])), confidence: 0.85 }; }
        if (q.type === 'score') { const n = q.criteria.length; answers[name] = { score: 1.7, legend: q.criteria, probabilities: q.criteria.map((_, i) => (i === n - 1 ? 0.8 : 0.2 / (n - 1))), confidence: 0.8 }; }
      }
      return json(200, { model: body.model, answers, usage: { prompt_tokens: 40 } });
    }
    json(404, { error: 'nope' });
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, seen, close: () => { s.closeAllConnections(); s.close(); } };
}

function setup(url, extra = {}, opts = {}) {
  const db = openDb(':memory:');
  const cfg = { local: { endpoints: [{ name: 'desk', url, models: { openjev: { load: true } }, ...extra }] } };
  const local = createLocal({ db, config: () => cfg, checkTimeoutMs: 300, loadPollMs: 10, ...opts });
  return { db, local };
}

const Q = {
  bad: { type: 'noul', instructions: 'Is the state bad?', criteria: 'bad means broken' },
  kind: { type: 'choice', instructions: 'Which kind?', criteria: { bug: 'a defect', feature: 'a request', chore: 'upkeep' } },
  sev: { type: 'score', instructions: 'How severe?', criteria: ['low', 'mid', 'high'] },
};

test('decision job: several questions of all three types in one /v1/systemone request to the router\'s decision model', async (t) => {
  const f = await fakeRouter();
  t.after(f.close);
  const { db, local } = setup(f.url);
  const r = await local.decide({ state: 'a bad thing', questions: Q, subject: 'agent-1', agent: 'w1' });
  assert.equal(f.seen.length, 1);
  const [body] = f.seen;
  assert.equal(body.model, 'kev-4b');
  assert.equal(body.state, 'a bad thing');
  assert.deepEqual(Object.keys(body.questions), ['bad', 'kind', 'sev']);
  assert.deepEqual(body.questions, {
    bad: { type: 'noul', instructions: Q.bad.instructions, criteria: { yes: 'bad means broken' } },
    kind: { type: 'choice', instructions: Q.kind.instructions, criteria: Q.kind.criteria },
    sev: { type: 'score', instructions: Q.sev.instructions, criteria: ['low', 'mid', 'high'] },
  });
  assert.deepEqual([r.bad.answer, r.bad.p, r.bad.p_yes, r.bad.model], [true, 0.93, 0.93, 'kev-4b']);
  assert.deepEqual([r.kind.answer, r.kind.p], ['feature', 0.85]);
  assert.equal(r.sev.level, 'high');
  assert.ok(Math.abs(r.sev.answer - 1.7) < 1e-9 && r.sev.p === 0.8);
  for (const a of Object.values(r)) assert.deepEqual([a.advisory, a.threshold, a.sure, typeof a.ms, typeof a.id], [true, 0.8, false, 'number', 'number']);
  const rows = db.prepare('SELECT question, version, type, model, answer, subject, agent FROM decision_calls ORDER BY id').all();
  assert.deepEqual(rows.map(x => [x.type, x.model, x.answer, x.subject, x.agent]), [['noul', 'kev-4b', 'yes', 'agent-1', 'w1'], ['choice', 'kev-4b', 'feature', 'agent-1', 'w1'], ['score', 'kev-4b', '1.7', 'agent-1', 'w1']]);
  assert.match(rows[0].question, /^adhoc-[0-9a-f]{10}$/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM local_calls WHERE job = 'decision' AND outcome = 'ok'").get().n, 1);
  // A no for noul: p is that of the answer given.
  const no = await local.decide({ state: 'fine', questions: { bad: Q.bad } });
  assert.deepEqual([no.bad.answer, no.bad.p], [false, 0.8]);
});

test('decision job: hard questions go to the second model (loaded on request); chat jobs never pick a decision model', async (t) => {
  const f = await fakeRouter();
  t.after(f.close);
  const { local } = setup(f.url);
  const r = await local.decide({ state: 'bad', questions: { easy: Q.bad, tough: { ...Q.bad, hard: true } } });
  assert.deepEqual(f.seen.map(b => [b.model, Object.keys(b.questions)]), [['kev-4b', ['easy']], ['openjev', ['tough']]]);
  assert.deepEqual([r.easy.model, r.tough.model], ['kev-4b', 'openjev']);
  // An image in the state goes to the second model too; `model` asks for one.
  await local.decide({ state: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:' } }] }], questions: { q: Q.bad } });
  assert.equal(f.seen.at(-1).model, 'openjev');
  await local.decide({ state: 'x', questions: { q: Q.bad }, model: 'openjev' });
  assert.equal(f.seen.at(-1).model, 'openjev');
  assert.deepEqual((await local.decide({ state: 'x', questions: { q: Q.bad }, model: 'qwen' })).q, { fallback: 'no model', detail: 'qwen isn\'t a usable decision model' });
  assert.equal((await local.choose('triage')).model, 'qwen');
  const listed = (await local.refresh()).endpoints[0].models;
  assert.deepEqual(listed.find(m => m.id === 'kev-4b').jobs, ['decision']);
  assert.ok(!listed.find(m => m.id === 'qwen').jobs.includes('decision'));
});

test('local decisions: the call outcomes of the last 24 h, failures by reason', async (t) => {
  const g = await fakeRouter({ status: 501 });
  t.after(g.close);
  const { local } = setup(g.url);
  await local.decide({ state: 'x', questions: { q: Q.bad } });
  local.setPaused('desk', true);
  await local.decide({ state: 'x', questions: { q: Q.bad } });
  const rows = await local.api('local.decisionOutcomes');
  assert.deepEqual(rows.map(r => [r.outcome, r.n]).sort(), [['error', 1], ['paused', 1]]);
  assert.equal(D.outcomesText(rows), 'Decision calls in the last 24 h: 0 ok of 2 (100% failed: error 1, paused 1).');
  assert.equal(D.outcomesText([]), 'Decision calls in the last 24 h: none.');
  assert.equal(D.outcomesText([{ outcome: 'ok', n: 3 }]), 'Decision calls in the last 24 h: 3 ok of 3 (0% failed).');
});

test('decision job: fallbacks per question (paused, off, error, bad answer, too long), never thrown', async (t) => {
  const f = await fakeRouter();
  t.after(f.close);
  const { local } = setup(f.url);
  local.setPaused('desk', true);
  assert.deepEqual(await local.decide({ state: 'x', questions: Q }), { bad: { fallback: 'paused' }, kind: { fallback: 'paused' }, sev: { fallback: 'paused' } });
  local.setPaused('desk', false);
  local.setJob('decision', false);
  assert.deepEqual((await local.decide({ state: 'x', questions: { q: Q.bad } })).q, { fallback: 'off' });
  local.setJob('decision', true);
  assert.deepEqual((await local.decide({ state: 'x'.repeat(D.STATE_MAX + 1), questions: { q: Q.bad } })).q, { fallback: 'input too long' });
  const g = await fakeRouter({ status: 501 });
  t.after(g.close);
  const lines = [];
  const failing = setup(g.url, {}, { log: (l) => lines.push(l) });
  assert.match((await failing.local.decide({ state: 'x', questions: { q: Q.bad } })).q.detail, /501: no scoring runner/);
  assert.match(lines.join('\n'), /desk decision call failed \(kev-4b\): HTTP 501: no scoring runner/);
  assert.equal(failing.db.prepare("SELECT outcome FROM local_calls WHERE job = 'decision'").get().outcome, 'error');
  assert.deepEqual(D.parseAnswer(D.adhoc(Q.kind), { answer: 'nope' }), null);
  await assert.rejects(local.decide({ state: 'x', questions: { q: 'no-such-question' } }), /no question "no-such-question"/);
});

test('parseAnswer: the response shapes it accepts', () => {
  const noul = D.adhoc(Q.bad), choice = D.adhoc(Q.kind), score = D.adhoc(Q.sev);
  assert.equal(D.parseAnswer(noul, { probabilities: { yes: 0.1, no: 0.9 } }).answer, false);
  assert.equal(D.parseAnswer(noul, { answer: true, confidence: 0.7 }).p_yes, 0.7);
  assert.equal(D.parseAnswer(noul, { type: 'noul', noul: 0.35 }).p_yes, 0.35);
  assert.equal(D.parseAnswer(noul, { type: 'noul', noul: 'no', probabilities: { Yes: 0.25, No: 0.75 } }).p, 0.75);
  assert.equal(D.parseAnswer(choice, { probabilities: [{ name: 'bug', p: 0.6 }, { name: 'feature', p: 0.3 }, { name: 'chore', p: 0.1 }] }).answer, 'bug');
  assert.equal(D.parseAnswer(choice, { answer: 'chore', confidence: 0.55 }).p, 0.55);
  assert.deepEqual([D.parseAnswer(score, { expected: 0.4, confidence: 0.6 }).level, D.parseAnswer(score, { expected: 3, confidence: 1 })], ['low', null]);
});

test('wire format: level definitions go into the level strings; the live answer shapes parse', () => {
  const score = D.adhoc({ type: 'score', instructions: 'How big?', criteria: [{ name: 'lo', means: 'small' }, 'hi'] });
  assert.deepEqual(D.requestBody('s', [{ name: 'q', q: score }]).questions.q.criteria, ['lo: small', 'hi']);
  const s = D.parseAnswer(score, { score: 0.25, legend: ['lo: small', 'hi'], probabilities: { hi: 0.25, 'lo: small': 0.75 }, confidence: 0.75 });
  assert.deepEqual([s.answer, s.level, s.p, s.probabilities], [0.25, 'lo', 0.75, { lo: 0.75, hi: 0.25 }]);
  const n = D.parseAnswer(D.adhoc(Q.bad), { noul: 0.1 });
  assert.deepEqual([n.answer, n.p, n.p_yes], [false, 0.9, 0.1]);
  const c = D.parseAnswer(D.adhoc(Q.kind), { choice: 'chore', probabilities: { bug: 0.1, feature: 0.2, chore: 0.7 }, confidence: 0.7 });
  assert.deepEqual([c.answer, c.p, c.confidence], ['chore', 0.7, 0.7]);
});

test('catalogue: validation and loading; the shipped questions are valid', () => {
  assert.deepEqual(D.questionErrors({ id: 'a', type: 'noul', instructions: 'Q?', criteria: 'yes if', version: 1 }), []);
  const errs = (q) => D.questionErrors(q).join(' | ');
  assert.match(errs({ id: 'A b', type: 'noul', instructions: 'Q', criteria: 'c', version: 1 }), /id:/);
  assert.match(errs({ id: 'a', type: 'maybe', instructions: 'Q', version: 1 }), /type: one of noul, choice, score/);
  assert.match(errs({ id: 'a', type: 'noul', instructions: 'Q', criteria: 'c', version: 0 }), /version/);
  assert.match(errs({ id: 'a', type: 'noul', instructions: 'Q', version: 1 }), /criteria: text/);
  assert.match(errs({ id: 'a', type: 'choice', instructions: 'Q', criteria: { only: 'one' }, version: 1 }), /2–26 options/);
  assert.match(errs({ id: 'a', type: 'choice', instructions: 'Q', criteria: { x: 'a', y: '' }, version: 1 }), /needs a definition/);
  assert.match(errs({ id: 'a', type: 'score', instructions: 'Q', criteria: Array.from({ length: 11 }, (_, i) => `l${i}`), version: 1 }), /2–10 levels/);
  assert.match(errs({ id: 'a', type: 'noul', instructions: 'Q', criteria: 'c', version: 1, hard: 'yes', extra: 1 }), /hard: true or false.*unknown field\(s\): extra/);
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'));
  writeFileSync(join(dir, 'good.json'), JSON.stringify({ id: 'good', type: 'score', instructions: 'Q', criteria: [{ name: 'lo', means: 'small' }, 'hi'], version: 2, hard: true }));
  assert.deepEqual(D.loadCatalogue(dir).get('good'), { id: 'good', type: 'score', instructions: 'Q', version: 2, hard: true, levels: [{ name: 'lo', means: 'small' }, { name: 'hi', means: '' }] });
  writeFileSync(join(dir, 'other.json'), JSON.stringify({ id: 'good', type: 'noul', instructions: 'Q', criteria: 'c', version: 1 }));
  writeFileSync(join(dir, 'broken.json'), '{');
  assert.throws(() => D.loadCatalogue(dir), /broken\.json: not JSON.*other\.json: id "good" must match the file name/);
  assert.equal(D.loadCatalogue(join(dir, 'none')).size, 0);
  const shipped = D.loadCatalogue();
  assert.ok(shipped.size >= 3 && shipped.has('report-unfinished') && shipped.get('screen-state').type === 'choice');
  // Catalogue questions by id; the same inline question always gets the same id.
  const [a, b] = D.resolveQuestions(['report-unfinished', { ...Q.bad }], shipped);
  assert.deepEqual([a.name, a.q.version, b.q.id], ['report-unfinished', 1, D.adhoc(Q.bad).id]);
});

test('calibration: advisory until 30 labels, then a threshold fitted for the target precision per question × version × model', async (t) => {
  assert.deepEqual(D.fitThreshold([...Array(9)].map((_, i) => ({ p: 0.99 - i * 0.01, right: true })).concat([{ p: 0.5, right: false }, { p: 0.4, right: false }]), 0.95), { threshold: 0.91, precision: 1, support: 9 });
  assert.equal(D.fitThreshold([{ p: 0.9, right: false }, { p: 0.8, right: true }]).threshold, null);
  const f = await fakeRouter();
  t.after(f.close);
  const dir = mkdtempSync(join(tmpdir(), 'decisions-'));
  writeFileSync(join(dir, 'is-bad.json'), JSON.stringify({ id: 'is-bad', ...Q.bad, version: 1 }));
  const { db, local } = setup(f.url, {}, { catalogueDir: dir });
  const ids = [];
  for (let i = 0; i < 30; i++) {
    const r = await local.decide({ state: i % 3 ? 'bad' : 'fine', questions: ['is-bad'] });
    ids.push([r['is-bad'].id, i % 3 ? 'yes' : 'no']);
  }
  const before = (await local.decide({ state: 'bad', questions: ['is-bad'] }))['is-bad'];
  assert.deepEqual([before.advisory, before.threshold, before.sure], [true, 0.8, false]);
  for (const [id, truth] of ids.slice(0, 29)) D.labelDecision(db, id, truth);
  assert.equal(D.thresholdFor(db, 'is-bad', 1, 'kev-4b').advisory, true);
  assert.throws(() => D.labelDecision(db, ids[29][0], 'maybe'), /yes or no/);
  await local.api('local.label', { id: ids[29][0], truth: ids[29][1] });
  const after = (await local.decide({ state: 'bad', questions: ['is-bad'] }))['is-bad'];
  assert.deepEqual([after.advisory, after.threshold, after.sure], [false, 0.8, true]); // the lowest p the model gave, all right
  const cal = await local.api('local.calibrate', { question: 'is-bad', target: 0.95 });
  assert.deepEqual(cal.map(c => [c.question, c.model, c.advisory, c.labelled, c.threshold]), [['is-bad', 'kev-4b', false, 30, 0.8]]);
  const listed = await local.api('local.decisions');
  assert.match(D.summaryText(listed), /is-bad v1\s+noul\s+kev-4b\s+32 calls\s+30 labelled\s+threshold 0\.8/);
  assert.equal(local.decisionChips()[0].calls, 32);
  // A new version starts advisory again.
  writeFileSync(join(dir, 'is-bad.json'), JSON.stringify({ id: 'is-bad', ...Q.bad, version: 2 }));
  assert.equal(D.thresholdFor(db, 'is-bad', 2, 'kev-4b').advisory, true);
});

test('flows: decide.yesno/choice/score ask the decision model first, mapped to noul/choice/score', async (t) => {
  assert.deepEqual(systemOneQuestion({ kind: 'yesno', means: 'broken' }), { type: 'noul', instructions: 'Is this true of the input?', criteria: 'broken' });
  assert.deepEqual(Object.keys(systemOneQuestion({ kind: 'choice', options: [{ name: 'a', means: 'x' }, { name: 'b', means: '' }] }).criteria), ['a', 'b', 'none']);
  assert.deepEqual(systemOneQuestion({ kind: 'score', means: 'm', range: [1, 5] }).criteria, ['1', '2', '3', '4', '5']);
  assert.equal(systemOneQuestion({ kind: 'score', means: 'm', range: [0, 100] }), null);
  const f = await fakeRouter();
  t.after(f.close);
  const { local } = setup(f.url);
  const d = createDecide({ ask: (q) => decide(local, q, { agent: 'w1' }) });
  assert.deepEqual(await d.yesno('very bad', { means: 'broken' }), { answer: true, p: 0.93, model: 'kev-4b' });
  assert.equal((await d.choice('x', { up: { means: 'rising' }, down: { means: 'falling' } })).answer, 'down');
  assert.equal(Object.keys(f.seen.at(-1).questions.q.criteria).length, 3);
  assert.equal((await d.score('x', { means: 'severity' }, [1, 3])).answer, 2.7);
  assert.deepEqual(await d.yesno('fine', { means: 'broken' }), { answer: false, p: 0.8, model: 'kev-4b' });
  // No decision model on the endpoint: the chat model answers (job decide).
  const chat = { decide: async ({ questions }) => Object.fromEntries(Object.keys(questions).map(k => [k, { fallback: 'no model' }])), call: async () => ({ text: '{"answer": "yes", "p": 0.9}', model: 'qwen' }) };
  assert.deepEqual(await decide(chat, { kind: 'yesno', input: 'x', means: 'm' }), { answer: true, p: 0.9, model: 'qwen' });
  // A calibrated question's own threshold wins over the flow's; "none" is needs a look.
  const calibrated = { decide: async () => ({ q: { answer: true, p: 0.85, model: 'kev-4b', advisory: false, threshold: 0.9 } }) };
  await assert.rejects(createDecide({ ask: (q) => decide(calibrated, q) }).yesno('x', { means: 'm' }), /unsure \(p 0\.85, calibrated threshold 0\.9\)/);
  const none = { decide: async () => ({ q: { answer: 'none', p: 0.99, model: 'kev-4b', advisory: true } }) };
  assert.deepEqual(await decide(none, { kind: 'choice', input: 'x', options: [{ name: 'a', means: 'x' }] }), { fallback: 'no option fits' });
});

test('CLI argument parsing: ordered question flags', () => {
  const o = D.parseDecideArgs(['--noul', 'bad?', '--hard', '--choice', 'kind', '--option', 'a=x', '--option', 'b=y', '--name', 'k', '--score', 'sev', '--level', 'low', '--level', 'high=very', '--question', 'screen-state', 'some', 'text']);
  assert.equal(o.text, 'some text');
  assert.deepEqual(D.decideQuestions(o), {
    q1: { type: 'noul', instructions: 'bad?', criteria: 'bad?', hard: true },
    k: { type: 'choice', instructions: 'kind', criteria: { a: 'x', b: 'y' } },
    q3: { type: 'score', instructions: 'sev', criteria: [{ name: 'low', means: '' }, { name: 'high', means: 'very' }] },
    'screen-state': 'screen-state',
  });
  assert.throws(() => D.parseDecideArgs(['--option', 'a=b']), /goes after --noul/);
  assert.throws(() => D.parseDecideArgs(['--noul', 'q', '--option', 'a=b']), /--option is for --choice/);
  assert.throws(() => D.decideQuestions(D.parseDecideArgs(['text'])), /no questions/);
  assert.deepEqual(D.decideQuestions(D.parseDecideArgs(['--questions', JSON.stringify({ x: Q.bad })])), { x: Q.bad });
});

/** A fake broker answering `decision.ask` with a real createLocal (or none: a satellite). */
async function fakeBroker(local) {
  const s = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url !== '/api/decision.ask' || req.headers.authorization !== 'Bearer tok') return send(403, { error: 'no' });
    try { send(200, { ok: true, result: await D.brokerAsk(local, JSON.parse(raw), { agent: 'w1' }) }); } catch (e) { send(500, { error: e.message }); }
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, close: () => { s.closeAllConnections(); s.close(); } };
}
const cli = (broker, args, input = '') => new Promise((resolve) => {
  const p = spawn(process.execPath, [BIN, 'decide', ...args], { env: { ...process.env, HAUPTLING_BROKER: broker, HAUPTLING_TOKEN: 'tok', HAUPTLING_AGENT: 'w1', NODE_NO_WARNINGS: '1' } });
  let out = '', err = '';
  p.stdout.on('data', c => { out += c; });
  p.stderr.on('data', c => { err += c; });
  p.on('close', (code) => resolve({ code, out, err }));
  p.stdin.end(input);
});

test('CLI: hauptling decide answers (exit 0), needs a look when unavailable (exit 3), --each over JSONL', async (t) => {
  const f = await fakeRouter();
  t.after(f.close);
  const { local } = setup(f.url);
  const b = await fakeBroker(local);
  t.after(b.close);
  const ok = await cli(b.url, ['--noul', 'Is it bad?', '--criteria', 'broken', '--name', 'bad', 'a', 'bad', 'thing']);
  assert.equal(ok.code, 0, ok.err);
  const j = JSON.parse(ok.out);
  assert.deepEqual([j.bad.answer, j.bad.p, j.bad.model], [true, 0.93, 'kev-4b']);
  const stdin = await cli(b.url, ['--choice', 'Which?', '--option', 'a=x', '--option', 'b=y'], 'from stdin');
  assert.equal(JSON.parse(stdin.out).q1.answer, 'b');
  assert.equal(f.seen.at(-1).state, 'from stdin');
  const dir = mkdtempSync(join(tmpdir(), 'decide-'));
  writeFileSync(join(dir, 'in.jsonl'), `"bad one"\n{"state": "fine", "subject": "s2"}\n`);
  const each = await cli(b.url, ['--noul', 'bad?', '--each', join(dir, 'in.jsonl')]);
  assert.equal(each.code, 0);
  assert.deepEqual(each.out.trim().split('\n').map(l => JSON.parse(l).q1.answer), [true, false]);
  assert.match(each.err, /line 2: needs a look: q1 \(p 0\.8 .*advisory\)|^$/);
  local.setPaused('desk', true);
  const paused = await cli(b.url, ['--noul', 'bad?', 'x']);
  assert.equal(paused.code, 3);
  assert.match(paused.err, /needs a look: q1 \(no answer: paused\)/);
  const sat = await fakeBroker(null);
  t.after(sat.close);
  assert.equal((await cli(sat.url, ['--noul', 'bad?', 'x'])).code, 3);
  const gone = await cli('http://127.0.0.1:1', ['--noul', 'bad?', 'x']);
  assert.deepEqual([gone.code, /needs a look: no decision model/.test(gone.err)], [3, true]);
  const bad = await cli(b.url, ['--option', 'a=b']);
  assert.equal(bad.code, 1);
});
