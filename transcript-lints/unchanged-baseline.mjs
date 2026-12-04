const commit = /(?:^|[;&|]\s*)\s*git\s+commit\b/;
const stash = /(?:^|[;&|]\s*)\s*git\s+stash\b/;
const checkout = /(?:^|[;&|]\s*)\s*git\s+(?:checkout|switch|worktree\s+add)\b/;
const report = /^\s*hauptling\s+report\b/;
const claim = /\b(?:failures?|failed tests?)\s+(?:are|were)\s+(?:all\s+)?\**pre[- ]?existing\b/i;

/** Flag the empty-stash sequence, where stashing leaves the worker's committed changes in HEAD. */
export default {
  id: 'unchanged-baseline',
  description: 'Claims test failures pre-exist a commit after an empty stash on that revision',
  role: 'impl',
  detect(t) {
    if (t.vendor !== 'local') return [];
    let lastCommit = null;
    let emptyStash = false;
    const events = [...t.tools, ...t.messages].sort((a, b) => a.i - b.i);
    for (const event of events) {
      const command = event.command || '';
      const statement = event.role === 'assistant' ? event.text : report.test(command) ? command : '';
      if (emptyStash && claim.test(statement)) {
        return [{ at: event.at, note: 'An empty stash leaves committed changes in HEAD. Rerun the same focused test at the task base SHA before calling the failure pre-existing.' }];
      }
      if (event.error || !command) continue;
      if (checkout.test(command) && /^(?:HEAD is now at |Switched to |Preparing worktree )/m.test(event.result)) {
        const committedSha = /^\[[^\n\]]+ ([a-f0-9]+)\]/m.exec(lastCommit?.result)?.[1];
        const checkoutSha = /^HEAD is now at ([a-f0-9]+)\b/m.exec(event.result)?.[1];
        const sameRevision = committedSha && checkoutSha &&
          (checkoutSha.startsWith(committedSha) || committedSha.startsWith(checkoutSha));
        if (!sameRevision) {
          lastCommit = null;
          emptyStash = false;
        }
      }
      if (commit.test(command)) lastCommit = event;
      if (lastCommit && stash.test(command) && /^No local changes to save\s*$/m.test(event.result)) emptyStash = true;
    }
    return [];
  },
};
