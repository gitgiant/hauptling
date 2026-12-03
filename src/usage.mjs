/*
 * Usage normalizers (phase 4b). Every vendor's data becomes:
 *   { model, tokens_in, tokens_out, context_pct, cost_usd, cost_estimated,
 *     limits: [{ window: '5h' | 'week' | '<n>m', used_pct, resets_at: ISO | null }] }
 * Sources: Claude and agy status line JSON (forwarded by `hauptling usage <vendor>`), Codex's
 * session log (`rollout-*.jsonl`, last `token_count` event; not a stable format upstream).
 * Nothing here costs model tokens. agy's payload carries the signed-in email: it is dropped.
 */

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const iso = (epochS) => (num(epochS) ? new Date(epochS * 1000).toISOString() : null);
const pct = (v) => (num(v) == null ? null : Math.max(0, Math.min(100, Math.round(v * 10) / 10)));

/*
 * Quota pools (PRD "agy's Claude and GPT models"). agy's plan counts its Claude and GPT models against their own
 * 5h and week windows, apart from the Gemini ones. Those are stored as windows '3p-5h' and '3p-week' (agy's own
 * bucket ids say "3p"); every other window is in the default pool ''.
 */
export const THIRD_PARTY = '3p';
/** The pool a worker's model draws from: '3p' for agy's Claude and GPT models (by id or display name), else ''. */
export const poolOf = (vendor, model) => (vendor === 'agy' && /^\s*(claude|gpt)/i.test(String(model || '')) ? THIRD_PARTY : '');
export const windowPool = (window) => (String(window).startsWith(`${THIRD_PARTY}-`) ? THIRD_PARTY : '');
/** '3p-5h' → '5h'. */
export const bareWindow = (window) => String(window).slice(windowPool(window) ? THIRD_PARTY.length + 1 : 0);
/** A window as people read it: "5h", and for agy, whose plan has two pools, "Gemini 5h" or "Claude/GPT 5h". */
export const windowLabel = (window, vendor = null) => (windowPool(window) ? `Claude/GPT ${bareWindow(window)}` : vendor === 'agy' ? `Gemini ${window}` : String(window));
/** "agy Claude/GPT": what runs out when this window is full. */
export const poolLabel = (vendor, pool) => (vendor === 'agy' ? `agy ${pool ? 'Claude/GPT' : 'Gemini'}` : vendor);

const windowName = (minutes) => (minutes === 300 ? '5h' : minutes === 10080 ? 'week' : `${minutes}m`);

/** What a cache read costs, as a share of the input price, for a model without `usd_cache` in models.json. */
export const CACHE_PRICE_RATIO = 0.1;

/**
 * API-equivalent cost from models.json prices (USD per million tokens); null when a price is unknown.
 * `cacheRead`: the part of `tokensIn` read from the prompt cache, priced at `usd_cache`.
 */
export function estimateCost(price, tokensIn, tokensOut, cacheRead = 0) {
  if (!price || num(price.usd_in) == null || num(price.usd_out) == null || tokensIn == null || tokensOut == null) return null;
  const read = Math.min(Math.max(num(cacheRead) || 0, 0), tokensIn);
  const usdCache = num(price.usd_cache) ?? price.usd_in * CACHE_PRICE_RATIO;
  return Math.round((((tokensIn - read) * price.usd_in + read * usdCache + tokensOut * price.usd_out) / 1e6) * 10000) / 10000;
}

function withCost(u, reported, price, { api = false, estimatedFlag = false } = {}) {
  // API work is never free: a 0 beside used tokens means the vendor didn't count it.
  const uncounted = api && reported === 0 && (u.tokens_in > 0 || u.tokens_out > 0);
  if (num(reported) != null && !uncounted) return { ...u, cost_usd: reported, cost_estimated: Boolean(estimatedFlag) };
  return { ...u, cost_usd: estimateCost(price, u.tokens_in, u.tokens_out, u.cache_read_tokens), cost_estimated: true };
}

/** The size of the context window `context_pct` is of, when the vendor says. */
const windowSize = (size) => (num(size) > 0 ? { context_window: size } : {});

function claude(j, price, api) {
  const cw = j.context_window || {};
  const limits = [['5h', j.rate_limits?.five_hour], ['week', j.rate_limits?.seven_day]]
    .filter(([, l]) => l && num(l.used_percentage) != null)
    .map(([window, l]) => ({ window, used_pct: pct(l.used_percentage), resets_at: iso(l.resets_at) }));
  const u = { model: j.model?.id || null, tokens_in: num(cw.total_input_tokens), tokens_out: num(cw.total_output_tokens), context_pct: pct(cw.used_percentage), ...windowSize(cw.context_window_size), limits };
  return withCost(u, reportedCost('claude', j), price, { api });
}

