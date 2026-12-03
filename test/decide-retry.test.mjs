/*
 * Tests for src/decide.mjs: the systemOne-first / chat-fallback decision flow.
 * Verifies that transient systemOne failures (timeout/busy/paused/error/down)
 * correctly fall through to the chat model, and all systemOne failures (including
 * off/no model/bad answer) also fall through since chat is the only remaining path.
 *
 * Also tests the LOG_STATE opt-out constant and STATE_LOG_MAX bounded logging.
 */
import * as D from '../src/decisions.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, DECIDE_TIMEOUT_MS } from '../src/decide.mjs';

// A fake `local.decide` (systemOne) that always returns the given result.
const fakeSystemOne = (result) => {
  const calls = [];
  return {
    async decide({ state, questions, agent, timeoutMs }) {
      calls.push({ state: state ? String(state).slice(0, 80) : '', questions: Object.keys(questions), agent, timeoutMs });
      return { q: result };
    },
    calls,
  };
};

// A fake `local.call` (chat API) that returns the given text.
const fakeChat = (text, model = 'chat-model') => {
  const calls = [];
  return {
    async call(job, o) {
      calls.push({ job, ...o });
      return { text, model };
    },
    calls,
  };
};

// A fake `local` with both systemOne and chat.
const makeLocal = (systemOneResult, chatReply, chatModel = 'chat-model') => {
  const sys = fakeSystemOne(systemOneResult);
  const chat = fakeChat(chatReply, chatModel);
  const local = {
    decide: sys.decide.bind(sys),
    call: chat.call.bind(chat),
  };
  return { local, sys, chat };
};

// ── Core retry behavior ──────────────────────────────────────────────

test('decide: systemOne success returns the answer without calling chat', async () => {
  const { local, sys, chat } = makeLocal({ answer: true, p: 0.95, model: 'kev-4b' }, 'nope');
  const r = await decide(local, { kind: 'yesno', input: 'test state', means: 'a test' });
  assert.equal(r.fallback, undefined);
  assert.equal(r.answer, true);
  assert.equal(r.p, 0.95);
  assert.equal(r.model, 'kev-4b');
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 0);
});

test('decide: systemOne timeout falls through to chat', async () => {
  const { local, sys, chat } = makeLocal({ fallback: 'timeout' }, JSON.stringify({ answer: 'yes', p: 0.85 }), 'chat-model');
  const r = await decide(local, { kind: 'yesno', input: 'retry state', means: 'retry' });
  assert.equal(r.fallback, undefined);
  assert.equal(r.answer, true);
  assert.equal(r.p, 0.85);
  assert.equal(r.model, 'chat-model');
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 1);
  assert.equal(chat.calls[0].job, 'decide');
});

test('decide: systemOne busy falls through to chat', async () => {
  const { local, sys, chat } = makeLocal({ fallback: 'busy' }, JSON.stringify({ answer: 'no', p: 0.9 }), 'chat-model');
  const r = await decide(local, { kind: 'yesno', input: 'busy state', means: 'busy' });
  assert.equal(r.answer, false);
  assert.equal(r.p, 0.9);
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 1);
});

test('decide: systemOne paused falls through to chat', async () => {
  const { local, sys, chat } = makeLocal({ fallback: 'paused' }, JSON.stringify({ answer: 'yes', p: 0.92 }), 'chat-model');
  const r = await decide(local, { kind: 'yesno', input: 'paused state', means: 'paused' });
  assert.equal(r.answer, true);
  assert.equal(r.p, 0.92);
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 1);
});

test('decide: systemOne error falls through to chat', async () => {
  const { local, sys, chat } = makeLocal({ fallback: 'error', detail: 'HTTP 503' }, JSON.stringify({ answer: 'yes', p: 0.88 }), 'chat-model');
  const r = await decide(local, { kind: 'yesno', input: 'error state', means: 'error' });
  assert.equal(r.answer, true);
  assert.equal(r.p, 0.88);
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 1);
});

test('decide: systemOne down falls through to chat', async () => {
  const { local, sys, chat } = makeLocal({ fallback: 'down', detail: 'endpoint unreachable' }, JSON.stringify({ answer: 'no', p: 0.91 }), 'chat-model');
  const r = await decide(local, { kind: 'yesno', input: 'down state', means: 'down' });
  assert.equal(r.answer, false);
  assert.equal(r.p, 0.91);
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 1);
});

test('decide: systemOne off falls through to chat (chat is only remaining path)', async () => {
  const { local, sys, chat } = makeLocal({ fallback: 'off' }, JSON.stringify({ answer: 'yes', p: 0.85 }), 'chat-model');
  const r = await decide(local, { kind: 'yesno', input: 'off state', means: 'off' });
  assert.equal(r.answer, true);
  assert.equal(r.p, 0.85);
  assert.equal(r.model, 'chat-model');
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 1);
});

test('decide: systemOne no model falls through to chat', async () => {
  const { local, sys, chat } = makeLocal({ fallback: 'no model' }, JSON.stringify({ answer: 'no', p: 0.9 }), 'chat-model');
  const r = await decide(local, { kind: 'yesno', input: 'no model state', means: 'nomodel' });
  assert.equal(r.answer, false);
  assert.equal(r.p, 0.9);
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 1);
});

