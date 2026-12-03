/**
 * Length limits for agent-to-agent text (PRD "Concise agent-to-agent text"). Warnings only: the caller prints them and
 * sends the text anyway.
 */

/** A brief over this many bytes (2 KB) should point at the PRD section instead of copying it. */
export const BRIEF_BYTES = 2048;
/** A handoff note over these limits is too long for the next session to read (HANDOFF.md's limits). */
export const HANDOFF_LINES = 30;
export const HANDOFF_CHARS = 2500;

/** The warning for a brief over 2 KB, or null. */
export function briefWarning(text) {
  const bytes = Buffer.byteLength(String(text ?? ''), 'utf8');
  return bytes > BRIEF_BYTES
    ? `warning: the brief is ${bytes} bytes (over 2 KB): point at the PRD section instead of copying it`
    : null;
}

/** The warning for a handoff note over 30 lines or 2500 characters, or null. */
export function handoffWarning(text) {
  const s = String(text ?? '');
  const lines = s.split('\n').length;
  const chars = s.length;
  if (lines <= HANDOFF_LINES && chars <= HANDOFF_CHARS) return null;
  return `warning: the handoff note is ${lines} lines and ${chars} characters (limits: ${HANDOFF_LINES} lines, ${HANDOFF_CHARS} characters): prune it to what the next session cannot find elsewhere`;
}
