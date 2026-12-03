import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SESSION_ROOTS, sessionFilesIn } from './sessions.mjs';
import { createSerialReadTracker } from './pi/worker.mjs';

/*
 * Self-improvement loop, part A (PRD "Self-improvement loop"): the data layer. When an agent ends, its raw vendor
 * transcript is kept (`~/.hauptling/transcripts/<agent>/`), parsed into one normalized shape (`Transcript`, below),
 * measured (table `agent_metrics`) and run through the transcript lints (`transcript-lints/*.mjs`, table `lint_hits`).
 * Parts B (judge, proposals) and C (dashboard) read these:
 *   - `loadTranscript(dir, vendor)` → Transcript;  `transcriptRow(db, agent)` → where it is kept, `.pinned`
 *   - `pinTranscript(db, agent, on)`: B pins transcripts an open proposal cites (pruning skips them)
 *   - `agent_metrics` rows (`METRICS` names the numeric columns), `flagged` = a lint hit or an outlier
 *   - `lintHits(db, agent)`, `stats(db, filter)`, `show(db, agent)`
 * Nothing here costs model tokens. Pure functions take text or rows; the fs/db ones say so.
 */

/** Kept transcripts are deleted after this many days unless pinned. */
export const KEEP_DAYS = 30;
/** Outlier rule: above the p90 of the last `history` agents of the same role and model, when there are at least `min`. */
export const OUTLIER = { history: 50, min: 10, quantile: 0.9 };
/** The Hauptling repo's transcript lints. */
export const LINTS_DIR = fileURLToPath(new URL('../transcript-lints/', import.meta.url));

/**
 * Numeric columns of `agent_metrics`, one per measure. Token counts follow src/usage.mjs: `tokens_in` includes the
 * cached ones. `turns`: model requests; `ctx_avg`/`ctx_max`: input tokens
 * per turn, cache reads included; `parallel_share`: of the turns with tool calls, those with more than one; `big_outputs`:
 * tool results over BIG_OUTPUT chars. `test_runs`: test commands in its transcript; `test_rounds`: its `hauptling test request` jobs.
 */
export const METRICS = ['duration_s', 'tokens_in', 'tokens_out', 'tokens_cached', 'cost_usd', 'points_5h', 'points_week',
  'tool_calls', 'tool_errors', 'repeated_reads', 'repeated_commands', 'test_runs', 'test_rounds', 'gate_failures',
  'ci_failures', 'review_rounds', 'mail_in', 'mail_out', 'turns', 'ctx_avg', 'ctx_max', 'parallel_share', 'big_outputs'];
/** The measures compared with the group's history for the outlier flag (counts and sizes where more is worse). */
export const OUTLIER_METRICS = ['duration_s', 'tokens_in', 'tokens_out', 'cost_usd', 'tool_calls', 'repeated_reads', 'repeated_commands', 'test_runs', 'turns', 'ctx_avg'];
/** The METRICS that came with per-turn measuring (`backfillTurns` fills them for agents measured before). */
export const TURN_METRICS = ['turns', 'ctx_avg', 'ctx_max', 'parallel_share', 'big_outputs'];
/** A tool result longer than this (chars) counts as a big output. */
export const BIG_OUTPUT = 10000;

// ---------- the normalized transcript ----------

/**
 * @typedef {object} Message
 * @property {number} i          order among messages and tool calls together
 * @property {string|null} at    ISO time
 * @property {'user'|'assistant'} role
 * @property {string} text
 *
 * @typedef {object} ToolCall
 * @property {number} i
 * @property {string|null} at
 * @property {string|null} id     the vendor's call id
 * @property {string} name        as the vendor named it (Read, Bash, shell, exec_command, apply_patch, mcp__x__y, …)
 * @property {'read'|'edit'|'write'|'shell'|'search'|'agent'|'web'|'todo'|'mcp'|'other'} kind
 * @property {object} args        its input, long strings cut to 1000 chars
 * @property {string|null} command   shell kind: the command line
 * @property {{path: string, whole: boolean}|null} read   a file read (Read, or `cat`/`sed -n`/`head`/`tail` in a shell); whole: all of it
 * @property {string[]|null} edits   files it changed (relative to the session's cwd); [] = an edit to unknown files; null = no edit
 * @property {string} result      its output, cut to 400 chars
 * @property {number} resultChars its output's full length
 * @property {boolean} error      the vendor marked it failed (or a non-zero exit code)
 * @property {number|null} turn   index into `turns` of the model request that made it (null: unknown)
 *
 * @typedef {object} Turn   one model request
 * @property {string|null} id     Claude: the message id
 * @property {string|null} at     ISO time (Claude: its first line; Codex: its token_count event)
 * @property {number|null} ctx    input tokens, cache reads included
 *
 * @typedef {object} Transcript
 * @property {'claude'|'codex'|'local'} vendor   local: a pi session (PRD "Local models" phase 2)
 * @property {string|null} sessionId   the first session's id (several files: several sessions, merged in time order)
 * @property {string|null} model
 * @property {string|null} cwd
 * @property {string|null} start       first timestamp
 * @property {string|null} end         last timestamp
 * @property {Message[]} messages      user and assistant text (meta and injected context left out)
 * @property {ToolCall[]} tools
 * @property {Turn[]} turns          in order; Codex: only those a token_count event closed
 * @property {{in: number, out: number, cached: number}|null} usage   token totals, when the transcript has them
 */

const RESULT_MAX = 400;
const ARG_MAX = 1000;
const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const clipArgs = (v, depth = 0) => {
  if (typeof v === 'string') return cut(v, ARG_MAX);
  if (Array.isArray(v)) return depth > 4 ? '[…]' : v.slice(0, 50).map(x => clipArgs(x, depth + 1));
  if (v && typeof v === 'object') return depth > 4 ? '{…}' : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipArgs(x, depth + 1)]));
  return v ?? null;
};
const empty = (vendor) => ({ vendor, sessionId: null, model: null, cwd: null, start: null, end: null, messages: [], tools: [], turns: [], usage: null });
const jsonLines = (text) => String(text || '').split('\n').flatMap((l) => { if (!l.trim()) return []; try { const j = JSON.parse(l); return j && typeof j === 'object' ? [j] : []; } catch { return []; } });
const stamp = (t, at) => {
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return null;
  if (!t.start || at < t.start) t.start = at;
  if (!t.end || at > t.end) t.end = at;
  return at;
};

