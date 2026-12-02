/**
 * Command output not kept short (worker brief: `| tail -n 40`, quiet flags): 3+ shell calls whose output was
 * ≥ 12000 chars (the worker hook's BIG_RESULT, src/vendors.mjs). One hit, at the third.
 */
const LONG = 12000;
export default {
  id: 'long-command-output',
  description: '3+ shell commands with 12k+ chars of output',
  detect(t) {
    const long = t.tools.filter(c => c.kind === 'shell' && c.command && !c.read && c.resultChars >= LONG);
    if (long.length < 3) return [];
    return [{ at: long[2].at, note: `${long.length} commands printed 12k+ chars, e.g. \`${long[0].command.slice(0, 120)}\`` }];
  },
};
