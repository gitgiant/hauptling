import { readFileSync, existsSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { home } from './util.mjs';
import { kvGet, kvSet } from './db.mjs';
import { hasSecret, setSecret } from './secrets.mjs';

const SHIPPED = fileURLToPath(new URL('../models.json', import.meta.url));
const modelFiles = new Map();
export const ENDPOINT_TYPES = ['llama.cpp', 'ollama', 'lmstudio', 'openai'];

/** Validates an endpoint type (default `llama.cpp`). */
export function checkEndpointType(type = 'llama.cpp') {
  if (!ENDPOINT_TYPES.includes(type)) throw new Error(`Unknown endpoint type "${type}" (have: ${ENDPOINT_TYPES.join(', ')})`);
  return type;
}

/** Validates an endpoint's `workers` count (integer >= 1). */
export function checkWorkersCount(value) {
  const n = Number(value);
  if (value === '' || value == null || typeof value === 'boolean' || !Number.isInteger(n) || n < 1) {
    throw new Error(`--workers must be an integer >= 1 (got "${value}")`);
  }
  return n;
}

function merge(a, b) {
  if (Array.isArray(b) || typeof b !== 'object' || b === null) return b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = k in out ? merge(out[k], v) : v;
  return out;
}

/**
 * Shipped models.json deep-merged with ~/.hauptling/models.json (arrays replace).
 * Migrates any legacy `key` on `local.endpoints[]` into secrets.json (mode 600) and removes it from models.json.
 */
export function loadModels(override = join(home(), 'models.json'), secrets = join(dirname(override), 'secrets.json'), io = {}) {
  const read = io.readFileSync || readFileSync;
  const stat = io.statSync || statSync;
  let base = modelFiles.get(SHIPPED)?.value;
  if (!base) {
    base = JSON.parse(read(SHIPPED, 'utf8'));
    modelFiles.set(SHIPPED, { value: base });
  }
  if (!existsSync(override)) return JSON.parse(JSON.stringify(base));
  const before = stat(override, { bigint: true });
  const signature = `${before.mtimeNs ?? BigInt(Math.round(before.mtimeMs * 1e6))}:${before.size}`;
  const cached = modelFiles.get(override);
  if (cached?.signature === signature) return merge(base, cached.value);
  const user = JSON.parse(read(override, 'utf8'));
  if (Array.isArray(user?.local?.endpoints)) {
    let migrated = false;
    for (const ep of user.local.endpoints) {
      if (!ep || !Object.hasOwn(ep, 'key')) continue;
      if (ep.name && typeof ep.key === 'string' && ep.key.trim() && !hasSecret(ep.name, secrets)) {
        setSecret(ep.name, ep.key, secrets);
      }
      delete ep.key;
      migrated = true;
    }
    if (migrated) writeFileSync(override, JSON.stringify(user, null, 2) + '\n');
  }
  const after = stat(override, { bigint: true });
  modelFiles.set(override, { signature: `${after.mtimeNs ?? BigInt(Math.round(after.mtimeMs * 1e6))}:${after.size}`, value: user });
  return merge(base, user);
}

export function enabledVendors(cfg) {
  return (cfg.order || Object.keys(cfg.vendors)).filter(v => cfg.vendors[v]?.enabled !== false);
}

export function findModel(cfg, vendor, id) {
  const v = cfg.vendors[vendor];
  if (!v) throw new Error(`Unknown vendor ${vendor}`);
  const m = v.models.find(m => m.id === id || m.model === id);
  if (!m) throw new Error(`No ${vendor} model "${id}" in models.json (have: ${v.models.map(m => m.id).join(', ')})`);
  return m;
}

/** A model id without its version, for messages: "sonnet-5-5" → "sonnet". */
export const shortModel = (id) => String(id).replace(/(-\d+)+$/, '');

/** "sonnet": the name of the vendor's first model at `tier`, else "tier N". */
export function tierName(cfg, vendor, tier) {
  const m = cfg.vendors[vendor]?.models.find(m => m.tier === tier);
  return m ? shortModel(m.id) : `tier ${tier}`;
}

/**
 * An API ceiling (`--up-to`) as a tier: 1–3, or a model name ("sonnet", "sonnet-5-5") resolved through
 * models.json. 'off' → null. A name that is unknown, or fits models of several tiers, is refused.
 */
export function ceilingTier(cfg, vendor, value) {
  const v = cfg.vendors[vendor];
  if (!v) throw new Error(`Unknown vendor ${vendor}`);
  const name = String(value).trim().toLowerCase();
  if (name === 'off') return null;
  if (/^[123]$/.test(name)) return Number(name);
  const ids = (m) => [m.id, m.model].filter(Boolean);
  let hits = v.models.filter(m => ids(m).includes(name));
  // A part of an id, on "-" boundaries: "sonnet" fits "claude-sonnet-5-5".
  if (!hits.length && /[a-z]/.test(name)) hits = v.models.filter(m => ids(m).some(id => `-${id}-`.includes(`-${name}-`)));
  const tiers = [...new Set(hits.map(m => m.tier))];
  if (tiers.length === 1) return tiers[0];
  const have = v.models.map(m => `${m.id} (tier ${m.tier})`).join(', ');
  throw new Error(tiers.length ? `"${value}" fits ${vendor} models of several tiers; name one: ${have}`
    : `--up-to takes a tier 1–3, off, or a ${vendor} model name; got "${value}" (have: ${have})`);
}

/** Cheaper-model preference → highest tier spawn may use without --allow-tier. `local` routes tier ≤ 1 to local (queue when busy); tier 2+ go paid capped at 1. */
export const PREFER = { cheap: 1, balanced: 2, best: 3, local: 1 };
export const VENDOR_PREFER = ['cheap', 'balanced', 'best'];
export const vendorPreferOf = (cfg, vendor) => {
  const value = cfg.vendorPrefer?.[vendor];
  return vendor !== 'local' && VENDOR_PREFER.includes(value) ? value : null;
};
export const preferOf = (cfg, vendor) => vendorPreferOf(cfg, vendor) ?? (Object.hasOwn(PREFER, cfg.prefer) ? cfg.prefer : 'best');
export const maxTier = (cfg, vendor) => PREFER[preferOf(cfg, vendor)];
export const hasVendorPrefer = (cfg) => Object.keys(cfg.vendors).some(v => vendorPreferOf(cfg, v));

/** A paid task keeps its requested tier whenever an enabled vendor's cap permits it. */
export function clampVendorTier(cfg, tier) {
  const caps = enabledVendors(cfg).filter(v => v !== 'local' && Object.hasOwn(cfg.vendors, v)).map(v => maxTier(cfg, v));
  return caps.length ? Math.min(tier, Math.max(...caps)) : tier;
}

/** Whether `prefer` is `local` — tier ≤ 1 goes local-first-and-queue; tier 2+ goes paid capped at 1. */
export const isLocalPrefer = (cfg) => preferOf(cfg) === 'local';

/** Whether `local` counts as a candidate: the local vendor is enabled, at least one endpoint is configured (PRD 2026-12-04),
 * and the worker job is on (`local set worker off` turns every endpoint off for workers). */
export const localUsable = (cfg, { workerOn = true, workerModels = true } = {}) => workerOn && workerModels && !isDisabled(cfg, 'local')
  && Array.isArray(cfg?.local?.endpoints)
  && cfg.local.endpoints.some(e => e?.name && e?.url);

/** The `models`/`local list` note for `prefer local` with nowhere to run: tier ≤ 1 tasks go paid at once, as under `cheap`. */
export function localPreferNote(cfg, opts = {}) {
  if (!isLocalPrefer(cfg) || localUsable(cfg, opts)) return null;
  // PRD 2026-12-04: no endpoint, or every endpoint disabled (local vendor off), gives the same line. Then the worker job, then worker models.
  if (isDisabled(cfg, 'local') || !Array.isArray(cfg.local?.endpoints) || !cfg.local.endpoints.some(e => e?.name && e?.url)) return 'prefer local: no endpoint, using paid';
  if (opts.workerOn === false) return 'prefer local: local worker job is off, using paid';
  return 'prefer local: no endpoint takes worker models, using paid';
}

/** Changes the user's override file, keeping everything else in it. */
function editOverride(override, change) {
  const cur = existsSync(override) ? JSON.parse(readFileSync(override, 'utf8') || '{}') : {};
  change(cur);
  mkdirSync(dirname(override), { recursive: true });
  writeFileSync(override, JSON.stringify(cur, null, 2) + '\n');
}

/** Writes `prefer` into the override file. */
export function setPrefer(value, override = join(home(), 'models.json')) {
  if (!Object.hasOwn(PREFER, value)) throw new Error(`prefer must be ${Object.keys(PREFER).join(', ')}; got "${value}"`);
  editOverride(override, cur => { cur.prefer = value; });
  return value;
}

/** Sets a paid vendor's preference, or clears it so the vendor inherits the global preference. */
export function setVendorPrefer(vendor, value, override = join(home(), 'models.json')) {
  const cfg = loadModels(override);
  if (vendor === 'local' || !Object.hasOwn(cfg.vendors, vendor)) throw new Error(`Unknown paid vendor "${vendor}"`);
  if (value !== null && !VENDOR_PREFER.includes(value)) throw new Error(`Vendor prefer must be ${VENDOR_PREFER.join(', ')}; got "${value}"`);
  editOverride(override, cur => {
    if (value !== null) {
      (cur.vendorPrefer ||= {})[vendor] = value;
    } else if (cur.vendorPrefer) {
      delete cur.vendorPrefer[vendor];
      if (!Object.keys(cur.vendorPrefer).length) delete cur.vendorPrefer;
    }
  });
  return value;
}

/**
 * Adds (or re-points) a local endpoint in the override file's `local.endpoints` (PRD "Local models"); `url: null`
 * removes it. Shipped models.json has none, and arrays replace on merge, so the override holds the whole list.
 */
export function setLocalEndpoint(name, url, override = join(home(), 'models.json')) {
  let found = false;
  editOverride(override, cur => {
    const l = (cur.local ||= {});
    const eps = Array.isArray(l.endpoints) ? l.endpoints : [];
    found = eps.some(e => e.name === name);
    l.endpoints = url == null ? eps.filter(e => e.name !== name) : found ? eps.map(e => (e.name === name ? { ...e, url } : e)) : [...eps, { name, url, api: 'openai' }];
  });
  return { name, url, existed: found };
}

/** Adds (or updates) a local endpoint with `type` and `workers` in models.json. */
export function addLocalEndpoint(name, url, { type = 'llama.cpp', workers = 1 } = {}, override = join(home(), 'models.json')) {
  const validType = checkEndpointType(type);
  const validWorkers = checkWorkersCount(workers);
  let found = false;
  editOverride(override, cur => {
    const l = (cur.local ||= {});
    const eps = Array.isArray(l.endpoints) ? l.endpoints : [];
    found = eps.some(e => e.name === name);
    l.endpoints = found
      ? eps.map(e => (e.name === name ? { ...e, url, type: validType, workers: validWorkers } : e))
      : [...eps, { name, url, api: 'openai', type: validType, workers: validWorkers }];
  });
  return { name, url, type: validType, workers: validWorkers, existed: found };
}

/** Updates fields (`url`, `type`, `workers`) on an existing local endpoint in models.json. */
export function updateLocalEndpoint(name, { url, type, workers } = {}, override = join(home(), 'models.json')) {
  const validType = type !== undefined ? checkEndpointType(type) : undefined;
  const validWorkers = workers !== undefined ? checkWorkersCount(workers) : undefined;
  let updated = null;
  editOverride(override, cur => {
    const l = (cur.local ||= {});
    const eps = Array.isArray(l.endpoints) ? l.endpoints : [];
    const i = eps.findIndex(e => e.name === name);
    if (i < 0) throw new Error(`No local endpoint "${name}"`);
    const next = { ...eps[i] };
    if (url !== undefined) next.url = url;
    if (validType !== undefined) next.type = validType;
    if (validWorkers !== undefined) next.workers = validWorkers;
    eps[i] = next;
    l.endpoints = eps;
    updated = { ...next };
  });
  return { name, endpoint: updated };
}

/** Removes a local endpoint from models.json. */
export function removeLocalEndpoint(name, override = join(home(), 'models.json')) {
  return setLocalEndpoint(name, null, override);
}

/** Sets per-model config (`jobs`, `tier`, `load`, `ctx`) under an endpoint's `models[model]` in models.json. */
export function setLocalModel(name, model, { jobs, tier, load, ctx } = {}, override = join(home(), 'models.json')) {
  if (!name) throw new Error('Endpoint name is required');
  if (!model) throw new Error('Model name is required');
  let entry = null;
  editOverride(override, cur => {
    const eps = Array.isArray(cur.local?.endpoints) ? cur.local.endpoints : [];
    const ep = eps.find(e => e.name === name);
    if (!ep) throw new Error(`No local endpoint "${name}"`);
    const models = (ep.models ||= {});
    const m = (models[model] ||= {});
    if (jobs !== undefined) m.jobs = jobs;
    if (tier !== undefined) m.tier = tier;
    if (load !== undefined) m.load = Boolean(load);
    if (ctx !== undefined) m.ctx = ctx;
    entry = { ...m };
  });
  return { name, model, config: entry };
}

/** Switches a vendor off for new work (`vendors.<v>.enabled: false` in the override file) or back on (removes it). */
export function setVendorEnabled(vendor, enabled, override = join(home(), 'models.json')) {
  const cfg = loadModels(override);
  // `local` (pi workers on local endpoints) isn't in `vendors` until disabled; it is never the last enabled one.
  if (!Object.hasOwn(cfg.vendors, vendor) && vendor !== 'local') throw new Error(`Unknown vendor ${vendor} (have: ${[...Object.keys(cfg.vendors), 'local'].join(', ')})`);
  if (!enabled && enabledVendors(cfg).every(v => v === vendor)) throw new Error(`${vendor} is the last enabled vendor: enable another one before disabling it`);
  editOverride(override, cur => {
    if (!enabled) { ((cur.vendors ||= {})[vendor] ||= {}).enabled = false; return; }
    const v = cur.vendors?.[vendor];
    if (!v) return;
    delete v.enabled;
    if (!Object.keys(v).length) delete cur.vendors[vendor];
    if (!Object.keys(cur.vendors).length) delete cur.vendors;
  });
}

export const isDisabled = (cfg, vendor) => cfg.vendors[vendor]?.enabled === false;
export const disabledMessage = (vendor) => `${vendor} is disabled; enable it with \`hauptling vendor enable ${vendor}\` or the Usage page`;

/** Throws when a model is above the preference cap and the spawn didn't pass --allow-tier. */
export function checkTier(cfg, vendor, entry, allowTier = false) {
  const cap = maxTier(cfg, vendor);
  if (allowTier || entry.tier <= cap) return entry;
  const setting = vendorPreferOf(cfg, vendor) ? `vendorPrefer.${vendor}` : 'prefer';
  throw new Error(`${setting}=${preferOf(cfg, vendor)} caps workers at tier ${cap}; ${vendor} ${entry.id} is tier ${entry.tier}. Pick a cheaper model or pass --allow-tier.`);
}

/**
 * Picks a model for a vendor. cheapest: lowest tier. rule: tier from rules[difficulty].
 * suggest: no pick; the delegator reasons over `hauptling models` and passes --model.
 */
export function pick(cfg, vendor, mode = 'suggest', difficulty = 'normal', allowTier = false) {
  const models = cfg.vendors[vendor]?.models || [];
  if (!models.length) throw new Error(`No models for ${vendor}`);
  if (mode === 'cheapest') return [...models].sort((a, b) => a.tier - b.tier)[0];
  if (mode === 'rule') {
    const ruled = cfg.rules?.[difficulty];
    if (!ruled) throw new Error(`No rule for difficulty "${difficulty}" (have: ${Object.keys(cfg.rules || {}).join(', ')})`);
    const cap = allowTier && hasVendorPrefer(cfg) && vendor !== 'local' ? Infinity : maxTier(cfg, vendor);
    const tier = Math.min(ruled, cap);
    const candidates = hasVendorPrefer(cfg) && vendor !== 'local' ? models.filter(m => m.tier <= cap) : models;
    if (!candidates.length) throw new Error(`No ${vendor} models at or under tier ${cap}; pass --allow-tier.`);
    return candidates.find(m => m.tier === tier) || [...candidates].sort((a, b) => Math.abs(a.tier - tier) - Math.abs(b.tier - tier))[0];
  }
  throw new Error('Suggest mode: choose a model from `hauptling models` and pass --model (or use --mode cheapest|rule)');
}

/** The enabled vendors in rotation order, starting after `last` (which may be disabled, or `last` itself at the end). */
export function vendorsAfter(cfg, last, { tier = null, allowTier = false } = {}) {
  const all = cfg.order || Object.keys(cfg.vendors);
  const at = all.indexOf(last) + 1;
  const on = new Set(enabledVendors(cfg));
  const capTier = tier != null && !allowTier && hasVendorPrefer(cfg) ? clampVendorTier(cfg, tier) : null;
  return [...all.slice(at), ...all.slice(0, at)].filter(v => on.has(v) && (capTier == null || maxTier(cfg, v) >= capTier));
}

/** Round robin over enabled vendors: claude, codex, agy, claude… State lives in the store. */
export function nextVendor(db, cfg, opts) {
  const next = vendorsAfter(cfg, kvGet(db, 'rr_vendor'), opts)[0];
  if (!next) throw new Error('No vendor enabled in models.json');
  kvSet(db, 'rr_vendor', next);
  return next;
}

/** Reasoning effort for a worker: spawn --effort, else the model entry's, else the tier default. null = vendor default. */
export function effortFor(cfg, vendor, entry, override) {
  const v = cfg.vendors[vendor];
  if (override && !v.effortArgs) throw new Error(`${vendor} takes no --effort (its model ids carry the effort; pick another model)`);
  return v.effortArgs ? override || entry.effort || cfg.effort?.[entry.tier] || null : null;
}

export const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const HEAVY_EFFORTS = ['high', 'xhigh', 'max', 'ultra'];
const ID_EFFORT = new RegExp(`-(${EFFORT_ORDER.join('|')})$`);

/** Rank of a shown effort (lowest first); unknown / vendor-default effort ranks after known levels. */
export const effortRank = (effort) => {
  const i = EFFORT_ORDER.indexOf(effort);
  return i < 0 ? EFFORT_ORDER.length : i;
};

/**
 * The model and effort of a follow-up review round (PRD "Lean review rounds"): medium when it was high or above. A
 * vendor without effortArgs carries the effort in its model ids: its -medium variant, if models.json has one.
 */
export function followUpEffort(cfg, vendor, model, effort) {
  if (cfg.vendors[vendor]?.effortArgs) return { model, effort: HEAVY_EFFORTS.includes(effort) ? 'medium' : effort };
  const m = ID_EFFORT.exec(model);
  const medium = m && HEAVY_EFFORTS.includes(m[1]) ? cfg.vendors[vendor]?.models.find(x => x.id === model.replace(ID_EFFORT, '-medium')) : null;
  return { model: medium ? medium.id : model, effort };
}

/** The effort a worker runs at, for messages: its own, else the one its model id ends in; null = vendor default. */
export const shownEffort = (model, effort) => effort || ID_EFFORT.exec(model)?.[1] || null;

/** argv for a vendor's TUI with a model entry, initial prompt and optional effort. */
export function launchArgv(cfg, vendor, entry, prompt, effort = null) {
  const v = cfg.vendors[vendor];
  const argv = v.launch.map(a => a.replaceAll('{model}', entry.model || entry.id).replaceAll('{prompt}', prompt));
  const eff = effort && v.effortArgs ? v.effortArgs.map(a => a.replaceAll('{effort}', effort)) : [];
  // Extra model args go right after the binary so a trailing positional prompt stays last.
  return [argv[0], ...eff, ...(entry.args || []), ...argv.slice(1)];
}

export function table(cfg) {
  const pref = preferOf(cfg);
  const cap = maxTier(cfg);
  const hint = pref === 'local' ? 'tier ≤ 1 → local (queues when busy); tier 2+ → paid capped at 1' : `workers up to tier ${cap}; above it only with --allow-tier`;
  const lines = [`prefer: ${pref} (${hint}). Change: hauptling models prefer cheap|balanced|best|local`];
  if (hasVendorPrefer(cfg)) {
    const caps = (cfg.order || Object.keys(cfg.vendors)).filter(v => v !== 'local').map(v => {
      const inherited = vendorPreferOf(cfg, v) ? '' : ', global';
      return `${v}: ${preferOf(cfg, v)} (tier ${maxTier(cfg, v)}${inherited})`;
    });
    lines.push(`vendor caps: ${caps.join('; ')}`);
  }
  for (const v of cfg.order || Object.keys(cfg.vendors)) {
    const name = isDisabled(cfg, v) ? `${v} (disabled)` : v;
    for (const m of cfg.vendors[v]?.models || []) {
      const price = m.usd_in == null ? 'price ?' : `$${m.usd_in}/$${m.usd_out} per Mtok`;
      const eff = effortFor(cfg, v, m);
      lines.push(`${name.padEnd(7)} ${m.id.padEnd(26)} tier ${m.tier}  ${eff ? `effort ${eff}  ` : ''}${price}${m.notes ? `  ${m.notes}` : ''}${m.tier > maxTier(cfg, v) ? '  (above prefer)' : ''}`);
    }
  }
  return lines.join('\n');
}

const SOURCE_FILE = /(?:^|[^\w/.-])((?:\.?\/)?(?:[\w.-]+\/)*[\w-][\w.-]*\.(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|rb|php|cs|swift|c|h|cc|cpp|hpp|sh))(?![\w/-])/g;

/**
 * Whether a local worker fits a task (PRD "Local workers after the 2026-12-03 overnight run", fit): an easy task that
 * touches at most two source files. A plan task's `paths` are its files (a glob is not a fit: it may touch many); else
 * the source files its brief names.
 */
export function localFits({ difficulty = 'normal', paths = null, brief = '' } = {}) {
  if (difficulty !== 'easy') return false;
  if (paths?.length) return paths.length <= 2 && !paths.some(p => /[*?[\]{}]/.test(p));
  const named = new Set([...String(brief).matchAll(SOURCE_FILE)].map(m => m[1].replace(/^\.\//, '')));
  return named.size <= 2;
}