const CLAUDE_KINDS = { Read: 'read', Edit: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit', Write: 'write', Bash: 'shell', BashOutput: 'shell', Grep: 'search', Glob: 'search', LS: 'search', Task: 'agent', Agent: 'agent', WebFetch: 'web', WebSearch: 'web', TodoWrite: 'todo' };
const PI_KINDS = { read: 'read', bash: 'shell', edit: 'edit', write: 'write', grep: 'search', find: 'search', ls: 'search' };
const CODEX_KINDS = { shell: 'shell', exec_command: 'shell', local_shell: 'shell', local_shell_call: 'shell', write_stdin: 'shell', apply_patch: 'edit', update_plan: 'todo', view_image: 'read', web_search: 'web' };
/** A tool name → its kind (MCP tools: `mcp__server__tool` or `server.tool`-style names are 'mcp'). */
export function toolKind(vendor, name) {
  const n = String(name || '');
  if (/^mcp__/.test(n)) return 'mcp';
  const k = (vendor === 'codex' ? CODEX_KINDS : vendor === 'local' ? PI_KINDS : CLAUDE_KINDS)[n];
  if (k) return k;
  return /__|\./.test(n) ? 'mcp' : 'other';
}

const relPath = (p, cwd) => {
  const s = String(p || '').trim().replace(/^['"]|['"]$/g, '');
  if (!s) return null;
  const base = cwd ? `${String(cwd).replace(/\/+$/, '')}/` : null;
  return (base && s.startsWith(base) ? s.slice(base.length) : s).replace(/^\.\//, '');
};
const ARG = String.raw`('[^']*'|"[^"]*"|[^\s|;&<>]+)`;
/** A shell command that reads one file: `cat F` (whole), `sed -n 'a,bp' F`, `head`/`tail`/`nl … F` (part). */
export function shellRead(command, cwd = null) {
  const c = String(command || '').replace(/^\s*cd\s+\S+\s*&&\s*/, '').trim();
  let m = new RegExp(String.raw`^cat\s+(?:-\w+\s+)*${ARG}\s*$`).exec(c);
  if (m) return { path: relPath(m[1], cwd), whole: true };
  m = new RegExp(String.raw`^cat\s+(?:-\w+\s+)*${ARG}\s*\|`).exec(c)
    || new RegExp(String.raw`^sed\s+-n\s+(?:'[^']*'|"[^"]*"|\S+)\s+${ARG}`).exec(c)
    || new RegExp(String.raw`^(?:head|tail|nl)(?:\s+-+\w+(?:[ =]\d+)?)*\s+${ARG}`).exec(c);
  return m ? { path: relPath(m[1], cwd), whole: false } : null;
}
/** Files a patch (apply_patch format) touches. */
export const patchFiles = (patch, cwd = null) => [...String(patch || '').matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(m => relPath(m[1], cwd));
/** A shell command that changes files: apply_patch, `sed -i`, `git apply`/`checkout --`/`restore`, or a heredoc into a file. */
export function shellEdits(command, cwd = null) {
  const c = String(command || '');
  if (/\bapply_patch\b/.test(c)) return patchFiles(c, cwd);
  const sed = new RegExp(String.raw`\bsed\s+-i\S*\s+(?:-e\s+)?(?:'[^']*'|"[^"]*"|\S+)\s+${ARG}`).exec(c);
  if (sed) return [relPath(sed[1], cwd)];
  if (/\bgit\s+(?:apply|restore|checkout\s+--)\b/.test(c)) return [];
  const heredoc = new RegExp(String.raw`\bcat\s*>>?\s*${ARG}\s*<<`).exec(c) || new RegExp(String.raw`\bcat\s*<<-?\s*'?\w+'?\s*>>?\s*${ARG}`).exec(c);
  if (heredoc) return [relPath(heredoc[1], cwd)];
  return null;
}
/** A command that runs tests (a local test runner or `hauptling test request`). */
export const isTestCommand = (command) => /\b(?:npm\s+(?:run\s+)?test|npx\s+(?:jest|vitest|mocha)|node\s+--test|pytest|python3?\s+-m\s+(?:pytest|unittest)|cargo\s+(?:test|nextest)|go\s+test|jest|vitest|mocha|make\s+(?:test|check)|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|hauptling\s+test\s+request|uv\s+run\s+pytest)\b/.test(String(command || ''));

/** Fills a tool call's derived fields (command, read, edits) from its args. */
function derive(t, call) {
  const a = call.args || {};
  const cwd = t.cwd;
  if (call.kind === 'shell') {
    const cmd = Array.isArray(a.command) ? (a.command.length >= 3 && /^(?:ba)?sh$|\/(?:ba)?sh$/.test(a.command[0]) && /^-l?c$/.test(a.command[1]) ? a.command.slice(2).join(' ') : a.command.join(' '))
      : typeof a.command === 'string' ? a.command : typeof a.cmd === 'string' ? a.cmd : null;
    call.command = cmd;
    call.read = cmd ? shellRead(cmd, cwd) : null;
    call.edits = cmd ? shellEdits(cmd, cwd) : null;
  } else if (call.kind === 'read') {
    const p = a.file_path ?? a.path ?? a.notebook_path;
    call.read = p ? { path: relPath(p, cwd), whole: a.offset == null && a.limit == null && a.pages == null } : null;
  } else if (t.vendor === 'local' && call.name === 'read_many' && Array.isArray(a.reads)) {
    call.readPaths = a.reads.map(r => relPath(r?.path, cwd)).filter(Boolean);
  } else if (call.kind === 'edit' || call.kind === 'write') {
    const p = a.file_path ?? a.path ?? a.notebook_path;
    call.edits = p ? [relPath(p, cwd)] : patchFiles(a.input ?? a.patch ?? '', cwd);
  }
  return call;
}
const newCall = (t, seq, at, id, name, args) => derive(t, { i: seq, at, id: id ?? null, name: String(name || 'unknown'), kind: toolKind(t.vendor, name), args: clipArgs(args ?? {}), command: null, read: null, edits: null, result: '', resultChars: 0, error: false, turn: null });
const setResult = (call, text, error) => { const s = String(text ?? ''); call.result = cut(s, RESULT_MAX); call.resultChars = s.length; call.error = Boolean(error); };

const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content)
  ? content.map(c => (typeof c === 'string' ? c : c?.type === 'text' || c?.type === 'input_text' || c?.type === 'output_text' ? c.text || '' : '')).filter(Boolean).join('\n') : '');

/** A Claude Code session file (`projects/<cwd>/<id>.jsonl`) → Transcript. Sidechain (subagent) entries are left out. */
export function parseClaude(text) {
  const t = empty('claude');
  const pending = new Map();
  const usage = new Map(); // message id → usage (one assistant message is split over several lines, each with it)
  const turns = new Map(); // message id → index in t.turns
  const ctxOf = (u) => ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].reduce((s, k) => s + (Number.isFinite(u[k]) ? u[k] : 0), 0);
  let seq = 0;
  for (const j of jsonLines(text)) {
    if (j.isSidechain) continue;
    const at = stamp(t, j.timestamp);
    if (!t.sessionId && typeof j.sessionId === 'string') t.sessionId = j.sessionId;
    if (!t.cwd && typeof j.cwd === 'string') t.cwd = j.cwd;
    const m = j.message;
    if (!m || typeof m !== 'object') continue;
    if (j.type === 'assistant') {
      if (typeof m.model === 'string' && !m.model.startsWith('<')) t.model = m.model;
      if (m.usage && typeof m.usage === 'object') usage.set(m.id || `line${seq}`, m.usage);
      let turn = null;
      if (!String(m.model || '').startsWith('<')) { // `<synthetic>`: written by the CLI, no model request
        const key = m.id || `line${seq}:${t.turns.length}`;
        if (!turns.has(key)) { turns.set(key, t.turns.length); t.turns.push({ id: m.id || null, at, ctx: null }); }
        turn = turns.get(key);
        if (m.usage && typeof m.usage === 'object') t.turns[turn].ctx = ctxOf(m.usage) || null;
      }
      for (const c of Array.isArray(m.content) ? m.content : [{ type: 'text', text: textOf(m.content) }]) {
        if (c?.type === 'text' && c.text?.trim()) t.messages.push({ i: seq++, at, role: 'assistant', text: c.text });
        else if (c?.type === 'tool_use') { const call = newCall(t, seq++, at, c.id, c.name, c.input); call.turn = turn; t.tools.push(call); if (c.id) pending.set(c.id, call); }
      }
    } else if (j.type === 'user') {
      if (typeof m.content === 'string') { if (!j.isMeta && m.content.trim()) t.messages.push({ i: seq++, at, role: 'user', text: m.content }); continue; }
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c?.type === 'tool_result') { const call = pending.get(c.tool_use_id); if (call) setResult(call, textOf(c.content), c.is_error); }
        else if (c?.type === 'text' && !j.isMeta && c.text?.trim()) t.messages.push({ i: seq++, at, role: 'user', text: c.text });
      }
    }
  }
  if (usage.size) {
    const u = { in: 0, out: 0, cached: 0 };
    for (const x of usage.values()) {
      const n = (k) => (Number.isFinite(x[k]) ? x[k] : 0);
      u.in += n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens');
      u.cached += n('cache_read_input_tokens');
      u.out += n('output_tokens');
    }
    t.usage = u;
  }
  return t;
}

