import { localConfig, checkEndpoint, checkEndpointType, checkWorkers, knownEndpointContext, probeEndpointContext, parseModelJobs, parseModelTier, parseModelCtx } from './local.mjs';
import { addLocalEndpoint, updateLocalEndpoint, removeLocalEndpoint, setLocalModel, loadModels } from './models.mjs';
import { setSecret, getSecret, deleteSecret } from './secrets.mjs';

/**
 * The dashboard's Endpoints panel writes (PRD "Local endpoints and local-priority mode", build step 5). Each op runs the
 * same checks and writes the same files as `hauptling local add|set|rm|model`, so a request the CLI refuses is refused here.
 * A key arrives in the request body, goes to secrets.json and is never returned: results carry `key_set` only.
 *
 * `override` and `secrets` default to ~/.hauptling/models.json and secrets.json (tests pass temp paths).
 */
export function createLocalAdmin({ local, override, secrets, probe = probeEndpointContext, log = () => {} }) {
  const endpointsCfg = () => localConfig(loadModels(override, secrets)).endpoints;
  const cfgOf = (name) => endpointsCfg().find(e => e.name === name) || null;
  const requireLocal = () => {
    if (!local) throw new Error('Local models are served by the hub, not a satellite');
  };
  /** The broker's view of one endpoint (state, slots, models), or null. */
  const brokerOf = (name) => local.list().endpoints.find(e => e.name === name) || null;
  /** Re-reads the endpoint after a write, so the panel shows the change without a restart. */
  async function refreshed(name) {
    const l = await local.refresh(name).catch(() => null);
    return (l?.endpoints || []).find(e => e.name === name) || brokerOf(name);
  }
  /** A key from the body: one line, or null when none was sent (an empty field keeps the stored key). */
  function keyArg(v) {
    if (v == null) return null;
    if (typeof v !== 'string') throw new Error('key must be a string');
    const k = v.trim();
    if (!k) return null;
    if (/[\r\n]/.test(k)) throw new Error('Key must be a single line');
    return k;
  }
  const storedKey = (name) => getSecret(name, secrets);
  const present = (v) => v !== undefined && v !== null && v !== '';

  async function add({ name, url, type, workers, key } = {}) {
    requireLocal();
    const ep = checkEndpoint(name, url);
    const cur = cfgOf(ep.name);
    const t = checkEndpointType(present(type) ? type : cur?.type ?? 'llama.cpp');
    const k = keyArg(key);
    let w;
    if (present(workers)) {
      const known = knownEndpointContext(cur, brokerOf(ep.name)) ?? await probe(ep.url, { type: t, key: k ?? storedKey(ep.name) });
      w = checkWorkers(workers, known);
    }
    const r = addLocalEndpoint(ep.name, ep.url, { type: t, workers: w ?? cur?.workers ?? 1 }, override);
    if (k != null) setSecret(ep.name, k, secrets);
    log(`local: ${r.existed ? 'updated' : 'added'} endpoint ${ep.name}${k != null ? ' (key set)' : ''}`);
    return { name: ep.name, existed: r.existed, key_set: Boolean(k ?? storedKey(ep.name)), endpoint: await refreshed(ep.name) };
  }

  async function set({ name, url, type, workers, key, noKey } = {}) {
    requireLocal();
    const cur = cfgOf(name);
    if (!cur) throw new Error(`No local endpoint "${name}"`);
    const k = keyArg(key);
    if (k != null && noKey) throw new Error('Send a key or noKey, not both');
    const nextUrl = present(url) ? checkEndpoint(name, url).url : cur.url;
    const nextType = present(type) ? checkEndpointType(type) : cur.type;
    let nextWorkers;
    if (present(workers)) {
      const known = knownEndpointContext(cur, brokerOf(name)) ?? await probe(nextUrl, { type: nextType, key: noKey ? null : (k ?? storedKey(name)) });
      nextWorkers = checkWorkers(workers, known);
    }
    const patch = {};
    if (present(url)) patch.url = nextUrl;
    if (present(type)) patch.type = nextType;
    if (nextWorkers !== undefined) patch.workers = nextWorkers;
    if (Object.keys(patch).length) updateLocalEndpoint(name, patch, override);
    if (k != null) setSecret(name, k, secrets);
    if (noKey) deleteSecret(name, secrets);
    log(`local: updated endpoint ${name}`);
    return { name, key_set: Boolean(storedKey(name)), endpoint: await refreshed(name) };
  }

  async function remove({ name } = {}) {
    requireLocal();
    if (!cfgOf(name)) throw new Error(`No local endpoint "${name}"`);
    removeLocalEndpoint(name, override);
    deleteSecret(name, secrets);
    await refreshed(name);
    log(`local: removed endpoint ${name}`);
    return { name, removed: true };
  }

  /** Per-model settings: `jobs` (array of job names), `tier`, `load` (boolean) and `ctx` (number or "Nk"). */
  async function model({ name, model: id, jobs, tier, load, ctx } = {}) {
    requireLocal();
    if (!cfgOf(name)) throw new Error(`No local endpoint "${name}"`);
    if (!id) throw new Error('Model name is required');
    const patch = {};
    if (jobs !== undefined) patch.jobs = parseModelJobs(Array.isArray(jobs) ? jobs.join(',') : jobs);
    if (tier !== undefined) patch.tier = parseModelTier(tier);
    if (load !== undefined) {
      if (typeof load !== 'boolean') throw new Error('load must be true or false');
      patch.load = load;
    }
    if (ctx !== undefined) patch.ctx = parseModelCtx(ctx);
    const r = setLocalModel(name, id, patch, override);
    return { name, model: id, config: r.config, endpoint: await refreshed(name) };
  }

  /** Runs one op named by the URL's last segment (`add`, `set`, `rm`, `model`) with its JSON body. */
  async function run(op, body = {}) {
    if (op === 'add') return add(body);
    if (op === 'set') return set(body);
    if (op === 'rm') return remove(body);
    if (op === 'model') return model(body);
    throw new Error(`Unknown local action "${op}"`);
  }

  return { run, add, set, remove, model };
}
