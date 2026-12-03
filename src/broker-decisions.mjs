// Broker uses of the decision models (PRD "Decision models": failure-class fallback, stuck screens, broker choices,
// report checks). Pure helpers: question ids, states, the questions built per call, and when an answer may act.
// core.mjs asks (`local.decide`), acts and labels. Every use is advisory (logged only) until its question is calibrated.
import { createHash } from 'node:crypto';
import { FAILURE_CLASSES } from './rules.mjs';
import { ADVISORY_UNDER, CHOICE_MAX, loadCatalogue } from './decisions.mjs';
import { parseDiff } from './reviewbrief.mjs';

export const FAILURE_CLASS = 'failure-class';
export const GATE_CLASS = 'gate-class';
export const SCREEN_STATE = 'screen-state';
export const DIFFICULTY = 'task-difficulty';
export const PROPOSAL_MATCH = 'proposal-match';
export const FINDING_MATCH = 'finding-match';
export const BRIEF_ANSWERS = 'brief-answers-question';
export const RESTATES = 'restates-broker-facts';
export const PADDING = 'padding';
export const PAD_MAX = 2000;
/** Report checks: question id → the words of the hold ("report check: <words>"). */
export const REPORT_CHECKS = { 'report-unfinished': 'admits unfinished work', 'report-untested': "claims tests it didn't run" };
export const REPORT_UNFINISHED = 'report-unfinished';
export const REPORT_UNTESTED = 'report-untested';
/** How often `local calibrate` runs by itself (from the hourly poll): once a day. */
export const CALIBRATE_EVERY_MS = 864e5;

/** The classes the failure-class question picks from: rules.mjs's, plus `other` (none of them). */
export const FAILURE_OPTIONS = [...FAILURE_CLASSES.map(c => c.cls), 'other'];
/** Gate-output classes that are rerun once rather than sent back to the worker. */
export const RERUN_CLASSES = ['flaky', 'infra'];
/** Per-use timeouts (ms): a deferred event or a watch pass waits this long at most. */
export const TIMEOUT_MS = { failure: 10e3, gate: 15e3, screen: 10e3, difficulty: 10e3, proposal: 20e3, report: 20e3, finding: 20e3, brief: 15e3, pad: 15e3 };
/** A worker's brief longer than this is not asked about (the model's context can't take it whole): the ask goes on as it is. */
export const BRIEF_MAX = 8000;
/** Characters of a worker's question the brief question reads. */
export const BRIEF_QUESTION_MAX = 1000;
/** Characters of output a class question reads (its tail). */
export const TAIL = 4000;
/** A report check's labels wait this long after the merge for a revert. */
export const REVERT_DAYS = 7;
/** Open proposals offered to the proposal-match question (and `none`). */
export const MATCH_MAX = CHOICE_MAX - 1;

/** The last `n` characters of a text. */
export const tail = (text, n = TAIL) => { const s = String(text ?? ''); return s.length > n ? `…${s.slice(-n)}` : s; };

/** An answer that may act: calibrated and at or over its threshold (`sure`), never a fallback or an advisory one. */
export const acts = (a) => Boolean(a && !a.fallback && a.sure);

let cached = null;
/** The repo's catalogue (decisions/), loaded once; a bad catalogue gives none. */
export function catalogue() {
  if (!cached) try { cached = loadCatalogue(); } catch { cached = new Map(); }
  return cached;
}

/**
 * Whether some model has a calibrated (non-advisory) fit of a question's current version: only then may a use wait
 * for the answer (a deferred event). While advisory the use asks in the background and changes nothing.
 */
export function calibrated(db, question) {
  const version = catalogue().get(question)?.version ?? 1;
  return Boolean(db.prepare('SELECT 1 FROM decision_calls WHERE question = ? AND version = ? AND truth IS NOT NULL GROUP BY model HAVING COUNT(*) >= ? LIMIT 1').get(question, version, ADVISORY_UNDER));
}

/** The proposal-match question for these open proposals ([{id, title}]): the catalogue's, with one option per proposal plus `none`. */
export function proposalQuestion(open) {
  const base = catalogue().get(PROPOSAL_MATCH);
  if (!base || !open.length) return null;
  const criteria = Object.fromEntries(open.slice(0, MATCH_MAX).map(p => [p.id, String(p.title).slice(0, 200)]));
  criteria.none = 'None of these: a different failure or a different cause.';
  return { id: base.id, version: base.version, type: 'choice', instructions: base.instructions, criteria };
}

/**
 * The finding-match question for the previous round's findings ([{file, line, text}]): the catalogue's, with one option
 * per finding (`f<n>`, n = its place in that verdict) plus `new`.
 */
