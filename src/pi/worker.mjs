/*
 * pi workers (PRD "Local models" phase 2, "Richer pi harness for local workers"): the CLI and where it keeps things,
 * and what the Hauptling pi extensions do, as plain functions. The extensions (hauptling.mjs, context-guard.mjs) only
 * wire these to pi's events, so tests need no pi. Also read by the broker (src/local.mjs) and by hooks (src/vendors.mjs),
 * which is why this file imports nothing.
 */
/** Where a pi worker keeps its sessions: the slot's `pi` dir (VENDOR_DIRS.local), so parking copies them. */
export const PI_SESSIONS = '/home/worker/.vendor/pi/sessions';
/** pi provider id of the broker proxy in a worker's models.json (src/vendors.mjs `piFiles`). */
export const PI_PROVIDER = 'hauptling-local';
/**
 * The pi CLI a local worker runs (PRD "Local models" phase 2, "Richer pi harness"); `{model}` and `{prompt}` as in
 * models.json `launch`. --no-approve: the repo's own .pi config stays out and nothing asks about trust;
 * --offline: no pi.dev calls. MCP servers come only from ~/.pi/agent/mcp.json (written by `hauptling prepare local`).
 */
export const PI_LAUNCH = ['pi', '--provider', PI_PROVIDER, '--model', '{model}', '--session-dir', PI_SESSIONS, '--no-approve', '--offline',
  '--tools', 'read,bash,edit,write,grep,find,ls,read_many,report,ask,mcp__*', '{prompt}'];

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
/** Total output cap for batched reads (`read_many`) and codegraph explore results. */
export const READ_MANY_MAX = 8000;
/** Higher guard cap for reading `.hauptling/brief.md` so the brief and its "Likely relevant" context arrive intact. */
export const BRIEF_GUARD_MAX = 24000;
/** Consecutive turns with a single read-only call before injecting a batching nudge. */
export const SERIAL_READ_NUDGE = 4;
/** Distinct source files edited before a local worker gets an early-test reminder. */
export const EARLY_TEST_EDIT_LIMIT = 3;

/** Tracks source edits until a test command is run in the local pi session. */
export function createEarlyTestTracker(limit = EARLY_TEST_EDIT_LIMIT) {
  const files = new Set();
  let nudged = false;
  const isSource = (path) => /\.(?:[cm]?js|ts|tsx|jsx|mjs|cjs)$/.test(String(path || ''));
  const isTestCommand = (command) => /(?:^|[\s;&|])(?:node\s+--test|npm\s+test|pnpm\s+test|yarn\s+test|bun\s+test|(?:npx\s+)?vitest|(?:npx\s+)?jest|(?:npx\s+)?mocha)(?:\s|$)/m.test(String(command || ''));
  return {
    onToolCall({ toolName, input } = {}) {
      if (toolName === 'bash' && isTestCommand(input?.command)) {
        files.clear();
        nudged = false;
      }
      return null;
    },
    onToolResult({ toolName, input, isError = false } = {}) {
      if (!isError && ['edit', 'write'].includes(toolName) && isSource(input?.path)) {
        files.add(String(input.path));
      }
      if (!nudged && files.size >= limit) {
        nudged = true;
        return "You have edited at least 3 source files without running a test command. Run a focused test with the repo's test command before making more edits.";
      }
      return null;
    },
  };
}

const CONFLICT_MARKER_RE = /^(?:<{7}|>{7}|\|{7})/m;
const EDIT_MISMATCH_RE = /\bCould not find (?:the exact text|edits\[\d+\]) in /;

/** True when `text` contains a Git conflict marker line (`<<<<<<<`, `|||||||`, or `>>>>>>>`). */
export function hasConflictMarkerText(text) {
  return CONFLICT_MARKER_RE.test(String(text ?? ''));
}

/** True when a pi `edit` tool input targets text containing Git conflict marker lines. */
export function hasConflictMarkersInEdit(input) {
  if (!input || typeof input !== 'object') return false;
  if (hasConflictMarkerText(input.oldText)) return true;
  if (Array.isArray(input.edits)) return input.edits.some(e => hasConflictMarkerText(e?.oldText));
  return false;
}

/** True when a pi `edit` tool result reports an exact-text match failure. */
export function isEditTextMismatch(content) {
  if (typeof content === 'string') return EDIT_MISMATCH_RE.test(content);
  if (!Array.isArray(content)) return false;
  return content.some(c => c?.type === 'text' && EDIT_MISMATCH_RE.test(String(c.text ?? '')));
}

/**
 * Recovery reminder for a local pi worker whose `edit` call missed exact text on a conflicted file.
 * Fires on the first exact-text mismatch so the agent switches to a marker-anchored range patch instead
 * of repeating whitespace-sensitive edits or looking for `xxd`.
 */
