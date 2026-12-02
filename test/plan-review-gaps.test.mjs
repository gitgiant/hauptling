import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout } from 'node:timers/promises';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

for (const alreadyMigrated of [false, true]) {
  test(`plan end times are backfilled with ${alreadyMigrated ? 'an existing' : 'a new'} ended_at column`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'hl-plan-review-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'broker.db');
    const time = Date.now();
    const ago = (minutes) => new Date(time - minutes * 60e3).toISOString();

    const original = openDb(path);
    try {
      original.prepare('INSERT INTO delegators (id, created_at) VALUES (?, ?), (?, ?)').run('d', ago(120), 'other', ago(120));
      const plan = original.prepare("INSERT INTO plans (id, delegator, tasks, state, created_at) VALUES (?, 'd', '[]', ?, ?)");
      plan.run('p_demo', 'done', ago(90));
      plan.run('p_demo2', 'done', ago(80));
      plan.run('p_done', 'done', ago(50));
      plan.run('p_cancelled', 'cancelled', ago(40));
      plan.run('p_no_event', 'done', ago(30));
      plan.run('p_active', 'active', ago(20));
      const event = original.prepare('INSERT INTO events (delegator, kind, text, at, data) VALUES (?, ?, ?, ?, ?)');
      event.run('d', 'plan-done', 'plan p_demo: every task merged', ago(60), null);
      event.run('d', 'plan-done', 'plan p_demo_other: every task merged', ago(15), null);
      event.run('d', 'plan-done', 'plan p_done: every task merged', ago(10), '{"plan":"p_done"}');
      event.run('d', 'plan-done', 'plan p_done (Title): every task merged', ago(5), '{"plan":"p_done"}');
      event.run('d', 'plan-cancelled', 'plan p_cancelled cancelled: 1 killed', ago(4), null);
      event.run('other', 'plan-cancelled', 'plan p_cancelled cancelled: 1 killed', ago(3), null);
      event.run('d', 'plan-cancelled', 'plan p_cancelled cancelled: 2 killed', ago(2), '{"plan":"p_different"}');
      event.run('d', 'plan-started', 'plan p_no_event started', ago(2), '{"plan":"p_no_event"}');
      event.run('d', 'plan-done', 'plan p_active: every task merged', ago(2), '{"plan":"p_active"}');
      if (!alreadyMigrated) original.exec('ALTER TABLE plans DROP COLUMN ended_at');
    } finally {
      original.close();
    }

    for (let i = 0; i < 2; i++) {
      const db = openDb(path);
      try {
        const plans = db.prepare('SELECT id, ended_at FROM plans ORDER BY created_at').all();
        assert.deepEqual(plans.map(({ id, ended_at }) => [id, ended_at]), [
          ['p_demo', ago(60)], ['p_demo2', null], ['p_done', ago(5)], ['p_cancelled', ago(4)], ['p_no_event', null], ['p_active', null],
        ]);
        assert.deepEqual(createCore({ db }).planPanel().map(({ plan, state }) => [plan, state]), [
          ['p_active', 'active'], ['p_cancelled', 'cancelled'], ['p_done', 'done'], ['p_demo', 'done'],
        ]);
        if (i === 0) {
          db.prepare("INSERT INTO events (delegator, kind, text, at) VALUES ('d', 'plan-cancelled', 'plan p_cancelled cancelled: 2 killed', ?)").run(ago(1));
        }
      } finally {
        db.close();
      }
    }
  });
}

