/** Repeated polling of a Claude background command's output instead of waiting on one monitor. */
const READ = /^(?:cat|tail|head|grep|rg|sed)\b/;
const WAIT = /\b(?:sleep|ScheduleWakeup)\b/i;
const MONITOR = /^(?:Monitor|ScheduleWakeup)$/i;
const outputPath = (command) => command.match(/(?:^|\s)([^\s|;&]*\.(?:output|txt|log))(?:\s|$)/i)?.[1] || null;

export default {
  id: 'background-output-polling',
  description: 'Repeatedly polls background command output or arms duplicate monitor/wakeup calls',
  detect(t) {
    if (t.vendor !== 'claude') return [];
    const hits = [];
    const polls = new Map();
    let monitors = [];
    const closeRun = () => {
      for (const [path, calls] of polls) if (calls.length >= 3) {
        hits.push({ at: calls[2].at, note: `Polled background output ${path} ${calls.length} times; arm one Monitor and end the turn.` });
      }
      if (monitors.filter(c => c.name === 'Monitor').length > 1 || monitors.filter(c => c.name === 'ScheduleWakeup').length > 1) {
        hits.push({ at: monitors[1].at, note: 'Repeated Monitor or ScheduleWakeup calls for one run; arm one Monitor and end the turn.' });
      }
      polls.clear();
      monitors = [];
    };
    for (const c of t.tools) {
      if (c.name === 'Bash' && /\b(?:&|background)\b/.test(c.command || '')) closeRun();
      if (c.kind === 'edit' || c.kind === 'write') { closeRun(); continue; }
      if (MONITOR.test(c.name)) monitors.push(c);
      const command = c.command || '';
      const path = READ.test(command.trim()) ? outputPath(command) : null;
      if (path) polls.set(path, [...(polls.get(path) || []), c]);
      else if (WAIT.test(command) && polls.size) {
        for (const p of polls.values()) p.push(c);
      }
    }
    closeRun();
    return hits;
  },
};
