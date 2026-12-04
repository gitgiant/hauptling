import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { createLocal, listText, testText, checkEndpoint, stripThink } from '../src/local.mjs';
import { setLocalEndpoint } from '../src/models.mjs';
import { brokerHandler } from '../src/server.mjs';

const wait = (ms) => new Promise(r => setTimeout(r, ms));

/** A fake llama.cpp router: qwen loaded (ctx from /props), gemma unloaded (ctx from its args). */
async function fakeLlama({ beforeChat = async () => {} } = {}) {
  const seen = [];
  const s = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v1/models') return json(200, { data: [{ id: 'qwen', status: { value: 'loaded', args: ['--ctx-size', '0'] } }, { id: 'gemma', status: { value: 'unloaded', args: ['-c', '8192'] } }] });
    if (url.pathname === '/props') return json(200, url.searchParams.get('model') === 'qwen' ? { default_generation_settings: { n_ctx: 65536 } } : {});
    if (url.pathname === '/v1/chat/completions') {
      const body = JSON.parse(raw);
      seen.push({ body, auth: req.headers.authorization, tag: body.messages?.[0]?.content });
      await beforeChat(body.messages?.[0]?.content);
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'O' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'K' } }], usage: { prompt_tokens: 7, completion_tokens: 2 }, timings: { prompt_ms: 30, predicted_ms: 70 } })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      return json(200, { model: body.model, choices: [{ message: { content: '<think>hm</think>OK', reasoning_content: 'hm' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 }, timings: { prompt_ms: 10, predicted_ms: 20 } });
    }
    json(404, { error: 'nope' });
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, seen, close: () => { s.closeAllConnections(); s.close(); } };
}

function setup(endpoint, extra = {}, options = {}) {
  const db = openDb(':memory:');
  const cfg = { local: { endpoints: [{ name: 'desk', url: endpoint, ...extra }] } };
  const local = createLocal({ db, config: () => cfg, ...options });
  return { db, cfg, local };
}
const msg = (content, delay) => [{ role: 'user', content, ...(delay != null ? { delay } : {}) }];

test('discovery: models, loaded state and real context; up', async (t) => {
  const f = await fakeLlama();
  t.after(f.close);
  const { local } = setup(f.url);
  const r = await local.refresh();
  const e = r.endpoints[0];
  assert.equal(e.up, true);
  assert.deepEqual(e.models.map(m => [m.id, m.loaded, m.ctx]), [['qwen', true, 65536], ['gemma', false, 8192]]);
  assert.match(listText({ ...r, usage: { jobs: [] } }), /qwen\s+loaded\s+ctx 64k/);
  assert.deepEqual(local.chips().map(c => [c.name, c.state, c.models]), [['desk', 'up', ['qwen']]]);
});

test('health: an unreachable or silent endpoint is down, and calls take the down fallback', async () => {
  const silent = setup('http://silent', {}, {
    fetch: async () => { throw new DOMException('probe expired', 'TimeoutError'); },
  }).local;
  const e = (await silent.refresh()).endpoints[0];
  assert.equal(e.up, false);
  assert.match(e.error, /no answer/);
  assert.deepEqual(await silent.call('triage', { messages: msg('x') }), { fallback: 'down' });
  const closed = setup('http://closed', {}, {
    fetch: async () => { throw new Error('fetch failed', { cause: { code: 'ECONNREFUSED' } }); },
  }).local;
  assert.equal((await closed.call('triage', { messages: msg('x') })).fallback, 'down');
  assert.equal((await closed.call('triage', { messages: msg('x'), endpoint: 'nope' })).fallback, 'no endpoint');
});

test('model choice: the job list in order, loaded or load: true; else no model', async (t) => {
  const f = await fakeLlama();
  t.after(f.close);
  const { local, cfg } = setup(f.url, { jobs: { triage: ['gemma', 'qwen'], decide: ['gemma'] } });
  await local.refresh();
  assert.equal((await local.choose('triage')).model, 'qwen'); // gemma isn't loaded
  assert.equal((await local.choose('summary')).model, 'qwen'); // default: every model
  assert.equal((await local.call('decide', { messages: msg('x') })).fallback, 'no model');
  cfg.local.endpoints[0].models = { gemma: { load: true } };
  assert.equal((await local.choose('triage')).model, 'gemma');
});

