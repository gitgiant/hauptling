import { callsByTurn } from '../src/improve.mjs';

/**
 * Three or more turns in a row that each make one read-only call: they could have been one turn with parallel calls,
 * and every extra turn pays for the whole context again. A user message or any other turn ends the streak. One hit
 * per streak, at its third turn. Whether a read depended on the one before isn't judged.
 */
const MIN = 3;
const READERS = /^(?:cat|ls|grep|rg|glob|head|tail|nl|wc|find|sed)$/;
/** A command line made only of reading commands: cat, `sed -n`, ls, grep, …, piped or chained, writing nothing. */
function readsOnly(command) {
  const c = String(command || '')
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, 'Q') // quoted text holds no operators
    .replace(/\d?>\s*\/dev\/null|\d>&\d/g, '');
  if (/[>`]|\$\(/.test(c)) return false;
  const parts = c.split(/\|\||&&|[|;\n&]/).map(s => s.trim()).filter(Boolean);
  const reads = parts.filter(s => !/^cd\s/.test(s));
  return reads.length > 0 && reads.every((s) => {
    const name = s.split(/\s+/)[0];
    if (!READERS.test(name)) return false;
    if (name === 'sed') return /\s-n\b/.test(s) && !/\s(?:-i|--in-place)/.test(s);
    if (name === 'find') return !/\s-(?:delete|exec|execdir|ok)\b/.test(s);
    return true;
  });
}
const readOnly = (c) => !c.edits && (c.kind === 'read' || c.kind === 'search' || (c.kind === 'shell' && readsOnly(c.command)));

export default {
  id: 'serial-reads',
  description: '3+ turns in a row each making a single read-only call that could have been one turn',
  detect(t) {
    const hits = [];
    let streak = [], after = -1;
    const close = () => {
      if (streak.length >= MIN) hits.push({ at: streak[MIN - 1].at, note: `${streak.length} turns in a row with one read-only call each (${streak.map(c => c.read?.path || c.command || c.name).join(', ').slice(0, 200)})` });
      streak = [];
    };
    for (const calls of callsByTurn(t)) {
      const c = calls.length === 1 && readOnly(calls[0]) ? calls[0] : null;
      if (!c) { close(); continue; }
      if (t.messages.some(m => m.role === 'user' && m.i > after && m.i < c.i)) close();
      streak.push(c);
      after = c.i;
    }
    close();
    return hits;
  },
};
