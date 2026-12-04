/** Repeated empty write_stdin calls poll a PTY instead of letting its command finish. */
export default {
  id: 'codex-pty-polling',
  description: 'Repeated empty write_stdin PTY polls',
  role: 'impl',
  detect(t) {
    if (t.vendor !== 'codex') return [];
    const hits = [];
    const polls = new Map();
    for (const c of t.tools) {
      const a = c.args || {};
      const emptyPoll = c.name === 'write_stdin' && a.session_id != null && (a.chars == null || a.chars === '');
      if (!emptyPoll) {
        polls.clear();
        continue;
      }
      const calls = polls.get(a.session_id) || [];
      calls.push(c);
      polls.set(a.session_id, calls);
      if (calls.length === 3) hits.push({ at: c.at, note: `Repeated empty write_stdin polls for PTY ${a.session_id}; wait for the command without polling.` });
    }
    return hits;
  },
};
