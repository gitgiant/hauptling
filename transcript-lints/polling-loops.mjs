/** Repeated waiting/polling burns turns without advancing implementation work. */
export default {
  id: 'polling-loops',
  role: 'impl',
  description: 'repeated sleep/PR status polling or tight Codex write_stdin polling loops',
  detect(t) {
    const tools = t.tools || [];
    const hits = [];
    const isSleep = c => /(?:^|[;&|]\s*)(?:sleep\s+\d+|hauptling\s+(?:wait|test\s+wait)\b)/i.test(c.command || '');
    const isPrPoll = c => /\b(?:gh\s+pr\s+(?:view|checks|status)|git\s+ls-remote|github_(?:get_pr_info|fetch_commit_workflow_runs))\b/i.test(c.command || '');
    const isStdinPoll = c => t.vendor === 'codex' && c.name === 'write_stdin' && (c.args?.chars === '' || c.args?.chars == null);
    const marks = tools.map(c => ({ c, wait: isSleep(c), pr: isPrPoll(c), stdin: isStdinPoll(c) }));
    for (let i = 0; i < marks.length;) {
      let j = i + 1;
      while (j < marks.length && (marks[j].wait || marks[j].pr || marks[j].stdin)) j++;
      const seq = marks.slice(i, j);
      const waitPr = seq.filter(x => x.wait).length >= 2 && seq.filter(x => x.pr).length >= 2;
      let stdinRun = 1;
      for (let k = 1; k < seq.length; k++) {
        if (seq[k].stdin && seq[k - 1].stdin) stdinRun++;
        else stdinRun = seq[k].stdin ? 1 : 0;
        if (stdinRun >= 3) break;
      }
      if (waitPr || stdinRun >= 3) {
        const c = seq.at(-1).c;
        hits.push({ at: c.at, note: waitPr ? 'repeated sleep/wait and PR status polling' : '3+ consecutive empty write_stdin polls' });
      }
      i = j > i + 1 ? j : i + 1;
    }
    return hits;
  },
};
