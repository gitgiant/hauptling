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

export function parseJunit(xml) {
  const out = { passed: 0, failed: 0, skipped: 0, failures: [] };
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  let m;
  while ((m = re.exec(xml))) {
    const open = `<testcase${m[1]}>`;
    const body = m[3] || '';
    const name = [attr(open, 'classname'), attr(open, 'name')].filter(Boolean).join(' › ');
    const fail = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    if (fail) {
      out.failed++;
      const text = strip(fail[3] || '');
      const message = (attr(`<x${fail[2]}>`, 'message') || text.split('\n')[0] || 'failed').slice(0, 300);
      const loc = attr(open, 'file') ? `${attr(open, 'file')}${attr(open, 'line') ? `:${attr(open, 'line')}` : ''}` : bestLoc(text);
      out.failures.push({ test_id: name, loc, message, excerpt: text.split('\n').slice(0, 20).join('\n') });
    } else if (/<skipped\b/.test(body)) out.skipped++;
    else out.passed++;
  }
  return out;
}
