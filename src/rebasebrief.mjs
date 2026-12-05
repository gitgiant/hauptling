// Cheap rebases (PRD "Cheap rebases"): deterministic union resolution for add-only conflict hunks (JS/TS import
// blocks and repo `unionGlobs`), conflict-hunk extraction, and the fresh rebaser's brief. Pure: no git, no I/O.

/** Cap on conflict hunks embedded in a rebaser's brief. */
export const HUNKS_CAP = 40000;

const IMPORT_EXT = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i;
const IMPORT_LINE = /^\s*import\s+(?:type\s+)?[\s\S]+?\s+from\s+['"][^'"]+['"]\s*;?\s*(?:\/\/.*)?$/;
const SIDE_EFFECT_IMPORT = /^\s*import\s+['"][^'"]+['"]\s*;?\s*(?:\/\/.*)?$/;
const USE_STRICT = /^\s*['"]use strict['"]\s*;?\s*(?:\/\/.*)?$/;

/**
 * Parses git conflict markers (2-way or diff3) from `text`.
 * @param {string} text
 * @returns {{ lines: string[], hunks: Array<{ start: number, end: number, ours: string[], base: string[]|null, theirs: string[] }>, valid: boolean }}
 */
export function parseConflictHunks(text) {
  const raw = String(text ?? '');
  const lines = raw.split('\n');
  const hunks = [];
  let cur = null;
  let section = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('<<<<<<<')) {
      if (cur) return { lines, hunks: [], valid: false };
      cur = { start: i, end: -1, ours: [], base: null, theirs: [] };
      section = 'ours';
    } else if (line.startsWith('|||||||')) {
      if (!cur || section !== 'ours') return { lines, hunks: [], valid: false };
      cur.base = [];
      section = 'base';
    } else if (line.startsWith('=======') && /^={7,}$/.test(line.trimEnd())) {
      if (!cur || (section !== 'ours' && section !== 'base')) return { lines, hunks: [], valid: false };
      section = 'theirs';
    } else if (line.startsWith('>>>>>>>')) {
      if (!cur || section !== 'theirs') return { lines, hunks: [], valid: false };
      cur.end = i;
      hunks.push(cur);
      cur = null;
      section = null;
    } else if (cur) {
      cur[section].push(line);
    }
  }
  if (cur) return { lines, hunks: [], valid: false };
  return { lines, hunks, valid: true };
}

/** True when `sub` appears in `arr` in order (every element preserved unchanged). */
function isSubsequence(sub, arr) {
  let j = 0;
  for (let i = 0; i < arr.length && j < sub.length; i++) {
    if (arr[i] === sub[j]) j++;
  }
  return j === sub.length;
}

/**
 * True when both sides only added lines (no base line was deleted or edited). Requires diff3 `base` section.
 */
export function isAddOnly(ours, base, theirs) {
  if (base === null) return false;
  if (base.length === 0) return true;
  return isSubsequence(base, ours) && isSubsequence(base, theirs);
}

/**
 * Keeps `ours` then `theirs`, deduplicating non-blank lines while preserving blank separator lines
 * (avoiding double blank lines at the seam).
 */
export function unionLines(ours, theirs) {
  const seen = new Set();
  const out = [];
  for (const line of ours) {
    out.push(line);
    if (line.trim()) seen.add(line);
  }
  for (const line of theirs) {
    if (line.trim()) {
      if (seen.has(line)) continue;
      seen.add(line);
      out.push(line);
    } else if (!out.length || out[out.length - 1].trim()) {
      out.push(line);
    }
  }
  return out;
}

/** Keeps each side's Markdown additions between their original base lines, including repeated lines. */
function unionPrdLines(ours, base, theirs) {
  const out = [];
  let o = 0, t = 0;
  for (const line of base) {
    while (ours[o] !== line) out.push(ours[o++]);
    while (theirs[t] !== line) out.push(theirs[t++]);
    out.push(line);
    o++;
    t++;
  }
  return out.concat(ours.slice(o), theirs.slice(t));
}

/** True when `lines` (the file above a conflict hunk) consists only of module preamble and imports. */
export function isImportPreamble(lines) {
  let inBlock = false;
  let inImport = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (inBlock) {
      if (trimmed.includes('*/')) inBlock = false;
      continue;
    }
    if (inImport) {
      if (/\bfrom\s+['"][^'"]+['"]\s*;?\s*(?:\/\/.*)?$/.test(trimmed)) inImport = false;
      continue;
    }
    if (!trimmed) continue;
    if (i === 0 && trimmed.startsWith('#!')) continue;
    if (trimmed.startsWith('//')) continue;
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlock = true;
      continue;
    }
    if (USE_STRICT.test(trimmed)) continue;
    if (IMPORT_LINE.test(trimmed) || SIDE_EFFECT_IMPORT.test(trimmed)) continue;
    if (/^import\b/.test(trimmed)) {
      // Multi-line import statement (e.g. `import {\n  a,\n} from './x.mjs';`).
      inImport = true;
      continue;
    }
    return false;
  }
  return !inBlock && !inImport;
}

