// Reviewer briefs up front (PRD "Fewer, smaller turns" items 1, 2 and 4): the diff as it goes into a PR or final
// reviewer's brief, capped, and the few lines on gathering in batches. Pure: no git, no I/O.

/** The diff a brief carries in full up to this many characters; over it: a stat and the largest hunks. */
export const DIFF_CAP = 60000;

/** Accepted severity values for new review findings. */
export const REVIEW_SEVERITIES = ['blocking', 'minor'];

/** For reviewers and final reviewers: how to gather (one turn, parallel calls) and keep tool output small. */
export const BATCH_RULES = `## How to work: few turns, small outputs
- Everything above and below is already here: start from it, don't fetch it again.
- The merge gate already runs the full test suite and reports its result in the review facts. Do not run \`npm test\`; run only a targeted single-file test if you need to verify a specific suspected bug.
- Gather what you still need in one turn with parallel tool calls (several reads, greps, commands at once), not one per turn.
- \`git diff --stat\` before a full diff, then only the hunks you need; grep (or CodeGraph) before reading a whole file; line ranges of large files.
- Do not run the full test suite in a review; the merge gate runs it after you report. Run only tests for changed files when needed.
- For a long-running command, arm one \`Monitor\` (or \`run_in_background\`) and end the turn; never poll PTY sessions with repeated \`write_stdin\` calls or \`tail\`/\`cat\` loops.
- Claude: hand broad exploration to a subagent, whose reading stays out of your context.`;

/** A diff split per file: its header lines and its hunks (each `@@` with the lines under it). */
export function parseDiff(diff) {
  const files = [];
  let cur = null;
  let hunk = null;
  for (const line of String(diff || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      cur = { file: m ? m[2] : line.slice(11), head: [line], hunks: [], add: 0, del: 0 };
      hunk = null;
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('@@')) { hunk = [line]; cur.hunks.push(hunk); continue; }
    if (!hunk) { cur.head.push(line); continue; }
    hunk.push(line);
    if (line.startsWith('+')) cur.add++;
    else if (line.startsWith('-')) cur.del++;
  }
  return files;
}

/** `git diff --stat`-like lines from a diff: per file +added -deleted, and a total. */
export function diffStat(diff) {
  const files = parseDiff(diff);
  const width = Math.min(60, Math.max(0, ...files.map(f => f.file.length)));
  const lines = files.map(f => ` ${f.file.padEnd(width)} | +${f.add} -${f.del}`);
  const add = files.reduce((n, f) => n + f.add, 0), del = files.reduce((n, f) => n + f.del, 0);
  lines.push(` ${files.length} file${files.length === 1 ? '' : 's'} changed, +${add} -${del}`);
  return lines.join('\n');
}

/** A code fence longer than any backtick run in `text`. */
const fenceFor = (text) => '`'.repeat(Math.max(3, ...(String(text).match(/`+/g) || []).map(s => s.length + 1)));
const fenced = (text) => { const f = fenceFor(text); return `${f}diff\n${text}\n${f}`; };

/**
 * The diff for a brief: whole up to `cap` characters; over it, its stat and the largest hunks that fit (shown in
 * file order), the files left out or cut, and `more`: how to read the rest (e.g. "`git diff A..B -- <file>`").
 * @param {string} diff
 * @param {{cap?: number, more: string}} opts
 */
export function diffBlock(diff, { cap = DIFF_CAP, more }) {
  const text = String(diff || '').replace(/\n+$/, '');
  if (!text.trim()) return 'The diff is empty.';
  if (text.length <= cap) return fenced(text);
  const files = parseDiff(text);
  const stat = diffStat(text);
  const all = files.flatMap((f, fi) => f.hunks.map((h, hi) => ({ fi, hi, text: h.join('\n') })));
  const room = Math.max(0, cap - stat.length - 1500);
  const chosen = new Set();
  const headShown = new Set();
  let used = 0;
  for (const h of [...all].sort((x, y) => y.text.length - x.text.length)) {
    const head = headShown.has(h.fi) ? 0 : files[h.fi].head.join('\n').length + 1;
    const cost = h.text.length + 1 + head;
    if (used + cost > room) continue;
    used += cost;
    chosen.add(`${h.fi}:${h.hi}`);
    headShown.add(h.fi);
  }
  const shown = [];
  const omitted = [], partial = [];
  files.forEach((f, fi) => {
    const hunks = f.hunks.filter((_, hi) => chosen.has(`${fi}:${hi}`));
    if (!hunks.length) { omitted.push(f.file); return; }
    if (hunks.length < f.hunks.length) partial.push(f.file);
    shown.push(...f.head, ...hunks.flat());
  });
  const list = (xs) => (xs.length > 30 ? `${xs.slice(0, 30).join(', ')} and ${xs.length - 30} more` : xs.join(', '));
  return `The full diff is ${text.length} characters, over this brief's cap of ${cap}: its stat, then the largest hunks (${chosen.size} of ${all.length}). Read the rest with ${more}.

${fenced(stat)}
${omitted.length ? `\nNot shown: ${list(omitted)}.` : ''}${partial.length ? `\nShown in part: ${list(partial)}.` : ''}

${fenced(shown.join('\n'))}`;
}
