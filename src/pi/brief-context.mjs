/**
 * Up-front code context for local (pi) workers (PRD "Richer pi harness for local workers" item 1):
 * extracts candidate paths and symbol names from a task brief, queries codegraph inside the worker
 * container before pi starts, and bounds the returned snippets to <= 400 lines total.
 */

/** Maximum lines added to a local worker's brief under "Likely relevant". */
export const BRIEF_CONTEXT_MAX_LINES = 400;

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

/** Strips noisy codegraph advisory blockquotes so local workers get concise source + blast radius. */
export function cleanExploreOutput(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const kept = lines.filter(l => !/^>\s*\*\*Not in the index:\*\*/i.test(l) && !/^>\s*The code below is the \*\*verbatim/i.test(l));
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Truncates markdown output strictly to `maxLines` lines, closing any unclosed fenced code block cleanly.
 */
export function boundLines(text, maxLines = BRIEF_CONTEXT_MAX_LINES) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return '';
  const lines = clean.split('\n');
  if (lines.length <= maxLines) return clean;
  if (maxLines <= 1) return lines.slice(0, Math.max(0, maxLines)).join('\n');
  const note = `[… truncated at ${maxLines} lines; use mcp__codegraph__codegraph_explore or read_many for more]`;
  // Reserve 1 line for the note; if cutting leaves an unclosed code fence, reserve 1 more to close it.
  let take = maxLines - 1;
  let head = lines.slice(0, take);
  const fences = (arr) => arr.reduce((n, l) => n + (/^```/.test(l.trim()) ? 1 : 0), 0);
  if (fences(head) % 2 === 1) {
    take = Math.max(0, maxLines - 2);
    head = lines.slice(0, take);
    if (fences(head) % 2 === 1) head.push('```');
  }
  head.push(note);
  return head.join('\n');
}

const isMiss = (out) => !out || !String(out).trim() || /^No relevant code found/i.test(String(out).trim());

/**
 * Queries codegraph for a brief's paths/symbols via `runCmd(argv, timeoutMs) => Promise<string>`,
 * falling back to paths-only explore and per-file `codegraph node` when the combined query misses.
 * Returns bounded markdown (<= `maxLines` lines), or '' when nothing relevant is found.
 */
export async function localRelevantContext(brief, runCmd, { maxLines = BRIEF_CONTEXT_MAX_LINES, maxFiles = 4, timeoutMs = 30e3 } = {}) {
  const { paths, symbols, query } = extractBriefTerms(brief);
  if (!query) return '';
  let out = await runCmd(['codegraph', 'explore', query, '--max-files', String(maxFiles)], timeoutMs);
  if (isMiss(out) && paths.length && symbols.length) {
    out = await runCmd(['codegraph', 'explore', paths.join(' '), '--max-files', String(maxFiles)], timeoutMs);
  }
  if (isMiss(out) && paths.length) {
    const parts = [];
    for (const p of paths.slice(0, 3)) {
      const one = await runCmd(['codegraph', 'node', p, '--offset', '1', '--limit', '80'], timeoutMs);
      if (!isMiss(one)) parts.push(String(one).trim());
    }
    out = parts.join('\n\n');
  }
  if (isMiss(out)) return '';
  return boundLines(cleanExploreOutput(out), maxLines);
}
