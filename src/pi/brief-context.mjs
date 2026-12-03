/**
 * Up-front code context for local (pi) workers (PRD "Richer pi harness for local workers" item 1):
 * extracts candidate paths and symbol names from a task brief, queries codegraph inside the worker
 * container before pi starts, and bounds the returned snippets to <= 400 lines total.
 */

import { BRIEF_GUARD_MAX } from './worker.mjs';

/** Maximum lines added to a local worker's brief under "Likely relevant". */
export const BRIEF_CONTEXT_MAX_LINES = 400;
/**
 * Maximum characters added under "Likely relevant" when the task brief is short; also budgeted against
 * the assembled `.hauptling/brief.md` so adding snippets never pushes the brief past `BRIEF_GUARD_MAX`.
 */
export const BRIEF_CONTEXT_MAX_CHARS = 16000;
/** Heading inserted before "Likely relevant" snippets in a local worker's brief. */
export const RELEVANT_HEADING = '\n\n## Likely relevant\n\n';
/** Minimum snippet character budget worth appending; below this we omit snippets rather than emitting a stub. */
export const BRIEF_CONTEXT_MIN_CHARS = 256;

/**
 * Computes the character budget available for "Likely relevant" snippets given the already-assembled
 * base `.hauptling/brief.md`, so adding snippets never pushes the brief past `guardMax` (and never
 * exceeds `maxChars`). Returns 0 when the base brief leaves too little room.
 */
export function relevantCharBudget(baseBrief, { guardMax = BRIEF_GUARD_MAX, maxChars = BRIEF_CONTEXT_MAX_CHARS, minChars = BRIEF_CONTEXT_MIN_CHARS } = {}) {
  const baseLen = String(baseBrief || '').length;
  const avail = Math.min(maxChars, guardMax - baseLen - RELEVANT_HEADING.length);
  const floor = Math.min(minChars, maxChars);
  return avail > 0 && avail >= floor ? avail : 0;
}

const STOP_WORDS = new Set([
  'npm', 'git', 'node', 'test', 'tests', 'run', 'true', 'false', 'null', 'undefined',
  'const', 'let', 'var', 'function', 'return', 'async', 'await', 'import', 'export', 'from',
  'hauptling', 'codegraph', 'bash', 'edit', 'write', 'read', 'grep', 'find', 'tail', 'head',
  'sed', 'cat', 'echo', 'status', 'report', 'ask', 'local', 'main', 'branch', 'commit', 'push',
  'diff', 'log', 'help', 'json', 'mjs', 'cjs', 'src', 'lib', 'bin', 'cmd', 'arg', 'args', 'env',
  'dir', 'cwd', 'file', 'files', 'path', 'paths', 'line', 'lines', 'turn', 'turns', 'tool', 'tools',
  'mcp', 'url', 'text', 'name', 'names', 'list', 'item', 'items', 'type', 'value', 'error', 'new',
  'old', 'all', 'one', 'two', 'add', 'set', 'get', 'use', 'yes', 'not', 'and', 'for', 'the', 'with',
  'work', 'brief', 'spec', 'prd', 'only', 'when', 'from', 'into', 'this', 'that', 'each', 'more',
]);

