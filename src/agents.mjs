/*
 * Agents (CONTEXT.md; PRD "Deepen core: Agents, Clone/Settings, Landing"): owns the `agents` rows. One create,
 * transitions as named verbs, and named checks (in JS and as SQL fragments) in place of state lists. The only
 * module that spells lifecycle state strings; event names (`[paused]`, `[parked]`, …) are not states.
 *
 * Three columns, apart from each other:
 *   state     the lifecycle: queued, waiting, spawning, restarting, working, blocked, done (reported), merged, killed,
 *             closed, handed-off, failed, exited. A pause never overwrites it.
 *   container running | frozen (paused with it) | none (no container: not started, parked, or given way while paused).
 *   paused_at set while paused (by you): "paused" is this, not a state.
 * "Parked" is derived: reported or blocked with no container. `unpark` stays the start mode of a queued row coming back from
 * parked (its reason), kept on a paused row too until it is unpaused (PRD "Pause model").
 */
import * as mail from './mail.mjs';
import { now, sanitizeModel, token } from './util.mjs';

// ---------- lifecycle states and container values: spelled here only ----------
const QUEUED = 'queued', WAITING = 'waiting', SPAWNING = 'spawning', RESTARTING = 'restarting', WORKING = 'working', BLOCKED = 'blocked',
  DONE = 'done', MERGED = 'merged', KILLED = 'killed', CLOSED = 'closed', HANDED_OFF = 'handed-off', FAILED = 'failed', EXITED = 'exited';
const RUNNING = 'running', FROZEN = 'frozen', NONE = 'none';
/** What the CLI and dashboard show for a pause and a parked agent. */
const PAUSED_SHOWN = 'paused', PARKED_SHOWN = 'parked';
/** The `unpark` reason of a worker that gave way while paused: it resumes mid-task (UNPAUSE_PREAMBLE). */
export const UNPAUSED = 'unpaused';
/** The `unpark` prefix of a worker parked mid-task after a usage-limit notice. */
export const QUOTA_PARK = 'usage limit: ';

const ENDED = [MERGED, KILLED, CLOSED, HANDED_OFF];
/** Lost to the tasks that build on it, until `plan retry` (PRD "Software Factory" part 2). */
const LOST = [KILLED, FAILED, CLOSED];
/** Ended for now: its transcript is kept and it is measured (src/improve.mjs). */
const SETTLED = [...ENDED, FAILED, EXITED];
/** Still holds or waits for a worker somewhere (paused or not): not ended, failed or exited. */
const LIVE = [QUEUED, WAITING, SPAWNING, RESTARTING, WORKING, BLOCKED, DONE];

const is = (a, state) => a?.state === state;
const sqlList = (list) => list.map(s => `'${s}'`).join(', ');
const col = (t) => (t ? `${t}.` : '');

// ---------- checks (a row, or null) ----------
/** Paused by you; its lifecycle state is kept as it was. */
export const paused = (a) => a?.paused_at != null;
const calm = (a) => Boolean(a) && !paused(a);
/** A row without the column (built by hand, from before the pause model) counts as having one, as `state` alone meant then. */
const hasContainer = (a) => (a?.container ?? RUNNING) !== NONE;

