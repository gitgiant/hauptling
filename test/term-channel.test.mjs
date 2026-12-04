import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createTerminals, CHANNEL_LEASE_MS, FRAME_GAP_MS, INPUT_IDLE_MS } from '../src/terminal.mjs';
import { openChannel, tmuxQuote } from '../src/termchannel.mjs';
import { fakeTmux } from './fake-tmux.mjs';

const tick = () => new Promise(r => setImmediate(r));

/** One local agent whose host has control mode (a fake tmux), a slow fallback that counts, and a hand-moved clock. */
function setup({ fallbackMs = 0 } = {}) {
  const row = { id: 'a1', slot: 'hl-w1', host: 'hub', state: 'working' };
  const db = { prepare: () => ({ get: (id) => (id === row.id ? row : undefined), all: () => [row] }) };
  const f = fakeTmux();
  const slow = (v) => new Promise(r => setTimeout(() => r(v), fallbackMs));
  const host = {
    old: { screens: 0, histories: 0, keys: [] },
    tmuxControlArgv: (slot, id) => ['ctl', slot, id],
    async tmuxScreen() { this.old.screens++; return slow('old screen'); },
    async tmuxHistory() { this.old.histories++; return slow('old history\n'); },
    async tmuxAlive() { return slow(true); },
    async tmuxKeys(slot, id, args) { this.old.keys.push(args); return slow(); },
    async tmuxResize() {},
  };
  let t = 1_000_000; let timers = [];
  const later = (fn, ms) => { const x = { fn, at: t + ms }; timers.push(x); return () => { timers = timers.filter(y => y !== x); }; };
  const terms = createTerminals({ db, host, slotDir: () => '/x', now: () => t, later, spawn: f.spawn, workerInputEnabled: () => true });
  async function pass(ms) {
    t += ms;
    for (const x of timers.filter(y => y.at <= t).sort((a, b) => a.at - b.at)) { timers = timers.filter(y => y !== x); await x.fn(); }
  }
  return { row, f, host, terms, pass, advance: (ms) => { t += ms; } };
}

test('keys: a batch is one write down the channel, one line per item in order, text quoted', async () => {
  const s = setup();
  s.terms.join('a1', 'v1');
  s.terms.input('a1', true);
  await s.terms.keys('a1', [{ t: 'lit', v: 'say "hi" $HOME;' }, { t: 'key', v: 'Enter' }, { t: 'lit', v: '-x\n\x1b' }, { t: 'key', v: 'C-c' }]);
  assert.equal(s.f.state.spawns.length, 1, 'one channel');
  assert.equal(s.f.state.writes.length, 1, 'one write for the batch');
  assert.deepEqual(s.f.state.writes[0].split('\n').filter(Boolean), [
    'send-keys -t main: -l -- "say \\"hi\\" \\$HOME;"', 'send-keys -t main: Enter', 'send-keys -t main: -l -- "-x\\012\\033"', 'send-keys -t main: C-c']);
  assert.deepEqual(s.host.old.keys, [], 'no process per key');
  await s.terms.keys('a1', [{ t: 'lit', v: 'y' }]);
  assert.deepEqual([s.f.state.spawns.length, s.f.state.writes.length], [1, 2], 'the next batch reuses the channel');
  s.terms.closeAll();
});

test('a pane change calls the viewer at once, then at most once per frame gap', async () => {
  const s = setup();
  let calls = 0;
  s.terms.join('a1', 'v1', () => calls++);
  await s.terms.screen('a1');
  s.f.output(); s.f.output(); s.f.output();
  await tick();
  await s.pass(0);
  assert.equal(calls, 1, 'three notifications, one call, no poll needed');
  s.f.output();
  await tick();
  await s.pass(FRAME_GAP_MS - 10);
  assert.equal(calls, 1, 'coalesced to the frame gap');
  await s.pass(10);
  assert.equal(calls, 2);
  s.terms.closeAll();
});

