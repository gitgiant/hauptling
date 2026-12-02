/*
 * Agents (CONTEXT.md; PRD "Deepen core: Agents, Clone/Settings, Landing"): owns the `agents` rows. One create,
 * transitions as named verbs, and named checks (in JS and as SQL fragments) in place of state lists. The only
 * module that spells lifecycle state strings; event names (`[paused]`, `[parked]`, …) are not states.
 *
 * `state` is the lifecycle. Whether a worker's container runs is apart from it: `container` (running | frozen |
 * none), and a pause is `paused_at` (PRD "Pause model").
 */
import * as mail from './mail.mjs';
import { now, sanitizeModel, token } from './util.mjs';

// ---------- lifecycle states: spelled here only ----------
const QUEUED = 'queued', WAITING = 'waiting', SPAWNING = 'spawning', RESTARTING = 'restarting', WORKING = 'working', BLOCKED = 'blocked',
  DONE = 'done', PARKED = 'parked', PAUSED = 'paused', MERGED = 'merged', KILLED = 'killed', CLOSED = 'closed', HANDED_OFF = 'handed-off',
  FAILED = 'failed', EXITED = 'exited';

const ENDED = [MERGED, KILLED, CLOSED, HANDED_OFF];
/** Lost to the tasks that build on it, until `plan retry` (PRD "Software Factory" part 2). */
const LOST = [KILLED, FAILED, CLOSED];
/** Ended for now: its transcript is kept and it is measured (src/improve.mjs). */
const SETTLED = [...ENDED, FAILED, EXITED];
/** At its task with a container: mid-task, waiting on an answer, or reported and not yet parked. */
const AT_WORK = [WORKING, BLOCKED, DONE];
/** Holds (or is getting) a worker: starting, at work, or paused with its container frozen. */
const ACTIVE = [SPAWNING, RESTARTING, PAUSED, ...AT_WORK];
/** Still holds or waits for a worker somewhere: not ended, failed or exited. */
const LIVE = [QUEUED, WAITING, ...ACTIVE, PARKED];
/** Reported: its gate, review and merge still to come. */
const REPORTED = [DONE, PARKED];
/** Paused from one of these, it has no container (paused while queued, parked, or parked and then reworked). */
const HELD_FROM = [QUEUED, PARKED, 'unpark'];

const has = (list) => (a) => list.includes(a?.state);
const sqlList = (list) => list.map(s => `'${s}'`).join(', ');
const col = (t) => (t ? `${t}.` : '');

// ---------- checks (a row, or null) ----------
export const queued = (a) => a?.state === QUEUED;
export const waiting = (a) => a?.state === WAITING;
/** Not started yet: queued or waiting for what it builds on. */
export const unstarted = (a) => queued(a) || waiting(a);
export const spawning = (a) => a?.state === SPAWNING;
export const restarting = (a) => a?.state === RESTARTING;
/** A start in progress: a first start or a restart. */
export const starting = (a) => spawning(a) || restarting(a);
export const working = (a) => a?.state === WORKING;
export const blocked = (a) => a?.state === BLOCKED;
/** Mid-task: working or blocked on an answer. */
export const midTask = (a) => working(a) || blocked(a);
/** Reported with its container still there (not parked, not paused). */
export const reportedRunning = (a) => a?.state === DONE;
/** Reported: its gate, review and merge still to come (with or without its container). */
export const reported = has(REPORTED);
/** Reported, then its container removed to free its slot (PRD "Parking"). */
export const parked = (a) => a?.state === PARKED;
export const paused = (a) => a?.state === PAUSED;
/** Paused with no container (queued, parked, or parked to give way): counts toward no limit and holds no slot. */
export const held = (a) => paused(a) && (Boolean(a.parked) || HELD_FROM.includes(a.paused_state));
/** Paused with its container frozen. */
export const frozen = (a) => paused(a) && !held(a);
/** Paused while it was queued. */
export const pausedQueued = (a) => paused(a) && a.paused_state === QUEUED;
/** Paused from a reported state (its result waits for unpause). */
export const pausedReported = (a) => paused(a) && REPORTED.includes(a.paused_state);
/** Paused from blocked: on unpause it is working again (its question was answered meanwhile). */
export const pausedBlocked = (a) => paused(a) && a.paused_state === BLOCKED;
/** Queued (or starting) to come back from parked: it keeps its clone and resumes its session. */
export const unparking = (a) => Boolean(a?.unpark) && (queued(a) || spawning(a));
/** In the delegator's queue: queued, or paused while queued. */
export const inQueue = (a) => queued(a) || pausedQueued(a);
/** At its task with a container: working, blocked, or reported and not parked. */
export const atWork = has(AT_WORK);
/** Holds a worker (or is getting one): starting, at work, or paused and frozen. */
export const active = (a) => ACTIVE.includes(a?.state) && !held(a);
/** Past its start, so its row must name its clone (base, branch and dir): at work, parked or paused. */
export const pastStart = (a) => atWork(a) || parked(a) || paused(a);
/** Started on its task and not parked: starting, at work, or paused (with or without its container). */
export const engaged = has(ACTIVE);
/** Has a worker to restart: at work, paused, exited, failed or restarting (with a clone; the caller checks). */
export const restartable = (a) => atWork(a) || paused(a) || exited(a) || failed(a) || restarting(a);
/** Still holds or waits for a worker somewhere. */
export const live = has(LIVE);
export const merged = (a) => a?.state === MERGED;
export const killed = (a) => a?.state === KILLED;
export const failed = (a) => a?.state === FAILED;
export const closed = (a) => a?.state === CLOSED;
/** A test writer whose spec tests went to its implementer. */
export const handedOff = (a) => a?.state === HANDED_OFF;
/** Its worker exited without a report (it may be brought back). */
export const exited = (a) => a?.state === EXITED;
/** Ended for good: merged, killed, closed or handed off. */
export const ended = has(ENDED);
/** Ended, or failed: nothing runs for it any more. */
export const finished = (a) => ended(a) || failed(a);
/** Ended for now (ended, failed or exited): measured, and its transcript kept. */
export const settled = has(SETTLED);
/** Lost to the tasks that build on it: killed, failed or closed. */
export const lost = has(LOST);
/** Lost, or exited (goals and the plan view count an exited task with the lost ones). */
export const lostOrExited = (a) => lost(a) || exited(a);

