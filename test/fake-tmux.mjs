import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

/**
 * A fake tmux control-mode client for terminal channel tests: `spawn(argv)` returns a child that answers the
 * commands src/terminal.mjs sends in `%begin`/`%end` blocks. `state` holds the pane and counts what was asked;
 * `output()` makes every live client print `%output`, `die()` ends them, `state.hang` stops answers.
 */
export function fakeTmux({ screen = 'prompt> \n', history = 'older line\n' } = {}) {
  const state = { screen, history, histSize: 1, histBytes: 11, last: 'older line', dead: false, hang: false, writes: [], keys: [], spawns: [], live: [], screenReads: 0, historyReads: 0 };
  function spawn(argv) {
    const child = new EventEmitter();
    state.spawns.push(argv);
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let n = 0;
    const block = (out, ok = true) => { // tmux ends every output line with a newline
      n++;
      child.stdout.write(`%begin 17 ${n} 1\n${out && !out.endsWith('\n') ? `${out}\n` : out}%${ok ? 'end' : 'error'} 17 ${n} 1\n`);
    };
    const answer = (line) => {
      if (state.hang) return;
      if (line.startsWith('display-message')) block(`${state.dead ? 1 : 0} ${state.histSize} ${state.histBytes}\n`);
      else if (line.startsWith('capture-pane') && line.includes('-S -500')) { state.historyReads++; block(state.history); }
      else if (line.startsWith('capture-pane') && line.includes('-S -1 -E -1')) block(`${state.last}\n`);
      else if (line.startsWith('capture-pane')) { state.screenReads++; block(state.screen); }
      else if (line.startsWith('send-keys')) { state.keys.push(line); block(''); }
      else block(`unknown command: ${line}\n`, false);
    };
    child.stdin = new Writable({
      write(chunk, _enc, cb) {
        const text = String(chunk);
        state.writes.push(text);
        for (const line of text.split('\n').filter(Boolean)) answer(line);
        cb();
      },
    });
    child.kill = () => {
      if (child.dead) return;
      child.dead = true;
      state.live = state.live.filter(c => c !== child);
      queueMicrotask(() => child.emit('exit', null));
    };
    state.live.push(child);
    child.stdout.write('%begin 17 0 0\n%end 17 0 0\n%session-changed $0 main\n');
    return child;
  }
  return {
    state, spawn,
    output: () => { for (const c of state.live) c.stdout.write('%output %0 x\\015\n'); },
    die: () => { for (const c of [...state.live]) { c.dead = true; c.emit('exit', 1); } state.live = []; },
  };
}