const INJECTED = /^\s*(?:<environment_context>|<user_instructions>|<permissions instructions>|# AGENTS\.md instructions)/;
/** A Codex call output: a JSON string `{output, metadata: {exit_code}}`, an object, or plain text ("Exit code: N"). */
function codexOutput(out) {
  let o = out;
  if (typeof o === 'string') { try { const j = JSON.parse(o); if (j && typeof j === 'object') o = j; } catch {} }
  if (o && typeof o === 'object') {
    const text = typeof o.output === 'string' ? o.output : typeof o.content === 'string' ? o.content : textOf(o.content) || JSON.stringify(o);
    const exit = o.metadata?.exit_code ?? o.exit_code;
    return { text, error: o.success === false || (Number.isFinite(exit) && exit !== 0) };
  }
  const text = String(o ?? '');
  const m = /^(?:Exit code:|Process exited with code)\s*(-?\d+)/m.exec(text);
  return { text, error: Boolean(m && Number(m[1]) !== 0) };
}

/** A Codex rollout file (`sessions/…/rollout-*.jsonl`) → Transcript. */
export function parseCodex(text) {
  const t = empty('codex');
  const pending = new Map();
  let seq = 0;
  let open = []; // tool calls since the last model request ended
  let seen = null, seenIn = 0; // the last token_count's totals
  for (const j of jsonLines(text)) {
    const at = stamp(t, j.timestamp);
    const p = j.payload && typeof j.payload === 'object' ? j.payload : {};
    if (j.type === 'session_meta') { t.sessionId ||= typeof p.id === 'string' ? p.id : null; t.cwd ||= typeof p.cwd === 'string' ? p.cwd : null; continue; }
    if (j.type === 'turn_context') { if (typeof p.model === 'string') t.model = p.model; t.cwd ||= typeof p.cwd === 'string' ? p.cwd : null; continue; }
    if (j.type === 'event_msg') {
      const u = p.type === 'token_count' ? p.info?.total_token_usage : null;
      if (u) {
        t.usage = { in: Number(u.input_tokens) || 0, out: Number(u.output_tokens) || 0, cached: Number(u.cached_input_tokens) || 0 };
        const totals = JSON.stringify(u);
        if (totals !== seen) { // unchanged totals: the same request reported again (rate limits)
          const last = p.info.last_token_usage?.input_tokens;
          const ctx = Number.isFinite(last) ? last : t.usage.in - seenIn;
          for (const c of open) c.turn = t.turns.length;
          t.turns.push({ id: null, at, ctx: ctx > 0 ? ctx : null });
          open = []; seen = totals; seenIn = t.usage.in;
        }
      }
      continue;
    }
    if (j.type !== 'response_item') continue;
    if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
      const s = textOf(p.content);
      if (s.trim() && !(p.role === 'user' && INJECTED.test(s))) t.messages.push({ i: seq++, at, role: p.role, text: s });
    } else if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
      let args;
      if (p.type === 'function_call') { try { args = JSON.parse(p.arguments || '{}'); } catch { args = { raw: String(p.arguments || '') }; } }
      else if (p.type === 'custom_tool_call') args = { input: p.input ?? '' };
      else args = { command: p.action?.command ?? [] };
      const name = p.type === 'local_shell_call' ? 'local_shell_call' : p.name;
      if (name === 'apply_patch' && typeof args.input !== 'string' && typeof args.patch === 'string') args.input = args.patch;
      const call = newCall(t, seq++, at, p.call_id ?? p.id, name, args);
      if (call.kind === 'edit' && !call.edits?.length) call.edits = patchFiles(args.input ?? '', t.cwd);
      t.tools.push(call);
      open.push(call);
      if (call.id) pending.set(call.id, call);
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output' || p.type === 'local_shell_call_output') {
      const call = pending.get(p.call_id);
      if (call) { const o = codexOutput(p.output); setResult(call, o.text, o.error); }
    }
  }
  return t;
}

