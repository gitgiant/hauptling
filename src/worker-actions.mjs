import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { call } from './client.mjs';

/** Submit a worker report and return the broker's next steps for the worker. */
export async function submitReport({ summary, status = 'done', followups = [], questions = [], decisions = null }, cwd = process.cwd()) {
  if (decisions == null) {
    try { decisions = readFileSync(join(cwd, '.hauptling', 'decisions.md'), 'utf8'); } catch {}
  }
  if (!summary && status === 'question') summary = questions[0] || '';
  const r = await call('report', { text: summary, status, followups, questions, ...(decisions != null ? { decisions } : {}) });
  const warn = r.warning ? `\n${r.warning}` : '';
  if (r.note) return r.note + warn;
  if (r.status === 'partial') return `Reported as partial. Pushed ${r.branch} at ${r.sha.slice(0, 8)}; a PR is opened but nothing merges. Your delegator replies with what to do next.` + warn;
  return (r.pushed ? `Reported.${r.committed ? ' Committed your leftover changes.' : ''} Pushed ${r.branch} at ${r.sha.slice(0, 8)}; hauptling opens the PR and gates the merge. End your turn now—do not run npm test, sleep, or poll GitHub/git; Hauptling runs the merge gate and will wake you if needed. Follow-up work arrives as a new message.` : 'Reported (no commits ahead of base, nothing pushed). End your turn now—do not run npm test, sleep, or poll GitHub/git; Hauptling runs the merge gate and will wake you if needed.') + warn;
}

/** Ask the user and return the broker's next steps for the worker. */
export async function askUser({ question, choices, still = false }) {
  if (!choices?.length) throw new Error('Give at least one --choice (the user can still answer freely via Other…)');
  return (await call('ask', { question, choices, still })).note;
}
