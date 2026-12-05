/** Codex implementers run focused tests only; the merge gate runs the repo's full suite after the report. */
export default {
  id: 'codex-impl-full-suite',
  role: 'impl',
  description: 'A Codex implementer ran the full npm test suite instead of a focused test or the merge gate',
  detect(t) {
    if (t.vendor !== 'codex') return [];
    const calls = t.tools.filter(c => c.kind === 'shell' && c.command && isFullSuite(c.command));
    return calls.map(c => ({ at: c.at, note: `Codex impl ran full suite: \`${c.command.slice(0, 160)}\`` }));
  },
};

/** Recognize npm test full-suite invocations (no file or selector), with common npm argument separators and flags. */
function isFullSuite(command) {
  const s = String(command).trim();
  return /(?:^|[;&|]\s*)(?:\S*\/)?npm\s+test(?:\s+--)?(?:\s+(?:--[^\s]+|--runInBand|--silent))*\s*(?:$|[;&|>])/.test(s);
}