/**
 * A pi session file (`<time>_<id>.jsonl`: a `session` header, then entries) → Transcript. Every entry in file order
 * (a worker's session has one branch). Left out: Hauptling's injected messages (`custom_message`) and the mail the
 * extension appends to a tool result (`<hauptling>` blocks, src/pi/hauptling.mjs). A turn is an assistant message.
 */
export function parsePi(text) {
  const t = empty('local');
  const pending = new Map();
  const u = { in: 0, out: 0, cached: 0 };
  let seq = 0, any = false;
  const n = (x, k) => (Number.isFinite(x?.[k]) ? x[k] : 0);
  const own = (content) => (Array.isArray(content) ? content.filter(c => !(c?.type === 'text' && /^\s*<hauptling>/.test(c.text || ''))) : content);
  for (const j of jsonLines(text)) {
    const at = stamp(t, j.timestamp);
    if (j.type === 'session') { t.sessionId ||= typeof j.id === 'string' ? j.id : null; t.cwd ||= typeof j.cwd === 'string' ? j.cwd : null; continue; }
    if (j.type === 'model_change' && typeof j.modelId === 'string') { t.model = j.modelId; continue; }
    const m = j.type === 'message' ? j.message : null;
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'assistant') {
      if (typeof m.model === 'string') t.model = m.model;
      const usage = m.usage && typeof m.usage === 'object' ? m.usage : null;
      if (usage) { any = true; u.in += n(usage, 'input') + n(usage, 'cacheRead') + n(usage, 'cacheWrite'); u.cached += n(usage, 'cacheRead'); u.out += n(usage, 'output'); }
      const ctx = usage ? n(usage, 'input') + n(usage, 'cacheRead') + n(usage, 'cacheWrite') : 0;
      const turn = t.turns.push({ id: typeof j.id === 'string' ? j.id : null, at, ctx: ctx || null }) - 1;
      for (const c of Array.isArray(m.content) ? m.content : [{ type: 'text', text: textOf(m.content) }]) {
        if (c?.type === 'text' && c.text?.trim()) t.messages.push({ i: seq++, at, role: 'assistant', text: c.text });
        else if (c?.type === 'toolCall') { const call = newCall(t, seq++, at, c.id, c.name, c.arguments); call.turn = turn; t.tools.push(call); if (c.id) pending.set(c.id, call); }
      }
    } else if (m.role === 'user') {
      const s = textOf(m.content);
      if (s.trim()) t.messages.push({ i: seq++, at, role: 'user', text: s });
    } else if (m.role === 'toolResult') {
      const call = pending.get(m.toolCallId);
      // A shell command that exits 1 with no output (grep found nothing) is not a failure: pi marks it isError.
      const text = textOf(own(m.content));
      const quiet = call?.kind === 'shell' && /^\s*\(no output\)(\s*Command exited with code 1)?\s*$/.test(text);
      if (call) setResult(call, text, m.isError && !quiet);
    }
  }
  if (any) t.usage = u;
  return t;
}

export const parseTranscript = (vendor, text) => (vendor === 'codex' ? parseCodex(text) : vendor === 'local' ? parsePi(text) : parseClaude(text));

/** Several transcripts of one agent (a delegator's sessions) as one, in time order. */
export function mergeTranscripts(vendor, list) {
  const parts = list.filter(Boolean);
  if (parts.length === 1) return parts[0];
  const t = empty(vendor);
  const all = [];
  const ids = new Map(); // turn id → index (a resumed session can repeat the earlier one's messages)
  for (const p of [...parts].sort((a, b) => ((a.start || '') < (b.start || '') ? -1 : (a.start || '') > (b.start || '') ? 1 : 0))) {
    const at = (p.turns || []).map((u) => {
      if (u.id && ids.has(u.id)) return ids.get(u.id);
      if (u.id) ids.set(u.id, t.turns.length);
      return t.turns.push({ ...u }) - 1;
    });
    t.sessionId ||= p.sessionId; t.cwd ||= p.cwd; t.model = p.model || t.model;
    if (p.start) stamp(t, p.start);
    if (p.end) stamp(t, p.end);
    for (const m of p.messages) all.push({ ...m, _t: p.start || '', _m: true });
    for (const c of p.tools) all.push({ ...c, turn: c.turn == null ? null : at[c.turn], _t: p.start || '' });
    if (p.usage) t.usage = { in: (t.usage?.in || 0) + p.usage.in, out: (t.usage?.out || 0) + p.usage.out, cached: (t.usage?.cached || 0) + p.usage.cached };
  }
  all.sort((a, b) => (a._t < b._t ? -1 : a._t > b._t ? 1 : a.i - b.i));
  all.forEach((x, i) => { const m = x._m; delete x._t; delete x._m; x.i = i; (m ? t.messages : t.tools).push(x); });
  return t;
}

// ---------- keeping transcripts (fs) ----------

/** Regular files under `dir`, relative to it (symlinks skipped). */
function listFiles(dir, base = dir, out = []) {
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) listFiles(p, base, out);
    else if (e.isFile()) out.push(relative(base, p));
  }
  return out;
}

