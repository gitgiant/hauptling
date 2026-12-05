import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { kvDel, kvGet, kvSet } from './db.mjs';
import * as triage from './triage.mjs';
import { PI_LAUNCH } from './pi/worker.mjs';
import * as decisions from './decisions.mjs';
import { getSecret } from './secrets.mjs';
import { ENDPOINT_TYPES, checkEndpointType, checkWorkersCount } from './models.mjs';
import { adapterFor } from './local-adapters.mjs';

export { ENDPOINT_TYPES, checkEndpointType, adapterFor };

/**
 * Local model endpoints (PRD "Local models"): llama.cpp servers or routers on the tailnet, OpenAI-compatible.
 * The broker (hub only) checks them every minute, picks a model per job, limits concurrent requests per endpoint
 * in priority order, and serves broker-side jobs (`call`) and workers (`handle`, the `/local/<endpoint>/v1/...` proxy).
 * Nothing waits on an endpoint: `call` answers `{fallback: reason}` instead of throwing, and the job takes its own.
 */

/** Jobs and their queue priority: lower goes first. `test` is `hauptling local test`. */
export const PRIORITY = { test: 0, decide: 0, decision: 0, digest: 0, summary: 1, triage: 2, worker: 3 };
export const JOBS = ['triage', 'summary', 'decide', 'decision', 'digest', 'worker'];
/** Extra tokens a call that lets the model think gets on top of its answer's. */
export const THINK_TOKENS = 4096;
/** kv key of a model that answered 501 "not a decision model" on an endpoint. */
export const notDecisionKey = (endpoint, model) => `local:not-decision:${endpoint}:${model}`;

/** Trivial valid noul question for `local test` on decision-only endpoints (`/v1/systemone`). */
const TEST_DECISION = decisions.normalise({
  id: 'test-ok',
  type: 'noul',
  instructions: 'Does the state say OK?',
  criteria: 'The state says OK.',
  version: 1,
});

const trimUrl = (u) => String(u || '').replace(/\/+$/, '');

/**
 * Whether a job may use a model on an endpoint: the model's own `jobs` list (set via `local model --jobs`), else the
 * endpoint's `jobs[job]` list, else by kind. Without either list, `decision` takes decision models (`/v1/systemone`,
 * see `decisions.isDecisionModel`) and every other job takes the rest.
 */
export const jobAllows = (ep, job, id) => {
  if (Array.isArray(ep.models?.[id]?.jobs)) return ep.models[id].jobs.includes(job);
  if (Array.isArray(ep.jobs?.[job])) return ep.jobs[job].includes(id);
  return (job === 'decision') === decisions.isDecisionModel(id, ep);
};

/**
 * `local` from models.json, normalised. Shape: `{endpoints: [{name, url, api: "openai", type: "llama.cpp", workers: 1,
 * key?, models?: {<id>: {tier?, load?, ctx?, jobs?}}, jobs?: {<job>: [ids]}}], jobs?: {<job>: [ids]}}`;
 * an endpoint's `jobs` wins over the top-level one.
 */
export function localConfig(cfg) {
  const l = cfg?.local || {};
  const endpoints = (Array.isArray(l.endpoints) ? l.endpoints : []).filter(e => e?.name && e?.url)
    .map(e => ({
      api: 'openai',
      ...e,
      type: ENDPOINT_TYPES.includes(e.type) ? e.type : 'llama.cpp',
      workers: Number.isInteger(e.workers) && e.workers >= 1 ? e.workers : 1,
      url: trimUrl(e.url),
      models: e.models || {},
      jobs: { ...(l.jobs || {}), ...(e.jobs || {}) },
    }));
  return { endpoints };
}

/** Real context a worker model needs (PRD: refused under 48k). */
export const WORKER_MIN_CTX = 48 * 1024;
/** Context assumed for a model whose real context isn't known (not loaded, no `ctx` in models.json). */
export const DEFAULT_WORKER_CTX = WORKER_MIN_CTX;

/** Default tier of a local worker model when models.json doesn't set one: Qwen counts as tier 1 (PRD "Balancing by headroom"), others 0. */
export const defaultLocalTier = (id) => (/qwen/i.test(String(id || '')) ? 1 : 0);

const modelTier = (ep, id) => Number.isInteger(ep.models[id]?.tier) ? ep.models[id].tier : defaultLocalTier(id);

/** Worker model ids advertised by or configured for an endpoint, including unloaded models. */
const workerModels = (ep, found) => new Set(
  [...found.map(m => m.id), ...Object.keys(ep.models)].filter(id => jobAllows(ep, 'worker', id)),
);

/**
 * The `local` worker vendor as a models.json vendor entry (it isn't one: `local` is a top-level key): every endpoint's
 * models its `jobs.worker` allows (default: all but decision models), discovered (`discovered`, from `createLocal().discovered()`) or
 * configured, tier 1 for Qwen / 0 otherwise unless set, price 0. Each entry describes one model on one endpoint.
 */
export function localVendor(cfg, discovered = null) {
  const models = [];
  for (const ep of localConfig(cfg).endpoints) {
    const found = discovered?.endpoints?.find(e => e.name === ep.name)?.models || [];
    for (const id of workerModels(ep, found)) {
      const m = found.find(x => x.id === id) || {}, c = ep.models[id] || {};
      models.push({ id, model: id, tier: modelTier(ep, id), endpoint: ep.name, ctx: m.ctx ?? c.ctx ?? null, loaded: m.loaded ?? null,
        reasoning: typeof c.reasoning === 'boolean' ? c.reasoning : /qwen/i.test(id), usd_in: 0, usd_out: 0, usd_cache: 0, notes: `local, endpoint ${ep.name}` });
    }
  }
  const l = cfg?.local || {};
  return { enabled: cfg?.vendors?.local?.enabled !== false, launch: Array.isArray(l.launch) ? l.launch : PI_LAUNCH, models };
}

/** models.json with `vendors.local` added (not in `order`, so no rotation picks it). */
export const withLocalVendor = (cfg, discovered = null) => ({ ...cfg, vendors: { ...cfg.vendors, local: localVendor(cfg, discovered) } });

/** What a pi worker's `hauptling prepare local` needs (env HAUPTLING_LOCAL): its endpoint and that endpoint's worker models. */
export function workerLocalEnv(vendorEntry, model, endpoint = null) {
  const m = vendorEntry.models.find(x => x.id === model && (!endpoint || x.endpoint === endpoint));
  if (!m) throw new Error(`No local model "${model}"`);
  const models = vendorEntry.models.filter(x => x.endpoint === m.endpoint).map(x => ({ id: x.id, ctx: x.ctx || DEFAULT_WORKER_CTX, reasoning: x.reasoning }));
  return JSON.stringify({ endpoint: m.endpoint, models });
}