test('call: final text only, thinking off, tokens and GPU time recorded per job and agent', async (t) => {
  const f = await fakeLlama();
  t.after(f.close);
  const { local, db } = setup(f.url, { key: 'sekrit' });
  const r = await local.call('summary', { messages: msg('hi'), maxTokens: 100, json: true, agent: 'a1' });
  assert.equal(r.text, 'OK');
  assert.equal(r.model, 'qwen');
  assert.equal(r.tokens, 7);
  assert.equal(r.gpuMs, 30);
  const b = f.seen[0].body;
  assert.deepEqual(b.chat_template_kwargs, { enable_thinking: false });
  assert.equal(b.max_tokens, 100);
  assert.deepEqual(b.response_format, { type: 'json_object' });
  assert.equal(f.seen[0].auth, 'Bearer sekrit');
  await local.call('summary', { messages: msg('hi'), think: true });
  assert.equal(f.seen[1].body.max_tokens, 512 + 4096);
  assert.deepEqual(f.seen[1].body.chat_template_kwargs, { enable_thinking: true });
  const row = db.prepare("SELECT * FROM local_calls WHERE agent = 'a1'").get();
  assert.equal(row.outcome, 'ok');
  assert.equal(row.tokens_in + row.tokens_out, 7);
  const u = local.usage();
  assert.deepEqual(u.jobs.map(j => [j.key, j.calls, j.ok]), [['summary', 2, 2]]);
  assert.deepEqual(u.agents.map(a => a.key), ['a1']);
  assert.equal(stripThink('a</think> b'), 'b');
});

test('queue: one request at a time, decide and digest before summary before triage before workers', async (t) => {
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await fakeLlama({ beforeChat: async tag => {
    if (tag !== 'first') return;
    arrived.resolve();
    await release.promise;
  } });
  t.after(() => { release.resolve(); f.close(); });
  const { local } = setup(f.url);
  await local.refresh();
  const first = local.call('worker', { messages: msg('first') });
  await arrived.promise;
  const rest = [['worker', 'w'], ['triage', 't'], ['summary', 's'], ['digest', 'g'], ['decide', 'd']].map(([job, tag]) => local.call(job, { messages: msg(tag) }));
  await new Promise(setImmediate); // choose/acquire runs in microtasks once the endpoint is known
  assert.equal(local.list().endpoints[0].queued, rest.length);
  release.resolve();
  await Promise.all([first, ...rest]);
  assert.deepEqual(f.seen.map(s => s.tag), ['first', 'g', 'd', 's', 't', 'w']);
});

test('request slots honor live capacity changes and preserve priority and FIFO across releases', async (t) => {
  const f = await fakeLlama();
  t.after(f.close);
  const { local, cfg } = setup(f.url, { workers: 2 });
  const take = priority => local.acquire('desk', priority, 3000);
  const first = await take(3), second = await take(3);
  const low = take(3), high = take(0), nextHigh = take(0);
  assert.equal(local.list().endpoints[0].queued, 3);
  cfg.local.endpoints[0].workers = 1;
  first.release();
  first.release();
  assert.equal(local.list().endpoints[0].queued, 3);
  second.release();
  const admitted = await high;
  assert.equal(local.list().endpoints[0].queued, 2);
  cfg.local.endpoints[0].workers = 2;
  await local.refresh();
  const peer = await nextHigh;
  assert.equal(local.list().endpoints[0].queued, 1);
  peer.release();
  (await low).release();
  assert.equal(local.list().endpoints[0].busy, true);
  admitted.release();
  assert.equal(local.list().endpoints[0].busy, false);
});

test('simultaneous broker calls spread over eligible per-model job lists and free request slots', async (t) => {
  const servers = await Promise.all([fakeLlama(), fakeLlama(), fakeLlama()]);
  servers.forEach(f => t.after(f.close));
  const { cfg, local } = setup(servers[0].url, { workers: 4, models: { qwen: { jobs: ['digest'] } } });
  cfg.local.endpoints.push({ name: 'wide', url: servers[1].url, workers: 2 }, { name: 'last', url: servers[2].url });
  await local.refresh();
  const results = await Promise.all(['a', 'b', 'c'].map(tag => local.call('triage', { messages: msg(tag) })));
  assert.deepEqual(results.map(r => r.endpoint), ['wide', 'wide', 'last']);
  assert.equal((await local.call('digest', { messages: msg('d') })).endpoint, 'desk');
  assert.equal((await local.call('summary', { endpoint: 'desk', messages: msg('pinned') })).fallback, 'no model');
});

