import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { QUIET_HOLD_MS } from '../src/core.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import * as D from '../src/decisions.mjs';
import * as wake from '../src/wake.mjs';
import { settle, tempClones } from './clone-fixture.mjs';

// PRD "Decision models for agent-to-agent traffic", item 1: the wake filter. The model is faked (`local.decide`), and
// it logs its calls like the real one, so labels and calibration run as they do.

const Q = wake.WAKE_QUESTION;
const MIN = 60e3;

test('asked kinds: reports and questions; the deterministic kinds keep their wake rules', () => {
  assert.equal(wake.askedQuestion('report'), Q);
  assert.equal(wake.askedQuestion('question'), Q);
  for (const k of ['parked', 'unparked', 'plan-started', 'renamed', 'merged', 'failed', 'ask', 'review-stuck', 'use-it', 'review-changes']) {
    assert.equal(wake.askedQuestion(k), null, k);
  }
  assert.equal(D.loadCatalogue().get(Q).type, 'noul', 'the question is in the catalogue as noul');
});

test('a held event needs an answer that is calibrated, sure and no', () => {
  assert.equal(wake.quietByAnswer({ answer: 'no', sure: true, p: 0.1 }), true);
  assert.equal(wake.quietByAnswer({ answer: 'no', sure: false, p: 0.1 }), false, 'advisory: only logged');
  assert.equal(wake.quietByAnswer({ answer: 'yes', sure: true, p: 0.95 }), false);
  assert.equal(wake.quietByAnswer({ fallback: 'down' }), false, 'no answer: the event wakes');
  assert.equal(wake.quietByAnswer(null), false);
});

test('the state names the kind, the worker and the text, bounded', () => {
  const s = wake.wakeState({ kind: 'report', agent: 'a1', text: 'x'.repeat(5000) });
  assert.match(s, /^Event: report\nWorker: a1\nText: x+$/);
  assert.ok(s.length <= wake.WAKE_STATE_MAX + 60);
});

test('label: yes when a delegator command names the worker within 10 min of the read, no after that, open before', () => {
  const readAt = Date.parse('2026-12-03T10:00:00Z');
  const named = { at: readAt + 3 * MIN, text: 'status {"agent":"a1"}' };
  assert.equal(wake.wakeTruth({ agent: 'a1', readAt, touches: [named], now: readAt + 5 * MIN }), null, 'window still open');
  assert.equal(wake.wakeTruth({ agent: 'a1', readAt, touches: [named], now: readAt + 10 * MIN }), 'yes');
  assert.equal(wake.wakeTruth({ agent: 'a1', readAt, touches: [], now: readAt + 10 * MIN }), 'no');
  assert.equal(wake.wakeTruth({ agent: 'a2', readAt, touches: [named], now: readAt + 10 * MIN }), 'no', 'another worker');
  assert.equal(wake.wakeTruth({ agent: 'a1', readAt, touches: [{ at: readAt - MIN, text: 'merge a1' }], now: readAt + 10 * MIN }), 'no', 'before the read');
  assert.equal(wake.wakeTruth({ agent: 'a1', readAt, touches: [{ at: readAt + 11 * MIN, text: 'merge a1' }], now: readAt + 10 * MIN }), 'no', 'after the window');
});

// ---------- core: the wake filter on a delegator's events ----------

const host = () => ({
  workRoot: '/hl/work',
  async run(slot, argv) { if (argv[0] === 'cat') throw new Error('no file'); return { stdout: '' }; },
  async startWorker() {}, async stopWorker() {}, async tmuxType() {}, async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
  async pauseWorker() { throw new Error('nothing to freeze'); }, async unpauseWorker() { throw new Error('nothing to thaw'); },
  dropSession() {}, saveSession() { return []; }, attachArgv: () => [],
});

/** `local.decide`: the wake question answers `no` (or `yes`); `sure` makes it calibrated. Other questions fall back. */
function fakeLocal(db, { no = true, sure = false } = {}) {
  const asked = [];
  return {
    db,
    asked,
    list: () => ({ endpoints: [] }),
    workerReady: () => ({ reason: 'no endpoint' }),
    async decide({ state, questions, subject, agent }) {
      const out = {};
      for (const [name, q] of Object.entries(questions)) {
        const id = typeof q === 'string' ? q : q.id;
        if (id !== Q) { out[name] = { fallback: 'down' }; continue; }
        asked.push({ state, agent });
        const answer = no ? 'no' : 'yes';
        const call = D.logCall(db, { question: id, version: 1, type: 'noul', model: 'kev', p: 0.95, answer, subject, agent, at: new Date().toISOString() });
        out[name] = { type: 'noul', answer, p: 0.95, id: call, model: 'kev', advisory: !sure, threshold: 0.8, sure };
      }
      return out;
    },
  };
}

