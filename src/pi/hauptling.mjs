// Hauptling extension for pi workers (PRD "Local models" phase 2, "Richer pi harness for local workers"):
// pi's events call `hauptling hook local <event>`, usage goes to the broker like a status line, repeat reads of
// unchanged path+range are de-duplicated, `read_many` batches file/range reads, and serial single-read streaks nudge.
import { spawn } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import { open as fsOpen, stat as fsStat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fullTestCommand, fullTestReason } from '../guard.mjs';
import { askUser, submitReport } from '../worker-actions.mjs';
import {
  ASK_SCHEMA, HOOK_EVENT, READ_MANY_MAX, READ_MANY_SCHEMA, REPORT_SCHEMA, conflictEditMismatchNudge, createReadTracker, createSerialReadTracker,
  formatReadMany, hasConflictMarkerText, hasConflictMarkersInEdit, hookRaw, isEditTextMismatch, isTruncatedRead, normalizePath, normalizeRange,
  parseHookOutput, createTurnBudgetTracker, createTurnCheckpoint, createEarlyTestTracker, unchangedMessage, usagePayload, wrap,
} from './worker.mjs';

const BIN = process.env.HAUPTLING_BIN || 'hauptling';
/** Usage is sent at most this often while a run goes on (and always when it settles). */
const USAGE_EVERY_MS = 30e3;
/** Default ceiling on bytes scanned to reach `offset` in a single `read_many` item. */
const DEFAULT_SCAN_BYTES = 2 * 1024 * 1024;
/** Chunk size for streaming ranged reads in `read_many`. */
const READ_CHUNK_BYTES = 16384;

