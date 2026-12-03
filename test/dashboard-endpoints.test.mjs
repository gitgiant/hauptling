import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JOBS, stateOf, slotsText, keyText, jobsAfter, ctxText, endpointBody } from '../web/dashboard/endpoints.js';

test('endpoint state, slots and key lines read the broker list, never a key', () => {
  assert.equal(stateOf({ paused: true, up: true }), 'paused');
  assert.equal(stateOf({ up: true }), 'up');
  assert.equal(stateOf({ up: false }), 'down');
  assert.equal(stateOf({ up: null }), 'unknown');
  assert.equal(slotsText({ workers_used: 1, workers: 3 }), '1/3 slots');
  assert.equal(slotsText({}), '0/1 slots');
  assert.equal(keyText({ key_set: true }), 'key set');
  assert.equal(keyText({}), 'no key');
});

test('toggling one job keeps the others and stays in JOBS order', () => {
  assert.deepEqual(jobsAfter(['worker', 'triage'], 'digest', true), ['triage', 'digest', 'worker']);
  assert.deepEqual(jobsAfter(['triage', 'digest'], 'triage', false), ['digest']);
  assert.deepEqual(jobsAfter(undefined, 'summary', true), ['summary']);
  assert.ok(JOBS.includes('worker') && JOBS.length === 6);
});

test('context shows in k, and unknown as ?', () => {
  assert.equal(ctxText(32768), '32k');
  assert.equal(ctxText(null), '?');
});

test('the add/edit body omits an empty key and an empty workers field; removeKey on edit sends noKey', () => {
  assert.deepEqual(endpointBody({ name: ' desktop ', url: ' http://d:1 ', type: 'ollama', workers: '2', key: '' }),
    { name: 'desktop', url: 'http://d:1', type: 'ollama', workers: 2 });
  assert.deepEqual(endpointBody({ name: 'd', url: 'http://d:1', type: '', workers: '', key: 'k' }),
    { name: 'd', url: 'http://d:1', type: 'llama.cpp', key: 'k' });
  assert.deepEqual(endpointBody({ name: 'd', url: 'u', type: 'openai', key: '', removeKey: true }, { edit: true }),
    { name: 'd', url: 'u', type: 'openai', noKey: true });
  assert.equal('noKey' in endpointBody({ name: 'd', url: 'u', removeKey: true }), false, 'only edit sends noKey');
});
