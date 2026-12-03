/**
 * Per-type adapters for local model endpoints (PRD "Local endpoints and local-priority mode"):
 *   - `llama.cpp`: `/v1/models`, `/props`, router `/models/load` & `/models/unload`
 *   - `ollama`: `/api/tags`, `/api/ps`, `/api/show`, warm-up & `keep_alive: 0` via `/api/generate`
 *   - `lmstudio`: `/api/v1/models`, `/api/v1/models/load`, `/api/v1/models/unload` (v0 fallback on 404)
 *   - `openai`: generic `/v1/models` for ids only; context and models from config; no load control
 *
 * Every adapter exposes `{ type, listModels, health, load, unload, chatBody }`.
 * Chat completions and the worker proxy always go through the endpoint's OpenAI-compatible `/v1`.
 */

const positiveInt = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};

const combineSignal = (timeoutMs, signal) => AbortSignal.any([
  AbortSignal.timeout(Math.max(1, timeoutMs)),
  ...(signal ? [signal] : []),
]);

async function fetchJson(get, url, { headers = {}, timeoutMs = 5000, method = 'GET', body = undefined, signal = undefined } = {}) {
  const r = await get(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json', ...headers } : headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: combineSignal(timeoutMs, signal),
  });
  if (!r.ok) {
    const err = new Error(`HTTP ${r.status} from ${url}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

const errorMessage = (e, timeoutMs) => (e?.name === 'TimeoutError'
  ? `no answer in ${timeoutMs / 1000} s`
  : (e?.cause?.code || e?.message || 'error'));

// ---------- llama.cpp ----------

/** Real context from `/props` (llama.cpp: per-slot `n_ctx`). */
const propsCtx = (p) => positiveInt(p?.default_generation_settings?.n_ctx ?? p?.n_ctx);

/** `--ctx-size N` / `-c N` from a router's model args (that model's whole context; used while it isn't loaded). */
function argsCtx(args) {
  if (!Array.isArray(args)) return null;
  const i = args.findIndex(a => a === '--ctx-size' || a === '-c');
  return i >= 0 ? positiveInt(args[i + 1]) : null;
}

/** A router lists `status: {value: "loaded"|"unloaded"|"loading"}`; a single-model server lists none: it is loaded. */
export const isLlamaLoaded = (m) => (m.status == null ? true : (typeof m.status === 'string' ? m.status : m.status.value) === 'loaded');

const llamaCppAdapter = {
  type: 'llama.cpp',

  async listModels(ep, { fetch: get = globalThis.fetch, headers = {}, timeoutMs = 5000, ctxCache = null } = {}) {
    const j = await fetchJson(get, `${ep.url}/v1/models`, { headers, timeoutMs });
    const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
    const models = [];
    for (const m of list) {
      const id = m.id ?? m.model ?? m.name;
      if (!id) continue;
      const loaded = isLlamaLoaded(m);
      let liveCtx = ctxCache?.get(id) ?? null;
      if (!loaded) {
        ctxCache?.delete(id);
        liveCtx = null;
      } else if (liveCtx == null) {
        const p = await fetchJson(get, `${ep.url}/props?model=${encodeURIComponent(id)}`, { headers, timeoutMs }).catch(() => null);
        liveCtx = propsCtx(p);
        if (liveCtx && ctxCache) ctxCache.set(id, liveCtx);
      }
      models.push({ id, loaded, ctx: liveCtx ?? argsCtx(m.status?.args) ?? positiveInt(m.meta?.n_ctx) ?? ep.models?.[id]?.ctx ?? null });
    }
    return models;
  },

  async health(ep, { fetch: get = globalThis.fetch, headers = {}, timeoutMs = 5000 } = {}) {
    try {
      await fetchJson(get, `${ep.url}/v1/models`, { headers, timeoutMs });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errorMessage(e, timeoutMs) };
    }
  },

  async load(ep, id, { fetch: get = globalThis.fetch, headers = {}, until, now = Date.now, checkTimeoutMs = 5000, loadPollMs = 1000, signal = undefined } = {}) {
    const slow = { reason: 'timeout', detail: `loading ${id}` };
    let refused = null;
    try {
      const r = await get(`${ep.url}/models/load`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ model: id }),
        signal: combineSignal(until - now(), signal),
      });
      if (!r.ok) refused = `HTTP ${r.status} loading ${id}`; // it may be loading already: `/models` tells
    } catch (e) {
      return signal?.aborted ? { reason: 'gone' } : e.name === 'TimeoutError' ? slow : { reason: 'error', detail: e.cause?.code || e.message };
    }
    while (now() < until && !signal?.aborted) {
      const j = await fetchJson(get, `${ep.url}/models`, { headers, timeoutMs: Math.min(checkTimeoutMs, Math.max(1, until - now())), signal }).catch(() => null);
      const m = (j?.data || j?.models || []).find(x => (x.id ?? x.model ?? x.name) === id);
      if (m && isLlamaLoaded(m)) return null;
      if (refused && m && (m.status?.value ?? m.status) !== 'loading') return { reason: 'error', detail: refused };
      await new Promise(r => setTimeout(r, loadPollMs));
    }
    return signal?.aborted ? { reason: 'gone' } : slow;
  },

  async unload(ep, id, { fetch: get = globalThis.fetch, headers = {}, timeoutMs = 5000, signal = undefined, ctxCache = null } = {}) {
    try {
      const r = await get(`${ep.url}/models/unload`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ model: id }),
        signal: combineSignal(timeoutMs, signal),
      });
      if (!r.ok) return { ok: false, detail: `HTTP ${r.status} unloading ${id}` };
      ctxCache?.delete(id);
      return { ok: true };
    } catch (e) {
      return { ok: false, detail: errorMessage(e, timeoutMs) };
    }
  },

  chatBody(base, { think }) {
    return { ...base, chat_template_kwargs: { enable_thinking: Boolean(think) } };
  },
};

// ---------- ollama ----------

/** Extracts context length from Ollama's `/api/show` response (`parameters` num_ctx or `model_info.*.context_length`). */
function ollamaShowCtx(show) {
  if (!show || typeof show !== 'object') return null;
  if (typeof show.parameters === 'string') {
    const m = /(?:^|\n)\s*num_ctx\s+(\d+)\b/.exec(show.parameters);
    if (m) {
      const n = positiveInt(m[1]);
      if (n) return n;
    }
  }
  const info = show.model_info;
  if (info && typeof info === 'object') {
    const arch = typeof info['general.architecture'] === 'string' ? info['general.architecture'] : null;
    if (arch) {
      const n = positiveInt(info[`${arch}.context_length`]);
      if (n) return n;
    }
    for (const [k, v] of Object.entries(info)) {
      if (k.endsWith('.context_length')) {
        const n = positiveInt(v);
        if (n) return n;
      }
    }
  }
  return null;
}

const ollamaAdapter = {
  type: 'ollama',

  async listModels(ep, { fetch: get = globalThis.fetch, headers = {}, timeoutMs = 5000, ctxCache = null } = {}) {
    const [tags, ps] = await Promise.all([
      fetchJson(get, `${ep.url}/api/tags`, { headers, timeoutMs }),
      fetchJson(get, `${ep.url}/api/ps`, { headers, timeoutMs }).catch(() => ({ models: [] })),
    ]);
    const loadedSet = new Set();
    const psCtx = new Map();
    const psIds = [];
    for (const p of Array.isArray(ps?.models) ? ps.models : []) {
      const name = p?.name ?? p?.model;
      const model = p?.model ?? p?.name;
      if (name) { loadedSet.add(name); psIds.push(name); }
      if (model) loadedSet.add(model);
      const c = positiveInt(p?.context_length);
      if (c) {
        if (name) psCtx.set(name, c);
        if (model) psCtx.set(model, c);
      }
    }
    const ids = [];
    const seen = new Set();
    for (const m of Array.isArray(tags?.models) ? tags.models : []) {
      const id = m?.name ?? m?.model;
      if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
    }
    for (const id of psIds) {
      if (!seen.has(id)) { seen.add(id); ids.push(id); }
    }
    const models = [];
    for (const id of ids) {
      const loaded = loadedSet.has(id);
      let showCtx = ctxCache?.has(id) ? ctxCache.get(id) : undefined;
      if (showCtx === undefined) {
        const show = await fetchJson(get, `${ep.url}/api/show`, { method: 'POST', body: { model: id }, headers, timeoutMs }).catch(() => null);
        showCtx = ollamaShowCtx(show);
        if (showCtx != null && ctxCache) ctxCache.set(id, showCtx);
      }
      models.push({ id, loaded, ctx: psCtx.get(id) ?? showCtx ?? ep.models?.[id]?.ctx ?? null });
    }
    return models;
  },

  async health(ep, { fetch: get = globalThis.fetch, headers = {}, timeoutMs = 5000 } = {}) {
    try {
      await fetchJson(get, `${ep.url}/api/tags`, { headers, timeoutMs });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errorMessage(e, timeoutMs) };
    }
  },

  async load(ep, id, { fetch: get = globalThis.fetch, headers = {}, until, now = Date.now, signal = undefined } = {}) {
    const slow = { reason: 'timeout', detail: `loading ${id}` };
    const cfgCtx = positiveInt(ep.models?.[id]?.ctx);
    const body = { model: id, prompt: '', stream: false, ...(cfgCtx ? { options: { num_ctx: cfgCtx } } : {}) };
    try {
      const r = await get(`${ep.url}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: combineSignal(until - now(), signal),
      });
      if (!r.ok) return { reason: 'error', detail: `HTTP ${r.status} loading ${id}` };
      return null;
    } catch (e) {
      return signal?.aborted ? { reason: 'gone' } : e.name === 'TimeoutError' ? slow : { reason: 'error', detail: e.cause?.code || e.message };
    }
  },

  async unload(ep, id, { fetch: get = globalThis.fetch, headers = {}, timeoutMs = 5000, signal = undefined } = {}) {
    try {
      const r = await get(`${ep.url}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ model: id, prompt: '', stream: false, keep_alive: 0 }),
        signal: combineSignal(timeoutMs, signal),
      });
      if (!r.ok) return { ok: false, detail: `HTTP ${r.status} unloading ${id}` };
      return { ok: true };
    } catch (e) {
      return { ok: false, detail: errorMessage(e, timeoutMs) };
    }
  },

  chatBody(base) { return base; },
};

// ---------- lmstudio ----------

const isEmbeddingModel = (m) => m?.type === 'embedding' || m?.type === 'embeddings';

const lmStudioAdapter = {
  type: 'lmstudio',

  async listModels(ep, { fetch: get = globalThis.fetch, headers = {}, timeoutMs = 5000, instanceCache = null } = {}) {
    let j;
    let isV0 = false;
    try {
      j = await fetchJson(get, `${ep.url}/api/v1/models`, { headers, timeoutMs });
    } catch (e) {
      if (e.status !== 404) throw e;
      j = await fetchJson(get, `${ep.url}/api/v0/models`, { headers, timeoutMs });
      isV0 = true;
    }
    const list = isV0
      ? (Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [])
      : (Array.isArray(j?.models) ? j.models : Array.isArray(j?.data) ? j.data : []);
    const models = [];
    for (const m of list) {
      if (isEmbeddingModel(m)) continue;
      if (isV0) {
        const id = m?.id ?? m?.key;
        if (!id) continue;
        const loaded = m.state === 'loaded';
        if (!loaded) instanceCache?.delete(id);
        const ctx = positiveInt(m.loaded_context_length) ?? positiveInt(m.max_context_length) ?? ep.models?.[id]?.ctx ?? null;
        models.push({ id, loaded, ctx });
      } else {
        const id = m?.key ?? m?.id;
        if (!id) continue;
        const instances = Array.isArray(m.loaded_instances) ? m.loaded_instances : [];
        const loaded = instances.length > 0;
        if (loaded && instances[0]?.id) instanceCache?.set(id, instances[0].id);
        else instanceCache?.delete(id);
        const ctx = positiveInt(instances[0]?.config?.context_length) ?? positiveInt(m.max_context_length) ?? ep.models?.[id]?.ctx ?? null;
        models.push({ id, loaded, ctx });
      }
    }
    return models;
  },

  async health(ep, { fetch: get = globalThis.fetch, headers = {}, timeoutMs = 5000 } = {}) {
    try {
      await fetchJson(get, `${ep.url}/api/v1/models`, { headers, timeoutMs });
      return { ok: true };
    } catch (e) {
      if (e.status === 404) {
        try {
          await fetchJson(get, `${ep.url}/api/v0/models`, { headers, timeoutMs });
          return { ok: true };
        } catch (e2) {
          return { ok: false, error: errorMessage(e2, timeoutMs) };
        }
      }
      return { ok: false, error: errorMessage(e, timeoutMs) };
    }
  },

  async load(ep, id, { fetch: get = globalThis.fetch, headers = {}, until, now = Date.now, signal = undefined, instanceCache = null } = {}) {
    const slow = { reason: 'timeout', detail: `loading ${id}` };
    const cfgCtx = positiveInt(ep.models?.[id]?.ctx);
    const body = { model: id, ...(cfgCtx ? { context_length: cfgCtx } : {}) };
    try {
      const r = await get(`${ep.url}/api/v1/models/load`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: combineSignal(until - now(), signal),
      });
      if (r.ok) {
        const j = await r.json().catch(() => null);
        if (j?.instance_id && instanceCache) instanceCache.set(id, j.instance_id);
        return null;
      }
      if (r.status === 404) {
        // Older LM Studio v0: trigger JIT load via a minimal OpenAI chat request.
        const r2 = await get(`${ep.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ model: id, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false }),
          signal: combineSignal(until - now(), signal),
        });
        if (!r2.ok) return { reason: 'error', detail: `HTTP ${r2.status} loading ${id}` };
        return null;
      }
      return { reason: 'error', detail: `HTTP ${r.status} loading ${id}` };
    } catch (e) {
      return signal?.aborted ? { reason: 'gone' } : e.name === 'TimeoutError' ? slow : { reason: 'error', detail: e.cause?.code || e.message };
    }
  },

  async unload(ep, id, { fetch: get = globalThis.fetch, headers = {}, timeoutMs = 5000, signal = undefined, instanceCache = null } = {}) {
    const instanceId = instanceCache?.get(id) ?? id;
    try {
      const r = await get(`${ep.url}/api/v1/models/unload`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ instance_id: instanceId }),
        signal: combineSignal(timeoutMs, signal),
      });
      if (r.status === 404) return { ok: false, supported: false, detail: 'LM Studio server does not support /api/v1/models/unload' };
      if (!r.ok) return { ok: false, detail: `HTTP ${r.status} unloading ${id}` };
      instanceCache?.delete(id);
      return { ok: true };
    } catch (e) {
      return { ok: false, detail: errorMessage(e, timeoutMs) };
    }
  },

  chatBody(base) { return base; },
};

