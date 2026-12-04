/** Reviewers should rely on the merge gate's full-suite result, not spend time rerunning the whole suite. */
export default {
  id: 'review-full-suite',
  role: 'review',
  description: 'A reviewer ran the full npm test suite instead of relying on merge-gate facts',
  detect(t) {
    const calls = t.tools.filter(c => c.kind === 'shell' && c.command && isFullSuite(c.command));
    return calls.map(c => ({ at: c.at, note: `reviewer ran full suite: \`${c.command.slice(0, 160)}\`` }));
  },
};

/** Recognize npm test full-suite invocations, allowing common npm argument separators and flags. */
function isFullSuite(command) {
  const s = String(command).trim();
  return /(?:^|[;&|]\s*)(?:\S*\/)?npm\s+test(?:\s+--)?(?:\s+(?:--[^\s]+|--runInBand|--silent))*\s*(?:$|[;&|])/.test(s);
}
