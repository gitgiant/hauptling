import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';

// The legacy ended_at backfill matches the event kind to the stored plan state.
test('the end-time backfill takes only the event kind matching the plan state', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-plan-backfill-kind-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'broker.db');
  const time = Date.now();
  const ago = (minutes) => new Date(time - minutes * 60e3).toISOString();

  const original = openDb(path);
  try {
    original.prepare('INSERT INTO delegators (id, created_at) VALUES (?, ?)').run('d', ago(120));
    const plan = original.prepare("INSERT INTO plans (id, delegator, tasks, state, created_at) VALUES (?, 'd', '[]', ?, ?)");
    // Cancelled 26 h ago; its last running task merged an hour ago and emitted plan-done.
    plan.run('p_cancelled_late_merge', 'cancelled', ago(60 * 26 + 5));
    // Done: an older plan-cancelled event, then the newer plan-done that counts.
    plan.run('p_done_after_cancel', 'done', ago(60 * 3));
    // Done with only a plan-cancelled event: no matching kind, so no end time.
    plan.run('p_done_cancel_only', 'done', ago(60 * 2));
    const event = original.prepare('INSERT INTO events (delegator, kind, text, at, data) VALUES (?, ?, ?, ?, ?)');
    event.run('d', 'plan-cancelled', 'plan p_cancelled_late_merge cancelled: 1 killed', ago(60 * 26), '{"plan":"p_cancelled_late_merge"}');
    event.run('d', 'plan-done', 'plan p_cancelled_late_merge: every task merged', ago(60), '{"plan":"p_cancelled_late_merge"}');
    event.run('d', 'plan-cancelled', 'plan p_done_after_cancel cancelled: 1 killed', ago(60 * 5), '{"plan":"p_done_after_cancel"}');
    event.run('d', 'plan-done', 'plan p_done_after_cancel: every task merged', ago(60 * 1.5), '{"plan":"p_done_after_cancel"}');
    event.run('d', 'plan-cancelled', 'plan p_done_cancel_only cancelled: 1 killed', ago(60 * 1.7), '{"plan":"p_done_cancel_only"}');
    original.exec('UPDATE plans SET ended_at = NULL');
    original.exec('ALTER TABLE plans DROP COLUMN ended_at');
  } finally {
    original.close();
  }

  const db = openDb(path);
  try {
    const ended = Object.fromEntries(db.prepare('SELECT id, ended_at FROM plans').all().map(({ id, ended_at }) => [id, ended_at]));
    assert.equal(ended.p_cancelled_late_merge, ago(60 * 26));
    assert.equal(ended.p_done_after_cancel, ago(60 * 1.5));
    assert.equal(ended.p_done_cancel_only, null);
    const shown = createCore({ db }).planPanel().map(({ plan }) => plan);
    assert.ok(!shown.includes('p_cancelled_late_merge'));
  } finally {
    db.close();
  }
});
