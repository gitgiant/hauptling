import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { isQuietEvent } from '../src/core.mjs';
import { createDecide, createRun } from '../src/flow.mjs';
import { decide, DECIDE_INPUT_MAX } from '../src/decide.mjs';
import { failureDigest, failureText, DIGEST_OVER, DIGEST_CHARS } from '../src/digest.mjs';
import { createLocal } from '../src/local.mjs';
import { plannerDigest } from '../src/goals.mjs';
import { setup, settle } from './goal-fakes.mjs';

// PRD "Local models", phase 1 flow decide backend and digests: the local model is faked (`local.call` answers or falls back).
const fakeLocal = (reply) => { const calls = []; return { calls, async call(job, o) { calls.push({ job, ...o }); return reply(job, o); } }; };
const says = (answer, p) => fakeLocal(() => ({ text: JSON.stringify({ answer, p }), model: 'qwen' }));
/** createDecide asking the broker's side, as a worker's flow does over `flow.decide`. */
const deciding = (local) => createDecide({ ask: (q) => decide(local, q, { agent: 'w1' }) });

test('decide: the code test settles what it can without a model', async () => {
  const local = says('yes', 1);
  const d = deciding(local);
  assert.deepEqual(await d.yesno('an error', { when: /error/, means: 'a failure' }), { answer: true, p: 1 });
  assert.deepEqual(await d.yesno(3, { when: (n) => n > 5, means: 'big' }), { answer: false, p: 1 });
  assert.deepEqual(await d.yesno('fine', /error/), { answer: false, p: 1 });
  assert.deepEqual(await d.choice('warn: x', { error: /^err/, warning: { when: /^warn/, means: 'a warning' } }), { answer: 'warning', p: 1 });
  assert.deepEqual(await d.score('abcd', { when: (s) => s.length, means: 'length' }, [0, 10]), { answer: 4, p: 1 });
  await assert.rejects(d.score('abcd', { when: (s) => s.length, means: 'length' }, [0, 3]), /outside 0–3/);
  await assert.rejects(d.choice('x', { a: /^a/ }), /no option matched/);
  assert.equal(local.calls.length, 0);
});

test('decide: an open yesno, choice or score asks a local model; the answer keeps its probability and model', async () => {
  const yes = says('yes', 0.9);
  assert.deepEqual(await deciding(yes).yesno({ log: 'boom' }, { when: /error/, means: 'a crash' }), { answer: true, p: 0.9, model: 'qwen' });
  const [c] = yes.calls;
  assert.deepEqual([c.job, c.agent, c.json, c.timeoutMs <= 60e3], ['decide', 'w1', true, true]);
  assert.match(c.messages[1].content, /a crash[\s\S]*\{"log":"boom"\}/);
  assert.equal((await deciding(says('no', 0.8)).yesno('x', { means: 'm' })).answer, false);
  assert.equal((await deciding(says('yes', 0.85)).yesno('x', { when: () => undefined, means: 'm' })).answer, true);
  const ch = says('doc', 0.95);
  assert.equal((await deciding(ch).choice('x', { code: /^fn/, doc: { means: 'prose' } })).answer, 'doc');
  assert.match(ch.calls[0].messages[1].content, /- code: \(no definition\)\n- doc: prose/);
  assert.deepEqual(await deciding(says(7, 0.99)).score('x', { when: () => null, means: 'severity' }, [0, 10]), { answer: 7, p: 0.99, model: 'qwen' });
});

test('decide: under 0.8, a fallback, an unusable answer or no model is "needs a look"', async () => {
  const look = (p, re) => assert.rejects(p, (e) => e.constructor.name === 'NeedsLook' && re.test(e.message));
  const q = { means: 'm' };
  await look(deciding(says('yes', 0.79)).yesno('x', q), /unsure \(p 0\.79\)/);
  await look(deciding(fakeLocal(() => ({ fallback: 'down' }))).yesno('x', q), /no local answer \(down\)/);
  await look(deciding(says('maybe', 1)).yesno('x', q), /bad answer/);
  await look(deciding(says('none', 1)).choice('x', { a: q }), /bad answer/);
  await look(deciding(says(11, 1)).score('x', q, [0, 10]), /bad answer/);
  await look(deciding(says('yes', 2)).yesno('x', q), /bad answer/);
  await look(deciding(null).yesno('x', q), /no endpoint/);
  await look(deciding(says('yes', 1)).yesno('x'.repeat(DECIDE_INPUT_MAX + 1), q), /input too long/);
  await look(createDecide().yesno('x', q), /no local model/);
  await look(createDecide({ ask: async () => { throw new Error('Broker unreachable'); } }).yesno('x', q), /Broker unreachable/);
});

