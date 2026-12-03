import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, kvGet } from '../src/db.mjs';
import * as D from '../src/decisions.mjs';
import { createLocal, notDecisionKey } from '../src/local.mjs';
import { SCHEMA, validate } from '../src/settings.mjs';

const callRow = (db, id) => db.prepare('SELECT state FROM decision_calls WHERE id = ?').get(id);

test('settings: decisionStateLog is on by default and is validated as true or false', () => {
  assert.equal(SCHEMA.decisionStateLog.default, true);
  assert.equal(validate({ decisionStateLog: false }).values.decisionStateLog, false);
  assert.equal(validate({ decisionStateLog: 'no' }).problems.length, 1);
});

test('logCall: logState false stores no input', () => {
  const db = openDb(':memory:');
  const id = D.logCall(db, { question: 'q', version: 1, type: 'noul', model: 'kev', p: 0.9, answer: 'yes', at: '2026-12-03T00:00:00Z', state: 'hello', logState: false });
  assert.equal(callRow(db, id).state, null);
});

test('logCall: input is kept for the newest STATE_KEEP calls only', () => {
  const db = openDb(':memory:');
  const ids = [];
  for (let i = 0; i < D.STATE_KEEP + 3; i++) ids.push(D.logCall(db, { question: 'q', version: 1, type: 'noul', model: 'kev', p: 0.9, answer: 'yes', at: '2026-12-03T00:00:00Z', state: `s${i}` }));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM decision_calls WHERE state IS NOT NULL').get().n, D.STATE_KEEP);
  assert.equal(callRow(db, ids[0]).state, null);
  assert.equal(callRow(db, ids.at(-1)).state, `s${D.STATE_KEEP + 2}`);
});

test('ask: logState false is passed through to the call log', async () => {
  const db = openDb(':memory:');
  const post = async () => ({ json: { q: { noul: 0.9 } }, model: 'kev', ms: 1, endpoint: 'e' });
  const catalogue = D.loadCatalogue(D.CATALOGUE_DIR);
  const r = await D.ask({ db, post, catalogue, state: 'the input', questions: { q: 'delegator-must-act' }, logState: false });
  assert.ok(r.q.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM decision_calls WHERE state IS NOT NULL').get().n, 0);
});

test('local: a 501 "not a decision model" keeps that model out of decision picks', async () => {
  const db = openDb(':memory:');
  const cfg = { local: { endpoints: [{ name: 'e', url: 'http://e.test', type: 'llama.cpp', workers: 2, models: {}, jobs: {} }] } };
  const asked = [];
  const fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'openjev-flash-9b', status: { value: 'loaded' } }, { id: 'kev-9b', status: { value: 'loaded' } }] }), { status: 200 });
    if (u.includes('/props')) return new Response('{"default_generation_settings":{"n_ctx":65536}}', { status: 200 });
    if (u.endsWith('/v1/systemone')) {
      const model = JSON.parse(init.body).model;
      asked.push(model);
      return model === 'kev-9b' ? new Response('{"error":"This model is not a decision model"}', { status: 501 }) : new Response('{"error":"boom"}', { status: 500 });
    }
    return new Response('{}', { status: 404 });
  };
  const local = createLocal({ db, config: () => cfg, fetch, checkMs: 1e9, loadMs: 10 });
  const first = await local.decide({ state: 'x', questions: { q: 'delegator-must-act' }, timeoutMs: 3000 });
  assert.equal(first.q.fallback, 'no model');
  assert.equal(kvGet(db, notDecisionKey('e', 'kev-9b')), '1');
  assert.deepEqual(asked, ['kev-9b']);
  await local.decide({ state: 'x', questions: { q: 'delegator-must-act' }, timeoutMs: 3000 });
  assert.equal(asked.filter(m => m === 'kev-9b').length, 1, 'the flagged model is not asked again');
});