test('timeouts: queued past the timeout → busy; no answer in time → timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const arrived = Promise.withResolvers();
  const fetch = async (url, { signal } = {}) => {
    const path = new URL(url).pathname;
    if (path === '/v1/models') return Response.json({ data: [{ id: 'qwen', status: { value: 'loaded' } }] });
    if (path === '/props') return Response.json({});
    assert.equal(path, '/v1/chat/completions');
    arrived.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  const { local, db } = setup('http://fixture', {}, { fetch });
  await local.refresh();
  const long = local.call('triage', { messages: msg('long'), timeoutMs: 500 });
  await arrived.promise;
  const queued = local.call('decide', { messages: msg('x'), timeoutMs: 50 });
  await new Promise(setImmediate);
  assert.equal(local.list().endpoints[0].queued, 1);
  t.mock.timers.tick(50);
  assert.deepEqual(await queued, { fallback: 'busy' });
  t.mock.timers.tick(450);
  assert.deepEqual(await long, { fallback: 'timeout' });
  assert.deepEqual(db.prepare('SELECT outcome FROM local_calls ORDER BY id').all().map(r => r.outcome), ['busy', 'timeout']);
});

test('pause: queued and new calls take the fallback at once; job off likewise', async (t) => {
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await fakeLlama({ beforeChat: async tag => {
    if (tag !== 'first') return;
    arrived.resolve();
    await release.promise;
  } });
  t.after(() => { release.resolve(); f.close(); });
  const { local } = setup(f.url);
  await local.refresh();
  const first = local.call('worker', { messages: msg('first') });
  await arrived.promise;
  const queued = local.call('decide', { messages: msg('q') });
  await new Promise(setImmediate);
  assert.equal(local.list().endpoints[0].queued, 1);
  local.setPaused('desk', true);
  assert.deepEqual(await queued, { fallback: 'paused' });
  assert.deepEqual(await local.call('decide', { messages: msg('x') }), { fallback: 'paused' });
  assert.deepEqual(await local.call('triage', { messages: msg('x') }), { fallback: 'paused' }, 'broker jobs fall back immediately while paused');
  assert.equal(local.chips()[0].state, 'paused');
  release.resolve();
  await first;
  local.setPaused(undefined, false);
  assert.equal((await local.call('decide', { messages: msg('x') })).text, 'OK');
  local.setJob('triage', false);
  assert.deepEqual(await local.call('triage', { messages: msg('x') }), { fallback: 'off' });
  assert.deepEqual(local.list().off, ['triage']);
  local.setJob('triage', true);
  assert.equal((await local.call('triage', { messages: msg('x') })).text, 'OK');
  assert.throws(() => local.setJob('nap', false), /Unknown job/);
  assert.match(testText(await local.test()), /desk: qwen \(\w+\) answered "OK" in \d+ ms/);
});