test('a flow run records local answers and needs-a-look items; the item deadline bounds the question', async () => {
  const asked = [];
  const run = createRun({ dir: mkdtempSync(join(tmpdir(), 'flow-')), ask: async (q) => { asked.push(q); return q.input === 'a' ? { answer: true, p: 1, model: 'm' } : { fallback: 'paused' }; } });
  const r = await run.api.map(['a', 'b'], (x) => run.api.decide.yesno(x, { means: 'm' }), { timeout: 30 });
  assert.deepEqual(r.map(x => [x.status, x.value?.model]), [['ok', 'm'], ['look', undefined]]);
  assert.ok(asked.every(q => q.timeoutMs > 20e3 && q.timeoutMs <= 28e3));
});

test('broker: flow.decide is for a worker, job decide', async () => {
  const local = says('yes', 0.9);
  const t = await setup({ local });
  await t.core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await t.core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  assert.deepEqual(await t.core.call('flow.decide', { kind: 'yesno', input: 'x', means: 'm' }, t.as(id)), { answer: true, p: 0.9, model: 'qwen' });
  assert.equal(local.calls.at(-1).agent, id);
  await assert.rejects(async () => t.core.call('flow.decide', { kind: 'yesno', input: 'x' }, { role: 'admin' }), /worker/);
});

test('digest: only output over 4k asks; a fallback gives none; the answer is bounded', async () => {
  const local = fakeLocal(() => ({ text: 'y'.repeat(5000), model: 'qwen' }));
  assert.equal(await failureDigest(local, 'x'.repeat(DIGEST_OVER)), null);
  assert.equal(local.calls.length, 0);
  const d = await failureDigest(local, `FIRST${'x'.repeat(60000)}LAST`, { agent: 'a' });
  assert.deepEqual([d.model, d.text.length, local.calls[0].job], ['qwen', DIGEST_CHARS, 'digest']);
  assert.match(local.calls[0].messages[1].content, /^FIRST[\s\S]*cut[\s\S]*LAST$/);
  assert.ok(local.calls[0].messages[1].content.length < 25000);
  assert.equal(await failureDigest(fakeLocal(() => ({ fallback: 'busy' })), 'x'.repeat(5000)), null);
  assert.equal(await failureDigest(null, 'x'.repeat(5000)), null);
  assert.match(failureText({ failures: [{ test_id: 't', loc: 'f:1', message: 'm', excerpt: 'e' }], notes: 'n' }), /^t \(f:1\)\nm\ne\n\nnotes: n$/);
});

const big = Array.from({ length: 12 }, (_, i) => ({ test_id: `t${i}`, loc: `test/a.test.mjs:${i}`, message: 'boom '.repeat(50), excerpt: 'line\n'.repeat(20) }));

/** A local repo's worker whose gate job fails with `failures`. */
async function gateFails(local, failures) {
  const t = await setup({ local });
  await t.core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await t.core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  await t.core.call('report', { text: 'done' }, t.as(id));
  await settle();
  const runner = t.core.authenticate('RUN', 'ADMIN');
  const { job } = await t.core.call('test.claim', { wait: 0 }, runner);
  await t.core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'error', passed: 0, failed: failures.length, failures } }, runner);
  await settle();
  return { ...t, id, job };
}

test('a gate failure over 4k: the delegator gets a quiet digest event with the command; the worker still gets the full output', async () => {
  const local = fakeLocal(() => ({ text: 't0 fails: boom at test/a.test.mjs:0', model: 'qwen' }));
  const t = await gateFails(local, big);
  assert.equal(t.events('gate-failed').length, 1);
  const [e] = t.events('failure-digest');
  assert.match(e, new RegExp(`gate test job ${t.job.id} failed; digest by qwen, full text: \`hauptling test get ${t.job.id}\`\\nt0 fails: boom`));
  assert.equal(isQuietEvent('failure-digest', e), true);
  assert.match(t.mailTo(t.id).at(-1), new RegExp(`hauptling test get ${t.job.id}`));
  assert.equal((await t.core.call('test.get', { id: t.job.id }, t.as(t.id))).report.failures.length, 12);
});

