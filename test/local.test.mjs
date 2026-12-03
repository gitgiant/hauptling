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
async function fakeLlama({ delayMs = 0, hang = false } = {}) {
  const seen = [];
  const s = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    if (hang) return; // never answers
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v1/models') return json(200, { data: [{ id: 'qwen', status: { value: 'loaded', args: ['--ctx-size', '0'] } }, { id: 'gemma', status: { value: 'unloaded', args: ['-c', '8192'] } }] });
    if (url.pathname === '/props') return json(200, url.searchParams.get('model') === 'qwen' ? { default_generation_settings: { n_ctx: 65536 } } : {});
    if (url.pathname === '/v1/chat/completions') {
      const body = JSON.parse(raw);
      seen.push({ body, auth: req.headers.authorization, tag: body.messages?.[0]?.content });
      await wait(Number(body.messages?.[0]?.delay ?? delayMs));
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'O' } }] })}\n\n`);
        await wait(10);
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

function setup(endpoint, extra = {}) {
  const db = openDb(':memory:');
  const cfg = { local: { endpoints: [{ name: 'desk', url: endpoint, ...extra }] } };
  const local = createLocal({ db, config: () => cfg, checkTimeoutMs: 300 });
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

test('health: an unreachable or silent endpoint is down, and calls take the down fallback', async (t) => {
  const f = await fakeLlama({ hang: true });
  t.after(f.close);
  const { local } = setup(f.url);
  const e = (await local.refresh()).endpoints[0];
  assert.equal(e.up, false);
  assert.match(e.error, /no answer/);
  assert.deepEqual(await local.call('triage', { messages: msg('x') }), { fallback: 'down' });
  const closed = setup('http://127.0.0.1:1');
  assert.equal((await closed.local.call('triage', { messages: msg('x') })).fallback, 'down');
  assert.equal((await setup('http://127.0.0.1:1').local.call('triage', { messages: msg('x'), endpoint: 'nope' })).fallback, 'no endpoint');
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
  const f = await fakeLlama();
  t.after(f.close);
  const { local } = setup(f.url);
  await local.refresh();
  const first = local.call('worker', { messages: msg('first', 150) });
  await wait(30);
  const rest = [['worker', 'w'], ['triage', 't'], ['summary', 's'], ['digest', 'g'], ['decide', 'd']].map(([job, tag]) => local.call(job, { messages: msg(tag, 0) }));
  await Promise.all([first, ...rest]);
  assert.deepEqual(f.seen.map(s => s.tag), ['first', 'g', 'd', 's', 't', 'w']);
});

test('timeouts: queued past the timeout → busy; no answer in time → timeout', async (t) => {
  const f = await fakeLlama();
  t.after(f.close);
  const { local, db } = setup(f.url);
  await local.refresh();
  const long = local.call('triage', { messages: msg('long', 300), timeoutMs: 100 });
  await wait(20);
  assert.deepEqual(await local.call('decide', { messages: msg('x'), timeoutMs: 50 }), { fallback: 'busy' });
  assert.deepEqual(await long, { fallback: 'timeout' });
  assert.deepEqual(db.prepare('SELECT outcome FROM local_calls ORDER BY id').all().map(r => r.outcome), ['busy', 'timeout']);
});

test('pause: queued and new calls take the fallback at once; job off likewise', async (t) => {
  const f = await fakeLlama();
  t.after(f.close);
  const { local } = setup(f.url);
  await local.refresh();
  const first = local.call('worker', { messages: msg('first', 100) });
  await wait(20);
  const queued = local.call('decide', { messages: msg('q') });
  await wait(10);
  local.setPaused('desk', true);
  assert.deepEqual(await queued, { fallback: 'paused' });
  assert.deepEqual(await local.call('decide', { messages: msg('x') }), { fallback: 'paused' });
  assert.equal(local.chips()[0].state, 'paused');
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

test('proxy: worker token required; JSON and streams pass through; usage per agent; paused → 503', async (t) => {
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
  const p = await post({ model: 'qwen', messages: msg('z') });
  assert.equal(p.status, 503);
  assert.match((await p.json()).error.message, /paused/);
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

/** A fake llama.cpp server advertising a single decision model (kev-9b). */
async function fakeDecisionOnly(delayMs = 0) {
  const seen = [];
  const s = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v1/models') return json(200, { data: [{ id: 'kev-9b', status: { value: 'loaded', args: ['--ctx-size', '0'] } }] });
    if (url.pathname === '/props') return json(200, { default_generation_settings: { n_ctx: 32768 } });
    if (url.pathname === '/v1/chat/completions') {
      const body = JSON.parse(raw);
      seen.push({ body });
      await wait(Number(body.messages?.[0]?.delay ?? delayMs));
      return json(200, { model: body.model, choices: [{ message: { content: 'OK' } }, { finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } });
    }
    json(404, { error: 'nope' });
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, seen, close: () => { s.closeAllConnections(); s.close(); } };
}

test('test: an endpoint with only decision job finds and uses it, reports the job', async (t) => {
  const f = await fakeDecisionOnly();
  t.after(f.close);
  const { local } = setup(f.url, { jobs: { decision: ['kev-9b'] } });
  await local.refresh();
  // The endpoint only serves 'decision'; test() must find it instead of failing.
  const r = await local.test();
  assert.equal(r[0].endpoint, 'desk');
  assert.equal(r[0].testJob, 'decision');
  assert.equal(r[0].model, 'kev-9b');
  assert.equal(r[0].text, 'OK');
  assert.ok(r[0].ms >= 0);
  // Verify testText includes the job.
  const txt = testText(r);
  assert.match(txt, /kev-9b \(decision\)/);
});

/** A fake server with two decision models; first is cheaper. */
async function fakeDecisionTwo(delayMs = 0) {
  const seen = [];
  const s = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const url = new URL(req.url, 'http://x');
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v1/models') return json(200, { data: [
      { id: 'kev-9b', status: { value: 'loaded', args: ['--ctx-size', '0'] } },
      { id: 'jev-70b', status: { value: 'loaded', args: ['--ctx-size', '0'] } },
    ] });
    if (url.pathname === '/props') return json(200, { default_generation_settings: { n_ctx: 32768 } });
    if (url.pathname === '/v1/chat/completions') {
      const body = JSON.parse(raw);
      seen.push({ body });
      await wait(Number(body.messages?.[0]?.delay ?? delayMs));
      return json(200, { model: body.model, choices: [{ message: { content: 'OK' } }], finish_reason: 'stop', usage: { prompt_tokens: 3, completion_tokens: 1 } });
    }
    json(404, { error: 'nope' });
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, seen, close: () => { s.closeAllConnections(); s.close(); } };
}

test('test: respects per-job model preference ordering over discovery order', async (t) => {
  const f = await fakeDecisionTwo();
  t.after(f.close);
  // Configured decision list puts kev-9b first; test() should pick it, not jev-70b.
  const { local } = setup(f.url, { jobs: { decision: ['kev-9b', 'jev-70b'] } });
  await local.refresh();
  const r = await local.test();
  assert.equal(r[0].testJob, 'decision');
  assert.equal(r[0].model, 'kev-9b'); // preferred model, not discovery-order winner
  assert.equal(r[0].text, 'OK');
});