export const queued = (a) => is(a, QUEUED) && calm(a);
export const waiting = (a) => is(a, WAITING) && calm(a);
/** Not started yet: queued or waiting for what it builds on. */
export const unstarted = (a) => queued(a) || waiting(a);
export const spawning = (a) => is(a, SPAWNING) && calm(a);
export const restarting = (a) => is(a, RESTARTING) && calm(a);
/** A start in progress: a first start or a restart. */
export const starting = (a) => spawning(a) || restarting(a);
export const working = (a) => is(a, WORKING) && calm(a);
export const blocked = (a) => is(a, BLOCKED) && calm(a);
/** Blocked on an answer or prompt, with its container still there. */
export const blockedRunning = (a) => blocked(a) && hasContainer(a);
/** Blocked, its container removed to free its slot (PRD "Blocked workers give up their place"). */
export const parkedBlocked = (a) => blocked(a) && !hasContainer(a);
/** Mid-task with a container: working, or blocked and not parked. */
export const midTask = (a) => working(a) || blockedRunning(a);
/** Reported: its gate, review and merge still to come (with or without its container). */
export const reported = (a) => is(a, DONE) && calm(a);
/** Reported with its container still there. */
export const reportedRunning = (a) => reported(a) && hasContainer(a);
/** Reported or blocked, then its container removed to free its slot (PRD "Parking", "Blocked workers give up their place"). */
export const parked = (a) => (reported(a) || blocked(a)) && !hasContainer(a);
/** Paused with its container frozen. */
export const frozen = (a) => paused(a) && hasContainer(a);
/** Paused with no container (queued, parked, or parked to give way): counts toward no limit and holds no slot. */
export const held = (a) => paused(a) && !frozen(a);
/** Paused while it was queued. */
export const pausedQueued = (a) => paused(a) && is(a, QUEUED);
/** Paused after it reported (its result waits for unpause). */
export const pausedReported = (a) => paused(a) && is(a, DONE);
/** Paused while blocked on an answer. */
export const pausedBlocked = (a) => paused(a) && is(a, BLOCKED);
/** Paused mid-task (working or blocked). */
export const pausedMidTask = (a) => paused(a) && (is(a, WORKING) || is(a, BLOCKED));
/** Paused, its container removed so a queued agent could have the slot (PRD "Paused workers give way"). */
export const gaveWay = (a) => pausedMidTask(a) && !frozen(a);
/** Queued (or starting) to come back from parked: it keeps its clone and resumes its session. */
export const unparking = (a) => Boolean(a?.unpark) && (queued(a) || spawning(a));
/** A reported worker unparking for rework, or a fresh rebaser: skips `max_agents` (PRD "Rework skips max_agents", "Cheap rebases"). */
export const reworkUnpark = (a) => a?.role === 'rebaser' || (Boolean(a?.unpark) && (a.role || 'impl') === 'impl' && a.unpark !== UNPAUSED && !a.unpark.startsWith(QUOTA_PARK));
/** In the delegator's queue: queued, paused or not. */
export const inQueue = (a) => is(a, QUEUED);
/** At its task with a container: working, blocked, or reported and not parked. */
export const atWork = (a) => midTask(a) || reportedRunning(a);
/** Holds a worker (or is getting one): starting, at work, or paused and frozen. */
export const active = (a) => starting(a) || atWork(a) || frozen(a);
/** Past its start, so its row must name its clone (base, branch and dir): at work, parked, or paused after its start. */
export const pastStart = (a) => atWork(a) || parked(a) || (paused(a) && !is(a, QUEUED));
/** Started on its task and not parked: starting, at work, or paused (with or without its container). */
export const engaged = (a) => starting(a) || atWork(a) || paused(a);
export const merged = (a) => is(a, MERGED);
export const killed = (a) => is(a, KILLED);
export const failed = (a) => is(a, FAILED);
export const closed = (a) => is(a, CLOSED);
/** A test writer whose spec tests went to its implementer. */
export const handedOff = (a) => is(a, HANDED_OFF);
/** Its worker exited without a report (it may be brought back). */
export const exited = (a) => is(a, EXITED);
/** Has a worker to restart: at work, parked, paused, exited, failed or restarting (with a clone; the caller checks). */
export const restartable = (a) => atWork(a) || parked(a) || paused(a) || exited(a) || failed(a) || restarting(a);
/** May be paused: queued, working, blocked, or reported (parked included). */
export const pausable = (a) => queued(a) || working(a) || blocked(a) || reported(a);
/** Still holds or waits for a worker somewhere. */
export const live = (a) => LIVE.includes(a?.state);
/** Ended for good: merged, killed, closed or handed off. */
export const ended = (a) => ENDED.includes(a?.state);
/** Ended, or failed: nothing runs for it any more. */
export const finished = (a) => ended(a) || failed(a);
/** Ended for now (ended, failed or exited): measured, and its transcript kept. */
export const settled = (a) => SETTLED.includes(a?.state);
/** Lost to the tasks that build on it: killed, failed or closed. */
export const lost = (a) => LOST.includes(a?.state);
/** Lost, or exited (goals and the plan view count an exited task with the lost ones). */
export const lostOrExited = (a) => lost(a) || exited(a);
/** An event of this kind says the agent was lost (`[killed]`, `[failed]`, `[closed]`): event names are its states' names. */
export const lostKind = (kind) => LOST.includes(kind);
/** An event of this kind says the agent was lost or its worker exited (`[exited]` too). */
export const lostOrExitedKind = (kind) => lostKind(kind) || kind === EXITED;
/** An event of this kind says its worker failed or exited (`[failed]`, `[exited]`). */
export const failedOrExitedKind = (kind) => kind === FAILED || kind === EXITED;
/** Paused or restarting: its test jobs wait, and its terminal answers nothing for now. */
export const pausedOrRestarting = (a) => paused(a) || is(a, RESTARTING);

