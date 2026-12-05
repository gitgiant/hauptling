/*
 * Standing checks (PRD "Starts never stay stuck" → "Standing checks"): the time limits of every state, and the
 * minute reconciler that compares the store with Docker, repairs what it can and flags the rest as `[stuck]`.
 * Plain broker code: no model calls, no worker tokens. The core hands in what it owns (see `createReconciler`).
 */
import { kvDel, kvGet, kvSet } from './db.mjs';
import * as A from './agents.mjs';

/**
 * How long a start may sit at one step before the watchdog fails it, in minutes (PRD "Starts never stay stuck").
 * 'launching' covers "launching <vendor> CLI"; '' is a start not yet at a step.
 */
export const START_LIMITS = { 'building worker image': 60, cloning: 20, 'starting container': 25, 'preparing CodeGraph': 35, launching: 5, 'sending brief': 5, 'resuming session': 5, '': 10 };
export const startLimit = (step) => START_LIMITS[step || ''] ?? START_LIMITS[String(step).split(' ')[0]] ?? START_LIMITS[''];

/**
 * The time budget of every state, in minutes. Past it an agent gets one `[stuck]` event per cause (it is not
 * failed); 'start' = `START_LIMITS` by step, where the start fails (#61's watchdog); null = exempt.
 * 'gate running' counts past the job's own `timeout_s`. Part 2 adds rows here and a check in `CHECKS` below.
 */
export const STATE_BUDGETS = {
  spawning: 'start',
  restarting: 'start',
  'gate queued': 60,
  'gate running': 15,
  'merge pending': 60,
  'parked awaiting a gate': 120,
  unparking: 30,
  'queued with nothing in the way': 10,
  'reported with nothing pending': 5,
  'parked with its container': 2,
  'missing fields': 0,
  paused: null,
  // PRD "Questions never sit unseen": an `ask` or a report `--status question` nobody answered.
  'unanswered question': 20,
  // Part 2 (PRD "No stuck agents, part 2"): a running worker's screen and heartbeat, judged by the minute watcher;
  // its verdict carries the minutes it used (stallMinutes, idleMinutes and QUIET_BUDGETS in src/screens.mjs).
  'prompt on screen': 2,
  stalled: 10,
  quiet: 45,
  'background work': 60,
  'idle without report': 15,
};

const mins = (ms) => Math.max(0, Math.floor(ms / 60e3));
const RESET_AT_STARTUP = new Set(['gate queued', 'gate running', 'parked awaiting a gate', 'merge pending']);
const missingGate = (a, x, gate) => a.sha && a.report_status !== 'partial' && (a.gate == null || ['tests', 'push'].includes(a.gate))
  && !gate && x.reported(a) && x.gateOn(a) && !x.pending(a) && !x.gateRecoveryHeld(a);

/**
 * The budget checks: each looks at one agent (`x` has its gate job and the core's helpers) and returns null, or
 * what it waits for: `{ what, todo, since? (ms; else since the check first saw it), minutes? (else the table's) }`.
 */