test('proxy: worker token required; JSON and streams pass through; usage per agent; paused worker waits', async (t) => {
  const f = await fakeLlama();
  t.after(f.close);
  const { local, db } = setup(f.url);
  await local.refresh();
  const core = { authenticate: (tok) => (tok === 'wtok' ? { role: 'agent', agent: 'w1' } : null), call: async () => { throw new Error('no core calls here'); } };
  const handler = brokerHandler({ core, hub: null, dash: { handle: async () => false }, local, adminToken: 'adm' });
  const broker = createServer(handler);
  await new Promise(r => broker.listen(0, '127.0.0.1', r));
  t.after(() => { broker.closeAllConnections(); broker.close(); });
  const base = `http://127.0.0.1:${broker.address().port}/local/desk/v1/chat/completions`;
  const post = (body, tok = 'wtok', extra = {}) => fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...extra }, body: JSON.stringify(body) });

  assert.equal((await post({ model: 'qwen', messages: msg('x') }, null)).status, 401);
  const r = await post({ model: 'qwen', messages: msg('x') });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).choices[0].message.content, '<think>hm</think>OK'); // passed through as is
  assert.equal(f.seen[0].auth, undefined); // the worker token stays at the broker

  const s = await post({ model: 'qwen', stream: true, messages: msg('y') }, 'wtok', { 'x-hauptling-job': 'decide' });
  assert.match(s.headers.get('content-type'), /event-stream/);
  const text = await s.text();
  assert.match(text, /"content":"O"[\s\S]*"content":"K"[\s\S]*\[DONE\]/);
  await wait(20);
  const rows = db.prepare('SELECT job, agent, model, tokens_in, tokens_out, gpu_ms, outcome FROM local_calls ORDER BY id').all().map(x => ({ ...x }));
  assert.deepEqual(rows, [
    { job: 'worker', agent: 'w1', model: 'qwen', tokens_in: 5, tokens_out: 2, gpu_ms: 30, outcome: 'ok' },
    { job: 'decide', agent: 'w1', model: 'qwen', tokens_in: 7, tokens_out: 2, gpu_ms: 100, outcome: 'ok' },
  ]);

  assert.equal((await fetch(base.replace('/desk/', '/nope/'), { headers: { authorization: 'Bearer wtok' } })).status, 404);
  local.setPaused('desk', true);
  const p = post({ model: 'qwen', messages: msg('z') });
  await wait(30);
  assert.equal(f.seen.length, 2, 'paused request is held');
  local.setPaused('desk', false);
  const resumed = await p;
  assert.equal(resumed.status, 200);
  assert.equal(f.seen.length, 3);
});

test('config: checkEndpoint and the override file', () => {
  assert.deepEqual(checkEndpoint('desktop', 'http://desktop:9931/'), { name: 'desktop', url: 'http://desktop:9931' });
  assert.throws(() => checkEndpoint('a b', 'http://x'), /name/);
  assert.throws(() => checkEndpoint('a', 'desktop:9931'), /URL/);
  const file = join(mkdtempSync(join(tmpdir(), 'hl-local-')), 'models.json');
  setLocalEndpoint('desktop', 'http://desktop:9931', file);
  assert.equal(setLocalEndpoint('desktop', 'http://desktop:9932', file).existed, true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).local.endpoints, [{ name: 'desktop', url: 'http://desktop:9932', api: 'openai' }]);
  setLocalEndpoint('desktop', null, file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).local.endpoints, []);
});

/** A fake decision model server serving /v1/systemone with real llama.cpp schema validation. */
async function fakeDecisionServer(models, { delayMs = 0, response = null } = {}) {
  const seen = [];
  const s = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v1/models') return json(200, { data: models.map(m => ({ id: m.id, status: { value: 'loaded', args: ['--ctx-size', '0'] } })) });
    if (url.pathname === '/props') return json(200, { default_generation_settings: { n_ctx: 32768 } });
    if (url.pathname === '/v1/systemone') {
      let body;
      try { body = JSON.parse(raw); } catch { return json(400, { error: { message: 'invalid JSON' } }); }
      seen.push({ body, auth: req.headers.authorization });
      const err = validateSystemOneBody(body);
      if (err) return json(400, { error: { message: err } });
      if (delayMs) await wait(delayMs);
      if (response) return json(200, response(body));
      const answers = {};
      for (const [name, q] of Object.entries(body.questions)) {
        if (q.type === 'noul') answers[name] = { type: 'noul', noul: 0.95, probabilities: [0.95, 0.05], legend: ['yes', 'no'], confidence: 0.95 };
        if (q.type === 'choice') {
          const keys = Object.keys(q.criteria);
          answers[name] = { type: 'choice', choice: keys[0], probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 0.9 : 0.1 / (keys.length - 1)])), confidence: 0.9 };
        }
        if (q.type === 'score') {
          const n = q.criteria.length;
          answers[name] = { type: 'score', score: n - 1, legend: q.criteria, probabilities: q.criteria.map((_, i) => (i === n - 1 ? 0.9 : 0.1 / (n - 1))), confidence: 0.9 };
        }
      }
      return json(200, { model: body.model, answers, usage: { prompt_tokens: 40 } });
    }
    json(404, { error: 'nope' });
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, seen, close: () => { s.closeAllConnections(); s.close(); } };
}

