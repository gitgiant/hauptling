// Message sizes (PRD "Concise agent-to-agent text"): the length in characters of every brief, report, mail, ask,
// answer, review round and handoff note. Only lengths are stored, never the text.

/** Table definition, run from the store's schema (src/db.mjs); `flags` is also added to older tables (ADDED_COLUMNS). */
export const MESSAGE_SIZES_SCHEMA = `
CREATE TABLE IF NOT EXISTS message_sizes (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, agent TEXT, vendor TEXT, model TEXT, chars INTEGER NOT NULL, flags TEXT
);
CREATE INDEX IF NOT EXISTS message_sizes_at ON message_sizes (at);`;

export const MESSAGE_KINDS = ['brief', 'report', 'mail', 'ask', 'answer', 'review', 'handoff'];

/**
 * Records one message's length; returns its row id (false when refused). Never throws: a measurement must not break the
 * message it measures. `flags` (PRD "Decision models", item 4): the padding flags it got, if checked.
 */
export function recordMessageSize(db, { kind, chars, agent = null, vendor = null, model = null, flags = null, at = new Date().toISOString() }) {
  try {
    if (!MESSAGE_KINDS.includes(kind) || !Number.isFinite(chars)) return false;
    const r = db.prepare('INSERT INTO message_sizes (at, kind, agent, vendor, model, chars, flags) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(at, kind, agent, vendor, model, Math.max(0, Math.round(chars)), flags || null);
    return Number(r.lastInsertRowid);
  } catch {
    return false;
  }
}

/** Sets the flags of a recorded message (`flags` is a list of names; empty clears them). Never throws. */
export function setMessageFlags(db, id, flags) {
  try {
    if (!id) return false;
    db.prepare('UPDATE message_sizes SET flags = ? WHERE id = ?').run(flags?.length ? flags.join(',') : null, Number(id));
    return true;
  } catch {
    return false;
  }
}

/** Nearest-rank percentile of a sorted array (null when empty). */
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

const median = (sorted) => percentile(sorted, 50);

/**
 * Lengths over the last `days` days: per kind the count, median and p90; the `top` models by median
 * (models with at least one message; the model is null for messages with no agent).
 */
export function messageSizeStats(db, { days = 7, top = 5, now = Date.now() } = {}) {
  const since = new Date(now - days * 864e5).toISOString();
  const rows = db.prepare('SELECT kind, vendor, model, chars, flags FROM message_sizes WHERE at >= ?').all(since);
  const byKind = new Map();
  const flagged = new Map();
  const byModel = new Map();
  for (const r of rows) {
    if (!byKind.has(r.kind)) byKind.set(r.kind, []);
    byKind.get(r.kind).push(r.chars);
    if (r.flags) flagged.set(r.kind, (flagged.get(r.kind) || 0) + 1);
    if (r.model) {
      const key = `${r.vendor || ''}\u0000${r.model}`;
      if (!byModel.has(key)) byModel.set(key, { vendor: r.vendor || null, model: r.model, chars: [] });
      byModel.get(key).chars.push(r.chars);
    }
  }
  const kinds = MESSAGE_KINDS.filter(k => byKind.has(k)).map(kind => {
    const s = byKind.get(kind).sort((a, b) => a - b);
    return { kind, n: s.length, median: median(s), p90: percentile(s, 90), flagged: flagged.get(kind) || 0 };
  });
  const models = [...byModel.values()].map(m => {
    const s = m.chars.sort((a, b) => a - b);
    return { vendor: m.vendor, model: m.model, n: s.length, median: median(s) };
  }).sort((a, b) => b.median - a.median || b.n - a.n || a.model.localeCompare(b.model)).slice(0, top);
  return { days, since, kinds, models };
}

/** The `hauptling usage --messages` text: one line per kind, then the top models by median. */
export function formatMessageSizes(s) {
  if (!s.kinds.length) return `No messages in the last ${s.days} days.`;
  const lines = [`Message sizes, last ${s.days} days (characters):`];
  for (const k of s.kinds) lines.push(`  ${k.kind.padEnd(8)} n=${k.n}  median ${k.median}  p90 ${k.p90}${k.flagged ? `  flagged ${k.flagged}` : ''}`);
  if (s.models.length) {
    lines.push('Top models by median:');
    for (const m of s.models) lines.push(`  ${m.vendor ? `${m.vendor} ` : ''}${m.model}  n=${m.n}  median ${m.median}`);
  }
  return lines.join('\n');
}