const PATH_RE = /(?<![\w./-])((?:[\w.-]+\/)+[\w.-]+\.[a-zA-Z0-9]+|(?:[\w.-]+\/)+[\w.-]+\/|[\w.-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|json|md|css|html|sql|sh|ya?ml|toml))(?![\w.-])/g;
const BACKTICK_RE = /`([^`\n]+)`/g;
const CODE_IDENT_RE = /\b([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*_[a-z0-9_]+|[A-Z][A-Z0-9]*_[A-Z0-9_]+)\b/g;

/**
 * Extracts file/directory paths and code symbol names mentioned in a brief for codegraph lookup.
 * @returns {{ paths: string[], symbols: string[], query: string }}
 */
export function extractBriefTerms(brief) {
  const raw = String(brief || '');
  const scrubbed = raw.replace(/\b(?:https?|file):\/\/\S+/gi, ' ');
  const paths = [];
  const seenPaths = new Set();
  for (const m of scrubbed.matchAll(PATH_RE)) {
    const p = m[1].replace(/^\.\//, '').replace(/\/+$/, '');
    if (!p || p.startsWith('.hauptling') || p.startsWith('.git/') || p === '.git') continue;
    if (!seenPaths.has(p)) {
      seenPaths.add(p);
      paths.push(p);
      if (paths.length >= 6) break;
    }
  }

  const symbols = [];
  const seenSymbols = new Set();
  const addSym = (s) => {
    if (!s || s.length < 3 || seenSymbols.has(s) || seenPaths.has(s)) return;
    if (STOP_WORDS.has(s.toLowerCase())) return;
    seenSymbols.add(s);
    symbols.push(s);
  };

  for (const m of scrubbed.matchAll(BACKTICK_RE)) {
    const inner = m[1];
    if (/^[a-z0-9_-]+\s+--/.test(inner)) continue; // CLI command with flags
    for (const tok of inner.split(/[^A-Za-z0-9_]+/)) {
      if (symbols.length >= 10) break;
      if (/^[A-Za-z_][A-Za-z0-9_]{2,}$/.test(tok)) addSym(tok);
    }
    if (symbols.length >= 10) break;
  }

  if (symbols.length < 10) {
    for (const m of scrubbed.matchAll(CODE_IDENT_RE)) {
      if (symbols.length >= 10) break;
      addSym(m[1]);
    }
  }

  let query = [...paths, ...symbols].join(' ').trim();
  if (!query) {
    const first = scrubbed.split(/\r?\n/).map(l => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '';
    query = first.replace(/[^\w\s./-]/g, ' ').trim().split(/\s+/).slice(0, 8).join(' ');
  }
  return { paths, symbols, query };
}

/**
 * Extracts lowercased terms that CodeGraph explicitly reported as missing from the index or unmatched as files.
 * @returns {Set<string>}
 */
export function parseExploreMisses(out) {
  const text = String(out || '');
  const missed = new Set();
  const notIdx = text.match(/^>\s*\*\*Not in the index:\*\*\s*([^\n]+)/im);
  if (notIdx) {
    const head = notIdx[1].split(/\.\s+/)[0];
    for (const m of head.matchAll(/`([^`]+)`/g)) missed.add(m[1].toLowerCase());
  }
  const noFile = text.match(/No indexed files? (?:uniquely )?match(?:es)?\s+([^\n]+)/i);
  if (noFile) {
    const head = noFile[1].split(/\.\s+/)[0];
    for (const m of head.matchAll(/`([^`]+)`|"([^"]+)"/g)) missed.add((m[1] || m[2]).toLowerCase());
  }
  return missed;
}

/**
 * Strips verbose codegraph boilerplate while preserving partial-match "Not in the index" warnings concisely.
 */
export function cleanExploreOutput(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const kept = [];
  for (const l of lines) {
    if (/^>\s*The code below is the \*\*verbatim/i.test(l)) continue;
    const notIdx = l.match(/^>\s*\*\*Not in the index:\*\*\s*([^\n]+)/i);
    if (notIdx) {
      const names = notIdx[1].split(/\.\s+/)[0].replace(/\.$/, '').trim();
      if (names) kept.push(`> **Not in the index:** ${names} (snippets below match the remaining query terms only).`);
      continue;
    }
    kept.push(l);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Truncates markdown output strictly to both `maxLines` lines and `maxChars` characters,
 * closing any unclosed fenced code block cleanly.
 */
export function boundLines(text, maxLines = BRIEF_CONTEXT_MAX_LINES, maxChars = BRIEF_CONTEXT_MAX_CHARS) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean || maxLines <= 0 || maxChars <= 0) return '';
  const lines = clean.split('\n');
  if (lines.length <= maxLines && clean.length <= maxChars) return clean;
  if (maxLines <= 1) return lines.slice(0, Math.max(0, maxLines)).join('\n').slice(0, maxChars);
  const noteLines = `[… truncated at ${maxLines} lines; use mcp__codegraph__codegraph_explore or read_many for more]`;
  const noteChars = `[… truncated at ${maxChars} chars; use mcp__codegraph__codegraph_explore or read_many for more]`;
  const maxNoteLen = Math.max(noteLines.length, noteChars.length);
  const isFence = (l) => /^```/.test(l.trim());
  const head = [];
  let chars = 0;
  let fenceCount = 0;
  let hitCharLimit = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nextFences = fenceCount + (isFence(line) ? 1 : 0);
    const needClose = nextFences % 2 === 1;
    const reserveLines = 1 + (needClose ? 1 : 0);
    const reserveChars = (1 + maxNoteLen) + (needClose ? 4 : 0);
    const addChars = (head.length ? 1 : 0) + line.length;
    if (head.length + 1 + reserveLines > maxLines) break;
    if (chars + addChars + reserveChars > maxChars) { hitCharLimit = true; break; }
    head.push(line);
    chars += addChars;
    fenceCount = nextFences;
  }
  if (fenceCount % 2 === 1) {
    head.push('```');
    chars += (head.length > 1 ? 1 : 0) + 3;
  }
  const note = hitCharLimit ? noteChars : noteLines;
  if (chars + (head.length ? 1 : 0) + note.length <= maxChars) head.push(note);
  else if (!head.length) return note.slice(0, maxChars);
  return head.join('\n');
}