/** Validates the llama.cpp /v1/systemone request schema (mirrors src/decisions.mjs requestBody). */
function validateSystemOneBody(body) {
  if (!body || body.constructor !== Object) return 'body must be an object';
  const extra = Object.keys(body).filter(k => !['state', 'questions', 'model'].includes(k));
  if (extra.length) return `unknown field(s): ${extra.join(', ')}`;
  const validState = (typeof body.state === 'string' && body.state.trim() !== '') || (Array.isArray(body.state) && body.state.length > 0);
  if (!validState) return 'missing or empty "state"';
  if (typeof body.model !== 'string' || body.model.trim() === '') return 'missing "model"';
  if (!body.questions || body.questions.constructor !== Object || !Object.keys(body.questions).length) return 'missing "questions"';
  for (const [name, q] of Object.entries(body.questions)) {
    if (!q || q.constructor !== Object) return `questions.${name}: must be an object`;
    if (!['noul', 'choice', 'score'].includes(q.type)) return `questions.${name}: bad "type"`;
    if (typeof q.instructions !== 'string' || !q.instructions.trim()) return `questions.${name}: missing "instructions"`;
    if ('options' in q || 'levels' in q) return `questions.${name}: use "criteria"`;
    if (q.type === 'noul') {
      if (q.criteria?.constructor !== Object || typeof q.criteria.yes !== 'string' || !q.criteria.yes.trim()) return `questions.${name}: bad noul "criteria"`;
    } else if (q.type === 'choice') {
      const vals = q.criteria?.constructor === Object ? Object.values(q.criteria) : null;
      if (!vals || vals.length < 2 || vals.some(v => typeof v !== 'string' || !v.trim())) return `questions.${name}: bad choice "criteria"`;
    } else if (q.type === 'score') {
      if (!Array.isArray(q.criteria) || q.criteria.length < 2 || q.criteria.some(c => typeof c !== 'string' || !c.trim())) return `questions.${name}: bad score "criteria"`;
    }
  }
  return null;
}

test('test: an endpoint with only decision job finds and uses it via /v1/systemone', async (t) => {
  const f = await fakeDecisionServer([{ id: 'kev-9b' }]);
  t.after(f.close);
  const { local } = setup(f.url, { jobs: { decision: ['kev-9b'] } });
  await local.refresh();
  const r = await local.test();
  assert.equal(f.seen.length, 1);
  assert.equal(f.seen[0].body.model, 'kev-9b');
  assert.equal(typeof f.seen[0].body.state, 'string');
  assert.deepEqual(Object.keys(f.seen[0].body.questions), ['ok']);
  assert.equal(f.seen[0].body.questions.ok.type, 'noul');
  assert.equal(typeof f.seen[0].body.questions.ok.criteria.yes, 'string');
  assert.equal(r[0].endpoint, 'desk');
  assert.equal(r[0].testJob, 'decision');
  assert.equal(r[0].model, 'kev-9b');
  assert.deepEqual(r[0].decision, { answer: 'yes', p: 0.95 });
  assert.ok(r[0].json); // systemone result, not chat completions
  assert.ok(r[0].ms >= 0);
  // Verify testText prints a readable decision answer (not raw JSON).
  const txt = testText(r);
  assert.match(txt, /^desk: kev-9b \(decision\) answered yes \(p 0\.95\) in \d+ ms \(40 tokens\)$/);
  assert.doesNotMatch(txt, /\{/);
});

test('test: fake decision server rejects invalid /v1/systemone bodies and bad responses fall back', async (t) => {
  const f = await fakeDecisionServer([{ id: 'kev-9b' }]);
  t.after(f.close);
  // Regression guard: legacy invalid {question:'1+1'} body must get HTTP 400.
  const badReq = await fetch(`${f.url}/v1/systemone`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: '1+1', model: 'kev-9b' }) });
  assert.equal(badReq.status, 400);

  // Unusable 200 payload from /v1/systemone produces a bad answer fallback.
  const broken = await fakeDecisionServer([{ id: 'kev-9b' }], { response: (b) => ({ model: b.model, answer: 'yes' }) });
  t.after(broken.close);
  const { local } = setup(broken.url, { jobs: { decision: ['kev-9b'] } });
  await local.refresh();
  const r = await local.test();
  assert.equal(r[0].fallback, 'bad answer');
  assert.match(testText(r), /^desk: no answer \(bad answer: unusable systemone response\)$/);

  // testText formats decision results without tokens and rounds noisy floats.
  assert.equal(testText([{ endpoint: 'desk', model: 'kev-9b', testJob: 'decision', decision: { answer: 'no', p: 0.9299999999999999 }, ms: 12, tokens: 0 }]),
    'desk: kev-9b (decision) answered no (p 0.93) in 12 ms');
});