/** The state the CLI and dashboard show: the lifecycle, or `paused`/`parked`. */
export const shown = (a, { started = false } = {}) => (started ? SPAWNING : a?.state);

/** Computed flags for the dashboard snapshot: the browser keeps no state lists. */
export const flags = (a) => ({
  live: live(a), ended: ended(a), finished: finished(a), settled: settled(a), lost: lost(a), lostOrExited: lostOrExited(a),
  unstarted: unstarted(a), starting: starting(a), working: working(a), blocked: blocked(a), atWork: atWork(a), active: active(a),
  reported: reported(a), parked: parked(a), paused: paused(a), held: held(a), frozen: frozen(a), pausedQueued: pausedQueued(a),
  unparking: unparking(a), exited: exited(a), failed: failed(a), merged: merged(a),
});

// ---------- the same checks as SQL fragments (`t`: an optional table alias) ----------
export const sql = {
  queued: (t) => `${col(t)}state = '${QUEUED}'`,
  waiting: (t) => `${col(t)}state = '${WAITING}'`,
  unstarted: (t) => `${col(t)}state IN ('${QUEUED}', '${WAITING}')`,
  spawning: (t) => `${col(t)}state = '${SPAWNING}'`,
  starting: (t) => `${col(t)}state IN ('${SPAWNING}', '${RESTARTING}')`,
  working: (t) => `${col(t)}state = '${WORKING}'`,
  midTask: (t) => `${col(t)}state IN ('${WORKING}', '${BLOCKED}')`,
  reportedRunning: (t) => `${col(t)}state = '${DONE}'`,
  reported: (t) => `${col(t)}state IN (${sqlList(REPORTED)})`,
  paused: (t) => `${col(t)}state = '${PAUSED}'`,
  held: (t) => `(${col(t)}state = '${PAUSED}' AND (${col(t)}parked = 1 OR COALESCE(${col(t)}paused_state, '') IN (${sqlList(HELD_FROM)})))`,
  frozen: (t) => `(${col(t)}state = '${PAUSED}' AND NOT ${sql.held(t)})`,
  inQueue: (t) => `(${col(t)}state = '${QUEUED}' OR (${col(t)}state = '${PAUSED}' AND ${col(t)}paused_state IS '${QUEUED}'))`,
  atWork: (t) => `${col(t)}state IN (${sqlList(AT_WORK)})`,
  active: (t) => `(${col(t)}state IN (${sqlList(ACTIVE)}) AND NOT ${sql.held(t)})`,
  engaged: (t) => `${col(t)}state IN (${sqlList(ACTIVE)})`,
  /** Paused or restarting: its test jobs wait. */
  pausedOrRestarting: (t) => `${col(t)}state IN ('${PAUSED}', '${RESTARTING}')`,
  live: (t) => `${col(t)}state IN (${sqlList(LIVE)})`,
  merged: (t) => `${col(t)}state = '${MERGED}'`,
  ended: (t) => `${col(t)}state IN (${sqlList(ENDED)})`,
  settled: (t) => `${col(t)}state IN (${sqlList(SETTLED)})`,
  /** A delegator's queue order (PRD "Queue priority"): unparking agents first. */
  queueOrder: (t) => `${col(t)}unpark IS NULL, ${col(t)}priority, ${col(t)}created_at, ${col(t)}rowid`,
};