/** Checks a name and URL for `local add`. */
export function checkEndpoint(name, url) {
  if (!/^[\w.-]+$/.test(String(name || ''))) throw new Error(`Endpoint name "${name}": letters, digits, . _ - only`);
  let u;
  try { u = new URL(url); } catch { throw new Error(`Not a URL: "${url}" (e.g. http://desktop:9931)`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`Not an http(s) URL: ${url}`);
  return { name, url: trimUrl(u.href) };
}

/** Validates `--workers N` (integer >= 1) and refuses when N × 48k exceeds a known server context. */
export function checkWorkers(value, knownCtx = null) {
  const n = checkWorkersCount(value);
  if (knownCtx != null && Number.isFinite(knownCtx) && knownCtx > 0 && n * WORKER_MIN_CTX > knownCtx) {
    throw new Error(`workers=${n} needs ${(n * WORKER_MIN_CTX) / 1024}k context (${n} × ${WORKER_MIN_CTX / 1024}k), exceeding known context (${Math.round(knownCtx / 1024)}k)`);
  }
  return n;
}

/** Parses `--jobs a,b` (or `none` / `-` / empty for `[]`) and checks every job name. */
export function parseModelJobs(value) {
  const s = String(value ?? '').trim();
  if (!s || s === 'none' || s === '-') return [];
  const jobs = [...new Set(s.split(',').map(x => x.trim()).filter(Boolean))];
  for (const j of jobs) {
    if (!JOBS.includes(j)) throw new Error(`Unknown job "${j}" (jobs: ${JOBS.join(', ')})`);
  }
  return jobs;
}

/** Parses `--tier N` (integer >= 0). */
export function parseModelTier(value) {
  const n = Number(value);
  if (value === '' || value == null || typeof value === 'boolean' || !Number.isInteger(n) || n < 0) {
    throw new Error(`--tier must be a non-negative integer (got "${value}")`);
  }
  return n;
}

/** Parses `--ctx N` (positive integer, or `<N>k` for N × 1024). */
export function parseModelCtx(value) {
  const s = String(value ?? '').trim();
  const m = /^(\d+)[kK]$/.exec(s);
  const n = m ? Number(m[1]) * 1024 : Number(s);
  if (!s || !Number.isInteger(n) || n < 1) throw new Error(`--ctx must be a positive integer or Nk (got "${value}")`);
  return n;
}

/** Largest known model context for an endpoint from broker discovery and/or models.json, else null. */
export function knownEndpointContext(ep, discoveredEp = null) {
  const ctxs = [];
  for (const m of discoveredEp?.models || []) if (Number.isFinite(m?.ctx) && m.ctx > 0) ctxs.push(m.ctx);
  for (const m of Object.values(ep?.models || {})) if (Number.isFinite(m?.ctx) && m.ctx > 0) ctxs.push(m.ctx);
  return ctxs.length ? Math.max(...ctxs) : null;
}

/**
 * Best-effort probe of an endpoint's largest known context (for `local add/set --workers` when the broker hasn't
 * checked it yet), using the adapter for `type`. Returns null when unreachable or when the endpoint reports no context.
 */
export async function probeEndpointContext(url, { type = 'llama.cpp', key = null, fetch: get = globalThis.fetch, timeoutMs = 3000 } = {}) {
  const base = trimUrl(url);
  const headers = key ? { authorization: `Bearer ${key}` } : {};
  try {
    const models = await adapterFor(type).listModels({ url: base, type, models: {} }, { fetch: get, headers, timeoutMs });
    const ctxs = models.map(m => m.ctx).filter(c => Number.isFinite(c) && c > 0);
    return ctxs.length ? Math.max(...ctxs) : null;
  } catch { return null; }
}

/** Text a model wrote, without thinking it put in the answer itself (`<think>…</think>`). */
export const stripThink = (s) => String(s ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^[\s\S]*<\/think>/, '').trim();

/** Token counts and GPU time from an OpenAI (or Anthropic) style response or stream chunk. */
function usageOf(j, into) {
  const u = j?.usage;
  if (u) {
    into.tokensIn = u.prompt_tokens ?? u.input_tokens ?? into.tokensIn;
    into.tokensOut = u.completion_tokens ?? u.output_tokens ?? into.tokensOut;
  }
  const t = j?.timings;
  if (t) into.gpuMs = Math.round((t.prompt_ms || 0) + (t.predicted_ms || 0));
  return into;
}

/**
 * @param {object} o
 * @param {import('node:sqlite').DatabaseSync} o.db
 * @param {() => object} o.config  models.json (the `local` part is read on every check and call)
 * @param {typeof fetch} [o.fetch]
 */
export function createLocal({ db, config, log = () => {}, fetch: get = globalThis.fetch, now = Date.now, checkMs = 60e3, checkTimeoutMs = 5e3, proxyWaitMs = 600e3, proxyIdleMs = 300e3, loadMs = 60e3, loadPollMs = 1000, catalogueDir = decisions.CATALOGUE_DIR, secret = getSecret, restart = null }) {
  /** name → {up, checkedAt, error, models, active, waiters, ctx} */
  const states = new Map();
  let seq = 0, timer = null;
  let snapshotEndpoints = null;
  const endpoints = () => {
    if (snapshotEndpoints) return snapshotEndpoints;
    try { return localConfig(config()).endpoints; } catch (e) { log(`local: models.json: ${e.message}`); return []; }
  };
  function withSnapshot(fn) {
    const previous = snapshotEndpoints;
    snapshotEndpoints = endpoints();
    try { return fn(); } finally { snapshotEndpoints = previous; }
  }
  const find = (name) => endpoints().find(e => e.name === name);
  const stateOf = (name) => {
    if (!states.has(name)) states.set(name, { up: null, checkedAt: null, error: null, models: [], active: 0, waiters: [], ctx: new Map(), instances: new Map(), type: null });
    return states.get(name);
  };
  const paused = (name) => kvGet(db, `local:paused:${name}`) === '1';
  /** endpoint → the IDs of pi workers running there; the core sets it (`setWorkers`), for `local list`. */
  let workersOf = () => ({});
  const jobOn = (job) => kvGet(db, `local:off:${job}`) !== '1';

  const record = (r) => {
    if (r.outcome === 'error') log(`local: ${r.endpoint} ${r.job} call failed (${r.model}): ${r.detail || 'no error text'}`);
    try {
      const error = r.outcome === 'ok' || !r.detail ? null : String(r.detail).slice(0, 300);
      db.prepare('INSERT INTO local_calls (at, endpoint, model, job, agent, tokens_in, tokens_out, gpu_ms, ms, outcome, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(new Date(now()).toISOString(), r.endpoint ?? null, r.model ?? null, r.job, r.agent ?? null, r.tokensIn ?? null, r.tokensOut ?? null, r.gpuMs ?? null, r.ms ?? null, r.outcome, error);
    } catch (e) { log(`local: record failed: ${e.message}`); }
  };

  const keyOf = (ep) => secret(ep.name) || ep.key || null;
  const auth = (ep) => { const k = keyOf(ep); return k ? { authorization: `Bearer ${k}` } : {}; };

  /** Discovery and health in one via the endpoint's adapter. */
  async function check(ep) {
    const st = stateOf(ep.name);
    const was = st.up;
    if (st.type && st.type !== ep.type) {
      st.ctx.clear();
      st.instances.clear();
    }
    st.type = ep.type;
    try {
      const models = await adapterFor(ep.type).listModels(ep, {
        fetch: get, headers: auth(ep), timeoutMs: checkTimeoutMs, ctxCache: st.ctx, instanceCache: st.instances,
      });
      Object.assign(st, { up: true, error: null, models, everUp: true });
    } catch (e) {
      Object.assign(st, { up: false, error: e.name === 'TimeoutError' ? `no answer in ${checkTimeoutMs / 1000} s` : (e.cause?.code || e.message) });
    }
    st.checkedAt = now();
    if (was !== st.up) log(`local: ${ep.name} ${st.up ? `up (${st.models.length} model(s))` : `down: ${st.error}`}`);
    return st;
  }

  /**
   * A `load: true` model that isn't loaded is loaded via the endpoint's adapter (`llama.cpp` router load, Ollama
   * warm-up, LM Studio REST load, or no-op for `openai`). Null once ready (or needs no loading), else `{reason, detail}`.
   */
  async function load(ep, id, deadline, signal) {
    const st = stateOf(ep.name);
    const known = st.models.find(m => m.id === id);
    if (!known || known.loaded || ep.models[id]?.load !== true) return null;
    const until = Math.min(deadline, now() + loadMs);
    const err = await adapterFor(ep.type).load(ep, id, {
      fetch: get, headers: auth(ep), until, now, checkTimeoutMs, loadPollMs, signal, instanceCache: st.instances,
    });
    if (err) return err;
    await check(ep); // contexts, and what the server loaded/unloaded
    return null;
  }

  /** Unloads a model on the named endpoint via its adapter. */
  async function unload(name, id, { timeoutMs = checkTimeoutMs, signal = undefined } = {}) {
    const ep = find(name);
    if (!ep) throw new Error(`No local endpoint "${name}"`);
    const st = stateOf(ep.name);
    const r = await adapterFor(ep.type).unload(ep, id, {
      fetch: get, headers: auth(ep), timeoutMs, signal, ctxCache: st.ctx, instanceCache: st.instances,
    });
    if (r.ok) await check(ep);
    return r;
  }

  /** Lightweight reachability check for the named endpoint via its adapter. */
  async function health(name, { timeoutMs = checkTimeoutMs } = {}) {
    const ep = find(name);
    if (!ep) throw new Error(`No local endpoint "${name}"`);
    return adapterFor(ep.type).health(ep, { fetch: get, headers: auth(ep), timeoutMs });
  }

  /** Checks every endpoint (or one) now. */
  async function refresh(name) {
    const eps = endpoints().filter(e => !name || e.name === name);
    if (name && !eps.length) throw new Error(`No local endpoint "${name}" (have: ${endpoints().map(e => e.name).join(', ') || 'none; add one with hauptling local add NAME URL'})`);
    for (const n of states.keys()) if (!endpoints().some(e => e.name === n)) states.delete(n);
    for (const ep of eps) drain(ep.name, stateOf(ep.name));
    await Promise.all(eps.map(check));
    return list();
  }

  function start() {
    if (timer) return;
    const tick = () => refresh().catch(e => log(`local: check failed: ${e.message}`));
    tick();
    timer = setInterval(tick, checkMs);
    timer.unref?.();
  }
  const stop = () => { clearInterval(timer); timer = null; };

  /** The models a job may use on an endpoint, in preference order: its list (default: all), loaded or `load: true`. */
  function usable(ep, job) {
    const st = stateOf(ep.name);
    const ids = st.models.map(m => m.id);
    const ordered = job === 'worker' ? [...new Set([...Object.keys(ep.models), ...ids])].filter(id => ids.includes(id)) : ids;
    const kind = ordered.filter(id => jobAllows(ep, job, id) && !(job === 'decision' && notDecision(ep, id)));
    const prefs = Array.isArray(ep.jobs[job])
      ? [...ep.jobs[job].filter(id => kind.includes(id)), ...kind.filter(id => !ep.jobs[job].includes(id))]
      : job === 'decision' ? decisions.decisionOrder(kind) : kind;
    return prefs.map(id => st.models.find(m => m.id === id)).filter(m => m.loaded || ep.models[m.id]?.load === true);
  }

  /** Rank eligible worker models by tier, spare worker slots, then config order.
   * A pinned model can use an unknown context. Automatic placement requires a known 48k context.
   * `busy` maps each endpoint to the IDs of workers running or reserved there.
   */
  /** Whether some endpoint can take a worker model at all: its `jobs.worker` (or the model's own list) allows one. Config-level,
   * so a queued worker is not kept waiting for an endpoint that would throw at spawn (`jobs.worker: []` on every endpoint). */
  function workerUsable() {
    // Models unknown (never probed, or the first probe failed; `everUp` is false): it counts unless its jobs.worker is [].
    // So a prefer-local task queues for it and only overflows to paid after the 15-min down window (core LOCAL_OVERFLOW_MS).
    return endpoints().some(ep => {
      const st = stateOf(ep.name);
      if (!st.everUp) return !(Array.isArray(ep.jobs?.worker) && ep.jobs.worker.length === 0);
      return workerModels(ep, st.models).size > 0;
    });
  }

  function workerReady({ model = null, endpoint = null, busy = new Map(), difficulty = 'normal', maxTier = Infinity } = {}) {
    const eps = endpoints().filter(ep => !endpoint || ep.name === endpoint);
    if (!eps.length) return { reason: endpoint ? `no local endpoint ${endpoint}` : 'no local endpoint' };
    if (!jobOn('worker')) return { reason: 'job worker is off (hauptling local set worker on)' };
    let first = null, best = null;
    for (const ep of eps) {
      const st = stateOf(ep.name);
      if (model && !workerModels(ep, st.models).has(model)) continue;
      const holder = busy.get(ep.name);
      const holders = typeof holder === 'string' ? [holder] : holder || [];
      const free = ep.workers - holders.length;
      let reason;
      if (paused(ep.name)) reason = `${ep.name} is paused`;
      else if (st.up === null) reason = `${ep.name} is not checked yet`;
      else if (!st.up) reason = `${ep.name} is down${st.error ? ` (${st.error})` : ''}`;
      else if (free <= 0) reason = `${ep.name} runs ${holders.join(', ')}`;
      else {
        for (const m of usable(ep, 'worker')) {
          if (model && m.id !== model) continue;
          const ctx = m.ctx ?? ep.models[m.id]?.ctx;
          if (ctx == null ? !model : ctx < WORKER_MIN_CTX) continue;
          const tier = modelTier(ep, m.id);
          if (tier > maxTier) continue;
          const rank = difficulty === 'easy' ? -tier : tier;
          if (!best || rank > best.rank || (rank === best.rank && free > best.free)) {
            best = { model: m.id, endpoint: ep.name, rank, free };
          }
        }
        reason = `${ep.name} has no worker model${model ? ` ${model}` : ''} (loaded or load: true, ${WORKER_MIN_CTX / 1024}k context or more)`;
      }
      first ||= reason;
    }
    return best ? { endpoint: best.endpoint, model: best.model } : { reason: first || `no local endpoint has ${model}` };
  }

  /** Choose by free request slots. Reserve synchronously with selection for concurrent broker calls.
   * A decision call goes to an endpoint that holds no live local worker when one can take it (PRD "Decision failures"); a
   * holder is picked only when no other endpoint has a decision model. */
  async function choose(job, only, pick = (l) => l[0], deadline = null) {
    const eps = endpoints().filter(e => !only || e.name === only);
    if (!eps.length) return { fallback: 'no endpoint' };
    await Promise.all(eps.filter(ep => !paused(ep.name) && stateOf(ep.name).up === null).map(check));
    const holds = workersOf();
    const holderRank = (ep) => (job === 'decision' && !only && (holds[ep.name]?.length ?? 0) > 0 ? 1 : 0);
    let first = null, best = null, mostFree = -1, bestRank = Infinity;
    for (const ep of eps) {
      const st = stateOf(ep.name);
      const model = pick(usable(ep, job));
      const reason = paused(ep.name) ? 'paused' : !st.up ? 'down' : !model ? 'no model' : null;
      if (reason) { first ||= reason; continue; }
      const free = Math.max(0, ep.workers - st.active);
      const rank = holderRank(ep);
      if (rank < bestRank || (rank === bestRank && free > mostFree)) { best = { ep, model: model.id }; mostFree = free; bestRank = rank; }
    }
    if (!best) return { fallback: first };
    if (deadline != null) best.slot = await acquire(best.ep.name, PRIORITY[job] ?? PRIORITY.worker, deadline - now());
    return best;
  }

  /** Fill newly available request slots from the priority/FIFO queue. Re-read the limit after config edits. */
  function drain(name, st) {
    const capacity = find(name)?.workers ?? 0;
    while (st.waiters.length && st.active < capacity) {
      if (paused(name) && st.waiters[0].prio === PRIORITY.worker) break;
      st.waiters[0].grant();
    }
  }

  function acquire(name, prio, waitMs, signal) {
    const st = stateOf(name);
    if (signal?.aborted) return Promise.resolve({ ok: false, reason: 'gone' });
    if (paused(name) && prio !== PRIORITY.worker) return Promise.resolve({ ok: false, reason: 'paused' });
    const claim = () => {
      st.active++;
      let held = true;
      return { ok: true, release() {
        if (!held) return;
        held = false;
        st.active--;
        drain(name, st);
      } };
    };
    if (!st.waiters.length && st.active < (find(name)?.workers ?? 0)) return Promise.resolve(claim());
    return new Promise(resolve => {
      const w = { prio, seq: seq++ };
      const done = (r) => { clearTimeout(w.timer); signal?.removeEventListener('abort', w.abort); const i = st.waiters.indexOf(w); if (i >= 0) st.waiters.splice(i, 1); resolve(r); };
      w.grant = () => done(claim());
      w.refuse = (reason) => done({ ok: false, reason });
      w.timer = setTimeout(() => w.refuse('busy'), Math.max(0, waitMs));
      w.abort = () => w.refuse('gone');
      signal?.addEventListener('abort', w.abort);
      st.waiters.push(w);
      st.waiters.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
      drain(name, st);
    });
  }

  /**
   * A broker-side job's model call. Never throws for the endpoint's state: answers
   * `{text, model, endpoint, tokens, tokensIn, tokensOut, ms, gpuMs}` or `{fallback, detail?}` where fallback is
   * off (`local set JOB off`), no endpoint, paused, down, no model, busy (queued past timeoutMs), timeout, error or empty.
   * Thinking is off unless `think` (then THINK_TOKENS more may be spent); only the final text comes back.
   * @param {string} job  triage | summary | decide | digest | worker | test
   * @param {{messages: object[], maxTokens?: number, timeoutMs?: number, json?: boolean, think?: boolean, agent?: string, endpoint?: string}} o
   */
  async function call(job, { messages, maxTokens = 512, timeoutMs = 60e3, json = false, think = false, agent = null, endpoint = null } = {}) {
    const t0 = now();
    const fb = (fallback, extra = {}) => { record({ job, agent, outcome: fallback, ms: now() - t0, ...extra }); return { fallback, ...(extra.detail ? { detail: extra.detail } : {}) }; };
    if (job !== 'test' && !jobOn(job)) return fb('off');
    const pick = await choose(job, endpoint, undefined, t0 + timeoutMs);
    if (pick.fallback) return fb(pick.fallback, { endpoint });
    const { ep, model, slot } = pick;
    if (!slot.ok) return fb(slot.reason, { endpoint: ep.name, model });
    const ctl = new AbortController();
    let timer;
    try {
      const unready = await load(ep, model, t0 + timeoutMs);
      if (unready) return fb(unready.reason, { endpoint: ep.name, model, detail: unready.detail });
      const sent = now();
      const left = timeoutMs - (sent - t0);
      if (left <= 0) return fb('busy', { endpoint: ep.name, model });
      timer = setTimeout(() => ctl.abort(), left);
      const body = adapterFor(ep.type).chatBody({
        model, messages, stream: false, max_tokens: think ? maxTokens + THINK_TOKENS : maxTokens,
        ...(json ? { response_format: { type: 'json_object' } } : {}),
      }, { think });
      let r;
      try {
        r = await get(`${ep.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth(ep) }, body: JSON.stringify(body), signal: ctl.signal });
      } catch (e) {
        if (ctl.signal.aborted) return fb('timeout', { endpoint: ep.name, model });
        const st = stateOf(ep.name);
        Object.assign(st, { up: false, error: e.cause?.code || e.message, checkedAt: now() });
        log(`local: ${ep.name} down: ${st.error}`);
        return fb('down', { endpoint: ep.name, model, detail: st.error });
      }
      let j;
      try { j = await r.json(); } catch (e) {
        if (ctl.signal.aborted) return fb('timeout', { endpoint: ep.name, model });
        return fb('error', { endpoint: ep.name, model, detail: `HTTP ${r.status}: not JSON` });
      }
      if (!r.ok) return fb('error', { endpoint: ep.name, model, detail: `HTTP ${r.status}: ${String(j?.error?.message || j?.error || '').slice(0, 200)}` });
      const u = usageOf(j, { tokensIn: null, tokensOut: null, gpuMs: null });
      const ms = now() - sent;
      const text = stripThink(j?.choices?.[0]?.message?.content);
      const got = { endpoint: ep.name, model: j?.model || model, tokensIn: u.tokensIn, tokensOut: u.tokensOut, gpuMs: u.gpuMs ?? ms };
      if (!text) return fb('empty', { ...got, detail: j?.choices?.[0]?.finish_reason === 'length' ? 'ran out of tokens' : 'no text' });
      record({ job, agent, outcome: 'ok', ms, ...got });
      return { text, ...got, tokens: (u.tokensIn || 0) + (u.tokensOut || 0), ms };
    } finally {
      clearTimeout(timer);
      slot.release();
    }
  }

  /**
   * A decision model's answer (job `decision`): `POST <endpoint>/v1/systemone` with `body` and the chosen model. The job's
   * first usable model, or its second for `hard` questions (the first when there is no second); `model` asks for one.
   * Never throws for the endpoint's state: `{json, model, endpoint, ms, gpuMs}` or `{fallback, detail?}` as `call`.
   */
  async function systemone({ body, hard = false, model: want = null, timeoutMs = 60e3, agent = null, endpoint = null }) {
    const job = 'decision', t0 = now();
    const fb = (fallback, extra = {}) => { record({ job, agent, outcome: fallback, ms: now() - t0, ...extra }); return { fallback, ...(extra.detail ? { detail: extra.detail } : {}) }; };
    if (!jobOn(job)) return fb('off');
    const pick = await choose(job, endpoint, (l) => (want ? l.find(m => m.id === want) : hard ? l[1] || l[0] : l[0]), t0 + timeoutMs);
    if (pick.fallback) return fb(pick.fallback, { endpoint, detail: want && pick.fallback === 'no model' ? `${want} isn't a usable decision model` : undefined });
    const { ep, model, slot } = pick;
    if (!slot.ok) return fb(slot.reason, { endpoint: ep.name, model });
    const ctl = new AbortController();
    let timer = null;
    try {
      const unready = await load(ep, model, t0 + timeoutMs);
      if (unready) return fb(unready.reason, { endpoint: ep.name, model, detail: unready.detail });
      const left = timeoutMs - (now() - t0);
      if (left <= 0) return fb('busy', { endpoint: ep.name, model });
      timer = setTimeout(() => ctl.abort(), left);
      const sent = now();
      let r, j;
      try {
        r = await get(`${ep.url}/v1/systemone`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth(ep) }, body: JSON.stringify({ ...body, model }), signal: ctl.signal });
        j = await r.json();
      } catch (e) {
        if (ctl.signal.aborted) return fb('timeout', { endpoint: ep.name, model });
        if (r) return fb('error', { endpoint: ep.name, model, detail: `HTTP ${r.status}: not JSON` });
        const st = stateOf(ep.name);
        Object.assign(st, { up: false, error: e.cause?.code || e.message, checkedAt: now() });
        return fb('down', { endpoint: ep.name, model, detail: st.error });
      }
      const why = String(j?.error?.message || j?.error || '');
      if (r.status === 501 && /not a decision model/i.test(why)) {
        // llama.cpp's "not a decision model": keep it out of decision picks until models.json says otherwise.
        kvSet(db, notDecisionKey(ep.name, model), '1');
        return fb('no model', { endpoint: ep.name, model, detail: `${model} is not a decision model (501)` });
      }
      if (!r.ok) return fb('error', { endpoint: ep.name, model, detail: `HTTP ${r.status}: ${String(j?.error?.message || j?.error || '').slice(0, 200)}` });
      const u = usageOf(j, { tokensIn: null, tokensOut: null, gpuMs: null });
      const ms = now() - sent;
      const got = { endpoint: ep.name, model: j?.model || model, tokensIn: u.tokensIn, tokensOut: u.tokensOut, gpuMs: u.gpuMs ?? ms };
      record({ job, agent, outcome: 'ok', ms, ...got });
      return { json: j, ...got, ms };
    } finally {
      clearTimeout(timer);
      slot.release();
    }
  }

  /** A model that answered 501 to `/v1/systemone` (flag in kv); an explicit `decision` in models.json overrides the flag. */
  const notDecision = (ep, id) => kvGet(db, notDecisionKey(ep.name, id)) === '1' && typeof ep.models?.[id]?.decision !== 'boolean';

  let catalogue = null;
  /** decisions/*.json, loaded once; a bad catalogue is logged and leaves only inline questions. */
  const questions = () => {
    if (!catalogue) try { catalogue = decisions.loadCatalogue(catalogueDir); } catch (e) { log(`local: ${e.message}`); catalogue = new Map(); }
    return catalogue;
  };
  /** `local.decide({state, questions, model?, subject?, agent?, timeoutMs?})`: see `decisions.ask`. */
  const decide = (a) => decisions.ask({ db, now, catalogue: questions(), post: (o) => systemone({ ...o, endpoint: a.endpoint ?? null }), ...a });
  /** For the dashboard: decision calls per question in the last 24 h (count, advisory or threshold). */
  /** The decision job's calls since `since` by outcome (`ok`, or why it failed: busy, timeout, down, error, …), from the call log. */
  const decisionOutcomes = (since) => db.prepare("SELECT outcome, COUNT(*) AS n FROM local_calls WHERE job = 'decision' AND at >= ? GROUP BY outcome ORDER BY n DESC, outcome").all(since);
  const decisionChips = () => decisions.summary(db, questions(), { since: new Date(now() - 86400e3).toISOString() }).filter(r => r.recent)
    .map(r => ({ question: r.question, version: r.version, model: r.model, calls: r.recent, advisory: r.advisory, threshold: r.threshold }));

  /**
   * The worker proxy: `/local/<endpoint>/v1/...` passed through to the endpoint (streaming included), in the same
   * queue as broker jobs. `who` is the authenticated caller; job from `X-Hauptling-Job` (default worker).
   */
  async function handle(req, res, url, who = {}) {
    const send = (code, error) => { if (!res.headersSent) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: error, type: 'hauptling_local' } })); } };
    const m = /^\/local\/([\w.-]+)(\/v1\/.*)$/.exec(url.pathname);
    if (!m) return send(404, 'Use /local/<endpoint>/v1/...');
    const ep = find(m[1]);
    if (!ep) return send(404, `No local endpoint "${m[1]}"`);
    const job = String(req.headers['x-hauptling-job'] || 'worker');
    if (!(job in PRIORITY)) return send(400, `Unknown job "${job}"`);
    const agent = who.agent || null;
    const t0 = now();
    const fb = (code, reason, extra = {}) => { record({ job, agent, endpoint: ep.name, outcome: reason, ms: now() - t0, ...extra }); send(code, `local endpoint ${ep.name}: ${reason}${extra.detail ? ` (${extra.detail})` : ''}`); };
    const hold = job === 'worker';
    if (job !== 'worker' && job !== 'test' && !jobOn(job)) return fb(503, 'off');
    const chunks = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 16 << 20) return send(413, 'Body too large'); chunks.push(c); }
    const body = Buffer.concat(chunks);
    let model = null;
    try { model = body.length ? JSON.parse(body).model ?? null : null; } catch {}
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const slot = await acquire(ep.name, PRIORITY[job], proxyWaitMs, gone.signal);
    if (!slot.ok) return slot.reason === 'gone' ? undefined : fb(503, slot.reason, { model });
    const { release } = slot;
    const deadline = now() + proxyWaitMs;
    while (true) {
      if (gone.signal.aborted) { release(); return; }
      await check(ep);
      if (paused(ep.name) || !stateOf(ep.name).up) {
        if (!hold || now() >= deadline) { release(); return fb(503, paused(ep.name) ? 'paused' : 'down', { model }); }
        await new Promise(resolve => setTimeout(resolve, Math.min(1000, deadline - now())));
        continue;
      }
      if (!model) break;
      const unready = await load(ep, model, Math.min(deadline, now() + loadMs), gone.signal);
      if (!unready) break;
      if (!hold || unready.reason === 'gone' || now() >= deadline) {
        release();
        return unready.reason === 'gone' ? undefined : fb(503, unready.reason, { model, detail: unready.detail });
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, deadline - now())));
    }
    const target = new URL(`${ep.url}${m[2]}${url.search}`);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!['host', 'authorization', 'connection', 'content-length', 'x-hauptling-job', 'x-hauptling-host', 'transfer-encoding'].includes(k)) headers[k] = v;
    Object.assign(headers, auth(ep), { 'content-length': body.length });
    const u = { tokensIn: null, tokensOut: null, gpuMs: null };
    const sent = now();
    const up = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, { method: req.method, headers }, (ur) => {
      const hop = ['connection', 'keep-alive', 'transfer-encoding'];
      res.writeHead(ur.statusCode, Object.fromEntries(Object.entries(ur.headers).filter(([k]) => !hop.includes(k))));
      // Usage: from each `data:` line of a stream, or from the whole JSON body (kept up to 4 MB) otherwise.
      const sse = /event-stream/.test(ur.headers['content-type'] || '');
      let buf = '';
      const scan = (line) => { const s = line.replace(/^data:\s*/, ''); if (s.includes('"usage"') || s.includes('"timings"')) try { usageOf(JSON.parse(s), u); } catch {} };
      ur.on('data', (c) => {
        res.write(c);
        if (!sse) { if (buf.length < 4 << 20) buf += c; return; }
        buf += c;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const l of lines) if (l.startsWith('data:')) scan(l);
      });
      ur.on('end', () => {
        res.end();
        if (buf) scan(buf);
        release();
        const ms = now() - sent;
        record({ job, agent, endpoint: ep.name, model, outcome: ur.statusCode < 400 ? 'ok' : `error ${ur.statusCode}`, ms, tokensIn: u.tokensIn, tokensOut: u.tokensOut, gpuMs: u.gpuMs ?? ms });
      });
      ur.on('error', () => { release(); res.destroy(); });
    });
    up.setTimeout(proxyIdleMs, () => up.destroy(new Error(`no data for ${proxyIdleMs / 1000} s`)));
    up.on('error', (e) => {
      release();
      if (!res.headersSent) {
        const st = stateOf(ep.name);
        if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT/.test(e.code || '')) Object.assign(st, { up: false, error: e.code, checkedAt: now() });
        fb(502, 'error', { model, detail: e.code || e.message });
      } else res.destroy();
    });
    res.on('close', () => { if (!res.writableFinished) { up.destroy(); release(); } });
    up.end(body);
  }

  /** Pauses (or unpauses) one endpoint or all: every job takes its fallback at once, queued ones too.
   * When `unload` is true and pausing, unloads every loaded model first so the endpoint doesn't keep them.
   * Always re-checks the endpoint afterward so `local list` isn't stale.
   * Returns `{endpoint, unloaded, failed}` per name for the caller to report. */
  async function setPaused(name, on, { unload: doUnload = false } = {}) {
    const names = name ? [name] : endpoints().map(e => e.name);
    if (name && !find(name)) throw new Error(`No local endpoint "${name}"`);
    const result = { endpoint: names, unloaded: 0, failed: 0 };
    for (const n of names) {
      if (on) {
        kvSet(db, `local:paused:${n}`, '1');
        for (const w of [...stateOf(n).waiters]) w.refuse('paused');
        // Unload every loaded model on this endpoint.
        if (doUnload) {
          const ep = find(n);
          const st = stateOf(n);
          const loadedModels = st.models.filter(m => m.loaded);
          const unloadResults = await Promise.all(loadedModels.map(m => adapterFor(ep.type).unload(ep, m.id, {
            fetch: get, headers: auth(ep), timeoutMs: checkTimeoutMs,
            ctxCache: st.ctx, instanceCache: st.instances,
          })));
          const failed = unloadResults.filter(r => r && !r.ok);
          const unloaded = unloadResults.filter(r => r && r.ok);
          result.failed += failed.length;
          result.unloaded += unloaded.length;
          log(failed.length ? `local: unload of ${failed.length}/${unloadResults.length} model(s) on ${n} failed` : `local: unloaded ${unloaded.length} model(s) on ${n}`);
        }
      } else {
        kvDel(db, `local:paused:${n}`);
      }
      // Re-check the endpoint after pause/unpause/unload so `local list` isn't stale.
      const ep = find(n);
      if (ep) await check(ep);
    }
    log(`local: ${on ? 'paused' : 'unpaused'} ${names.join(', ') || '(no endpoints)'}`);
    return result;
  }

  /** `local set JOB on|off`: off makes the job take its fallback without asking. */
  function setJob(job, on) {
    if (!JOBS.includes(job)) throw new Error(`Unknown job "${job}" (jobs: ${JOBS.join(', ')})`);
    if (on) kvDel(db, `local:off:${job}`); else kvSet(db, `local:off:${job}`, '1');
    const resumed = job === 'triage' && on ? triage.resume(db, new Date(now()).toISOString()) : false;
    return { job, on: Boolean(on), ...(resumed ? { resumed } : {}) };
  }

  /** Tokens and GPU seconds since `since` (ISO), per job and per agent. */
  function usage(since = new Date(now() - 86400e3).toISOString()) {
    const q = (col) => db.prepare(`SELECT ${col} AS key, COUNT(*) AS calls, SUM(outcome = 'ok') AS ok, COALESCE(SUM(tokens_in), 0) AS tokens_in, COALESCE(SUM(tokens_out), 0) AS tokens_out, ROUND(COALESCE(SUM(gpu_ms), 0) / 1000.0, 1) AS gpu_s FROM local_calls WHERE at >= ? GROUP BY ${col} ORDER BY calls DESC`).all(since);
    return { since, jobs: q('job'), agents: q('agent').filter(r => r.key) };
  }

  /** Discovered models per endpoint, without the db (models.json's `vendors.local`, see `localVendor`). */
  const discovered = () => ({ endpoints: endpoints().map(ep => ({ name: ep.name, models: stateOf(ep.name).models })) });

  /** Every endpoint's state and models, for `local list`, `models` and the dashboard. */
  function list() {
    const holders = workersOf();
    return {
      endpoints: endpoints().map(ep => {
        const st = stateOf(ep.name);
        const ids = holders[ep.name] || [];
        return {
          name: ep.name, url: ep.url, type: ep.type, workers: ep.workers, key_set: Boolean(keyOf(ep)),
          up: st.up, paused: paused(ep.name), checked_at: st.checkedAt ? new Date(st.checkedAt).toISOString() : null,
          error: st.error, busy: st.active > 0, queued: st.waiters.length, worker: ids[0] ?? null, worker_ids: ids, workers_used: ids.length,
          models: st.models.map(m => ({ ...m, tier: modelTier(ep, m.id), load: ep.models[m.id]?.load === true, jobs: JOBS.filter(j => jobAllows(ep, j, m.id)) })),
        };
      }),
      off: JOBS.filter(j => !jobOn(j)),
      worker_usable: workerUsable(),
      triage_stopped: triage.stopped(db),
      decision_triage_stopped: triage.stopped(db, 'decision'),
    };
  }

  /** Small chips for the dashboard header: up, down or paused per endpoint. */
  const chips = () => list().endpoints.map(e => ({ name: e.name, state: e.paused ? 'paused' : e.up ? 'up' : e.up === false ? 'down' : 'unknown', error: e.error, busy: e.busy, queued: e.queued, worker: e.worker, worker_ids: e.worker_ids, workers_used: e.workers_used, workers: e.workers, models: e.models.filter(m => m.loaded).map(m => m.id) }));

  /** `local test [endpoint]`: a tiny call; latency or the fallback reason. */
  async function test(name) {
    const eps = endpoints().filter(e => !name || e.name === name);
    if (!eps.length) throw new Error(name ? `No local endpoint "${name}"` : 'No local endpoints: hauptling local add NAME URL');
    const out = [];
    for (const ep of eps) {
      await check(ep);
      const st = stateOf(ep.name);
      // Check paused and down before scanning jobs (avoid 'no model' masquerading).
      if (paused(ep.name)) {
        out.push({ endpoint: ep.name, testJob: 'test', fallback: 'paused' });
        continue;
      }
      if (!st.up) {
        out.push({ endpoint: ep.name, testJob: 'test', fallback: 'down', detail: st.error });
        continue;
      }
      // Iterate jobs in preference order, use usable() which respects ep.jobs[job] and decisionOrder().
      const jobs = ['decision', ...JOBS.filter(j => j !== 'decision')];
      let job = null;
      for (const j of jobs) {
        if (usable(ep, j).length) { job = j; break; }
      }
      if (!job) {
        out.push({ endpoint: ep.name, testJob: 'test', fallback: 'no model', detail: 'no usable model' });
        continue;
      }
      // testCall: like call() but bypasses jobOn() check; uses systemone for decision jobs.
      const r = await testCall(job, ep.name);
      out.push({ endpoint: ep.name, testJob: job, ...r });
    }
    return out;
  }

  /** Internal test helper: calls the endpoint without job-on check, using systemone for decision jobs. */
  async function testCall(job, endpoint) {
    const t0 = now();
    const fb = (fallback, extra = {}) => { record({ job: 'test', agent: null, outcome: fallback, ms: now() - t0, ...extra }); return { fallback, ...(extra.detail ? { detail: extra.detail } : {}) }; };
    const pick = await choose(job, endpoint);
    if (pick.fallback) return fb(pick.fallback, { endpoint });
    const { ep, model } = pick;
    const slot = await acquire(ep.name, PRIORITY.test, 120e3);
    if (!slot.ok) return fb(slot.reason, { endpoint: ep.name, model });
    try {
      if (job === 'decision') {
        // Decision models serve /v1/systemone, not /v1/chat/completions.
        const unready = await load(ep, model, t0 + 120e3);
        if (unready) return fb(unready.reason, { endpoint: ep.name, model, detail: unready.detail });
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 120e3);
        try {
          const sent = now();
          let r, j;
          try {
            const body = { ...decisions.requestBody('OK', [{ name: 'ok', q: TEST_DECISION }]), model };
            r = await get(`${ep.url}/v1/systemone`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth(ep) }, body: JSON.stringify(body), signal: ctl.signal });
            j = await r.json();
          } catch (e) {
            if (ctl.signal.aborted) return fb('timeout', { endpoint: ep.name, model });
            if (r) return fb('error', { endpoint: ep.name, model, detail: `HTTP ${r.status}: not JSON` });
            const st = stateOf(ep.name);
            Object.assign(st, { up: false, error: e.cause?.code || e.message, checkedAt: now() });
            return fb('down', { endpoint: ep.name, model, detail: st.error });
          }
          if (!r.ok) return fb('error', { endpoint: ep.name, model, detail: `HTTP ${r.status}: ${String(j?.error?.message || j?.error || '').slice(0, 200)}` });
          const ms = now() - sent;
          const u = usageOf(j, { tokensIn: null, tokensOut: null, gpuMs: null });
          const got = { endpoint: ep.name, model: j?.model || model, tokensIn: u.tokensIn, tokensOut: u.tokensOut, gpuMs: u.gpuMs ?? ms };
          const parsed = decisions.parseAnswer(TEST_DECISION, decisions.entryOf(j, 'ok'));
          if (!parsed) return fb('bad answer', { ...got, detail: 'unusable systemone response' });
          const answer = decisions.answerText(TEST_DECISION, parsed.answer);
          const p = Math.round(parsed.p * 1000) / 1000;
          record({ job: 'test', agent: null, outcome: 'ok', ms, ...got });
          return { json: j, decision: { answer, p }, ...got, tokens: (u.tokensIn || 0) + (u.tokensOut || 0), ms, text: `${answer} (p ${p})` };
        } finally { clearTimeout(timer); }
      } else {
        // Non-decision jobs: same flow as call() but without jobOn() check.
        const unready = await load(ep, model, t0 + 120e3);
        if (unready) return fb(unready.reason, { endpoint: ep.name, model, detail: unready.detail });
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 120e3);
        try {
          const sent = now();
          let r, j;
          try {
            const body = adapterFor(ep.type).chatBody({ model, messages: [{ role: 'user', content: 'OK' }], stream: false, max_tokens: 8 }, {});
            r = await get(`${ep.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth(ep) }, body: JSON.stringify(body), signal: ctl.signal });
            j = await r.json();
          } catch (e) {
            if (ctl.signal.aborted) return fb('timeout', { endpoint: ep.name, model });
            if (r) return fb('error', { endpoint: ep.name, model, detail: `HTTP ${r.status}: not JSON` });
            const st = stateOf(ep.name);
            Object.assign(st, { up: false, error: e.cause?.code || e.message, checkedAt: now() });
            return fb('down', { endpoint: ep.name, model, detail: st.error });
          }
          if (!r.ok) return fb('error', { endpoint: ep.name, model, detail: `HTTP ${r.status}: ${String(j?.error?.message || j?.error || '').slice(0, 200)}` });
          const ms = now() - sent;
          const text = stripThink(j?.choices?.[0]?.message?.content);
          const u = usageOf(j, { tokensIn: null, tokensOut: null, gpuMs: null });
          if (!text) return fb('empty', { endpoint: ep.name, model, tokensIn: u.tokensIn, tokensOut: u.tokensOut, gpuMs: u.gpuMs ?? ms, detail: 'no text' });
          record({ job: 'test', agent: null, outcome: 'ok', ms, endpoint: ep.name, model: j?.model || model, tokensIn: u.tokensIn, tokensOut: u.tokensOut, gpuMs: u.gpuMs ?? ms });
          return { text, endpoint: ep.name, model: j?.model || model, tokens: (u.tokensIn || 0) + (u.tokensOut || 0), ms };
        } finally { clearTimeout(timer); }
      }
    } finally { slot.release(); }
  }

  /** The broker's `local.*` calls (admin only). */
  async function api(name, args = {}) {
    switch (name) {
      case 'local.list': return { ...list(), usage: usage() };
      case 'local.refresh': return refresh(args.endpoint);
      case 'local.test': return test(args.endpoint);
      case 'local.pause': return await setPaused(args.endpoint, args.paused !== false, { unload: args.unload });
      case 'local.restart':
        if (!args.endpoint || !find(args.endpoint)) throw new Error(`No local endpoint "${args.endpoint}"`);
        if (!restart) throw new Error('Local worker restart coordination is unavailable');
        return await restart(args.endpoint);
      case 'local.set': return setJob(args.job, args.on !== false);
      case 'local.decisions': return decisions.summary(db, questions());
      case 'local.decisionOutcomes': return decisionOutcomes(new Date(now() - 86400e3).toISOString());
      case 'local.calibrate': return decisions.calibrate(db, { question: args.question || null, ...(args.target != null ? { target: Number(args.target) } : {}), at: new Date(now()).toISOString() });
      case 'local.label': return decisions.labelDecision(db, Number(args.id), args.truth, { at: new Date(now()).toISOString(), catalogue: questions() });
      default: throw new Error(`Unknown call ${name}`);
    }
  }

  return { start, stop, refresh, check, health, unload, call, systemone, decide, decisionChips, handle, setPaused, setJob, jobOn, paused, list, discovered, chips, usage, test, api, choose, acquire, workerReady, workerUsable, withSnapshot, waitMs: proxyWaitMs, setWorkers: (fn) => { workersOf = fn; } };
}

/** `hauptling local list` as text. */
export function listText(r) {
  if (!r.endpoints.length) return 'No local endpoints. Add one: hauptling local add NAME URL (e.g. desktop http://desktop:9931)';
  const lines = [];
  for (const e of r.endpoints) {
    const state = e.paused ? 'paused' : e.up ? 'up' : e.up === false ? `down${e.error ? ` (${e.error})` : ''}` : 'not checked yet';
    const type = e.type && e.type !== 'llama.cpp' ? `  [${e.type}]` : '';
    const workers = `  workers: ${e.workers_used ?? Number(Boolean(e.worker))}/${e.workers ?? 1}`;
    const key = e.key_set ? '  key set' : '';
    lines.push(`${e.name}  ${e.url}${type}  ${state}${e.busy ? `  busy, ${e.queued} queued` : ''}${e.worker ? `  worker: ${e.worker_ids?.join(', ') || e.worker}` : ''}${workers}${key}`);
    for (const m of e.models) lines.push(`  ${m.id.padEnd(30)} ${m.loaded ? 'loaded  ' : 'unloaded'}  ctx ${m.ctx ? `${Math.round(m.ctx / 1024)}k` : '?'}${m.tier != null ? `  tier ${m.tier}` : ''}${m.load ? '  load: true' : ''}  jobs: ${m.jobs.join(',') || '-'}`);
    if (e.up && !e.models.length) lines.push('  (no models listed)');
  }
  if (r.off?.length) lines.push(`Off (take their fallback): ${r.off.join(', ')}. On again: hauptling local set JOB on`);
  if (r.triage_stopped) lines.push(`Triage doesn't escalate (missed ${r.triage_stopped.missed}/${r.triage_stopped.fine} on the sample). Again: hauptling local set triage on`);
  if (r.decision_triage_stopped) lines.push(`Decision triage doesn't escalate (missed ${r.decision_triage_stopped.missed}/${r.decision_triage_stopped.fine} on the sample). Again: hauptling local set triage on`);
  const jobs = r.usage?.jobs || [];
  if (jobs.length) lines.push(`Last 24 h: ${jobs.map(j => `${j.key} ${j.ok}/${j.calls} ok, ${j.tokens_in + j.tokens_out} tok, ${j.gpu_s} GPU s`).join('; ')}`);
  return lines.join('\n');
}

/** `hauptling local test` as text. */
export const testText = (rows) => rows.map(r => {
  if (r.fallback) return `${r.endpoint}: no answer (${r.fallback}${r.detail ? `: ${r.detail}` : ''})`;
  const job = r.testJob ? ` (${r.testJob})` : '';
  if (r.decision) {
    const p = Math.round(Number(r.decision.p) * 1000) / 1000;
    return `${r.endpoint}: ${r.model}${job} answered ${r.decision.answer} (p ${p}) in ${r.ms} ms${r.tokens ? ` (${r.tokens} tokens)` : ''}`;
  }
  return `${r.endpoint}: ${r.model}${job} answered "${String(r.text ?? '').slice(0, 40)}" in ${r.ms} ms (${r.tokens} tokens)`;
}).join('\n');
