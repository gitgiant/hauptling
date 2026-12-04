/**
 * Length limits for agent-to-agent text (PRD "Concise agent-to-agent text").
 */

/** A brief over this many bytes (2 KB) should point at the PRD section instead of copying it. */
export const BRIEF_BYTES = 2048;
/** A handoff note over these limits is too long for the next session to read (HANDOFF.md's limits). */
export const HANDOFF_LINES = 30;
export const HANDOFF_CHARS = 2500;
export const HANDOFF_LINE_CHARS = 200;

/** The warning for a brief over 2 KB, or null. */
export function briefWarning(text) {
  const bytes = Buffer.byteLength(String(text ?? ''), 'utf8');
  return bytes > BRIEF_BYTES
    ? `warning: the brief is ${bytes} bytes (over 2 KB): point at the PRD section instead of copying it`
    : null;
}

/** The validation error for a handoff note over any limit, or null. */
export function handoffWarning(text) {
  const s = String(text ?? '');
  const rows = s.split('\n');
  const lines = rows.length;
  const chars = s.length;
  if (lines > HANDOFF_LINES) return `handoff note exceeds ${HANDOFF_LINES} lines (has ${lines})`;
  if (chars > HANDOFF_CHARS) return `handoff note exceeds ${HANDOFF_CHARS} characters (has ${chars})`;
  const longLine = rows.findIndex(line => line.length > HANDOFF_LINE_CHARS);
  if (longLine >= 0) return `handoff note line ${longLine + 1} exceeds ${HANDOFF_LINE_CHARS} characters (has ${rows[longLine].length})`;
  return null;
}