// ---------- openai (generic) ----------

const openaiAdapter = {
  type: 'openai',

  async listModels(ep, { fetch: get = globalThis.fetch, headers = {}, timeoutMs = 5000 } = {}) {
    const j = await fetchJson(get, `${ep.url}/v1/models`, { headers, timeoutMs });
    const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
    const ids = [];
    const seen = new Set();
    for (const m of list) {
      const id = m?.id ?? m?.model ?? m?.name;
      if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
    }
    for (const id of Object.keys(ep.models || {})) {
      if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
    }
    return ids.map(id => ({ id, loaded: true, ctx: positiveInt(ep.models?.[id]?.ctx) ?? null }));
  },

  async health(ep, { fetch: get = globalThis.fetch, headers = {}, timeoutMs = 5000 } = {}) {
    try {
      await fetchJson(get, `${ep.url}/v1/models`, { headers, timeoutMs });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errorMessage(e, timeoutMs) };
    }
  },

  async load() { return null; },

  async unload() { return { ok: false, supported: false, detail: 'openai endpoints do not support unload' }; },

  chatBody(base) { return base; },
};

export const ADAPTERS = {
  'llama.cpp': llamaCppAdapter,
  ollama: ollamaAdapter,
  lmstudio: lmStudioAdapter,
  openai: openaiAdapter,
};

/** Adapter for an endpoint object or type string (defaults to `llama.cpp`). */
export const adapterFor = (epOrType) => {
  const type = typeof epOrType === 'string' ? epOrType : epOrType?.type;
  return ADAPTERS[type] || ADAPTERS['llama.cpp'];
};
