// Wake filter (PRD "Decision models for agent-to-agent traffic", item 1): which delegator events a local decision model
// may hold back as quiet. Pure helpers; core.mjs asks (`local.decide`), holds or wakes, and labels.
/** The catalogue question (decisions/delegator-must-act.json). */
export const WAKE_QUESTION = 'delegator-must-act';
/** Event kinds that are asked: the waking kinds that are not deterministic. Everything else keeps its wake rule. */
export const ASKED_KINDS = new Set(['report', 'question']);
/** How long the model may hold up a waking event before it is sent unasked (ms). */
export const WAKE_TIMEOUT_MS = 10e3;
/** A held or woken event is labelled this long after the delegator read it (ms). */
export const WAKE_LABEL_MS = 10 * 60e3;
/** Characters of an event's text the question reads. */
export const WAKE_STATE_MAX = 2000;

/** The question for an event kind, or null when its wake rule is deterministic. */
export const askedQuestion = (kind) => (ASKED_KINDS.has(kind) ? WAKE_QUESTION : null);

/** The state of the question: the kind, the worker and the event's text. */
export const wakeState = ({ kind, agent, text }) => `Event: ${kind}\nWorker: ${agent}\nText: ${String(text ?? '').slice(0, WAKE_STATE_MAX)}`;

/** Held as quiet only when the answer acts (calibrated, sure) and says no. While advisory it never does. */
export const quietByAnswer = (a) => Boolean(a && !a.fallback && a.sure && a.answer === 'no');

/**
 * The label of a read event: yes when the delegator ran a command naming the worker within WAKE_LABEL_MS of reading
 * it, no when it did not, null while that window is still open. `touches` = [{at (ms), text}] of the delegator's calls.
 */
export function wakeTruth({ agent, readAt, touches = [], now = Date.now() }) {
  if (now < readAt + WAKE_LABEL_MS) return null;
  const named = touches.some(t => t.at >= readAt && t.at <= readAt + WAKE_LABEL_MS && agent && String(t.text).includes(agent));
  return named ? 'yes' : 'no';
}
