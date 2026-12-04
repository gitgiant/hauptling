import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));
const url = 'https://example.com';
const osc = `\x1b]52;c;${Buffer.from(url).toString('base64')}\x07`;

 test('clip writes OSC 52 to stdout, wrapped for tmux when attached', () => {
  const plain = spawnSync(process.execPath, [bin, 'clip', url], { encoding: 'utf8', env: { ...process.env, TMUX: '' } });
  assert.equal(plain.status, 0);
  assert.equal(plain.stdout, osc);

  const tmux = spawnSync(process.execPath, [bin, 'clip', url], { encoding: 'utf8', env: { ...process.env, TMUX: '/tmp/tmux' } });
  assert.equal(tmux.status, 0);
  assert.equal(tmux.stdout, `\x1bPtmux;${osc.replace(/\x1b/g, '\x1b\x1b')}\x1b\\`);
 });