test('test: respects per-job model preference over discovery order', async (t) => {
  // Discovery order: jev-70b first (advertised first), kev-9b second.
  // Preference order: kev-9b first (configured list).
  // test() should pick kev-9b via preference ordering.
  const f = await fakeDecisionServer([{ id: 'jev-70b' }, { id: 'kev-9b' }]);
  t.after(f.close);
  const { local } = setup(f.url, { jobs: { decision: ['kev-9b', 'jev-70b'] } });
  await local.refresh();
  const r = await local.test();
  assert.equal(r[0].testJob, 'decision');
  assert.equal(r[0].model, 'kev-9b'); // preferred, not discovery-order jev-70b
});

test('test: reports paused endpoint, not "no model"', async (t) => {
  const f = await fakeDecisionServer([{ id: 'kev-9b' }]);
  t.after(f.close);
  const { local } = setup(f.url, { jobs: { decision: ['kev-9b'] } });
  await local.refresh();
  local.setPaused('desk', true);
  const r = await local.test();
  assert.equal(r[0].fallback, 'paused');
});

test('test: reports down endpoint, not "no model"', async (t) => {
  const f = await fakeDecisionServer([{ id: 'kev-9b' }]);
  t.after(f.close);
  // Close server before test so endpoint goes down.
  await f.close();
  const { local } = setup(f.url, { jobs: { decision: ['kev-9b'] } });
  await local.refresh(); // will fail, setting st.up = false
  const r = await local.test();
  assert.equal(r[0].fallback, 'down');
});

test('test: bypasses job-on check (decision off in config still works)', async (t) => {
  const f = await fakeDecisionServer([{ id: 'kev-9b' }]);
  t.after(f.close);
  const { local } = setup(f.url, { jobs: { decision: ['kev-9b'] } });
  await local.refresh();
  // Turn decision job off; test() should still work (bypasses jobOn check).
  local.setJob('decision', false);
  assert.equal(local.jobOn('decision'), false);
  const r = await local.test();
  assert.equal(r[0].testJob, 'decision');
  assert.deepEqual(r[0].decision, { answer: 'yes', p: 0.95 });
});

/** A fake llama.cpp router that tracks loaded/unloaded state and supports /models/unload.
 * `failUnload` makes the server return HTTP 500 on /models/unload. */
async function fakeLlamaUnload({ delayMs = 0, failUnload = false } = {}) {
  const models = { qwen: { loaded: true, ctx: 65536 }, gemma: { loaded: true, ctx: 8192 }, llama: { loaded: false, ctx: 4096 } };
  const seen = [];
  const s = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v1/models') return json(200, { data: Object.entries(models).map(([id, m]) => ({ id, status: { value: m.loaded ? 'loaded' : 'unloaded', args: [`--ctx-size`, String(m.ctx)] } })) });
    if (url.pathname === '/props') return json(200, { default_generation_settings: { n_ctx: models[url.searchParams.get('model')]?.ctx ?? 0 } });
    if (url.pathname === '/models/unload') {
      seen.push({ action: 'unload' });
      if (failUnload) return json(500, { error: 'internal error' });
      const body = JSON.parse(raw);
      const modelId = body.model;
      const target = models[modelId];
      if (target) { target.loaded = false; seen[seen.length - 1].id = modelId; }
      return json(200, { success: true });
    }
    if (url.pathname === '/v1/chat/completions') {
      const body = JSON.parse(raw);
      seen.push({ action: 'chat', model: body.model });
      return json(200, { model: body.model, choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 2, completion_tokens: 1 } });
    }
    json(404, { error: 'nope' });
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, models, seen, close: () => { s.closeAllConnections(); s.close(); } };
}

