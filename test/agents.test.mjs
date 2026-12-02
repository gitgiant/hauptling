import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as A from '../src/agents.mjs';

// The Agents module at its interface (PRD "Deepen core": Agents): create, transitions, pauses, checks in JS and
// SQL, reactors, and the migration of rows from before the pause model.

const tick = () => new Promise(r => setImmediate(r));
function setup() {
  const db = openDb(':memory:');
  const changed = [];
  const agents = A.createAgents({ db, changed: (id) => changed.push(id) });
  let n = 0;
  const make = (extra = {}, opts) => agents.create({ id: `a${++n}`, delegator: 'd', vendor: 'claude', model: 'claude-x', repo: 'o/r', brief: 'b', title: 't', ...extra }, opts);
  return { db, agents, changed, make, row: (id) => agents.row(id) };
}

test('create: one queued (or waiting) row with no container, its mail identity, and the defaults', () => {
  const { db, make, row } = setup();
  const a = make();
  const w = make({ role: 'tests', gpu: true, test_writer: true }, { waiting: true });
  assert.deepEqual([row(a).state, row(a).container, row(a).paused_at, row(a).branch, row(a).role, row(a).priority], ['queued', 'none', null, `hl/${a}`, 'impl', 0]);
  assert.deepEqual([row(w).state, row(w).gpu, row(w).test_writer, row(w).role], ['waiting', 1, 1, 'tests']);
  assert.ok(A.queued(row(a)) && A.inQueue(row(a)) && A.unstarted(row(a)) && A.waiting(row(w)));
  assert.equal(db.prepare('SELECT family FROM identities WHERE identity = ?').get(a).family, 'claude');
  assert.notEqual(row(a).token, row(w).token);
});

test('transitions: a start runs a container, park and ends leave none; the lifecycle only changes through a verb', () => {
  const { agents, make, row, changed } = setup();
  const a = make();
  agents.spawn(a, { slot: 'hl-w1' });
  assert.deepEqual([row(a).state, row(a).container, row(a).slot], ['spawning', 'running', 'hl-w1']);
  assert.ok(A.starting(row(a)) && A.active(row(a)) && !A.atWork(row(a)));
  agents.work(a);
  agents.block(a);
  assert.ok(A.blocked(row(a)) && A.midTask(row(a)) && A.atWork(row(a)));
  agents.report(a, { sha: 'abc' });
  assert.ok(A.reported(row(a)) && A.reportedRunning(row(a)) && !A.parked(row(a)));
  agents.park(a);
  assert.deepEqual([row(a).state, row(a).container, A.shown(row(a))], ['done', 'none', 'parked']);
  assert.ok(A.parked(row(a)) && A.reported(row(a)) && !A.active(row(a)) && A.live(row(a)));
  agents.end(a, 'merged');
  assert.ok(A.merged(row(a)) && A.ended(row(a)) && A.settled(row(a)) && !A.live(row(a)) && !A.lost(row(a)));
  assert.throws(() => agents.end(a, 'failed'), /not an end/);
  for (const k of ['state', 'container', 'paused_at']) assert.throws(() => agents.update(a, { [k]: 'x' }), /through a verb/);
  agents.update(a, { title: 'renamed' });
  assert.equal(row(a).title, 'renamed');
  assert.ok(changed.filter(id => id === a).length >= 7, 'every write is announced (a satellite mirrors it)');
});

test('reactors run after a transition into a state their check accepts, with the row', async () => {
  const { agents, make } = setup();
  const seen = [];
  agents.react('plan', (r) => A.merged(r) || A.lost(r), (r) => seen.push(['plan', r.id, r.state]));
  agents.react('measure', A.settled, (r) => { seen.push(['measure', r.id]); throw new Error('logged, not thrown'); });
  const [a, b, c] = [make(), make(), make()];
  agents.work(a);
  agents.merge(a);
  agents.fail(b);
  agents.exit(c);
  assert.deepEqual(seen, [], 'reactors run after the write, not inside it');
  await tick();
  assert.deepEqual(seen, [['plan', a, 'merged'], ['measure', a], ['plan', b, 'failed'], ['measure', b], ['measure', c]]);
});