function agy(j, price, api) {
  const cw = j.context_window || {};
  // Quota arrives as *remaining* per bucket (3p-5h, gemini-5h, 3p-weekly, gemini-weekly). The "3p" buckets (Claude
  // and GPT models) are their own windows; of several buckets for one window, keep the fullest.
  const byWindow = {};
  for (const [name, q] of Object.entries(j.quota || {})) {
    const bare = /5h$/.test(name) ? '5h' : /week/.test(name) ? 'week' : null;
    if (!bare || num(q?.remaining_fraction) == null) continue;
    const window = /^3p\b/i.test(name) ? `${THIRD_PARTY}-${bare}` : bare;
    const used = pct((1 - q.remaining_fraction) * 100);
    // An unset reset comes as "", 0 or the epoch ("1970-01-01T00:00:00Z"): none of them is a time.
    // (`Date.parse` reads "0" and 0 as the year 2000, hence the date shape.)
    const resets = /^\d{4}-/.test(q.reset_time) && Date.parse(q.reset_time) > 0 ? q.reset_time : num(q.reset_in_seconds) > 0 ? new Date(Date.now() + q.reset_in_seconds * 1000).toISOString() : null;
    if (!byWindow[window] || used > byWindow[window].used_pct) byWindow[window] = { window, used_pct: used, resets_at: resets };
  }
  const u = { model: j.model?.id || null, tokens_in: num(cw.total_input_tokens), tokens_out: num(cw.total_output_tokens), context_pct: pct(cw.used_percentage), ...windowSize(cw.context_window_size), limits: Object.values(byWindow) };
  return withCost(u, reportedCost('agy', j), price, { api, estimatedFlag: j.cost?.estimated });
}

function codex(p, price, api) {
  const info = p.info || {};
  const total = info.total_token_usage || {};
  const last = info.last_token_usage || {};
  const ctx = num(info.model_context_window) && num(last.total_tokens) != null ? (last.total_tokens / info.model_context_window) * 100 : null;
  const limits = ['primary', 'secondary'].map(k => p.rate_limits?.[k]).filter(l => l && num(l.used_percent) != null)
    .map(l => ({ window: windowName(l.window_minutes), used_pct: pct(l.used_percent), resets_at: iso(l.resets_at) }));
  // input_tokens includes the cached ones, which cost less and weigh less in a goal's token budget (PRD "Software Factory" part 4).
  const u = { model: null, tokens_in: num(total.input_tokens), tokens_out: num(total.output_tokens), ...(num(total.cached_input_tokens) != null ? { cache_read_tokens: num(total.cached_input_tokens) } : {}), context_pct: pct(ctx), ...(num(last.total_tokens) != null ? { context_tokens: last.total_tokens } : {}), limits };
  return withCost(u, null, price, { api });
}

/**
 * A pi worker's usage (src/pi/hauptling.mjs): session token totals summed from its assistant messages, the last
 * request's context. A local model costs nothing and has no limit windows.
 */
function local(p, price, api) {
  const ctx = num(p.context_pct) ?? (num(p.context_tokens) != null && num(p.context_window) > 0 ? (p.context_tokens / p.context_window) * 100 : null);
  const u = { model: typeof p.model === 'string' ? p.model : null, tokens_in: num(p.tokens_in), tokens_out: num(p.tokens_out),
    ...(num(p.cache_read) != null ? { cache_read_tokens: num(p.cache_read) } : {}), context_pct: pct(ctx),
    ...(num(p.context_tokens) != null ? { context_tokens: p.context_tokens } : {}), limits: [] };
  return withCost(u, null, price || { usd_in: 0, usd_out: 0, usd_cache: 0 }, { api });
}

/** The cost the vendor itself put in its payload, or null. */
export function reportedCost(vendor, payload) {
  return num(vendor === 'claude' ? payload?.cost?.total_cost_usd : vendor === 'agy' ? payload?.cost?.total_usd : null);
}

/**
 * Vendor payload → normalized usage. `price` is the agent's models.json entry ({ usd_in, usd_out });
 * `api`: the agent is billed on an API key.
 */
export function normalizeUsage(vendor, payload, price = null, { api = false } = {}) {
  if (!payload || typeof payload !== 'object') throw new Error('usage payload must be an object');
  if (vendor === 'claude') return claude(payload, price, api);
  if (vendor === 'agy') return agy(payload, price, api);
  if (vendor === 'codex') return codex(payload, price, api);
  if (vendor === 'local') return local(payload, price, api);
  throw new Error(`Unknown vendor ${vendor}`);
}