export function conflictEditMismatchNudge({ toolName, input, isError = false, content, fileHasMarkers = false } = {}) {
  if (!isError || toolName !== 'edit' || !isEditTextMismatch(content)) return null;
  if (!fileHasMarkers && !hasConflictMarkersInEdit(input)) return null;
  const target = input?.path ? ` \`${String(input.path).trim()}\`` : '';
  return `Exact-text \`edit\` failed on conflicted file${target}. Stop retrying whitespace-sensitive \`edit\` calls (\`xxd\` is not installed): inspect the actual conflict marker line numbers (\`grep -n '^<<<<<<<\\|^=======\\|^>>>>>>>'\` and \`sed -n 'A,Bp'\`), apply a line-range patch anchored to those marker lines, and check the resolved hunk and any remaining conflict markers before continuing.`;
}

/** One-shot reminder before a local worker reaches its per-round turn cap. */
export function createTurnCheckpoint(limit) {
  const budget = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 120;
  const at = Math.max(1, Math.floor(budget * 0.8));
  let turns = 0;
  let sent = false;
  return {
    onTurnEnd() {
      turns++;
      if (sent || turns < at) return null;
      sent = true;
      return `Turn budget checkpoint: about ${Math.max(0, budget - turns)} turns remain. Verify every brief requirement, run the targeted tests now, and commit/report partial work before the local turn limit if anything remains.`;
    },
  };
}

/** The broker owns status and text limit validation so pi receives the same errors as the CLI. */
export const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'Report summary, up to 300 characters.' },
    status: { type: 'string', description: 'done (default), partial, or question.' },
    followups: { type: 'array', items: { type: 'string' }, description: 'Follow-up items, up to 300 characters each.' },
    questions: { type: 'array', items: { type: 'string' }, description: 'Required for question status. Up to 300 characters each.' },
  },
  required: ['summary'],
  additionalProperties: false,
};

export const ASK_SCHEMA = {
  type: 'object',
  properties: {
    question: { type: 'string', description: 'Question for the user, up to 300 characters.' },
    choices: { type: 'array', items: { type: 'string' }, description: 'At least one choice, up to 80 characters each. The user can also answer freely.' },
  },
  required: ['question', 'choices'],
  additionalProperties: false,
};

