/**
 * A large file read whole three or more times: read it once, then only the lines needed (offset/limit, sed -n).
 * One hit per file, at its third whole read. Large: its output was ≥ 8000 chars (about 200 lines).
 */
const LARGE = 8000;
export default {
  id: 'reread-whole-file',
  description: 'The same large file read whole 3+ times',
  detect(t) {
    const reads = new Map(); // path → [calls]
    for (const c of t.tools) {
      if (!c.read?.whole || !c.read.path || c.resultChars < LARGE) continue;
      if (!reads.has(c.read.path)) reads.set(c.read.path, []);
      reads.get(c.read.path).push(c);
    }
    return [...reads].filter(([, list]) => list.length >= 3)
      .map(([path, list]) => ({ at: list[2].at, note: `${path} (${Math.round(list[0].resultChars / 1000)}k chars) read whole ${list.length} times` }));
  },
};
