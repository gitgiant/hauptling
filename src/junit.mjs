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

/** Find the best loc match from a failure text.
 *  Prefer frames that look like test file paths over node:internal frames. */
const bestLoc = (text) => {
  const rawMatches = [];
  // Match both "at file://..." and "at /..." and bare "word:line" patterns
  const re = /at\s+(?:file:\/\/)?(\S+?(?::\d+(?::\d+)?))|((\S+?\.\w+:\d+(?::\d+)?))/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    rawMatches.push(m[1] || m[2] || m[3] || '');
  }
  if (!rawMatches.length) return '';
  // Prefer frames that are not node:internal
  const isInternal = (s) => s.startsWith('node:internal/') || s.includes('node:internal/');
  const candidates = rawMatches.filter((s) => !isInternal(s));
  const pick = candidates.length ? candidates : rawMatches;
  // Pick the last (deepest in call stack = closest to the actual failure)
  let best = pick[pick.length - 1];
  return normaliseLoc(best);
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