test('pause keeps the lifecycle: frozen with a container, held without; unpause and transitions clear it', () => {
  const { agents, make, row } = setup();
  const [w, q, p] = [make(), make(), make()];
  agents.spawn(w); agents.work(w);
  agents.pause(w);
  assert.deepEqual([row(w).state, row(w).container, A.shown(row(w))], ['working', 'frozen', 'paused']);
  assert.ok(A.paused(row(w)) && A.frozen(row(w)) && !A.held(row(w)) && A.active(row(w)) && !A.working(row(w)) && !A.atWork(row(w)));
  // Gives way: its container goes, it stays paused and holds no slot.
  agents.giveWay(w);
  assert.ok(A.held(row(w)) && A.gaveWay(row(w)) && !A.active(row(w)) && A.engaged(row(w)));
  // Paused while queued: still in the queue, but not queued to start.
  agents.pause(q);
  assert.ok(A.pausedQueued(row(q)) && A.inQueue(row(q)) && !A.queued(row(q)) && A.held(row(q)));
  agents.unpause(q);
  assert.ok(A.queued(row(q)) && !A.paused(row(q)));
  // A paused parked agent stays parked when unpaused.
  agents.spawn(p); agents.report(p); agents.park(p); agents.pause(p);
  assert.ok(A.pausedReported(row(p)) && A.held(row(p)) && !A.parked(row(p)));
  agents.unpause(p);
  assert.ok(A.parked(row(p)));
  // Thawed: the frozen container runs again.
  const f = make();
  agents.spawn(f); agents.work(f); agents.pause(f); agents.unpause(f);
  assert.deepEqual([row(f).container, row(f).paused_at], ['running', null]);
  // Rework while paused keeps the pause only when asked to; any other transition clears it.
  agents.pause(f);
  agents.work(f, { paused_at: row(f).paused_at });
  assert.ok(A.paused(row(f)));
  agents.restart(f);
  assert.ok(A.restarting(row(f)) && !A.paused(row(f)) && row(f).container === 'running');
  // restore: back to a row read before a change that failed.
  agents.pause(f);
  const before = row(f);
  agents.unpause(f);
  agents.restore(f, before);
  assert.deepEqual([row(f).state, row(f).container, row(f).paused_at], [before.state, before.container, before.paused_at]);
});

test('unparking: a queued row with an unpark reason, front of its queue; a paused one waits for unpause', () => {
  const { db, agents, make, row } = setup();
  const [a, b] = [make({ priority: 1 }), make({ priority: 2 })];
  agents.queue(b, { unpark: 'mail arrived' });
  assert.ok(A.unparking(row(b)) && !A.unparking(row(a)));
  assert.deepEqual(db.prepare(`SELECT id FROM agents WHERE ${A.sql.queued()} ORDER BY ${A.sql.queueOrder()}`).all().map(r => r.id), [b, a]);
  agents.pause(b);
  assert.ok(!A.unparking(row(b)));
});

test('every SQL fragment selects the rows its JS check accepts', () => {
  const { db, agents, make } = setup();
  const at = new Date().toISOString();
  const rows = [
    () => make(), () => make({}, { waiting: true }),
    (id = make()) => { agents.spawn(id); return id; }, (id = make()) => { agents.restart(id); return id; },
    (id = make()) => { agents.spawn(id); agents.work(id); return id; }, (id = make()) => { agents.spawn(id); agents.block(id); return id; },
    (id = make()) => { agents.spawn(id); agents.report(id); return id; }, (id = make()) => { agents.spawn(id); agents.park(id); return id; },
    (id = make()) => { agents.spawn(id); agents.work(id); agents.pause(id); return id; },
    (id = make()) => { agents.spawn(id); agents.work(id); agents.pause(id); agents.giveWay(id); return id; },
    (id = make()) => { agents.pause(id); return id; }, (id = make()) => { agents.spawn(id); agents.park(id); agents.pause(id); return id; },
    (id = make()) => { agents.queue(id, { unpark: 'restart' }); return id; },
    (id = make()) => { agents.merge(id); return id; }, (id = make()) => { agents.kill(id); return id; }, (id = make()) => { agents.end(id, 'closed'); return id; },
    (id = make()) => { agents.end(id, 'handed-off'); return id; }, (id = make()) => { agents.fail(id); return id; }, (id = make()) => { agents.exit(id); return id; },
    // From before the pause model: no container recorded counts as having one.
    (id = make()) => { db.prepare("UPDATE agents SET state = 'done', container = NULL WHERE id = ?").run(id); return id; },
    (id = make()) => { db.prepare("UPDATE agents SET state = 'working', container = NULL, paused_at = ? WHERE id = ?").run(at, id); return id; },
  ].map(f => f());
  const all = db.prepare('SELECT * FROM agents').all();
  assert.equal(all.length, rows.length);
  for (const name of Object.keys(A.sql).filter(k => k !== 'queueOrder')) {
    const js = all.filter(r => A[name](r)).map(r => r.id).sort();
    const sql = db.prepare(`SELECT id FROM agents a WHERE ${A.sql[name]('a')}`).all().map(r => r.id).sort();
    assert.deepEqual(sql, js, name);
  }
});

