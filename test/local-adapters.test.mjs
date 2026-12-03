import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDb } from '../src/db.mjs';
import { createLocal, listText, localVendor, probeEndpointContext, workerLocalEnv } from '../src/local.mjs';
import { adapterFor } from '../src/local-adapters.mjs';
import { brokerHandler } from '../src/server.mjs';
import { piFiles } from '../src/vendors.mjs';

const readJson = async (req) => {
  let raw = '';
  for await (const c of req) raw += c;
  return raw ? JSON.parse(raw) : null;
};
const sendJson = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const startServer = async (handler) => {
  const s = createServer(handler);
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, close: () => { s.closeAllConnections(); s.close(); } };
};

const sendStreamOrChat = (res, model, text = 'OK', stream = false) => {
  if (stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }], usage: { prompt_tokens: 6, completion_tokens: 2 } })}\n\n`);
    return res.end('data: [DONE]\n\n');
  }
  return sendJson(res, 200, {
    model,
    choices: [{ message: { content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 6, completion_tokens: 2 },
  });
};

// ---------- Stub HTTP servers per endpoint type ----------

async function fakeOllama({ slowLoadMs = 0 } = {}) {
  const seen = [];
  const loaded = new Map([['qwen2.5-coder:32b', 65536]]);
  const showMeta = {
    'qwen2.5-coder:32b': { model_info: { 'general.architecture': 'qwen2', 'qwen2.context_length': 131072 } },
    'llama3.1:8b': { parameters: 'temperature 0.7\nnum_ctx 32768\n', model_info: { 'general.architecture': 'llama', 'llama.context_length': 131072 } },
    'gemma3:27b': { model_info: { 'general.architecture': 'gemma3', 'gemma3.context_length': 98304 } },
  };
  const srv = await startServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await readJson(req);
    seen.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization });
    if (url.pathname === '/api/tags') {
      return sendJson(res, 200, {
        models: Object.keys(showMeta).map(name => ({ name, model: name })),
      });
    }
    if (url.pathname === '/api/ps') {
      return sendJson(res, 200, {
        models: [...loaded.entries()].map(([name, context_length]) => ({ name, model: name, context_length })),
      });
    }
    if (url.pathname === '/api/show') {
      const m = showMeta[body?.model];
      return m ? sendJson(res, 200, m) : sendJson(res, 404, { error: 'not found' });
    }
    if (url.pathname === '/api/generate') {
      if (slowLoadMs) await new Promise(r => setTimeout(r, slowLoadMs));
      if (body?.keep_alive === 0) {
        loaded.delete(body.model);
        return sendJson(res, 200, { done: true, done_reason: 'unload' });
      }
      loaded.set(body.model, body?.options?.num_ctx || 65536);
      return sendJson(res, 200, { done: true, done_reason: 'load' });
    }
    if (url.pathname === '/v1/chat/completions') {
      return sendStreamOrChat(res, body.model, `ollama:${body.model}`, Boolean(body.stream));
    }
    sendJson(res, 404, { error: 'not found' });
  });
  return { ...srv, seen, loaded };
}

async function fakeLmStudioV1() {
  const seen = [];
  const instances = new Map([
    ['qwen/qwen3-32b', { id: 'inst-qwen-1', ctx: 65536 }],
  ]);
  const srv = await startServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await readJson(req);
    seen.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization });
    if (url.pathname === '/api/v1/models') {
      const instOf = (key) => (instances.has(key) ? [{ id: instances.get(key).id, config: { context_length: instances.get(key).ctx } }] : []);
      return sendJson(res, 200, {
        models: [
          { type: 'llm', key: 'qwen/qwen3-32b', max_context_length: 131072, loaded_instances: instOf('qwen/qwen3-32b') },
          { type: 'vlm', key: 'google/gemma-3-27b', max_context_length: 98304, loaded_instances: instOf('google/gemma-3-27b') },
          { type: 'embedding', key: 'nomic/embed-v1', max_context_length: 8192, loaded_instances: [] },
        ],
      });
    }
    if (url.pathname === '/api/v1/models/load') {
      const id = `inst-${instances.size + 1}`;
      instances.set(body.model, { id, ctx: body.context_length || 98304 });
      return sendJson(res, 200, { instance_id: id, status: 'loaded' });
    }
    if (url.pathname === '/api/v1/models/unload') {
      const entry = [...instances.entries()].find(([, v]) => v.id === body.instance_id);
      if (!entry) return sendJson(res, 404, { error: 'unknown instance' });
      instances.delete(entry[0]);
      return sendJson(res, 200, { instance_id: body.instance_id, unloaded: true });
    }
    if (url.pathname === '/v1/chat/completions') {
      return sendStreamOrChat(res, body.model, `lms:${body.model}`, Boolean(body.stream));
    }
    sendJson(res, 404, { error: 'not found' });
  });
  return { ...srv, seen, instances };
}

async function fakeLmStudioV0() {
  const seen = [];
  let gemmaLoaded = false;
  const srv = await startServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await readJson(req);
    seen.push({ method: req.method, path: url.pathname, body });
    if (url.pathname === '/api/v0/models') {
      return sendJson(res, 200, {
        object: 'list',
        data: [
          { id: 'qwen-v0', type: 'llm', state: 'loaded', max_context_length: 131072, loaded_context_length: 65536 },
          { id: 'gemma-v0', type: 'vlm', state: gemmaLoaded ? 'loaded' : 'not-loaded', max_context_length: 65536 },
          { id: 'embed-v0', type: 'embedding', state: 'loaded', max_context_length: 2048 },
        ],
      });
    }
    if (url.pathname === '/v1/chat/completions') {
      if (body.model === 'gemma-v0') gemmaLoaded = true;
      return sendStreamOrChat(res, body.model, `lms-v0:${body.model}`, Boolean(body.stream));
    }
    sendJson(res, 404, { error: 'not found' });
  });
  return { ...srv, seen };
}

async function fakeOpenAI() {
  const seen = [];
  const srv = await startServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await readJson(req);
    seen.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization });
    if (url.pathname === '/v1/models') {
      return sendJson(res, 200, {
        object: 'list',
        data: [
          // Server-side non-standard fields must be ignored by the generic openai adapter.
          { id: 'vllm-qwen', status: { value: 'unloaded' }, meta: { n_ctx: 4096 } },
        ],
      });
    }
    if (url.pathname === '/v1/chat/completions') {
      return sendStreamOrChat(res, body.model, `openai:${body.model}`, Boolean(body.stream));
    }
    sendJson(res, 404, { error: 'not found' });
  });
  return { ...srv, seen };
}

async function fakeLlama() {
  const seen = [];
  const loaded = new Set(['qwen-llama']);
  const srv = await startServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await readJson(req);
    seen.push({ method: req.method, path: url.pathname, body });
    if (url.pathname === '/v1/models' || url.pathname === '/models') {
      return sendJson(res, 200, {
        data: [
          { id: 'qwen-llama', status: { value: loaded.has('qwen-llama') ? 'loaded' : 'unloaded', args: ['-c', '65536'] } },
        ],
      });
    }
    if (url.pathname === '/props') return sendJson(res, 200, { default_generation_settings: { n_ctx: 65536 } });
    if (url.pathname === '/models/unload') { loaded.delete(body.model); return sendJson(res, 200, { success: true }); }
    if (url.pathname === '/v1/chat/completions') return sendStreamOrChat(res, body.model, `llama:${body.model}`, Boolean(body.stream));
    sendJson(res, 404, { error: 'not found' });
  });
  return { ...srv, seen, loaded };
}

// ---------- Tests ----------

test('ollama adapter: discovery (/api/tags, /api/ps, /api/show), warm-up load, unload, health, chat via /v1', async (t) => {
  const f = await fakeOllama();
  t.after(f.close);
  const fakeKey = 'fake-ollama-secret-123';
  const cfg = {
    local: {
      endpoints: [{
        name: 'ollie',
        url: f.url,
        type: 'ollama',
        models: {
          'gemma3:27b': { load: true, ctx: 81920, jobs: ['summary'] },
        },
      }],
    },
  };
  const local = createLocal({ db: openDb(':memory:'), config: () => cfg, secret: () => fakeKey, checkTimeoutMs: 500 });

  assert.deepEqual(await local.health('ollie'), { ok: true });
  const r = await local.refresh();
  const ep = r.endpoints[0];
  assert.equal(ep.up, true);
  assert.equal(ep.type, 'ollama');
  assert.deepEqual(ep.models.map(m => [m.id, m.loaded, m.ctx]), [
    ['qwen2.5-coder:32b', true, 65536], // active context_length from /api/ps
    ['llama3.1:8b', false, 32768],      // num_ctx from /api/show parameters
    ['gemma3:27b', false, 98304],       // model_info.gemma3.context_length from /api/show
  ]);

  // Second refresh reuses cached /api/show context without repeating /api/show calls.
  const showBefore = f.seen.filter(s => s.path === '/api/show').length;
  await local.refresh();
  assert.equal(f.seen.filter(s => s.path === '/api/show').length, showBefore);

  // Calling summary picks unloaded gemma3:27b (load: true) -> warm-up /api/generate with num_ctx, then /v1/chat/completions.
  cfg.local.endpoints[0].jobs = { summary: ['gemma3:27b'] };
  const ans = await local.call('summary', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(ans.text, 'ollama:gemma3:27b');
  const gen = f.seen.find(s => s.path === '/api/generate');
  assert.deepEqual(gen.body, { model: 'gemma3:27b', prompt: '', stream: false, options: { num_ctx: 81920 } });
  const chat = f.seen.find(s => s.path === '/v1/chat/completions');
  assert.equal(chat.auth, `Bearer ${fakeKey}`);
  assert.equal(chat.body.chat_template_kwargs, undefined);
  assert.equal(local.list().endpoints[0].models.find(m => m.id === 'gemma3:27b').loaded, true);

  // Unload sends keep_alive: 0 and refreshes loaded state.
  assert.deepEqual(await local.unload('ollie', 'gemma3:27b'), { ok: true });
  assert.equal(f.seen.filter(s => s.path === '/api/generate').at(-1).body.keep_alive, 0);
  assert.equal(local.list().endpoints[0].models.find(m => m.id === 'gemma3:27b').loaded, false);

  // probeEndpointContext discovers max context for ollama.
  assert.equal(await probeEndpointContext(f.url, { type: 'ollama', key: fakeKey }), 98304);

  // Key never leaks in list or listText.
  assert.ok(!JSON.stringify(local.list()).includes(fakeKey));
  assert.ok(!listText({ ...local.list(), usage: { jobs: [] } }).includes(fakeKey));
});

test('ollama adapter: slow warm-up load times out cleanly', async (t) => {
  const f = await fakeOllama({ slowLoadMs: 250 });
  t.after(f.close);
  const cfg = {
    local: {
      endpoints: [{ name: 'ollie', url: f.url, type: 'ollama', jobs: { decide: ['gemma3:27b'] }, models: { 'gemma3:27b': { load: true } } }],
    },
  };
  const local = createLocal({ db: openDb(':memory:'), config: () => cfg, loadMs: 60, checkTimeoutMs: 500 });
  await local.refresh();
  const r = await local.call('decide', { messages: [{ role: 'user', content: 'x' }] });
  assert.deepEqual(r, { fallback: 'timeout', detail: 'loading gemma3:27b' });
  assert.equal(f.seen.some(s => s.path === '/v1/chat/completions'), false);
});

test('lmstudio adapter (v1 REST API): discovery, load, unload by instance_id, chat via /v1', async (t) => {
  const f = await fakeLmStudioV1();
  t.after(f.close);
  const fakeKey = 'fake-lms-secret-456';
  const cfg = {
    local: {
      endpoints: [{
        name: 'lms',
        url: f.url,
        type: 'lmstudio',
        jobs: { summary: ['google/gemma-3-27b'] },
        models: { 'google/gemma-3-27b': { load: true, ctx: 65536 } },
      }],
    },
  };
  const local = createLocal({ db: openDb(':memory:'), config: () => cfg, secret: () => fakeKey, checkTimeoutMs: 500 });

  assert.deepEqual(await local.health('lms'), { ok: true });
  const r = await local.refresh();
  const ep = r.endpoints[0];
  assert.equal(ep.up, true);
  // Embedding model is filtered out; loaded_instances determines loaded state & active context.
  assert.deepEqual(ep.models.map(m => [m.id, m.loaded, m.ctx]), [
    ['qwen/qwen3-32b', true, 65536],
    ['google/gemma-3-27b', false, 98304],
  ]);

  // On-demand load via /api/v1/models/load before /v1/chat/completions.
  const ans = await local.call('summary', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(ans.text, 'lms:google/gemma-3-27b');
  const loadReq = f.seen.find(s => s.path === '/api/v1/models/load');
  assert.deepEqual(loadReq.body, { model: 'google/gemma-3-27b', context_length: 65536 });
  assert.equal(loadReq.auth, `Bearer ${fakeKey}`);
  const chatReq = f.seen.find(s => s.path === '/v1/chat/completions');
  assert.equal(chatReq.body.chat_template_kwargs, undefined);
  assert.equal(local.list().endpoints[0].models.find(m => m.id === 'google/gemma-3-27b').loaded, true);

  // Unload passes the loaded instance_id discovered from /api/v1/models.
  assert.deepEqual(await local.unload('lms', 'qwen/qwen3-32b'), { ok: true });
  assert.deepEqual(f.seen.find(s => s.path === '/api/v1/models/unload').body, { instance_id: 'inst-qwen-1' });
  assert.equal(local.list().endpoints[0].models.find(m => m.id === 'qwen/qwen3-32b').loaded, false);

  // probeEndpointContext works for lmstudio.
  assert.equal(await probeEndpointContext(f.url, { type: 'lmstudio', key: fakeKey }), 131072);
  assert.ok(!JSON.stringify(local.list()).includes(fakeKey));
});

test('lmstudio adapter (v0 fallback): /api/v0/models discovery, JIT load, unsupported unload', async (t) => {
  const f = await fakeLmStudioV0();
  t.after(f.close);
  const cfg = {
    local: {
      endpoints: [{
        name: 'lms0',
        url: f.url,
        type: 'lmstudio',
        jobs: { summary: ['gemma-v0'] },
        models: { 'gemma-v0': { load: true } },
      }],
    },
  };
  const local = createLocal({ db: openDb(':memory:'), config: () => cfg, checkTimeoutMs: 500 });
  assert.deepEqual(await local.health('lms0'), { ok: true });
  const r = await local.refresh();
  assert.deepEqual(r.endpoints[0].models.map(m => [m.id, m.loaded, m.ctx]), [
    ['qwen-v0', true, 65536],
    ['gemma-v0', false, 65536],
  ]);

  const ans = await local.call('summary', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(ans.text, 'lms-v0:gemma-v0');
  assert.equal(local.list().endpoints[0].models.find(m => m.id === 'gemma-v0').loaded, true);

  const u = await local.unload('lms0', 'qwen-v0');
  assert.equal(u.ok, false);
  assert.equal(u.supported, false);
});

test('openai adapter: /v1/models ids + configured models/ctx only, no load control, chat via /v1', async (t) => {
  const f = await fakeOpenAI();
  t.after(f.close);
  const fakeKey = 'fake-openai-secret-789';
  const cfg = {
    local: {
      endpoints: [{
        name: 'vllm',
        url: f.url,
        type: 'openai',
        models: {
          'vllm-qwen': { ctx: 65536 },
          'extra-configured': { ctx: 131072 },
        },
      }],
    },
  };
  const local = createLocal({ db: openDb(':memory:'), config: () => cfg, secret: () => fakeKey, checkTimeoutMs: 500 });
  assert.deepEqual(await local.health('vllm'), { ok: true });
  const r = await local.refresh();
  assert.equal(r.endpoints[0].up, true);
  // Both discovered and config-only models are loaded: true; ctx comes solely from config.
  assert.deepEqual(r.endpoints[0].models.map(m => [m.id, m.loaded, m.ctx]), [
    ['vllm-qwen', true, 65536],
    ['extra-configured', true, 131072],
  ]);

  // load is a no-op; unload reports unsupported.
  assert.equal(await adapterFor('openai').load(), null);
  const u = await local.unload('vllm', 'vllm-qwen');
  assert.equal(u.ok, false);
  assert.equal(u.supported, false);

  // Chat goes through /v1/chat/completions without llama.cpp chat_template_kwargs.
  const ans = await local.call('summary', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(ans.text, 'openai:vllm-qwen');
  const chat = f.seen.find(s => s.path === '/v1/chat/completions');
  assert.equal(chat.auth, `Bearer ${fakeKey}`);
  assert.equal(chat.body.chat_template_kwargs, undefined);
  assert.equal(await probeEndpointContext(f.url, { type: 'openai', key: fakeKey }), null);
  assert.ok(!JSON.stringify(local.list()).includes(fakeKey));
});

test('llama.cpp adapter: unload and health work alongside existing discovery/load behaviour', async (t) => {
  const f = await fakeLlama();
  t.after(f.close);
  const cfg = { local: { endpoints: [{ name: 'll', url: f.url, type: 'llama.cpp' }] } };
  const local = createLocal({ db: openDb(':memory:'), config: () => cfg, checkTimeoutMs: 500 });
  assert.deepEqual(await local.health('ll'), { ok: true });
  await local.refresh();
  assert.equal(local.list().endpoints[0].models[0].loaded, true);

  assert.deepEqual(await local.unload('ll', 'qwen-llama'), { ok: true });
  assert.deepEqual(f.seen.find(s => s.path === '/models/unload').body, { model: 'qwen-llama' });
  assert.equal(local.list().endpoints[0].models[0].loaded, false);
});

test('health reports unreachable endpoints as ok: false for every adapter type', async () => {
  for (const type of ['llama.cpp', 'ollama', 'lmstudio', 'openai']) {
    const r = await adapterFor(type).health({ url: 'http://127.0.0.1:1', type }, { timeoutMs: 200 });
    assert.equal(r.ok, false, type);
    assert.ok(r.error, type);
  }
});

test('pi worker launch and broker /local/<endpoint>/v1 proxy work for every endpoint type', async (t) => {
  const [llama, ollama, lms, openai] = await Promise.all([fakeLlama(), fakeOllama(), fakeLmStudioV1(), fakeOpenAI()]);
  t.after(() => { llama.close(); ollama.close(); lms.close(); openai.close(); });

  const cfg = {
    local: {
      endpoints: [
        { name: 'ep-llama', url: llama.url, type: 'llama.cpp' },
        { name: 'ep-ollama', url: ollama.url, type: 'ollama', models: { 'gemma3:27b': { load: true } } },
        { name: 'ep-lms', url: lms.url, type: 'lmstudio', models: { 'google/gemma-3-27b': { load: true } } },
        { name: 'ep-openai', url: openai.url, type: 'openai', models: { 'vllm-qwen': { ctx: 65536 } } },
      ],
    },
  };
  const local = createLocal({ db: openDb(':memory:'), config: () => cfg, checkTimeoutMs: 500 });
  await local.refresh();

  const vendor = localVendor(cfg, local.discovered());
  const core = { authenticate: (tok) => (tok === 'wtok' ? { role: 'agent', agent: 'w1' } : null), call: async () => { throw new Error('unused'); } };
  const broker = await startServer(brokerHandler({ core, hub: null, dash: { handle: async () => false }, local, adminToken: 'adm' }));
  t.after(broker.close);

  const cases = [
    { ep: 'ep-llama', model: 'qwen-llama', expectPrefix: 'llama:' },
    { ep: 'ep-ollama', model: 'gemma3:27b', expectPrefix: 'ollama:' }, // unloaded + load: true -> proxy triggers warm-up
    { ep: 'ep-lms', model: 'google/gemma-3-27b', expectPrefix: 'lms:' }, // unloaded + load: true -> proxy triggers v1 load
    { ep: 'ep-openai', model: 'vllm-qwen', expectPrefix: 'openai:' },
  ];

  for (const c of cases) {
    // workerReady accepts this model on its endpoint.
    assert.deepEqual(local.workerReady({ model: c.model }), { endpoint: c.ep, model: c.model });

    // workerLocalEnv + piFiles produce a valid OpenAI-completions provider pointing at the broker proxy.
    const envJson = workerLocalEnv(vendor, c.model);
    const files = piFiles({ HAUPTLING_LOCAL: envJson, HAUPTLING_BROKER: broker.url });
    const piModels = JSON.parse(files['models.json']);
    const prov = piModels.providers['hauptling-local'];
    assert.equal(prov.baseUrl, `${broker.url}/local/${c.ep}/v1`);
    assert.equal(prov.api, 'openai-completions');
    const pm = prov.models.find(m => m.id === c.model);
    assert.ok(pm && pm.contextWindow >= 48 * 1024, `${c.ep}/${c.model} contextWindow`);

    // Streaming chat through the broker proxy works end-to-end.
    const res = await fetch(`${prov.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wtok' },
      body: JSON.stringify({ model: c.model, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200, `${c.ep} proxy status`);
    const text = await res.text();
    assert.match(text, new RegExp(`${c.expectPrefix}${c.model}`));
    assert.match(text, /\[DONE\]/);
  }
});