/** Calibrated: 30 labelled answers, so the question's use waits for its answer. */
function calibrate(db) {
  for (let i = 0; i < D.ADVISORY_UNDER; i++) {
    D.labelDecision(db, D.logCall(db, { question: Q, version: 1, type: 'noul', model: 'kev', p: 0.99, answer: 'no', subject: 'seed', at: '2026-11-01T00:00:00.000Z' }), 'no');
  }
}

async function setup({ no = true, sure = false, withLocal = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-wake-'));
  const clones = tempClones();
  const db = openDb(join(dir, 'hauptling.db'));
  const local = withLocal ? fakeLocal(db, { no, sure }) : null;
  const core = createCore({ db, host: host(), github: { gitAuthEnv: async () => ({}) }, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(dir, 'none.json')), local, workerUrl: 'http://w', publicUrl: 'http://127.0.0.1:47800', runnerToken: 'RUN', clone: clones.clone });
  const { id: delegator } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 1 });
  const { id } = await core.call('spawn', { delegator, brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  db.prepare('DELETE FROM events').run();
  const report = (text) => core.call('report', { text }, { role: 'agent', agent: id });
  const unread = () => db.prepare('SELECT kind, quiet, agent FROM events WHERE consumed_at IS NULL ORDER BY id').all();
  const done = () => { db.close(); rmSync(dir, { recursive: true, force: true }); };
  return { db, core, delegator, id, report, unread, done, local };
}

test('done report stays quiet and is not sent to the wake model', async () => {
  const s = await setup({ no: true, sure: false });
  const fl = s.local;
  await s.report('done');
  await settle();
  const [ev] = s.unread().filter(e => e.kind === 'report');
  assert.equal(ev.quiet, 1, 'done report is quiet');
  assert.equal(fl.asked.length, 0);
  const kv = s.db.prepare("SELECT value FROM kv WHERE key LIKE 'wake-call:%'").all();
  assert.equal(kv.length, 0, 'quiet reports do not need a wake label');
  s.done();
});

test('calibrated no: a report is held quiet, and comes with the next waking event', async () => {
  const s = await setup({ no: true, sure: true });
  calibrate(s.db);
  await s.report('done');
  await settle();
  assert.deepEqual(s.unread().filter(e => e.kind === 'report').map(e => [e.kind, e.quiet]), [['report', 1]], 'held quiet');
  assert.equal(s.local.asked.length, 0);
  s.core.emit(s.delegator, null, 'ready', 'next waking event');
  const kinds = (await s.core.call('wait', { delegator: s.delegator, timeout: 0.1 })).events.map(e => e.kind);
  assert.ok(kinds.includes('report'), 'delivered with the waking event that came with it');
  assert.ok(kinds.includes('ready'));
  s.done();
});

test('calibrated no: the held report is delivered after the 30 min hold, when nothing wakes', async () => {
  const s = await setup({ no: true, sure: true });
  calibrate(s.db);
  await s.report('done');
  await settle();
  s.db.prepare("UPDATE events SET consumed_at = ? WHERE kind = 'gate-error'").run(new Date().toISOString());
  const early = await s.core.call('wait', { delegator: s.delegator, timeout: 0.2 });
  assert.deepEqual(early.events, [], 'held: no wake-up for a quiet event');
  s.db.prepare('UPDATE events SET at = ? WHERE consumed_at IS NULL').run(new Date(Date.now() - QUIET_HOLD_MS - 1000).toISOString());
  const got = await s.core.call('wait', { delegator: s.delegator, timeout: 1 });
  assert.deepEqual(got.events.map(e => e.kind), ['report'], 'delivered after the hold');
  s.done();
});

test('calibrated yes does not override a done report being quiet', async () => {
  const s = await setup({ no: false, sure: true });
  calibrate(s.db);
  await s.report('done');
  await settle();
  assert.deepEqual(s.unread().filter(e => e.kind === 'report').map(e => [e.kind, e.quiet]), [['report', 1]]);
  s.done();
});
