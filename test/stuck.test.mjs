// PRD "Standing checks": the dashboard's [stuck] lines and toasts (web/dashboard/stuck.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newStuck, stuckLines, stuckOf } from '../web/dashboard/stuck.js';

/** A tiny h(): { tag, attrs, children }. */
const h = (tag, attrs = {}, ...children) => ({ tag, attrs, children: children.flat().filter(c => c != null) });
const cause = (text, c = 'gate queued') => ({ cause: c, text, since: '2026-11-28T10:00:00.000Z' });
const agent = (id, ...stuck) => ({ id, stuck: stuck.length ? JSON.stringify(stuck) : null });

test('an agent with open causes shows one line each, without its id; none shows nothing', () => {
  const a = agent('claude_x_1', cause('claude_x_1 stuck: gate queued for 61 min; gate job t_1 has not started'));
  assert.equal(stuckOf(a).length, 1);
  const el = stuckLines(h, a);
  assert.equal(el.attrs.class, 'stuck');
  assert.equal(el.children[0].attrs.text, '⚠ stuck: gate queued for 61 min; gate job t_1 has not started');
  assert.equal(stuckLines(h, agent('y')), null);
  assert.deepEqual(stuckOf({ stuck: 'not json' }), []);
});

test('each new [stuck] toasts once; the first board (a reload) toasts nothing; a cause that clears and comes back toasts again', () => {
  const seen = { primed: false, texts: new Set() };
  const one = cause('a stuck: gate queued for 61 min; x');
  assert.deepEqual(newStuck(seen, { agents: [agent('a', one)] }), []);
  assert.deepEqual(newStuck(seen, { agents: [agent('a', one)] }), []);
  const two = cause('b stuck: unparking (mail) for 30 min; y', 'unparking');
  assert.deepEqual(newStuck(seen, { agents: [agent('a', one), agent('b', two)] }), [two.text]);
  assert.deepEqual(newStuck(seen, { agents: [agent('a'), agent('b', two)] }), []);
  assert.deepEqual(newStuck(seen, { agents: [agent('a', one), agent('b', two)] }), [one.text]);
});
