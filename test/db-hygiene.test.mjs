import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, kvGet, kvSet, kvCleanAgent, kvRenameAgent } from '../src/db.mjs';
import { parseArgs } from '../src/util.mjs';

test('openDb adds missing columns to an old store, backfills priority, and opens again unchanged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-db-'));
  const path = join(dir, 'hauptling.db');
  const old = new DatabaseSync(path);
  // A phase-1 agents table without any of the added columns, with two rows.
  old.exec(`CREATE TABLE agents (id TEXT PRIMARY KEY, delegator TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL,
    slot INTEGER, repo TEXT NOT NULL, base TEXT NOT NULL, branch TEXT NOT NULL, dir TEXT,
    brief TEXT NOT NULL, title TEXT NOT NULL, test_writer INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL, idle INTEGER NOT NULL DEFAULT 0, token TEXT NOT NULL UNIQUE,
    session_id TEXT, report TEXT, sha TEXT, pr_url TEXT, pr_number INTEGER, gate TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ci_note TEXT)`);
  // Existing decision calls predate the state column added to the current schema.
  old.exec(`CREATE TABLE decision_calls (
    id INTEGER PRIMARY KEY, at TEXT NOT NULL, question TEXT NOT NULL, version INTEGER NOT NULL,
    type TEXT NOT NULL, model TEXT, p REAL NOT NULL, answer TEXT NOT NULL, subject TEXT, agent TEXT,
    truth TEXT, labelled_at TEXT
  )`);
  const ins = old.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, created_at, updated_at) VALUES (?, 'd', 'claude', 'm', 'r', 'main', 'b', 'x', 't', 'queued', ?, ?, ?)");
  ins.run('a1', 'k1', '2026-01-01', '2026-01-01');
  ins.run('a2', 'k2', '2026-01-02', '2026-01-02');
  old.close();

  let db = openDb(path);
  const cols = new Set(db.prepare('PRAGMA table_info(agents)').all().map(c => c.name));
  for (const c of ['role', 'stuck', 'host', 'priority', 'gpu', 'flow']) assert.ok(cols.has(c), c);
  const decisionColumns = new Set(db.prepare('PRAGMA table_info(decision_calls)').all().map(c => c.name));
  assert.ok(decisionColumns.has('state'));
  db.prepare(`INSERT INTO decision_calls
    (at, question, version, type, p, answer, state) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run('2026-12-04', 'q', 1, 'noul', 0.9, 'yes', '{"prompt":"kept"}');
  assert.equal(db.prepare('SELECT state FROM decision_calls WHERE question = ?').get('q').state, '{"prompt":"kept"}');
  assert.deepEqual(db.prepare('SELECT id, priority FROM agents ORDER BY id').all().map(r => [r.id, r.priority]), [['a1', 1], ['a2', 2]]);
  db.close();
  db = openDb(path); // every column there: nothing to add, no error
  assert.equal(db.prepare('SELECT COUNT(*) n FROM agents').get().n, 2);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('kvCleanAgent drops an ended agent\'s keys but keeps stuck: for reconcile; kvRenameAgent moves them', () => {
  const db = openDb(':memory:');
  for (const k of ['screen', 'question', 'watch', 'nudged', 'stall', 'callfail', 'api-out', 'signin:lost', 'rotate-worker', 'stuck']) kvSet(db, `${k}:a1`, 'v');
  kvSet(db, 'screen:a10', 'other');
  kvRenameAgent(db, 'a1', 'b1');
  assert.equal(kvGet(db, 'watch:a1'), null);
  assert.equal(kvGet(db, 'watch:b1'), 'v');
  assert.equal(kvGet(db, 'stuck:b1'), 'v');
  kvCleanAgent(db, 'b1');
  assert.deepEqual(db.prepare('SELECT key FROM kv ORDER BY key').all().map(r => r.key), ['screen:a10', 'stuck:b1']);
  db.close();
});

test('parseArgs camelCases flags: the CLI reads --no-gate as args.noGate', () => {
  const args = parseArgs(['start', '--no-gate', '--no-automerge'], { bool: ['no-gate', 'no-automerge'] });
  assert.equal(args.noGate, true);
  assert.equal(args.noAutomerge, true);
  assert.equal(args['no-gate'], undefined);
});
