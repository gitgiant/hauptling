import { spawn as spawnChild } from 'node:child_process';

/*
 * A tmux control-mode client as a command channel (PRD "Typing feels instant"): one long-lived process
 * (`docker exec -i <container> tmux -C attach-session -t main -f ignore-size`, or the host's tmux for a sign-in
 * session) that takes tmux commands on stdin, one per line, and answers each in a `%begin … %end` (or `%error`)
 * block on stdout, in order. Between blocks tmux writes notifications: `%output` (the pane printed something) and
 * layout changes mean the screen may have changed; `%exit` means the client is gone.
 */

/** A command that gets no answer in this long closes the channel. */
export const CHANNEL_TIMEOUT_MS = 5e3;
const CHANGE = /^%(output|extended-output|layout-change|window-pane-changed|session-window-changed|pane-mode-changed) /;

/**
 * Quotes `s` as one tmux command-line word: double quotes, `\` `"` `$` escaped (tmux expands `$VAR` in double
 * quotes), control characters as `\NNN`, so a word never holds a newline.
 */
export function tmuxQuote(s) {
  let out = '"';
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (ch === '\\' || ch === '"' || ch === '$') out += `\\${ch}`;
    else if (c < 0x20 || c === 0x7f) out += `\\${c.toString(8).padStart(3, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

/**
 * Opens a channel. `spawn(argv)` returns a child with stdin/stdout (a fake in tests). `onChange()` runs for every
 * notification that may mean a new screen; `onClose(reason)` once, when the channel closes for any reason.
 * `run(lines)` writes the lines in one write and resolves with one `{ ok, out }` per line (`out` ends in a newline
 * like a process's stdout); it rejects when the channel closes first. `err.written` says whether the lines had
 * been written (they may have run).
 */
export function openChannel({ argv, spawn = (a) => spawnChild(a[0], a.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] }), onChange = () => {}, onClose = () => {}, timeoutMs = CHANNEL_TIMEOUT_MS }) {
  const pending = []; // one { resolve, reject } per line written, oldest first
  let buf = ''; let block = null; let closed = false; let stderr = '';
  let child;
  try { child = spawn(argv); } catch (e) { child = null; queueMicrotask(() => close(e.message)); }

  function close(reason) {
    if (closed) return;
    closed = true;
    try { child?.stdin?.end?.(); } catch {} // EOF detaches the tmux client, also through `sg docker -c` wrappers
    try { child?.kill?.(); } catch {}
    const err = new Error(`terminal channel closed: ${reason}`);
    err.written = true;
    for (const p of pending.splice(0)) p.reject(err);
    onClose(reason);
  }

  function onLine(line) {
    if (block) {
      if ((line.startsWith('%end ') || line.startsWith('%error ')) && line.slice(line.indexOf(' ')) === block.tail) {
        const { own, lines } = block;
        block = null;
        if (own) pending.shift()?.resolve({ ok: line.startsWith('%end '), out: lines.length ? `${lines.join('\n')}\n` : '' });
      } else block.lines.push(line);
      return;
    }
    if (line.startsWith('%begin ')) {
      const tail = line.slice(6);
      block = { tail, own: tail.trim().split(' ')[2] === '1', lines: [] }; // flags 1: a command this client sent (0: the attach itself)
    } else if (CHANGE.test(line)) onChange();
    else if (line.startsWith('%exit')) close(line.slice(6).trim() || 'tmux client exited');
  }

  if (child) {
    child.stdout.setEncoding?.('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        onLine(line);
        if (closed) return;
      }
    });
    child.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-300); });
    child.stdin.on?.('error', (e) => close(e.message));
    child.on?.('error', (e) => close(e.message));
    child.on?.('exit', (code) => close(stderr.trim() || `exited (${code})`));
  }

  /** Writes `lines` (no newlines inside) in one write; one `{ ok, out }` per line, in order. */
  function run(lines) {
    if (closed || !child) {
      const err = new Error('terminal channel closed');
      err.written = false;
      return Promise.reject(err);
    }
    if (lines.some(l => /[\r\n]/.test(l))) return Promise.reject(Object.assign(new Error('a channel command holds a newline'), { written: false }));
    const answers = lines.map(() => new Promise((resolve, reject) => pending.push({ resolve, reject })));
    const timer = setTimeout(() => close(`no answer in ${timeoutMs / 1000} s`), timeoutMs);
    timer.unref?.();
    child.stdin.write(`${lines.join('\n')}\n`);
    const all = Promise.all(answers);
    all.then(() => clearTimeout(timer), () => clearTimeout(timer));
    return all;
  }

  return { run, close: () => close('closed'), get closed() { return closed; } };
}
