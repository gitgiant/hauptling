// Broker uses of the decision models (PRD "Decision models": failure-class fallback, stuck screens, broker choices,
// report checks). Pure helpers: question ids, states, the questions built per call, and when an answer may act.
// core.mjs asks (`local.decide`), acts and labels. Every use is advisory (logged only) until its question is calibrated.
import { createHash } from 'node:crypto';
import { FAILURE_CLASSES } from './rules.mjs';
import { ADVISORY_UNDER, CHOICE_MAX, loadCatalogue } from './decisions.mjs';

export const FAILURE_CLASS = 'failure-class';
export const GATE_CLASS = 'gate-class';
export const SCREEN_STATE = 'screen-state';
export const DIFFICULTY = 'task-difficulty';
export const PROPOSAL_MATCH = 'proposal-match';
/** Report checks: question id → the words of the hold ("report check: <words>"). */
export const REPORT_CHECKS = { 'report-unfinished': 'admits unfinished work', 'report-untested': "claims tests it didn't run" };

/** The classes the failure-class question picks from: rules.mjs's, plus `other` (none of them). */
export const FAILURE_OPTIONS = [...FAILURE_CLASSES.map(c => c.cls), 'other'];
/** Gate-output classes that are rerun once rather than sent back to the worker. */
export const RERUN_CLASSES = ['flaky', 'infra'];
/** Per-use timeouts (ms): a deferred event or a watch pass waits this long at most. */
export const TIMEOUT_MS = { failure: 10e3, gate: 15e3, screen: 10e3, difficulty: 10e3, proposal: 20e3, report: 20e3 };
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

/** The state of the proposal-match question: a new proposal's failure. */
export const proposalState = (p) => `Title: ${p.title}\nRubric: ${p.rubric}\nFailure mode: ${p.failure_mode}\nCause: ${p.cause}\nSuggested change: ${p.suggested}`.slice(0, 6000);

/** The state of the report checks: the report and the branch's diff stat. */
export const reportState = (report, stat) => `Report:\n${String(report ?? '').slice(0, 2000)}\n\nDiff stat:\n${tail(stat || '(no diff stat)', 4000)}`;

/** A report check's cache key: the head and the report text (a new report, even on the same head, is checked again). */
export const reportSig = (sha, report) => createHash('sha1').update(`${sha}\n${report ?? ''}`).digest('hex').slice(0, 16);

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