/** Where a slot dir (or a parked agent's saved `files/`) keeps a vendor's sessions: [{dir, prefix}]. */
export const slotSources = (root, vendor) => (SESSION_ROOTS[vendor] || []).map(r => ({ dir: join(root, r), prefix: r }));
/** The host's own session dirs (a delegator's CLI): Claude `$CLAUDE_CONFIG_DIR/projects`, Codex `$CODEX_HOME/sessions`. */
export function hostSources(vendor, env = process.env, home = homedir()) {
  if (vendor === 'claude') return [{ dir: join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects'), prefix: 'claude/projects' }];
  if (vendor === 'codex') return [{ dir: join(env.CODEX_HOME || join(home, '.codex'), 'sessions'), prefix: 'codex/sessions' }];
  return [];
}

/**
 * Copies the transcript files of `sessionIds` (the src/sessions.mjs allowlist) from `sources` ([{dir, prefix}]) into
 * `dest`, at `<prefix>/<path in dir>`. Where several sources (or an earlier copy in `dest`) hold the same file, the
 * newest wins, so copying again never replaces a parked agent's saved session with an older one left in its slot.
 * Returns { files (dest-relative, all kept ones), bytes, copied }.
 */
export function copyTranscript({ sources, dest, vendor, sessionIds }) {
  const pick = new Map();
  const consider = (rel, from) => {
    let st;
    try { st = statSync(from); } catch { return; }
    const cur = pick.get(rel);
    if (!cur || st.mtimeMs > cur.mtime || (st.mtimeMs === cur.mtime && st.size > cur.size)) pick.set(rel, { from, mtime: st.mtimeMs, size: st.size });
  };
  for (const s of sources || []) {
    if (!s?.dir || !existsSync(s.dir) || lstatSync(s.dir).isSymbolicLink()) continue;
    for (const sid of sessionIds || []) for (const r of sessionFilesIn(s.dir, vendor, sid)) consider(join(s.prefix, r), join(s.dir, r));
  }
  let copied = 0;
  for (const [rel, src] of pick) {
    const to = join(dest, rel);
    let have = null;
    try { have = statSync(to); } catch {}
    // Copies keep their mtime, give or take the filesystem's precision.
    if (have && (have.mtimeMs > src.mtime + 2 || (Math.abs(have.mtimeMs - src.mtime) <= 2 && have.size >= src.size))) continue;
    mkdirSync(dirname(to), { recursive: true });
    cpSync(src.from, to, { dereference: false, preserveTimestamps: true });
    copied++;
  }
  const files = existsSync(dest) ? listFiles(dest).sort() : [];
  const bytes = files.reduce((n, f) => { try { return n + statSync(join(dest, f)).size; } catch { return n; } }, 0);
  return { files, bytes, copied };
}

/** The main session files in a kept transcript dir (not subagent transcripts or tool-result files). */
export function mainFiles(dir, vendor) {
  return listFiles(dir).sort().filter((f) => {
    const parts = f.split(sep);
    if (!f.endsWith('.jsonl')) return false;
    return vendor === 'claude' ? parts.length === 4 && parts[1] === 'projects' : parts.includes('sessions');
  });
}

/** A kept transcript dir → Transcript (its sessions merged), or null when it holds none. Reads files. */
export function loadTranscript(dir, vendor, { liveFile = null } = {}) {
  if (!['claude', 'codex', 'local'].includes(vendor)) return null;
  const files = dir && existsSync(dir) ? mainFiles(dir, vendor).map(f => join(dir, f)) : [];
  if (liveFile) files.push(liveFile);
  const list = files.flatMap(f => {
    try { return [parseTranscript(vendor, readFileSync(f, 'utf8'))]; }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  });
  if (vendor === 'local') {
    // A session can be present in the slot, in a parked copy, and in the archive.
    const sessions = new Map();
    for (const t of list) {
      const key = t.sessionId || t;
      const previous = sessions.get(key);
      if (!previous || t.turns.length >= previous.turns.length) sessions.set(key, t);
    }
    return sessions.size ? mergeTranscripts(vendor, [...sessions.values()]) : null;
  }
  return list.length ? mergeTranscripts(vendor, list) : null;
}

// ---------- metrics ----------

/** The tool calls of each of a transcript's turns: [ToolCall[]], parallel to `t.turns`. */
export function callsByTurn(t) {
  const out = (t.turns || []).map(() => []);
  for (const c of t.tools) if (c.turn != null) out[c.turn]?.push(c);
  return out;
}

/** Turns through each report, plus work since the last report, and the longest run of serial read turns. */
export function localTurnStats(t, reports) {
  const rounds = [];
  const times = t.turns.map(u => Date.parse(u.at)).filter(Number.isFinite).sort((a, b) => a - b);
  let turn = 0;
  for (const { at } of reports) {
    const start = turn;
    const cutoff = Date.parse(at);
    while (turn < times.length && times[turn] <= cutoff) turn++;
    rounds.push(turn - start);
  }
  if (turn < t.turns.length || !rounds.length) rounds.push(t.turns.length - turn);
  const tracker = createSerialReadTracker({ limit: Infinity });
  let streak = 0;
  for (const calls of callsByTurn(t)) {
    tracker.onTurnEnd(calls.map(c => ({ toolName: c.name, input: c.args })));
    streak = Math.max(streak, tracker.streak);
  }
  return { rounds, streak };
}

export const localReports = (db, id) => db.prepare(
  "SELECT at FROM events WHERE agent = ? AND kind = 'report' ORDER BY at, id"
).all(id);

/** Per-turn measures; all null when the transcript has no usage data (but `big_outputs`, which needs none). */
function turnMetrics(t) {
  const big = t.tools.filter(c => c.resultChars > BIG_OUTPUT).length;
  const ctx = (t.turns || []).map(u => u.ctx).filter(v => v != null);
  if (!ctx.length) return { turns: null, ctx_avg: null, ctx_max: null, parallel_share: null, big_outputs: big };
  const busy = callsByTurn(t).filter(c => c.length);
  return {
    turns: t.turns.length,
    ctx_avg: Math.round(ctx.reduce((s, v) => s + v, 0) / ctx.length),
    ctx_max: ctx.reduce((m, v) => Math.max(m, v), 0),
    parallel_share: busy.length ? Math.round((busy.filter(c => c.length > 1).length / busy.length) * 1000) / 1000 : null,
    big_outputs: big,
  };
}

/**
 * A live session's main transcript among `sources` (as a host's `transcriptSources` gives them): the newest file of
 * `sessionId`, subagent transcripts left out. null when there is none.
 * @param {{sources: {dir: string}[], vendor: string, sessionId: string}} opts
 */
export function liveTranscriptFile({ sources, vendor, sessionId }) {
  let best = null;
  for (const s of sources || []) {
    if (!s?.dir || !existsSync(s.dir)) continue;
    for (const rel of sessionFilesIn(s.dir, vendor, sessionId)) {
      if (vendor === 'claude' && !rel.endsWith(`${sessionId}.jsonl`)) continue;
      if (vendor === 'claude' && rel.split(/[\\/]/).length !== 2) continue;
      const p = join(s.dir, rel);
      let m;
      try { m = statSync(p).mtimeMs; } catch { continue; }
      if (!best || m > best.m) best = { p, m };
    }
  }
  return best?.p ?? null;
}

/**
 * The assistant turns (model requests) of a session so far; works on a transcript still being written (a partial last
 * line is skipped). Claude: distinct assistant messages, subagents' left out. Codex: requests closed by a token_count
 * event, so one in progress isn't counted yet.
 * @param {string|Transcript} source   a session .jsonl file (Claude, Codex or pi, told apart by content) or a parsed Transcript
 * @param {{since?: string|number|null}} [opts]   count only turns at or after this ISO time or epoch ms (Claude: when the
 *   turn's first line was written; Codex: when it ended)
 * @returns {number|null}   null when the file can't be read
 */
export function turnCount(source, { since = null } = {}) {
  let t = source;
  if (typeof source === 'string') {
    let text;
    try { text = readFileSync(source, 'utf8'); } catch { return null; }
    const first = jsonLines(text.slice(0, text.indexOf('\n') + 1 || text.length));
    const codex = first.some(j => j.payload && /^(?:session_meta|turn_context|event_msg|response_item)$/.test(j.type));
    const pi = first.some(j => j.type === 'session' && Number.isFinite(j.version));
    t = parseTranscript(codex ? 'codex' : pi ? 'local' : 'claude', text);
  }
  if (!t) return null;
  if (since == null) return t.turns.length;
  const from = typeof since === 'number' ? since : Date.parse(since);
  return t.turns.filter(u => Date.parse(u.at) >= from).length;
}

/**
 * Measures from a transcript alone: tool calls by kind, errors, re-reads (a file read again with no edit to it in
 * between), repeated commands (the same command line again with no edit anywhere in between), test commands, duration.
 */
export function transcriptMetrics(t) {
  const tools = {}; // kind → { calls, errors }
  let errors = 0, rereads = 0, repeats = 0, tests = 0;
  const readSince = new Set(); // files read since their last edit
  const ranSince = new Set(); // commands run since the last edit
  for (const c of t.tools) {
    const k = tools[c.kind] ||= { calls: 0, errors: 0 };
    k.calls++;
    if (c.error) { errors++; k.errors++; }
    if (c.edits) {
      ranSince.clear();
      if (!c.edits.length) readSince.clear();
      for (const p of c.edits) readSince.delete(p);
    }
    for (const p of c.readPaths ?? (c.read?.path ? [c.read.path] : [])) {
      if (readSince.has(p)) rereads++;
      readSince.add(p);
    }
    if (c.command && !c.edits) {
      const key = c.command.replace(/\s+/g, ' ').trim();
      if (ranSince.has(key)) repeats++;
      ranSince.add(key);
    }
    if (c.command && isTestCommand(c.command)) tests++;
  }
  const span = t.start && t.end ? Math.round((Date.parse(t.end) - Date.parse(t.start)) / 1000) : null;
  return {
    tool_calls: t.tools.length, tool_errors: errors, tools, repeated_reads: rereads, repeated_commands: repeats, test_runs: tests,
    duration_s: span,
    ...turnMetrics(t),
    ...(t.usage ? { tokens_in: t.usage.in, tokens_out: t.usage.out, tokens_cached: t.usage.cached } : {}),
  };
}

const parse = (s, fallback = null) => { try { return s == null ? fallback : JSON.parse(s); } catch { return fallback; } };
const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** What the store knows about an agent's run: tests, gate and CI failures, review rounds, mail (db reads). */
export function agentFacts(db, a, identities = [a.id]) {
  const one = (sql, ...args) => db.prepare(sql).get(...args)?.n ?? 0;
  const ids = identities.filter(Boolean);
  const inList = ids.map(() => '?').join(',') || "''";
  let fixWakes = [];
  try {
    fixWakes = db.prepare("SELECT at, data FROM events WHERE agent = ? AND kind IN ('unparked', 'woken') AND data IS NOT NULL ORDER BY id").all(a.id)
      .map(r => { const d = parse(r.data, null); return d?.mode ? { at: r.at, ...d } : null; }).filter(Boolean);
  } catch {}
  return {
    test_rounds: one("SELECT COUNT(*) n FROM tests WHERE agent = ? AND purpose = 'agent'", a.id),
    gate_failures: one("SELECT COUNT(*) n FROM events WHERE agent = ? AND kind = 'gate-failed'", a.id),
    ci_failures: one("SELECT COUNT(*) n FROM mail WHERE recipient = ? AND sender = 'hauptling' AND text LIKE 'CI failed on %'", a.id),
    review_rounds: n(a.review_round) ?? 0,
    mail_in: one(`SELECT COUNT(*) n FROM mail WHERE recipient IN (${inList})`, ...ids),
    mail_out: one(`SELECT COUNT(*) n FROM mail WHERE sender IN (${inList})`, ...ids),
    fix_wakes: JSON.stringify(fixWakes),
  };
}

/** The p-quantile of numbers, nearest rank. */
export function quantile(values, q) {
  const v = values.filter(x => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  return v.length ? v[Math.max(0, Math.ceil(q * v.length) - 1)] : null;
}

/**
 * Outliers (PRD "Self-improvement loop"): each OUTLIER_METRICS value above the p90 of the last 50 agents of the same
 * role and model that ended before it, when there are at least 10 of them. [{metric, value, p90}].
 */
export function outliers(row, history, rule = OUTLIER) {
  if (history.length < rule.min) return [];
  const out = [];
  for (const m of OUTLIER_METRICS) {
    const v = n(row[m]);
    if (v == null || v <= 0) continue;
    const past = history.map(h => n(h[m])).filter(x => x != null);
    if (past.length < rule.min) continue;
    const p = quantile(past, rule.quantile);
    if (p != null && v > p) out.push({ metric: m, value: v, p90: p });
  }
  return out;
}

// ---------- transcript lints ----------

/**
 * @typedef {object} Lint   a `transcript-lints/<id>.mjs` default export
 * @property {string} id
 * @property {string|string[]} [role]   only agents of this role (impl, test, review, plan, delegator, …)
 * @property {string} description
 * @property {(t: Transcript) => {at: string|null, note: string}[]} detect
 */
const lintCache = new Map();
/** The lints in `dir` (default: the Hauptling repo's), sorted by file name; a broken one is skipped with `log`. */
export async function loadLints(dir = LINTS_DIR, log = () => {}) {
  if (lintCache.has(dir)) return lintCache.get(dir);
  const out = [];
  let names = [];
  try { names = readdirSync(dir).filter(f => f.endsWith('.mjs')).sort(); } catch {}
  for (const f of names) {
    try {
      const l = (await import(pathToFileURL(join(dir, f)).href)).default;
      if (!l || typeof l.id !== 'string' || typeof l.detect !== 'function') throw new Error('needs a default export {id, description, detect}');
      out.push(l);
    } catch (e) { log(`transcript lint ${f}: ${e.message}`); }
  }
  lintCache.set(dir, out);
  return out;
}

const roleMatch = (l, role) => !l.role || (Array.isArray(l.role) ? l.role.includes(role) : l.role === role);
/** Runs the lints on a transcript: [{lint, at, note}]. A lint that throws is skipped with `log`. */
export function runLints(lints, t, role, log = () => {}) {
  const hits = [];
  for (const l of lints) {
    if (!roleMatch(l, role)) continue;
    try {
      for (const h of l.detect(t) || []) hits.push({ lint: l.id, at: typeof h?.at === 'string' ? h.at : null, note: String(h?.note ?? '').slice(0, 300) });
    } catch (e) { log(`transcript lint ${l.id}: ${e.message}`); }
  }
  return hits;
}

// ---------- the store (db) ----------

export const transcriptRow = (db, agent) => db.prepare('SELECT * FROM transcripts WHERE agent = ?').get(agent) || null;

/** Records (or refreshes) a kept transcript. `pinned` and an earlier `saved_at` survive a refresh. */
export function saveTranscriptRow(db, { agent, kind = 'agent', vendor, sessionIds, files, bytes, at = new Date().toISOString() }) {
  db.prepare(`INSERT INTO transcripts (agent, kind, vendor, session_ids, files, bytes, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (agent) DO UPDATE SET kind = excluded.kind, vendor = excluded.vendor, session_ids = excluded.session_ids,
    files = excluded.files, bytes = excluded.bytes, saved_at = excluded.saved_at, pruned_at = NULL`)
    .run(agent, kind, vendor, JSON.stringify(sessionIds || []), JSON.stringify(files || []), Number(bytes) || 0, at);
}

/** Part B: an open proposal citing this transcript pins it (kept past KEEP_DAYS); closing the last one unpins it. */
export const pinTranscript = (db, agent, on = true) => db.prepare('UPDATE transcripts SET pinned = ? WHERE agent = ?').run(on ? 1 : 0, agent).changes > 0;

/** Deletes kept transcripts older than `days` that aren't pinned (their rows stay, with pruned_at). Returns how many. */
export function pruneTranscripts(db, root, { days = KEEP_DAYS, at = Date.now() } = {}) {
  const before = new Date(at - days * 86400e3).toISOString();
  const rows = db.prepare('SELECT agent FROM transcripts WHERE pinned = 0 AND pruned_at IS NULL AND saved_at < ?').all(before);
  for (const r of rows) {
    rmSync(join(root, safeName(r.agent)), { recursive: true, force: true });
    db.prepare("UPDATE transcripts SET pruned_at = ?, files = '[]', bytes = 0 WHERE agent = ?").run(new Date(at).toISOString(), r.agent);
  }
  return rows.length;
}

/** An agent id as a dir name under the transcripts root. */
export const safeName = (id) => String(id).replace(/[^a-zA-Z0-9_-]/g, '-');

/**
 * Measures an ended agent and stores it: its `agent_metrics` row (replacing an earlier one: a restarted agent is
 * measured again when it ends again), its lint hits, its outlier flags. `a`: { id, kind, role, vendor, model, repo,
 * delegator, state, created_at, usage (JSON), points_5h, points_week, review_round }; `t`: its Transcript or null.
 * Returns the stored row (with `outliers` and `hits` parsed).
 */
export function measure(db, a, t, { lints = [], facts = null, at = new Date().toISOString(), log = () => {} } = {}) {
  const usage = parse(a.usage, {}) || {};
  const tm = t ? transcriptMetrics(t) : { tools: {} };
  const f = facts || agentFacts(db, a);
  const created = Date.parse(a.created_at);
  const row = {
    agent: a.id, kind: a.kind || 'agent', role: a.role || null, vendor: a.vendor || null, model: a.model || null, repo: a.repo || null,
    delegator: a.delegator || null, state: a.escalated ? 'escalated' : a.state || null, ended_at: at, // escalated: a local worker's failure
    duration_s: tm.duration_s ?? (Number.isFinite(created) ? Math.max(0, Math.round((Date.parse(at) - created) / 1000)) : null),
    tokens_in: n(usage.tokens_in) ?? tm.tokens_in ?? null,
    tokens_out: n(usage.tokens_out) ?? tm.tokens_out ?? null,
    tokens_cached: n(usage.cache_read_tokens) ?? tm.tokens_cached ?? null,
    cost_usd: n(usage.cost_usd),
    points_5h: n(a.points_5h), points_week: n(a.points_week),
    tool_calls: t ? tm.tool_calls : null, tool_errors: t ? tm.tool_errors : null,
    repeated_reads: t ? tm.repeated_reads : null, repeated_commands: t ? tm.repeated_commands : null, test_runs: t ? tm.test_runs : null,
    ...Object.fromEntries(TURN_METRICS.map(k => [k, tm[k] ?? null])),
    ...f,
    tools: JSON.stringify(tm.tools || {}),
    has_transcript: t ? 1 : 0,
    local_turn_stats: t && a.vendor === 'local' ? JSON.stringify(localTurnStats(t, localReports(db, a.id))) : null,
  };
  const hits = t ? runLints(lints, t, a.role || a.kind, log) : [];
  const history = db.prepare(`SELECT * FROM agent_metrics WHERE role IS ? AND model IS ? AND agent != ? AND ended_at <= ? ORDER BY ended_at DESC LIMIT ?`)
    .all(row.role, row.model, row.agent, at, OUTLIER.history);
  const out = outliers(row, history);
  row.outliers = JSON.stringify(out);
  row.lint_hits = hits.length;
  row.flagged = hits.length || out.length ? 1 : 0;
  const cols = Object.keys(row);
  db.exec('BEGIN IMMEDIATE'); // (not db.mjs tx: this module stays free of node:sqlite for the CLI and lints)
  try {
    db.prepare(`INSERT OR REPLACE INTO agent_metrics (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(k => row[k]));
    db.prepare('DELETE FROM lint_hits WHERE agent = ?').run(a.id);
    const ins = db.prepare('INSERT INTO lint_hits (agent, lint, at, note, found_at) VALUES (?, ?, ?, ?, ?)');
    for (const h of hits) ins.run(a.id, h.lint, h.at, h.note, at);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { ...row, tools: toolCounts(tm.tools), outliers: out, fix_wakes: parse(row.fix_wakes, []), hits };
}

/**
 * Fills TURN_METRICS of agents measured without them, from their kept transcripts; nothing else of their rows changes.
 * `load(agent, vendor)` → Transcript or null. Returns how many rows were filled.
 */
export function backfillTurns(db, load) {
  const rows = db.prepare('SELECT agent, vendor FROM agent_metrics WHERE has_transcript = 1 AND big_outputs IS NULL').all();
  const set = db.prepare(`UPDATE agent_metrics SET ${TURN_METRICS.map(k => `${k} = ?`).join(', ')} WHERE agent = ?`);
  let filled = 0;
  for (const r of rows) {
    const t = load(r.agent, r.vendor);
    if (!t) continue;
    const m = turnMetrics(t);
    set.run(...TURN_METRICS.map(k => m[k]), r.agent);
    filled++;
  }
  return filled;
}

export const lintHits = (db, agent) => db.prepare('SELECT lint, at, note FROM lint_hits WHERE agent = ? ORDER BY id').all(agent);

/** `agent_metrics.tools` as {kind: {calls, errors}}; rows measured before the errors were kept hold a bare call count. */
export const toolCounts = (v) => Object.fromEntries(Object.entries(v && typeof v === 'object' ? v : {}).map(([k, x]) =>
  [k, typeof x === 'number' ? { calls: x, errors: null } : { calls: Number(x?.calls) || 0, errors: Number.isFinite(x?.errors) ? x.errors : null }]));
/** `improve show` tool line: `read 9 (1 failed), shell 4`; rows without kept errors print the call count only. */
export const toolSummary = (tools) => Object.entries(toolCounts(tools))
  .map(([k, { calls, errors }]) => `${k} ${calls}${errors ? ` (${errors} failed)` : ''}`).join(', ') || 'none';
const readRow = (r) => (r ? { ...r, tools: toolCounts(parse(r.tools, {})), outliers: parse(r.outliers, []), fix_wakes: parse(r.fix_wakes, []) } : null);

/** `improve show`: an agent's metrics, lint hits and kept transcript (null when it was never measured). */
export function show(db, agent) {
  const m = readRow(db.prepare('SELECT * FROM agent_metrics WHERE agent = ?').get(agent));
  const tr = transcriptRow(db, agent);
  if (!m && !tr) return null;
  return { agent, metrics: m, hits: lintHits(db, agent), transcript: tr ? { ...tr, files: parse(tr.files, []), session_ids: parse(tr.session_ids, []) } : null };
}

/**
 * `improve stats`: per role × model, the agents measured, flagged, median of the main metrics and lint hits by lint.
 * filter: { repo, role, since (ISO date or time) }.
 */
export function stats(db, { repo, role, since } = {}) {
  const where = [], args = [];
  if (repo) { where.push('repo = ?'); args.push(repo); }
  if (role) { where.push('role = ?'); args.push(role); }
  if (since) { where.push('ended_at >= ?'); args.push(since); }
  const rows = db.prepare(`SELECT * FROM agent_metrics ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ended_at`).all(...args);
  const groups = new Map();
  for (const r of rows) {
    const k = `${r.role || r.kind}\t${r.model || '?'}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const median = (list, m) => quantile(list.map(r => r[m]), 0.5);
  const sum = (list, m) => list.reduce((s, r) => s + (n(r[m]) || 0), 0);
  const ids = rows.map(r => r.agent);
  const hits = ids.length ? db.prepare(`SELECT lint, COUNT(*) hits, COUNT(DISTINCT agent) agents FROM lint_hits WHERE agent IN (${ids.map(() => '?').join(',')}) GROUP BY lint ORDER BY hits DESC`).all(...ids) : [];
  return {
    agents: rows.length,
    flagged: rows.filter(r => r.flagged).length,
    groups: [...groups].map(([k, list]) => {
      const [g, model] = k.split('\t');
      return {
        role: g, model, agents: list.length, flagged: list.filter(r => r.flagged).length,
        median: Object.fromEntries(['duration_s', 'tokens_in', 'tokens_out', 'cost_usd', 'tool_calls', 'repeated_reads', 'repeated_commands', 'test_runs', 'turns', 'ctx_avg', 'parallel_share'].map(m => [m, median(list, m)])),
        cost_usd: Math.round(sum(list, 'cost_usd') * 100) / 100,
      };
    }),
    lints: hits,
  };
}
