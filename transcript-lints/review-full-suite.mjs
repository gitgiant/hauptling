import { fullTestCommand } from '../src/guard.mjs';

/**
 * Reviewers should rely on the merge gate's full-suite result, not spend time rerunning the whole suite.
 * Uses the shared guard parser (src/guard.mjs), so it catches the repo's own test command (hauptling.json),
 * the common fallbacks (npm test, npm run test, node --test, make test, ctest, …) and suite-wide broad paths,
 * exactly what the live hook refuses — on both Claude and Codex transcripts.
 */
export default {
  id: 'review-full-suite',
  role: 'review',
  description: 'A reviewer ran the full test suite instead of relying on merge-gate facts',
  detect(t) {
    const cwd = t.cwd || process.cwd();
    const calls = t.tools.filter(c => c.kind === 'shell' && c.command && fullTestCommand(c.command, cwd));
    return calls.map(c => ({ at: c.at, note: `reviewer ran full suite: \`${c.command.slice(0, 160)}\`` }));
  },
};