/** The state the CLI and dashboard show: `paused`, `parked`, or the lifecycle (`started`: one whose start just began). */
export const shown = (a, { started = false } = {}) => (started ? SPAWNING : paused(a) ? PAUSED_SHOWN : parked(a) ? PARKED_SHOWN : a?.state);

/** Computed flags for the dashboard snapshot: the browser keeps no state lists. */
export const flags = (a) => ({
  live: live(a), ended: ended(a), finished: finished(a), settled: settled(a), lost: lost(a), lostOrExited: lostOrExited(a),
  queued: queued(a), unstarted: unstarted(a), starting: starting(a), restarting: restarting(a), working: working(a), blocked: blocked(a),
  blockedRunning: blockedRunning(a), parkedBlocked: parkedBlocked(a),
  atWork: atWork(a), active: active(a), reported: reported(a), parked: parked(a), paused: paused(a), held: held(a), frozen: frozen(a),
  pausedQueued: pausedQueued(a), gaveWay: gaveWay(a), unparking: unparking(a), exited: exited(a), failed: failed(a), merged: merged(a),
  restartable: restartable(a), pausable: pausable(a),
});

/** Where a worker card sorts on the dashboard: blocked first, then lost, working, starting, waiting, queued, reported. */
export const rank = (a) => (inQueue(a) ? 5 : blocked(a) ? 0 : exited(a) || failed(a) ? 1 : working(a) ? 2 : spawning(a) ? 3 : waiting(a) ? 4 : reportedRunning(a) ? 6 : 9);

