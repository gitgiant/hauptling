/**
 * Flailing: the same command failing 3+ times with no edit in between. One hit per streak, at its third failure.
 */
export default {
  id: 'repeated-failing-command',
  description: 'The same command failed 3+ times with no edit in between',
  detect(t) {
    const hits = [];
    const fails = new Map();
    for (const c of t.tools) {
      if (c.edits) { fails.clear(); continue; }
      if (!c.command || !c.error) continue;
      const key = c.command.replace(/\s+/g, ' ').trim();
      const k = (fails.get(key) || 0) + 1;
      fails.set(key, k);
      if (k === 3) hits.push({ at: c.at, note: `\`${key.slice(0, 160)}\` failed 3 times with no edit in between: ${c.result.split('\n').find(l => l.trim())?.slice(0, 100) || ''}` });
    }
    return hits;
  },
};
