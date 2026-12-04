/** Tool calls after a successful worker report; the merge gate belongs to Hauptling. */
export default {
  id: 'post-report-work',
  description: 'Runs commands or polls merge status after reporting instead of ending the turn',
  detect(t) {
    const hits = [];
    let reported = false;
    for (const c of t.tools) {
      const command = c.command || '';
      if (/(?:^|[;&|]\s*|\$\()\s*(?:env\s+)?hauptling\s+report\b/.test(command) && !/--status\s+(?:question|partial)\b/.test(command)) {
        reported = true;
        continue;
      }
      if (!reported) continue;
      hits.push({ at: c.at, note: 'Tool call after hauptling report; end the turn and let Hauptling run the merge gate.' });
      break;
    }
    return hits;
  },
};
