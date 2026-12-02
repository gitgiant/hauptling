/*
 * pi workers (PRD "Local models" phase 2): the CLI and where it keeps things, and what the Hauptling pi extensions do,
 * as plain functions. The extensions (hauptling.mjs, context-guard.mjs) only wire these to pi's events, so tests need
 * no pi. Also read by the broker (src/local.mjs) and by hooks (src/vendors.mjs), which is why this file imports nothing.
 */
/** Where a pi worker keeps its sessions: the slot's `pi` dir (VENDOR_DIRS.local), so parking copies them. */
export const PI_SESSIONS = '/home/worker/.vendor/pi/sessions';
/** pi provider id of the broker proxy in a worker's models.json (src/vendors.mjs `piFiles`). */
export const PI_PROVIDER = 'hauptling-local';
/**
 * The pi CLI a local worker runs (PRD "Local models" phase 2); `{model}` and `{prompt}` as in models.json `launch`.
 * --no-approve: the repo's own .pi config stays out and nothing asks about trust; --offline: no pi.dev calls.
 */
export const PI_LAUNCH = ['pi', '--provider', PI_PROVIDER, '--model', '{model}', '--session-dir', PI_SESSIONS, '--no-approve', '--offline', '--no-mcp',
  '--tools', 'read,bash,edit,write,grep,find,ls', '{prompt}'];

/** pi event → the hook event `hauptling hook local <event>` gets (the same flow as the other vendors' hooks). */
export const HOOK_EVENT = {
  session_start: 'SessionStart',
  before_agent_start: 'UserPromptSubmit',
  tool_call: 'PreToolUse',
  tool_result: 'PostToolUse',
  agent_settled: 'Stop',
};

/** Tool output the model sees at most, in characters (a small model's context is tight). */
export const GUARD_MAX = 4000;

/** Head and tail of a long text with what was cut in between. Returns the text itself when it fits. */
export function guardText(text, max = GUARD_MAX) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.6), tail = max - head;
  const cut = s.length - head - tail;
  return `${s.slice(0, head)}\n[… ${cut} chars cut; read a range instead: read with offset/limit, grep, or \`sed -n 'A,Bp'\` / \`| tail -n 40\` …]\n${s.slice(s.length - tail)}`;
}

/**
 * A tool result's content with its text cut to `max` characters altogether (images stay), or null when it fits.
 * @param {Array<{type: string, text?: string}>} content
 */
export function guardContent(content, max = GUARD_MAX) {
  if (!Array.isArray(content)) return null;
  const texts = content.filter(c => c?.type === 'text');
  const total = texts.reduce((n, c) => n + String(c.text ?? '').length, 0);
  if (total <= max) return null;
  const joined = texts.map(c => String(c.text ?? '')).join('\n');
  return [...content.filter(c => c?.type !== 'text'), { type: 'text', text: guardText(joined, max) }];
}

/** Text Hauptling injects (mail, test results), marked so the model and the transcript parser tell it apart. */
export const wrap = (text) => `<hauptling>\n${String(text).trim()}\n</hauptling>`;
export const isWrapped = (text) => /^\s*<hauptling>/.test(String(text ?? ''));

/** Hook stdin for `hauptling hook local <event>`: src/vendors.mjs `hookInput` reads it like Claude's. */
export function hookRaw({ event, sessionId = null, sessionFile = null, model = null, cwd = null, tool = null }) {
  return { hook_event_name: event, session_id: sessionId, transcript_path: sessionFile, model, cwd, ...(tool ? { tool_name: tool } : {}) };
}

/**
 * The status-line payload (`hauptling usage local`, src/usage.mjs `local`): the session's token totals from its
 * assistant messages (every branch of the session file, compaction summaries included) and the context in use.
 * @param {Array<object>} entries   pi session entries
 * @param {{sessionId?: string|null, model?: string|null, context?: {tokens: number|null, contextWindow: number, percent?: number|null}|null}} o
 */
export function usagePayload(entries, { sessionId = null, model = null, context = null } = {}) {
  let tokensIn = 0, tokensOut = 0, cacheRead = 0, any = false;
  for (const e of entries || []) {
    const u = e?.type === 'message' && e.message?.role === 'assistant' ? e.message.usage : e?.type === 'compaction' || e?.type === 'usage' ? e.usage : null;
    if (!u || typeof u !== 'object') continue;
    const n = (k) => (Number.isFinite(u[k]) ? u[k] : 0);
    any = true;
    tokensIn += n('input') + n('cacheRead') + n('cacheWrite');
    cacheRead += n('cacheRead');
    tokensOut += n('output');
  }
  const pct = context?.percent ?? (context?.tokens != null && context.contextWindow > 0 ? (context.tokens / context.contextWindow) * 100 : null);
  return {
    session_id: sessionId, model,
    tokens_in: any ? tokensIn : null, tokens_out: any ? tokensOut : null, cache_read: any ? cacheRead : null,
    context_tokens: context?.tokens ?? null, context_window: context?.contextWindow ?? null, context_pct: pct ?? null,
  };
}

/** The last JSON object a hook printed (null when none). */
export function parseHookOutput(stdout) {
  const line = String(stdout || '').trim().split('\n').filter(Boolean).pop();
  if (!line) return null;
  try { const j = JSON.parse(line); return j && typeof j === 'object' ? j : null; } catch { return null; }
}