test('shown and the dashboard flags derive paused and parked; rank sorts the cards', () => {
  assert.equal(A.shown({ state: 'working', paused_at: 'x', container: 'frozen' }), 'paused');
  assert.equal(A.shown({ state: 'done', container: 'none' }), 'parked');
  assert.equal(A.shown({ state: 'done', container: 'running' }), 'done');
  assert.equal(A.shown({ state: 'queued' }, { started: true }), 'spawning');
  const f = A.flags({ state: 'done', container: 'none' });
  assert.equal(f.parked && f.reported && f.live && f.restartable && f.pausable && !f.active && !f.paused, true);
  assert.deepEqual(['blocked', 'failed', 'working', 'spawning', 'waiting', 'queued', 'done'].map(state => A.rank({ state, container: 'running' })), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(A.rank({ state: 'queued', paused_at: 'x', container: 'none' }), 5, 'paused queued agents keep their place');
  assert.equal(A.rank({ state: 'done', container: 'none' }), 9);
  // lost: killed, failed or closed; exited counts only where the plan view and goals count it.
  assert.deepEqual(['killed', 'failed', 'closed', 'exited', 'merged'].map(state => [A.lost({ state }), A.lostOrExited({ state })]),
    [[true, true], [true, true], [true, true], [false, true], [false, false]]);
});

test('migration: paused and parked rows from before the pause model', () => {
  const { db, make, row } = setup();
  const old = { paused_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T11:00:00.000Z' };
  const cases = [
    // [state, paused_state, parked, unpark] → [state, container, paused?, unpark]
    [['paused', 'queued', 0, null], ['queued', 'none', true, null]],
    [['paused', 'parked', 0, null], ['done', 'none', true, null]],
    [['paused', 'unpark', 0, null], ['working', 'none', true, 'reworked while paused']],
    [['paused', 'working', 0, null], ['working', 'frozen', true, null]],
    [['paused', 'blocked', 1, null], ['blocked', 'none', true, null]],
    [['paused', 'done', 0, null], ['done', 'frozen', true, null]],
    [['parked', null, 0, null], ['done', 'none', false, null]],
    [['queued', null, 0, 'gate failed'], ['queued', 'none', false, 'gate failed']],
    // Gave way, unpaused into the queue (`parked` 1 kept the mid-task resume), then restarted: it still resumes mid-task.
    [['queued', null, 1, 'restart'], ['queued', 'none', false, 'unpaused']],
    [['spawning', null, 1, 'unpaused'], ['spawning', 'running', false, 'unpaused']],
    [['paused', 'queued', 1, 'unpaused'], ['queued', 'none', true, 'unpaused']],
    [['paused', 'queued', 1, 'restart'], ['queued', 'none', true, 'unpaused']],
    [['working', null, 0, null], ['working', 'running', false, null]],
    [['killed', null, 0, null], ['killed', 'none', false, null]],
  ];
  const ids = cases.map(([[state, ps, pk, unpark]]) => {
    const id = make();
    db.prepare('UPDATE agents SET state = ?, paused_state = ?, parked = ?, unpark = ?, container = NULL, paused_at = ?, updated_at = ? WHERE id = ?')
      .run(state, ps, pk, unpark, state === 'paused' ? old.paused_at : old.paused_at, old.updated_at, id);
    return id;
  });
  assert.equal(A.migrate(db), cases.length);
  cases.forEach(([, want], i) => {
    const r = row(ids[i]);
    assert.deepEqual([r.state, r.container, A.paused(r), r.unpark, r.paused_state, r.parked], [...want, null, 0], `case ${i}`);
    if (want[2]) assert.equal(r.paused_at, old.paused_at, 'when it was paused is kept');
  });
  assert.equal(A.shown(row(ids[1])), 'paused');
  assert.equal(A.shown(row(ids[6])), 'parked');
  assert.equal(A.unparking(row(ids[8])), true);
  assert.equal(A.migrate(db), 0, 'migrated rows are left alone');
});

test('an old satellite\'s delta: paused/parked states and paused_state/parked fields become the pause model\'s columns', () => {
  const at = '2026-12-02T09:00:00.000Z';
  const working = { state: 'working', container: 'running', paused_at: null, unpark: null };
  const pick = (d) => [d.state, d.container, d.paused_at, d.unpark];
  // A current satellite sends container and paused_at with every state: taken as sent.
  const cur = { state: 'done', container: 'running', paused_at: null, idle: 1 };
  assert.equal(A.mirrorDelta(working, cur), cur);
  assert.deepEqual(A.mirrorDelta(working, { idle: 1 }), { idle: 1 });
  // Old ones.
  assert.deepEqual(pick(A.mirrorDelta(working, { state: 'paused', paused_state: 'working', paused_at: at })), ['working', 'frozen', at, null]);
  const frozen = { state: 'working', container: 'frozen', paused_at: at, unpark: null };
  assert.deepEqual(pick(A.mirrorDelta(frozen, { parked: 1, idle: 0 })), ['working', 'none', at, null], 'gave way');
  assert.equal(A.mirrorDelta(frozen, { parked: 1, idle: 0 }).idle, 0, 'other fields pass through');
  assert.deepEqual(pick(A.mirrorDelta(frozen, { state: 'working', paused_state: null })), ['working', 'running', null, null], 'resumed: paused_at cleared');
  assert.deepEqual(pick(A.mirrorDelta(working, { state: 'parked' })), ['done', 'none', null, null]);
  const parked = { state: 'done', container: 'none', paused_at: null, unpark: null };
  assert.deepEqual(pick(A.mirrorDelta(parked, { state: 'paused', paused_state: 'parked', paused_at: at })), ['done', 'none', at, null]);
  assert.deepEqual(pick(A.mirrorDelta(parked, { state: 'queued', unpark: 'gate failed' })), ['queued', 'none', null, 'gate failed']);
  // Gave way and queued to unpark: an old satellite's pause and resume keep the mid-task mode.
  const queuedMidTask = { state: 'queued', container: 'none', paused_at: null, unpark: 'unpaused' };
  assert.deepEqual(pick(A.mirrorDelta(queuedMidTask, { state: 'paused', paused_state: 'queued', paused_at: at })), ['queued', 'none', at, 'unpaused']);
  assert.deepEqual(pick(A.mirrorDelta({ ...queuedMidTask, paused_at: at }, { state: 'queued', paused_state: null })), ['queued', 'none', null, 'unpaused']);
  assert.deepEqual(pick(A.mirrorDelta(working, { state: 'killed' })), ['killed', 'none', null, null]);
});

test('event kinds: lost, lost or exited, failed or exited', () => {
  assert.deepEqual(['killed', 'failed', 'closed', 'exited', 'merged', 'stuck'].map(A.lostKind), [true, true, true, false, false, false]);
  assert.deepEqual(['killed', 'failed', 'closed', 'exited', 'merged'].map(A.lostOrExitedKind), [true, true, true, true, false]);
  assert.deepEqual(['killed', 'failed', 'exited'].map(A.failedOrExitedKind), [false, true, true]);
});
