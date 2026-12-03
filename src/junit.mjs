/** Minimal JUnit XML reader: counts and failures, enough for a test report. */

const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');
const attr = (tag, name) => { const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag); return m ? unescape(m[1]) : ''; };
const strip = (s) => unescape(s.replace(/^<!\[CDATA\[|\]\]>$/g, '')).trim();

/** Normalise a raw loc string from a stack-trace match: strip punctuation, file://, /work/ prefix. */
const normaliseLoc = (raw) => {
  if (!raw) return '';
  let s = raw.trim();
  // Strip leading junk characters (parens, whitespace, etc.)
  s = s.replace(/^[\s\(\)\[\]<]*/, '');
  // Strip trailing junk
  s = s.replace(/[\s\)\]>]*$/, '');
  // Strip file:// prefix
  s = s.replace(/^file:\/\//, '');
  // Strip the container work dir prefix
  s = s.replace(/^\/work\//, '');
  return s;
};

/** Check if a path looks like a test file (*.test.*, *.spec.* or under test/). */
const isTestFile = (p) => /\.test\./.test(p) || /\.spec\./.test(p) || /^test\//.test(p);

/** Check if a raw match is a valid file path (not a bare JS identifier). */
const isValidPath = (p) => p && (p.includes('/') || p.includes('\\') || /\.\w+:\d+/.test(p));

/** Collect all raw loc candidates from a failure text, in order. */
const collectLocs = (text) => {
  const results = [];
  // Match "at path:line" and "at file://path:line" patterns
  const atRe = /at\s+(file:\/\/)?([\S]*?)(?::(\d+)(?::(\d+))?)/g;
  let m;
  while ((m = atRe.exec(text)) !== null) {
    const raw = m[2] || '';
    if (isValidPath(raw)) {
      const loc = normaliseLoc(raw);
      const line = m[3];
      const col = m[4];
      results.push(line ? `${loc}:${line}${col ? `:${col}` : ''}` : loc);
    }
  }
  // If no "at"-prefixed matches, also try bare paths like (file:///work/...:line) or (path:line)
  if (!results.length) {
    const bareRe = /\(?(file:\/\/|\/)?([\S]*?)(?::(\d+)(?::(\d+))?)\)/g;
    while ((m = bareRe.exec(text)) !== null) {
      const raw = (m[1] ? m[1] : '') + (m[2] || '');
      if (raw && isValidPath(raw)) {
        const loc = normaliseLoc(raw);
        const line = m[3];
        const col = m[4];
        results.push(line ? `${loc}:${line}${col ? `:${col}` : ''}` : loc);
      }
    }
  }
  return results;
};

/** Find the best loc match from a failure text.
 *  Prefer the FIRST test file frame over node:internal and other frames. */
const bestLoc = (text) => {
  const allLocs = collectLocs(text);
  if (!allLocs.length) return '';
  // Prefer the first test file
  const testFile = allLocs.find(isTestFile);
  if (testFile) return testFile;
  // Fall back to the first valid loc (filtering node:internal first)
  const nonInternal = allLocs.filter((s) => !s.startsWith('node:internal/'));
  return nonInternal.length ? nonInternal[0] : allLocs[0];
};

/** Check if a testcase name attribute is a file path (e.g. node:test file-level failure). */
const isFilePathName = (s) => {
  const p = normaliseLoc(s);
  return Boolean(p) && !/\s/.test(p) && (isTestFile(p) || /\.[mc]?[jt]sx?$/.test(p));
};

const ASYNC_DIAG_RE = /Error:\s+Test\s+"(.+)"\s+at\s+(\S+?)(?::(\d+)(?::(\d+))?)?\s+generated asynchronous activity after the test ended\b/;
const SUMMARY_COMMENT_RE = /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+[\d.]+$/;
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** Parse a node:test diagnostic line/comment into structured fields, or null if not an error diagnostic. */
const parseDiagnostic = (raw, pos = null) => {
  const text = unescape(raw).trim();
  if (!text || SUMMARY_COMMENT_RE.test(text)) return null;
  const m = ASYNC_DIAG_RE.exec(text);
  if (m) {
    const file = normaliseLoc(m[2]);
    const line = m[3] || '';
    const col = m[4] || '';
    const loc = line ? `${file}:${line}${col ? `:${col}` : ''}` : file;
    return { text, testName: m[1], file, line, col, loc, pos, used: false };
  }
  if (/^Error:/i.test(text)) {
    const loc = bestLoc(text);
    const file = loc.replace(/:\d+(:\d+)?$/, '');
    return { text, testName: '', file, line: '', col: '', loc, pos, used: false };
  }
  return null;
};

/** Compare two file paths, tolerating leading ../ or absolute-vs-relative prefixes. */
const sameFile = (a, b) => {
  if (!a || !b) return false;
  if (a === b) return true;
  const sa = a.replace(/^(\.\.\/)+/, '');
  const sb = b.replace(/^(\.\.\/)+/, '');
  return sa === sb || a.endsWith(`/${sb}`) || b.endsWith(`/${sa}`);
};

/** Extract a top-level crash / syntax error block for `file` from command output (e.g. spec reporter). */
const extractLogError = (cleanLog, file) => {
  const lines = cleanLog.split(/\r?\n/);
  const tail = file.replace(/^(\.\.\/)+/, '');
  const idx = lines.findIndex((l) => {
    const t = l.trim();
    if (!t || /^[✔✖ℹ]|^(test at |ok |not ok )/.test(t)) return false;
    return t.includes(tail) && /:\d+/.test(t);
  });
  if (idx < 0) return null;
  const block = [];
  for (let i = idx; i < lines.length && block.length < 20; i++) {
    const t = lines[i].trim();
    if (i > idx && (/^Node\.js v/.test(t) || /^[✔✖ℹ]/.test(t))) break;
    block.push(lines[i]);
  }
  const trimmed = block.join('\n').trim();
  if (!trimmed) return null;
  const errLine = block.find((l) => /^\s*[A-Za-z]*Error\b/.test(l))?.trim() || block.find((l) => l.trim())?.trim() || 'test failed';
  return { message: errLine.slice(0, 300), excerpt: trimmed };
};

export function parseJunit(xml, { log = '' } = {}) {
  const out = { passed: 0, failed: 0, skipped: 0, failures: [] };
  const xmlDiags = [];
  const commentRe = /<!--([\s\S]*?)-->/g;
  let cm;
  while ((cm = commentRe.exec(xml))) {
    const d = parseDiagnostic(cm[1], cm.index);
    if (d) xmlDiags.push(d);
  }
  const cleanLog = log ? String(log).replace(ANSI_RE, '') : '';
  const logDiags = [];
  if (cleanLog) {
    for (const line of cleanLog.split(/\r?\n/)) {
      const stripped = line.replace(/^\s*[ℹ#]\s*/, '');
      if (ASYNC_DIAG_RE.test(stripped)) {
        const d = parseDiagnostic(stripped);
        if (d) logDiags.push(d);
      }
    }
  }

  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  let m;
  while ((m = re.exec(xml))) {
    const open = `<testcase${m[1]}>`;
    const body = m[3] || '';
    const rawClass = attr(open, 'classname');
    const rawName = attr(open, 'name');
    let name = [rawClass, rawName].filter(Boolean).join(' › ');
    const fail = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    if (fail) {
      out.failed++;
      const text = strip(fail[3] || '');
      const rawMsg = attr(`<x${fail[2]}>`, 'message');
      let message = (rawMsg || text.split('\n')[0] || 'failed').slice(0, 300);
      let loc = attr(open, 'file') ? `${attr(open, 'file')}${attr(open, 'line') ? `:${attr(open, 'line')}` : ''}` : bestLoc(text);
      let excerpt = text.split('\n').slice(0, 20).join('\n');

      const fileFromName = isFilePathName(rawName) ? normaliseLoc(rawName) : '';
      if (!loc && (fileFromName || rawMsg === 'test failed' || !name)) {
        const pick = (pool) => {
          if (fileFromName) return pool.filter((d) => !d.used && sameFile(d.file, fileFromName));
          const before = pool.filter((d) => !d.used && (d.pos == null || d.pos < m.index));
          return before.length ? [before[before.length - 1]] : [];
        };
        let matched = pick(xmlDiags);
        if (!matched.length && logDiags.length) matched = pick(logDiags);
        for (const d of matched) d.used = true;

        if (matched.length) {
          const first = matched[0];
          loc = fileFromName ? (first.line ? `${fileFromName}:${first.line}${first.col ? `:${first.col}` : ''}` : fileFromName) : first.loc;
          if (first.testName) name = first.testName;
          else if (!name && fileFromName) name = fileFromName;
          if (!rawMsg || rawMsg === 'test failed') message = first.text.slice(0, 300);
          excerpt = [matched.map((d) => d.text).join('\n'), text].filter(Boolean).join('\n').split('\n').slice(0, 20).join('\n');
        } else if (fileFromName) {
          loc = fileFromName;
          const fromLog = cleanLog ? extractLogError(cleanLog, fileFromName) : null;
          if (fromLog) {
            if (!rawMsg || rawMsg === 'test failed') message = fromLog.message;
            excerpt = fromLog.excerpt;
          }
        }
      }
      out.failures.push({ test_id: name, loc, message, excerpt });
    } else if (/<skipped\b/.test(body)) out.skipped++;
    else out.passed++;
  }
  return out;
}
