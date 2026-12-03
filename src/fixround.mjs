/*
 * Lean fix rounds (PRD "Lean fix rounds"): when a reported implementer is woken for more work (review changes, a
 * failed gate or CI, a rebase, mail), avoid resuming a bloated session as-is:
 *   - Under `fixContextK` (default 100k tokens): resume as before.
 *   - Over `fixContextK`: have the CLI compact first (`/compact <focus>`), wait for context to drop, then deliver.
 *   - No compaction, lost session, or compaction failure: start fresh on the same branch with the brief, the
 *     implementer's "Decisions and why" handoff note (≤ 15 lines), the findings/mail and `git diff --stat`.
 */

/** Kept out of git with the rest of .hauptling/ (CLONE_EXCLUDES); written by an implementer before reporting. */
export const DECISIONS_NOTE = '.hauptling/decisions.md';
export const DECISIONS_MAX_LINES = 15;
export const DECISIONS_MAX_CHARS = 2400;

/** Preamble for a still-running reported implementer restarted fresh to keep fix-round context small. */
export const FIX_FRESH_PREAMBLE = 'You were woken after your report in a fresh session to keep your context small; continue from the current state of the branch and working tree.';

/** Explicit compaction error lines on a CLI screen: fail fast instead of waiting out the full timeout. */
export const COMPACT_ERROR_RE = /\b(failed to compact|error compacting|cannot compact|compaction failed|unknown command[:\s]+['"`]?\/compact)\b/i;

/** Screen markers saying compaction is still running. */
export const COMPACTING_RE = /\bcompacting\b/i;

/**
 * Normalizes a "Decisions and why" handoff note: strips blank edges and a redundant leading heading, and caps it
 * at DECISIONS_MAX_LINES lines and DECISIONS_MAX_CHARS characters. Empty input returns ''.
 */
export function normalizeDecisions(text) {
  let raw = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!raw) return '';
  let lines = raw.split('\n');
  if (/^#{1,6}\s*decisions\s+and\s+why\b/i.test(lines[0].trim())) lines.shift();
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  if (!lines.length) return '';
  const capped = lines.slice(0, DECISIONS_MAX_LINES).map(l => l.trimEnd()).join('\n');
  return capped.length > DECISIONS_MAX_CHARS ? capped.slice(0, DECISIONS_MAX_CHARS).trimEnd() : capped;
}

/** PR description for an implementer: report summary, optional stack/partial notes, "Decisions and why", worker line. */
export function prBody(a, { stackedNote = '', decisions = '', partial = false } = {}) {
  const parts = [`${a.report || ''}${stackedNote || ''}`.trim()].filter(Boolean);
  if (partial) parts.push('Partial: the worker says this is not finished; it is not merged from this report.');
  const note = normalizeDecisions(decisions);
  if (note) parts.push(`## Decisions and why\n\n${note}`);
  parts.push(`Worker: ${a.id} (hauptling)`);
  return parts.join('\n\n');
}

/** Whether a vendor can resume a saved session after parking (matches sessions.mjs and core.mjs workerOptions). */
export const canResumeSession = (vendor) => ['claude', 'codex', 'local'].includes(vendor);

/**
 * The interactive compaction command to type into `vendor`'s tmux, or null when the CLI has none.
 * Claude Code, Codex and pi (`local`) accept `/compact <focus>`. agy's `/compact <msg>` runs `<msg>` as a
 * follow-up user turn after compacting, so agy gets bare `/compact` (and parked agy has no saved session so it
 * always takes the fresh path).
 */
export function compactCommand(vendor, focus = '') {
  const clean = String(focus || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  if (vendor === 'claude' || vendor === 'codex' || vendor === 'local') return clean ? `/compact ${clean}` : '/compact';
  if (vendor === 'agy') return '/compact';
  return null;
}

/** One-line compaction focus naming the coming work. */
export function compactFocus({ why = '', base = '', mailLines = [] } = {}) {
  const w = String(why || '').toLowerCase();
  if (w.includes('review')) return 'Keep decisions, invariants, and tests needed to address review changes';
  if (w.includes('gate')) return 'Keep decisions, code context, and tests needed to fix the gate failure';
  if (w.includes('ci')) return 'Keep decisions, code context, and tests needed to fix the CI failure';
  if (w.includes('merge') || w.includes('rebase') || w.includes('restack') || w.includes('push')) {
    return `Keep branch changes and decisions needed to rebase onto ${base || 'base'}`;
  }
  const gist = String(mailLines[0] || why || 'follow-up work').replace(/\s+/g, ' ').trim().slice(0, 100);
  return `Keep task decisions, invariants, and tests needed for: ${gist}`;
}

/**
 * Picks how to wake a reported implementer:
 *   - `{ mode: 'fresh', reason: 'no-session' }` when parked with no resumable session
 *   - `{ mode: 'resumed' }` when live context is unknown or at/under `limitK` thousand tokens
 *   - `{ mode: 'compact', command }` when over threshold and the vendor supports compaction
 *   - `{ mode: 'fresh', reason: 'no-compaction' }` when over threshold and the vendor has no compaction
 */
export function chooseWakeMode({ vendor, hasSession = true, contextTokens = null, limitK = 100, parked = true, focus = '' }) {
  if (parked && (!hasSession || !canResumeSession(vendor))) return { mode: 'fresh', reason: 'no-session' };
  const limit = Number(limitK) * 1000;
  if (contextTokens == null || !(contextTokens > limit)) return { mode: 'resumed' };
  const command = compactCommand(vendor, focus);
  if (!command) return { mode: 'fresh', reason: 'no-compaction' };
  return { mode: 'compact', command };
}

/** Formats review findings (from the latest `changes` verdict) into readable lines. */
export function formatFindings(review) {
  if (!review) return '';
  let list = [];
  try { list = typeof review.findings === 'string' ? JSON.parse(review.findings || '[]') : (review.findings || []); } catch {}
  const lines = [];
  if (review.summary) lines.push(`Summary (round ${review.round}): ${review.summary}`);
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    const loc = f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ''}\`` : '';
    lines.push(`${i + 1}. [${f.severity || 'medium'}]${loc}: ${f.text}`);
  }
  return lines.join('\n');
}

/**
 * Brief for a fresh fix-round session on the existing branch: preamble + original brief + "Decisions and why"
 * handoff note + review findings / incoming mail + `git diff base..HEAD --stat`.
 */
export function fixBrief({ preamble, baseBrief, why = '', decisions = '', review = null, mailLines = [], diffStat = '', base = 'main' }) {
  const sections = [];
  if (preamble) sections.push(preamble);
  sections.push(String(baseBrief || '').trim());
  const ctx = ['## Fix round context'];
  if (why) ctx.push(`Woken for: ${why}.`);
  const note = normalizeDecisions(decisions);
  ctx.push(`### Decisions and why\n\n${note || '(no handoff note recorded at report time)'}`);
  const findingParts = [];
  const revText = formatFindings(review);
  if (revText) findingParts.push(revText);
  const redundantReview = review ? `[hauptling] Review round ${review.round} requested changes` : null;
  const filteredMail = redundantReview ? (mailLines || []).filter(m => !String(m).startsWith(redundantReview)) : (mailLines || []);
  if (filteredMail.length) findingParts.push(filteredMail.map(m => `- ${m}`).join('\n'));
  if (findingParts.length) ctx.push(`### Findings and incoming messages\n\n${findingParts.join('\n\n')}`);
  const stat = String(diffStat || '').trim();
  ctx.push(`### Current diff (\`git diff origin/${base || 'main'}..HEAD --stat\`)\n\n${stat ? `\`\`\`\n${stat}\n\`\`\`` : '(no diff stat available)'}`);
  sections.push(ctx.join('\n\n'));
  return sections.filter(Boolean).join('\n\n');
}

const kfmt = (tokens) => `${Math.round(Number(tokens) / 1000)}k`;

const freshWhy = (reason, error) => (reason === 'no-session' ? 'no saved session'
  : reason === 'no-compaction' ? 'no compaction'
  : reason === 'compact-failed' ? `compaction failed${error ? `: ${error}` : ''}`
  : reason || 'fresh');

/** One-line wake message naming what happened: resumed, compacted from Nk, or fresh. */
export function wakeText({ id, slot = null, unpark = true, mode, reason = null, error = null, before = null, after = null, why = 'needed again' }) {
  const how = mode === 'compacted'
    ? `compacted from ${kfmt(before)}${after != null ? ` → ${kfmt(after)}` : ''}`
    : mode === 'fresh'
      ? (unpark ? `fresh launch: ${freshWhy(reason, error)}` : `fresh: ${freshWhy(reason, error)}`)
      : (unpark ? 'session resumed' : 'resumed');
  return unpark ? `${id} unparked on ${slot} (${how}): ${why}` : `${id} woken (${how}): ${why}`;
}

/** Structured event payload recording mode and before/after context tokens. */
export function wakeData({ mode, reason = null, error = null, before = null, after = null }) {
  return {
    mode,
    ...(reason ? { reason } : {}),
    ...(error ? { error: String(error).slice(0, 200) } : {}),
    ...(before != null ? { context_before: Math.round(before) } : {}),
    ...(after != null ? { context_after: Math.round(after) } : {}),
  };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Sends `command` (`/compact ...`) to a running worker's tmux and waits for context to drop (or for the CLI to
 * finish the turn / error / time out). Never throws: returns `{ ok: true, before, after }` or `{ ok: false, why }`.
 */
export async function compactInTmux({
  slot, id, command, before, limit, host,
  readContext, isActive, refreshCodex = async () => {},
  state = null, timeoutMs = 120e3, pollMs = 2000, readyMs = 0,
}) {
  if (!host?.tmuxType) return { ok: false, why: 'host cannot type into tmux' };
  // On a fresh resume, wait briefly for SessionStart (or readyMs) so the TUI prompt is ready for `/compact`.
  if (readyMs > 0) {
    const start = Date.now();
    while (Date.now() - start < readyMs) {
      if (state?.sessionStartedAt) break;
      if (!isActive()) return { ok: false, why: 'agent ended' };
      await sleep(Math.min(pollMs, 100));
    }
  }
  const alive = await Promise.resolve(host.tmuxAlive?.(slot, id)).catch(() => false);
  if (alive === false) return { ok: false, why: 'CLI not alive' };
  if (!isActive()) return { ok: false, why: 'agent ended' };
  const sentAt = Date.now();
  if (state) { state.sentAt = sentAt; state.stoppedAt = null; }
  try { await host.tmuxType(slot, id, command); }
  catch (e) { return { ok: false, why: `tmuxType failed: ${e.message}` }; }

  const dropTarget = Math.min(before * 0.85, limit);
  const stopGraceMs = Math.min(5000, Math.max(pollMs * 3, 20));
  while (Date.now() - sentAt < timeoutMs) {
    await sleep(pollMs);
    if (!isActive()) return { ok: false, why: 'agent ended' };
    const stillAlive = await Promise.resolve(host.tmuxAlive?.(slot, id)).catch(() => false);
    if (stillAlive === false) return { ok: false, why: 'CLI exited during compaction' };
    await refreshCodex().catch(() => {});
    const screen = await Promise.resolve(host.tmuxCapture?.(slot, id, 15)).catch(() => '');
    if (screen && COMPACT_ERROR_RE.test(screen)) return { ok: false, why: 'CLI reported compaction error' };
    const after = readContext();
    if (after != null && (after <= dropTarget || after < before * 0.85)) {
      if (!screen || !COMPACTING_RE.test(screen)) return { ok: true, before, after };
    }
    if (state?.stoppedAt && Date.now() - state.stoppedAt >= stopGraceMs) {
      const latest = readContext();
      if (latest != null && latest < before) return { ok: true, before, after: latest };
      return { ok: false, why: 'context did not drop' };
    }
  }
  const finalCtx = readContext();
  if (finalCtx != null && finalCtx < before * 0.85) return { ok: true, before, after: finalCtx };
  return { ok: false, why: 'compaction timed out' };
}