// ---------- the same checks as SQL fragments (`t`: an optional table alias) ----------
const calmSql = (t) => `${col(t)}paused_at IS NULL`;
const stateSql = (t, list) => `${col(t)}state IN (${sqlList(list)})`;
/** Has a container (running or frozen); a row without the column counts as having one. */
const runningSql = (t) => `COALESCE(${col(t)}container, '${RUNNING}') != '${NONE}'`;
export const sql = {
  queued: (t) => `(${col(t)}state = '${QUEUED}' AND ${calmSql(t)})`,
  waiting: (t) => `(${col(t)}state = '${WAITING}' AND ${calmSql(t)})`,
  unstarted: (t) => `(${stateSql(t, [QUEUED, WAITING])} AND ${calmSql(t)})`,
  spawning: (t) => `(${col(t)}state = '${SPAWNING}' AND ${calmSql(t)})`,
  starting: (t) => `(${stateSql(t, [SPAWNING, RESTARTING])} AND ${calmSql(t)})`,
  working: (t) => `(${col(t)}state = '${WORKING}' AND ${calmSql(t)})`,
  midTask: (t) => `((${col(t)}state = '${WORKING}' OR (${col(t)}state = '${BLOCKED}' AND ${runningSql(t)})) AND ${calmSql(t)})`,
  parkedBlocked: (t) => `(${col(t)}state = '${BLOCKED}' AND ${calmSql(t)} AND ${col(t)}container = '${NONE}')`,
  reported: (t) => `(${col(t)}state = '${DONE}' AND ${calmSql(t)})`,
  reportedRunning: (t) => `(${col(t)}state = '${DONE}' AND ${calmSql(t)} AND ${runningSql(t)})`,
  paused: (t) => `${col(t)}paused_at IS NOT NULL`,
  frozen: (t) => `(${col(t)}paused_at IS NOT NULL AND ${runningSql(t)})`,
  held: (t) => `(${col(t)}paused_at IS NOT NULL AND ${col(t)}container = '${NONE}')`,
  inQueue: (t) => `${col(t)}state = '${QUEUED}'`,
  atWork: (t) => `((${col(t)}state = '${WORKING}' OR (${stateSql(t, [BLOCKED, DONE])} AND ${runningSql(t)})) AND ${calmSql(t)})`,
  active: (t) => `(${sql.starting(t)} OR ${sql.atWork(t)} OR ${sql.frozen(t)})`,
  engaged: (t) => `(${sql.starting(t)} OR ${sql.atWork(t)} OR ${sql.paused(t)})`,
  pausedOrRestarting: (t) => `(${col(t)}paused_at IS NOT NULL OR ${col(t)}state = '${RESTARTING}')`,
  live: (t) => stateSql(t, LIVE),
  merged: (t) => `${col(t)}state = '${MERGED}'`,
  ended: (t) => stateSql(t, ENDED),
  settled: (t) => stateSql(t, SETTLED),
  /** A delegator's queue order (PRD "Queue priority"): unparking agents first. */
  queueOrder: (t) => `${col(t)}unpark IS NULL, ${col(t)}priority, ${col(t)}created_at, ${col(t)}rowid`,
};

// ---------- before the pause model: migration, and old satellites' deltas ----------
const OLD_PAUSED = 'paused', OLD_PARKED = 'parked', OLD_UNPARK = 'unpark';
/**
 * The pause model's columns for an old row (PRD "Pause model"): `state` 'paused' goes back to the lifecycle it was
 * paused from (`paused_state`), 'parked' to reported; `container` says frozen, none or running; `paused_at` is kept
 * only on paused rows; a queued row that gave way while paused (`parked` 1) keeps its mid-task start mode.
 */
function fromLegacy(r) {
  const at = r.paused_at || r.updated_at || now();
  const live = (state) => ([SPAWNING, RESTARTING, WORKING, BLOCKED, DONE].includes(state) ? RUNNING : NONE);
  if (r.state === OLD_PAUSED) {
    const from = r.paused_state;
    // Gave way, then queued to unpark (`parked` 1 recorded the mid-task resume; a restart may have renamed the reason).
    if (from === QUEUED) return { state: QUEUED, container: NONE, paused_at: at, unpark: r.parked && r.unpark ? UNPAUSED : r.unpark ?? null };
    if (from === OLD_PARKED) return { state: DONE, container: NONE, paused_at: at, unpark: r.unpark ?? null };
    // Parked, then reworked while paused: unpausing unparks it, for that reason.
    if (from === OLD_UNPARK) return { state: WORKING, container: NONE, paused_at: at, unpark: r.unpark || 'reworked while paused' };
    if ([WORKING, BLOCKED, DONE].includes(from)) return { state: from, container: r.parked ? NONE : FROZEN, paused_at: at, unpark: r.unpark ?? null };
    return { state: WORKING, container: FROZEN, paused_at: at, unpark: r.unpark ?? null };
  }
  if (r.state === OLD_PARKED) return { state: DONE, container: NONE, paused_at: null, unpark: r.unpark ?? null };
  const midTaskUnpark = r.parked && r.unpark && [QUEUED, SPAWNING].includes(r.state);
  return { state: r.state, container: live(r.state), paused_at: null, unpark: midTaskUnpark ? UNPAUSED : r.unpark ?? null };
}
/** A row as code from before the pause model kept it: the inverse of `fromLegacy`. */
function toLegacy(a) {
  if (!paused(a)) return { state: parked(a) ? OLD_PARKED : a.state, paused_state: null, parked: unparking(a) && a.unpark === UNPAUSED ? 1 : 0, unpark: a.unpark ?? null };
  const from = is(a, QUEUED) ? QUEUED : pausedReported(a) && !frozen(a) ? OLD_PARKED : !frozen(a) && a.unpark ? OLD_UNPARK : a.state;
  const midTask = (gaveWay(a) && !a.unpark) || (is(a, QUEUED) && a.unpark === UNPAUSED);
  return { state: OLD_PAUSED, paused_state: from, parked: midTask ? 1 : 0, unpark: a.unpark ?? null, paused_at: a.paused_at };
}