/**
 * True when CodeGraph returned no relevant code — including when `explore` reports every queried term as
 * "Not in the index" / unmatched file and falls back to unrelated ranked files.
 */
export function isExploreMiss(out, terms = []) {
  const s = String(out || '').trim();
  if (!s) return true;
  if (/^(?:No relevant code found|No indexed files? match|No symbols? (?:found|match))/i.test(s)) return true;
  const list = Array.isArray(terms) ? terms.filter(Boolean) : [];
  if (!list.length) return false;
  const missed = parseExploreMisses(s);
  return missed.size > 0 && list.every(t => missed.has(String(t).toLowerCase()));
}

/**
 * Queries codegraph for a brief's paths/symbols via `runCmd(argv, timeoutMs) => Promise<string>`,
 * falling back to paths-only explore and per-file `codegraph node` when the combined query misses.
 * Returns bounded markdown (<= `maxLines` lines and <= `maxChars` chars), or '' when nothing relevant is found.
 */
export async function localRelevantContext(brief, runCmd, {
  maxLines = BRIEF_CONTEXT_MAX_LINES,
  maxChars = BRIEF_CONTEXT_MAX_CHARS,
  baseBrief = undefined,
  guardMax = BRIEF_GUARD_MAX,
  maxFiles = 4,
  timeoutMs = 30e3,
} = {}) {
  const effectiveMaxChars = relevantCharBudget(baseBrief ?? brief, { guardMax, maxChars });
  if (effectiveMaxChars <= 0 || maxLines <= 0) return '';
  const { paths, symbols, query } = extractBriefTerms(brief);
  if (!query) return '';
  const allTerms = paths.length || symbols.length ? [...paths, ...symbols] : query.split(/\s+/).filter(Boolean);
  let out = await runCmd(['codegraph', 'explore', query, '--max-files', String(maxFiles)], timeoutMs);
  let activeTerms = allTerms;
  if (isExploreMiss(out, activeTerms) && paths.length && symbols.length) {
    activeTerms = paths;
    out = await runCmd(['codegraph', 'explore', paths.join(' '), '--max-files', String(maxFiles)], timeoutMs);
  }
  if (isExploreMiss(out, activeTerms) && paths.length) {
    const parts = [];
    for (const p of paths.slice(0, 3)) {
      const one = await runCmd(['codegraph', 'node', p, '--offset', '1', '--limit', '80'], timeoutMs);
      if (!isExploreMiss(one, [p])) parts.push(String(one).trim());
    }
    out = parts.join('\n\n');
    activeTerms = [];
  }
  if (isExploreMiss(out, activeTerms)) return '';
  return boundLines(cleanExploreOutput(out), maxLines, effectiveMaxChars);
}
