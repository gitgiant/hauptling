// Usage windows as the Usage page shows them. agy's plan has two quota pools: Gemini models ('5h', 'week') and
// Claude and GPT models, stored as '3p-5h' and '3p-week' (src/usage.mjs "Quota pools").
// No DOM access here, so node:test can cover it (test/vendors.test.mjs).

const THIRD_PARTY = '3p-';
const pooled = (window) => String(window).startsWith(THIRD_PARTY);
/** Synthetic quota window created by `quotaStop` (e.g. `5h-quota`, `week-quota`, `3p-quota`, `quota`). */
const quotaSuffix = '-quota';
const windowIsQuota = (window) => String(window) === 'quota' || String(window).endsWith(quotaSuffix);

/** "5h"; for agy "Gemini 5h" or "Claude/GPT 5h". @param {string} window @param {string} [vendor] */
export function windowLabel(window, vendor) {
  if (pooled(window)) return `Claude/GPT ${String(window).slice(THIRD_PARTY.length)}`;
  return vendor === 'agy' ? `Gemini ${window}` : String(window);
}

/** A copy in display order: the vendor's own pool first, and 5h before week within a pool. Quota windows are hidden. */
export function sortWindows(limits) {
  const rank = (l) => (pooled(l.window) ? 2 : 0) + (String(l.window).endsWith('5h') ? 0 : 1);
  return [...limits].filter(l => !windowIsQuota(l.window)).sort((a, b) => rank(a) - rank(b));
}

/** Compact countdown to `resetsAt` ("1h 36m", "40m", "30s", "0m", "2d 3h"). */
export function countdown(resetsAt, now = Date.now()) {
  const ms = (typeof resetsAt === 'number' ? resetsAt : Date.parse(resetsAt)) - now;
  if (!Number.isFinite(ms)) return '?';
  if (ms <= 0) return '0m';
  if (ms < 60e3) return `${Math.max(1, Math.ceil(ms / 1000))}s`;
  const mins = Math.round(ms / 60e3);
  if (mins < 60) return `${mins}m`;
  if (mins < 24 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(mins / (24 * 60));
  const h = Math.floor((mins % (24 * 60)) / 60);
  return h ? `${d}d ${h}h` : `${d}d`;
}

/** Earliest future `resets_at` ISO timestamp among `limits`, else null. Quota windows are ignored. */
export function nextResetAt(limits, now = Date.now()) {
  let best = null, bestMs = Infinity;
  for (const l of limits || []) {
    if (!l?.resets_at || windowIsQuota(l.window)) continue;
    const ms = Date.parse(l.resets_at);
    if (ms > now && ms < bestMs) { bestMs = ms; best = l.resets_at; }
  }
  return best;
}

/** Structured headline parts for a waiting agent's strip/card: `{ prefix, resets_at }`. */
export function waitHeading(rw) {
  if (!rw?.waiting) return null;
  const label = rw.window_label || windowLabel(rw.window, rw.vendor);
  return {
    prefix: `Waits for ${rw.vendor} ${label} reset${rw.resets_at ? ' · ' : ''}`,
    resets_at: rw.resets_at || null,
  };
}