/** Rows without a `container` are migrated; the rest are left alone. Returns how many were. */
export function migrate(db) {
  if (!db.prepare('PRAGMA table_info(agents)').all().some(c => c.name === 'container')) db.exec('ALTER TABLE agents ADD COLUMN container TEXT');
  const rows = db.prepare('SELECT id, state, paused_state, parked, unpark, paused_at, updated_at FROM agents WHERE container IS NULL').all();
  const set = db.prepare('UPDATE agents SET state = ?, container = ?, paused_at = ?, unpark = ?, paused_state = NULL, parked = 0 WHERE id = ?');
  for (const r of rows) {
    const n = fromLegacy(r);
    set.run(n.state, n.container, n.paused_at, n.unpark, r.id);
  }
  return rows.length;
}

/** Columns only satellites from before the pause model send. */
export const LEGACY_FIELDS = ['paused_state', 'parked'];
/**
 * A satellite's mirrored delta for hub row `cur`, in the pause model's columns. A current satellite sends
 * `container` and `paused_at` with every `state`; an older one sends `paused_state`/`parked` and states
 * 'paused'/'parked' instead: its delta is applied to the old view of `cur` and translated back.
 */
export function mirrorDelta(cur, fields) {
  const old = LEGACY_FIELDS.some(k => k in fields) || [OLD_PAUSED, OLD_PARKED].includes(fields.state) || ('state' in fields && !('container' in fields));
  if (!old) return fields;
  const rest = Object.fromEntries(Object.entries(fields).filter(([k]) => ![...LEGACY_FIELDS, 'state', 'unpark', 'container', 'paused_at'].includes(k)));
  const view = { ...toLegacy(cur), updated_at: now() };
  for (const k of ['state', 'unpark', 'paused_at', ...LEGACY_FIELDS]) if (k in fields) view[k] = fields[k];
  if (view.state !== OLD_PAUSED) view.paused_at = null;
  return { ...rest, ...fromLegacy(view) };
}

// ---------- rows: create, transitions, reactors ----------
const INSERTED = ['id', 'delegator', 'vendor', 'model', 'repo', 'base', 'branch', 'brief', 'title', 'test_writer', 'state', 'container', 'token', 'created_at', 'updated_at',
  'role', 'depends_on', 'start_from', 'effort', 'want_host', 'gpu', 'auto', 'priority', 'plan', 'task', 'difficulty', 'checks'];

/**
 * The agents store over `db`. `changed(id)` runs after every write (a satellite mirrors the row to its hub).
 * Reactors registered with `react(name, check, fn)` run (on a microtask, errors logged) after a transition lands in a
 * state the check accepts: `fn(row)`.
 *
 * A transition clears a pause unless its fields carry `paused_at` (rework of a paused worker keeps it paused).
 * Container: a start (spawn, restart) runs one; queue, wait, park, end and fail leave none; the rest keep it.
 */