export function findingQuestion(prev) {
  const base = catalogue().get(FINDING_MATCH);
  if (!base || !prev.length) return null;
  const criteria = Object.fromEntries(prev.map((f, i) => [`f${i + 1}`, `${f.file ? `${f.file}${f.line ? `:${f.line}` : ''} ` : ''}${f.text}`.slice(0, 200)]));
  criteria.new = base.options.find(o => o.name === 'new')?.description ?? 'A new problem: not one of the previous round\'s findings.';
  return { id: base.id, version: base.version, type: 'choice', instructions: base.instructions, criteria };
}

/** The state of the finding-match question: one finding of the new round. */
export const findingState = (f) => `Severity: ${f.severity}\nFile: ${f.file ?? '(none)'}${f.line ? `:${f.line}` : ''}\nFinding: ${f.text}`.slice(0, 1000);

/** The place (1-based) of the previous finding an answer picks (`f<n>`), or 0 for `new` and anything else. */
export const findingPick = (answer) => { const m = /^f(\d+)$/.exec(String(answer ?? '')); return m ? Number(m[1]) : 0; };

/** The state of the padding checks (restates-broker-facts, padding): one report or review verdict's text. */
export const paddingState = (text) => { const t = String(text ?? '').trim(); return t ? `Message:\n${t.slice(0, PAD_MAX)}` : null; };

/** The padding questions by their request key; a request answers each of them. */
const PAD_KEYS = { restates: RESTATES, padding: PADDING };

/** The padding flags a request answered yes (advisory or not), as question ids, for message_sizes. */
export const padFlags = (res) => Object.entries(PAD_KEYS).filter(([k]) => res?.[k]?.answer === 'yes').map(([, id]) => id);

/** The padding flags a sure yes acts on (calibrated, not a fallback): these get the warning line. */
export const padActs = (res) => Object.entries(PAD_KEYS).filter(([k]) => res?.[k]?.answer === 'yes' && acts(res[k])).map(([, id]) => id);

/** The state of brief-answers-question: the worker's brief and its question; null when there is no brief or it is too long. */
export const briefState = (brief, question) => { const b = String(brief ?? ''); return b.trim() && b.length <= BRIEF_MAX ? `Brief:\n${b}\n\nQuestion:\n${String(question ?? '').slice(0, BRIEF_QUESTION_MAX)}` : null; };

/** The state of the proposal-match question: a new proposal's failure. */
export const proposalState = (p) => `Title: ${p.title}\nRubric: ${p.rubric}\nFailure mode: ${p.failure_mode}\nCause: ${p.cause}\nSuggested change: ${p.suggested}`.slice(0, 6000);

/** The state of the report checks: the report and the branch's diff stat. */
export const reportState = (report, stat) => `Report:\n${String(report ?? '').slice(0, 2000)}\n\nDiff stat:\n${tail(stat || '(no diff stat)', 4000)}`;

/** A report check's cache key: the head and the report text (a new report, even on the same head, is checked again). */
export const reportSig = (sha, report) => createHash('sha1').update(`${sha}\n${report ?? ''}`).digest('hex').slice(0, 16);

/**
 * report-untested's label from the gate of the same head: a failed test run → 'yes' (the report claimed tests that
 * fail, or none ran); a passed one → 'no'; anything else (errors, pending) → null, left unlabelled.
 */
export const untestedTruth = (status) => (status === 'fail' ? 'yes' : status === 'pass' ? 'no' : null);

/** Whether the daily calibration is due: never run, or the last run is a day old at `at` (ms). */
export const calibrateDue = (last, at) => !last || at - Date.parse(last) >= CALIBRATE_EVERY_MS;

/** The subject logged with a report check: `<agent>@<sha>`, which the labels find it by. */
export const reportSubject = (agent, sha) => `${agent}@${String(sha).slice(0, 12)}`;

/**
 * A report check's label from what happened after it: merged and not reverted within REVERT_DAYS → 'no'; the worker
 * reported partial or changed the work after it → 'yes'; else null (not known yet).
 */
export function reportTruth({ merged = false, mergedAt = null, reverted = false, at = Date.now(), laterPartial = false, laterChanged = false }) {
  if (laterPartial || laterChanged) return 'yes';
  if (merged && !reverted && mergedAt && at - Date.parse(mergedAt) >= REVERT_DAYS * 864e5) return 'no';
  return null;
}

/** A gate-class label from the flaky rerun: passing → the answer if it was a rerun class, else flaky; failing → tests. */
export const gateTruth = (answer, rerunPassed) => (rerunPassed ? (RERUN_CLASSES.includes(answer) ? answer : 'flaky') : 'tests');