const CHECKS = [
  ['gate queued', (a, x) => A.reportedRunning(a) && x.gate?.state === 'queued' && {
    what: 'gate queued', since: Date.parse(x.gate.created_at),
    todo: `gate job ${x.gate.id} has not started: check the test queue (host info "Next test job")`,
  }],
  ['gate running', (a, x) => x.reported(a) && x.gate?.state === 'running' && x.gate.claimed_at && {
    what: `gate running past its ${mins((x.gate.timeout_s || 1800) * 1e3)} min timeout`, since: Date.parse(x.gate.claimed_at),
    minutes: (x.gate.timeout_s || 1800) / 60 + STATE_BUDGETS['gate running'],
    todo: `\`hauptling test get ${x.gate.id}\`; the test watchdog reruns a lost runner`,
  }],
  // `since` is the gate's latest state change, never earlier than the report (`updated_at`): keep both when changing the gate field.
  ['parked awaiting a gate', (a, x) => A.parked(a) && ['queued', 'running'].includes(x.gate?.state) && {
    what: `parked awaiting its gate (${x.gate.state})`, since: Math.max(Date.parse(a.updated_at), Date.parse(x.gate.state === 'running' && x.gate.claimed_at ? x.gate.claimed_at : x.gate.created_at)),
    todo: `gate job ${x.gate.id} is ${x.gate.state}: check the test queue (host info "Next test job")`,
  }],
  ['merge pending', (a, x) => {
    if (!x.reported(a) || x.pending(a)) return null;
    const passed = x.gate?.state === 'done' && x.gate.status === 'pass' ? x.gate : null;
    if (!(passed || ['ci', 'off'].includes(a.gate) || (a.gate === 'push' && !x.gateOn(a)))) return null;
    const todo = !x.automerge(a) || (!x.github(a) && a.gate !== 'push') ? `it waits for you: \`hauptling merge ${a.id}\``
      : a.gate === 'ci' && a.pr_url ? `check the PR's required checks and merge state: ${a.pr_url}`
        : `see broker.log; \`hauptling merge ${a.id}\``;
    return { what: passed ? 'merge pending after a passed gate' : 'merge pending', since: passed ? Date.parse(passed.done_at) : undefined, todo };
  }],
  ['reported with nothing pending', (a, x) => {
    if (!x.reported(a) || x.pending(a) || a.gate === 'none') return null;
    const lost = missingGate(a, x, x.gate) ? `no gate job for ${a.sha.slice(0, 8)}`
      : x.gate?.state === 'done' && x.gate.status !== 'pass' ? `its gate job ${x.gate.id} ended ${x.gate.status || 'without a result'}`
        : a.gate === 'ci' && !a.pr_number ? 'no PR' : null;
    return lost && { what: `reported with nothing pending (${lost})`, todo: `\`hauptling merge ${a.id}\`, or reply to it to rework it` };
  }],
  ['unparking', (a, x) => A.queued(a) && A.unparking(a) && (() => {
    const b = x.blocker(a);
    // PRD "Waiting isn't stuck": vendor reset, vendor reserve, or paused/busy local → no [stuck], just waiting.
    const noStuck = b && /^waiting (for the |for headroom )/.test(b)
      || b && /^waiting: .* is (paused|disabled)/.test(b)
      || b && /^waiting: .* API credit/.test(b)
      || b && /^waiting for local: .* (is paused|runs )/.test(b)
      || b && /^waits for .* reset\b/.test(b);
    return { what: `unparking (${a.unpark})`, todo: `${b || 'waiting for a free slot'}; free one (pause or kill another worker) or wait`, noStuck };
  })() ],
  // The watcher blocked a running worker (core `stuckBlock`): one row per cause, reported with what it saw.
  ...['prompt on screen', 'stalled', 'quiet', 'background work', 'idle without report'].map(cause => [cause, (a, x) => {
    const v = x.watched(a);
    return v?.cause === cause && { what: v.what, todo: v.todo, since: v.since, minutes: v.minutes, park: v.park };
  }]),
  ['unanswered question', (a, x) => {
    const q = x.question(a);
    return q && {
      what: 'waiting on a question', since: q.since, once: true,
      todo: `answer with \`hauptling reply ${a.id} "<answer>"\` (asked: ${q.text.slice(0, 200)})`,
      park: { kind: q.kind, label: `question: ${q.text || 'waiting on answer'}`.slice(0, 120) },
    };
  }],
  ['queued with nothing in the way', (a, x) => A.queued(a) && !A.unparking(a) && !a.gpu && !x.blocker(a) && !x.starting(a.delegator) && {
    what: 'queued with nothing in the way', todo: `nothing recorded holds it back: see broker.log for start errors, or \`hauptling kill ${a.id}\` and spawn it again`,
  }],
];

/**
 * The reconciler. `ctx` is what the core owns:
 *   db, host, log, emit(delegator, agent, kind, text), agentRow(id), update(id, fields), synced(id),
 *   busy(id): starting, restarting, merging or changing in this process (never touched then),
 *   relaunch(a): the `restart` path for a worker whose container is gone (a promise; it fails the agent itself),
 *   fail(a, why, text): `failed` with the reason and `[failed]`,
 *   startQueued(delegator) → ids started, blocker(a): why a queued agent waits (null: nothing recorded),
 *   clone: the Clone (src/clone.mjs), heldMerge(id), deferred(id) (Landing has work waiting for the unpause), delegatorRow(id), github(a): a GitHub repo,
 *   recoverGate(a): advance a saved report, gateRecoveryHeld(a): its gate recovery waits for approval,
 *   gateOf(id, sha): newest gate job for the head, gatePending(id, sha): queued or running gate work,
 *   watched(a): the minute watcher's open verdict on a blocked worker ({ cause, what, todo, since, minutes }) or null.
 * `reconcile(at)` runs one pass and returns what it did (for tests; `run` promises of relaunches included).
 */