const add = (a, b) => (a == null && b == null ? null : Math.round(((a || 0) + (b || 0)) * 10000) / 10000);
const less = (a, b) => a != null && b != null && a < b;
const totals = (base, s) => ({ tokens_in: add(base?.tokens_in, s.tokens_in), tokens_out: add(base?.tokens_out, s.tokens_out),
  ...(base?.cache_read_tokens != null || s.cache_read_tokens != null ? { cache_read_tokens: add(base?.cache_read_tokens, s.cache_read_tokens) } : {}),
  cost_usd: add(base?.cost_usd, s.cost_usd), cost_estimated: Boolean(base?.cost_estimated || s.cost_estimated) });

/**
 * An agent's stored usage `prev` plus the latest reading `u` of one CLI session → totals across sessions.
 * `session` keeps the current session's own numbers, `base` the sum of the finished ones. A new session: a
 * changed session id or a lower reported cost; for Codex, whose log counts cumulatively, also lower token
 * totals (Claude's are the current context, which shrinks within a session). Rows without `session` predate this.
 */
export function accumulate(prev, u, { vendor, sessionId = null, reported = null }) {
  const old = prev && (prev.session || { tokens_in: prev.tokens_in, tokens_out: prev.tokens_out, cost_usd: prev.cost_usd,
    cost_estimated: prev.cost_estimated, reported: prev.cost_estimated ? null : prev.cost_usd });
  const fresh = Boolean(old) && ((sessionId && old.id && sessionId !== old.id) || less(reported, old.reported)
    || (vendor === 'codex' && (less(u.tokens_in, old.tokens_in) || less(u.tokens_out, old.tokens_out))));
  const base = fresh ? totals(prev.base, old) : prev?.base || null;
  const same = (!fresh && old) || {};
  const keepCost = u.cost_usd == null || (u.cost_estimated && same.cost_usd > u.cost_usd);
  const session = { id: sessionId || same.id || null, tokens_in: u.tokens_in ?? same.tokens_in ?? null, tokens_out: u.tokens_out ?? same.tokens_out ?? null,
    ...(u.cache_read_tokens != null || same.cache_read_tokens != null ? { cache_read_tokens: u.cache_read_tokens ?? same.cache_read_tokens } : {}),
    cost_usd: keepCost ? same.cost_usd ?? null : u.cost_usd, cost_estimated: keepCost ? same.cost_estimated ?? u.cost_estimated : u.cost_estimated,
    reported: reported ?? same.reported ?? null };
  return { ...u, ...totals(base, session), session, ...(base ? { base } : {}) };
}

/**
 * What a vendor's TUI prints when an API key has no credit left, matched at the start of a screen line
 * (after the TUI's own glyphs). Extend with real wording only; agy's is unknown.
 */
export const OUT_OF_CREDIT = {
  claude: [/^[\s⎿│┃●⏺■*!>-]*Credit balance (?:is )?too low/im],
  // openai/codex codex-rs/protocol/src/error.rs
  codex: [/^[\s⎿│┃●⏺■•⚠*>!-]*Quota exceeded\. Check your plan and billing details/im,
    /^[\s⎿│┃●⏺■•⚠*>!-]*Your (?:API key|project|organization) has reached its spend limit/im],
  agy: [],
};
export const outOfCredit = (vendor, screen) => (OUT_OF_CREDIT[vendor] || []).some(re => re.test(String(screen)));

/**
 * What a vendor's TUI prints when its sign-in is gone or was rejected (PRD "Sign-in recovery"), matched at the
 * start of a screen line like OUT_OF_CREDIT. Real wording only, read from the CLIs' binaries on 2026-11-27:
 * claude 2.1.332, codex 0.172.0 (`codex_login::auth::manager`), agy 1.5.16 (its start screen).
 */
export const SIGNED_OUT = {
  claude: [/^[\s⎿│┃●⏺■*!>-]*(?:Not logged in|OAuth token revoked|Login expired|Login reached its time limit) · Please run \/login/im],
  codex: [/^[\s⎿│┃●⏺■•⚠*>!-]*Your access token could not be refreshed/im],
  agy: [/^[\s│┃●■*>!-]*Welcome back! You are currently not signed in\./im],
};
export const signedOut = (vendor, screen) => (SIGNED_OUT[vendor] || []).some(re => re.test(String(screen)));

/** What a worker forwards: the status line JSON minus personal fields. */
export function scrub(payload) {
  const { email: _e, user_email: _u, account: _a, ...rest } = payload || {};
  return rest;
}

/** Last `token_count` payload in the tail of a Codex rollout file (text), or null. */
export function lastTokenCount(text) {
  const lines = String(text).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"token_count"')) continue;
    try {
      const d = JSON.parse(lines[i]);
      if (d.payload?.type === 'token_count' && (d.payload.info || d.payload.rate_limits)) return d.payload;
    } catch {}
  }
  return null;
}