test('the channel opens with the first viewer and closes with the last; history is read only when it changed', async () => {
  const s = setup();
  s.terms.join('a1', 'v1'); s.terms.join('a1', 'v2');
  assert.equal(s.f.state.spawns.length, 0, 'nothing runs before the first read');
  const r1 = await s.terms.screen('a1');
  assert.deepEqual(r1, { text: 'prompt> \n', history: 'older line\n', alive: true });
  await s.terms.screen('a1');
  assert.deepEqual([s.f.state.spawns.length, s.f.state.screenReads, s.f.state.historyReads], [1, 2, 1], 'history not read again while unchanged');
  s.f.state.histSize = 2; s.f.state.history = 'older line\nnewer line\n';
  assert.equal((await s.terms.screen('a1')).history, 'older line\nnewer line\n');
  s.f.state.last = 'rotated'; // at the history limit the size stays, the last line moves
  await s.terms.screen('a1');
  assert.equal(s.f.state.historyReads, 3);
  assert.deepEqual([s.host.old.screens, s.host.old.histories], [0, 0], 'no process per read');
  assert.ok(s.terms.pushing('a1'));
  await s.terms.leave('a1', 'v1');
  assert.equal(s.f.state.live.length, 1, 'one viewer left: still open');
  await s.terms.leave('a1', 'v2');
  assert.equal(s.f.state.live.length, 0, 'closed with the last viewer');
  assert.equal(s.terms.pushing('a1'), false);
});

test('a channel that dies: reads fall back to one process each, viewers are told, and it reopens quietly', async () => {
  const s = setup();
  let calls = 0;
  s.terms.join('a1', 'v1', () => calls++);
  await s.terms.screen('a1');
  s.f.die();
  await tick();
  await s.pass(0);
  assert.equal(calls, 1, 'the viewer reads again');
  assert.equal((await s.terms.screen('a1')).text, 'old screen', 'fallback while the reopen waits');
  assert.equal(s.f.state.spawns.length, 1);
  s.advance(1000);
  assert.equal((await s.terms.screen('a1')).text, 'prompt> \n', 'reopened after 1 s');
  assert.equal(s.f.state.spawns.length, 2);
  s.terms.closeAll();
});

test('keys written to a channel that then dies are not resent; during the reopen wait a batch is one short-lived client', async () => {
  const s = setup();
  s.terms.join('a1', 'v1');
  s.terms.input('a1', true);
  await s.terms.screen('a1');
  s.f.state.hang = true;
  const p = s.terms.keys('a1', [{ t: 'lit', v: 'rm' }, { t: 'key', v: 'Enter' }]);
  await tick();
  s.f.die();
  await assert.rejects(p, /dropped while sending/);
  assert.deepEqual(s.host.old.keys, [], 'not resent the old way');
  s.f.state.hang = false;
  const writes = s.f.state.writes.length;
  await s.terms.keys('a1', [{ t: 'lit', v: 'ok' }, { t: 'key', v: 'Enter' }]);
  assert.equal(s.f.state.spawns.length, 2, 'a one-shot client');
  assert.equal(s.f.state.writes.length, writes + 1, 'one write for the batch');
  assert.deepEqual(s.f.state.keys.slice(-2), ['send-keys -t main: -l -- "ok"', 'send-keys -t main: Enter']);
  assert.equal(s.f.state.live.length, 0, 'the one-shot client ended');
  s.terms.closeAll();
});

test('the input switch and its idle-off still gate keys; nothing reaches tmux while off', async () => {
  const s = setup();
  s.terms.join('a1', 'v1');
  await assert.rejects(s.terms.keys('a1', [{ t: 'lit', v: 'y' }]), /Input is off/);
  assert.equal(s.f.state.keys.length, 0);
  s.terms.input('a1', true);
  await s.terms.keys('a1', [{ t: 'lit', v: 'y' }]);
  s.advance(INPUT_IDLE_MS + 1);
  await assert.rejects(s.terms.keys('a1', [{ t: 'lit', v: 'z' }]), /Input is off/);
  assert.deepEqual(s.f.state.keys, ['send-keys -t main: -l -- "y"']);
  s.terms.closeAll();
});

