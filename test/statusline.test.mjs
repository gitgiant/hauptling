import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { statusLine, lineLabel, sessionTokens, left, tok, machineName, tailscaleName } from '../src/statusline.mjs';

const now = Date.parse('2026-12-01T12:00:00Z');
const s = now / 1e3;
const CLAUDE = {
  model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
  context_window: { total_input_tokens: 270000, total_output_tokens: 900, used_percentage: 27.4 },
  rate_limits: { five_hour: { used_percentage: 29, resets_at: s + 3 * 3600 + 11 * 60 }, seven_day: { used_percentage: 65, resets_at: s + 2 * 86400 + 22 * 3600 } },
  prompt_cache: { warm: true, caching_observed: true, ttl: '1h', expires_at: s + 3600, hit_ratio: 0.991 },
};

test('status line: label | model | ctx (session tokens) | windows with time to reset | cache hit ratio and time left', () => {
  assert.equal(statusLine('claude', CLAUDE, { label: 'old', tokens: { in: 26.5e6, out: 91e3 }, now }),
    'old | Opus 5.5 | ctx 27% (26.5M↑/91k↓) | 5H 29% (3h11m) | Week 65% (2d22h) | cache 99% (60m)');
});

test('status line: a cold cache, an API key (cost instead of windows), no transcript tokens', () => {
  const p = { ...CLAUDE, rate_limits: undefined, cost: { total_cost_usd: 1.234 }, prompt_cache: { ...CLAUDE.prompt_cache, expires_at: s - 5 } };
  assert.equal(statusLine('claude', p, { now }), 'Opus 5.5 | ctx 27% (270k↑/900↓) | $1.23 | cache 99% (cold)');
  assert.equal(statusLine('claude', { model: { display_name: 'Claude Sonnet 5.5' } }, { now }), 'Sonnet 5.5');
});

test('status line: the first field is the machine\'s Tailscale name, cached; a worker gets its host\'s', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-mn-'));
  let runs = 0;
  const run = () => { runs++; return JSON.stringify({ Self: { HostName: 'Old-PC', DNSName: 'old.tailff0f31.ts.net.' } }); };
  assert.equal(machineName(dir, { run, now }), 'old');
  assert.equal(machineName(dir, { run, now: now + 3600e3 }), 'old');
  assert.equal(runs, 1, 'cached for a day');
  machineName(dir, { run, now: now + 86400e3 + 1 });
  assert.equal(runs, 2);
  const none = mkdtempSync(join(tmpdir(), 'hl-mn-'));
  assert.ok(machineName(none, { run: () => null, now }), 'no Tailscale: the hostname');
  assert.equal(tailscaleName('{"Self":{"HostName":"box","DNSName":""}}'), 'box');
  assert.equal(lineLabel(dir, { HAUPTLING_MACHINE: 'shittylappy' }), 'shittylappy');
  assert.equal(left(42 * 60e3), '42m');
  assert.equal(left(-1), null);
  assert.equal(tok(950), '950');
});

test('session tokens: summed from the transcript, a streamed message counted once, only new lines read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-sl-'));
  const tr = join(dir, 't.jsonl');
  const msg = (id, u) => JSON.stringify({ type: 'assistant', message: { id, usage: u } }) + '\n';
  writeFileSync(tr, msg('m1', { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100, output_tokens: 5 }) + msg('m1', { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100, output_tokens: 5 }) + JSON.stringify({ type: 'user', message: { content: 'hi' } }) + '\n');
  assert.deepEqual(sessionTokens(tr, join(dir, 'state')), { in: 1110, out: 5 });
  appendFileSync(tr, msg('m2', { input_tokens: 1, output_tokens: 2 }) + '{"type":"assistant","message":{"id":"m3","usa');
  assert.deepEqual(sessionTokens(tr, join(dir, 'state')), { in: 1111, out: 7 }, 'a half-written line waits');
  appendFileSync(tr, 'ge":{"output_tokens":10}}}\n');
  assert.deepEqual(sessionTokens(tr, join(dir, 'state')), { in: 1111, out: 17 });
  assert.equal(sessionTokens(join(dir, 'missing'), join(dir, 'state')), null);
});