test('decide: systemOne bad answer falls through to chat', async () => {
  const { local, sys, chat } = makeLocal({ fallback: 'bad answer' }, JSON.stringify({ answer: 'yes', p: 0.88 }), 'chat-model');
  const r = await decide(local, { kind: 'yesno', input: 'bad answer state', means: 'bad' });
  assert.equal(r.answer, true);
  assert.equal(r.p, 0.88);
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 1);
});

test('decide: systemOne no result (null) falls through to chat', async () => {
  const { local, sys, chat } = makeLocal(null, JSON.stringify({ answer: 'yes', p: 0.87 }), 'chat-model');
  const r = await decide(local, { kind: 'yesno', input: 'null result state', means: 'null' });
  assert.equal(r.answer, true);
  assert.equal(r.p, 0.87);
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 1);
});

test('decide: chat fallback returns its own fallback when the API call fails', async () => {
  // Create a local where local.call returns { fallback: 'down' } directly
  const calls = [];
  const local = {
    async decide() { return { q: { fallback: 'timeout' } }; },
    async call(job, o) {
      calls.push({ job, ...o });
      return { fallback: 'down' };
    },
  };
  const r = await decide(local, { kind: 'yesno', input: 'double fail state', means: 'double' });
  assert.deepEqual(r, { fallback: 'down' });
  assert.equal(calls.length, 1);
});

test('decide: chat fallback bad JSON returns bad answer', async () => {
  const { local } = makeLocal({ fallback: 'timeout' }, 'not json at all');
  const r = await decide(local, { kind: 'yesno', input: 'bad json state', means: 'badjson' });
  assert.deepEqual(r, { fallback: 'bad answer' });
});

// ── Edge cases ───────────────────────────────────────────────────────

test('decide: no local endpoint returns no endpoint', async () => {
  const r = await decide(null, { kind: 'yesno', input: 'no local', means: 'nope' });
  assert.deepEqual(r, { fallback: 'no endpoint' });
});

test('decide: input too long returns input too long', async () => {
  const { local } = makeLocal({ answer: true, p: 0.9 }, 'should not reach');
  const longInput = 'x'.repeat(24001);
  const r = await decide(local, { kind: 'yesno', input: longInput, means: 'too long' });
  assert.deepEqual(r, { fallback: 'input too long' });
});

test('decide: no local.decide function skips systemOne and goes to chat', async () => {
  const chat = fakeChat(JSON.stringify({ answer: 'yes', p: 0.9 }), 'chat-model');
  const local = { call: chat.call.bind(chat) };
  const r = await decide(local, { kind: 'yesno', input: 'no systemOne', means: 'no' });
  assert.equal(r.answer, true);
  assert.equal(r.p, 0.9);
  assert.equal(chat.calls.length, 1);
});

test('decide: unformattable question (wide score range) skips systemOne and goes to chat', async () => {
  // A score question with range > 9 cannot be expressed as systemOne score
  const chat = fakeChat(JSON.stringify({ answer: 5, p: 0.85 }), 'chat-model');
  const local = { call: chat.call.bind(chat) };
  const r = await decide(local, { kind: 'score', input: 'wide range', means: 'rate', range: [0, 15] });
  assert.equal(r.answer, 5);
  assert.equal(r.p, 0.85);
  assert.equal(chat.calls.length, 1);
});

// ── Question types ───────────────────────────────────────────────────

test('decide: choice systemOne timeout falls through to chat', async () => {
  const { local, sys, chat } = makeLocal({ fallback: 'timeout' }, JSON.stringify({ answer: 'feature', p: 0.88 }), 'chat-model');
  const r = await decide(local, { kind: 'choice', input: 'choice state', means: 'classify', options: [{ name: 'bug', means: 'a defect' }, { name: 'feature', means: 'new capability' }] });
  assert.equal(r.answer, 'feature');
  assert.equal(r.p, 0.88);
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 1);
});

test('decide: score systemOne timeout falls through to chat', async () => {
  // range [0,9] = 10 levels which is the max (max - min <= 9)
  const { local, sys, chat } = makeLocal({ fallback: 'timeout' }, JSON.stringify({ answer: 5, p: 0.93 }), 'chat-model');
  const r = await decide(local, { kind: 'score', input: 'score state', means: 'rate', range: [0, 9] });
  assert.equal(r.answer, 5);
  assert.equal(r.p, 0.93);
  assert.equal(sys.calls.length, 1);
  assert.equal(chat.calls.length, 1);
});

// ── State logging constants ──────────────────────────────────────────

test('decide: LOG_STATE is true by default (state logging enabled)', async () => {
  assert.equal(D.LOG_STATE, true);
  assert.equal(typeof D.STATE_LOG_MAX, 'number');
  assert.ok(D.STATE_LOG_MAX > 0);
  assert.ok(D.STATE_LOG_MAX < D.STATE_MAX);
});

test('decide: STATE_LOG_MAX is less than STATE_MAX', async () => {
  assert.ok(D.STATE_LOG_MAX < D.STATE_MAX);
});
