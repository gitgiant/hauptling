import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { normalizeUsage, poolOf, windowPool, bareWindow } from './usage.mjs';

/*
 * The status line `hauptling usage <vendor>` prints, in workers and on the host (`--host`), built from the vendor's
 * own status-line JSON so it shows even when the broker is down:
 *   old | Opus 5.5 | ctx 27% (26.5M↑/91k↓) | 5H 29% (3h11m) | Week 65% (2d22h) | cache 99% (60m)
 * label · model · context used (session tokens in/out) · each account window (time to reset) · prompt cache hit
 * ratio (time until it goes cold). No subscription windows (an API key): the session's cost instead.
 */

/** 26.5M, 91k, 950. */
export const tok = (n) => (n == null ? '?' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(Math.round(n)));

/** Time left: 42m, 3h11m, 2d22h; null for a time not in the future. */
export function left(ms) {
  if (!(ms > 0)) return null;
  const m = Math.ceil(ms / 60e3);
  if (m <= 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(m / 1440)}d${Math.floor((m % 1440) / 60)}h`;
}

const WINDOW_NAMES = { '5h': '5H', week: 'Week', '7d': 'Week' };

/** "Claude Opus 5.5" → "Opus 5.5". */
const modelName = (p) => String(p.model?.display_name || p.model?.id || '').replace(/^Claude\s+/i, '').trim() || null;

/**
 * The line. `payload`: the vendor's status-line JSON; `label`: the first field; `tokens`: { in, out } for the
 * session (null: the context's own counts); `now`: ms.
 */
export function statusLine(vendor, payload, { label = null, tokens = null, now = Date.now() } = {}) {
  const p = payload || {};
  const u = normalizeUsage(vendor, p);
  const parts = [];
  if (label) parts.push(label);
  const model = modelName(p);
  if (model) parts.push(model);
  const t = tokens || { in: u.tokens_in, out: u.tokens_out };
  if (u.context_pct != null) parts.push(`ctx ${Math.round(u.context_pct)}%${t.in != null || t.out != null ? ` (${tok(t.in)}↑/${tok(t.out)}↓)` : ''}`);
  const pool = poolOf(u.limits.some(l => windowPool(l.window)) ? 'agy' : null, u.model);
  const windows = u.limits.filter(l => windowPool(l.window) === pool);
  for (const l of windows) {
    const w = bareWindow(l.window);
    const r = l.resets_at ? left(Date.parse(l.resets_at) - now) : null;
    parts.push(`${WINDOW_NAMES[w] || w} ${Math.round(l.used_pct)}%${r ? ` (${r})` : ''}`);
  }
  if (!windows.length && u.cost_usd != null) parts.push(`${u.cost_estimated ? '~' : ''}$${u.cost_usd.toFixed(2)}`);
  const c = p.prompt_cache;
  if (c && c.caching_observed !== false) {
    const ratio = c.hit_ratio != null ? `${Math.round(c.hit_ratio * 100)}%` : '?';
    const r = c.expires_at ? left(c.expires_at * 1e3 - now) : null;
    parts.push(`cache ${ratio} (${r || 'cold'})`);
  }
  return parts.join(' | ') || 'hauptling';
}

/** The first field: the machine's Tailscale name. A worker gets its host's from the broker (HAUPTLING_MACHINE). */
export function lineLabel(stateDir, env = process.env) {
  return env.HAUPTLING_MACHINE || machineName(stateDir);
}

/** The first label of a `tailscale status --self --json` DNSName ("old.tailnet.ts.net." → "old"), else its HostName. */
export function tailscaleName(json) {
  try {
    const self = JSON.parse(json)?.Self;
    return String(self?.DNSName || '').split('.')[0] || self?.HostName || null;
  } catch { return null; }
}

/**
 * This machine's Tailscale name (also under WSL, through tailscale.exe), else its hostname. Cached in
 * `stateDir/machine.json`: a day when Tailscale answered, an hour when it didn't.
 */
export function machineName(stateDir, { run = runTailscale, now = Date.now() } = {}) {
  const path = stateDir ? join(stateDir, 'machine.json') : null;
  try {
    const c = path ? JSON.parse(readFileSync(path, 'utf8')) : null;
    if (c?.name && now - c.at < (c.tailscale ? 86400e3 : 3600e3)) return c.name;
  } catch {}
  const ts = tailscaleName(run());
  const name = ts || hostname().split('.')[0];
  if (path) try { mkdirSync(stateDir, { recursive: true }); writeFileSync(path, JSON.stringify({ name, tailscale: Boolean(ts), at: now })); } catch {}
  return name;
}

function runTailscale() {
  for (const bin of ['tailscale', 'tailscale.exe']) {
    try { return execFileSync(bin, ['status', '--self', '--json'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch {}
  }
  return null;
}

/**
 * The session's tokens in (fresh + cache reads + cache writes) and out, summed from its Claude transcript. Reads
 * only what was appended since the last call: `stateDir` keeps { offset, in, out, last } per transcript. A message
 * streamed over several lines carries one usage, so a repeated message id counts once. null when unreadable.
 */
export function sessionTokens(transcript, stateDir) {
  try {
    if (!transcript || !existsSync(transcript)) return null;
    const size = statSync(transcript).size;
    const key = createHash('sha1').update(transcript).digest('hex').slice(0, 16);
    const statePath = join(stateDir, `${key}.json`);
    let st = { offset: 0, in: 0, out: 0, last: null };
    try { st = { ...st, ...JSON.parse(readFileSync(statePath, 'utf8')) }; } catch {}
    if (size < st.offset) st = { offset: 0, in: 0, out: 0, last: null }; // rewritten: count again
    if (size > st.offset) {
      const fd = openSync(transcript, 'r');
      const buf = Buffer.alloc(size - st.offset);
      try { readSync(fd, buf, 0, buf.length, st.offset); } finally { closeSync(fd); }
      const text = buf.toString('utf8');
      const end = text.lastIndexOf('\n') + 1; // a half-written last line waits for the next call
      for (const line of text.slice(0, end).split('\n')) {
        if (!line.includes('"usage"')) continue;
        let d;
        try { d = JSON.parse(line); } catch { continue; }
        const m = d?.message;
        const us = m?.usage;
        if (d.type !== 'assistant' || !us) continue;
        const id = m.id || d.uuid;
        if (id && id === st.last) continue;
        st.last = id || null;
        st.in += (us.input_tokens || 0) + (us.cache_read_input_tokens || 0) + (us.cache_creation_input_tokens || 0);
        st.out += us.output_tokens || 0;
      }
      st.offset += Buffer.byteLength(text.slice(0, end), 'utf8');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(statePath, JSON.stringify(st));
    }
    return { in: st.in, out: st.out };
  } catch { return null; }
}