export function createAgents({ db, changed = () => {}, log = () => {} }) {
  const reactors = [];
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  function write(id, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE agents SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map(k => fields[k] ?? null), now(), id);
    changed(id);
  }
  function move(id, state, fields = {}, container = undefined) {
    write(id, { paused_at: null, ...(container ? { container } : {}), ...fields, state });
    const r = row(id) || { id, state };
    for (const { check, fn, name } of reactors) {
      if (!check(r)) continue;
      Promise.resolve().then(() => fn(r)).catch(e => log(`${name} ${id}: ${e.message}`));
    }
  }
  /** A new agent: queued (or waiting, with `waiting: true`), with its mail identity. Returns its id. */
  function create(fields, { waiting: wait = false } = {}) {
    const r = {
      base: '', branch: `hl/${fields.id}`, test_writer: 0, role: 'impl', depends_on: null, start_from: null, effort: null, want_host: null, gpu: 0,
      auto: null, priority: null, plan: null, task: null, difficulty: null, ...fields, state: wait ? WAITING : QUEUED, container: NONE,
      token: token(), created_at: now(), updated_at: now(),
    };
    r.test_writer = r.test_writer ? 1 : 0;
    r.gpu = r.gpu ? 1 : 0;
    const cols = INSERTED.filter(k => !(r[k] == null && ['want_host', 'priority'].includes(k)));
    db.prepare(`INSERT INTO agents (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(k => r[k] ?? null));
    mail.addIdentity(db, r.id, r.vendor, sanitizeModel(r.model), r.repo);
    return r.id;
  }
  return {
    row,
    create,
    /** Columns other than the lifecycle, container and pause (those go through a verb). */
    update(id, fields) {
      for (const k of ['state', 'container', 'paused_at']) if (k in fields) throw new Error(`agents.update(${id}): ${k} changes through a verb`);
      write(id, fields);
    },
    /** Runs `fn(row)` after every transition into a state `check` accepts. */
    react(name, check, fn) { reactors.push({ name, check, fn }); },
    // transitions of the lifecycle
    queue: (id, f) => move(id, QUEUED, f, NONE),
    wait: (id, f) => move(id, WAITING, f, NONE),
    spawn: (id, f) => move(id, SPAWNING, f, RUNNING),
    restart: (id, f) => move(id, RESTARTING, f, RUNNING),
    work: (id, f) => move(id, WORKING, f),
    block: (id, f) => move(id, BLOCKED, f),
    report: (id, f) => move(id, DONE, f),
    /** Reported, its container removed to free its slot. */
    park: (id, f) => move(id, DONE, f, NONE),
    /** Blocked, its container removed to free its slot (PRD "Blocked workers give up their place"). */
    parkBlocked: (id, f) => move(id, BLOCKED, f, NONE),
    fail: (id, f) => move(id, FAILED, f, NONE),
    exit: (id, f) => move(id, EXITED, f),
    merge: (id, f) => move(id, MERGED, f, NONE),
    kill: (id, f) => move(id, KILLED, f, NONE),
    /** Ends it for good: `how` is merged, killed, closed or handed-off (the words its events use too). */
    end(id, how, f) {
      if (!ENDED.includes(how)) throw new Error(`agents.end(${id}): ${how} is not an end`);
      move(id, how, f, NONE);
    },
    /** Back to the lifecycle, container and pause of `prev`, a row read before a change that failed. */
    restore: (id, prev, f) => move(id, prev.state, { container: prev.container, paused_at: prev.paused_at, ...f }),
    // pauses: the lifecycle stays as it is
    /** Paused: a running container is frozen; one without a container (queued, parked) is only held. */
    pause(id, f = {}) {
      const r = row(id);
      write(id, { paused_at: now(), ...(r?.container === RUNNING ? { container: FROZEN } : {}), ...f });
    },
    /** A paused worker gives its slot away: its container is removed; it resumes with its session when unpaused. */
    giveWay: (id, f = {}) => write(id, { container: NONE, ...f }),
    /** Unpaused: a frozen container runs again. */
    unpause(id, f = {}) {
      const r = row(id);
      write(id, { paused_at: null, ...(r?.container === FROZEN ? { container: RUNNING } : {}), ...f });
    },
    /** A satellite's mirrored row on the hub: its columns as sent, with no reactors (the satellite ran them). */
    mirror(id, fields) { write(id, fields); },
  };
}