/** Runs the Hauptling CLI with `input` on stdin; its stdout, or '' when it fails or takes longer than `timeoutMs`. */
export function runCli(args, input, timeoutMs = 10e3) {
  return new Promise((resolve) => {
    let out = '', done = false;
    const end = () => { if (!done) { done = true; clearTimeout(timer); resolve(out); } };
    let child;
    try { child = spawn(BIN, args, { stdio: ['pipe', 'pipe', 'ignore'] }); } catch { resolve(''); return; }
    const timer = setTimeout(() => { child.kill('SIGKILL'); end(); }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', end);
    child.on('close', end);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function abortError(signal) {
  const r = signal?.reason;
  if (r instanceof Error) return r;
  const err = new Error(typeof r === 'string' && r ? r : 'Aborted');
  err.name = 'AbortError';
  return err;
}

function nonRegularKind(st) {
  if (st.isDirectory()) return 'directory';
  if (st.isFIFO()) return 'FIFO';
  if (st.isSocket()) return 'socket';
  if (st.isCharacterDevice() || st.isBlockDevice()) return 'device';
  return 'special file';
}

/** Async file signature (`ino:mtimeMs:size`) for regular files, or null if missing/non-regular/unreadable. */
export async function fileSig(file) {
  try {
    const st = await fsStat(file);
    if (!st.isFile()) return null;
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch { return null; }
}

/** True when `file` is a regular file containing Git conflict marker lines (bounded to `maxBytes`). */
export async function fileHasConflictMarkers(file, { maxBytes = DEFAULT_SCAN_BYTES, chunkBytes = READ_CHUNK_BYTES } = {}) {
  let fh = null;
  try {
    const st = await fsStat(file);
    if (!st.isFile() || st.size === 0) return false;
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK || 0);
    fh = await fsOpen(file, flags);
    const fst = await fh.stat();
    if (!fst.isFile() || fst.size === 0) return false;
    const limit = Math.min(fst.size, maxBytes);
    const buf = Buffer.allocUnsafe(Math.min(chunkBytes, limit));
    const decoder = new StringDecoder('utf8');
    let scanned = 0;
    let carry = '';
    while (scanned < limit) {
      const toRead = Math.min(buf.length, limit - scanned);
      const { bytesRead } = await fh.read(buf, 0, toRead, scanned);
      if (bytesRead === 0) break;
      scanned += bytesRead;
      const chunk = carry + decoder.write(buf.subarray(0, bytesRead));
      const lastNl = chunk.lastIndexOf('\n');
      if (lastNl !== -1) {
        if (hasConflictMarkerText(chunk.slice(0, lastNl + 1))) return true;
        carry = chunk.slice(lastNl + 1);
      } else {
        carry = chunk;
      }
    }
    const tail = carry + decoder.end();
    return Boolean(tail) && hasConflictMarkerText(tail);
  } catch {
    return false;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/**
 * Bounded asynchronous streaming line-range reader for `read_many`: rejects non-regular files (directories, FIFOs,
 * sockets, devices) without blocking, honours `AbortSignal` cancellation, skips lines before `start` without string
 * allocation, and stops reading as soon as `limit` or `maxChars` is satisfied.
 */
export async function readFileRange(file, { start = 1, limit = null, maxChars = READ_MANY_MAX, maxScanBytes = DEFAULT_SCAN_BYTES, chunkBytes = READ_CHUNK_BYTES, signal = null } = {}) {
  if (signal?.aborted) throw abortError(signal);
  const st = await fsStat(file);
  if (signal?.aborted) throw abortError(signal);
  if (!st.isFile()) throw new Error(`not a regular file (${nonRegularKind(st)})`);

  let fh = null;
  let onAbort = null;
  try {
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK || 0);
    fh = await fsOpen(file, flags);
    if (signal) {
      onAbort = () => { const h = fh; fh = null; h?.close().catch(() => {}); };
      if (signal.aborted) { onAbort(); throw abortError(signal); }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const fst = await fh.stat();
    if (signal?.aborted) throw abortError(signal);
    if (!fst.isFile()) throw new Error(`not a regular file (${nonRegularKind(fst)})`);
    const sig = `${fst.ino}:${fst.mtimeMs}:${fst.size}`;
    if (fst.size === 0) return { lines: [], hasMore: false, scanLimited: false, totalLines: 0, sig };

    const buf = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(1, fst.size)));
    const decoder = new StringDecoder('utf8');
    const lines = [];
    let lineNo = 1;
    let scannedBytes = 0;
    let currentLine = '';
    let collectedChars = 0;
    let endedWithNewline = false;
    let hasMore = false;
    let scanLimited = false;
    let eof = false;
    let done = false;

    while (!done) {
      if (signal?.aborted) throw abortError(signal);
      const { bytesRead } = await fh.read(buf, 0, buf.length, scannedBytes);
      if (signal?.aborted) throw abortError(signal);
      if (bytesRead === 0) { eof = true; break; }
      scannedBytes += bytesRead;
      endedWithNewline = buf[bytesRead - 1] === 0x0a;
      let pos = 0;

      while (lineNo < start && pos < bytesRead) {
        const nl = buf.indexOf(0x0a, pos);
        if (nl === -1 || nl >= bytesRead) { pos = bytesRead; break; }
        lineNo += 1;
        pos = nl + 1;
      }
      if (lineNo < start) {
        if (scannedBytes >= maxScanBytes) { scanLimited = true; break; }
        continue;
      }
      if (pos >= bytesRead) continue;

      const chunkStr = decoder.write(buf.subarray(pos, bytesRead));
      let sIdx = 0;
      while (sIdx < chunkStr.length) {
        const nl = chunkStr.indexOf('\n', sIdx);
        if (nl === -1) {
          currentLine += chunkStr.slice(sIdx);
          if (collectedChars + currentLine.length > maxChars + 64) {
            hasMore = true;
            done = true;
          }
          break;
        }
        currentLine += chunkStr.slice(sIdx, nl);
        if (currentLine.endsWith('\r')) currentLine = currentLine.slice(0, -1);
        lines.push(currentLine);
        collectedChars += currentLine.length + String(lineNo).length + 2;
        currentLine = '';
        lineNo += 1;
        sIdx = nl + 1;
        if (limit != null && lines.length >= limit) { done = true; break; }
        if (collectedChars > maxChars + 64) {
          if (sIdx < chunkStr.length || scannedBytes < fst.size) hasMore = true;
          done = true;
          break;
        }
      }
    }

    if (eof) {
      const tail = decoder.end();
      if (lineNo >= start) {
        currentLine += tail;
        if (currentLine.length > 0) {
          if (currentLine.endsWith('\r')) currentLine = currentLine.slice(0, -1);
          if (limit == null || lines.length < limit) {
            if (collectedChars + currentLine.length > maxChars + 64) hasMore = true;
            else { lines.push(currentLine); lineNo += 1; }
          }
        }
      }
    }

    const totalLines = eof
      ? (lineNo >= start ? lineNo - 1 : (endedWithNewline ? lineNo - 1 : lineNo))
      : null;
    return { lines, hasMore, scanLimited, scannedLines: lineNo - 1, totalLines, sig };
  } catch (err) {
    if (signal?.aborted) throw abortError(signal);
    throw err;
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    const h = fh;
    fh = null;
    if (h) await h.close().catch(() => {});
  }
}

/** Checks whether CodeGraph MCP is configured in pi's managed `mcp.json`. */
export function detectCodegraph(env = process.env, home = homedir()) {
  try {
    const dir = env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent');
    const mcp = JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf8'));
    return Boolean(mcp?.mcpServers?.codegraph);
  } catch { return false; }
}

/**
 * The extension. `run`, `readRange`, `readFile`, `stat`, `hasCodegraph` are injectable for tests.
 * @param {object} pi   pi's ExtensionAPI
 */
export function hauptlingExtension(pi, {
  run = runCli, now = Date.now, readRange = null, readFile = null, stat = fileSig,
  hasConflictMarkers = fileHasConflictMarkers,
  readManyMax = READ_MANY_MAX, hasCodegraph = detectCodegraph(),
  turnBudget = Number(process.env.HAUPTLING_LOCAL_TURNS) || 120,
} = {}) {
  const effectiveReadRange = readRange ?? (readFile ? null : readFileRange);
  let pending = []; // SessionStart context, given with the first prompt
  let lastUsage = 0;
  let turn = 0;
  let turnCalls = [];
  const commandGuard = (command, cwd) => {
    const text = String(command ?? '');
    // Shell operators delimit commands; inspect each command's leading words so
    // prose such as `echo 'git push'` does not trigger the guard.
    const parts = text.split(/(?:&&|\|\||[;\n]|\|(?!=))/);
    for (const part of parts) {
      const s = part.trim().replace(/^(?:\([^)]*\)|\{[^}]*\})\s*/, '');
      if (/^(?:\w+=\S*\s+)*git\s+(?:-C\s+\S+\s+)?(?:-[^\s]+\s+)*push(?:\s|$)/.test(s)) {
        return 'Do not push from a worker; use `hauptling report` so the broker can commit and push.';
      }
    }
    const test = fullTestCommand(text, cwd);
    return test ? fullTestReason(test) : null;
  };
  const reads = createReadTracker();
  const serialReads = createSerialReadTracker({ hasCodegraph });
  const turnBudgetTracker = createTurnBudgetTracker({ budget: turnBudget });
  const turnCheckpoint = createTurnCheckpoint(turnBudget);
  const earlyTests = createEarlyTestTracker();
  let checkpointSent = false;

  const raw = (event, ctx, tool = null) => hookRaw({
    event, tool, cwd: ctx?.cwd ?? null, model: ctx?.model?.id ?? null,
    sessionId: ctx?.sessionManager?.getSessionId?.() ?? null, sessionFile: ctx?.sessionManager?.getSessionFile?.() ?? null,
  });
  const hook = async (piEvent, ctx, tool = null, bash = null) => {
    const event = HOOK_EVENT[piEvent];
    return parseHookOutput(await run(['hook', 'local', event], JSON.stringify({
      ...raw(event, ctx, tool),
      ...(bash ? { tool_use_id: bash.toolCallId, tool_input: bash.input } : {}),
    })));
  };
  const reportUsage = async (ctx, force = false) => {
    if (!force && now() - lastUsage < USAGE_EVERY_MS) return;
    lastUsage = now();
    let payload;
    try {
      payload = usagePayload(ctx.sessionManager.getEntries(), { sessionId: ctx.sessionManager.getSessionId(), model: ctx.model?.id ?? null, context: ctx.getContextUsage?.() ?? null });
    } catch { return; }
    const line = String(await run(['usage', 'local'], JSON.stringify(payload))).trim();
    if (line && ctx.hasUI !== false) { try { ctx.ui?.setStatus?.('hauptling', line); } catch { /* no footer */ } }
  };

  if (typeof pi.registerTool === 'function') {
    pi.registerTool({
      name: 'report',
      label: 'Report',
      description: 'Report your work to Hauptling. Done submits it for merging, partial opens a PR, and question asks the delegator.',
      parameters: REPORT_SCHEMA,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        return { content: [{ type: 'text', text: await submitReport(params, ctx?.cwd) }], details: undefined };
      },
    });
    pi.registerTool({
      name: 'ask',
      label: 'Ask',
      description: 'Ask the user a question with choices. End your turn after it is sent.',
      parameters: ASK_SCHEMA,
      async execute(_toolCallId, params) {
        return { content: [{ type: 'text', text: await askUser(params) }], details: undefined };
      },
    });
    pi.registerTool({
      name: 'read_many',
      label: 'Read Many',
      description: 'Read several files or line ranges in one call (line-numbered, bounded total output). Use instead of multiple sequential read calls.',
      promptSnippet: 'Read several files or line ranges in one call',
      promptGuidelines: ['Use read_many instead of calling read on one file per turn when you know 2+ files or line ranges to inspect.'],
      parameters: READ_MANY_SCHEMA,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const text = await formatReadMany(params?.reads, {
          cwd: ctx?.cwd || '/', maxChars: readManyMax, readRange: effectiveReadRange, readFile, stat,
          tracker: reads, turn: Math.max(1, turn), signal,
        });
        return { content: [{ type: 'text', text }], details: undefined };
      },
    });
  }

  pi.on('session_start', async (_e, ctx) => {
    const r = await hook('session_start', ctx);
    if (r?.context) pending.push(r.context);
    reportUsage(ctx, true);
  });
  pi.on('session_compact', () => { reads.clear(); });
  pi.on('turn_start', () => {
    turn += 1;
    turnCalls = [];
  });
  pi.on('before_agent_start', async (_e, ctx) => {
    const r = await hook('before_agent_start', ctx);
    const text = [...pending, r?.context].filter(Boolean);
    pending = [];
    return text.length ? { message: { customType: 'hauptling', content: wrap(text.join('\n')), display: true } } : undefined;
  });
  pi.on('tool_call', async (e, ctx) => {
    turnCalls.push({ toolName: e?.toolName, input: e?.input });
    earlyTests.onToolCall({ toolName: e?.toolName, input: e?.input });
    if (e?.toolName === 'bash') {
      const blocked = commandGuard(e?.input?.command, ctx?.cwd);
      if (blocked) return { block: true, reason: blocked };
    }
    const r = await hook('tool_call', ctx, e?.toolName, e?.toolName === 'bash' ? e : null);
    return r?.block ? { block: true, reason: String(r.block) } : undefined;
  });
  pi.on('tool_result', async (e, ctx) => {
    const name = e?.toolName;
    const earlyTestNudge = earlyTests.onToolResult({ toolName: name, input: e?.input, isError: e?.isError });
    const cwd = ctx?.cwd || '/';
    let deduped = null;
    let conflictEditNudge = null;
    if (e?.input?.path) {
      const file = normalizePath(e.input.path, cwd);
      if (e.isError) {
        if (name === 'read') reads.invalidate(file);
        else if (name === 'edit' && isEditTextMismatch(e?.content)) {
          const fileHasMarkers = hasConflictMarkersInEdit(e.input) ? false : Boolean(await Promise.resolve(hasConflictMarkers(file)).catch(() => false));
          conflictEditNudge = conflictEditMismatchNudge({ toolName: name, input: e.input, isError: true, content: e.content, fileHasMarkers });
        }
      } else if (name === 'edit' || name === 'write') {
        reads.invalidate(file);
      } else if (name === 'read') {
        const { key, label } = normalizeRange(e.input.offset, e.input.limit);
        const sig = await stat(file);
        const prev = reads.check(file, key, sig);
        if (prev) deduped = [{ type: 'text', text: unchangedMessage(e.input.path, label, prev.turn) }];
        else if (sig != null && !isTruncatedRead(e?.content, e?.details)) reads.record(file, key, Math.max(1, turn), sig);
      }
    } else if (e?.isError && name === 'edit') {
      conflictEditNudge = conflictEditMismatchNudge({ toolName: name, input: e.input, isError: true, content: e.content });
    }
    const r = await hook('tool_result', ctx, name, name === 'bash' ? e : null);
    const base = deduped ?? e?.content ?? [];
    const notes = [r?.context, earlyTestNudge, conflictEditNudge].filter(Boolean);
    if (notes.length) return { content: [...base, { type: 'text', text: `\n${wrap(notes.join('\n'))}` }] };
    return deduped ? { content: deduped } : undefined;
  });
  pi.on('turn_end', (e, ctx) => {
    reportUsage(ctx);
    const calls = turnCalls.length ? turnCalls : (e?.toolResults || []).map(r => ({ toolName: r?.toolName }));
    turnCalls = [];
    const nudge = serialReads.onTurnEnd(calls);
    const budgetNudge = turnBudgetTracker.onTurnEnd(calls);
    const checkpoint = turnCheckpoint.onTurnEnd();
    if (checkpoint) checkpointSent = true;
    const checkpointNudge = checkpointSent && budgetNudge ? null : budgetNudge;
    if (!nudge && !checkpointNudge && !checkpoint) return undefined;
    return {
      entries: [
        ...(e?.entries || []),
        ...(nudge ? [{ type: 'custom_message', customType: 'hauptling', content: wrap(nudge), display: true }] : []),
        ...(checkpointNudge ? [{ type: 'custom_message', customType: 'hauptling', content: wrap(checkpointNudge), display: true }] : []),
        ...(checkpoint ? [{ type: 'custom_message', customType: 'hauptling', content: wrap(checkpoint), display: true }] : []),
      ],
    };
  });
  pi.on('agent_settled', async (_e, ctx) => {
    await reportUsage(ctx, true);
    const r = await hook('agent_settled', ctx);
    // Mail that arrived as the run ended: a new run with it (pi starts it once every settled handler is done).
    if (r?.block) pi.sendUserMessage(wrap(r.block));
  });
}

export default function (pi) { hauptlingExtension(pi); }