export function createReconciler(ctx) {
  const { db, host, log, emit, agentRow, synced, busy } = ctx;
  const line = (id, text) => log(`reconcile ${id}: ${text}`);
  /** The row as read is still current, and nothing in this process is acting on it. */
  const fresh = (a) => { const cur = agentRow(a.id); return cur && !busy(a.id) && cur.state === a.state && cur.updated_at === a.updated_at; };
  const live = () => db.prepare(`SELECT * FROM agents WHERE host = 'hub' AND NOT ${A.sql.ended()}`).all();

  async function containers(rows, out, flag) {
    let list;
    try { list = await host.workerContainers?.(); } catch (e) { log(`reconcile: docker not answering (${e.message}); container checks skipped`); return; }
    if (!Array.isArray(list)) return;
    const present = new Map(list.map(c => [c.agent, c]));
    for (const a of rows) {
      const c = present.get(a.id);
      if (A.parked(a) && c) flag(a.id, 'parked with its container', { what: 'parked with its container still there', todo: `\`docker rm -f ${c.name}\` (its clone and saved session stay)` });
      if (c || !a.slot || !(A.midTask(a) || A.frozen(a)) || !fresh(a)) continue;
      if (A.frozen(a)) {
        line(a.id, 'paused, but its container is gone: failed');
        ctx.fail(a, 'container gone while paused', `${a.id} failed: its container is gone while it was paused. \`hauptling restart ${a.id}\` continues it (clone and branch kept).`);
        out.failed.push(a.id);
        continue;
      }
      line(a.id, `${a.state}, but its container is gone: relaunching from its clone`);
      out.relaunched.push({ id: a.id, run: ctx.relaunch(a) });
    }
    for (const c of list) {
      const a = agentRow(c.agent);
      if (busy(c.agent) || (a && !A.finished(a))) continue;
      line(c.agent, `removing container ${c.name} (agent ${a ? a.state : 'unknown'})`);
      await host.stopWorker(c.slot || a?.slot, c.agent).catch(e => log(`reconcile ${c.agent}: removing ${c.name}: ${e.message}`));
      out.removed.push(c.agent);
    }
  }

  async function queues(out) {
    for (const { delegator } of db.prepare(`SELECT DISTINCT delegator FROM agents WHERE ${A.sql.queued()} AND host = 'hub'`).all()) {
      const started = await ctx.startQueued(delegator).catch(e => { log(`start ${delegator}: ${e.message}`); return []; });
      if (started?.length) { log(`reconcile queue ${delegator}: started ${started.join(', ')}`); out.started.push(...started); }
    }
  }

  /** An agent past its start with no base, branch or dir: filled from its clone where that tells, else flagged. */
  async function fields(rows, out, flag) {
    for (const a of rows) {
      if (!A.pastStart(a) || (a.base && a.branch && a.dir)) continue;
      if (!fresh(a)) continue;
      const fill = {};
      const dir = a.dir || `${host.workRoot}/${a.id}`;
      const tree = await ctx.clone.presence({ ...a, dir }) === 'clone';
      if (tree) {
        if (!a.dir) fill.dir = dir;
        if (!a.branch) { const b = await ctx.clone.branch({ ...a, dir }); if (b) fill.branch = b; }
        if (!a.base) { const r = await ctx.clone.defaultBranch({ ...a, dir }); if (r) fill.base = r; }
      }
      if (Object.keys(fill).length && fresh(a)) {
        ctx.update(a.id, fill);
        line(a.id, `filled ${Object.entries(fill).map(([k, v]) => `${k}=${v}`).join(', ')} from its clone`);
        out.filled.push(a.id);
      }
      const missing = ['base', 'branch', 'dir'].filter(k => !a[k] && !fill[k]);
      if (missing.length) flag(a.id, 'missing fields', { what: `no ${missing.join(', ')} recorded`, todo: `${tree ? 'its clone does not tell' : 'it has no clone'}: \`hauptling restart ${a.id}\`, or kill it and spawn again` });
    }
  }

  /** Per-pass helpers the budget checks use. */
  function helpers(rows) {
    const starting = new Set(rows.filter(a => A.starting(a)).map(a => a.delegator));
    const delegator = (id) => ctx.delegatorRow(id) || {};
    const askOf = db.prepare('SELECT question, at FROM asks WHERE agent = ? AND answered_at IS NULL ORDER BY id DESC LIMIT 1');
    return {
      /** The question a worker waits on: its open ask while blocked, else its unanswered report `--status question`. */
      question(a) {
        const ask = A.blocked(a) && askOf.get(a.id);
        if (ask) return { text: ask.question, since: Date.parse(ask.at), kind: 'ask' };
        const at = a.report_status === 'question' && (A.midTask(a) || A.parkedBlocked(a)) && kvGet(db, `question:${a.id}`);
        if (!at) return null;
        let list = [];
        try { list = JSON.parse(a.questions || '[]'); } catch {}
        return { text: list.join(' | '), since: Date.parse(at), kind: 'question' };
      },
      gateFor(a) {
        const t = a.sha ? ctx.gateOf(a.id, a.sha) : null;
        if (!t) return null;
        let status = null;
        try { status = t.report ? JSON.parse(t.report).status : null; } catch {}
        return { ...t, status };
      },
      reported: (a) => A.reported(a) && !ctx.heldMerge(a.id),
      /** Something is still under way for a reported agent: a gate job, a merge, or work held for a pause/restart. */
      pending: (a) => busy(a.id) || Boolean(a.sha && ctx.gatePending(a.id, a.sha)) || Boolean(ctx.deferred?.(a.id)),
      gateOn: (a) => Boolean(delegator(a.delegator).gate),
      gateRecoveryHeld: (a) => ctx.gateRecoveryHeld?.(a),
      automerge: (a) => Boolean(delegator(a.delegator).automerge),
      github: (a) => ctx.github(a),
      blocker: (a) => ctx.blocker(a),
      starting: (d) => starting.has(d),
      watched: (a) => ctx.watched?.(a) ?? null,
    };
  }

  /** Records this pass's open causes: new ones past their budget send `[stuck]` once; gone ones clear. Returns uncleared parkable blocks. */
  function settle(open, rows, at, out, brokerStartedAt) {
    const ids = new Set([...open.keys(), ...db.prepare("SELECT substr(key, instr(key, ':') + 1) id FROM kv WHERE key LIKE 'stuck:%' OR key LIKE 'stuck-rule:%'").all().map(r => r.id)]);
    const byId = new Map(rows.map(a => [a.id, a]));
    const toPark = [];
    for (const id of ids) {
      const key = `stuck:${id}`;
      const ruleKey = `stuck-rule:${id}`;
      const action = busy(id) ? null : JSON.parse(kvGet(db, ruleKey) || 'null');
      if (action) kvDel(db, ruleKey);
      let prev = {};
      try { prev = JSON.parse(kvGet(db, key) || '{}'); } catch {}
      const next = {};
      let park = null;
      for (const [cause, f] of open.get(id) || []) {
        let e = prev[cause];
        if (!e || (Number.isFinite(f.since) && e.since !== f.since)) e = { since: Number.isFinite(f.since) ? f.since : at, noStuck: f.noStuck };
        else if (e.noStuck !== f.noStuck) e.noStuck = f.noStuck;
        const minutes = f.minutes ?? STATE_BUDGETS[cause];
        // Keep the original timestamp for cause identity and deduplication across broker restarts.
        const elapsed = at - (RESET_AT_STARTUP.has(cause) ? Math.max(e.since, brokerStartedAt) : e.since);
        if (action?.cause === cause) {
          const a = byId.get(id);
          e.noStuck = f.noStuck;
          e.text = `${id} stuck: ${f.what} for ${mins(elapsed)} min; ${f.todo} (rules: ${action.action} did not clear it)`;
          emit(a.delegator, id, 'stuck', e.text, undefined, { cause, minutes: mins(elapsed), noRule: true, wake: true });
          out.stuck.push({ id, cause });
          if (f.park && A.blockedRunning(a)) park ||= f.park;
        } else if (!e.text && elapsed >= minutes * 60e3) {
          const a = byId.get(id) || agentRow(id);
          e.text = `${id} stuck: ${f.what} for ${mins(elapsed)} min; ${f.todo}`;
          e.noStuck = f.noStuck;
          let ruled = null;
          // `once`: told once per `since`, even when the cause cleared meanwhile (a pause) and came back.
          // `noStuck`: legitimate wait (vendor reset, reserve, local endpoint) — record for the dashboard, no [stuck].
          if (!f.noStuck && (!f.once || kvGet(db, `question-told:${id}`) !== String(e.since))) {
            ruled = emit(a.delegator, id, 'stuck', e.text, undefined, { cause, minutes: mins(elapsed) });
            out.stuck.push({ id, cause });
          }
          if (f.once) kvSet(db, `question-told:${id}`, String(e.since));
          if (f.park && !ruled && A.blockedRunning(a)) park ||= f.park;
        } else if (e.text && f.park && !action && !kvGet(db, ruleKey) && A.blockedRunning(byId.get(id))) {
          e.noStuck = f.noStuck;
          park ||= f.park;
        }
        next[cause] = e;
      }
      if (park) toPark.push({ id, park });
      for (const cause of Object.keys(prev)) if (!next[cause] && prev[cause].text) line(id, `no longer stuck: ${cause}`);
      const value = Object.keys(next).length ? JSON.stringify(next) : null;
      if (value) kvSet(db, key, value); else kvDel(db, key);
      const shown = Object.entries(next).filter(([, e]) => e.text).map(([cause, e]) => ({ cause, text: e.text, since: new Date(e.since).toISOString(), noStuck: e.noStuck }));
      const col = shown.length ? JSON.stringify(shown) : null;
      const row = agentRow(id);
      if (row && (row.stuck ?? null) !== col) {
        // Not through update(): a budget's "since" must not move because the flag was written.
        db.prepare('UPDATE agents SET stuck = ? WHERE id = ?').run(col, id);
        synced(id);
      }
    }
    return toPark;
  }

  /** A report and its landing mode can survive a broker exit before the first gate job is inserted. */
  async function recoverGates() {
    const rows = live();
    const x = helpers(rows);
    for (const a of rows) {
      if (!fresh(a) || !missingGate(a, x, x.gateFor(a))) continue;
      try {
        const result = await ctx.recoverGate(a);
        if (result?.step === 'request-gate' && x.gateFor(a)) line(a.id, `requeued gate for ${a.sha.slice(0, 8)}`);
      } catch (e) {
        line(a.id, `could not recover gate for ${a.sha.slice(0, 8)}: ${e.message}`);
      }
    }
  }

  async function reconcile(at = Date.now(), brokerStartedAt = 0) {
    const out = { relaunched: [], failed: [], removed: [], started: [], filled: [], stuck: [] };
    const open = new Map();
    const flag = (id, cause, f) => { if (!open.has(id)) open.set(id, new Map()); open.get(id).set(cause, f); };
    // Rows first, then Docker: a launch that finishes between the two is not mistaken for a lost container.
    await containers(live(), out, flag);
    await queues(out);
    await fields(live(), out, flag);
    await recoverGates();
    const rows = live();
    const x = helpers(rows);
    for (const a of rows) {
      if (A.paused(a) || busy(a.id)) continue; // paused is exempt
      const gate = x.gateFor(a);
      for (const [cause, check] of CHECKS) {
        const f = check(a, { ...x, gate });
        if (f) flag(a.id, cause, f);
      }
    }
    const toPark = settle(open, rows, at, out, brokerStartedAt);
    for (const { id, park } of toPark) {
      await ctx.parkBlocked?.(id, park).catch(e => log(`reconcile ${id}: park blocked: ${e.message}`));
    }
    return out;
  }

  return { reconcile, recoverGates };
}
