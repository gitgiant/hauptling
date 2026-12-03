import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createLocal } from '../src/local.mjs';

/** Two llama.cpp endpoints, each with a loaded decision model; `answers[name]` is the systemone status for that endpoint. */
function fixture({ answers = { a: 200, b: 200 }, models = { a: 'kev-4b', b: 'kev-9b' } } = {}) {
  const db = openDb(':memory:');
  const cfg = { local: { endpoints: ['a', 'b'].map(name => ({ name, url: `http://${name}.test`, type: 'llama.cpp', workers: 2, models: {}, jobs: {} })) } };
  const asked = [];
  const fetch = async (url, init = {}) => {
    const u = String(url);
    const name = u.match(/^http:\/\/(\w)\.test/)?.[1];
    if (u.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: models[name], status: { value: 'loaded' } }] }), { status: 200 });
    if (u.includes('/props')) return new Response('{"default_generation_settings":{"n_ctx":65536}}', { status: 200 });
    if (u.endsWith('/v1/systemone')) {
      asked.push(name);
      const status = answers[name];
      return status === 200
        ? new Response(JSON.stringify({ q: { noul: 0.9 }, model: models[name] }), { status: 200 })
        : new Response(JSON.stringify({ error: 'boom' }), { status });
    }
    return new Response('{}', { status: 404 });
  };
  return { db, cfg, asked, fetch };
}

test('decision: a failed call stores its error text (≤300 chars) in local_calls', async () => {
  const { db, cfg, fetch } = fixture({ answers: { a: 500, b: 500 } });
  const local = createLocal({ db, config: () => cfg, fetch, checkMs: 1e9, loadMs: 10 });
  const r = await local.decide({ state: 'x', questions: { q: 'delegator-must-act' }, timeoutMs: 3000 });
  assert.equal(r.q.fallback, 'error');
  const row = db.prepare("SELECT outcome, error FROM local_calls WHERE job = 'decision' ORDER BY id DESC LIMIT 1").get();
  assert.equal(row.outcome, 'error');
  assert.match(row.error, /^HTTP 500: boom/);
  assert.ok(row.error.length <= 300);
});

test('decision: an ok call stores no error text', async () => {
  const { db, cfg, fetch } = fixture();
  const local = createLocal({ db, config: () => cfg, fetch, checkMs: 1e9, loadMs: 10 });
  await local.decide({ state: 'x', questions: { q: 'delegator-must-act' }, timeoutMs: 3000 });
  const row = db.prepare("SELECT outcome, error FROM local_calls WHERE job = 'decision' ORDER BY id DESC LIMIT 1").get();
  assert.equal(row.outcome, 'ok');
  assert.equal(row.error, null);
});

test('decision: a long error text is stored at most 300 characters', async () => {
  const { db, cfg } = fixture();
  const long = 'x'.repeat(900);
  const fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'kev-9b', status: { value: 'loaded' } }] }), { status: 200 });
    if (u.includes('/props')) return new Response('{"default_generation_settings":{"n_ctx":65536}}', { status: 200 });
    if (u.endsWith('/v1/systemone')) return new Response(JSON.stringify({ error: long }), { status: 500 });
    return new Response('{}', { status: 404 });
  };
  const one = { ...cfg, local: { endpoints: [cfg.local.endpoints[1]] } };
  const local = createLocal({ db, config: () => one, fetch, checkMs: 1e9, loadMs: 10 });
  await local.decide({ state: 'x', questions: { q: 'delegator-must-act' }, timeoutMs: 3000 });
  const row = db.prepare("SELECT error FROM local_calls WHERE job = 'decision' ORDER BY id DESC LIMIT 1").get();
  assert.ok(row.error.length <= 300);
  assert.match(row.error, /^HTTP 500: x+/);
});

test('decision: a call goes to the endpoint without a live worker, even if the holder has more free slots', async () => {
  const { db, cfg, asked, fetch } = fixture();
  const local = createLocal({ db, config: () => cfg, fetch, checkMs: 1e9, loadMs: 10 });
  local.setWorkers(() => ({ a: ['w1'] }));
  const r = await local.decide({ state: 'x', questions: { q: 'delegator-must-act' }, timeoutMs: 3000 });
  assert.equal(r.q.fallback, undefined, 'answered by b');
  assert.deepEqual(asked, ['b']);
});

test('decision: the holder is used only when no other endpoint has a decision model', async () => {
  const { db, cfg, asked, fetch } = fixture({ models: { a: 'kev-4b', b: 'ornith-1.5-9b' } });
  const local = createLocal({ db, config: () => cfg, fetch, checkMs: 1e9, loadMs: 10 });
  local.setWorkers(() => ({ a: ['w1'] }));
  const r = await local.decide({ state: 'x', questions: { q: 'delegator-must-act' }, timeoutMs: 3000 });
  assert.deepEqual(asked, ['a']);
});

test('decision: without a holder the choice is unchanged (most free slots)', async () => {
  const { db, cfg, asked, fetch } = fixture();
  const local = createLocal({ db, config: () => cfg, fetch, checkMs: 1e9, loadMs: 10 });
  local.setWorkers(() => ({}));
  await local.decide({ state: 'x', questions: { q: 'delegator-must-act' }, timeoutMs: 3000 });
  assert.equal(asked.length, 1);
});