async function setupRetry(t) {
  const db = openDb(':memory:');
  const settle = () => setTimeout(30);
  t.after(async () => { await settle(); db.close(); });
  const stopped = [];
  const host = {
    workRoot: '/hl/work',
    async run(_user, argv) {
      if (argv[0] === 'cat') throw new Error('no file');
      if (argv.includes('--abbrev-ref')) return { stdout: 'main\n' };
      if (argv.includes('rev-parse')) return { stdout: 'abc123\n' };
      return { stdout: '' };
    },
    async startWorker() {}, async tmuxType() {},
    async stopWorker(_slot, session) { stopped.push(session); },
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    async hostGit() { return 'main'; },
  };
  const core = createCore({
    db, host, github: { gitAuthEnv: async () => ({}) },
    keys: { ...keyStore, getKey: () => null, getBudget: () => null },
    models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://w', runnerToken: 'RUN',
  });
  const rows = (plan) => db.prepare("SELECT * FROM agents WHERE plan = ? AND task = 'api' AND role = 'impl' ORDER BY rowid").all(plan);
  const markExited = async (plan) => {
    await settle();
    const [a] = rows(plan);
    assert.equal(a.state, 'working');
    db.prepare("UPDATE agents SET state = 'exited' WHERE id = ?").run(a.id);
    return rows(plan)[0];
  };
  const retryStartFailure = async (worker) => {
    db.prepare("UPDATE agents SET state = 'failed', dir = NULL WHERE id = ?").run(worker.id);
    const rule = core.emit(worker.delegator, worker.id, 'failed', 'No CLI at startup', undefined, { cause: 'no-cli' });
    assert.equal(rule?.rule, 'start');
    await settle();
    const replacement = rows(worker.plan).at(-1);
    assert.notEqual(replacement.id, worker.id);
    assert.equal(replacement.state, 'working');
  };
  return { db, core, rows, markExited, retryStartFailure, settle, stopped };
}

const repo = 'gitgiant/demo';
const api = { name: 'api', brief: 'Build the API', paths: ['src/api/**'], vendor: 'claude', model: 'haiku-5-5' };
const refusal = /api is exited .*: retry is for a killed, failed or closed task$/;

test('user and planner retries preserve an exited goal worker', async (t) => {
  const { db, core, rows, markExited, retryStartFailure, stopped } = await setupRetry(t);
  const { goal, planner } = await core.call('goal.start', { repo, spec: 'Build an API' });
  const { token } = db.prepare('SELECT token FROM agents WHERE id = ?').get(planner);
  const who = core.authenticate(token, 'ADMIN');
  await core.call('goal.submit', { plan: {
    requirements: [{ id: 'R1', text: 'The API answers' }],
    tasks: [{ ...api, covers: ['R1'] }],
  } }, who);
  const { plan } = db.prepare('SELECT plan FROM goals WHERE id = ?').get(goal);
  const worker = await markExited(plan);

  await assert.rejects(core.call('goal.task', { goal, task: 'api', action: 'retry' }), refusal);
  assert.deepEqual(rows(plan), [worker]);
  // A goal's plan stays protected even if its delegator's kind is absent.
  db.prepare('UPDATE delegators SET kind = NULL WHERE id = ?').run(goal);
  await assert.rejects(core.call('goal.retry', { task: 'api' }, who), refusal);
  assert.deepEqual(rows(plan), [worker]);
  assert.deepEqual(stopped, []);
  db.prepare("UPDATE delegators SET kind = 'goal' WHERE id = ?").run(goal);
  await retryStartFailure(worker);
});

test('plan.retry replaces an exited interactive worker and preserves one under a goal delegator', async (t) => {
  const { db, core, rows, markExited, retryStartFailure, settle, stopped } = await setupRetry(t);
  const { id: delegator } = await core.call('delegator.start', { repo, gate: false, automerge: false });
  const { plan } = await core.call('plan.submit', { delegator, plan: { tasks: [api] } });
  const worker = await markExited(plan);
  const args = { plan, task: 'api' };

  db.prepare("UPDATE delegators SET kind = 'goal' WHERE id = ?").run(delegator);
  await assert.rejects(core.call('plan.retry', args), refusal);
  assert.deepEqual(rows(plan), [worker]);
  assert.deepEqual(stopped, []);

  db.prepare('UPDATE delegators SET kind = NULL WHERE id = ?').run(delegator);
  const replacement = await core.call('plan.retry', args);
  assert.equal(replacement.replaces, worker.id);
  assert.notEqual(replacement.id, worker.id);
  await settle();
  const agents = rows(plan);
  assert.deepEqual(agents.map(({ id, state }) => [id, state]), [
    [worker.id, 'killed'], [replacement.id, 'working'],
  ]);
  assert.equal(stopped.length, 1);
  await retryStartFailure(agents[1]);
});