/**
 * Resolves `text` if every conflict hunk is an add-only hunk in either:
 * - the root PRD.md or a file matching `union` (the repo's `unionGlobs`), or
 * - a JS/TS import block at the top of the module (all non-blank lines are `import … from`).
 * Returns the resolved file text, or null if any hunk is a real conflict.
 * @param {string} file
 * @param {string} text
 * @param {{ union?: boolean }} [opts]
 * @returns {string|null}
 */
export function resolveConflictText(file, text, { union = false } = {}) {
  const { lines, hunks, valid } = parseConflictHunks(text);
  if (!valid || !hunks.length) return null;
  const prd = file === 'PRD.md';
  const jsImport = !union && IMPORT_EXT.test(file);
  if (!prd && !union && !jsImport) return null;

  const out = [];
  let cursor = 0;
  for (const h of hunks) {
    if (!isAddOnly(h.ours, h.base, h.theirs)) return null;
    for (let i = cursor; i < h.start; i++) out.push(lines[i]);
    if (jsImport) {
      const nonBlank = [...h.ours, ...(h.base || []), ...h.theirs].filter(l => l.trim());
      if (!nonBlank.length || !nonBlank.every(l => IMPORT_LINE.test(l))) return null;
      if (!isImportPreamble(out)) return null;
    }
    out.push(...(prd ? unionPrdLines(h.ours, h.base, h.theirs) : unionLines(h.ours, h.theirs)));
    cursor = h.end + 1;
  }
  for (let i = cursor; i < lines.length; i++) out.push(lines[i]);
  return out.join('\n');
}

/**
 * Extracts conflict hunks from `text` with `context` surrounding lines for a rebaser's brief.
 * @param {string} text
 * @param {{ context?: number }} [opts]
 * @returns {string}
 */
export function extractConflictHunks(text, { context = 3 } = {}) {
  const { lines, hunks, valid } = parseConflictHunks(text);
  if (!valid || !hunks.length) return String(text || '').slice(0, 4000);
  const ranges = [];
  for (const h of hunks) {
    const s = Math.max(0, h.start - context);
    const e = Math.min(lines.length - 1, h.end + context);
    if (ranges.length && s <= ranges[ranges.length - 1][1] + 1) ranges[ranges.length - 1][1] = e;
    else ranges.push([s, e]);
  }
  return ranges.map(([s, e]) => `@@ lines ${s + 1}-${e + 1} @@\n${lines.slice(s, e + 1).join('\n')}`).join('\n\n');
}