/** Paused or restarting: its test jobs wait, and a test can't run for it now. */
export const pausedOrRestarting = (a) => paused(a) || restarting(a);

// ---------- rows: create, transitions, reactors ----------
const INSERTED = ['id', 'delegator', 'vendor', 'model', 'repo', 'base', 'branch', 'brief', 'title', 'test_writer', 'state', 'token', 'created_at', 'updated_at',
  'role', 'depends_on', 'start_from', 'effort', 'want_host', 'gpu', 'auto', 'priority', 'plan', 'task', 'difficulty'];

/**
 * The agents store over `db`. `changed(id)` runs after every write (a satellite mirrors the row to its hub).
 * Reactors registered with `react(check, fn)` run (on a microtask, errors logged) after a transition lands in a
 * state the check accepts: `fn(row, state)`.
 */
export function createAgents({ db, changed = () => {}, log = () => {} }) {
  const reactors = [];
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  function write(id, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE agents SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map(k => fields[k]), now(), id);
    changed(id);
  }
  function move(id, state, fields = {}) {
    write(id, { ...fields, state });
    const r = row(id);
    for (const { check, fn, name } of reactors) {
      if (!check(r || { id, state })) continue;
      Promise.resolve().then(() => fn(r || { id, state }, state)).catch(e => log(`${name} ${id}: ${e.message}`));
    }
  }
  /** A new agent: queued (or waiting, with `waiting: true`), with its mail identity. Returns its id. */
  function create(row, { waiting: wait = false } = {}) {
    const r = {
      base: '', branch: `hl/${row.id}`, test_writer: 0, role: 'impl', depends_on: null, start_from: null, effort: null, want_host: null, gpu: 0,
      auto: null, priority: null, plan: null, task: null, difficulty: null, ...row, state: wait ? WAITING : QUEUED, token: token(), created_at: now(), updated_at: now(),
    };
    r.test_writer = r.test_writer ? 1 : 0;
    r.gpu = r.gpu ? 1 : 0;
    const cols = INSERTED.filter(k => k in r && !(r[k] === null && ['want_host', 'priority'].includes(k)));
    db.prepare(`INSERT INTO agents (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(k => r[k] ?? null));
    mail.addIdentity(db, r.id, r.vendor, sanitizeModel(r.model), r.repo);
    return r.id;
  }
  return {
    row,
    create,
    /** Columns other than the lifecycle (a transition goes through a verb). */
    update(id, fields) {
      if ('state' in fields) throw new Error(`agents.update(${id}): set state through a transition`);
      write(id, fields);
    },
    /** Runs `fn(row, state)` after every transition into a state `check` accepts. */
    react(name, check, fn) { reactors.push({ name, check, fn }); },
    /** A satellite's row as the hub mirrors it: its state as sent. */
    mirror(id, fields) { if ('state' in fields) move(id, fields.state, fields); else write(id, fields); },
    // transitions
    queue: (id, f) => move(id, QUEUED, f),
    wait: (id, f) => move(id, WAITING, f),
    spawn: (id, f) => move(id, SPAWNING, f),
    restart: (id, f) => move(id, RESTARTING, f),
    work: (id, f) => move(id, WORKING, f),
    block: (id, f) => move(id, BLOCKED, f),
    report: (id, f) => move(id, DONE, f),
    park: (id, f) => move(id, PARKED, f),
    pause: (id, f) => move(id, PAUSED, f),
    merge: (id, f) => move(id, MERGED, f),
    kill: (id, f) => move(id, KILLED, f),
    close: (id, f) => move(id, CLOSED, f),
    handOff: (id, f) => move(id, HANDED_OFF, f),
    fail: (id, f) => move(id, FAILED, f),
    exit: (id, f) => move(id, EXITED, f),
    /** Ends it for good: `how` is merged, killed, closed or handed-off (the words its events use too). */
    end(id, how, f) {
      if (!ENDED.includes(how)) throw new Error(`agents.end(${id}): ${how} is not an end`);
      move(id, how, f);
    },
    /** Back to the lifecycle state of `prev`, a row read before a change that failed. */
    restore: (id, prev, f) => move(id, prev.state, f),
    /** Back to the lifecycle state it was paused from (phase 1: `paused_state`). */
    resume: (id, f) => move(id, row(id).paused_state, { ...f, paused_state: null }),
  };
}