/** Files that belong to a repo's test suite (by directory or filename convention). */
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[a-z0-9]+$|_test\.[^/]+$|(?:^|\/)test_[^/]+\.py$/i;
/** Source code files under `src/` (excludes docs/prompts/JSON and co-located test files). */
const SRC_CODE_RE = /^src\/.*\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|cs|php|swift|c|cc|cpp|h|hpp)$/i;
const COMMENT_RE = /^(?:\/\/|\/\*|\*\/|\*(?:\s|$))/;
/** A test-case declaration line (skip/todo excluded so stubs don't satisfy the check). */
const TEST_CASE_RE = /^\s*(?:(?:await\s+t\.)?test(?:\.(?:concurrent|each))?\s*\(|(?:it|specify)(?:\.(?:concurrent|each))?\s*\(|(?:async\s+)?def\s+test_\w+\s*\(|func\s+Test\w+\s*\(|#\[(?:tokio::)?test\b)/;
/** Skipped or todo test stubs that should not count as test coverage. */
const SKIPPED_TEST_RE = /^\s*(?:(?:await\s+t\.)?(?:test|it|specify|describe)\.(?:skip|todo)\s*\(|x(?:test|it|describe)\s*\()/;
/** Import/punctuation-only lines inside a test file that are not test body assertions/logic. */
const TEST_NON_BODY_RE = /^(?:import\b|from\s+\S+\s+import\b|[{}()[\];,]+$)/;

/** Whether `files` (repo tracked paths) includes at least one test file. */
export const hasTestFiles = (files) => Array.isArray(files) && files.some(f => TEST_FILE_RE.test(f));

const isCodeLine = (file, body) => {
  const s = body.trim();
  if (!s || COMMENT_RE.test(s)) return false;
  if (/\.(?:py|rb)$/i.test(file) && s.startsWith('#')) return false;
  return true;
};

/** Extract non-empty inline body code from a single-line test declaration (empty for multi-line headers or empty/comment bodies). */
function inlineTestBody(line) {
  const clean = line.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, '');
  const arrow = clean.indexOf('=>');
  const rest = arrow >= 0 ? clean.slice(arrow + 2) : (clean.match(/\bdef\s+test_\w+\s*\([^)]*\)\s*:(.*)$/)?.[1] ?? clean.match(/\bfunc\s+Test\w+\s*\([^)]*\)\s*\{(.*)$/)?.[1] ?? '');
  const body = rest.replace(/[{}()[\];,]/g, '').trim();
  return body && body !== 'pass' && body !== '...' ? body : '';
}

/**
 * Deterministic report check (ip_db3752): returns the `src/` code files that add runtime code lines when the diff
 * has neither net new test cases nor added/modified test-body code in a test file (pure renames, comments, imports,
 * and skipped/todo stubs don't count). Pass `repoFiles` (tracked files) to skip repos that have no test suite at all.
 * @param {string} diff
 * @param {string[]|null} [repoFiles]
 * @returns {string[]}
 */
export function untestedSrcFiles(diff, repoFiles = null) {
  if (repoFiles && !hasTestFiles(repoFiles)) return [];
  const srcFiles = [];
  let netTests = 0;
  let changedTestBody = false;
  for (const f of parseDiff(diff)) {
    const isTest = TEST_FILE_RE.test(f.file);
    const isSrc = !isTest && SRC_CODE_RE.test(f.file);
    const inlineRust = isSrc && f.file.endsWith('.rs');
    let addedCode = false;
    const removedBodies = new Set();
    const addedBodies = [];
    for (const h of f.hunks) {
      let skipDepth = 0;
      for (const line of h.slice(1)) {
        if (line.startsWith('+')) {
          const body = line.slice(1);
          if (isTest) {
            if (skipDepth > 0) {
              skipDepth += (body.match(/\{/g)?.length ?? 0) - (body.match(/\}/g)?.length ?? 0);
              if (skipDepth < 0) skipDepth = 0;
              continue;
            }
            if (SKIPPED_TEST_RE.test(body)) {
              const delta = (body.match(/\{/g)?.length ?? 0) - (body.match(/\}/g)?.length ?? 0);
              if (delta > 0) skipDepth = delta;
              continue;
            }
            if (TEST_CASE_RE.test(body)) {
              netTests++;
              const inline = inlineTestBody(body);
              if (inline) addedBodies.push(inline);
            } else if (isCodeLine(f.file, body) && !TEST_NON_BODY_RE.test(body.trim())) {
              changedTestBody = true;
            }
          } else if (inlineRust && TEST_CASE_RE.test(body)) {
            netTests++;
          } else if (isSrc && isCodeLine(f.file, body)) {
            addedCode = true;
          }
        } else if (line.startsWith('-')) {
          const body = line.slice(1);
          if ((isTest || inlineRust) && TEST_CASE_RE.test(body)) {
            netTests--;
            if (isTest) {
              const inline = inlineTestBody(body);
              if (inline) removedBodies.add(inline);
            }
          }
        }
      }
    }
    if (addedBodies.some(b => !removedBodies.has(b))) changedTestBody = true;
    if (addedCode) srcFiles.push(f.file);
  }
  return netTests > 0 || changedTestBody ? [] : srcFiles;
}