/** Short text a worker's status line shows (the vendor TUI prints it): of agy's two pools, only its model's. Quota windows are hidden. */
export function statusText(u) {
  const pool = poolOf(u.limits.some(l => windowPool(l.window)) ? 'agy' : null, u.model);
  const parts = [];
  if (u.context_pct != null) parts.push(`ctx ${Math.round(u.context_pct)}%`);
  if (u.cost_usd != null) parts.push(`${u.cost_estimated ? '~' : ''}$${u.cost_usd.toFixed(2)}`);
  for (const l of u.limits) {
    if (windowPool(l.window) !== pool) continue;
    if (l.window === 'quota' || String(l.window).endsWith('-quota')) continue;
    parts.push(`${bareWindow(l.window)} ${Math.round(l.used_pct)}%`);
  }
  return `hauptling · ${parts.join(' · ') || 'usage pending'}`;
}

/** What to show for a window with no reset time. Nothing used and no reset: the window hasn't started. */
export const noReset = (usedPct) => (usedPct === 0 ? 'not started' : 'no reset time');

/**
 * Newest reading of each account window a worker of `model` draws from, from any slot:
 * { [window]: { used_pct, resets_at } }. Without `model`: every window of the vendor.
 */
export function windowSnapshot(db, vendor, model = null) {
  const out = {};
  for (const r of db.prepare('SELECT window, used_pct, resets_at FROM slot_usage WHERE vendor = ? ORDER BY at DESC').all(vendor)) {
    if (model != null && windowPool(r.window) !== poolOf(vendor, model)) continue;
    out[r.window] ||= { used_pct: r.used_pct, resets_at: r.resets_at };
  }
  return out;
}

const kfmt = (n) => (n == null ? '?' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

const tokenParts = (usage) => {
  const cached = usage.cache_read_tokens > 0 ? ` (${kfmt(usage.cache_read_tokens)} cached)` : '';
  const parts = [`${kfmt(usage.tokens_in)} in${cached}/${kfmt(usage.tokens_out)} out tok`];
  if (usage.cost_usd != null) parts.push(`${usage.cost_estimated ? '~' : ''}$${usage.cost_usd.toFixed(2)}`);
  return parts;
};
const roundsPart = (rounds) => `${rounds} test round${rounds === 1 ? '' : 's'}`;

/** The totals a report line counted up to: the next report shows only what came after. */
export const spendMark = ({ usage, points }) => ({
  tokens_in: usage?.tokens_in ?? null, tokens_out: usage?.tokens_out ?? null, cache_read_tokens: usage?.cache_read_tokens ?? null,
  cost_usd: usage?.cost_usd ?? null, points_5h: points?.['5h'] ?? null, points_week: points?.week ?? null,
});

/**
 * A report's spend line: tokens, cost and the worker's own share of each window (`points`: { '5h', week }, null when
 * never measured) since `mark`, the previous report's spendMark (null: since launch), then test rounds so far.
 */
export function reportSpendLine({ usage, points, mark = null, rounds }) {
  const since = (value, before) => (value == null ? null : Math.max(0, value - (before ?? 0)));
  const parts = usage ? tokenParts({
    tokens_in: since(usage.tokens_in, mark?.tokens_in), tokens_out: since(usage.tokens_out, mark?.tokens_out),
    cache_read_tokens: since(usage.cache_read_tokens, mark?.cache_read_tokens),
    cost_usd: since(usage.cost_usd, mark?.cost_usd), cost_estimated: usage.cost_estimated,
  }) : [];
  const shares = Object.entries(points || {}).filter(([, n]) => n != null)
    .map(([w, n]) => `${w} +${Math.round(since(n, mark?.[`points_${w}`]))}`);
  if (shares.length) shares[shares.length - 1] += ' (own share)';
  return [...parts, ...shares, roundsPart(rounds)].join(' · ');
}

/**
 * The dashboard's totals line for a task: tokens, cost, points each window rose since launch, test rounds.
 * A window that had no reading at launch, or whose reset time changed (it reset mid-task), shows no delta.
 */
export function spendLine({ usage, start, now, rounds }) {
  const parts = usage ? tokenParts(usage) : [];
  for (const [w, n] of Object.entries(now || {})) {
    const s = start?.[w];
    if (!s || s.resets_at !== n.resets_at) continue;
    parts.push(`${bareWindow(w)} +${Math.max(0, Math.round(n.used_pct - s.used_pct))}`);
  }
  parts.push(roundsPart(rounds));
  return parts.join(' · ');
}