test('a paused agent\'s channel closes; it reopens once the agent is live again', async () => {
  const s = setup();
  s.terms.join('a1', 'v1');
  await s.terms.screen('a1');
  s.row.paused_at = new Date().toISOString();
  assert.equal((await s.terms.screen('a1')).text, null);
  assert.equal(s.f.state.live.length, 0);
  s.row.paused_at = null;
  assert.equal((await s.terms.screen('a1')).text, 'prompt> \n');
  assert.equal(s.f.state.spawns.length, 2);
  s.terms.closeAll();
});

test('relayed reads and keys (a satellite serving the hub, no viewer here) hold the channel for the lease', async () => {
  const s = setup();
  await s.terms.relayKeys('a1', [{ t: 'lit', v: 'x' }]);
  await s.terms.screen('a1');
  assert.equal(s.f.state.spawns.length, 1, 'keys and reads share one channel');
  await s.pass(CHANNEL_LEASE_MS - 1);
  assert.equal(s.f.state.live.length, 1);
  await s.terms.screen('a1'); // renews
  await s.pass(CHANNEL_LEASE_MS - 1);
  assert.equal(s.f.state.live.length, 1);
  await s.pass(1);
  assert.equal(s.f.state.live.length, 0, 'closed 15 s after the last use');
});

test('a host without control mode keeps the old path', async () => {
  const s = setup();
  delete s.host.tmuxControlArgv;
  s.terms.join('a1', 'v1');
  s.terms.input('a1', true);
  assert.equal((await s.terms.screen('a1')).text, 'old screen');
  await s.terms.keys('a1', [{ t: 'lit', v: 'y' }, { t: 'key', v: 'Enter' }]);
  assert.deepEqual(s.host.old.keys, [['-l', 'y'], ['Enter']]);
  assert.equal(s.f.state.spawns.length, 0);
  assert.equal(s.terms.pushing('a1'), false);
});

for (const sid of ['dlg-me-app', 'login-hl-w1-claude']) {
  test(`${sid.startsWith('dlg') ? 'a delegator' : 'a sign-in'} session (host tmux) uses the channel too: keys in one write, changes pushed`, async () => {
    const db = { prepare: () => ({ get: () => undefined, all: () => [] }) };
    const f = fakeTmux();
    const old = [];
    const fake = async (args) => { old.push(args); return ''; };
    let t = 1_000_000; let timers = [];
    const later = (fn, ms) => { const x = { fn, at: t + ms }; timers.push(x); return () => { timers = timers.filter(y => y !== x); }; };
    const terms = createTerminals({ db, host: {}, slotDir: () => '/x', now: () => t, later, spawn: f.spawn, hostTmux: fake, loginTmux: fake, workerInputEnabled: () => true, hostControlArgv: (s) => ['tmux', '-L', 'hauptling', '-C', 'attach-session', '-t', s, '-f', 'ignore-size'] });
    let calls = 0;
    terms.join(sid, 'v1', () => calls++);
    assert.equal((await terms.screen(sid)).text, 'prompt> \n');
    assert.deepEqual(f.state.spawns, [['tmux', '-L', 'hauptling', '-C', 'attach-session', '-t', sid, '-f', 'ignore-size']]);
    if (sid.startsWith('dlg-')) {
      assert.equal(terms.inputState(sid).inputAllowed, false);
      assert.throws(() => terms.input(sid, true), /disabled/);
      await assert.rejects(terms.keys(sid, [{ t: 'lit', v: 'go on' }]), /disabled/);
    } else {
      terms.input(sid, true);
      const before = f.state.writes.length;
      await terms.keys(sid, [{ t: 'lit', v: 'go on' }, { t: 'key', v: 'Enter' }]);
      assert.equal(f.state.writes.length, before + 1, 'one write for the batch');
      assert.equal(f.state.spawns.length, 1, 'down the same channel');
      assert.deepEqual(f.state.keys, [`send-keys -t ${sid}: -l -- "go on"`, `send-keys -t ${sid}: Enter`]);
    }
    f.output();
    await tick();
    for (const x of timers.splice(0)) await x.fn();
    assert.equal(calls, 1, 'a pane change reaches the viewer without a poll');
    assert.deepEqual(old, [], 'no one-process-per-call tmux');
    assert.ok(terms.pushing(sid));
    await terms.leave(sid, 'v1');
    terms.closeAll();
    assert.equal(f.state.live.length, 0);
  });
}

