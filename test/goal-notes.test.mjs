/** Planner notes persisted on goals (PRD "Software Factory", part 4). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.mjs';
import { formatGoalNotes } from '../bin/hauptling.mjs';
import { plannerNotesBox } from '../web/dashboard/goals.js';
import { settle, setup, plan, planned } from './goal-fakes.mjs';

const notesPath = (t, id) => `${t.row(id).dir}/.hauptling/notes.md`;

test('parking stores .hauptling/notes.md with timestamp; unchanged keeps timestamp; empty/missing never erases; read errors never block park', async () => {
  const t = await setup();
  const r = await planned(t);
  const path = notesPath(t, r.planner);
  t.host.state.files[path] = '# Plan notes\nDecided on SQLite.\n';

  // Planner finishes its turn (Stop hook) -> parks after parkDelayMs (5 ms in fakes).
  await t.stop(r.planner);
  assert.equal(t.row(r.planner).state, 'parked');
  const g1 = t.goal(r.goal);
  assert.equal(g1.notes, '# Plan notes\nDecided on SQLite.');
  assert.ok(g1.notes_at, 'notes_at recorded');
  const firstAt = g1.notes_at;

  // Goal status returns notes, notes_at and the planner id.
  const st = await t.core.call('goal.status', { goal: r.goal });
  assert.equal(st.notes, '# Plan notes\nDecided on SQLite.');
  assert.equal(st.notes_at, firstAt);
  assert.equal(st.planner?.id, r.planner);

  const wakeAndPark = async (msg) => {
    await t.core.call('goal.ask', { goal: r.goal, text: msg });
    await settle();
    await t.core.call('mail.check', {}, t.as(r.planner));
    await t.stop(r.planner);
  };

  // Wake warm, park again with unchanged notes -> notes_at stays identical.
  await new Promise(res => setTimeout(res, 15));
  await wakeAndPark('quick check');
  assert.equal(t.row(r.planner).state, 'parked');
  assert.equal(t.goal(r.goal).notes_at, firstAt, 'unchanged notes keep old timestamp');

  // Wake warm, remove notes file (missing -> cat throws) -> still parks and keeps stored copy.
  delete t.host.state.files[path];
  await wakeAndPark('another check');
  assert.equal(t.row(r.planner).state, 'parked', 'missing notes never block parking');
  assert.equal(t.goal(r.goal).notes, '# Plan notes\nDecided on SQLite.');
  assert.equal(t.goal(r.goal).notes_at, firstAt);

  // Wake warm, write whitespace-only notes -> empty never erases stored copy.
  t.host.state.files[path] = '   \n\t\n';
  await wakeAndPark('third check');
  assert.equal(t.row(r.planner).state, 'parked');
  assert.equal(t.goal(r.goal).notes, '# Plan notes\nDecided on SQLite.');
  assert.equal(t.goal(r.goal).notes_at, firstAt);
});

test('notes are capped at ~16 KiB with a truncation marker', async () => {
  const t = await setup();
  const r = await planned(t);
  t.host.state.files[notesPath(t, r.planner)] = 'x'.repeat(20000);
  await t.stop(r.planner);
  const g = t.goal(r.goal);
  assert.ok(g.notes.length <= 16384, `expected <= 16384, got ${g.notes.length}`);
  assert.match(g.notes, /truncated/);
});

test('cold planner replacement stores live notes first, and falls back to stored copy when live read is empty', async () => {
  const t = await setup();
  const r = await planned(t);
  const p1 = r.planner;
  const p1Path = notesPath(t, p1);
  // Make p1 done (not parked) and cold (> 55 min old) with live notes on disk.
  t.host.state.files[p1Path] = 'Live note before cold replace';
  const oldIso = new Date(Date.now() - 2 * 3600e3).toISOString();
  t.db.prepare("UPDATE agents SET state = 'done', last_activity_at = ? WHERE id = ?").run(oldIso, p1);
  t.db.prepare('UPDATE identities SET seen_at = ? WHERE identity = ?').run(oldIso, p1);

  const digestOf = (id) => t.db.prepare('SELECT value FROM kv WHERE key = ?').get(`planner-digest:${id}`)?.value || '';

  const p2 = (await t.core.call('goal.ask', { goal: r.goal, text: 'wake cold 1' })).planner;
  await settle();
  assert.notEqual(p2, p1);
  assert.equal(t.goal(r.goal).notes, 'Live note before cold replace');
  assert.match(digestOf(p2), /Live note before cold replace/);

  // Now make p2 parked and cold, with NO live file on disk -> p3 digest uses stored copy.
  t.db.prepare("UPDATE agents SET state = 'parked', last_activity_at = ? WHERE id = ?").run(oldIso, p2);
  t.db.prepare('UPDATE identities SET seen_at = ? WHERE identity = ?').run(oldIso, p2);
  delete t.host.state.files[notesPath(t, p2)];

  const p3 = (await t.core.call('goal.ask', { goal: r.goal, text: 'wake cold 2' })).planner;
  await settle();
  assert.notEqual(p3, p2);
  assert.equal(t.goal(r.goal).notes, 'Live note before cold replace');
  assert.match(digestOf(p3), /Live note before cold replace/);
});

test('goal.kill saves the planner notes before cleaning up its container', async () => {
  const t = await setup();
  const r = await planned(t);
  t.host.state.files[notesPath(t, r.planner)] = 'Saved before kill';
  await t.core.call('goal.kill', { goal: r.goal });
  await settle();
  assert.equal(t.goal(r.goal).notes, 'Saved before kill');
  assert.ok(t.goal(r.goal).notes_at);
});

test('CLI formatGoalNotes prints header with timestamp and planner id, or empty message', () => {
  assert.equal(formatGoalNotes({ id: 'g_1', notes: null, notes_at: null, planner: { id: 'p_1' } }), 'No planner notes yet.');
  assert.equal(formatGoalNotes({ id: 'g_1', notes: '', notes_at: null, planner: null }), 'No planner notes yet.');
  const out = formatGoalNotes({ id: 'g_1', notes: 'Watch out for flaky DB.', notes_at: '2026-12-02T09:00:00.000Z', planner: { id: 'claude_opus-5-5_abc' } });
  assert.match(out, /written 2026-12-02T09:00:00\.000Z by claude_opus-5-5_abc/);
  assert.match(out, /Watch out for flaky DB\./);
});

test('dashboard plannerNotesBox renders plain text inside a closed <details> and nothing without notes', () => {
  const fakeH = (tag, props = {}, ...kids) => ({ tag, props, kids: kids.flat(Infinity).filter(Boolean) });
  assert.equal(plannerNotesBox(fakeH, { id: 'g_1', notes: null, notes_at: null }), null);
  assert.equal(plannerNotesBox(fakeH, { id: 'g_1', notes: '', notes_at: null }), null);

  const payload = '<script>alert(1)</script>\nline 2';
  const node = plannerNotesBox(fakeH, { id: 'g_1', notes: payload, notes_at: '2026-12-02T09:15:00.000Z' });
  assert.equal(node.tag, 'details');
  assert.equal(node.props.class, 'goal-notes');
  assert.equal(node.props.open, undefined, 'details is closed by default');
  const [summary, pre] = node.kids;
  assert.equal(summary.tag, 'summary');
  assert.match(summary.props.text, /Planner notes \(written 2026-12-02 09:15:00Z\)/);
  assert.equal(pre.tag, 'pre');
  assert.equal(pre.props.text, payload, '<script> passed only via text property');
  assert.equal(pre.props.innerHTML, undefined);
  assert.deepEqual(pre.kids, []);
});

test('migration adds notes and notes_at columns to an existing goals table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-notes-'));
  const path = join(dir, 'db.sqlite');
  try {
    openDb(path).close();
    const old = new DatabaseSync(path);
    old.exec('ALTER TABLE goals DROP COLUMN notes');
    old.exec('ALTER TABLE goals DROP COLUMN notes_at');
    old.prepare("INSERT INTO goals (id, title, repo, spec, state, created_at, updated_at) VALUES ('g_old', 't', 'r', 's', 'running', 'now', 'now')").run();
    old.close();
    const db = openDb(path);
    const cols = new Set(db.prepare('PRAGMA table_info(goals)').all().map(c => c.name));
    assert.ok(cols.has('notes') && cols.has('notes_at'));
    const row = db.prepare("SELECT notes, notes_at FROM goals WHERE id = 'g_old'").get();
    assert.equal(row.notes, null);
    assert.equal(row.notes_at, null);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