test('a short gate failure or a local fallback: events as before', async () => {
  const local = fakeLocal(() => ({ text: 'no', model: 'qwen' }));
  const short = await gateFails(local, big.slice(0, 1));
  assert.deepEqual([local.calls.length, short.events('failure-digest').length, short.events('gate-failed').length], [0, 0, 1]);
  const down = await gateFails(fakeLocal(() => ({ fallback: 'down' })), big);
  assert.deepEqual([down.events('failure-digest').length, down.events('gate-failed').length], [0, 1]);
});

test('CI failure: the failed jobs’ logs are digested for the delegator', async () => {
  const local = fakeLocal(() => ({ text: 'unit fails at x.js:1', model: 'qwen' }));
  const t = await setup({ local });
  t.gh.requiredChecks = async () => ['unit'];
  t.gh.prView = async () => ({ state: 'OPEN', headRefOid: 'abc1234def', statusCheckRollup: [{ name: 'unit', conclusion: 'FAILURE', detailsUrl: 'https://github.com/gitgiant/demo/actions/runs/1/job/77' }] });
  const logs = [];
  t.gh.failedLog = async (slug, job) => { logs.push([slug, job]); return 'error\n'.repeat(1000); };
  await t.core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await t.core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  await t.core.call('report', { text: 'done' }, t.as(id));
  await settle();
  await t.core.poll();
  await settle();
  assert.deepEqual(logs, [['gitgiant/demo', '77']]);
  assert.match(t.events('failure-digest')[0], /CI on abc1234d failed; digest by qwen, full text: `gh run view --job 77 --log-failed -R gitgiant\/demo`\nunit fails/);
});

test('the planner digest shows a task’s and the final gate’s failure digest', () => {
  const text = plannerDigest({ goal: { id: 'g_1', state: 'running', amendments: 0, amend_limit: 3 }, tasks: [{ name: 'api', state: 'working', failure: 'boom\nFull: hauptling test get t_1' }], finalFailure: 'final boom' });
  assert.match(text, /last failure \(digest\): boom\n {4}Full: hauptling test get t_1/);
  assert.match(text, /## Last final gate failure \(digest\)\n\nfinal boom/);
});

/** A router whose `big` model loads after `polls` looks at /models (never when polls is null). */
async function router(polls) {
  const seen = [];
  let asked = false, left = polls;
  const s = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    seen.push(`${req.method} ${url.pathname}`);
    if (url.pathname === '/models/load') { asked = JSON.parse(raw).model === 'big'; return json(200, { success: true }); }
    if (url.pathname === '/models' && asked && left !== null) left--;
    const loaded = asked && left !== null && left <= 0;
    if (url.pathname.endsWith('/models')) return json(200, { data: [{ id: 'big', status: { value: loaded ? 'loaded' : asked ? 'loading' : 'unloaded' } }] });
    if (url.pathname === '/v1/chat/completions') return json(200, { choices: [{ message: { content: loaded ? 'OK' : '' } }] });
    json(200, {});
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, seen, close: () => { s.closeAllConnections(); s.close(); } };
}
const localAt = (url, load = true, loadMs = 150) => createLocal({ db: openDb(':memory:'), config: () => ({ local: { endpoints: [{ name: 'desk', url, models: { big: { load } } }] } }), loadPollMs: 5, loadMs });

test('an unloaded load: true model is loaded first; one that doesn’t load in time falls back', async (t) => {
  const f = await router(3);
  t.after(f.close);
  // A wide load budget: the three polls must finish under a loaded host (parallel test files).
  const r = await localAt(f.url, true, 10000).call('decide', { messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r.text, 'OK');
  assert.equal(f.seen.filter(x => x === 'POST /models/load').length, 1);
  assert.ok(f.seen.indexOf('POST /models/load') < f.seen.indexOf('POST /v1/chat/completions'));
  const never = await router(null);
  t.after(never.close);
  const local = localAt(never.url);
  assert.deepEqual(await local.call('decide', { messages: [] }), { fallback: 'timeout', detail: 'loading big' });
  assert.ok(!never.seen.includes('POST /v1/chat/completions'));
  assert.equal(local.list().endpoints[0].busy, false);
});
