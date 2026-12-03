import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveTaskActivity } from '../src/task-activity.mjs';

const T0 = '2026-12-03T12:00:00.000Z';
const T1 = '2026-12-03T12:06:00.000Z';
const RESET = '2026-12-03T16:00:00.000Z';

const agent = (over = {}) => ({
  id: 'agy_gemini_12345',
  state: 'working',
  container: 'running',
  paused_at: null,
  sha: 'sha1',
  vendor: 'agy',
  host: 'hub',
  updated_at: T0,
  ...over,
});

test('deriveTaskActivity covers all 10 activity kinds and key sub-states', () => {
  // 1. building (working, starting, queued for slot, flow progress, map progress)
  assert.deepEqual(deriveTaskActivity({ agent: agent() }), { kind: 'building', since: T0 });
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'spawning', step: 'pulling image', step_at: T1 }) }),
    { kind: 'building', label: 'starting', since: T1, detail: 'pulling image' },
  );
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'queued', container: 'none' }), blocker: 'waiting for a free worker' }),
    { kind: 'building', label: 'queued', since: T0, detail: 'waiting for a free worker' },
  );
  assert.deepEqual(
    deriveTaskActivity({
      agent: agent({ flow: JSON.stringify({ done: 4, total: 10, at: T1 }) }),
      nowMs: Date.parse(T1) + 5000,
    }),
    { kind: 'building', progress: { done: 4, total: 10 }, since: T0 },
  );

  // 2. tests (running worker test job with live progress + expected total, queued test, spec test writer)
  assert.deepEqual(
    deriveTaskActivity({
      agent: agent(),
      openAgentJob: { id: 't1', state: 'running', claimed_at: T1, created_at: T0, gpu: 0, on_host: 0 },
      testProgress: { step: 'tests', line: 'ok 3 - auth', results: 3 },
      expectedTests: 7,
    }),
    { kind: 'tests', progress: { done: 3, total: 7, step: 'tests' }, since: T1, detail: 'ok 3 - auth' },
  );
  assert.deepEqual(
    deriveTaskActivity({
      agent: agent({ state: 'waiting', container: 'none', depends_on: 'tw_1' }),
      testWriter: { id: 'tw_1', role: 'tests', updated_at: T1 },
    }),
    { kind: 'tests', label: 'spec tests', since: T1, detail: 'waiting for spec tests (tw_1)' },
  );

  // 3. gate (running with 3/7 progress, multi-job round 1/2, waiting for GPU)
  assert.deepEqual(
    deriveTaskActivity({
      agent: agent({ state: 'done', gate: 'tests' }),
      openGateJob: { id: 'g1', state: 'running', claimed_at: T1, created_at: T0, gpu: 0, on_host: 0 },
      testProgress: { step: 'tests', line: 'ok 3 - api', results: 3 },
      expectedTests: 7,
    }),
    { kind: 'gate', progress: { done: 3, total: 7, step: 'tests' }, since: T1, detail: 'ok 3 - api' },
  );
  assert.deepEqual(
    deriveTaskActivity({
      agent: agent({ state: 'done', gate: 'tests' }),
      gateJobs: [{ id: 'g1', report: { status: 'pass' } }, { id: 'g2', report: null }],
      openGateJob: { id: 'g2', state: 'queued', created_at: T1, gpu: 1, on_host: 0 },
    }),
    { kind: 'gate', progress: { done: 1, total: 2, step: 'queued' }, since: T1, detail: 'GPU gate queued' },
  );
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'done', gate: 'tests' }), status: 'gate: waiting for GPU' }),
    { kind: 'gate', since: T0, detail: 'waiting for GPU' },
  );

  // 4. review (in progress with reset countdown, approved, changes while working)
  assert.deepEqual(
    deriveTaskActivity({
      agent: agent({ state: 'done' }),
      review: { reviewer: 'codex_r_1', round: 2, state: 'waiting for codex reset', verdict: null },
      reviewerSince: T1,
      reviewerResetsAt: RESET,
    }),
    { kind: 'review', round: 2, verdict: null, since: T1, resets_at: RESET, detail: 'waiting for codex reset' },
  );
  assert.deepEqual(
    deriveTaskActivity({
      agent: agent({ state: 'done' }),
      review: { reviewer: 'codex_r_1', round: 1, state: 'approved', verdict: 'approve', summary: 'Looks good' },
    }),
    { kind: 'review', round: 1, verdict: 'approve', since: T0, detail: 'Looks good' },
  );
  assert.deepEqual(
    deriveTaskActivity({
      agent: agent({ state: 'working' }),
      review: { reviewer: 'codex_r_1', round: 2, state: 'changes', verdict: 'changes', summary: 'Fix guard' },
    }),
    { kind: 'review', round: 2, verdict: 'changes', since: T0, detail: 'Fix guard' },
  );

  // 5. quota (queued waiting on vendor reset)
  assert.deepEqual(
    deriveTaskActivity({
      agent: agent({ state: 'queued', container: 'none' }),
      quotaWait: { resets_at: RESET, vendor: 'agy', detail: 'waiting for agy Gemini 5h reset' },
    }),
    { kind: 'quota', resets_at: RESET, since: T0, detail: 'waiting for agy Gemini 5h reset' },
  );

  // 6. dep (waiting on dependency, stacked reported task, uncreated task with deps)
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'waiting', container: 'none' }), openDeps: ['schema', 'api'] }),
    { kind: 'dep', since: T0, detail: 'waiting on schema, api' },
  );
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'done', gate: 'tests' }), openDeps: ['schema'] }),
    { kind: 'dep', since: T0, detail: 'stacked on schema' },
  );
  assert.deepEqual(
    deriveTaskActivity({ agent: null, dependsOn: ['schema'] }),
    { kind: 'dep', detail: 'waiting on schema' },
  );

  // 7. blocked / stuck (ask, stuck causes, paused, offline host, protected, partial, review stuck)
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'blocked' }), ask: { question: 'Use SQLite?', at: T1 } }),
    { kind: 'blocked', label: 'needs answer', since: T1, detail: 'Use SQLite?' },
  );
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ stuck: JSON.stringify([{ cause: 'idle', text: 'idle 15m', since: T1 }]) }) }),
    { kind: 'blocked', label: 'stuck', since: T1, detail: 'idle 15m' },
  );
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ paused_at: T1 }) }),
    { kind: 'blocked', label: 'paused', since: T1, detail: 'paused by you' },
  );
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ host: 'gpu-box' }), hostDown: 'offline' }),
    { kind: 'blocked', label: 'host offline', since: T0, detail: 'host gpu-box is offline' },
  );
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'done', protected: '.github/ci.yml' }) }),
    { kind: 'blocked', label: 'protected', since: T0, detail: 'protected paths need approval' },
  );
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'done', gate: 'partial' }) }),
    { kind: 'blocked', label: 'partial', since: T0, detail: 'partial report; delegator decides' },
  );
  assert.deepEqual(
    deriveTaskActivity({
      agent: agent({ state: 'done', review_state: 'stuck', review_sha: 'sha1' }),
      review: { reviewer: 'r1', round: 3, state: 'stuck', verdict: 'changes', summary: 'Still failing' },
    }),
    { kind: 'blocked', label: 'review stuck', since: T0, detail: 'Still failing' },
  );

  // 8. merging (landing.merging_since, CI, ready to merge)
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'done' }), landing: { merging_since: T1 } }),
    { kind: 'merging', since: T1 },
  );
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'done', gate: 'ci' }) }),
    { kind: 'merging', label: 'CI', since: T0, detail: 'waiting for CI to merge' },
  );
  assert.deepEqual(
    deriveTaskActivity({
      agent: agent({ state: 'done', gate: 'tests' }),
      gateJobs: [{ id: 'g1', report: { status: 'pass' } }],
    }),
    { kind: 'merging', since: T0, detail: 'ready to merge' },
  );

  // 9. merged
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'merged', container: 'none' }) }),
    { kind: 'merged', since: T0 },
  );

  // 10. failed (failed, killed, exited, closed)
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'failed', container: 'none', step_error: 'docker exit 137' }) }),
    { kind: 'failed', label: 'failed', since: T0, detail: 'docker exit 137' },
  );
  assert.deepEqual(
    deriveTaskActivity({ agent: agent({ state: 'killed', container: 'none' }) }),
    { kind: 'failed', label: 'killed', since: T0 },
  );
});

test('deriveTaskActivity handles item map tasks whose parent row stays waiting while batches run', () => {
  const waitingRow = agent({ state: 'waiting', container: 'none' });
  const runningMap = {
    kind: 'items',
    batches: [
      { task: 'm.1', state: 'merged', is: { merged: true } },
      { task: 'm.2', state: 'working', is: {} },
    ],
  };
  assert.deepEqual(
    deriveTaskActivity({ agent: waitingRow, map: runningMap }),
    { kind: 'building', progress: { done: 1, total: 2 }, since: T0 },
  );
  const lostMap = {
    kind: 'items',
    batches: [
      { task: 'm.1', state: 'merged', is: { merged: true } },
      { task: 'm.2', state: 'killed', is: {} },
    ],
  };
  assert.deepEqual(
    deriveTaskActivity({ agent: waitingRow, map: lostMap }),
    { kind: 'failed', label: 'killed', progress: { done: 1, total: 2 }, since: T0, detail: 'batch m.2 killed' },
  );
});