test('pause --unload: unloads all loaded models before pausing', async (t) => {
  const f = await fakeLlamaUnload();
  t.after(f.close);
  const { local } = setup(f.url);
  await local.refresh();
  // Initially both qwen and gemma are loaded
  const listBefore = local.list();
  assert.deepEqual(listBefore.endpoints[0].models.filter(m => m.loaded).map(m => m.id).sort(), ['gemma', 'qwen']);
  // Pause with unload
  await local.setPaused('desk', true, { unload: true });
  // Both models should now be unloaded
  const listAfter = local.list();
  assert.equal(listAfter.endpoints[0].models.filter(m => m.loaded).length, 0);
  // Endpoint should be paused
  assert.equal(listAfter.endpoints[0].paused, true);
  // Unload requests were sent
  assert.equal(f.seen.length, 2);
  assert.equal(f.seen[0].action, 'unload');
  assert.equal(f.seen[0].id, 'qwen');
  assert.equal(f.seen[1].action, 'unload');
  assert.equal(f.seen[1].id, 'gemma');
});

test('pause --unload: re-checks endpoint after unloading so list is not stale', async (t) => {
  const f = await fakeLlamaUnload();
  t.after(f.close);
  const { local, cfg } = setup(f.url);
  await local.refresh();
  // Pause with unload
  await local.setPaused('desk', true, { unload: true });
  // list should show unloaded models and paused state
  const r = local.list();
  assert.equal(r.endpoints[0].paused, true);
  assert.equal(r.endpoints[0].models.filter(m => m.loaded).length, 0);
  // Now unpause without unload - models should stay unloaded
  await local.setPaused('desk', false);
  const r2 = local.list();
  assert.equal(r2.endpoints[0].paused, false);
  assert.equal(r2.endpoints[0].models.filter(m => m.loaded).length, 0);
});

test('pause --unload: paused endpoint does not auto-load load:true models', async (t) => {
  const f = await fakeLlamaUnload();
  t.after(f.close);
  const { local, cfg } = setup(f.url);
  await local.refresh();
  // Configure llama as load: true but it's unloaded
  cfg.local.endpoints[0].models = { ...cfg.local.endpoints[0].models, llama: { load: true } };
  // Pause with unload
  await local.setPaused('desk', true, { unload: true });
  // Try to choose a model - paused endpoint should refuse
  const pick = await local.choose('triage');
  assert.equal(pick.fallback, 'paused');
  // llama should NOT have been auto-loaded despite load: true
  assert.equal(f.models.llama.loaded, false);
});

test('pause without --unload: does not unload loaded models', async (t) => {
  const f = await fakeLlamaUnload();
  t.after(f.close);
  const { local } = setup(f.url);
  await local.refresh();
  const loadedBefore = local.list().endpoints[0].models.filter(m => m.loaded).map(m => m.id).sort();
  await local.setPaused('desk', true, { unload: false });
  const loadedAfter = local.list().endpoints[0].models.filter(m => m.loaded).map(m => m.id).sort();
  assert.deepEqual(loadedBefore, loadedAfter); // models remain loaded
  assert.equal(f.seen.length, 0); // no unload requests
});

test('pause --unload: reports failure when unload fails, but still pauses endpoint', async (t) => {
  const f = await fakeLlamaUnload({ failUnload: true });
  t.after(f.close);
  const { local } = setup(f.url);
  await local.refresh();
  // Unload will fail (server returns 500), endpoint should still pause
  const r = await local.setPaused('desk', true, { unload: true });
  // Return value tracks failures
  assert.deepEqual(r.endpoint, ['desk']);
  assert.equal(r.unloaded, 0);
  assert.equal(r.failed, 2);
  // Endpoint is paused even though unload failed
  const listAfter = local.list();
  assert.equal(listAfter.endpoints[0].paused, true);
  // Models are still loaded because unload failed
  assert.equal(listAfter.endpoints[0].models.filter(m => m.loaded).length, 2);
  // Unload requests were attempted
  assert.equal(f.seen.filter(s => s.action === 'unload').length, 2);
});