test('openChannel: a command with no answer closes the channel and rejects', async () => {
  const f = fakeTmux();
  f.state.hang = true;
  let why = null;
  const ch = openChannel({ argv: ['x'], spawn: f.spawn, timeoutMs: 20, onClose: (r) => { why = r; } });
  const keep = setTimeout(() => {}, 1000); // the channel's own timer is unref'd
  await assert.rejects(ch.run(['display-message -p x']), (e) => e.written === true);
  assert.match(why, /no answer/);
  assert.equal(ch.closed, true);
  await assert.rejects(ch.run(['x']), (e) => e.written === false);
  clearTimeout(keep);
});

const hasTmux = spawnSync('tmux', ['-V']).status === 0;

test('real tmux: keys arrive literally, the window keeps its size, the client counts as control mode', { skip: !hasTmux && 'no tmux' }, async () => {
  const sock = `hl-test-${process.pid}`;
  const tm = (...a) => execFileSync('tmux', ['-L', sock, ...a], { encoding: 'utf8' });
  tm('new-session', '-d', '-s', 'main', '-x', '100', '-y', '20', 'cat');
  try {
    const row = { id: 'a1', slot: 'hl-w1', host: 'hub', state: 'working' };
    const db = { prepare: () => ({ get: (id) => (id === row.id ? row : undefined), all: () => [row] }) };
    const host = { tmuxControlArgv: () => ['tmux', '-L', sock, '-C', 'attach-session', '-t', 'main', '-f', 'ignore-size'] };
    const terms = createTerminals({ db, host, slotDir: () => '/x', workerInputEnabled: () => true });
    let changes = 0;
    terms.join('a1', 'v1', () => changes++);
    terms.input('a1', true);
    await terms.screen('a1');
    const text = 'a;b "q" $HOME \\ #{pane_id} ~ \'s\' é';
    await terms.keys('a1', [{ t: 'lit', v: text }, { t: 'key', v: 'Enter' }, { t: 'lit', v: 'end;' }]);
    for (let i = 0; i < 50 && !/end;/.test((await terms.screen('a1')).text); i++) await new Promise(r => setTimeout(r, 20));
    const s = await terms.screen('a1');
    assert.equal(s.text.split('\n')[0], text, 'typed exactly, no expansion');
    assert.match(s.text, /^end;/m);
    assert.equal(s.alive, true);
    for (let i = 0; i < 50 && !changes; i++) await new Promise(r => setTimeout(r, 20));
    assert.ok(changes > 0, '%output reached the viewer');
    assert.equal(tm('display-message', '-p', '-t', 'main:', '#{window_width}x#{window_height}').trim(), '100x20', 'size untouched');
    assert.equal(tm('list-clients', '-t', 'main', '-F', '#{client_control_mode}').trim(), '1');
    assert.equal(tm('list-clients', '-t', 'main', '-f', '#{?client_control_mode,0,1}').trim(), '', 'not "attached" for tmuxResize');
    await terms.leave('a1', 'v1');
    terms.closeAll();
    await new Promise(r => setTimeout(r, 100));
    assert.equal(tm('list-clients', '-t', 'main').trim(), '', 'closed with the last viewer');
  } finally { try { tm('kill-server'); } catch {} }
});

test('tmuxQuote escapes what tmux would expand or split on', () => {
  assert.equal(tmuxQuote('a"b\\c$d'), '"a\\"b\\\\c\\$d"');
  assert.equal(tmuxQuote('\x01\x7f\n'), '"\\001\\177\\012"');
  assert.equal(tmuxQuote('é😀;#~'), '"é😀;#~"');
});