const fenceFor = (text) => '`'.repeat(Math.max(3, ...(String(text).match(/`+/g) || []).map(s => s.length + 1)));

/** Formats a repo's test commands from hauptling.json / detect.mjs for the rebaser brief. */
export function formatTestInstructions(cfg) {
  if (!cfg || typeof cfg !== 'object') return 'Run the tests for the files you touched using the repo\'s usual test command.';
  const lines = [];
  const cmd = (v) => (Array.isArray(v) ? v.join(' ') : typeof v === 'string' ? v : null);
  const test = cmd(cfg.test);
  const related = cmd(cfg.related);
  const host = cmd(cfg.host);
  const gpu = cmd(cfg.gpu);
  if (test) lines.push(`- Test command: \`${test}\``);
  if (related) lines.push(`- Related tests: \`${related}\``);
  if (host) lines.push(`- Host suite (run via \`hauptling test request --host\` if needed): \`${host}\``);
  if (gpu) lines.push(`- GPU suite (run via \`hauptling test request --gpu\` if needed): \`${gpu}\``);
  if (!lines.length) return 'Run the tests for the files you touched using the repo\'s usual test command.';
  lines.push('- Run only the tests for the files you touched (don\'t run the whole suite unless quick); the merge gate runs the full suite after you report.');
  return lines.join('\n');
}

/**
 * Builds the brief for a fresh cheap rebaser worker.
 * @param {{
 *   impl: { id: string, title?: string, branch: string, base: string, pr_number?: number|null, brief?: string, report?: string },
 *   conflicts: Array<{ file: string, hunks: string }>,
 *   ownPr?: { title?: string, body?: string }|null,
 *   basePrs?: Array<{ sha?: string, number?: number|null, title?: string, body?: string }>,
 *   testCfg?: object|null,
 *   gateFailure?: string|null,
 *   cap?: number,
 * }} opts
 */
export function buildRebaseBrief({ impl, conflicts = [], ownPr = null, basePrs = [], testCfg = null, gateFailure = null, cap = HUNKS_CAP }) {
  const title = (impl.title || impl.id).replace(/^Rebase:\s*/i, '');
  const parts = [
    `# Rebase: ${title}`,
    `You are a fresh rebaser resolving a merge conflict on branch \`${impl.branch}\` (base \`${impl.base}\`) for task \`${impl.id}\`.`,
    [
      '## What to do',
      `- Your clone is checked out on \`${impl.branch}\`. Run \`git fetch origin ${impl.base} && git rebase origin/${impl.base}\` (unless the branch is already rebased onto \`origin/${impl.base}\` and you are fixing a gate failure).`,
      '- Resolve every conflict preserving both sides\' intent and any "Decisions and why" notes below. Do not rewrite unrelated code.',
      '- After the first exact-text edit mismatch on a conflict hunk, stop retrying whitespace-sensitive replacements: inspect the actual conflict marker line numbers (`grep -n \'^<<<<<<<\\|^=======\\|^>>>>>>>\' <file>`), apply a line-range patch anchored to those marker lines, and check the resolved hunk and any remaining markers before continuing.',
      '- If `.hauptling/decisions.md` conflicts, merge the independent notes from both sides into the resolved file. Do not run `git checkout --ours` or `--theirs` on it. Do not choose one whole side or discard either side\'s intent: edit the conflict markers so both sides\' notes remain, reconcile duplicates, and ask for help if notes contradict.',
      '- Finish resolving conflicts and complete the rebase (`git add … && git rebase --continue`). Before choosing tests, list every path the branch changes against the final base (`git diff --name-only origin/' + impl.base + '...HEAD`), not just the files that conflicted or the tests you saw first; include every changed test file in the run. Then run the affected tests on the resulting HEAD; earlier test results do not count after a conflict resolution. Include the tested HEAD SHA in your report: `hauptling report "<what you resolved and tested HEAD <sha>, ≤300 chars>"`. `report` pushes the branch, so do not push separately.',
      '- If you cannot resolve the conflict safely (contradictory requirements, unclear intent, or you are unsure), abort any rebase (`git rebase --abort`) and run `hauptling report --status partial "<why you cannot resolve, ≤300 chars>"`. The original implementer will be woken.',
    ].join('\n'),
  ];

  if (gateFailure) {
    parts.push(`## Gate failure to fix\n\nThe previous rebase resolution failed the merge gate:\n\n${String(gateFailure).trim().slice(0, 4000)}`);
  }

  const ownBody = (ownPr?.body || '').trim()
    || [impl.brief ? `Task brief:\n${impl.brief.trim()}` : '', impl.report ? `Implementer report:\n${impl.report.trim()}` : ''].filter(Boolean).join('\n\n')
    || '(no description)';
  parts.push(`## This PR (${impl.pr_number ? `#${impl.pr_number}: ` : ''}${ownPr?.title || title})\n\n${ownBody.slice(0, 8000)}`);

  if (basePrs.length) {
    const rendered = basePrs.map(p => {
      const head = `### ${p.number ? `PR #${p.number}` : p.sha ? p.sha.slice(0, 8) : 'Base change'}${p.title ? `: ${p.title}` : ''}`;
      return `${head}\n\n${(p.body || '(no description)').trim().slice(0, 4000)}`;
    }).join('\n\n');
    parts.push(`## Conflicting change(s) on \`${impl.base}\`\n\n${rendered}`);
  } else {
    parts.push(`## Conflicting change(s) on \`${impl.base}\`\n\nInspect with \`git log --stat $(git merge-base HEAD origin/${impl.base})..origin/${impl.base}\`.`);
  }

  parts.push(`## Test instructions\n\n${formatTestInstructions(testCfg)}`);

  if (conflicts.length) {
    let used = 0;
    const shown = [];
    const omitted = [];
    for (const c of conflicts) {
      const body = String(c.hunks || '').trim();
      const fence = fenceFor(body);
      const block = `### \`${c.file}\`\n\n${fence}\n${body}\n${fence}`;
      if (used + block.length > cap && shown.length) { omitted.push(c.file); continue; }
      used += block.length;
      shown.push(block);
    }
    const tail = omitted.length ? `\n\nOmitted (over cap): ${omitted.join(', ')}. Inspect after \`git rebase origin/${impl.base}\`.` : '';
    parts.push(`## Conflict hunks\n\n${shown.join('\n\n')}${tail}`);
  }

  return parts.join('\n\n');
}
