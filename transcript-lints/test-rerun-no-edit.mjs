import { isTestCommand } from '../src/improve.mjs';

/**
 * The same test command run 3+ times with no edit in between: the result can't change. Wait for the run, read its
 * output, or fix something first. One hit per streak, at its third run.
 */
export default {
  id: 'test-rerun-no-edit',
  description: 'An identical test command rerun 3+ times with no edit in between',
  detect(t) {
    const hits = [];
    const runs = new Map(); // command → runs since the last edit
    for (const c of t.tools) {
      if (c.edits) { runs.clear(); continue; }
      if (!c.command || !isTestCommand(c.command)) continue;
      const key = c.command.replace(/\s+/g, ' ').trim();
      const k = (runs.get(key) || 0) + 1;
      runs.set(key, k);
      if (k === 3) hits.push({ at: c.at, note: `\`${key.slice(0, 160)}\` run 3 times with no edit in between` });
    }
    return hits;
  },
};