/** JSON Schema for the `read_many` custom pi tool (plain object, no typebox dependency). */
export const READ_MANY_SCHEMA = {
  type: 'object',
  properties: {
    reads: {
      type: 'array',
      description: 'Files or line ranges to read in one call.',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the file (relative to workspace or absolute).' },
          offset: { type: 'integer', minimum: 1, description: '1-based start line (default 1).' },
          limit: { type: 'integer', minimum: 1, description: 'Maximum lines to read from this file.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  required: ['reads'],
  additionalProperties: false,
};

function isBriefPath(inputPath, cwd = '/') {
  if (!inputPath) return false;
  const norm = normalizePath(inputPath, cwd);
  const base = normalizePath(cwd || '/', '/').replace(/\/+$/, '');
  return norm === `${base}/.hauptling/brief.md` || norm === '/.hauptling/brief.md';
}

/** Character budget the context guard applies to a tool's result. */
export function guardMaxFor(toolName, input = null, cwd = '/') {
  if (toolName === 'read' && isBriefPath(input?.path, cwd)) return BRIEF_GUARD_MAX;
  if (toolName === 'read_many' || String(toolName || '').startsWith('mcp__codegraph__')) return READ_MANY_MAX;
  return GUARD_MAX;
}

const GUARD_CUT_RE = /\[… \d+ chars cut; read a range instead:/;

/** True when a tool result's text was truncated by the context guard. */
export function isGuardedContent(content) {
  return Array.isArray(content) && content.some(c => c?.type === 'text' && GUARD_CUT_RE.test(String(c.text ?? '')));
}

/** True when a built-in `read` tool result was truncated by the context guard or by pi's native read truncation. */
export function isTruncatedRead(content, details = null) {
  if (isGuardedContent(content)) return true;
  const t = details?.truncation;
  return Boolean(t && (t.truncated || t.firstLineExceedsLimit));
}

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

/** Resolves a POSIX path against `cwd` and collapses `.` / `..` segments (zero imports). */
export function normalizePath(inputPath, cwd = '/') {
  let p = String(inputPath ?? '').trim();
  if (p.startsWith('@')) p = p.slice(1);
  const base = String(cwd || '/').replace(/\/+$/, '');
  const full = p.startsWith('/') ? p : `${base}/${p}`;
  const out = [];
  for (const part of full.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}

/** Normalizes 1-based offset/limit into a stable key and human label. */
export function normalizeRange(offset, limit) {
  const start = offset == null ? 1 : Math.max(1, Math.floor(Number(offset)) || 1);
  const lim = limit == null ? null : Math.max(1, Math.floor(Number(limit)) || 1);
  const key = `${start}:${lim ?? '*'}`;
  const label = lim != null ? `:${start}-${start + lim - 1}` : start > 1 ? `:${start}-eof` : '';
  return { start, limit: lim, key, label };
}

/** Message returned in place of file content when a read repeats an unchanged path+range. */
export const unchangedMessage = (displayPath, label, turn) => `${displayPath}${label}: unchanged since your read at turn ${turn}.`;

/**
 * Tracks reads per canonical path + range so repeated reads with no edit/write (and a verified matching on-disk stat
 * signature) return a short "unchanged since your read at turn N" notice instead of repeating file content.
 */
export function createReadTracker() {
  /** @type {Map<string, Map<string, { turn: number, sig: string }>>} */
  const seen = new Map();
  return {
    check(file, key, sig = null) {
      if (sig == null) return null;
      const entry = seen.get(file)?.get(key);
      if (!entry || entry.sig !== sig) return null;
      return entry;
    },
    record(file, key, turn, sig = null) {
      if (sig == null) return;
      let ranges = seen.get(file);
      if (!ranges) { ranges = new Map(); seen.set(file, ranges); }
      ranges.set(key, { turn, sig });
    },
    invalidate(file) { seen.delete(file); },
    clear() { seen.clear(); },
  };
}

const READ_ONLY_TOOLS = new Set([
  'find',
  'grep',
  'ls',
  'read',
]);

/** True when a single tool call is a non-batched read-only inspection call. */
function isSingleReadOnly(call) {
  const name = call?.toolName;
  if (READ_ONLY_TOOLS.has(name)) return true;
  if (name === 'read_many') return !(Array.isArray(call?.input?.reads) && call.input.reads.length >= 2);
  return false;
}

/**
 * Tracks consecutive turns that made only a single read-only call and returns a batching nudge once the streak
 * reaches `limit` (4 by default), resetting the counter after nudging or on any batched/write/bash turn.
 */
export function createSerialReadTracker({ limit = SERIAL_READ_NUDGE, hasCodegraph = true } = {}) {
  let streak = 0;
  return {
    get streak() { return streak; },
    onTurnEnd(calls, opts = {}) {
      const list = Array.isArray(calls) ? calls : [];
      if (list.length === 1 && isSingleReadOnly(list[0])) {
        streak += 1;
        if (streak >= limit) {
          streak = 0;
          const cg = opts.hasCodegraph ?? hasCodegraph;
          const search = cg ? 'or use mcp__codegraph__codegraph_explore' : 'or narrow with grep/find';
          return `You made ${limit} consecutive turns with a single read-only call. Batch reads with read_many (several files/ranges in one call) ${search}, or start editing if you have enough context.`;
        }
        return null;
      }
      streak = 0;
      return null;
    },
  };
}

/** Warns local workers at 75% and 90% of their per-round turn budget, resetting after a report. */
export function createTurnBudgetTracker({ budget = 0 } = {}) {
  let turns = 0;
  const warned = new Set();
  const thresholds = [...new Set([Math.ceil(budget * 0.75), Math.ceil(budget * 0.9)])].filter(n => n > 0);
  return {
    onTurnEnd(calls) {
      if (!budget) return null;
      const list = Array.isArray(calls) ? calls : [];
      if (list.some(call => call?.toolName === 'report')) {
        turns = 0;
        warned.clear();
        return null;
      }
      turns += 1;
      const threshold = thresholds.find(n => turns >= n && !warned.has(n));
      if (!threshold) return null;
      warned.add(threshold);
      return `Turn budget: ${turns} of ${budget} turns used this round; ${Math.max(0, budget - turns)} remain. Stop extra exploration and tests; commit the work and run \`hauptling report\` now (or \`hauptling report --status partial\` if unfinished) before the limit.`;
    },
  };
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const r = signal.reason;
  if (r instanceof Error) throw r;
  const err = new Error(typeof r === 'string' && r ? r : 'Aborted');
  err.name = 'AbortError';
  throw err;
}

/**
 * Reads several `{ path, offset?, limit? }` entries in one call with 1-based line numbers, re-read de-duplication,
 * fair per-entry sharing and a hard `maxChars` output bound. Pure except for the injected `readRange`/`readFile`/`stat`.
 * Only marks a range as seen when its complete requested contents reached the model with a verified file signature.
 */
export async function formatReadMany(reads, { cwd = '/', maxChars = READ_MANY_MAX, readRange = null, readFile = null, stat = () => null, tracker = null, turn = 1, signal = null } = {}) {
  throwIfAborted(signal);
  if (!Array.isArray(reads) || !reads.length) return 'read_many requires a non-empty reads array.';
  const sections = [];
  const staged = [];
  let used = 0;
  for (let i = 0; i < reads.length; i++) {
    throwIfAborted(signal);
    const item = reads[i] || {};
    const sep = sections.length ? 2 : 0;
    const remaining = maxChars - used - sep;
    if (remaining < 80) {
      const rest = reads.length - i;
      const note = `[… budget reached; ${rest} remaining read(s) omitted — narrow offset/limit or split the batch]`;
      if (remaining >= note.length) { sections.push(note); used += sep + note.length; }
      break;
    }
    const leftCount = reads.length - i;
    const itemBudget = leftCount > 1 ? Math.floor(remaining / leftCount) : remaining;
    const rawPath = String(item.path ?? '').trim();
    if (!rawPath) {
      const s = '[error: missing path]'.slice(0, itemBudget);
      sections.push(s); used += sep + s.length;
      continue;
    }
    const file = normalizePath(rawPath, cwd);
    const { start, limit, key, label } = normalizeRange(item.offset, item.limit);
    const header = `=== ${rawPath}${label} ===`;
    const sig = stat ? await stat(file) : null;
    throwIfAborted(signal);
    const prev = tracker?.check(file, key, sig);
    if (prev) {
      const sec = `${header}\n${unchangedMessage(rawPath, label, prev.turn)}`;
      if (sec.length <= remaining) { sections.push(sec); used += sep + sec.length; continue; }
    }
    let res;
    try {
      if (readRange) {
        res = await readRange(file, { start, limit, maxChars: itemBudget, signal });
      } else if (readFile) {
        const text = String(await readFile(file, { signal }));
        const allLines = text.length ? text.split(/\r?\n/) : [];
        if (allLines.length && text.endsWith('\n')) allLines.pop();
        const fromIdx = start - 1;
        const toIdx = limit != null ? Math.min(allLines.length, fromIdx + limit) : allLines.length;
        res = { lines: allLines.slice(fromIdx, toIdx), hasMore: false, totalLines: allLines.length, sig };
      } else {
        throw new Error('no file reader configured');
      }
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      tracker?.invalidate(file);
      const sec = `${header}\n[error: ${err?.message || String(err)}]`.slice(0, itemBudget);
      sections.push(sec); used += sep + sec.length;
      continue;
    }
    throwIfAborted(signal);
    const slice = Array.isArray(res?.lines) ? res.lines : [];
    const hasMore = Boolean(res?.hasMore);
    const totalLines = Number.isInteger(res?.totalLines) ? res.totalLines : null;
    const scanLimited = Boolean(res?.scanLimited);
    const outLines = [header];
    let len = header.length;
    let truncatedAt = null;
    const suffixReserve = 64;
    if (scanLimited) {
      const note = `[… scan limit reached at line ${res.scannedLines ?? 0} before offset ${start}; inspect with bash]`;
      if (len + 1 + note.length <= itemBudget) outLines.push(note);
    } else {
      for (let j = 0; j < slice.length; j++) {
        const lineNo = start + j;
        const formatted = `${lineNo}\t${slice[j]}`;
        const need = 1 + formatted.length;
        const more = j + 1 < slice.length || hasMore;
        if (len + need + (more ? suffixReserve : 0) > itemBudget) {
          truncatedAt = lineNo;
          break;
        }
        outLines.push(formatted);
        len += need;
      }
      if (truncatedAt == null && hasMore) truncatedAt = start + slice.length;
      if (truncatedAt != null) {
        const ofTotal = totalLines != null ? ` of ${totalLines}` : '';
        const note = `[… truncated at line ${truncatedAt}${ofTotal}; use offset/limit]`;
        if (len + 1 + note.length <= itemBudget) outLines.push(note);
      } else if (!slice.length) {
        const emptyNote = totalLines === 0 ? '[empty file]'
          : totalLines != null && start - 1 >= totalLines ? `[end of file (${totalLines} lines)]`
            : '[end of file]';
        if (len + 1 + emptyNote.length <= itemBudget) outLines.push(emptyNote);
      }
    }
    const rawSec = outLines.join('\n');
    const sec = rawSec.slice(0, itemBudget);
    sections.push(sec);
    used += sep + sec.length;
    const effectiveSig = res?.sig ?? sig;
    if (truncatedAt == null && !scanLimited && rawSec.length <= itemBudget && effectiveSig != null) {
      staged.push({ file, key, turn, sig: effectiveSig });
    }
  }
  throwIfAborted(signal);
  const joined = sections.join('\n\n');
  if (joined.length <= maxChars) {
    for (const r of staged) tracker?.record(r.file, r.key, r.turn, r.sig);
    return joined;
  }
  return joined.slice(0, maxChars);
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
