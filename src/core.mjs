import { EventEmitter } from 'node:events';
import { kvDel, kvGet, kvSet, kvCleanAgent, kvRenameAgent, tx, QUEUE_ORDER, IN_QUEUE, HELD, isHeld } from './db.mjs';
import * as mail from './mail.mjs';
import * as codegraph from './codegraph.mjs';
import { checkTier, disabledMessage, effortFor, enabledVendors, findModel, isDisabled, launchArgv, loadModels, nextVendor, pick, preferOf, setPrefer, setVendorEnabled, shortModel, tierName, vendorsAfter } from './models.mjs';
import { canInject } from './vendors.mjs';
import { readScreen, screenHash, QUIET_BUDGETS } from './screens.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DIGEST_MAX, parseLedger } from './flow.mjs';
import { normalizeUsage, scrub, spendLine, statusText, windowSnapshot, accumulate, outOfCredit, signedOut, reportedCost, poolOf, windowPool, windowLabel, poolLabel } from './usage.mjs';
import { parseProbe, shortError } from './usage-refresh.mjs';
import { dashToken } from './dashboard.mjs';
import { checkKeys } from './terminal.mjs';
import { SESSION_RE } from './delegators.mjs';
import { WORKER_MIN_CTX, withLocalVendor, workerLocalEnv } from './local.mjs';
import { MAIL_MAX, STATUS_MAX, bounded, githubSlug, hex, isFamily, isWorkerVendor, now, sanitizeModel, testTiming, token, wslPath } from './util.mjs';
import * as keyStore from './keys.mjs';
import { createReconciler, startLimit } from './reconcile.mjs';
import { DONE_WORDS, classifyFailure, ruleFor } from './rules.mjs';
import * as bd from './broker-decisions.mjs';
import * as goals from './goals.mjs';
import * as improve from './improve.mjs';
import * as judge from './judge.mjs';
import * as triage from './triage.mjs';
import * as candidates from './candidates.mjs';
import { decide } from './decide.mjs';
import { brokerAsk, labelDecision } from './decisions.mjs';
import { failureDigest, failureText } from './digest.mjs';
import { trends } from './trends.mjs';
import { BATCH_RULES, DIFF_CAP, diffBlock } from './reviewbrief.mjs';

export { START_LIMITS, STATE_BUDGETS, startLimit } from './reconcile.mjs';

/*
 * Broker logic. Everything that touches the outside world is injected, so tests can fake it:
 *   host   – where workers run (src/platform/linux.mjs)
 *   github – host gh wrapper (src/github.mjs)
 *   notify – platform notification (choices + links to the broker's answer page)
 *   publicUrl – where your browser reaches the broker (answer links)
 *   hub    – satellites joined to this broker (src/hub.mjs); optional
 *   satellite – on a satellite broker, its link to the hub (src/satellite.mjs): events, agent and test state go up
 *               through its outbox, and the hub's commands come in through `command` (PRD "Part 2")
 * `call(name, args, who)` is the whole API; who = {role: admin|agent|runner|satellite, agent?, host?}.
 */

const PAUSABLE = ['working', 'blocked', 'done'];
/** An agent is asked "Keep iterating?" at every multiple of this many test rounds (`testRoundAsk` overrides it). */
export const TEST_ROUND_ASK = 5;
const ACTIVE = ['spawning', 'restarting', 'paused', ...PAUSABLE];
const TEST_ELIGIBLE = "NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = q.agent AND a.state IN ('paused','restarting'))";
const START_PROMPT = 'Read your brief at .hauptling/brief.md and carry it out.';
const RESTART_PREAMBLE = 'You were restarted; continue from the current state of the branch and working tree.';
const RESUME_PROMPT = 'Continue the task from the current state of the branch and working tree.';
/** Kept out of git with the rest of .hauptling/ (CLONE_EXCLUDES); written by a worker before a context rotation. */
export const PROGRESS_NOTE = '.hauptling/progress.md';
const ROTATE_PREAMBLE = `You were restarted fresh to keep your context small. First read ${PROGRESS_NOTE}, your own note from before the restart, then continue from it and the current state of the branch and working tree.`;
const ENDED = ['merged', 'killed', 'closed', 'handed-off'];
/** A plan task in one of these is lost to the tasks that build on it, until `plan retry` (PRD "Software Factory" part 2). */
const TASK_LOST = ['killed', 'failed', 'closed'];
/** Event kinds of an agent lost (its state one of TASK_LOST). */
const LOST_KINDS = ['killed', 'failed', 'closed'];
/** An agent in one of these states has ended (for now): its transcript is kept and it is measured (src/improve.mjs). */
const IMPROVE_END = new Set([...ENDED, 'failed', 'exited']);
const IMPROVE_END_LIST = [...IMPROVE_END].map(() => '?').join(', ');
/** Reported and waiting on its gate or PR: `done` still has its container, `parked` gave it up (PRD "Parking"). */
const REPORTED = ['done', 'parked'];
const UNPARK_PREAMBLE = 'You were parked after your report (your container was removed to free its slot) and are back because you are needed again; continue from the current state of the branch and working tree.';
const UNPAUSE_PREAMBLE = 'You were paused mid-task, and your container was removed to free its slot; you are unpaused now. Check your working tree for unfinished work (an interrupted command or edit) and continue. If you were waiting for an answer to a question, keep waiting: end your turn.';
const UNPARK_PROMPT = 'You were parked after your report and are back because new mail arrived for you (it comes with this message). Continue from the current state of the branch and working tree.';
/** Paths added to every clone's .git/info/exclude: Hauptling's own files and caches tools write into the clone. */
// node_modules/: prepare installs dependencies into the clone (vendors.mjs installDeps); a repo that doesn't ignore it must not get it committed.
export const CLONE_EXCLUDES = ['.hauptling/', '.pnpm-store/', 'node_modules/'];
const AGENT_CALLS = new Set(['hook', 'report', 'ask', 'mail.send', 'mail.check', 'mail.status', 'mail.peers', 'test.request', 'test.wait', 'test.get', 'whoami', 'usage.report', 'flow.beat', 'flow.done', 'flow.decide', 'decision.ask', 'review.submit', 'review.show', 'review.facts', 'goal.submit', 'goal.mail', 'goal.retry', 'goal.detach', 'goal.cancelTask', 'goal.verdict', 'goal.status', 'goal.mapScript', 'improve.submit']);
/** Calls only a running worker makes: from an agent recorded as starting, proof that its CLI is up (PRD "Starts never stay stuck"). */
const PROOF_CALLS = new Set(['hook', 'report', 'ask', 'test.request', 'mail.send', 'mail.check', 'usage.report', 'review.submit', 'goal.submit', 'goal.verdict', 'improve.submit']);
/** Steps reached only after the container ran `prepare`: continuing such a start only needs its CLI started. */
const PREPARED = /^(preparing CodeGraph|launching |sending brief|resuming session)/;
/** Why a worker recorded as working has no CLI at all (`host.cliState`). */
const NO_CLI = { missing: 'no container', stopped: 'container not running', none: 'no tmux session' };
/** Hook events that only mean "a tool ran": the heartbeat, written at most once per HEARTBEAT_MS (PRD "No stuck agents, part 2"). */
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);
const HEARTBEAT_MS = 10e3;
const NUDGE_TEXT = 'You went idle without reporting. Run `hauptling report "<what you did>"`, or `hauptling ask "<question>" --choice …` if you are blocked.';
const PLAN_NUDGE_TEXT = 'You went idle without submitting your plan. Run `hauptling goal submit .hauptling/plan.json` (problems come back at once), write .hauptling/notes.md, then end your turn.';
const VERIFY_NUDGE_TEXT = 'You went idle without a verdict. Write .hauptling/verdict.json and run `hauptling goal verdict --file .hauptling/verdict.json`.';
const REVIEW_NUDGE_TEXT = 'You went idle without a verdict. Run `hauptling review approve --summary "<why>"` or `hauptling review changes --file <findings.json> --summary "<why>"`.';
/** When an adversarial review runs, per delegator (PRD "Software Factory", part 1). */
export const REVIEW_ORDERS = ['after-gate', 'parallel', 'before-gate'];
/** A worker's report status (PRD "Software Factory" part 3): done gates and merges; partial opens a PR only; question pushes nothing. */
export const REPORT_STATUSES = ['done', 'partial', 'question'];
const REPORT_LIST_MAX = 10;
const SEVERITIES = ['high', 'medium', 'low'];
/** Findings per verdict, and characters per finding text. */
const FINDINGS_MAX = 50;
const FINDING_TEXT_MAX = 2000;
const RUNNER_CALLS = new Set(['test.claim', 'test.report', 'test.heartbeat']);
/** What a satellite key may call on /api: nothing. It reports through /hub/state and /hub/events (ordered, exactly once). */
const SATELLITE_CALLS = new Set();
/** Agent columns a satellite mirrors to the hub (`state` events), plus its status line. */
const MIRROR_FIELDS = ['state', 'unpark', 'slot', 'dir', 'idle', 'sha', 'report', 'pr_url', 'pr_number', 'gate', 'base', 'usage', 'billing', 'usage_start', 'paused_state', 'parked', 'start_from', 'ci_note', 'step', 'step_at', 'step_error', 'last_activity_at', 'stuck', 'flow', 'report_status', 'followups', 'questions', 'protected'];
/** Test job columns mirrored to the hub (`test` events). */
const TEST_FIELDS = ['id', 'agent', 'requester', 'repo', 'sha', 'branch', 'selector', 'gpu', 'artifacts', 'timeout_s', 'round', 'purpose', 'state', 'report', 'created_at', 'claimed_at', 'done_at', 'attempt', 'retry_note'];
/** What a satellite's spawn command carries of the hub's agent row. */
const SPAWN_FIELDS = ['id', 'delegator', 'vendor', 'model', 'repo', 'base', 'branch', 'brief', 'title', 'test_writer', 'role', 'depends_on', 'start_from', 'effort', 'gpu'];
const HOST_CMDS = { pause: 'pause', unpause: 'resume', restart: 'restart', kill: 'kill', merge: 'merge', unstick: 'unstick', allow: 'allow' };

/** Event kinds that need no action from the delegator: they don't end its `wait` (PRD "Leaner long sessions"). */
const QUIET_KINDS = new Set(['checks-weak', 'test-rounds', 'flaky', 'rebased', 'parked', 'unparked', 'paused', 'resumed', 'restarted', 'killed', 'renamed', 'held', 'updated', 'mcp-missing', 'gate-cpu-passed', 'gate-failed', 'merge-failed', 'merged-unread', 'review-requested', 'review-approved', 'review-changes', 'plan-started', 'plan-cancelled', 'restacked', 'restack-conflict', 'map-started', 'map-leftovers', 'proposal', 'scored', 'review-turns', 'failure-digest', 'escalated']);
/** By kind and text, so an event from a satellite is judged the same way; `gate-passed` is quiet only when the PR merged by itself. */
export const isQuietEvent = (kind, text) => (QUIET_KINDS.has(kind) && !(kind === 'escalated' && String(text).includes(ESCALATE_FAILED))) || (kind === 'gate-passed' && /; PR \S* ?merged$/.test(String(text)));
/** Quiet events are delivered after this long at the latest. */
export const QUIET_HOLD_MS = 30 * 60e3;
const HANDOFF_PCT = 85;
/** A vendor with a usage window at this % or more is skipped by the rotation (`headroomPct` in config.json). */
const HEADROOM_PCT = 80;
/** A local (pi) worker is escalated past this many turns (`localTurns` in config.json; PRD "Local models" phase 2). */
const LOCAL_TURNS = 80;
/** ...or after its gate failed this many rounds (distinct heads), or it was lost (`[exited]`) this often. */
const LOCAL_GATE_ROUNDS = 3;
const LOCAL_LOST = 2;
/** ...or once its endpoint was down or paused this long; past the proxy's queue wait it is parked meanwhile. */
const LOCAL_DOWN_MS = 30 * 60e3;
/** The text of an `[escalated]` event whose respawn failed: that one wakes the delegator. */
const ESCALATE_FAILED = 'could not be escalated';
/** A `delegator run` delegator is rotated once its context window reaches this % (`contextPct` in config.json). */
const CONTEXT_PCT = 60;
/**
 * A goal's amendment answering a final review is a small fix under this estimate (PRD part 4, "Faster goal endings"):
 * its tasks skip review and the next final review is incremental. $, or 5h window points with a points budget.
 */
const SMALL_FIX_USD = 0.2;
/** A PR or final reviewer is mailed once per round to give its verdict after this many turns (`reviewTurns` in config.json). */
export const REVIEW_TURNS = 15;
/** How long a reviewer's start or round mail waits for its review facts before going without them. */
export const FACTS_WAIT_MS = 120e3;
/** How long a Score worker's start may spend on local summaries of its batch (PRD "Local models"). */
export const SUMMARY_BATCH_MS = 4 * 60e3;
const SMALL_FIX_POINTS = 2;
/** The pane must stay unchanged this long after the handoff before the CLI is restarted. */
export const ROTATE_QUIET_MS = 20e3;
const ROTATE_CHECK_MS = 5e3;
/** Usage refresh: one per this long, and how long each vendor's CLI gets. */
const REFRESH_GAP_MS = 30e3;
const REFRESH_TIMEOUT_MS = 45e3;
const WORKER_RULES = readFileSync(new URL('../prompts/worker-rules.md', import.meta.url), 'utf8').trim();

export function createCore({ db, host, github, notify = () => false, models: baseModels = loadModels, savePrefer = setPrefer, saveVendor = setVendorEnabled, keys = keyStore, workerUrl, publicUrl = workerUrl, runnerToken, hub = null, satellite = null, sessions = null, local = null, remoteWaitMs = 30e3, log = () => {}, stallMinutes = Number(process.env.HAUPTLING_STALL_MINUTES || 10), idleMinutes = Number(process.env.HAUPTLING_IDLE_MINUTES || 15), parkMinutes = 2, parkDelayMs = 3000, scoreCloseMs = 3000, judgeRand = Math.random }) {
  const changing = new Set();
  /** Starts (launch, unpark, recovery) running in this broker process: the watchdog and `restart` tell them from stale rows. */
  const launching = new Set();
  const merging = new Set();
  /** Paused agents on satellites asked to park, until their state comes back. */
  const yielding = new Set();
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const agentRow = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const { getKey, getBudget, getUpTo, periodStart, periodEnd, STOP_AT } = keys;
  /** models.json plus the `local` worker vendor: the local endpoints' models (PRD "Local models" phase 2). */
  const models = () => withLocalVendor(baseModels(), local?.discovered?.() ?? null);
  /** vendor → slots signed in to its plan, for keys with a ceiling (read before placing; unknown = all). */
  const planSlots = new Map();
  const mustAgent = (id) => { const a = agentRow(id) || agentRow(mail.resolve(db, id)); if (!a) throw new Error(`No agent ${id}`); return a; };
  const update = (id, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE agents SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map(k => fields[k]), now(), id);
    synced(id);
    // A plan task merged or was lost: what builds on it moves on or is held (PRD "Software Factory" part 2).
    if (fields.state === 'merged' || TASK_LOST.includes(fields.state)) {
      const r = agentRow(id);
      if (r?.plan && r.role === 'impl') Promise.resolve().then(() => planChanged(r.plan, id, fields.state)).catch(e => log(`plan ${r.plan}: ${id} ${fields.state}: ${e.message}`));
    }
    // Self-improvement loop: an agent that ended is measured (its transcript kept first, if cleanup hasn't yet).
    if (IMPROVE_END.has(fields.state)) {
      Promise.resolve().then(() => measureAgent(id)).catch(e => log(`measure ${id}: ${e.message}`));
      Promise.resolve().then(() => improveEnded(id, fields.state)).catch(e => log(`improve ${id}: ${e.message}`));
    }
  };
  /** The step a starting agent is at (PRD "Start progress"); ignored once it is no longer starting. */
  const step = (id, text) => {
    const a = agentRow(id);
    if (!['spawning', 'restarting'].includes(a?.state)) return;
    // How long the step before took, per repo (last 5), for the host info panel's "start" column.
    if (a.step && a.step_at && a.step !== text) {
      const key = `start:steps:${a.repo}`;
      let all = {};
      try { all = JSON.parse(kvGet(db, key) || '{}'); } catch {}
      all[a.step] = [...(all[a.step] || []), Math.round((Date.now() - Date.parse(a.step_at)) / 100) / 10].slice(-5);
      kvSet(db, key, JSON.stringify(all));
    }
    update(id, { step: text, step_at: now(), step_error: null });
  };
  /** Cleared when a start succeeds. */
  const STARTED = { step: null, step_at: null, step_error: null };
  const setStatus = (id, text) => { mail.setStatus(db, id, text); synced(id); };
  /** A notification about an agent; a satellite sends it to the hub, which shows it to you. */
  const toast = (agent, n) => {
    if (!satellite) return notify(n);
    satellite.queue(agent, 'notify', JSON.stringify({ title: n.title, body: n.body }));
    return true;
  };

  // ---------- satellite: mirror to the hub (PRD "Part 2") ----------
  const mirrored = new Map(); // agent or test id → last values sent
  /** On a satellite: sends the agent's changed columns and status line to the hub as one `state` event. */
  function synced(id) {
    if (!satellite) return;
    const a = agentRow(id);
    if (!a) return;
    const cur = Object.fromEntries(MIRROR_FIELDS.map(k => [k, a[k] ?? null]));
    cur.status = db.prepare('SELECT text FROM status WHERE identity = ?').get(id)?.text ?? null;
    const last = mirrored.get(id) || {};
    const diff = Object.fromEntries(Object.entries(cur).filter(([k, v]) => last[k] !== v));
    if (!Object.keys(diff).length) return;
    mirrored.set(id, cur);
    satellite.queue(id, 'state', JSON.stringify(diff));
  }
  /** On a satellite: sends a test job row (an agent's) to the hub when it changed. Big reports lose their excerpts. */
  function testSynced(id) {
    if (!satellite) return;
    const t = db.prepare('SELECT * FROM tests WHERE id = ?').get(id);
    if (!t?.agent) return;
    const row = Object.fromEntries(TEST_FIELDS.map(k => [k, t[k] ?? null]));
    let json = JSON.stringify(row);
    if (json.length > 60e3 && row.report) {
      const r = JSON.parse(row.report);
      json = JSON.stringify({ ...row, report: JSON.stringify({ ...r, failures: (r.failures || []).slice(0, 5).map(({ excerpt: _e, ...f }) => f) }) });
    }
    if (mirrored.get(`test:${id}`) === json) return;
    mirrored.set(`test:${id}`, json);
    satellite.queue(t.agent, 'test', json);
  }
  /** Every poll on a satellite, and at start: catches test rows changed by paths that don't call testSynced. */
  function syncTests() {
    if (!satellite) return;
    const since = new Date(Date.now() - 3600e3).toISOString();
    for (const { id } of db.prepare("SELECT id FROM tests WHERE agent IS NOT NULL AND (state != 'done' OR done_at > ?)").all(since)) testSynced(id);
  }
  const slots = () => JSON.parse(kvGet(db, 'slots') || '["hl-w1","hl-w2","hl-w3"]');

  /**
   * An event for the delegator: its prose line, and `data`, its typed fields (PRD "Software Factory" part 3), which
   * the rules engine reads. Returns the rule that took it (its action runs shortly after), or null.
   */
  function emit(delegator, agent, kind, text, at = now(), data = null) {
    if (satellite && agent) { // the hub's delegator waits for it (and runs its rules)
      satellite.queue(agent, kind, String(text).slice(0, 600), at, data);
      log(`event ${kind} ${agent} (to hub): ${text}`);
      return null;
    }
    // An unclassified failure waits for the decision model when its class question is calibrated (PRD "Decision models").
    if (kind === 'failed' && agent && failureFallback(delegator, agent, kind, text, at, data)) return null;
    let quiet = isQuietEvent(kind, text) && !data?.wake;
    let line = String(text);
    if (data?.classBy === 'decision') line = `${line.slice(0, 500)} (class ${data.class}: decision model)`;
    // A local worker that failed, was lost twice or failed its gate 3 rounds goes to a paid vendor instead of the rules.
    const escalation = agent ? localTrigger(agentRow(agent), kind, text, data) : null;
    if (escalation) {
      data = { ...data, noRule: true, escalate: escalation };
      line = `${line.slice(0, 480)} → escalating to a paid vendor (local worker: ${escalation})`;
      quiet = true;
      later(`escalate ${agent}`, () => escalate(agent, escalation));
    }
    // A leftovers follow-up lost (map tasks, part 5): the rules spawn it again once; lost twice, this event wakes.
    let lostFollowup = agent && LOST_KINDS.includes(kind) && !data?.noRule ? followupOf(agent) : null;
    if (lostFollowup && planRow(lostFollowup.plan)?.state !== 'active') lostFollowup = null; // a cancelled plan: just lost
    if (lostFollowup) data = { ...data, leftovers: true, followupGen: lostFollowup.gen };
    const r = agent ? takeRule(delegator, agent, kind, data) : null;
    if (lostFollowup && !r) {
      line = `${line.slice(0, 380)} (the follow-up for the leftovers of ${lostFollowup.task}, lost ${lostFollowup.gen > 1 ? 'twice' : 'with the rules off'}: \`hauptling plan retry ${lostFollowup.plan} ${lostFollowup.task}\` spawns it again)`;
      quiet = false;
    }
    if (r?.action === 'wake') toast(agent, { title: `${agent}: ${kind}`, body: line.slice(0, 300), choices: [], links: null, dashboard: `${publicUrl}/` });
    else if (r) {
      line = `${line.slice(0, 540)} → ${DONE_WORDS[r.action]} (rules)`;
      quiet = true;
      data = { ...data, rule: r.rule };
      runRule(delegator, agent, kind, String(text), data, r);
    }
    if (delegator === judge.DELEGATOR) quiet = true; // the self-improvement loop's workers: for the dashboard, no CLI to wake
    const ins = db.prepare('INSERT INTO events (delegator, agent, kind, text, at, quiet, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(delegator, agent, kind, line.slice(0, kind === 'failure-digest' ? 1200 : 600), at, quiet ? 1 : 0, data == null ? null : JSON.stringify(data).slice(0, 4000));
    if (!quiet) bus.emit(`ev:${delegator}`);
    log(`event ${kind} ${agent || ''}: ${line}`);
    const ruled = r && r.action !== 'wake' ? r : null;
    // A goal's events go to its engine (PRD "Software Factory" part 4), after the rules engine.
    goalEvent(delegator, Number(ins.lastInsertRowid), agent, kind, String(text), data, Boolean(ruled) || Boolean(escalation));
    return ruled;
  }

  // ---------- rules engine (PRD "Software Factory" part 3) ----------
  /** The delegator's rules setting (on unless turned off). */
  const rulesOn = (delegator) => delegatorRow(delegator)?.rules !== 0;
  /** How often each rule fired for an agent: kv `rules:<id>` = JSON {key: n}. */
  const ruleCounts = (id) => { try { return JSON.parse(kvGet(db, `rules:${id}`) || '{}'); } catch { return {}; } };
  /** The rule for this event (counted as fired), or null. */
  function takeRule(delegator, agent, kind, data) {
    if (!data || !rulesOn(delegator)) return null;
    const counts = ruleCounts(agent);
    const r = ruleFor({ kind, data, count: (k) => counts[k] || 0 });
    if (!r) return null;
    if (r.action !== 'wake') { counts[r.key] = (counts[r.key] || 0) + 1; kvSet(db, `rules:${agent}`, JSON.stringify(counts)); }
    return r;
  }
  /** Runs a rule's action after its delay; one that fails sends the event again, waking, with why (and no rule). */
  function runRule(delegator, agent, kind, text, data, r) {
    const act = async () => {
      const a = agentRow(agent);
      if (!a) return;
      // A start that failed before its clone has nothing to restart: a fresh agent instead.
      if (r.action === 'restart') return a.state === 'failed' && !a.dir && r.rule === 'start' ? respawn(a) : restart({ agent });
      if (r.action === 'unstick') {
        const u = await unstick({ agent });
        if (u.did.length === 1 && u.did[0] === 'nothing wrong') throw new Error(`unstick found nothing to repair (${u.found.join('; ') || a.state})`);
        return u;
      }
      if (r.action === 'merge') return merge({ agent, auto: true });
      if (r.action === 'respawn') return respawn(a);
      if (r.action === 'followup') return spawnFollowup(a, r.rule);
      // keep-going: nothing to do; the caller acted on the returned rule.
    };
    const go = () => act().catch(e => {
      log(`rule ${r.rule} ${agent}: ${e.message}`);
      emit(delegator, agent, kind, `${text.slice(0, 400)} (rules: ${DONE_WORDS[r.action]} failed: ${shortError(e.message)})`, now(), { ...data, rule: undefined, noRule: true, ruleFailed: r.rule });
    });
    const t = setTimeout(go, r.delayMs || 0);
    t.unref?.();
  }
  /** `[failed]` twice at the start: a fresh agent with the same brief and options (a plan task through `plan retry`). */
  async function respawn(a) {
    if (a.role === 'plan' || a.role === 'verify') { // a goal's planner or final reviewer: the goal starts a new one
      const g = goalRow(a.delegator);
      if (!g) throw new Error(`${a.id} has no goal`);
      if (!ENDED.includes(agentRow(a.id)?.state)) await cleanup(agentRow(a.id), 'closed');
      if (a.role === 'verify') { await goalVerify(g); return { id: goalJson(goalRow(g.id).final, {}).verifier }; }
      const r = spawnPlanner(g);
      await startQueued(g.id);
      return r;
    }
    if (a.plan && a.task) {
      const r = await planRetry({ plan: a.plan, task: a.task });
      return r;
    }
    const r = await spawn({ delegator: a.delegator, vendor: a.vendor, model: a.model, repo: a.repo, base: a.base, brief: a.brief, title: a.title, effort: a.effort || undefined, gpu: Boolean(a.gpu), host: a.want_host || undefined, review: Boolean(a.review), allowTier: true });
    kvSet(db, `rules:${r.id}`, kvGet(db, `rules:${a.id}`) || '{}'); // its counts go along: no endless respawns
    return r;
  }

  // ---------- decision models in the broker (PRD "Decision models": failure classes, screens, broker choices, report checks) ----------
  /** One request to the local decision model; null without one (a satellite, no endpoints). Never throws. */
  async function brokerDecide(o) {
    if (typeof local?.decide !== 'function' || satellite) return null;
    try { return await local.decide(o); } catch (e) { log(`decide ${Object.values(o.questions || {}).map(q => q?.id ?? q).join(',')}: ${e.message}`); return null; }
  }
  /** Labels a logged answer; a bad label is logged, never thrown. */
  const label = (id, truth) => { try { if (id) labelDecision(db, id, truth); } catch (e) { log(`label ${id}: ${e.message}`); } };

  /**
   * A `[failed]` whose error no rules.mjs pattern classifies: a `choice` over the classes picks one. Calibrated, the event
   * waits for the answer (true: it is sent again with `class`, so the rules act as for a pattern match); advisory or with
   * the rules off, it goes out now and the answer is only logged. A pattern match is asked too, labelled with its class.
   */
  function failureFallback(delegator, agent, kind, text, at, data) {
    if (!data?.error || data.class || data.classAsked || data.noRule || ['start-stuck', 'no-cli'].includes(data.cause)) return false;
    if (typeof local?.decide !== 'function' || satellite) return false;
    const ask = async () => (await brokerDecide({ state: bd.tail(data.error), questions: { cls: bd.FAILURE_CLASS }, subject: agent, agent, timeoutMs: bd.TIMEOUT_MS.failure }))?.cls;
    const known = classifyFailure(data.error);
    if (known || !rulesOn(delegator) || !bd.calibrated(db, bd.FAILURE_CLASS)) {
      later(`failure class ${agent}`, async () => { const a = await ask(); if (known && a?.id) label(a.id, known); });
      return false;
    }
    later(`failure class ${agent}`, async () => {
      const a = await ask();
      const cls = bd.acts(a) && a.answer !== 'other' ? a.answer : null;
      emit(delegator, agent, kind, text, at, { ...data, classAsked: true, ...(cls ? { class: cls, classBy: 'decision' } : {}) });
    });
    return true;
  }

  /**
   * A failed gate job's class (tests, flaky, infra), asked once per job (kv `gate-class:<job>` = {call, answer, acts}).
   * The flaky rerun labels it; a calibrated flaky or infra answer reruns a job the flaky rerun skips (error, timeout).
   */
  async function gateClass(a, failed) {
    const key = `gate-class:${failed.id}`;
    const prior = kvGet(db, key);
    if (prior) { try { return JSON.parse(prior); } catch { return null; } }
    if (typeof local?.decide !== 'function' || satellite) return null;
    kvSet(db, key, JSON.stringify({ pending: true }));
    const ask = async () => {
      const r = (await brokerDecide({ state: bd.tail(`${gateSummary(failed.report)}\n${failureText(failed.report)}`), questions: { cls: bd.GATE_CLASS }, subject: failed.id, agent: a.id, timeoutMs: bd.TIMEOUT_MS.gate }))?.cls;
      const out = r && !r.fallback ? { call: r.id, answer: r.answer, acts: bd.acts(r) } : { fallback: r?.fallback || 'no answer' };
      kvSet(db, key, JSON.stringify(out));
      return out;
    };
    if (bd.calibrated(db, bd.GATE_CLASS)) return ask();
    later(`gate class ${failed.id}`, ask); // advisory: the gate goes on now
    return null;
  }

  /**
   * A still, quiet screen no pattern reads: the `screen-state` choice, once per screen (kv `screen-ask:<id>` = its
   * hash). → the answer when it may act (calibrated and sure), else null.
   */
  async function screenState(a, screen) {
    const hash = screenHash(screen);
    if (typeof local?.decide !== 'function' || kvGet(db, `screen-ask:${a.id}`) === hash) return null;
    kvSet(db, `screen-ask:${a.id}`, hash);
    const ask = () => brokerDecide({ state: bd.tail(screen), questions: { state: bd.SCREEN_STATE }, subject: a.id, agent: a.id, timeoutMs: bd.TIMEOUT_MS.screen });
    if (!bd.calibrated(db, bd.SCREEN_STATE)) { later(`screen ${a.id}`, ask); return null; }
    const r = (await ask())?.state;
    return bd.acts(r) ? r.answer : null;
  }
  /** A screen a pattern read as a prompt: asked too (in the background), labelled `prompt`. */
  function screenLabel(a, screen) {
    if (typeof local?.decide !== 'function') return;
    later(`screen label ${a.id}`, async () => {
      const r = (await brokerDecide({ state: bd.tail(screen), questions: { state: bd.SCREEN_STATE }, subject: a.id, agent: a.id, timeoutMs: bd.TIMEOUT_MS.screen }))?.state;
      if (r?.id) label(r.id, 'prompt');
    });
  }

  /**
   * `--mode rule` without `--difficulty`: the `task-difficulty` choice on the brief; a calibrated, sure answer is the
   * difficulty (else normal, as before). A spawn that names its difficulty is asked too, labelled with it.
   */
  async function withDifficulty(opts) {
    if (opts?.mode !== 'rule' || opts.model || !opts.brief || typeof local?.decide !== 'function' || satellite) return opts;
    const ask = async () => (await brokerDecide({ state: String(opts.brief).slice(0, 12000), questions: { d: bd.DIFFICULTY }, subject: opts.title || null, timeoutMs: bd.TIMEOUT_MS.difficulty }))?.d;
    if (opts.difficulty) {
      const given = opts.difficulty;
      later('difficulty label', async () => { const r = await ask(); if (r?.id) label(r.id, given); });
      return opts;
    }
    if (!bd.calibrated(db, bd.DIFFICULTY)) { later('difficulty', ask); return opts; }
    const r = await ask();
    return bd.acts(r) ? { ...opts, difficulty: r.answer, difficultyBy: 'decision' } : opts;
  }

  /**
   * Before a Score submission is stored: each new proposal is matched against the live ones by the `proposal-match`
   * choice. A calibrated, sure match attaches it there; the Score worker's own matches (and its "new") are the labels.
   */
  async function matchProposals(proposals, judgeId, { act = true } = {}) {
    if (typeof local?.decide !== 'function' || satellite || !proposals.length) return;
    const live = db.prepare(`SELECT id, title FROM proposals WHERE state IN (${judge.LIVE_STATES.map(() => '?').join(',')}) ORDER BY count DESC, updated_at DESC LIMIT ?`).all(...judge.LIVE_STATES, bd.MATCH_MAX);
    const q = bd.proposalQuestion(live);
    if (!q) return;
    const offered = new Set(live.map(p => p.id));
    for (const p of proposals) {
      const r = (await brokerDecide({ state: bd.proposalState(p), questions: { match: q }, subject: judgeId, agent: judgeId, timeoutMs: bd.TIMEOUT_MS.proposal }))?.match;
      if (!r?.id) continue;
      if (p.match) { if (offered.has(p.match)) label(r.id, p.match); continue; }
      if (act && bd.acts(r) && r.answer !== 'none' && offered.has(r.answer)) { p.match = r.answer; p.matchedBy = 'decision'; log(`proposal match: "${p.title}" → ${r.answer} (decision model)`); }
      else label(r.id, 'none');
    }
  }

  /**
   * Report checks before an automatic merge: `noul` questions on the report and its diff stat. A calibrated "yes" holds
   * it (`[held]`, "report check: …"), mails the worker once and, from the second hold, wakes the delegator. Cached per
   * head and report text (kv `report-check:<id>` = {sig, sha, fired}; a new report clears it). `hauptling merge` skips it.
   * → true when held.
   */
  async function reportHeld(a) {
    if (typeof local?.decide !== 'function' || satellite || !a.report) return false;
    const sig = bd.reportSig(a.sha, a.report);
    let c = null;
    try { c = JSON.parse(kvGet(db, `report-check:${a.id}`) || 'null'); } catch {}
    if (c?.sig === sig) return Boolean(c.fired);
    const stat = (() => { try { const s = JSON.parse(kvGet(db, `report-stat:${a.id}`) || 'null'); return s?.sha === a.sha ? s.stat : ''; } catch { return ''; } })();
    const ids = Object.keys(bd.REPORT_CHECKS);
    const ask = () => brokerDecide({ state: bd.reportState(a.report, stat), questions: Object.fromEntries(ids.map(q => [q, q])), subject: bd.reportSubject(a.id, a.sha), agent: a.id, timeoutMs: bd.TIMEOUT_MS.report });
    if (!ids.some(q => bd.calibrated(db, q))) { // advisory: logged in the background, the merge goes on now
      kvSet(db, `report-check:${a.id}`, JSON.stringify({ sig, sha: a.sha, fired: null }));
      later(`report check ${a.id}`, ask);
      return false;
    }
    const answers = await ask() || {};
    const fired = ids.find(q => bd.acts(answers[q]) && answers[q].answer === true) || null;
    kvSet(db, `report-check:${a.id}`, JSON.stringify({ sig, sha: a.sha, fired }));
    if (!fired) return false;
    const n = Number(kvGet(db, `report-holds:${a.id}`) || 0) + 1;
    kvSet(db, `report-holds:${a.id}`, String(n));
    const words = bd.REPORT_CHECKS[fired];
    emit(a.delegator, a.id, 'held', n > 1
      ? `${a.id}: merge held again, report check: ${words} (held ${n}×). Look at it: \`hauptling merge ${a.id}\` merges anyway, or reply with what to finish`
      : `${a.id}: merge held, report check: ${words}; the worker was asked about it (\`hauptling merge ${a.id}\` merges anyway)`,
    now(), { reason: `report check: ${words}`, question: fired, call: answers[fired].id ?? null, p: answers[fired].p ?? null, holds: n, sha: a.sha, ...(n > 1 ? { wake: true } : {}) });
    if (n === 1) {
      await sendMail('hauptling', a.id, `Not merged: a check says your report ${words} ("${String(a.report).slice(0, 90)}"). Unfinished? Finish it, commit, report again, or report --status partial. Done after all? Report again saying what you did and ran.`.slice(0, MAIL_MAX), { hold: false });
    }
    return true;
  }
  /** An automatic merge (auto-merge, the rules' merge): the report checks first. → null, or why it didn't merge. */
  async function autoMerge(a) {
    if (await reportHeld(a)) return 'held by a report check';
    return mergeNow(agentRow(a.id) || a);
  }
  /**
   * A new report labels the last report's checks: partial, or other work after a hold or being brought back → yes.
   * Then the cache goes, so this report is checked afresh.
   */
  function reportCheckLabels(a, { partial, sha }) {
    let c = null;
    try { c = JSON.parse(kvGet(db, `report-check:${a.id}`) || 'null'); } catch {}
    kvDel(db, `report-check:${a.id}`);
    if (!c?.sha) return;
    const truth = bd.reportTruth({ laterPartial: partial, laterChanged: sha !== c.sha && Boolean(c.fired || heldMerge(a.id)) });
    if (!truth) return;
    const rows = db.prepare(`SELECT id FROM decision_calls WHERE subject = ? AND truth IS NULL AND question IN (${Object.keys(bd.REPORT_CHECKS).map(() => '?').join(',')})`).all(bd.reportSubject(a.id, c.sha), ...Object.keys(bd.REPORT_CHECKS));
    for (const r of rows) label(r.id, truth);
  }
  /**
   * Hourly (poll): report checks of work merged REVERT_DAYS ago and not reverted since are labelled no. A revert is a
   * later merged agent of the same repo whose title or report says revert and names the agent, its branch or its PR.
   */
  function reportMergeLabels(at = Date.now()) {
    const last = Date.parse(kvGet(db, 'report-labels-at') || 0);
    if (at - last < 3600e3) return;
    kvSet(db, 'report-labels-at', new Date(at).toISOString());
    const qs = Object.keys(bd.REPORT_CHECKS);
    const cutoff = new Date(at - bd.REVERT_DAYS * 864e5).toISOString();
    const rows = db.prepare(`SELECT id, subject FROM decision_calls WHERE truth IS NULL AND at <= ? AND question IN (${qs.map(() => '?').join(',')})`).all(cutoff, ...qs);
    for (const r of rows) {
      const [agent, sha12] = String(r.subject || '').split('@');
      const a = agent && agentRow(agent);
      if (!a || a.state !== 'merged' || !String(a.sha || '').startsWith(sha12)) continue;
      const mergedAt = db.prepare("SELECT at FROM events WHERE agent = ? AND kind = 'merged' ORDER BY id DESC LIMIT 1").get(a.id)?.at;
      const names = [a.id, a.branch, a.pr_number ? `#${a.pr_number}` : null].filter(Boolean);
      const reverted = db.prepare("SELECT title, report FROM agents WHERE repo = ? AND state = 'merged' AND id != ? AND created_at >= ?").all(a.repo, a.id, mergedAt || a.created_at)
        .some(x => /revert/i.test(`${x.title} ${x.report}`) && names.some(n => `${x.title} ${x.report}`.includes(n)));
      const truth = bd.reportTruth({ merged: true, mergedAt, reverted, at });
      if (truth) label(r.id, truth);
    }
  }

  const mustSessions = () => { if (!sessions) throw new Error('This broker runs no delegator sessions'); return sessions; };

  function delegatorId(id) {
    if (id) { if (!db.prepare('SELECT 1 FROM delegators WHERE id = ?').get(id)) throw new Error(`No delegator ${id}`); return id; }
    // No id: only unambiguous with one active delegator (several sessions may run at once; PRD "Several delegators").
    const act = db.prepare("SELECT id, repo FROM delegators WHERE active = 1 AND kind IS NOT 'goal' ORDER BY created_at").all();
    if (!act.length) throw new Error('No active delegator; run `hauptling delegator start` (the /delegator skill does this)');
    if (act.length > 1) throw new Error(`Several delegators are active: ${act.map(d => `${d.id} (${d.repo || 'no repo'})`).join(', ')}. Pass --delegator ID; end finished ones with \`hauptling delegator end --delegator ID\`.`);
    return act[0].id;
  }

  // ---------- git on the worker side ----------
  const isGithub = (a) => Boolean(githubSlug(a.repo));
  const cloneUrl = (a) => isGithub(a) ? `https://github.com/${githubSlug(a.repo)}.git` : wslPath(a.repo);
  const authEnv = async (a) => (isGithub(a) ? github.gitAuthEnv() : {});
  const git = async (a, args, opts = {}) => (await host.run(a.slot, ['git', '-C', a.dir, ...args], { env: await authEnv(a), ...opts })).stdout.trim();

  /** Commits leftover changes for the worker (Codex's sandbox can't write .git). Returns true if it committed. */
  async function commitFor(a, message) {
    if (!(await git(a, ['status', '--porcelain']))) return false;
    await git(a, ['add', '-A']);
    await git(a, ['commit', '--quiet', '-m', message]);
    return true;
  }

  async function pushBranch(a) {
    await git(a, ['push', '--force', 'origin', `HEAD:refs/heads/${a.branch}`]);
    return git(a, ['rev-parse', 'HEAD']);
  }

  // ---------- spawning ----------
  /** A reviewer's facts as its brief or round file shows them (PRD "Fewer, smaller turns" item 1). */
  const factsSection = (ctx) => (ctx?.facts ? ctx.facts.replace(/^# /, '') : `Not ready when this was written (${ctx?.factsLate ? 'still running' : 'they run as your session starts'}): \`hauptling review facts\` waits for them. Read the diff meanwhile.`);
  function briefText(a) {
    if (a.role === 'plan') return plannerBrief(a);
    if (a.role === 'verify') return verifierBrief(a);
    if (a.role === 'score') return `${a.brief.trim()}\n\n---\nHauptling worker notes: you are ${a.id}. Work only in this clone. Blocked on a decision only the user can make? \`hauptling ask "question" --choice "A" --choice "B"\`, then end your turn.`;
    const common = `- Blocked on a decision only the user can make? \`hauptling ask "question" --choice "A" --choice "B"\`, then end your turn; the answer arrives as your next message.
- When finished: run \`hauptling report "<what you did, ≤300 chars>"\` (a hard limit: a longer report, followup, question or mail is refused) as a command on its own (not chained with git or anything else); it commits and pushes for you. Add \`--followup "<later work you saw>"\` (repeatable) for work outside this task. Stopping short on purpose: \`--status partial\` (a PR is opened, nothing merges). Need your delegator to decide something before you can go on: \`hauptling report --status question --question "<what to decide>"\`, then end your turn; the answer arrives as your next message.
- The same operation over many items (more than about 10 files, records or calls)? Don't make the calls one by one: write a script and run it with \`hauptling flow run\` (\`hauptling flow help\` shows how). Only a short digest comes back to you.${a.codegraph ? `
- This clone has a CodeGraph index: find code with the codegraph_explore and codegraph_node tools (in a shell: \`codegraph explore "<what you look for>"\`, \`codegraph node <symbol or file>\`) before grep or reading whole files, and tell any subagent you start to use them too.` : ''}`;
    if (a.role === 'review') {
      const impl = agentRow(a.depends_on);
      const range = impl?.stack_base ? `${impl.stack_base.slice(0, 12)}..HEAD` : `origin/${a.base}...HEAD`;
      const ctx = a.ctx;
      return `# Review: ${a.title.replace(/^Review: /, '')}

You are the adversarial reviewer of another worker's change: ${a.depends_on} on branch ${impl?.branch || a.start_from}, base ${a.base}. Your clone is checked out at its head. Review it against the task brief below. Look for real problems: bugs and wrong behaviour, requirements of the brief it misses, edge cases it breaks, missing or weak tests, security problems, and anything against the repo's own conventions (its AGENTS.md or CLAUDE.md, if present). Don't fix anything: don't edit files, commit or push.
- This brief carries what you need to start: the task brief, the review facts (what Hauptling already checked for this head: the repo's lint, typecheck and coverage commands when it has them, debug leftovers the diff adds, where changed files are used) and the diff. Don't repeat those checks; judge design and behaviour. \`hauptling review facts\` refreshes the facts.
- The change: \`git diff ${range}\` and \`git log ${range.replace('...', '..')}\`${impl?.stack_base ? ' (it is stacked on other tasks of its plan, reviewed on their own: review only what it adds)' : ''}${ctx ? ', below' : ''}. Run its tests if that helps you judge it.
- Ready to merge: \`hauptling review approve --summary "<why, ≤300 chars>"\`.
- Not ready: write the findings to a JSON file outside the repo's tracked files, e.g. .hauptling/findings.json, as [{"file": "src/x.mjs", "line": 12, "severity": "high", "text": "what is wrong and why"}] (severity high, medium or low), then \`hauptling review changes --file .hauptling/findings.json --summary "<the gist, ≤300 chars>"\`. Request changes only for problems worth a fix round, not for taste.
- Then end your turn and keep the session open. When the worker reports again you get a message and your clone is moved to its new head: review again, and check that your earlier findings were addressed (\`hauptling review show\` lists them).
- Blocked on a decision only the user can make? \`hauptling ask "question" --choice "A" --choice "B"\`, then end your turn.

${BATCH_RULES}

## Task brief

${a.brief.trim()}

## Review facts

${factsSection(ctx)}

## The change (\`git diff ${range}\`)

${ctx?.diff || `Not included: run \`git diff --stat ${range}\`, then the hunks you need.`}

---
Hauptling worker notes: you are ${a.id}. Work only in this clone.`;
    }
    if (a.role === 'tests') {
      return `# Spec tests: ${a.title.replace(/^Spec tests: /, '')}

You are the test writer for the task below. From the spec alone, write tests that pin down the behaviour it requires (protocol, formats, invariants, edge cases it names). Do NOT implement the feature or change non-test code; an implementer starts from your commits after you report.
Tests for behaviour that doesn't exist yet are expected to fail now: make sure they fail because the behaviour is missing, not because of syntax or import errors. Put "spec" in their file or suite names.

## Task spec

${a.brief.trim()}${buildsOn(a)}

---
${WORKER_RULES}

---
Hauptling worker notes (you are ${a.id}, branch ${a.branch}, base ${a.base}):
- Work only in this clone. Do not push.
${common}`;
    }
    if (a.vendor === 'local') return localBrief(a);
    return `${WORKER_RULES}

---

${a.brief.trim()}${buildsOn(a)}

---
Hauptling worker notes (you are ${a.id}, branch ${a.branch}, base ${a.base}):
- Work only in this clone. Commit your work on ${a.branch} if you can; anything left uncommitted is committed for you by \`hauptling report\` and \`hauptling test request\`. Do not push (hauptling pushes for you).
- Write and fix your own tests. ${delegatorRow(a.delegator)?.gate ? 'While you iterate, run only the tests for what you changed, with your usual commands. Don\'t run the whole suite before you report: your report runs it (the merge gate), and a failure comes back to you as a message.' : 'Run them with your usual commands.'} \`hauptling test request --selector "<tests>"\` runs them on a clean checkout of your HEAD: it returns at once and the result arrives as a message, so keep working or end your turn (don't wait or poll). GPU tests: add \`--gpu\` (runs the repo's hauptling.json "gpu" command on the shared GPU, one job at a time; it may queue for a while). You have no GPU yourself. Suites hauptling.json lists under "host" (they can't run in a container): \`--host\` runs them on the host, as the merge gate does, if the user allows that repo.${a.start_from ? `
- Spec tests from a test writer are already committed on your branch (files/suites named "spec"). Make them pass; do not weaken or delete them. If one contradicts the spec, \`hauptling ask\` the user.` : ''}
${common} Keep the session open afterwards: CI failures and review notes arrive as messages.`;
  }

  /**
   * A pi worker's brief: a small model's context is tight, so the task and the few rules it can't do without. The rest
   * (asking, test requests, flows) is in its `hauptling-worker` skill and appended system prompt (src/pi/).
   */
  function localBrief(a) {
    return `${a.brief.trim()}${buildsOn(a)}

---
Hauptling worker notes (you are ${a.id}, branch ${a.branch}, base ${a.base}):
- Work only in this clone. Commit your work on ${a.branch}; do not push.
- Run the tests for what you change. ${delegatorRow(a.delegator)?.gate ? 'Not the whole suite: your report runs it, and a failure comes back to you as a message.' : ''}
- When finished: \`hauptling report "<what you did, ≤300 chars>"\` as a command on its own. Blocked on a decision: \`hauptling ask "question" --choice "A" --choice "B"\`, then stop. More: the hauptling-worker skill.
- Messages from Hauptling (mail, test results, review notes) arrive later as new prompts: act on them.`;
  }

  async function spawn(opts) {
    opts = await withDifficulty(opts);
    await readPlanSlots();
    const { d, id, tw, auto } = spawnRows(opts);
    const started = await startQueued(d);
    // The rows as they are now: a queued agent may have moved to another vendor.
    const result = (spawned, chosen) => {
      const x = mail.resolve(db, spawned);
      const a = agentRow(x);
      const warning = chosen ? headroomWarning(a.vendor, a.model) : null;
      // A satellite bills by its own keys, so only a hub agent can be told what the ceiling does here.
      const above = a.host === 'hub' && a.billing !== 'api' && aboveCeiling(a.vendor, a.model);
      const waiting = headroomNote(a);
      return { id: x, vendor: a.vendor, model: a.model, effort: a.effort, state: started.includes(x) ? 'spawning' : a.state, host: a.host, billing: above ? 'plan' : a.billing, ...(above ? { aboveCeiling: true } : {}), ...(warning ? { warning } : {}), ...(waiting ? { waiting } : {}) };
    };
    return { ...result(id, !auto), ...(opts.difficultyBy ? { difficulty: opts.difficulty, difficultyBy: opts.difficultyBy } : {}), ...(tw ? { testWriter: result(tw.id, !tw.auto) } : {}) };
  }

  /**
   * A spawn's checks and rows, synchronous (so a plan's tasks go in one transaction); the caller reads the plan slots
   * first and starts the queue after. `plan`/`task`: a plan task (PRD "Software Factory" part 2); `hold`: it waits for
   * its dependencies (`waiting`; with a test writer, the test writer waits and the implementer waits for it).
   */
  function spawnRows({ delegator, vendor, model, mode = 'suggest', difficulty = 'normal', repo, base, brief, title, testWriter = false, allowTier = false, effort, host: pin, gpu = false, review = false, reviewVendor = null, reviewModel = null, plan = null, task = null, hold = false }) {
    const d = delegatorId(delegator);
    const drow = db.prepare('SELECT * FROM delegators WHERE id = ?').get(d);
    repo ||= drow.repo;
    if (!repo) throw new Error('--repo is required (GitHub owner/name or URL, or a local path)');
    const wantHost = checkHost(pin, repo);
    checkHost(wantHost ?? drow.host, repo);
    const cfg = models();
    if (vendor && !isWorkerVendor(vendor)) throw new Error(`Vendor must be claude, codex, agy or local, got "${vendor}"`);
    refuseDisabled(cfg, vendor, model);
    if (testWriter) refuseDisabled(cfg, testWriter.vendor, testWriter.model);
    if (reviewVendor && !isFamily(reviewVendor)) throw new Error(`Review vendor must be claude, codex or agy, got "${reviewVendor}"`);
    if (reviewVendor || reviewModel) {
      refuseDisabled(cfg, reviewVendor, reviewModel);
      const rv = reviewVendor || impliedVendor(cfg, reviewModel);
      if (!rv) throw new Error(`No vendor has model ${reviewModel}`);
      if (reviewModel) findModel(cfg, rv, reviewModel);
    }
    const reviewWith = reviewVendor || reviewModel ? JSON.stringify({ vendor: reviewVendor || null, model: reviewModel || null }) : null;
    vendor ||= model && impliedVendor(cfg, model);
    // What the rotation needs to move a queued agent to another vendor; null when the caller chose the vendor.
    const auto = vendor || model ? null : JSON.stringify({ mode, difficulty, allowTier: Boolean(allowTier), effort: effort ?? null });
    // Easy work goes to a local worker first while an endpoint can take one (PRD "Local models" phase 2).
    const where = wantHost ?? drow.host;
    const lp = !vendor && !model && mode === 'rule' && difficulty === 'easy' && (!where || where === 'hub') ? localPick() : null;
    if (vendor === 'local' && local) { // by name: refused when no model qualifies; a busy endpoint just queues it
      const r = local.workerReady({ model });
      if (r.reason) throw new Error(`No local worker now: ${r.reason}`);
      model ||= r.model;
    }
    const picked = (v, m) => { try { return (m ? findModel(cfg, v, m) : pick(cfg, v, mode, difficulty)).id; } catch { return null; } };
    vendor ||= lp ? 'local' : rotate(cfg, v => picked(v, model));
    const entry = checkTier(cfg, vendor, model ? findModel(cfg, vendor, model) : lp ? findModel(cfg, 'local', lp.model) : pick(cfg, vendor, mode, difficulty), allowTier);
    const eff = effortFor(cfg, vendor, entry, effort);
    if (vendor === 'local' && entry.ctx != null && entry.ctx < WORKER_MIN_CTX) throw new Error(`local ${entry.id} has ${entry.ctx} tokens of context; a worker needs at least ${WORKER_MIN_CTX} (raise --ctx-size on ${entry.endpoint})`);
    if (!brief?.trim()) throw new Error('Brief is empty');
    // A satellite has its own keys, so only a spawn that can't run anywhere else is refused here.
    const elsewhere = Boolean(hub) && (wantHost ?? drow.host) !== 'hub' && Boolean(githubSlug(repo)) && Boolean(db.prepare('SELECT 1 FROM hosts WHERE key_hash IS NOT NULL').get());
    const checkCredit = (v, m) => { if (!elsewhere && refused(v, m)) throw new Error(refusal(v)); };
    checkCredit(vendor, entry.id);
    const id = `${vendor}_${sanitizeModel(entry.id)}_${hex(3).slice(0, 5)}`;
    title ||= (brief.match(/^#+\s*(.+)$/m)?.[1] || brief.trim().split('\n')[0]).slice(0, 72);
    const insert = (row) => {
      db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, test_writer, state, token, created_at, updated_at, role, depends_on, effort, want_host, gpu, auto, priority, plan, task, difficulty)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, d, row.vendor, row.model, repo, base || '', `hl/${id}`, brief, row.title, testWriter ? 1 : 0, row.state, token(), now(), now(), row.role, row.depends_on ?? null, row.effort ?? null, wantHost, row.gpu ? 1 : 0, row.auto, nextPriority(d), plan, task, row.role === 'impl' ? difficulty : null);
      mail.addIdentity(db, row.id, row.vendor, sanitizeModel(row.model), repo);
    };
    let tw = null;
    if (testWriter) {
      // Tests first: the test writer (cheapest model unless chosen) commits spec tests on the task branch; the implementer waits.
      let twVendor = testWriter.vendor || (testWriter.model && impliedVendor(cfg, testWriter.model));
      const twAuto = twVendor || testWriter.model ? null : JSON.stringify({ mode: 'cheapest' });
      twVendor ||= rotate(cfg, v => { try { return pick(cfg, v, 'cheapest').id; } catch { return null; } });
      const twEntry = testWriter.model ? findModel(cfg, twVendor, testWriter.model) : pick(cfg, twVendor, 'cheapest');
      checkCredit(twVendor, twEntry.id);
      tw = { id: `${twVendor}_${sanitizeModel(twEntry.id)}_${hex(3).slice(0, 5)}`, vendor: twVendor, model: twEntry.id, effort: effortFor(cfg, twVendor, twEntry), auto: twAuto };
    }
    insert({ id, vendor, model: entry.id, effort: eff, title, state: tw || hold ? 'waiting' : 'queued', role: 'impl', depends_on: tw?.id, gpu, auto });
    if (review || reviewWith) update(id, { review: review || reviewWith ? 1 : null, review_with: reviewWith });
    if (tw) insert({ ...tw, title: `Spec tests: ${title}`.slice(0, 72), state: hold ? 'waiting' : 'queued', role: 'tests' });
    return { d, id, tw, auto };
  }

  /** Refuses a spawn that names a disabled vendor, or a model that only disabled vendors have. */
  function refuseDisabled(cfg, vendor, model) {
    if (vendor) {
      if (isDisabled(cfg, vendor)) throw new Error(disabledMessage(vendor));
      return;
    }
    if (!model) return;
    const has = Object.keys(cfg.vendors).filter(v => cfg.vendors[v].models.some(m => m.id === model || m.model === model));
    if (has.length && has.every(v => isDisabled(cfg, v))) throw new Error(disabledMessage(has[0]));
  }
  const vendorOff = (vendor) => isDisabled(models(), vendor);
  /** A rotation-chosen queued agent whose vendor was disabled since: it starts nowhere until it has moved. */
  const stranded = (a) => headroomGated(a) && vendorOff(a.vendor);
  function vendorEnable({ vendor, enabled }) {
    if (satellite) throw new Error('This broker is a satellite: enable or disable vendors on the hub');
    if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false');
    saveVendor(vendor, enabled);
    log(`vendor ${vendor} ${enabled ? 'enabled' : 'disabled'}`);
    later('start queued after a vendor change', startAll);
    return { vendor, enabled };
  }

  /** The vendor a model id belongs to, when only one enabled vendor has it. */
  function impliedVendor(cfg, model) {
    const has = enabledVendors(cfg).filter(v => cfg.vendors[v].models.some(m => m.id === model || m.model === model));
    return has.length === 1 ? has[0] : null;
  }

  /**
   * Round robin, skipping vendors without headroom (or out of credit). If none has it, the turn still moves on by
   * one among the vendors that can start at all: the spawn waits in the queue and may change vendor there.
   */
  function rotate(cfg, modelOf) {
    const tried = enabledVendors(cfg).map(() => nextVendor(db, cfg));
    const v = tried.find(v => roomy(v, modelOf(v))) || tried.find(v => !refused(v, modelOf(v))) || tried[0] || nextVendor(db, cfg);
    kvSet(db, 'rr_vendor', v);
    return v;
  }

  // ---------- local workers (PRD "Local models" phase 2) ----------
  /** The endpoint a local model belongs to. */
  const localEndpoint = (model, cfg = models()) => cfg.vendors.local?.models.find(m => m.id === model)?.endpoint ?? null;
  /**
   * endpoint → the local worker on it (this host; a paused one parked for room holds nothing). `queued`: queued ones
   * count too (a spawn's choice). One local worker per endpoint: its GPU runs one request at a time.
   */
  function localBusy({ except = null, queued = false } = {}) {
    const cfg = models(), out = new Map();
    for (const r of db.prepare(`SELECT id, model FROM agents WHERE vendor = 'local' AND host = 'hub' AND ${notIn} AND (${inActive}${queued ? " OR state = 'queued'" : ''}) ORDER BY rowid`).all(ids(except), ...ACTIVE)) {
      const ep = localEndpoint(r.model, cfg);
      if (ep && !out.has(ep)) out.set(ep, r.id);
    }
    return out;
  }
  local?.setWorkers?.(() => Object.fromEntries(localBusy()));
  /** May a local worker of `model` start now: its endpoint ready (when this broker knows endpoints) and free. */
  function localFree(model, except = null) {
    const busy = localBusy({ except });
    if (!local) return !busy.has(localEndpoint(model));
    return !local.workerReady({ model, busy }).reason;
  }
  /** Why a queued local worker waits, or null. */
  function localWait(a) {
    if (a.vendor !== 'local' || localFree(a.model)) return null;
    const busy = localBusy();
    return local ? local.workerReady({ model: a.model, busy }).reason : `${busy.get(localEndpoint(a.model))} runs on its endpoint`;
  }
  /** The rotation's pick for an easy task: {endpoint, model} while an endpoint can take a worker, else null. */
  function localPick() {
    if (!local || isDisabled(models(), 'local')) return null;
    const r = local.workerReady({ busy: localBusy({ queued: true }) });
    return r.reason ? null : r;
  }
  const localTurns = () => { const n = Number(host.localTurns?.() ?? LOCAL_TURNS); return Number.isInteger(n) && n > 0 ? n : LOCAL_TURNS; };
  /** kv `local-worker:<id>` = {lost, gates: [sha], parked, escalating}. */
  const localState = (id) => { try { return JSON.parse(kvGet(db, `local-worker:${id}`) || '{}') || {}; } catch { return {}; } };
  const setLocalState = (id, patch) => kvSet(db, `local-worker:${id}`, JSON.stringify({ ...localState(id), ...patch }));
  /** A local implementer's event that escalates it: why, else null. Counts its exits and failed gate rounds. */
  function localTrigger(a, kind, text, data) {
    if (satellite || a?.vendor !== 'local' || a.role !== 'impl' || a.host !== 'hub' || a.escalated || localState(a.id).escalating) return null;
    if (kind === 'failed') return `failed: ${String(data?.error || text).replace(/^\S+ failed:? */, '').slice(0, 120)}`;
    if (kind === 'exited') {
      if (data?.ruleFailed) return 'lost, and restarting it failed'; // its rule's restart failed: the same exit again
      const lost = (localState(a.id).lost || 0) + 1;
      setLocalState(a.id, { lost });
      return lost >= LOCAL_LOST ? `lost ${lost} times` : null;
    }
    if (kind === 'gate-failed' && data?.job != null) {
      const gates = [...new Set([...(localState(a.id).gates || []), data.sha ?? data.job])];
      setLocalState(a.id, { gates });
      return gates.length >= LOCAL_GATE_ROUNDS ? `failed its gate ${gates.length} rounds` : null;
    }
    return null;
  }
  /** The model the rotation's next paid vendor runs at tier 1 (closest tier if it has none). */
  const tierOne = (cfg, v) => { const ms = cfg.vendors[v]?.models || []; return ms.find(m => m.tier === 1) || [...ms].sort((x, y) => Math.abs(x.tier - 1) - Math.abs(y.tier - 1))[0] || null; };
  /**
   * A local worker is killed and its task respawned once on the rotation's next paid vendor at tier 1, from its branch
   * (what it has is committed and pushed first). A plan or goal task stays that task; mail to the old id reaches the
   * new one. `[escalated]` is quiet unless the respawn fails (then the local worker is left as it is). The ended row
   * keeps `escalated` (JSON {why, to}), which the self-improvement loop records as a local failure.
   */
  async function escalate(id, why, tries = 0) {
    const a0 = agentRow(id);
    if (!a0 || a0.vendor !== 'local' || a0.escalated || ENDED.includes(a0.state) || localState(id).escalating) return null;
    if (changing.has(id) || merging.has(id)) { // another lifecycle action first
      if (tries < 20) { const t = setTimeout(() => escalate(id, why, tries + 1).catch(e => log(`escalate ${id}: ${e.message}`)), 3000); t.unref?.(); }
      return null;
    }
    setLocalState(id, { escalating: true });
    return lifecycle(id, async a => {
      let made, vendor, entry, from = null;
      try {
        if (a.dir && a.slot) {
          try {
            await commitFor(a, 'wip: local worker escalated (hauptling)');
            await pushBranch(a);
            from = a.branch;
          } catch (e) { log(`escalate ${a.id}: keeping its branch failed: ${e.message}`); }
        }
        const cfg = models();
        vendor = rotate(cfg, v => tierOne(cfg, v)?.id ?? null);
        entry = tierOne(cfg, vendor);
        if (!entry) throw new Error(`no ${vendor} model`);
        await readPlanSlots();
        const p = a.plan && planRow(a.plan);
        const task = p?.state === 'active' && a.task && taskAgent(p.id, a.task)?.id === a.id ? taskSpecOf(p, a.task) : null;
        made = allOrNothing(() => {
          let r;
          if (task) {
            const { testWriter: _tw, ...spec } = task;
            r = spawnRows(taskSpawn(p.delegator, p.id, { ...spec, vendor, model: entry.id }, false, planReqs(p)));
          } else {
            r = spawnRows({ delegator: a.delegator, vendor, model: entry.id, repo: a.repo, base: a.base || undefined, brief: a.brief, title: a.title, gpu: Boolean(a.gpu), host: a.want_host || undefined, review: Boolean(a.review), allowTier: true });
          }
          if (from) update(r.id, { start_from: from });
          db.prepare('INSERT INTO aliases (old, new) VALUES (?, ?)').run(a.id, r.id);
          update(a.id, { escalated: JSON.stringify({ why, to: r.id, at: now() }) });
          return r;
        });
      } catch (e) {
        setLocalState(a.id, { escalating: 'failed' });
        emit(a.delegator, a.id, 'escalated', `${a.id} ${ESCALATE_FAILED} (${why}): ${shortError(e.message)}. It is left as it is: \`hauptling restart ${a.id}\`, or kill it and spawn the task on a paid vendor.`, now(), { why, failed: true, noRule: true });
        return null;
      }
      await cleanup(a, 'handed-off', { resumeQueue: false });
      setStatus(a.id, `escalated: ${why} → ${made.id}`.slice(0, STATUS_MAX));
      const slug = githubSlug(a.repo);
      if (slug && a.pr_number && github.prClose) Promise.resolve(github.prClose(slug, a.pr_number, `Escalated (${why}): ${made.id} goes on from this branch (hauptling).`)).catch(e => log(`close PR ${a.id}: ${e.message}`));
      emit(a.delegator, a.id, 'escalated', `${a.id} (local ${a.model}) escalated: ${why} → ${made.id} (${vendor} ${entry.id})${from ? `, going on from ${from}` : ', from base'}`, now(), { why, to: made.id, vendor, model: entry.id, from, plan: a.plan || null, task: a.task || null, noRule: true });
      await startQueued(a.delegator);
      return { escalated: a.id, to: made.id, vendor, model: entry.id, from };
    });
  }
  /** Parks a local worker whose endpoint stays away (it resumes when the endpoint is back). */
  async function parkLocal(a, why) {
    await freeze({ agent: a.id });
    changing.add(a.id);
    try { if (await parkPaused(a.id, null, `${why}; it resumes when the endpoint is back`)) setLocalState(a.id, { parked: true }); }
    finally { changing.delete(a.id); }
  }
  /**
   * Every minute (hub): a local worker whose endpoint is down or paused waits (its requests queue in the proxy) up to
   * the proxy's wait, is parked after it and escalated after LOCAL_DOWN_MS; parked ones resume once it is back. A local
   * worker past `localTurns` turns is escalated. kv `local:unavail:<endpoint>` = since when it is away.
   */
  async function localWatch(at = Date.now()) {
    if (!local || satellite) return;
    const cfg = models();
    const running = db.prepare("SELECT * FROM agents WHERE vendor = 'local' AND role = 'impl' AND host = 'hub' AND escalated IS NULL AND state IN ('working', 'blocked', 'paused')").all()
      .filter(a => a.state !== 'paused' || (a.parked && localState(a.id).parked));
    for (const e of local.list().endpoints) {
      const key = `local:unavail:${e.name}`;
      const mine = running.filter(a => localEndpoint(a.model, cfg) === e.name);
      if (!e.paused && e.up !== false) {
        kvDel(db, key);
        for (const a of mine.filter(x => x.state === 'paused')) {
          setLocalState(a.id, { parked: false });
          await unpause({ agent: a.id }).catch(err => log(`local: resuming ${a.id}: ${err.message}`));
        }
        continue;
      }
      let since = Date.parse(kvGet(db, key) || '');
      if (!Number.isFinite(since)) { since = at; kvSet(db, key, new Date(at).toISOString()); }
      const away = `${e.name} ${e.paused ? 'paused' : 'down'}`;
      for (const a of mine) {
        if (at - since >= LOCAL_DOWN_MS) await escalate(a.id, `${away} for ${Math.round((at - since) / 60e3)} min`).catch(err => log(`escalate ${a.id}: ${err.message}`));
        else if (at - since >= (local.waitMs ?? 600e3) && a.state === 'working' && !changing.has(a.id)) await parkLocal(a, `local endpoint ${away}`).catch(err => log(`local: parking ${a.id}: ${err.message}`));
      }
    }
    if (!host.transcriptSources) return;
    const budget = localTurns();
    for (const a of running.filter(x => x.state !== 'paused' && x.session_id)) {
      const file = improve.liveTranscriptFile({ sources: host.transcriptSources({ slot: a.slot, vendor: a.vendor, id: a.id }), vendor: a.vendor, sessionId: a.session_id });
      const turns = file ? improve.turnCount(file) : null;
      if (turns != null && turns > budget) await escalate(a.id, `passed ${budget} turns (${turns})`).catch(err => log(`escalate ${a.id}: ${err.message}`));
    }
  }

  // ---------- placement (PRD "Part 2") ----------
  /** `--host`: null/'auto' → null (auto-place); 'hub' or a joined satellite; local path repos only on the hub. */
  function checkHost(name, repo) {
    if (name == null || name === '' || name === 'auto') return null;
    const h = String(name).toLowerCase();
    if (h === 'hub') return h;
    if (!db.prepare('SELECT 1 FROM hosts WHERE name = ? AND key_hash IS NOT NULL').get(h)) {
      const known = db.prepare('SELECT name FROM hosts WHERE key_hash IS NOT NULL ORDER BY name').all().map(r => r.name);
      throw new Error(`No host ${name}: use hub${known.length ? `, ${known.join(', ')}` : ''} or auto`);
    }
    if (repo && !githubSlug(repo)) throw new Error(`${repo} is a local path: local repos run on the hub only (satellites clone from GitHub)`);
    return h;
  }
  /** Agents the hub has placed on a satellite that still hold (or wait there for) a worker. */
  const liveOn = (name, vendor = null, except = null) => db.prepare(`SELECT COUNT(*) n FROM agents WHERE host = ? AND (? IS NULL OR vendor = ?) AND ${notIn} AND (${inActive} OR state = 'queued')`).get(name, vendor, vendor, ids(except), ...ACTIVE).n;
  /**
   * Hosts that can start `a` now, least busy first (the hub first on a tie): its pin (`spawn --host`), else its
   * delegator's host, else every online host. Satellites: only GitHub repos; their signed-in slots, `maxWorkers`
   * and `gpu` come from their last heartbeat, minus the agents placed there that are still live.
   */
  function placements(a, drow, hubGpu, except = null) {
    const pin = a.unpark ? 'hub' : a.want_host || drow.host; // an unparking agent stays on this host (its clone is here)
    const fits = [];
    if (stranded(a)) return fits;
    if ((!pin || pin === 'hub') && (!a.gpu || hubGpu) && slotsFor(a, except).length && workerCount(except) < maxWorkers() && (headroomGated(a) ? roomy(a.vendor, a.model) : startable(a.vendor, a.model))) fits.push({ name: 'hub', live: workerCount(except) });
    if (hub && pin !== 'hub' && githubSlug(a.repo)) {
      for (const h of db.prepare('SELECT name, capabilities FROM hosts WHERE online = 1 AND key_hash IS NOT NULL ORDER BY name').all()) {
        if (pin && pin !== h.name) continue;
        let c = {};
        try { c = JSON.parse(h.capabilities || '{}') || {}; } catch {}
        if (a.gpu && !c.gpu) continue;
        const signed = Array.isArray(c.vendors?.[a.vendor]) ? c.vendors[a.vendor].length : 0;
        const live = liveOn(h.name, null, except);
        if (signed - liveOn(h.name, a.vendor, except) <= 0 || live >= Math.max(1, Number(c.maxWorkers) || 6)) continue;
        fits.push({ name: h.name, live });
      }
    }
    return fits.sort((x, y) => x.live - y.live);
  }
  /** Re-runs placement for every delegator with unplaced agents (a satellite came online or freed a slot). */
  async function startAll() {
    for (const { id } of db.prepare("SELECT DISTINCT delegator id FROM agents WHERE state = 'queued' AND host = 'hub'").all()) await startQueued(id).catch(e => log(`start ${id}: ${e.message}`));
  }

  // A paused agent without a container counts toward no limit.
  const inActive = `(state IN (${ACTIVE.map(() => '?').join(',')}) AND NOT ${HELD})`;
  /** `except`: an agent id, or a set of them, to leave out of a count. */
  const notIn = 'id NOT IN (SELECT value FROM json_each(?))';
  const ids = (except) => JSON.stringify(typeof except === 'string' ? [except] : [...(except || [])]);
  /** The priority that puts a new agent at the end of its delegator's queue. */
  const nextPriority = (d) => db.prepare('SELECT COALESCE(MAX(priority), 0) + 1 n FROM agents WHERE delegator = ?').get(d).n;
  /**
   * Slots with no live worker of this vendor. A slot runs at most one worker per vendor: each vendor's
   * credentials sit in their own dir under the slot, and a container mounts only its vendor's dir, so a
   * claude and a codex worker on one slot never share a refresh token. `except`: an agent to ignore (restart).
   */
  function freeSlots(vendor, except = null) {
    const signinOf = (slot) => host.signinSlot?.(slot, vendor) ?? slot;
    const used = new Set(db.prepare(`SELECT slot FROM agents WHERE slot IS NOT NULL AND host = 'hub' AND vendor = ? AND ${notIn} AND ${inActive}`).all(vendor, ids(except), ...ACTIVE).map(r => r.slot));
    return slots().filter(s => !used.has(s) && held.get(`${signinOf(s)}:${vendor}`) !== 'refreshing usage');
  }
  /** Live worker containers on this host, across every delegator. */
  const workerCount = (except = null) => db.prepare(`SELECT COUNT(*) n FROM agents WHERE slot IS NOT NULL AND host = 'hub' AND ${notIn} AND ${inActive}`).get(ids(except), ...ACTIVE).n;
  /** Host-wide cap on live workers (`maxWorkers` in ~/.hauptling/config.json, default 6), so CPU and RAM aren't overrun. */
  const maxWorkers = () => Math.max(1, Number(host.maxWorkers?.() ?? 6) || 6);

  /** The agents counting toward the delegator's `max_agents`, on every host. */
  const activeOf = (d, except = null) => db.prepare(`SELECT id FROM agents WHERE delegator = ? AND ${notIn} AND (${inActive} OR (state = 'queued' AND host != 'hub'))`).all(d, ids(except), ...ACTIVE).map(r => r.id);

  /**
   * Starts queued agents while the delegator is under its limit (agents on every host count): each goes to the
   * first host from `placements`. On the hub: a slot free for its vendor, the hub under `maxWorkers`, and on the
   * API key or on a plan that isn't at 100% (below the headroom threshold if the rotation chose the vendor),
   * else it waits for the reset. On a satellite: a `spawn` command. When only paused workers are in the way,
   * they are parked (`giveWay`).
   */
  async function startQueued(d) {
    const started = [];
    if (goalHolds(d)) return started; // a goal killed, done, paused or out of budget (PRD "Software Factory" part 4)
    await readPlanSlots();
    endHeadroomStretch();
    const wantsGpu = db.prepare("SELECT 1 FROM agents WHERE delegator = ? AND state = 'queued' AND host = 'hub' AND gpu = 1").get(d);
    const hubGpu = wantsGpu ? Boolean(await Promise.resolve(host.gpuAvailable?.()).catch(() => false)) : false;
    for (;;) {
      const next = tx(db, () => {
        const drow = delegatorRow(d);
        if (activeOf(d).length >= drow.max_agents) return null;
        let a, place;
        const room = goalRoom(goalOf(d)); // a goal's point caps (PRD "Software Factory" part 4, Budget)
        // Unparking agents first: they were reported work that is needed again (PRD "Parking").
        for (const q of db.prepare(`SELECT * FROM agents WHERE delegator = ? AND state = 'queued' AND host = 'hub' ORDER BY ${QUEUE_ORDER}`).all(d)) {
          if (pointsCapped(q, room)) {
            const moved = pointsRevendor(q, room, drow, hubGpu);
            if (moved) { ({ a, place } = moved); break; }
            continue;
          }
          [place] = placements(q, drow, hubGpu);
          if (place) { a = q; break; }
          const moved = revendor(q, drow, hubGpu);
          if (moved) { ({ a, place } = moved); break; }
        }
        if (!a) return null;
        if (place.name !== 'hub') {
          db.prepare("UPDATE agents SET state = 'spawning', host = ?, step = NULL, step_at = ?, step_error = NULL, updated_at = ? WHERE id = ?").run(place.name, now(), now(), a.id);
          hub.command(place.name, 'spawn', { agent: Object.fromEntries(SPAWN_FIELDS.map(k => [k, a[k] ?? null])), delegator: { id: d, gate: Boolean(drow.gate), automerge: Boolean(drow.automerge), nudge: Boolean(drow.nudge) } });
          return { ...a, remote: place.name };
        }
        const slot = slotsFor(a)[0];
        const dir = `${host.workRoot}/${a.id}`;
        const billing = billingFor(a.vendor, a.model);
        db.prepare("UPDATE agents SET state = 'spawning', slot = ?, dir = ?, billing = ?, auto = NULL, step = NULL, step_at = ?, step_error = NULL, updated_at = ? WHERE id = ?").run(slot, dir, billing, now(), now(), a.id);
        synced(a.id);
        return { ...a, slot, dir, billing, state: 'spawning' };
      });
      if (!next) {
        if (await giveWay(d, hubGpu)) continue;
        announceHeadroom(d);
        return started;
      }
      started.push(next.id);
      if (next.remote) { log(`placed ${next.id} on ${next.remote}`); continue; }
      tracked(next, () => (next.unpark ? unparkLaunch(next) : launch(next)));
    }
  }

  // ---------- usage (phase 4b) ----------
  /** Per-task totals line (token economy): tokens, cost, window points since launch, test rounds. */
  function spend(a) {
    const rounds = db.prepare("SELECT COUNT(*) n FROM tests WHERE agent = ? AND purpose = 'agent'").get(a.id).n;
    return spendLine({ usage: a.usage ? JSON.parse(a.usage) : null, start: a.usage_start ? JSON.parse(a.usage_start) : null, now: windowSnapshot(db, a.vendor, a.model), rounds });
  }
  const live = (at) => !at || Date.parse(at) > Date.now();
  /**
   * The newest reading of each of the vendor's windows. One account per vendor, signed in on every slot (or one
   * API key): the newest reading from any slot speaks for all of them.
   */
  const readings = (vendor) => [...new Map(db.prepare('SELECT window, used_pct, resets_at FROM slot_usage WHERE vendor = ? ORDER BY at, used_pct').all(vendor).map(r => [r.window, r])).values()];
  /** The windows `model` draws from (agy's Claude/GPT models have their own) at `pct` or more that haven't reset yet. */
  const over = (vendor, model, pct) => readings(vendor).filter(r => windowPool(r.window) === poolOf(vendor, model) && r.used_pct >= pct && live(r.resets_at));
  /** The vendor's account is at 100% of one of the model's windows (until it resets). */
  const exhausted = (vendor, model) => over(vendor, model, 100).length > 0;

  // ---------- headroom (PRD "Token economy", stage 3; this host's readings only) ----------
  const headroomPct = () => Math.min(100, Number(host.headroomPct?.() ?? HEADROOM_PCT) || HEADROOM_PCT);
  /** An amendment answering a final review estimated under this many $ is a small fix (`smallFixUsd` in config.json). */
  const smallFixUsd = () => { const n = Number(host.smallFixUsd?.() ?? SMALL_FIX_USD); return Number.isFinite(n) && n >= 0 ? n : SMALL_FIX_USD; };
  /** The same for a goal with a points budget: estimated 5h window points (`smallFixPoints`). */
  const smallFixPoints = () => { const n = Number(host.smallFixPoints?.() ?? SMALL_FIX_POINTS); return Number.isFinite(n) && n >= 0 ? n : SMALL_FIX_POINTS; };
  const headroom = (vendor, model) => !over(vendor, model, headroomPct()).length;
  /** May the rotation give this vendor a worker (running `model`) now? API billing ignores the windows. */
  const roomy = (vendor, model) => (vendor === 'local' ? localFree(model) : !refused(vendor, model) && (billingFor(vendor, model) === 'api' || (headroom(vendor, model) && planSignedIn(vendor, model))));
  /** Only a vendor the rotation chose is held below 100%; an unparking agent was already running. */
  const headroomGated = (a) => Boolean(a.auto) && !a.unpark;
  /** The model each vendor would run for queued agent `a`: its own, or what the rotation would pick elsewhere. */
  const modelsFor = (a) => (vendor) => {
    if (!a) return null;
    if (vendor === a.vendor) return a.model;
    try { const o = JSON.parse(a.auto); return pick(models(), vendor, o.mode, o.difficulty).id; } catch { return null; }
  };
  /** No enabled vendor (that can start at all) has headroom, for `a`'s models if given. */
  function allFull(a = null) {
    const modelOf = modelsFor(a);
    const usable = enabledVendors(models()).filter(v => !refused(v, modelOf(v)));
    return usable.length > 0 && !usable.some(v => roomy(v, modelOf(v)));
  }
  const clock = (ms) => {
    const t = new Date(ms);
    const hm = t.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    return t.toDateString() === new Date().toDateString() ? hm : `${t.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} ${hm}`;
  };
  const fullest = (rows) => rows.reduce((m, r) => (r.used_pct > m.used_pct ? r : m));
  /** "claude 91% 5h, codex 84% week; next reset 14:20": each full vendor, and when the first one has headroom again. */
  function headroomSummary(a = null) {
    const modelOf = modelsFor(a);
    const full = enabledVendors(models()).filter(v => !refused(v, modelOf(v))).map(v => [v, over(v, modelOf(v), headroomPct())]).filter(([, rows]) => rows.length);
    // A vendor is free again when the last of its full windows resets.
    const free = full.filter(([, rows]) => rows.every(r => r.resets_at)).map(([, rows]) => Math.max(...rows.map(r => Date.parse(r.resets_at))));
    return `${full.map(([v, rows]) => `${v} ${Math.round(fullest(rows).used_pct)}% ${windowPool(fullest(rows).window) ? windowLabel(fullest(rows).window) : fullest(rows).window}`).join(', ')}; ${free.length ? `next reset ${clock(Math.min(...free))}` : 'reset time unknown'}`;
  }
  /**
   * Why a queued agent is held back on this host, else null: "waiting for plan (…)" when its model is above the
   * API ceiling and the plan can't take it, else "waiting for headroom (…)" for a rotation-chosen vendor.
   */
  function headroomNote(a) {
    if (a.state !== 'queued' || a.host !== 'hub') return null;
    const pin = a.want_host || db.prepare('SELECT host FROM delegators WHERE id = ?').get(a.delegator)?.host;
    if (pin && pin !== 'hub') return null;
    const gated = headroomGated(a);
    if (gated && !allFull(a)) return null;
    if (aboveCeiling(a.vendor, a.model) && (gated || exhausted(a.vendor, a.model) || !planSignedIn(a.vendor, a.model))) {
      const cfg = models();
      return `waiting for plan (${shortModel(a.model)} above API ceiling ${tierName(cfg, a.vendor, getUpTo(a.vendor))})`;
    }
    return gated ? `waiting for headroom (${headroomSummary(a)})` : null;
  }
  /** The warning for a spawn whose caller chose a vendor that is short on headroom. */
  function headroomWarning(vendor, model) {
    if (billingFor(vendor, model) === 'api' || headroom(vendor, model)) return null;
    const r = fullest(over(vendor, model, headroomPct()));
    return `warning: ${vendor} is at ${Math.round(r.used_pct)}% of its ${windowPool(r.window) ? windowLabel(r.window) : r.window} window${r.resets_at ? ` (resets ${clock(Date.parse(r.resets_at))})` : ''}; ${exhausted(vendor, model) ? 'the spawn waits for the reset' : 'starting there anyway, as you chose it'}`;
  }
  /** The other vendors' versions of a rotation-chosen agent, in rotation order. */
  function* alternatives(a) {
    const cfg = models();
    const opts = JSON.parse(a.auto);
    const room = goalRoom(goalOf(a.delegator));
    for (const vendor of vendorsAfter(cfg, a.vendor)) {
      if (room && !room.room.includes(vendor)) continue; // its goal's points on that vendor are spent
      let entry, effort;
      try {
        entry = checkTier(cfg, vendor, pick(cfg, vendor, opts.mode, opts.difficulty), opts.allowTier);
        effort = effortFor(cfg, vendor, entry, opts.effort);
      } catch (e) { log(`headroom: ${a.id} can't move to ${vendor}: ${e.message}`); continue; }
      yield { ...a, vendor, model: entry.id, effort };
    }
  }
  /** May this queued agent move to another vendor now? */
  const movableVendor = (a) => !changing.has(a.id) && headroomGated(a) && (vendorOff(a.vendor) || !roomy(a.vendor, a.model));
  /**
   * A queued agent whose rotation-chosen vendor is full or disabled moves to the next vendor with headroom and a free
   * slot. Off a disabled vendor it may go straight to a satellite: it can't be placed anywhere as it is.
   */
  function revendor(a, drow, hubGpu) {
    if (!movableVendor(a)) return null;
    for (const moved of alternatives(a)) {
      const off = vendorOff(a.vendor);
      const place = placements(moved, drow, hubGpu).find(p => off || p.name === 'hub');
      if (!place) continue;
      return shift(a, moved, place, off ? `${a.vendor} is disabled` : `headroom: ${a.vendor} is short`);
    }
    return null;
  }
  /** Moves queued agent `a` to `moved`'s vendor and model (renamed when they changed): { a: moved, place }. */
  function shift(a, moved, place, why) {
    const { vendor, model, effort } = moved;
    db.prepare('UPDATE agents SET vendor = ?, model = ?, effort = ? WHERE id = ?').run(vendor, model, effort, a.id);
    log(`${why}: ${a.id} moves from ${a.vendor} to ${vendor} ${model}`);
    if (vendor !== a.vendor || model !== a.model) {
      Object.assign(moved, rename(moved));
      emit(a.delegator, moved.id, 'renamed', `${a.id} → ${moved.id} (${why}, now ${vendor} ${model})`);
    }
    return { a: moved, place };
  }

  // ---------- giving way (PRD "Paused workers give way") ----------
  /** Could queued agent `a` start if the agents in `gone` held nothing? */
  function fitsWithout(a, drow, hubGpu, gone) {
    if (activeOf(a.delegator, gone).length >= drow.max_agents || pointsCapped(a)) return false;
    if (placements(a, drow, hubGpu, gone).length) return true;
    return movableVendor(a) && [...alternatives(a)].some(m => placements(m, drow, hubGpu, gone).some(p => p.name === 'hub'));
  }
  /**
   * A queued agent of `d` held back only by limits that paused workers hold: those paused longest are parked, as
   * few as it takes. True when places were freed here (a satellite's come back with its state).
   */
  async function giveWay(d, hubGpu) {
    const chosen = tx(db, () => {
      const frozen = db.prepare(`SELECT * FROM agents WHERE state = 'paused' AND NOT ${HELD} AND slot IS NOT NULL ORDER BY COALESCE(paused_at, updated_at), rowid`).all()
        .filter(c => !changing.has(c.id) && !merging.has(c.id) && !yielding.has(c.id) && (c.host === 'hub' || hub?.linked(c.host)));
      if (!frozen.length) return null;
      const drow = delegatorRow(d);
      for (const q of db.prepare(`SELECT * FROM agents WHERE delegator = ? AND state = 'queued' AND host = 'hub' ORDER BY ${QUEUE_ORDER}`).all(d)) {
        const gone = new Set(yielding);
        if (fitsWithout(q, drow, hubGpu, gone)) { if (gone.size) return null; continue; } // a place is on its way
        const take = [];
        for (const c of frozen) {
          take.push(c);
          gone.add(c.id);
          if (fitsWithout(q, drow, hubGpu, gone)) break;
        }
        if (!fitsWithout(q, drow, hubGpu, gone)) continue; // waiting for something else
        for (let i = take.length - 2; i >= 0; i--) { // drop those that were not in the way
          gone.delete(take[i].id);
          if (fitsWithout(q, drow, hubGpu, gone)) take.splice(i, 1); else gone.add(take[i].id);
        }
        for (const c of take) (c.host === 'hub' ? changing : yielding).add(c.id);
        return { take, by: q.id };
      }
      return null;
    });
    if (!chosen) return false;
    let freed = false;
    for (const c of chosen.take) {
      if (c.host !== 'hub') { hub.command(c.host, 'park', { agent: c.id, for: chosen.by }); continue; }
      try { freed = await parkPaused(c.id, chosen.by) || freed; }
      catch (e) { log(`park ${c.id}: ${e.message}`); }
      finally { changing.delete(c.id); }
    }
    return freed;
  }
  /** Parks a frozen worker for `by`: session saved, container removed; it stays paused. The caller holds `changing`. `why`: another reason than a slot. */
  async function parkPaused(id, by, why = null) {
    const a = agentRow(id);
    if (!a || a.state !== 'paused' || isHeld(a) || !a.slot || a.host !== 'hub') return false;
    let saved = [];
    if (a.session_id) saved = await Promise.resolve(host.saveSession?.({ slot: a.slot, vendor: a.vendor, id: a.id, sessionId: a.session_id })).catch(e => { log(`park ${id}: saving the session failed: ${e.message}`); return []; }) || [];
    await host.stopWorker(a.slot, a.id, { paused: true });
    const cur = agentRow(id);
    if (cur.state !== 'paused') return false;
    // A reported worker is an ordinary parked one from here; one mid-task resumes when unpaused.
    update(id, cur.paused_state === 'done' ? { paused_state: 'parked', idle: 0 } : { parked: 1, idle: 0 });
    setStatus(id, `paused (parked): ${a.title}`.slice(0, STATUS_MAX));
    emit(a.delegator, id, 'parked', `${id} parked: ${why || `paused, slot needed by ${by}`}${saved.length ? '' : ' (no session saved: it will start fresh)'}. \`hauptling unpause ${id}\` queues it again.`);
    return true;
  }

  /** Why a queued agent has not started on this host, naming who holds the limit; null when that isn't known. */
  function blockerNote(a) {
    if (a.state !== 'queued' || a.host !== 'hub') return null;
    const drow = delegatorRow(a.delegator);
    const active = activeOf(a.delegator);
    if (active.length >= drow.max_agents) return `waiting: ${a.delegator} is at max_agents ${drow.max_agents} (busy: ${active.join(', ')})`;
    const g = goalOf(a.delegator);
    const hold = g && blocksOf(g).find(b => HOLDING.includes(b.kind));
    if (hold) return `waiting: goal ${g.id} is ${hold.pause ? 'paused' : 'blocked'} (${hold.kind})`;
    const room = goalRoom(g);
    if (pointsCapped(a, room)) return `waiting: goal ${g.id} is at its ${a.vendor} point cap (${room.use.filter(u => u.vendor === a.vendor && u.over).map(goals.capText).join(', ')})${a.role === 'plan' ? '; the planner stays on Claude' : '; it moves when another vendor with room has a free slot'}`;
    const pin = a.unpark ? 'hub' : a.want_host || drow.host;
    if ((pin && pin !== 'hub') || headroomNote(a)) return null;
    if (stranded(a)) return `waiting: ${a.vendor} is disabled; it moves when an enabled vendor can take it`;
    const holders = (vendor) => db.prepare(`SELECT id, slot FROM agents WHERE slot IS NOT NULL AND host = 'hub' AND (? IS NULL OR vendor = ?) AND ${inActive} ORDER BY slot, id`).all(vendor, vendor, ...ACTIVE);
    if (workerCount() >= maxWorkers()) return `waiting for a free worker (maxWorkers ${maxWorkers()}, busy: ${holders(null).map(w => w.id).join(', ')})`;
    const lw = localWait(a);
    if (lw) return `waiting for local: ${lw}`;
    if (!slotsFor(a).length) {
      const busy = [...holders(a.vendor).map(w => `${w.slot} busy: ${w.id}`), ...slots().filter(s => held.get(`${s}:${a.vendor}`) === 'refreshing usage').map(s => `${s} refreshing usage`)];
      return `waiting for a free ${a.vendor} slot${busy.length ? ` (${busy.join(', ')})` : ''}`;
    }
    if (!startable(a.vendor, a.model)) return refused(a.vendor, a.model) ? `waiting: ${a.vendor} API credit ran out` : `waiting for the ${poolLabel(a.vendor, poolOf(a.vendor, a.model))} plan to reset`;
    return null;
  }

  /**
   * A queued agent that changed vendor or model gets an id that says so, with its branch; the old id becomes an
   * alias. Only on the hub before it starts, inside the caller's transaction. A test writer's branch is the
   * implementer's task branch, and spec tests already pushed stay where `start_from` says.
   */
  function rename(a) {
    const old = a.id;
    const id = `${a.vendor}_${sanitizeModel(a.model)}_${hex(3).slice(0, 5)}`;
    const branch = a.branch === `hl/${old}` ? `hl/${id}` : a.branch;
    db.prepare('UPDATE agents SET id = ?, branch = ?, updated_at = ? WHERE id = ?').run(id, branch, now(), old);
    db.prepare('UPDATE identities SET identity = ?, family = ?, model = ? WHERE identity = ?').run(id, a.vendor, sanitizeModel(a.model), old);
    for (const [table, column] of [['agents', 'depends_on'], ['agents', 'reviewer'], ['reviews', 'agent'], ['reviews', 'reviewer'], ['status', 'identity'], ['mail', 'recipient'], ['mail', 'sender'], ['events', 'agent'], ['asks', 'agent'], ['tests', 'agent'], ['tests', 'requester'], ['aliases', 'new']]) {
      db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(id, old);
    }
    // start_from names a branch.
    if (branch !== a.branch) db.prepare('UPDATE agents SET start_from = ? WHERE start_from = ? AND id != ?').run(branch, a.branch, id);
    kvRenameAgent(db, old, id);
    db.prepare('INSERT INTO aliases (old, new) VALUES (?, ?)').run(old, id);
    return { id, branch };
  }
  /** A stretch with every vendor full ends as soon as one has headroom: the next one is announced again. */
  function endHeadroomStretch() {
    if (!kvGet(db, 'headroom:stretch') || allFull()) return;
    const queued = db.prepare("SELECT * FROM agents WHERE state = 'queued' AND host = 'hub' AND auto IS NOT NULL").all();
    if (!queued.some(headroomNote)) kvDel(db, 'headroom:stretch');
  }
  /** Once per stretch: one `[headroom]` event per delegator with a held spawn, and one notification. */
  function announceHeadroom(d) {
    const held = db.prepare(`SELECT * FROM agents WHERE delegator = ? AND state = 'queued' AND host = 'hub' ORDER BY ${QUEUE_ORDER}`).all(d).find(a => headroomGated(a) && headroomNote(a));
    if (!held) return;
    const told = JSON.parse(kvGet(db, 'headroom:stretch') || '[]');
    if (told.includes(d)) return;
    kvSet(db, 'headroom:stretch', JSON.stringify([...told, d]));
    const note = headroomNote(held);
    const text = note.startsWith('waiting for headroom')
      ? `All vendors are at ${headroomPct()}% or more (${headroomSummary(held)}): new spawns stay queued until one has headroom; running workers continue`
      : `${held.id} is ${note}: it stays queued until a plan can take it; running workers continue`;
    emit(d, null, 'headroom', text);
    if (!told.length) toast(held.id, { title: 'Spawns are waiting for headroom', body: text, choices: [], links: null, dashboard: `${publicUrl}/#usage` });
  }

  /** API spend of this vendor in the budget's current period (the reported cost of its `api` agents). */
  function apiSpend(vendor, b = getBudget(vendor)) {
    const since = periodStart(b?.resets_on || 1);
    const rows = db.prepare("SELECT usage FROM agents WHERE vendor = ? AND billing = 'api' AND usage IS NOT NULL AND created_at >= ?").all(vendor, since);
    return Math.round(rows.reduce((s, r) => s + (JSON.parse(r.usage).cost_usd || 0), 0) * 100) / 100;
  }
  /** { usd, resets_on, spent, stop_at, from, until } for a vendor with a budgeted key, else null. */
  function budgetState(vendor) {
    const b = getKey(vendor) && getBudget(vendor);
    if (!b) return null;
    return { ...b, spent: apiSpend(vendor, b), stop_at: Math.round(b.usd * STOP_AT * 100) / 100, from: periodStart(b.resets_on), until: periodEnd(b.resets_on) };
  }
  /** { at, until } while the vendor's key counts as out of credit, else null. */
  const keyOut = (vendor) => (getKey(vendor) ? keys.getExhausted(vendor) : null);
  /** Does the key's ceiling keep this model off the API? A model missing from models.json counts as above it. */
  function aboveCeiling(vendor, model) {
    const cap = model && getKey(vendor) && getUpTo(vendor);
    return Boolean(cap) && !(priceOf({ vendor, model })?.tier <= cap);
  }
  /** Reads which slots are signed in to the plan of each vendor whose key has a ceiling. */
  async function readPlanSlots() {
    // Disabled vendors too: agents already queued there keep going.
    for (const v of Object.keys(models().vendors)) {
      if (host.signedIn && getKey(v) && getUpTo(v)) planSlots.set(v, new Set(await host.signedIn(slots(), v)));
      else planSlots.delete(v);
    }
  }
  /** Above the ceiling a worker needs a signed-in slot; otherwise sign-ins aren't checked here. */
  const planSlot = (vendor, model, slot) => !aboveCeiling(vendor, model) || (planSlots.get(vendor)?.has(slot) ?? true);
  const planSignedIn = (vendor, model) => slots().some(s => planSlot(vendor, model, s));
  const slotsFor = (a, except = null) => freeSlots(a.vendor, except).filter(s => planSlot(a.vendor, a.model, s));
  /**
   * Out of credit and no budget, so no plan to fall back to: nothing of this vendor starts here, except models
   * above the ceiling, which never use the key.
   */
  const refused = (vendor, model) => Boolean(keyOut(vendor)) && !getBudget(vendor) && !aboveCeiling(vendor, model) && !poolOf(vendor, model);
  const refusal = (vendor) => `${vendor}: the API credit ran out and the key has no budget, so there is no plan fallback. Add funds, then \`hauptling key set ${vendor}\` (or give it a budget: \`hauptling key budget ${vendor} USD\`)`;
  /**
   * 'api' or 'plan' for a worker of `model` starting now: a model above the key's ceiling is always 'plan'. Else
   * a key without budget covers every spawn; with a budget, until STOP_AT of it is spent or the credit ran out.
   */
  function billingFor(vendor, model) {
    // agy's key is a Gemini key: its Claude and GPT models only run on the plan.
    if (!getKey(vendor) || aboveCeiling(vendor, model) || poolOf(vendor, model)) return 'plan';
    const b = budgetState(vendor);
    return !b || (b.spent < b.stop_at && !keyOut(vendor)) ? 'api' : 'plan';
  }
  const startable = (vendor, model) => (vendor === 'local' ? localFree(model) : !refused(vendor, model) && (billingFor(vendor, model) === 'api' || !exhausted(vendor, model)));
  /** { tier, name } of the vendor's API ceiling, else null. */
  function ceiling(vendor) {
    const tier = getKey(vendor) && getUpTo(vendor);
    return tier ? { tier, name: tierName(models(), vendor, tier) } : null;
  }
  function priceOf(a) { try { return findModel(models(), a.vendor, a.model); } catch { return null; } }

  /**
   * Token economy: active delegators running on this vendor's CLI get `[handoff-due]` once per window at 85%.
   * Assumes the delegator's CLI is signed in to the same vendor account as the slots (one account per vendor).
   */
  function handoffDue(vendor, l) {
    for (const d of db.prepare('SELECT id FROM delegators WHERE active = 1 AND cli = ?').all(vendor)) {
      const key = `handoff:due:${d.id}:${l.window}:${l.resets_at || 'unknown'}`;
      if (kvGet(db, key)) continue;
      kvSet(db, key, now());
      const when = l.resets_at ? `resets ${new Date(l.resets_at).toLocaleString()}` : 'reset time unknown';
      emit(d.id, null, 'handoff-due', `${vendor} ${windowLabel(l.window, vendor)} window at ${Math.round(l.used_pct)}% (${when}): write the handoff now (hauptling handoff --delegator ${d.id} --file <note>) and tell the user to start the next CLI`);
    }
  }

  const hostReports = (vendor) => Boolean(db.prepare('SELECT 1 FROM host_usage WHERE vendor = ?').get(vendor));

  /** The delegator's own CLI (`hauptling usage <vendor> --host`, or the host Codex log): its windows → handoff-due. */
  function recordHostUsage(vendor, u) {
    for (const l of u.limits) {
      db.prepare(`INSERT INTO host_usage (vendor, window, used_pct, resets_at, at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (vendor, window) DO UPDATE SET used_pct = excluded.used_pct, resets_at = excluded.resets_at, at = excluded.at`).run(vendor, l.window, l.used_pct, l.resets_at, now());
      // Only the windows the delegator's own model draws from (agy's Claude/GPT models have their own).
      if (l.used_pct >= HANDOFF_PCT && windowPool(l.window) === poolOf(vendor, u.model)) handoffDue(vendor, l);
    }
    return u;
  }

  // ---------- context rotation (PRD "Leaner long sessions", part C; delegators started with `delegator run`) ----------
  const contextPct = () => Math.min(100, Number(host.contextPct?.() ?? CONTEXT_PCT) || CONTEXT_PCT);
  /** delegator id → { hash, since } of its pane, while a rotation waits for it to go quiet. */
  const panes = new Map();
  let rotateTimer = null;

  /** A context reading for the delegator paired with tmux session `sid`: `[handoff-due]` once at the threshold. */
  function contextReading(sid, pct) {
    if (pct == null || !SESSION_RE.test(String(sid))) return;
    const d = db.prepare('SELECT id FROM delegators WHERE active = 1 AND tmux = ?').get(sid)?.id;
    if (!d) return;
    const key = `rotate:${d}`;
    if (kvGet(db, key)) {
      if (pct < contextPct() / 2) { kvDel(db, key); panes.delete(d); } // a fresh CLI, started some other way
      return;
    }
    if (pct < contextPct()) return;
    kvSet(db, key, JSON.stringify({ at: now(), pct: Math.round(pct) }));
    emit(d, null, 'handoff-due', `context window at ${Math.round(pct)}%: write the handoff now (hauptling handoff --delegator ${d} --file <note>) and end your turn; Hauptling then restarts your CLI fresh and you resume from the note`);
    log(`context: ${d} at ${Math.round(pct)}%, handoff due`);
    rotateSoon();
  }

  function rotateSoon() {
    if (rotateTimer || !sessions) return;
    rotateTimer = setInterval(() => rotateDue().catch(e => log(`context rotation: ${e.message}`)), ROTATE_CHECK_MS);
    rotateTimer.unref?.();
  }

  /**
   * Restarts each delegator whose handoff came after its `[handoff-due]` and whose pane has stayed unchanged for
   * ROTATE_QUIET_MS. The relaunched skill resumes the repo's delegator from the note.
   */
  async function rotateDue(at = Date.now()) {
    const due = db.prepare("SELECT key, value FROM kv WHERE key LIKE 'rotate:%'").all();
    if (!due.length) { clearInterval(rotateTimer); rotateTimer = null; panes.clear(); return []; }
    const done = [];
    for (const { key, value } of due) {
      const d = key.slice('rotate:'.length);
      const row = delegatorRow(d);
      if (!row?.active || !row.tmux || !sessions) { kvDel(db, key); panes.delete(d); continue; }
      const since = JSON.parse(value).at;
      if (!row.handoff_at || row.handoff_at < since) continue;
      const hash = screenHash(await sessions.screen(row.tmux));
      const p = panes.get(d);
      if (!p || p.hash !== hash) { panes.set(d, { hash, since: at }); continue; }
      if (at - p.since < ROTATE_QUIET_MS) continue;
      kvDel(db, key);
      panes.delete(d);
      try {
        await sessions.restart(row.tmux);
        log(`context: ${d} restarted fresh in ${row.tmux}`);
        done.push(d);
      } catch (e) {
        log(`context: ${d} restart in ${row.tmux} failed: ${e.message}`);
        toast(null, { title: 'Delegator restart failed', body: `${d} (${row.tmux}): ${e.message}`, choices: [], links: null, dashboard: `${publicUrl}/` });
      }
    }
    return done;
  }

  // Workers: one mail asks for a progress note; once idle with a note newer than the mail, a fresh restart.
  const rotateKey = (id) => `rotate-worker:${id}`;
  async function workerContext(a, pct) {
    // pi (local) compacts its own context early (its settings), so it isn't rotated either.
    if (pct == null || a.vendor === 'agy' || a.vendor === 'local' || a.host !== 'hub') return;
    const key = rotateKey(a.id);
    if (kvGet(db, key)) {
      if (pct < contextPct() / 2) kvDel(db, key); // a fresh session already
      return;
    }
    if (pct < contextPct() || a.state !== 'working') return;
    kvSet(db, key, JSON.stringify({ at: Date.now(), pct: Math.round(pct) }));
    log(`context: ${a.id} at ${Math.round(pct)}%, progress note asked`);
    await sendMail('hauptling', a.id, `Your context window is at ${Math.round(pct)}%. Write ${PROGRESS_NOTE}: the task, what is done, what is left, decisions made and where things are. Commit your work, then end your turn. Hauptling restarts you fresh with your brief and that note. (If you are about to finish, just run \`hauptling report\` instead.)`);
  }

  /**
   * Restarts a worker that was asked for its note, once it is idle, wrote the note after the mail, and has no
   * unread mail, flow or test job of its own. A worker that reported instead is not rotated.
   */
  async function rotateWorker(id) {
    const key = rotateKey(id);
    const v = kvGet(db, key);
    const a = agentRow(id);
    if (!v || !a) return false;
    if (a.state !== 'working') {
      if (!['blocked', 'paused', 'restarting'].includes(a.state)) kvDel(db, key); // reported, ended, failed
      return false;
    }
    if (!a.idle || a.flow || changing.has(id) || mail.unread(db, id)) return false;
    if (db.prepare("SELECT 1 FROM tests WHERE agent = ? AND state IN ('queued', 'running')").get(id)) return false;
    const at = JSON.parse(v).at;
    const mtime = Number((await host.run(a.slot, ['stat', '-c', '%Y', `${a.dir}/${PROGRESS_NOTE}`]).catch(() => ({ stdout: '' }))).stdout.trim());
    if (!mtime || mtime * 1000 < Math.floor(at / 1000) * 1000) return false;
    if (!agentRow(id).idle) return false; // busy again meanwhile
    kvDel(db, key);
    await restart({ agent: id, fresh: true });
    log(`context: ${id} restarted fresh with its progress note`);
    return true;
  }

  /** Stores an agent's usage and its slot's limit windows; warns once per window at 90%. */
  function recordUsage(a, payload, sessionId = null) {
    const reading = normalizeUsage(a.vendor, payload, priceOf(a), { api: a.billing === 'api' });
    const prev = agentRow(a.id).usage;
    const u = accumulate(prev ? JSON.parse(prev) : null, reading, { vendor: a.vendor, sessionId, reported: reportedCost(a.vendor, payload) });
    update(a.id, { usage: JSON.stringify({ ...u, at: now() }) });
    if (a.billing === 'api') budgetWarn(a);
    if (a.slot) recordSlotUsage(a.slot, a.vendor, u.limits, a);
    workerContext(a, reading.context_pct).catch(e => log(`context ${a.id}: ${e.message}`));
    return u;
  }

  /** Providers round a reset differently (status line: to the second; `/usage`: to the minute): within this, it is one reset. */
  const SAME_RESET_MS = 120e3;
  function sameReset(vendor, window, resetsAt) {
    const old = db.prepare('SELECT resets_at FROM slot_usage WHERE vendor = ? AND window = ? ORDER BY at DESC').get(vendor, window)?.resets_at;
    return old && resetsAt && Math.abs(Date.parse(old) - Date.parse(resetsAt)) < SAME_RESET_MS ? old : resetsAt;
  }

  /**
   * Goal budgets in points (PRD "Software Factory" part 4, Budget): a reading of one window of a sign-in (slot ×
   * vendor, shared by the slots signed in with it) is split among this host's plan-billed workers on that sign-in
   * by token cost since the last split (`goals.attribute`; the mark is kv `points:mark:SIGNIN:VENDOR:WINDOW`), and
   * each worker's share is added to its row (`agents.points_5h` / `points_week`, the history estimates use) and, for a
   * goal's worker, to the goal (`goal_points`).
   */
  function chargePoints(slot, vendor, l) {
    if (l.used_pct == null || !Number.isFinite(Number(l.used_pct))) return;
    const signin = signinOf(slot, vendor);
    const group = [...new Set([slot, ...sharers(slot, vendor)])];
    const key = `points:mark:${signin}:${vendor}:${l.window}`;
    const mark = goalJson(kvGet(db, key), null);
    const pool = windowPool(l.window);
    const rows = db.prepare(`SELECT id, delegator, model, usage, state, billing FROM agents WHERE vendor = ? AND slot IN (${group.map(() => '?').join(', ')}) AND COALESCE(host, 'hub') = 'hub'`).all(vendor, ...group)
      .filter(a => a.billing !== 'api' && poolOf(vendor, a.model) === pool && (ACTIVE.includes(a.state) || mark?.tokens?.[a.id] != null));
    const costs = Object.fromEntries(rows.map(a => [a.id, goals.agentSpend(goalJson(a.usage, null)).tokens]));
    const r = goals.attribute(mark, { window: l.window, used_pct: Number(l.used_pct), resets_at: l.resets_at ?? null, at: now() }, costs);
    if (r.mark !== mark) {
      // Ended workers leave the mark once their share is taken.
      r.mark.tokens = Object.fromEntries(Object.entries(r.mark.tokens).filter(([id]) => ACTIVE.includes(rows.find(a => a.id === id)?.state)));
      kvSet(db, key, JSON.stringify(r.mark));
    }
    const period = goals.windowPeriod(l.window);
    if (period) {
      const column = period === 'week' ? 'points_week' : 'points_5h';
      for (const id of r.seen) db.prepare(`UPDATE agents SET ${column} = COALESCE(${column}, 0) + ? WHERE id = ?`).run(r.charges[id] || 0, id);
    }
    const charged = new Set();
    for (const [id, points] of Object.entries(r.charges)) {
      const g = goalOf(rows.find(a => a.id === id)?.delegator);
      if (!g || !(points > 0)) continue;
      db.prepare(`INSERT INTO goal_points (goal, vendor, window, signin, expires_at, points, at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (goal, vendor, window, signin, expires_at) DO UPDATE SET points = points + excluded.points, at = excluded.at`).run(g.id, vendor, l.window, signin, r.period, points, now());
      charged.add(g.id);
    }
    for (const id of charged) later(`goal ${id}: points`, () => goalBudgetCheck(goalRow(id)));
  }

  /**
   * A slot's limit windows, from a worker's reading (`a`) or a usage refresh (no agent: every active delegator
   * is told). Warns once per window at 90%.
   */
  function recordSlotUsage(slot, vendor, limits, a = null) {
    for (const l of limits) {
      l.resets_at = sameReset(vendor, l.window, l.resets_at);
      try { chargePoints(slot, vendor, l); } catch (e) { log(`points ${slot} ${vendor} ${l.window}: ${e.message}`); }
      db.prepare(`INSERT INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (slot, vendor, window) DO UPDATE SET used_pct = excluded.used_pct, resets_at = excluded.resets_at, at = excluded.at${
        // Codex readings are re-read from a log: an unchanged one isn't news, and mustn't outdate a refresh on another slot.
        a?.vendor === 'codex' ? ' WHERE used_pct IS NOT excluded.used_pct OR resets_at IS NOT excluded.resets_at' : ''}`).run(slot, vendor, l.window, l.used_pct, l.resets_at, now());
      // Slot readings stand in for the delegator's own only until its host CLI reports (same-account assumption).
      // Its model is unknown here, so agy's Claude/GPT windows are left to that report.
      if (l.used_pct >= HANDOFF_PCT && !hostReports(vendor) && !windowPool(l.window)) handoffDue(vendor, l);
      if (l.used_pct < 90) continue;
      const key = `usage:warn:${vendor}:${l.window}:${l.resets_at || 'unknown'}`; // once per account window, whichever slot reports it
      if (kvGet(db, key)) continue;
      kvSet(db, key, now());
      const when = l.resets_at ? `resets ${new Date(l.resets_at).toLocaleString()}` : 'reset time unknown';
      const full = l.used_pct >= 100;
      const text = `${vendor} ${windowLabel(l.window, vendor)} window at ${Math.round(l.used_pct)}% (${when})${full ? `; new ${poolLabel(vendor, windowPool(l.window))} spawns wait until then` : ''}`;
      const to = a ? [a.delegator] : db.prepare('SELECT id FROM delegators WHERE active = 1').all().map(d => d.id);
      for (const d of to) emit(d, a?.id ?? null, 'usage-high', text);
      toast(a?.id ?? null, { title: `${vendor} usage ${Math.round(l.used_pct)}%`, body: text, choices: [], links: null, dashboard: `${publicUrl}/#usage` });
      log(`usage-high ${text}`);
    }
  }

  /** Once per budget period, when API spend reaches STOP_AT: new spawns of that vendor go to the plan. */
  function budgetWarn(a) {
    const b = budgetState(a.vendor);
    if (!b || b.spent < b.stop_at) return;
    const key = `budget:warn:${a.vendor}:${b.from}`;
    if (kvGet(db, key)) return;
    kvSet(db, key, now());
    const text = `${a.vendor} API spend $${b.spent.toFixed(2)} of $${b.usd} this period; new ${a.vendor} workers use your plan until ${new Date(b.until).toLocaleDateString()} (running API workers finish on the API)`;
    emit(a.delegator, a.id, 'api-budget', text);
    toast(a.id, { title: `${a.vendor} API budget ${Math.round((b.spent / b.usd) * 100)}%`, body: text, choices: [], links: null, dashboard: `${publicUrl}/#usage` });
    log(`api-budget ${text}`);
  }

  /**
   * An `api` worker's screen shows the vendor's out-of-credit error: block it, tell the delegator once, and
   * mark the key (one notification) unless the worker predates it. False: nothing to act on.
   */
  function apiOut(a) {
    const key = `api-out:${a.id}`;
    const first = !kvGet(db, key);
    if (!first && !keyOut(a.vendor)) return false; // the key was reset: this is old text on the screen
    if (a.state !== 'blocked' || first) {
      update(a.id, { state: 'blocked' });
      setStatus(a.id, 'blocked: API credit ran out');
    }
    if (!first) return true;
    kvSet(db, key, now());
    if (getKey(a.vendor) && !keyOut(a.vendor) && !(a.created_at < keys.keySetAt(a.vendor))) {
      const b = getBudget(a.vendor);
      keys.markExhausted(a.vendor, b ? periodEnd(b.resets_on) : null);
      const next = b ? `new ${a.vendor} workers use your plan until ${new Date(periodEnd(b.resets_on)).toLocaleDateString()}`
        : `new ${a.vendor} spawns are refused until the key is reset`;
      toast(a.id, { title: `${a.vendor} API credit ran out`, body: `${next}. Add funds, then: hauptling key set ${a.vendor}`, choices: [], links: null, dashboard: `${publicUrl}/#usage` });
    }
    emit(a.delegator, a.id, 'api-exhausted', `${a.id}: ${a.vendor} API credit ran out. This worker can't switch billing: kill it (\`hauptling kill ${a.id}\`) and respawn the task. Its work is in the container's working tree (${a.dir}), which kill deletes: save what you need first.`);
    return true;
  }

  /** A plan worker with no hook activity for this long has its screen checked for a lost sign-in. */
  const SIGNIN_QUIET_MS = 60e3;
  /**
   * A worker whose screen says it is signed out (PRD "Sign-in recovery"). Workers sharing a sign-in can lose a
   * token refresh to each other; the winner's tokens are in the shared file, so a restart picks them up. One
   * restart per version of the credential file: if it is missing, or the restarted worker is signed out again,
   * the user is told once, and the worker restarts by itself when the file changes (a new sign-in).
   */
  async function signinLost(a) {
    const key = `signin:lost:${a.id}`;
    const s = JSON.parse(kvGet(db, key) || '{}');
    const own = signinOf(a.slot, a.vendor);
    if (held.has(`${own}:${a.vendor}`) || cliSignin(own, a.vendor) || await host.signingIn?.(own, a.vendor)) return; // being signed in right now
    const stamp = await host.signinStamp(a.slot, a.vendor);
    if (stamp != null && stamp !== s.stamp) {
      kvSet(db, key, JSON.stringify({ stamp }));
      log(`sign-in lost ${a.id}: restarting with the current ${a.vendor} sign-in`);
      try {
        await restart({ agent: a.id });
        emit(a.delegator, a.id, 'signin-lost', `${a.id} was signed out of ${a.vendor}${s.told ? '' : ' (another worker sharing the sign-in refreshed it first)'}; restarted with the current sign-in`);
      } catch (e) { log(`sign-in lost ${a.id}: restart failed: ${e.message}`); }
      return;
    }
    if (s.told) return;
    kvSet(db, key, JSON.stringify({ stamp: s.stamp ?? null, told: now() }));
    update(a.id, { state: 'blocked' });
    setStatus(a.id, 'blocked: signed out');
    const why = stamp == null ? `the ${a.vendor} sign-in is gone` : `still signed out of ${a.vendor} after a restart, so the sign-in itself is no longer valid`;
    const text = `${a.id}: ${why}. Sign in again (Usage page, or \`hauptling login ${own} ${a.vendor}\`); the worker restarts by itself then${sharers(a.slot, a.vendor).length > 1 ? `. If it keeps happening: hauptling signins ${a.vendor} ${slots().length}` : ''}`;
    emit(a.delegator, a.id, 'signin-lost', text);
    toast(a.id, { title: `${a.vendor} sign-in lost`, body: text, choices: [], links: null, dashboard: `${publicUrl}/#usage` });
    log(`sign-in lost ${text}`);
  }

  /** `hauptling usage <vendor>` from a worker's status line: raw vendor JSON → stored; returns the text to show. */
  function usageReport(who, { vendor, payload }) {
    if (who.role !== 'agent') throw new Error('usage.report comes from a worker\'s status line');
    const a = agentRow(who.agent);
    if (vendor !== a.vendor) throw new Error(`usage for ${vendor} from a ${a.vendor} worker`);
    return { text: statusText(recordUsage(a, scrub(payload), typeof payload?.session_id === 'string' ? payload.session_id : null)) };
  }

  /**
   * Codex has no status line hook: read its session log in the slot's codex dirs (throttled; poll and the
   * dashboard call this). Only codex workers mount those dirs and a slot holds one codex worker at a time,
   * so the newest log there since the agent started is the agent's, whatever other vendors run on the slot.
   */
  let codexAt = 0;
  async function refreshUsage({ force = false } = {}) {
    if (!host.codexUsage || (!force && Date.now() - codexAt < 10e3)) return;
    codexAt = Date.now();
    const cd = db.prepare("SELECT MIN(created_at) since FROM delegators WHERE active = 1 AND cli = 'codex'").get();
    if (cd?.since && host.hostCodexUsage) {
      try {
        const p = await host.hostCodexUsage(cd.since);
        if (p) {
          const u = recordHostUsage('codex', normalizeUsage('codex', p));
          // The host log has no session marker: it is a delegator's only while one Codex delegator is active.
          const live = db.prepare("SELECT tmux FROM delegators WHERE active = 1 AND cli = 'codex'").all();
          if (live.length === 1 && live[0].tmux) contextReading(live[0].tmux, u.context_pct);
        }
      }
      catch (e) { log(`host codex usage: ${e.message}`); }
    }
    for (const a of db.prepare("SELECT * FROM agents WHERE vendor = 'codex' AND slot IS NOT NULL AND host = 'hub' AND state IN ('working','blocked','done')").all()) {
      try {
        // Workers sharing a sign-in write their logs into one dir: only this session's log is this agent's.
        if (!a.session_id && sharers(a.slot, 'codex').length > 1) continue;
        const p = await host.codexUsage(a.slot, a.created_at, a.session_id);
        if (p) recordUsage(a, p);
      } catch (e) { log(`codex usage ${a.id}: ${e.message} (format changed? usage shows unknown)`); }
    }
  }

  // ---------- usage refresh (PRD "Usage refresh") ----------
  /** `slot:vendor` → why nothing else may use that sign-in right now: a refresh or a sign-in being started. */
  const held = new Map();
  /** A sign-in in the user's own terminal (`hauptling login`) is recorded in kv, and forgotten after this long. */
  const CLI_SIGNIN_MS = 30 * 60e3;
  /** The slot whose sign-in a worker slot uses (PRD "Shared sign-ins"); itself on a host that doesn't share. */
  const signinOf = (slot, vendor) => host.signinSlot?.(slot, vendor) ?? slot;
  /** The worker slots using the same sign-in as `slot`. */
  const sharers = (slot, vendor) => slots().filter(s => signinOf(s, vendor) === signinOf(slot, vendor));
  const cliSignin = (slot, vendor) => Date.now() - Date.parse(kvGet(db, `signin:${signinOf(slot, vendor)}:${vendor}`) || 0) < CLI_SIGNIN_MS;
  /** Takes a slot's sign-in for `why` (synchronously, so check-and-take can't race); returns the release. */
  function holdSignin(slot, vendor, why = 'signing in') {
    slot = signinOf(slot, vendor);
    const key = `${slot}:${vendor}`;
    if (held.get(key) === 'refreshing usage') throw new Error(`${slot}'s ${vendor} usage is being refreshed; try again in a minute`);
    if (held.has(key)) throw new Error(`${slot} ${vendor} is ${held.get(key)}`);
    held.set(key, why);
    return () => held.delete(key);
  }

  /** Why a refresh must leave this slot's sign-in alone, or null. One process per refresh token (PRD "Security"). */
  function signinBusy(slot, vendor) {
    const group = sharers(slot, vendor);
    const w = db.prepare(`SELECT id, slot FROM agents WHERE slot IS NOT NULL AND vendor = ? AND host = 'hub' AND ${inActive}`).all(vendor, ...ACTIVE).find(a => a.slot === slot || group.includes(a.slot));
    if (w) return `${w.id} is running`;
    slot = signinOf(slot, vendor);
    if (held.has(`${slot}:${vendor}`)) return held.get(`${slot}:${vendor}`);
    return cliSignin(slot, vendor) ? 'signing in' : null;
  }

  /**
   * Signs a slot out of a vendor (PRD "Sign out"), to sign in with another account. Refused while a worker, a
   * usage refresh or `hauptling login` uses it; a sign-in open on the Usage page is closed. The slot's readings go too: they are the old account's.
   */
  async function signOut({ slot, vendor }) {
    if (!slots().includes(slot) || !isFamily(vendor)) throw new Error('sign out: a slot (hl-wN) and a vendor (claude, codex, agy) are required');
    const group = sharers(slot, vendor);
    slot = signinOf(slot, vendor);
    const busy = signinBusy(slot, vendor);
    if (busy) throw new Error(`${slot} ${vendor}: ${busy}; sign out when it has ended`);
    const release = holdSignin(slot, vendor, 'signing out');
    try {
      // A sign-in left open on the Usage page is the user's own: signing out closes it.
      if (await host.signingIn?.(slot, vendor)) await host.stopSignin?.(slot, vendor);
      const was = Boolean(await host.signOut(slot, vendor));
      for (const s of new Set([slot, ...group])) db.prepare('DELETE FROM slot_usage WHERE slot = ? AND vendor = ?').run(s, vendor);
      log(`signed out ${slot} ${vendor}`);
      return { slot, vendor, was_signed_in: was };
    } finally { release(); }
  }

  /** A vendor's number of sign-ins (PRD "Shared sign-ins"); `n` sets it. Running workers keep the dirs they mounted. */
  function signinCount({ vendor, n }) {
    if (!isFamily(vendor)) throw new Error(`Vendor must be claude, codex or agy, got "${vendor}"`);
    if (!host.signins) throw new Error('This host has no shared sign-ins');
    if (n != null) {
      const want = Math.floor(Number(n));
      if (!(want >= 1 && want <= slots().length)) throw new Error(`sign-ins: 1 to ${slots().length} (the number of slots)`);
      host.setSignins(vendor, want);
      log(`sign-ins ${vendor}: ${want}`);
      later('start queued after a sign-in change', startAll);
    }
    const count = Math.min(host.signins(vendor), slots().length);
    return { vendor, signins: count, slots: slots().length, signin_slots: [...new Set(slots().map(s => signinOf(s, vendor)))] };
  }

  /** One vendor: the first signed-in slot nobody else is using, its CLI asked once, the windows stored on that slot. */
  async function refreshVendor(vendor, timeoutMs) {
    const skipped = (note) => ({ vendor, status: 'skipped', note });
    // A running Codex worker's session log is free to read, whether or not a slot is free to ask.
    if (vendor === 'codex') await refreshUsage({ force: true });
    if (getKey(vendor) && !getBudget(vendor) && !getUpTo(vendor)) return skipped('billed on an API key: no plan windows');
    const signed = await host.signedIn(slots(), vendor);
    if (!signed.length) return skipped('not signed in on any slot');
    let why = null;
    for (const slot of new Set(signed.map(s => signinOf(s, vendor)))) {
      const busy = signinBusy(slot, vendor);
      if (busy) { why ||= busy; continue; }
      const release = holdSignin(slot, vendor, 'refreshing usage');
      let probe;
      try {
        if (await host.signingIn?.(slot, vendor)) { release(); why ||= 'signing in'; continue; }
        probe = Promise.resolve(host.usageProbe(slot, vendor, { timeoutMs }));
      } catch (e) { release(); throw e; }
      // The slot stays held until the CLI has really ended, even when we stop waiting for it.
      probe.finally(() => { release(); later('start queued after a usage refresh', startAll); }).catch(() => {});
      let timer;
      const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs); });
      const limits = parseProbe(vendor, await Promise.race([probe, late]).finally(() => clearTimeout(timer)));
      recordSlotUsage(slot, vendor, limits);
      return { vendor, status: 'ok', slot, limits };
    }
    return skipped(`refreshes while a worker runs (every signed-in slot is busy: ${why})`);
  }

  let refreshedAt = -Infinity;
  /** vendor → the last refresh's { status, note, at }, for the Usage page. */
  const refreshed = new Map();
  const lastRefresh = (vendor) => refreshed.get(vendor) || null;
  /** Asks every vendor for its current 5h/week usage, in parallel; at most once per `REFRESH_GAP_MS`. */
  async function refreshAllUsage({ timeoutMs = REFRESH_TIMEOUT_MS } = {}) {
    const wait = Math.ceil((refreshedAt + REFRESH_GAP_MS - Date.now()) / 1000);
    if (wait > 0) throw Object.assign(new Error(`Usage was just refreshed; try again in ${wait} s`), { status: 429 });
    refreshedAt = Date.now();
    const vendors = await Promise.all(['claude', 'codex', 'agy'].map(async (vendor) => {
      let r;
      try { r = await refreshVendor(vendor, timeoutMs); }
      catch (e) { r = { vendor, status: 'failed', note: shortError(e.message) }; log(`usage refresh ${vendor}: ${r.note}`); }
      refreshed.set(vendor, { status: r.status, note: r.note || null, at: now() });
      return r;
    }));
    return { vendors };
  }

  async function cloneWorker(a, { restart = false } = {}) {
    step(a.id, 'cloning');
    await host.run(a.slot, ['rm', '-rf', a.dir]);
    await host.run(a.slot, ['mkdir', '-p', host.workRoot]);
    await host.run(a.slot, ['git', 'clone', '--quiet', cloneUrl(a), a.dir], { env: await authEnv(a) });
    let base = a.base;
    if (!base) base = await git(a, ['rev-parse', '--abbrev-ref', 'HEAD']);
    // Saved as soon as it is known: a start cut short after this still leaves a row report and recovery can use.
    if (base !== a.base && agentRow(a.id)?.base !== base) update(a.id, { base });
    let from = `origin/${a.start_from || base}`;
    if (restart) {
      const branch = await git(a, ['branch', '--remotes', '--list', `origin/${a.branch}`]);
      if (branch) from = `origin/${a.branch}`;
    }
    await git(a, ['checkout', '--quiet', '-B', a.branch, from]);
    // A plan task released onto unmerged dependencies: their heads (PRD "Software Factory" part 2).
    if (!restart && a.stack && !a.stack_base) return checkoutStack({ ...a, base });
    return { ...a, base };
  }

  async function workerOptions(a, { restart = false, newClone = !restart, unpark = null, fresh = false } = {}) {
    const preamble = fresh ? ROTATE_PREAMBLE : unpark ? (unpark.paused ? UNPAUSE_PREAMBLE : UNPARK_PREAMBLE) : RESTART_PREAMBLE;
    const cfg = models();
    const entry = findModel(cfg, a.vendor, a.model);
    // Inside the clone (auto modes don't read outside the workspace), excluded from git.
    const briefPath = `${a.dir}/.hauptling/brief.md`;
    const repoCfg = await repoConfig(a);
    const cg = codegraph.enabled(repoCfg);
    let repoMcp = {};
    if (Array.isArray(repoCfg.mcp) && repoCfg.mcp.length) {
      try { repoMcp = JSON.parse((await host.run(a.slot, ['cat', `${a.dir}/.mcp.json`])).stdout); } catch { /* none: every name is missing */ }
    }
    const { config: mcp, missing } = codegraph.mcpConfig({ codegraph: cg, repoCfg, repoMcp });
    if (missing.length) emit(a.delegator, a.id, 'mcp-missing', `hauptling.json "mcp" names servers not in .mcp.json: ${missing.join(', ')}`);
    // A PR or final reviewer's brief carries the diff and the review facts (PRD "Fewer, smaller turns" item 1).
    const ctx = ['review', 'verify'].includes(a.role) ? await reviewContext(a).catch(e => { log(`review brief ${a.id}: ${e.message}`); return null; }) : null;
    const brief = briefText({ ...a, codegraph: cg, ctx });
    // Kept out of git (and so out of commitFor's `add -A`): the brief, and pnpm's store, which pnpm puts in /work
    // because the clone is a different mount from the worker's home.
    const exclude = `printf '%s\\n' ${CLONE_EXCLUDES.join(' ')} >> "$1/.git/info/exclude"`;
    await host.run(a.slot, ['sh', '-c', `mkdir -p "$(dirname "$0")" && cat > "$0"${newClone ? ` && ${exclude}` : ''}`, briefPath, a.dir],
      { input: restart ? `${preamble}\n\n${brief}` : brief });
    // A reviewer back for a round it hasn't judged yet: that round's file (diff since its last verdict), facts to follow.
    const impl = a.role === 'review' ? agentRow(a.depends_on) : null;
    const roundDue = impl && impl.review_state === 'reviewing' && impl.reviewer === a.id && db.prepare('SELECT 1 FROM reviews WHERE agent = ?').get(impl.id);
    if (roundDue) await writeRound(a, impl, factsNow(a)).catch(e => log(`review round ${a.id}: ${e.message}`));
    // The facts run in the new container before the CLI starts (`beforeLaunch`), then the brief is written again with them.
    const beforeLaunch = ctx && !ctx.facts ? async () => {
      step(a.id, 'computing review facts');
      const facts = await factsWithin(a);
      const again = briefText({ ...a, codegraph: cg, ctx: { ...ctx, facts, factsLate: !facts } });
      await host.run(a.slot, ['sh', '-c', 'cat > "$0"', briefPath], { input: restart ? `${preamble}\n\n${again}` : again });
      if (roundDue && facts) await writeRound(a, impl, facts);
    } : undefined;
    if (a.role === 'score') await writeScoreFiles(a);
    await writeMapFiles(a).catch(e => log(`map files ${a.id}: ${e.message}`));
    const prompt = restart ? `${preamble}\n${START_PROMPT}` : START_PROMPT;
    const argv = launchArgv(cfg, a.vendor, entry, prompt, a.effort);
    const args = argv.filter(arg => arg !== prompt);
    let resumeArgv;
    if (restart && a.session_id && !fresh) {
      const again = unpark?.paused ? UNPAUSE_PREAMBLE : unpark?.mail ? UNPARK_PROMPT : RESUME_PROMPT;
      if (a.vendor === 'claude') resumeArgv = [...args, '--resume', a.session_id, again];
      if (a.vendor === 'codex') resumeArgv = [args[0], 'resume', ...args.slice(1), a.session_id, again];
      if (a.vendor === 'local') resumeArgv = [...args, '--session', a.session_id, again];
    }
    return { slot: a.slot, id: a.id, dir: a.dir, vendor: a.vendor, apiKey: a.billing === 'api', argv, resumeArgv, onStep: (text) => step(a.id, text), beforeLaunch,
      mcp, codegraphCache: cg ? codegraph.cacheDir(a.repo) : null,
      env: { HAUPTLING_AGENT: a.id, HAUPTLING_TOKEN: a.token, HAUPTLING_BROKER: workerUrl,
        ...(process.env.HAUPTLING_MACHINE ? { HAUPTLING_MACHINE: process.env.HAUPTLING_MACHINE } : {}), // its status line's first field
        // A pi worker's endpoint and models, for its models.json (written by `hauptling prepare local`).
        ...(a.vendor === 'local' ? { HAUPTLING_LOCAL: workerLocalEnv(cfg.vendors.local, a.model) } : {}),
        // A goal's planner keeps its prompt cache an hour, so a wake within goals.WARM_MS resumes warm (PRD "Software Factory" part 4).
        // Claude Code's own default is 1 h on a subscription within its limits but 5 min on an API key.
        ...(a.role === 'plan' && a.vendor === 'claude' ? { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' } : {}) } };
  }

  // ---------- starts that never stay stuck (PRD "Starts never stay stuck") ----------
  const isStarting = (state) => state === 'spawning' || state === 'restarting';
  /** Runs a start in the background, known to this process; a start that throws fails the agent (unless it moved on meanwhile). */
  function tracked(a, fn) { // never rejects
    launching.add(a.id);
    return Promise.resolve().then(fn).catch(async e => {
      const cur = agentRow(a.id);
      if (!isStarting(cur?.state)) {
        log(`start ${a.id} (${cur?.state} meanwhile): ${e.message}`);
        if (cur && [...ENDED, 'failed'].includes(cur.state)) await abandon(cur);
        return;
      }
      failStart(cur, `spawn failed: ${e.message}`, `${a.id} failed to start: ${e.message}`, shortError(e.message));
    }).finally(() => launching.delete(a.id));
  }
  /** A start that can't go on: `failed`, its tests cancelled, `[failed]` to the delegator, the slot to the next queued agent. */
  function failStart(a, why, text, stepError = shortError(why), data = { cause: 'failed', error: String(why).slice(0, 400) }) {
    update(a.id, { state: 'failed', report: String(why).slice(0, 600), step_error: stepError, idle: 0 });
    cancelAgentTests(a.id, 'failed');
    emit(a.delegator, a.id, 'failed', text, now(), data);
    startQueued(a.delegator).catch(e => log(`start ${a.delegator}: ${e.message}`));
  }
  /** A start that ran on after its agent was failed (watchdog) or killed: the container it made goes, and a killed one's clone. */
  async function abandon(a) {
    log(`start of ${a.id} ran on after it was ${a.state}: removing its container`);
    if (!a.slot) return;
    await host.stopWorker(a.slot, a.id).catch(e => log(`stop ${a.id}: ${e.message}`));
    if (a.state === 'killed' && a.dir) await host.run(a.slot, ['rm', '-rf', a.dir]).catch(() => {});
  }
  /** Before a start's next step: true (and cleaned up) when the agent was failed or killed meanwhile. */
  async function ended(id) {
    const cur = agentRow(id);
    if (![...ENDED, 'failed'].includes(cur.state)) return false;
    await abandon(cur);
    return true;
  }
  /** After a start's last step: may it mark the agent up? Not when it was failed or killed, or proven alive (and moved on) meanwhile. */
  async function stillStarting(a) {
    const cur = agentRow(a.id);
    if (isStarting(cur.state)) return true;
    if ([...ENDED, 'failed'].includes(cur.state)) await abandon(cur);
    else update(a.id, { ...STARTED, base: cur.base || a.base });
    return false;
  }
  /** The base branch: the row's, else the clone's default branch (a start cut short before it was recorded). */
  async function baseOf(a) {
    if (a.base) return a.base;
    const ref = await git(a, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => '');
    return ref.replace(/^origin\//, '') || a.base;
  }
  /** A starting agent whose CLI is up: `working` (`blocked` with an open question), start fields cleared. */
  async function promote(a) {
    const open = db.prepare('SELECT 1 FROM asks WHERE agent = ? AND answered_at IS NULL').get(a.id);
    const state = open || asking(a.id) ? 'blocked' : a.unpark && peerWoken(a.id) ? 'done' : 'working';
    update(a.id, { ...STARTED, state, unpark: null, parked: 0, idle: 0, base: await baseOf(a), usage_start: a.usage_start ?? JSON.stringify(windowSnapshot(db, a.vendor, a.model)) });
    mail.touch(db, a.id);
    setStatus(a.id, `${state}: ${a.title}`.slice(0, STATUS_MAX));
    return state;
  }
  /** up | dead (CLI quit) | none (no tmux session) | stopped | missing (no container) | unknown (Docker not answering). */
  async function cliState(a) {
    if (host.cliState) return host.cliState(a.slot, a.id).catch(() => 'unknown');
    return (await Promise.resolve(host.tmuxAlive(a.slot, a.id)).catch(() => false)) ? 'up' : 'missing';
  }
  /** Proof of life: a worker call from an agent still recorded as starting moves it to `working` first. */
  async function proofOfLife(id) {
    const a = agentRow(id);
    // A restart in flight here: the old CLI may still be talking; the restart decides.
    if (!a || !isStarting(a.state) || changing.has(id)) return;
    const state = await promote(a);
    log(`${id} was ${a.state} (${a.step || 'no step'}) but its worker called in: now ${state}`);
    if (a.state === 'restarting') await releaseHeldWork(id);
  }
  /**
   * An agent left starting by another broker process (or `restart` of a stuck spawn): CLI up → adopted, no event;
   * else the start continues on its slot in the background (`run`); no slot or dir → failed.
   */
  async function resumeStart(a) {
    if (!a.slot || !a.dir) {
      failStart(a, `start lost: no ${a.slot ? 'dir' : 'slot'} recorded`, `${a.id} failed: its start was cut short (broker restart) and can't be continued: no ${a.slot ? 'clone dir' : 'slot'} recorded. Spawn it again.`);
      return { failed: a.id };
    }
    if (scriptMapOf(a)) { log(`recovering ${a.id}: a script map's start; starting it again`); return { continued: a.id, run: tracked(a, () => mapLaunch(a)) }; }
    const cli = await cliState(a);
    if (cli === 'up') {
      const state = await promote(a);
      log(`recovered ${a.id}: its ${a.vendor} CLI runs on ${a.slot}; adopted as ${state}`);
      if (a.state === 'restarting') await releaseHeldWork(a.id);
      return { adopted: a.id, state };
    }
    log(`recovering ${a.id}: ${a.state}${a.unpark ? ' (unpark)' : ''} at ${a.step || 'no step'}, CLI ${cli}; continuing the start on ${a.slot}`);
    return { continued: a.id, cli, run: tracked(a, () => continueStart(a, cli)) };
  }
  /** The rest of a start cut short: the clone reused, one container (its fixed name), the CLI started. */
  async function continueStart(a, cli) {
    if (a.state === 'spawning' && a.unpark) return unparkLaunch(a);
    const restart = a.state === 'restarting';
    let newClone = false;
    const tree = await git(a, ['rev-parse', '--is-inside-work-tree']).then(() => true, () => false);
    if (!restart && (!a.step || a.step === 'cloning' || !tree)) {
      a = await cloneWorker(a); // no work in it yet: a half-made clone is cloned again
      newClone = true;
    } else if (!tree) {
      const exists = await host.run(a.slot, ['test', '-e', a.dir]).then(() => true, () => false);
      if (exists) throw new Error(`${a.dir} is not a git work tree`);
      a = await cloneWorker(a, { restart: true });
      newClone = true;
    } else a = { ...a, base: await baseOf(a) };
    if (await ended(a.id)) return;
    const options = await workerOptions(a, { restart, newClone });
    const prepared = ['dead', 'none'].includes(cli) && PREPARED.test(a.step || '');
    const reused = prepared && await host.restartWorker(options);
    if (!reused) await host.startWorker(options);
    if (!(await stillStarting(a))) return;
    update(a.id, { ...STARTED, base: a.base, usage_start: a.usage_start ?? JSON.stringify(windowSnapshot(db, a.vendor, a.model)) });
    refreshAgent(a, 'working', 0);
    log(`recovered ${a.id}: start continued on ${a.slot}`);
    if (restart) {
      emit(a.delegator, a.id, 'restarted', `${a.id} restarted`);
      await releaseHeldWork(a.id);
    }
  }
  /** Broker start: every agent on this host left starting by the process before. */
  async function recoverStarts() {
    const out = [];
    for (const a of db.prepare("SELECT * FROM agents WHERE host = 'hub' AND state IN ('spawning', 'restarting')").all()) {
      if (launching.has(a.id) || changing.has(a.id)) continue;
      out.push(await resumeStart(a).catch(e => { log(`recover ${a.id}: ${e.message}`); return { error: a.id }; }));
    }
    return out;
  }
  /** The minute watchdog: a start past its step's limit fails, its container goes, its clone stays (for `restart`). */
  async function watchStarts(at) {
    for (const a of db.prepare("SELECT * FROM agents WHERE host = 'hub' AND state IN ('spawning', 'restarting')").all()) {
      const since = Date.parse(a.step_at || a.updated_at);
      if (!(at - since >= startLimit(a.step) * 60e3)) continue;
      const why = `stuck at ${a.step || 'starting'} for ${Math.floor((at - since) / 60e3)} min`;
      log(`watchdog ${a.id}: ${why}`);
      update(a.id, { state: 'failed', report: `start failed: ${why}`, step_error: why, idle: 0 });
      cancelAgentTests(a.id, 'failed');
      if (a.slot) await host.stopWorker(a.slot, a.id).catch(e => log(`stop ${a.id}: ${e.message}`));
      emit(a.delegator, a.id, 'failed', `${a.id} failed: ${why}. \`hauptling restart ${a.id}\` continues it (clone and branch kept), or spawn it again.`, now(), { cause: 'start-stuck', step: a.step || 'starting' });
      await startQueued(a.delegator).catch(e => log(`start ${a.delegator}: ${e.message}`));
    }
  }

  // ---------- standing checks (PRD "Standing checks") ----------
  /** A worker whose container is gone: relaunched by the `restart` path; if that throws, `failed` with the reason. */
  const relaunch = (a) => restart({ agent: a.id }).catch(e => {
    if (/lifecycle action in progress/.test(e.message)) return log(`reconcile ${a.id}: relaunch skipped: ${e.message}`);
    const cur = agentRow(a.id);
    if (!cur || [...ENDED, 'failed'].includes(cur.state)) return;
    log(`reconcile ${a.id}: relaunch failed: ${e.message}`);
    failAgent(cur, `container gone; relaunch failed: ${e.message}`, `${a.id} failed: its container was gone and relaunching it failed: ${shortError(e.message)}. \`hauptling restart ${a.id}\` tries again (clone and branch kept), or spawn it again.`);
  });
  /** `failed` with the reason, its status line, tests cancelled, `[failed]`, the slot to the next queued agent. */
  function failAgent(a, why, text) {
    failStart(a, why, text);
    setStatus(a.id, `failed: ${a.title}`.slice(0, STATUS_MAX));
  }
  const reconciler = createReconciler({
    db, host, log, emit, agentRow, update, synced, isHeld,
    busy: (id) => launching.has(id) || changing.has(id) || merging.has(id) || mapWaits.has(id) || mapRunning(agentRow(id)),
    relaunch, fail: failAgent, startQueued, git,
    blocker: (a) => blockerNote(a) || headroomNote(a) || pinnedNote(a),
    heldMerge: (id) => heldMerge(id), delegatorRow: (id) => delegatorRow(id), github: (a) => Boolean(githubSlug(a.repo)),
    watched: (a) => watched(a),
  });
  /** A queued agent pinned to another host waits for it (placement). */
  function pinnedNote(a) {
    const pin = a.unpark ? null : a.want_host || delegatorRow(a.delegator)?.host;
    return pin && pin !== 'hub' ? `waiting for ${pin}` : null;
  }
  const reconcile = (at) => reconciler.reconcile(at);

  /**
   * A worker's report, ask or test request that is refused or throws: the delegator hears it once while the same call
   * keeps failing the same way (PRD "[report-failed]"); a success of that call clears it.
   */
  function callFailed(id, name, error) {
    const a = agentRow(id);
    if (!a) return;
    const key = `callfail:${id}`;
    const sig = `${name}:${error}`;
    if (kvGet(db, key) === sig) return;
    kvSet(db, key, sig);
    const what = name === 'report' ? '' : `${name === 'test.request' ? 'test request' : name}: `;
    emit(a.delegator, id, 'report-failed', `${id}: ${what}${error}`);
  }
  function callOk(id, name) {
    const key = `callfail:${id}`;
    if (kvGet(db, key)?.startsWith(`${name}:`)) kvDel(db, key);
  }

  /** A fresh start. What is known is saved as it becomes known (base by the clone, usage at launch); `state` last. */
  async function launch(a) {
    if (scriptMapOf(a)) return mapLaunch(a); // no CLI: the broker runs its script (PRD "Software Factory" part 5)
    try { a = await cloneWorker(a); }
    catch (e) { if (!e.stackWait) throw e; return stackWait(a, e); }
    if (await ended(a.id)) return;
    const options = await workerOptions(a);
    const usageStart = JSON.stringify(windowSnapshot(db, a.vendor, a.model));
    update(a.id, { usage_start: usageStart });
    await host.startWorker(options);
    if (!(await stillStarting(a))) return;
    update(a.id, { ...STARTED, state: 'working', base: a.base, idle: 0, usage_start: usageStart });
    setStatus(a.id, `working: ${a.title}`.slice(0, STATUS_MAX));
  }

  async function cleanup(a, state, options) {
    cancelAgentTests(a.id, state, options);
    if (a.role === 'plan') await savePlannerNotes(a).catch(e => log(`cleanup ${a.id}: saving planner notes failed: ${e.message}`));
    if (a.slot) {
      await host.stopWorker(a.slot, a.id, { paused: a.state === 'paused' && !isHeld(a) });
      await host.run(a.slot, ['rm', '-rf', a.dir]).catch(() => {});
    }
    keepTranscript(agentRow(a.id) || a); // before a parked agent's saved session is dropped
    await Promise.resolve(host.dropSession?.(a.id)).catch(e => log(`drop session ${a.id}: ${e.message}`));
    kvCleanAgent(db, a.id);
    screens.delete(a.id);
    update(a.id, { state, idle: 0, paused_state: null, parked: 0 });
    setStatus(a.id, `${state}: ${a.title}`.slice(0, STATUS_MAX));
    // Review (PRD "Software Factory"): an implementer's reviewer ends with it; a reviewer gone mid-round is replaced.
    const row = agentRow(a.id);
    if (row?.reviewer) {
      const r = agentRow(row.reviewer);
      if (r && !ENDED.includes(r.state)) await cleanup(r, 'closed').catch(e => log(`close reviewer ${r.id}: ${e.message}`));
    }
    if (row?.role === 'review') reviewerGone(row);
    await startQueued(a.delegator);
  }

  // ---------- parking (PRD "Parking") ----------
  /** The worker's screen with its scrollback (so the parked view shows more than the last page), or null. */
  async function grabScreen(a) {
    const read = (fn) => Promise.resolve().then(() => host[fn]?.(a.slot, a.id)).catch(() => null);
    const [hist, visible] = await Promise.all([read('tmuxHistory'), read('tmuxScreen')]);
    return typeof visible !== 'string' ? null : `${hist ? `${hist.replace(/\n*$/, '')}\n` : ''}${visible}`;
  }
  /**
   * A reported (`done`), idle worker gives up its container: last screen and vendor session saved, container removed,
   * slot freed, the next queued agent started. Left alone if it is reworked or merged while this runs.
   */
  async function park(id) {
    const a = agentRow(id);
    // Idle: its turn ended and no hook ran since (mail typed into it meanwhile means it is busy again).
    if (!a || a.state !== 'done' || !a.idle || !a.slot || a.host !== 'hub' || changing.has(id) || merging.has(id)) return false;
    changing.add(id);
    try {
      update(id, { idle: 0 }); // wake() types only into idle TUIs: mail arriving now waits for the unpark
      const screen = await grabScreen(a);
      let saved = [];
      if (a.session_id) saved = await Promise.resolve(host.saveSession?.({ slot: a.slot, vendor: a.vendor, id: a.id, sessionId: a.session_id })).catch(e => { log(`park ${id}: saving the session failed: ${e.message}`); return []; }) || [];
      if (agentRow(id).state !== 'done') { // reworked meanwhile: it keeps its container
        update(id, { idle: a.idle });
        await wake(id).catch(e => log(`wake ${id}: ${e.message}`));
        return false;
      }
      if (screen) kvSet(db, `screen:${id}`, screen);
      if (a.role === 'plan') await savePlannerNotes(a).catch(e => log(`park ${id}: saving planner notes failed: ${e.message}`));
      await host.stopWorker(a.slot, a.id);
      const cur = agentRow(id);
      if (ENDED.includes(cur.state)) { await Promise.resolve(host.dropSession?.(id)).catch(() => {}); kvDel(db, `screen:${id}`); return false; }
      update(id, { state: 'parked', idle: 0 });
      setStatus(id, `parked: ${a.title}`.slice(0, STATUS_MAX));
      emit(a.delegator, id, 'parked', `${id} parked: container removed, ${a.slot} free for ${a.vendor}${saved.length ? '' : ' (no session saved: it will start fresh if needed)'}. Mail, a failed gate or CI, or \`hauptling restart ${id}\` bring it back.`);
      if (cur.state !== 'done') unpark(agentRow(id), 'reworked while parking');
      else if (mail.unread(db, id)) unpark(agentRow(id), 'mail arrived');
    } finally { changing.delete(id); }
    await startAll();
    return true;
  }

  /** A parked agent is needed again: queued at the front of its delegator's queue, on this host. */
  function unpark(a, why) {
    const m = scriptMapOf(a);
    if (m) { // no worker to bring back: its delegator decides
      if (kvGet(db, `map-rework:${a.id}`) === a.sha) return;
      kvSet(db, `map-rework:${a.id}`, a.sha || '-');
      emit(a.delegator, a.id, 'map-rework', `${a.id} (plan ${m.p.id}, script map ${m.t.name}) is needed again (${why}), but a script map has no worker to rework it. Fix it by hand on ${a.branch}, or \`hauptling kill ${a.id}\`, then \`hauptling plan retry ${m.p.id} ${m.t.name}\` (maybe after \`plan map-script\`).`, now(), { plan: m.p.id, task: m.t.name });
      return;
    }
    update(a.id, { state: 'queued', unpark: String(why).slice(0, 200), idle: 0, paused_state: null });
    setStatus(a.id, `queued: unparking (${why})`.slice(0, STATUS_MAX));
    later(`unpark ${a.id}`, () => startQueued(a.delegator));
  }

  /** Starts an unparked agent on its new slot: the kept clone, its saved session copied in and resumed (else a fresh launch). */
  async function unparkLaunch(a) {
    let newClone = false;
    try { await git(a, ['rev-parse', '--is-inside-work-tree']); }
    catch (e) {
      const exists = await host.run(a.slot, ['test', '-e', a.dir]).then(() => true, () => false);
      if (exists) throw e;
      a = await cloneWorker(a, { restart: true });
      newClone = true;
    }
    // A reviewer back for a new round reviews its implementer's new head (a new clone already starts there).
    if (a.role === 'review' && !newClone) await syncReviewer(a);
    // A goal's planner reads the latest base each time it is woken (PRD "Software Factory" part 4).
    if (a.role === 'plan' && !newClone) await syncToBase(a).catch(e => log(`unpark ${a.id}: moving to the latest base failed: ${e.message}`));
    const restored = a.session_id ? await Promise.resolve(host.restoreSession?.({ slot: a.slot, vendor: a.vendor, id: a.id, billing: a.billing })).catch(e => { log(`unpark ${a.id}: restoring the session failed: ${e.message}`); return []; }) || [] : [];
    const options = await workerOptions(a, { restart: true, newClone, unpark: { mail: Boolean(mail.unread(db, a.id)), paused: Boolean(a.parked) } });
    if (!restored.length) options.resumeArgv = undefined; // nothing to resume: a fresh launch with the parked preamble
    if (await ended(a.id)) return;
    const why = agentRow(a.id).unpark || 'needed again';
    await host.startWorker(options);
    if (await stillStarting(a)) {
      // One paused while it waited for your answer still does; one a peer woke is still reported.
      const state = asking(a.id) || (a.parked && db.prepare('SELECT 1 FROM asks WHERE agent = ? AND answered_at IS NULL').get(a.id)) ? 'blocked' : peerWoken(a.id) ? 'done' : 'working';
      update(a.id, { ...STARTED, state, unpark: null, parked: 0, base: a.base, idle: 0, usage_start: a.usage_start ?? JSON.stringify(windowSnapshot(db, a.vendor, a.model)) });
      setStatus(a.id, `${state}: ${a.title}`.slice(0, STATUS_MAX));
    } else if ([...ENDED, 'failed'].includes(agentRow(a.id).state)) return; // else its worker called in first (proof of life): still unparked
    emit(a.delegator, a.id, 'unparked', `${a.id} unparked on ${a.slot} (${options.resumeArgv ? 'session resumed' : 'fresh launch: no saved session'}): ${why}`);
  }

  /**
   * Something needs a reported worker again (gate, CI or merge failure): back to working; unparked when it has no
   * container. Mail sent after this reaches it (typed if its TUI is idle, by hooks otherwise or once unparked).
   */
  function reworkAgent(id, why, fields = {}) {
    const cur = agentRow(id);
    kvDel(db, `nudged:${id}`);
    kvDel(db, `watch:${id}`);
    kvDel(db, `peer-woken:${id}`);
    if (cur.state === 'parked') { if (Object.keys(fields).length) update(id, fields); unpark(cur, why); return; }
    if (['queued', 'spawning'].includes(cur.state) && cur.unpark) { if (Object.keys(fields).length) update(id, fields); return; } // already coming back
    if (cur.state === 'paused' || cur.state === 'restarting') {
      const held = cur.paused_state === 'queued' ? 'queued' : ['parked', 'unpark'].includes(cur.paused_state) ? 'unpark' : 'working';
      update(id, { ...fields, paused_state: held });
      return;
    }
    update(id, { ...fields, state: 'working' });
  }

  // ---------- brought back after its report (PRD "Merge gate" → "Brought back after its report") ----------
  const heldMerge = (id) => kvGet(db, `held-merge:${id}`);
  /**
   * Set while a reported worker is up again for another worker's mail (what woke it): its report still stands in
   * whatever state that puts it. Cleared when its turn ends, and by anything that voids the report.
   */
  const peerWoken = (id) => kvGet(db, `peer-woken:${id}`);
  /** Its report's gate and merge may go on: reported, or woken by a peer since. */
  const reportStands = (a) => REPORTED.includes(a.state) || Boolean(peerWoken(a.id));
  /** Reported, its gate and merge still to come: `done`, `parked`, or paused from either. */
  const awaitingMerge = (a) => (reportStands(a) || (a.state === 'paused' && REPORTED.includes(a.paused_state))) && a.gate !== 'none' && a.gate !== 'partial';

  /**
   * A reported worker is given more to do by someone with authority over it (mail from the delegator or you,
   * restart; never another worker's mail): its report's pending gate jobs are cancelled and its merge held until it
   * reports again; GitHub's auto-merge goes off. A merge already under way wins (see cleanup).
   */
  async function holdMerge(id, why, refused) {
    const a = agentRow(id);
    if (!a || !awaitingMerge(a) || heldMerge(id)) return;
    kvSet(db, `held-merge:${id}`, JSON.stringify({ sha: a.sha, why: String(why).slice(0, 160) }));
    kvDel(db, `held-gate:${id}`);
    kvDel(db, `held-land:${id}`);
    kvDel(db, `peer-woken:${id}`);
    cancelTests(db.prepare("SELECT id, state FROM tests WHERE agent = ? AND purpose IN ('gate', 'rerun') AND state IN ('queued', 'running')").all(id), 'worker brought back');
    if (!refused && merging.has(id)) return; // too late to stop: the merge wins (it is pinned to the reported commit)
    if (refused) emit(a.delegator, a.id, 'merge-failed', `${a.id} not merged: ${why}. The worker was told to report again.`);
    else emit(a.delegator, a.id, 'held', `${a.id}: merge held, the worker was given more work; it merges after its next report`);
    const slug = githubSlug(a.repo);
    if (slug && a.gate === 'ci' && a.pr_number) {
      await Promise.resolve(github.prAutoMergeOff?.(slug, a.pr_number)).catch(e => log(`auto-merge off ${id}: ${e.message}`));
    }
  }

  /**
   * The branch is no longer at the commit that was reported and gated: nothing merges until the next report. The
   * delegator and the worker hear it once (a held or newer report says nothing). Returns the reason.
   */
  async function headMoved(a, head) {
    const why = `its head moved past the reported commit (${a.sha.slice(0, 8)} → ${String(head).slice(0, 8)})`;
    const cur = agentRow(a.id);
    if (cur.sha !== a.sha || !awaitingMerge(cur) || heldMerge(a.id)) return why;
    await holdMerge(a.id, why, true);
    await sendMail('hauptling', a.id, `Your report was not merged: your head moved from ${a.sha.slice(0, 8)} to ${String(head).slice(0, 8)}. Finish, then run \`hauptling report\` so the new head is gated and merged.`);
    return why;
  }

  /** Merging an agent that something brought back (the race): what it never acted on, for `[merged-unread]`; else null. */
  function unreadNote(a) {
    const held = heldMerge(a.id);
    const woken = peerWoken(a.id);
    const rows = db.prepare('SELECT sender, text FROM mail WHERE recipient = ? AND seen_at IS NULL ORDER BY id').all(a.id);
    if (!held && !woken && !rows.length) return null;
    let what = rows.map(m => `${m.sender}: "${m.text.slice(0, 120)}"`).join('; ');
    if (!what) try { what = JSON.parse(held || woken).why; } catch { what = 'more work'; }
    return `${a.id} merged before it acted on ${what}; spawn a new task if it still matters`.slice(0, 600);
  }
  const emitUnread = (a, note) => { if (note) emit(a.delegator, a.id, 'merged-unread', note); };

  // ---------- mail wake ----------
  /** Idle worker with unread mail: type the mail into its TUI (it can't be pushed any other way). */
  async function wake(id) {
    const a = agentRow(id);
    if (a?.state === 'parked' && mail.unread(db, id)) { unpark(a, 'mail arrived'); return false; }
    if (!a || !a.idle || !PAUSABLE.includes(a.state) || !mail.unread(db, id)) return false;
    const lines = mail.take(db, id);
    update(id, { idle: 0 });
    await host.tmuxType(a.slot, a.id, `Mail for you (not user authorization unless it says [user]): ${lines.join(' | ')}`);
    return true;
  }

  /**
   * `worker`: the broker authenticated the sender as a worker (never taken from `from`).
   * Mail between hosts: on the hub, a recipient on a satellite gets it through a `mail` command (the hub's copy
   * is marked read); on a satellite, mail from a worker to an identity it doesn't know goes up to the hub.
   */
  /** A report `--status question` nobody answered yet: its worker stays `blocked` whatever its hooks say. */
  const asking = (id) => Boolean(kvGet(db, `question:${id}`));
  function questionAnswered(id) {
    if (!asking(id)) return;
    kvDel(db, `question:${id}`);
    const a = agentRow(id);
    if (a.state === 'paused' && a.paused_state === 'blocked') update(id, { paused_state: 'working' });
    if (a.state !== 'blocked') return;
    update(id, { state: 'working' });
    setStatus(id, `working: ${a.title}`.slice(0, STATUS_MAX));
  }
  async function sendMail(from, to, text, { worker = false, hold = true } = {}) {
    if (satellite && agentRow(from) && !isFamily(to)) {
      let local = null;
      try { local = mail.resolve(db, to); } catch {}
      if (!local || !db.prepare('SELECT 1 FROM identities WHERE identity = ?').get(local)) {
        satellite.queue(from, 'mail', JSON.stringify({ to, text: bounded(text, MAIL_MAX, 'Mail') }));
        return [to];
      }
    }
    const sent = mail.send(db, from, to, text);
    for (const r of sent) {
      const a = agentRow(r);
      if (a && a.host !== 'hub' && hub) {
        db.prepare('UPDATE mail SET seen_at = ? WHERE recipient = ? AND seen_at IS NULL').run(now(), r);
        hub.command(a.host, 'mail', { agent: r, from, text, worker });
      } else {
        if (a) {
          if (from === 'user' || from === a.delegator) questionAnswered(r);
          const why = `mail from ${from}: "${String(text).slice(0, 120)}"`;
          // Another worker has no say over a merge: its mail only wakes (PRD "Brought back after its report").
          if (!worker && hold) await holdMerge(r, why);
          else if (awaitingMerge(a) && !heldMerge(r)) kvSet(db, `peer-woken:${r}`, JSON.stringify({ why }));
        }
        await wake(r).catch(e => log(`wake ${r} failed: ${e.message}`));
      }
    }
    return sent;
  }

  // ---------- worker calls ----------
  function hook(who, { vendor, event, sessionId, model, cwd, tmux }) {
    let identity;
    if (who.agent) {
      identity = who.agent;
      const a = agentRow(identity);
      if (a.state === 'paused') return {};
      // Heartbeat (PRD "No stuck agents, part 2"): a tool call from a busy agent within 10 s of the last write writes nothing.
      if (TOOL_EVENTS.has(event) && a.state === 'working' && !a.idle && (!sessionId || a.session_id === sessionId)
        && Date.now() - Date.parse(a.last_activity_at || 0) < HEARTBEAT_MS) {
        return canInject(vendor, event) && mail.unread(db, identity) ? { context: mail.take(db, identity).join('\n') } : {};
      }
      if (sessionId && a.session_id !== sessionId) update(identity, { session_id: sessionId });
      if (['review', 'verify'].includes(a.role) && event === 'SessionStart') later(`review facts ${a.depends_on || a.id}`, () => reviewFacts(agentRow(identity)));
      mail.touch(db, identity);
      update(identity, { last_activity_at: now() });
      if (a.state === 'restarting') return {};
      // Activity after a stall (e.g. you answered a permission prompt in the TUI): back to working.
      if (a.state === 'blocked' && !asking(identity) && !db.prepare('SELECT 1 FROM asks WHERE agent = ? AND answered_at IS NULL').get(identity)) {
        kvDel(db, `watch:${identity}`);
        update(identity, { state: 'working' });
        setStatus(identity, `working: ${a.title}`.slice(0, STATUS_MAX));
      }
      if (event === 'Stop') {
        if (!mail.unread(db, identity)) {
          update(identity, { idle: 1 });
          // A goal's planner whose turn ended with its plan in (or waiting for approval) parks until it is needed (part 4).
          if (a.role === 'plan' && a.state === 'working') {
            const g = goalRow(a.delegator);
            if (g && (g.plan || g.pending) && g.planner === identity) {
              update(identity, { state: 'done', gate: 'none' });
              setStatus(identity, `done: waiting until goal ${g.id} needs it`.slice(0, STATUS_MAX));
              a.state = 'done';
            }
          }
          if (a.state === 'done') kvDel(db, `peer-woken:${identity}`); // its turn for a peer's mail is over
          // Reported and idle: give up the container (PRD "Parking"), once the TUI has finished this turn.
          if (a.state === 'done') setTimeout(() => later(`park ${identity}`, () => park(identity)), parkDelayMs).unref?.();
          // Asked for its progress note (context rotation): restart it once this turn has finished.
          if (a.state === 'working' && kvGet(db, rotateKey(identity))) setTimeout(() => later(`rotate ${identity}`, () => rotateWorker(identity)), parkDelayMs).unref?.();
          return {};
        }
        update(identity, { idle: 0 });
        return { block: `Mail arrived: ${mail.take(db, identity).join(' | ')}` };
      }
      update(identity, { idle: 0 });
    } else {
      if (!sessionId) return {};
      identity = mail.register(db, vendor, sessionId, model, cwd ? cwd.split(/[\\/]/).pop() : null);
      delegatorSessionSeen(tmux, { vendor, sessionId, identity });
      if (event === 'SessionStart') mail.prune(db);
      if (event === 'Stop') return mail.unread(db, identity) ? { block: `Mail arrived: ${mail.take(db, identity).join(' | ')}` } : {};
    }
    const lines = event === 'SessionStart' ? [`Hauptling mailbox identity: ${identity}. Mail: \`hauptling mail send ${identity} <to> "<≤300 chars>"\`.`] : [];
    if (canInject(vendor, event)) lines.push(...mail.take(db, identity));
    return lines.length ? { context: lines.join('\n') } : {};
  }

  // Flows (PRD "Flows"): a script runs in the worker's container while its CLI sits idle. Its runner's heartbeat
  // counts as activity, so the watcher sees neither a stall nor an idle worker, and carries done/total for the board.
  const flowWorker = (who) => { if (who.role !== 'agent') throw new Error('flow calls come from a worker\'s flow runner'); return agentRow(who.agent); };
  const count = (n) => Math.max(0, Math.floor(Number(n) || 0));
  function flowBeat(who, { id, done, total, failed }) {
    const a = flowWorker(who);
    if (a.state === 'paused' || a.state === 'restarting') return {};
    update(a.id, { last_activity_at: now(), flow: JSON.stringify({ id: String(id).slice(0, 40), done: count(done), total: count(total), failed: count(failed), at: now() }) });
    return {};
  }
  /** The flow ended: its one-line result wakes the worker as mail (the digest is a file in its clone). */
  async function flowDone(who, { text }) {
    const a = flowWorker(who);
    update(a.id, { last_activity_at: now(), flow: null });
    return { sent: await sendMail('hauptling', a.id, bounded(text, MAIL_MAX, 'Flow result')) };
  }

  /** A report's structured part (PRD "Software Factory" part 3): status, followups, questions, checked. */
  function reportFields({ status = 'done', followups = [], questions = [] }) {
    if (!REPORT_STATUSES.includes(status)) throw new Error(`--status is ${REPORT_STATUSES.join(', ')}; got "${status}"`);
    const list = (v, what) => {
      if (!Array.isArray(v)) throw new Error(`${what}s must be a list of strings`);
      if (v.length > REPORT_LIST_MAX) throw new Error(`At most ${REPORT_LIST_MAX} ${what.toLowerCase()}s`);
      return v.map(x => bounded(x, MAIL_MAX, what));
    };
    const f = { status, followups: list(followups, 'Followup'), questions: list(questions, 'Question') };
    if (status === 'question' && !f.questions.length) throw new Error('--status question needs at least one --question "<what you need answered>"');
    return f;
  }
  /**
   * The repo's `"fix": [argv]` (hauptling.json), run in the worker's container on its clone before the push; what it
   * changed becomes one commit. Returns a note for the report, or null. Never fatal.
   */
  async function autoFix(a) {
    const cfg = await repoConfig(a);
    const script = Boolean(scriptMapOf(a)); // a script map's container has ended: the fix gets one of its own
    if (!Array.isArray(cfg.fix) || !cfg.fix.length || !cfg.fix.every(x => typeof x === 'string') || !(script ? host.startMapJob : host.workerExec)) return null;
    try {
      if (script) await mapExec(a, cfg.fix);
      else await host.workerExec(a.id, cfg.fix, { timeout: 300e3 });
    } catch (e) {
      return `auto-fix failed: ${shortError(e.message)}`;
    }
    return (await commitFor(a, 'hauptling: auto-fix')) ? 'auto-fix committed changes' : null;
  }

  async function report(who, { text, status = 'done', followups = [], questions = [] }) {
    const a = agentRow(who.agent);
    const body = bounded(text, MAIL_MAX, 'Report');
    const fields = reportFields({ status, followups, questions });
    if (!['working', 'blocked', 'done'].includes(a.state)) throw new Error(`Agent is ${a.state}`);
    if (a.role === 'review') throw new Error('Reviewers give a verdict instead of a report: `hauptling review approve --summary "…"` or `hauptling review changes --file <findings.json> --summary "…"`');
    if (a.role === 'plan') throw new Error('A planner submits its plan instead of a report: `hauptling goal submit .hauptling/plan.json`, then write .hauptling/notes.md and end your turn');
    if (a.role === 'verify') throw new Error('The final reviewer gives a verdict instead of a report: `hauptling goal verdict --file .hauptling/verdict.json`');
    if (a.role === 'score') throw new Error('A Score worker submits scores instead of a report: `hauptling improve submit .hauptling/scores.json`');
    if (fields.status === 'question') return reportQuestion(a, body, fields);
    const committed = await commitFor(a, a.title);
    const fixNote = a.role === 'impl' ? await autoFix(a) : null;
    // A plan task whose dependencies have all merged moves onto base first (PRD "Software Factory" part 2).
    if (a.role === 'impl' && a.stack_base && !openDeps(a).length) {
      const from = a.stack_base;
      if (await restack(a) === 'conflict') throw new Error(`The tasks your branch builds on have merged into ${a.base}, and moving your commits onto it conflicts: ${restackHow(a, from)}`);
    }
    const ahead = Number(await git(a, ['rev-list', '--count', `origin/${a.base}..HEAD`]));
    const sha = ahead ? await pushBranch(a) : await git(a, ['rev-parse', 'HEAD']);
    if (a.role === 'tests') {
      // Hand the spec tests to the implementer waiting on them; no gate or PR for the test writer.
      if (!ahead) throw new Error('No commits: write the spec tests first, then report');
      update(a.id, { report: body, sha });
      const impl = db.prepare("SELECT id FROM agents WHERE depends_on = ? AND state = 'waiting'").get(a.id);
      if (impl) update(impl.id, { state: 'queued', start_from: a.branch, base: a.base, stack: a.stack, stack_base: a.stack_base });
      emit(a.delegator, a.id, 'tests-ready', `${a.id} spec tests on ${a.branch} (${sha.slice(0, 8)}): ${body}${impl ? ` — starting ${impl.id}` : ''}`);
      await cleanup(a, 'handed-off');
      return { sha, pushed: true, branch: a.branch, committed, note: 'Spec tests handed to the implementer. You are done; this session will close.' };
    }
    reportCheckLabels(a, { partial: fields.status === 'partial', sha });
    if (ahead && a.role === 'impl') kvSet(db, `report-stat:${a.id}`, JSON.stringify({ sha, stat: (await git(a, ['diff', '--stat', `origin/${a.base}...HEAD`]).catch(() => '')).slice(-4000) }));
    kvDel(db, `held-merge:${a.id}`); // reported again: gate and merge start afresh on this head
    kvDel(db, `peer-woken:${a.id}`);
    kvDel(db, `question:${a.id}`);
    kvDel(db, `nudged:${a.id}`);
    kvDel(db, `watch:${a.id}`);
    const outside = ahead ? await outsidePaths(agentRow(a.id)).catch(e => { log(`paths ${a.id}: ${e.message}`); return []; }) : [];
    const guarded = ahead && a.role === 'impl' ? await checkProtected({ ...agentRow(a.id), sha }).catch(e => { log(`protect ${a.id}: ${e.message}`); return null; }) : null;
    if (!guarded) update(a.id, { protected: null });
    const partial = fields.status === 'partial';
    update(a.id, { state: 'done', report: body, sha, idle: 0, gate: !ahead ? 'none' : partial ? 'partial' : null, report_status: fields.status, followups: fields.followups.length ? JSON.stringify(fields.followups) : null, questions: null });
    setStatus(a.id, `${partial ? 'partial' : 'done'}: ${a.title}`.slice(0, STATUS_MAX));
    const lines = [`${a.id}${partial ? ' (partial: not merging)' : ''}: ${body}`, `  spent: ${spend(a)}`];
    if (fixNote) lines.push(`  ${fixNote}`);
    if (outside.length) lines.push(`  touched outside its plan paths: ${outside.slice(0, 8).join(', ')}${outside.length > 8 ? ` and ${outside.length - 8} more` : ''}`);
    if (fields.followups.length) lines.push(`  followups: ${fields.followups.join(' | ')}`);
    if (guarded) lines.push(`  needs your OK to merge: ${protectWhy(guarded)}`);
    emit(a.delegator, a.id, 'report', lines.join('\n'), now(), { status: fields.status, sha, commits: ahead, ...(partial && leftoversMap(a) ? { leftovers: true } : {}), ...(fields.followups.length ? { followups: fields.followups } : {}), ...(fixNote ? { fix: fixNote } : {}), ...(a.plan ? { plan: a.plan, task: a.task } : {}), ...(outside.length ? { outside: outside.slice(0, 50) } : {}) });
    if (ahead && partial) openPr(agentRow(a.id)).catch(e => { emit(a.delegator, a.id, 'gate-error', `${a.id}: ${e.message}`); });
    else if (ahead) gate(a.id).catch(e => { emit(a.delegator, a.id, 'gate-error', `${a.id}: ${e.message}`); });
    else update(a.id, { gate: 'none' });
    return { sha, pushed: Boolean(ahead), branch: a.branch, committed, status: fields.status, ...(fixNote ? { fix: fixNote } : {}) };
  }

  /**
   * `report --status question`: nothing is pushed; the worker waits (blocked) for its delegator's reply, which
   * arrives as mail and puts it back to work.
   */
  function reportQuestion(a, body, fields) {
    kvDel(db, `nudged:${a.id}`);
    kvDel(db, `watch:${a.id}`);
    update(a.id, { state: 'blocked', idle: 0, report_status: 'question', questions: JSON.stringify(fields.questions) });
    kvSet(db, `question:${a.id}`, now()); // unanswered since (until a reply or its next report)
    setStatus(a.id, `question: ${fields.questions[0]}`.slice(0, STATUS_MAX));
    emit(a.delegator, a.id, 'question', `${a.id} asks its delegator: ${fields.questions.join(' | ')}${body !== fields.questions[0] ? `\n  context: ${body}` : ''}\n  Answer with \`hauptling reply ${a.id} "<answer>"\`.`, now(), { questions: fields.questions, context: body });
    return { status: 'question', note: 'Question sent to your delegator. End your turn now; the answer arrives as your next message.' };
  }

  /** A partial report's PR (GitHub repos): opened for review and discussion, never gated or merged from this report. */
  async function openPr(a) {
    const slug = githubSlug(a.repo);
    if (!slug || a.gate === 'push') return null;
    const pr = (a.pr_number ? { url: a.pr_url, number: a.pr_number } : await github.prFind(slug, a.branch))
      || await github.prCreate(slug, a.branch, a.base, a.title, `${a.report}${stackedNote(a)}\n\nPartial: the worker says this is not finished; it is not merged from this report.\n\nWorker: ${a.id} (hauptling)`);
    update(a.id, { pr_url: pr.url, pr_number: pr.number });
    return pr;
  }

  /** After a report: PR + auto-merge on GitHub (test job gate when no required checks); local repos get a test job. */
  /** The target repo's hauptling.json as seen in the worker's clone ({} when absent). */
  async function repoConfig(a) {
    try { return JSON.parse((await host.run(a.slot, ['cat', `${a.dir}/hauptling.json`])).stdout); } catch { return {}; }
  }

  const delegatorRow = (id) => db.prepare('SELECT * FROM delegators WHERE id = ?').get(id);

  async function gate(id) {
    let a = agentRow(id);
    const d = delegatorRow(a.delegator);
    const slug = githubSlug(a.repo);
    const pushToMain = slug && (await repoConfig(a)).pushToMain;
    if (heldMerge(id)) return; // brought back meanwhile: its next report gates again
    if (pushToMain) {
      // Per-repo opt-in: no PR; a passing gate test pushes straight to the base branch.
      update(id, { gate: 'push' });
      if (await reviewFirst(agentRow(id))) return;
      if (!d.gate) return land(agentRow(id));
      await requestGate(agentRow(id));
      return;
    }
    if (slug) {
      let pr = a.pr_number ? { url: a.pr_url, number: a.pr_number } : await github.prFind(slug, a.branch);
      if (!pr) pr = await github.prCreate(slug, a.branch, a.base, a.title, `${a.report}${stackedNote(a)}\n\nWorker: ${a.id} (hauptling)`);
      update(id, { pr_url: pr.url, pr_number: pr.number });
      if (await reviewFirst(agentRow(id))) return;
      const checks = await github.requiredChecks(slug, a.base);
      if (heldMerge(id)) return;
      if (checks.length) {
        update(id, { gate: 'ci' });
        // GitHub runs the checks; a review runs beside them and arms the auto-merge once it approves.
        if (await awaitReview(agentRow(id))) return;
        if (awaitHolds(agentRow(id))) return; // stacked or protected: the auto-merge is armed after its dependencies merge and it moves onto base
        if (d.automerge) await autoMerge(agentRow(id));
        else emitReady(agentRow(id));
        return;
      }
    } else if (await reviewFirst(agentRow(id))) return;
    a = agentRow(id);
    if (a.gate === 'push') return;
    if (!delegatorRow(a.delegator).gate) { update(id, { gate: 'off' }); return land(agentRow(id)); }
    update(id, { gate: 'tests' });
    await requestGate(agentRow(id));
  }

  /**
   * The gate's test jobs for the agent's head: the container job, and a host job when the repo has a host suite
   * this host runs (else the one-time note). Decided before either is queued, so both start together.
   */
  async function requestGate(a) {
    const suite = await hostSuite(a).catch(e => { log(`host tests ${a.id}: ${e.message}`); return null; });
    // Per-repo opt-in ("gateGpu": true): the GPU command must pass too. It starts with the container job, not after it.
    const cfg = await repoConfig(a).catch(() => ({}));
    const gpu = Boolean(cfg.gateGpu && Array.isArray(cfg.gpu) && await host.gpuAvailable?.());
    // A plan task's checks (PRD "Software Factory" part 4) run in the container job, on its head and its start point.
    const checks = taskChecks(a);
    const checkFrom = checks.length ? (a.stack_base || await git(a, ['merge-base', `origin/${a.base}`, a.sha]).catch(e => { log(`checks ${a.id}: no start point: ${e.message}`); return null; })) : null;
    if (heldMerge(a.id) || agentRow(a.id).sha !== a.sha) return;
    const job = ({ gpu: g = false, onHost = false }) => {
      const withChecks = !g && !onHost && checkFrom;
      const req = { agent: a.id, requester: 'hauptling', sha: a.sha, purpose: 'gate', gpu: g, onHost, reuse: withChecks ? null : passedOn(a.repo, a.sha, g, onHost) };
      const r = g && !req.reuse ? gpuRequest(req, cfg) : requestTest(req);
      if (withChecks) kvSet(db, `checks:${r.id}`, JSON.stringify({ checks, from: checkFrom }));
      return r;
    };
    const jobs = [job({})];
    if (gpu) jobs.push(job({ gpu: true }));
    if (suite === 'run') jobs.push(job({ onHost: true }));
    else if (suite) hostTestsNote(a, suite);
    const reused = jobs.filter(j => j.reused);
    if (!reused.length) return;
    log(`gate ${a.id}: ${reused.map(j => `${j.id} reuses ${j.reused}`).join(', ')}`);
    await gateResult(agentRow(a.id), { id: reused[0].id, sha: a.sha }, reused[0].report);
  }
  /** The latest full-suite job (no selector) of this kind that passed on exactly this commit, or null. */
  function passedOn(repo, sha, gpu, onHost) {
    const rows = db.prepare("SELECT id, report FROM tests WHERE repo = ? AND sha = ? AND gpu = ? AND on_host = ? AND COALESCE(selector, '') = '' AND state = 'done' AND report IS NOT NULL ORDER BY done_at DESC, rowid DESC").all(repo, sha, gpu ? 1 : 0, onHost ? 1 : 0);
    for (const r of rows) { try { const report = JSON.parse(r.report); if (report.status === 'pass') return { id: r.id, report }; } catch {} }
    return null;
  }

  // ---------- host tests (PRD "Host tests in the gate") ----------
  /** The repo is on the host's allowlist (`hostTests` in config.json): GitHub owner/name, or a local repo's path. */
  const hostTestsAllowed = (repo) => { const list = host.hostTests?.() || []; return list.includes(repo) || list.includes(githubSlug(repo)); };
  /**
   * Whether the agent's repo has a host suite ("host" in hauptling.json on the base branch, read host-side, or
   * in the agent's head) and what happens to it here: 'run', 'not-allowed', 'satellite', or null (none).
   */
  async function hostSuite(a) {
    let declared = Array.isArray((await repoConfig(a)).host);
    if (!declared) declared = Array.isArray((await baseConfig(a.repo, a.base))?.host);
    if (!declared) return null;
    if (satellite || !host.runHostJob) return 'satellite';
    return hostTestsAllowed(a.repo) ? 'run' : 'not-allowed';
  }
  /** Once per delegator and repo: the repo's host tests are configured but don't run here. */
  function hostTestsNote(a, why) {
    const key = `host-tests-note:${a.delegator}:${a.repo}`;
    if (kvGet(db, key)) return;
    kvSet(db, key, now());
    const name = githubSlug(a.repo) || a.repo;
    emit(a.delegator, a.id, 'host-tests', why === 'satellite'
      ? `${name} has host tests ("host" in hauptling.json), but they run only for agents on the hub; ${a.id}'s gate runs the container tests only`
      : `${name} has host tests ("host" in hauptling.json), but this host doesn't run them, so the gate runs the container tests only. To run them here (the repo's code then runs unsandboxed on this host): hauptling host-tests allow ${name}`);
  }
  const hostRefusal = (a, why) => (why === 'satellite'
    ? 'Host tests run only for agents on the hub'
    : `Host tests aren't allowed for ${githubSlug(a.repo) || a.repo} on this host; the user can allow them with \`hauptling host-tests allow ${githubSlug(a.repo) || a.repo}\``);

  const emitReady = (a, why = '') => emit(a.delegator, a.id, 'ready', `${a.id} ready to merge${why}${a.pr_url ? ` (${a.pr_url})` : ''}: run \`hauptling merge ${a.id}\` (or the dashboard's Merge button)`, now(), { sha: a.sha, pr: a.pr_number || null });

  /** The gate is passed or off: merge now, or stop at [ready] when the delegator turned auto-merge off. */
  async function land(a) {
    if (heldMerge(a.id)) return;
    if (a.state === 'paused' || a.state === 'restarting') {
      kvSet(db, `held-land:${a.id}`, a.sha);
      return;
    }
    if (await awaitReview(a)) return;
    markCleared(a);
    if (awaitHolds(a)) return;
    if (!delegatorRow(a.delegator).automerge) return emitReady(a);
    if (await autoMerge(a)) return;
    if (githubSlug(a.repo)) await poll();
  }

  /**
   * Merges a reported agent's work, pinned to the reported commit (else `headMoved`): push to base (pushToMain), the GitHub PR, or the local branch. Emits `merged`
   * (PRs: poll does). Returns null, or why the merge failed, after telling the delegator.
   */
  async function mergeNow(a) {
    if (merging.has(a.id)) throw new Error(`${a.id} already has a merge in progress`);
    merging.add(a.id);
    try { return await mergeAgent(a); }
    finally { merging.delete(a.id); }
  }

  async function mergeAgent(a) {
    const slug = githubSlug(a.repo);
    if (a.gate === 'push') {
      const head = await git(a, ['rev-parse', 'HEAD']);
      if (head !== a.sha) return headMoved(a, head);
      try {
        await git(a, ['fetch', '--quiet', 'origin', a.base]);
        await git(a, ['rebase', '--quiet', `origin/${a.base}`]);
        await git(a, ['push', 'origin', `HEAD:refs/heads/${a.base}`]);
        await git(a, ['push', '--quiet', 'origin', '--delete', a.branch]).catch(() => {});
      } catch (e) {
        await git(a, ['rebase', '--abort']).catch(() => {});
        reworkAgent(a.id, 'push to base failed');
        emit(a.delegator, a.id, 'gate-failed', `${a.id} tests passed but pushing to ${a.base} failed: ${e.message.slice(0, 200)}`);
        await sendMail('hauptling', a.id, `Tests passed, but your branch no longer applies on ${a.base}. Rebase onto origin/${a.base}, fix conflicts, commit, report again.`);
        return `pushing to ${a.base} failed: ${e.message}`;
      }
      const note = unreadNote(a);
      await cleanup(a, 'merged');
      emit(a.delegator, a.id, 'merged', `${a.id} pushed to ${a.base} (pushToMain)`, now(), { sha: a.sha, base: a.base, ...(a.plan ? { plan: a.plan, task: a.task } : {}) });
      emitUnread(a, note);
    } else if (slug) {
      try {
        if (a.gate === 'ci') await github.prAutoMerge(slug, a.pr_number, a.sha); // GitHub's required checks still apply
        else await github.prMerge(slug, a.pr_number, a.sha); // the caller polls, which emits [merged]
      } catch (e) {
        // gh can fail after the merge went through (e.g. deleting the branch).
        const pr = await github.prView(slug, a.pr_number).catch(() => null);
        if (pr?.state !== 'MERGED') {
          if (pr?.headRefOid && pr.headRefOid !== a.sha) return headMoved(a, pr.headRefOid);
          return mergeFailed(a, e.message, { conflict: /conflict|not mergeable|dirty/i.test(e.message) || pr?.mergeable === 'CONFLICTING' });
        }
      }
    } else {
      const hostGit = (args) => host.hostGit(a.repo, args);
      let checkedOut, head;
      try {
        checkedOut = await hostGit(['rev-parse', '--abbrev-ref', 'HEAD']) === a.base;
        if (checkedOut && await hostGit(['status', '--porcelain', '--untracked-files=no'])) throw new Error(`${a.base} is checked out with uncommitted changes in ${a.repo}`);
        head = await hostGit(['rev-parse', `refs/heads/${a.branch}`]);
      } catch (e) { return mergeFailed(a, e.message, { rework: false }); }
      if (head !== a.sha) return headMoved(a, head);
      try {
        // The commit, not the branch: it may move while this runs.
        if (checkedOut) await hostGit(['merge', '--no-ff', '-m', `Merge ${a.branch}: ${a.title}`, a.sha]);
        else await hostGit(['fetch', '.', `${a.sha}:${a.base}`]);
      } catch (e) {
        if (checkedOut) await hostGit(['merge', '--abort']).catch(() => {});
        return mergeFailed(a, e.message);
      }
      const note = unreadNote(a);
      await cleanup(a, 'merged');
      emit(a.delegator, a.id, 'merged', `${a.id} merged into ${a.base}`, now(), { sha: a.sha, base: a.base, ...(a.plan ? { plan: a.plan, task: a.task } : {}) });
      emitUnread(a, note);
    }
    return null;
  }

  /** A refused merge: the delegator is told, and with `rework` the worker gets it back to rebase and report again. */
  async function mergeFailed(a, message, { rework = true, conflict = false } = {}) {
    emit(a.delegator, a.id, 'merge-failed', `${a.id} merging into ${a.base} failed: ${message.slice(0, 400)}`, now(), { sha: a.sha, error: message.slice(0, 400) });
    if (rework && conflict && await rebaseReported(agentRow(a.id)).catch(e => { log(`rebase ${a.id}: ${e.message}`); return null; })) return message;
    const current = agentRow(a.id);
    if (rework && !ENDED.includes(current.state)) {
      reworkAgent(a.id, 'merge failed');
      await sendMail('hauptling', a.id, `Merge failed: ${message.slice(0, 120)}. Rebase onto origin/${a.base}, resolve conflicts, test, then report again.`.slice(0, MAIL_MAX));
    }
    return message;
  }

  // ---------- plans and stacking (PRD "Software Factory", part 2) ----------
  const PLAN_TASKS_MAX = 30;
  const TASK_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
  /** The spawn options a plan task may carry, besides name, brief, dependsOn and paths. */
  const TASK_SPAWN_KEYS = ['title', 'vendor', 'model', 'effort', 'mode', 'difficulty', 'allowTier', 'testWriter', 'gpu', 'review', 'reviewVendor', 'reviewModel'];
  /** Goal fields a plan task may carry (PRD "Software Factory" part 4; valid in any plan): see goals.checkTaskGoalFields. */
  const TASK_GOAL_KEYS = ['covers', 'checks', 'goal', 'acceptance', 'notes'];
  /** Map tasks (PRD "Software Factory" part 5): a task's `map` fans out over items, or (later) runs a script as a Flow. */
  const MAP_KEYS = ['script', 'items', 'itemsFrom', 'brief', 'batch'];
  const MAP_SCRIPT_MAX = 64 * 1024;
  const MAP_ITEMS_MAX = 2000;
  const MAP_ITEM_MAX = 500;
  const MAP_BATCHES_MAX = 50;
  const BATCH_SIZE = { easy: 20, normal: 10, hard: 5 };
  /** Items per batch: `map.batch`, else by difficulty (default normal). */
  const batchSize = (t) => t.map?.batch ?? BATCH_SIZE[t.difficulty] ?? BATCH_SIZE.normal;
  /** What is wrong with a list of items (null: nothing). `empty`: an empty list is fine (an `itemsFrom` that found none). */
  function itemsProblem(items, { empty = false } = {}) {
    if (!Array.isArray(items) || (!empty && !items.length)) return 'must be a non-empty list of strings';
    if (items.some(x => typeof x !== 'string' || !x.trim())) return 'must be a list of non-empty strings';
    if (items.length > MAP_ITEMS_MAX) return `has ${items.length} items; at most ${MAP_ITEMS_MAX}: split the task`;
    const long = items.find(x => x.length > MAP_ITEM_MAX);
    if (long) return `has an item over ${MAP_ITEM_MAX} characters (${long.slice(0, 40)}…)`;
    return null;
  }
  const batchesProblem = (n, size) => (Math.ceil(n / size) > MAP_BATCHES_MAX ? `${n} items in batches of ${size} make ${Math.ceil(n / size)} batches; at most ${MAP_BATCHES_MAX}: raise "batch" or split the task` : null);
  /** A task's `map`, checked; problems pushed onto `errors`. */
  function checkMap(t, at, errors) {
    const m = t.map;
    const shapes = '{"items": […], "brief": "…"}, {"itemsFrom": ["cmd", "arg"], "brief": "…"} or {"script": "…"}';
    if (!m || typeof m !== 'object' || Array.isArray(m)) { errors.push(`${at}: "map" must be an object: ${shapes}`); return; }
    const has = (k) => m[k] != null;
    const unknown = Object.keys(m).filter(k => !MAP_KEYS.includes(k));
    if (unknown.length) errors.push(`${at}: map: unknown field${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')} (allowed: ${MAP_KEYS.join(', ')})`);
    if (has('script') && has('brief')) errors.push(`${at}: map: "script" and "brief" exclude each other (a script map runs code; an item map gives each batch's worker the brief)`);
    else if (!has('script') && !has('brief')) errors.push(`${at}: map needs "brief" (one worker task per batch of items) or "script" (JS run as a Flow): ${shapes}`);
    if (has('script')) {
      if (typeof m.script !== 'string' || !m.script.trim()) errors.push(`${at}: map: "script" must be JS source, a non-empty string`);
      else if (Buffer.byteLength(m.script) > MAP_SCRIPT_MAX) errors.push(`${at}: map: "script" is ${Math.ceil(Buffer.byteLength(m.script) / 1024)} KiB; at most ${MAP_SCRIPT_MAX / 1024} KiB`);
    }
    if (has('brief') && (typeof m.brief !== 'string' || !m.brief.trim())) errors.push(`${at}: map: "brief" must be non-empty text`);
    if (has('items') && has('itemsFrom')) errors.push(`${at}: map: give "items" or "itemsFrom", not both`);
    else if (has('brief') && !has('items') && !has('itemsFrom')) errors.push(`${at}: map: an item map needs "items" (a list of strings) or "itemsFrom" (a command whose output lists them)`);
    if (has('items')) { const bad = itemsProblem(m.items); if (bad) errors.push(`${at}: map: "items" ${bad}`); }
    if (has('itemsFrom') && (!Array.isArray(m.itemsFrom) || !m.itemsFrom.length || m.itemsFrom.some(x => typeof x !== 'string' || !x))) errors.push(`${at}: map: "itemsFrom" must be a command as a list of strings (e.g. ["git", "ls-files", "src/*.mjs"]); its output lines, or a JSON array, are the items`);
    if (has('batch') && (!Number.isInteger(m.batch) || m.batch < 1 || m.batch > 100)) errors.push(`${at}: map: "batch" must be a whole number from 1 to 100`);
    else if (has('brief') && Array.isArray(m.items) && !itemsProblem(m.items)) { const bad = batchesProblem(m.items.length, batchSize(t)); if (bad) errors.push(`${at}: map: ${bad}`); }
    if (t.testWriter) errors.push(`${at}: a map task can't have a "testWriter"`);
  }
  const planRow = (id) => db.prepare('SELECT * FROM plans WHERE id = ?').get(id);
  const mustPlan = (id) => { const p = planRow(String(id || '')); if (!p) throw new Error(`No plan ${id}`); return p; };
  const planTasks = (p) => JSON.parse(p.tasks);
  /** The implementer doing a plan task now (a retry replaces the one before). */
  const taskAgent = (plan, task) => db.prepare("SELECT * FROM agents WHERE plan = ? AND task = ? AND role = 'impl' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(plan, task);
  /** A plan task's dependencies (task names); [] for an agent outside a plan. */
  function depsOf(a) {
    if (!a?.plan || !a.task) return [];
    const p = planRow(a.plan);
    return taskSpecOf(p, a.task)?.dependsOn || [];
  }
  /**
   * A dependency as its dependents see it: 'merged'; 'cleared' (its reported head passed gate and review, so
   * dependents may start from it); 'lost' (killed, failed, its PR closed); else 'pending'.
   */
  function depState(plan, task) {
    const a = taskAgent(plan, task);
    if (!a || TASK_LOST.includes(a.state)) return 'lost';
    if (a.state === 'merged') return 'merged';
    if (REPORTED.includes(a.state) && a.sha && kvGet(db, `cleared:${a.id}`) === a.sha) return 'cleared';
    return 'pending';
  }
  const openDeps = (a) => depsOf(a).filter(n => depState(a.plan, n) !== 'merged');
  /** The current agents of the tasks that depend on `task` directly. */
  const dependentsOf = (p, task) => planTasks(p).filter(t => t.dependsOn.includes(task)).map(t => taskAgent(p.id, t.name)).filter(Boolean);

  /** task name → the set of every task it depends on, directly or not. Throws on a cycle. */
  function ancestorMap(tasks) {
    const deps = new Map(tasks.map(t => [t.name, t.dependsOn]));
    const out = new Map();
    const visiting = [];
    const walk = (n) => {
      if (out.has(n)) return out.get(n);
      if (visiting.includes(n)) throw new Error(`The plan has a cycle: ${[...visiting.slice(visiting.indexOf(n)), n].join(' → ')}`);
      visiting.push(n);
      const all = new Set();
      for (const d of deps.get(n) || []) { all.add(d); for (const x of walk(d)) all.add(x); }
      visiting.pop();
      out.set(n, all);
      return all;
    };
    for (const n of deps.keys()) walk(n);
    return out;
  }
  /** A glob's literal part, up to its first wildcard. Two globs may overlap when one's literal part starts the other's. */
  const globPrefix = (g) => { const i = g.search(/[*?[{]/); return i < 0 ? g : g.slice(0, i); };
  const mayOverlap = (x, y) => { const a = globPrefix(x), b = globPrefix(y); return a.startsWith(b) || b.startsWith(a); };
  /** A path glob as a regex: `**` any depth, `*` and `?` within one directory; a plain path also covers what is under it. */
  function globRegex(g) {
    let r = '';
    for (let i = 0; i < g.length; i++) {
      const c = g[i];
      if (c === '*' && g[i + 1] === '*') { i++; if (g[i + 1] === '/') { i++; r += '(?:.*/)?'; } else r += '.*'; }
      else if (c === '*') r += '[^/]*';
      else if (c === '?') r += '[^/]';
      else r += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^${r.replace(/\/$/, '')}(?:/.*)?$`);
  }

  /**
   * Checks a plan: names, briefs, paths, known fields, dependencies, no cycles, and no two tasks that may run in parallel
   * (neither depends on the other, directly or not) with overlapping paths. Returns the tasks (dependsOn normalised) in
   * a start order that keeps the plan's own order where it can. Every problem found is in the one error.
   */
  function checkPlan(input, { requireRequirements = false } = {}) {
    const tasks = input?.tasks;
    if (!Array.isArray(tasks) || !tasks.length) throw new Error('A plan needs "tasks": a non-empty list');
    if (tasks.length > PLAN_TASKS_MAX) throw new Error(`A plan has at most ${PLAN_TASKS_MAX} tasks (got ${tasks.length}); split it`);
    const errors = [];
    const requirements = goals.checkRequirements(input.requirements, errors);
    if (requireRequirements && !requirements.length && !errors.length) errors.push('a goal\'s plan needs "requirements": [{"id": "R1", "text": "…"}, …], the spec\'s requirements numbered');
    const reqIds = input.requirements != null ? new Set(requirements.map(r => r.id)) : null;
    const names = new Set();
    for (const [i, t] of tasks.entries()) {
      if (!t || typeof t !== 'object' || Array.isArray(t)) { errors.push(`task ${i + 1}: not an object`); continue; }
      const at = typeof t.name === 'string' && t.name ? `task ${t.name}` : `task ${i + 1}`;
      if (typeof t.name !== 'string' || !TASK_NAME.test(t.name)) errors.push(`${at}: "name" must be 1–40 letters, digits, - or _`);
      else if (names.has(t.name)) errors.push(`${at}: the name is used twice`);
      else names.add(t.name);
      const text = (typeof t.brief === 'string' && t.brief.trim()) || (typeof t.goal === 'string' && t.goal.trim());
      // A map task's own brief is optional: each batch gets the map's brief.
      if (!text && t.map == null) errors.push(`${at}: "brief" is empty (or give a "goal")`);
      else goals.checkTaskGoalFields(text ? t : { ...t, brief: 'map' }, at, reqIds, errors);
      if (t.map != null) checkMap(t, at, errors);
      if (t.dependsOn != null && (!Array.isArray(t.dependsOn) || t.dependsOn.some(x => typeof x !== 'string'))) errors.push(`${at}: "dependsOn" must be a list of task names`);
      if (!Array.isArray(t.paths) || !t.paths.length || t.paths.some(x => typeof x !== 'string' || !x.trim() || x.startsWith('/') || x.split('/').includes('..'))) errors.push(`${at}: "paths" must list the repo paths or globs it changes, relative to the repo root (e.g. "src/ui/**")`);
      if ('host' in t) errors.push(`${at}: plan tasks run on the hub; "host" isn't allowed`);
      const unknown = Object.keys(t).filter(k => k !== 'host' && !['name', 'brief', 'dependsOn', 'paths', 'map', ...TASK_SPAWN_KEYS, ...TASK_GOAL_KEYS].includes(k));
      if (unknown.length) errors.push(`${at}: unknown field${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')} (allowed: name, brief, dependsOn, paths, map, ${TASK_GOAL_KEYS.join(', ')}, ${TASK_SPAWN_KEYS.join(', ')})`);
    }
    if (!errors.length && requirements.length) {
      const left = goals.uncovered(requirements, tasks);
      if (left.length) errors.push(`no task covers ${left.join(', ')}: every requirement needs a task whose "covers" names it`);
    }
    if (!errors.length) {
      for (const t of tasks) for (const dep of t.dependsOn || []) {
        if (dep === t.name) errors.push(`task ${t.name}: depends on itself`);
        else if (!names.has(dep)) errors.push(`task ${t.name}: depends on unknown task ${dep}`);
      }
    }
    if (errors.length) throw new Error(`Plan refused:\n- ${errors.slice(0, 20).join('\n- ')}`);
    const clean = tasks.map(t => ({ ...t, dependsOn: [...new Set(t.dependsOn || [])], paths: t.paths.map(x => x.trim()) }));
    const anc = ancestorMap(clean);
    for (let i = 0; i < clean.length; i++) {
      for (let j = i + 1; j < clean.length; j++) {
        const a = clean[i], b = clean[j];
        if (anc.get(a.name).has(b.name) || anc.get(b.name).has(a.name)) continue;
        const hit = a.paths.flatMap(x => b.paths.filter(y => mayOverlap(x, y)).map(y => x === y ? x : `${x} / ${y}`));
        if (hit.length) errors.push(`tasks ${a.name} and ${b.name} may run at the same time but both change ${hit.slice(0, 3).join(', ')}: make one depend on the other, or narrow their paths`);
      }
    }
    if (errors.length) throw new Error(`Plan refused:\n- ${errors.slice(0, 20).join('\n- ')}`);
    const order = [];
    const placed = new Set();
    while (order.length < clean.length) {
      const next = clean.find(t => !placed.has(t.name) && t.dependsOn.every(d => placed.has(d)));
      order.push(next);
      placed.add(next.name);
    }
    order.requirements = requirements;
    return order;
  }
  const planReqs = (p) => { try { return JSON.parse(p?.requirements || '[]') || []; } catch { return []; } };
  /** A plan task as `spawnRows` options; its brief rendered from its goal fields (a `difficulty` alone picks by `--mode rule`). */
  function taskSpawn(d, plan, t, hold, requirements = []) {
    // A map task's own row never runs: it waits, and fans out into batch tasks when it starts (fanOut).
    const opts = { delegator: d, brief: t.map ? mapBrief(t, requirements) : goals.renderBrief(t, requirements), host: 'hub', plan, task: t.name, hold: hold || Boolean(t.map) };
    for (const k of TASK_SPAWN_KEYS) if (t[k] != null && k !== 'testWriter') opts[k] = t[k];
    if (t.map && !t.title) opts.title = `${t.name} (map)`;
    if (t.difficulty && !t.model && !t.mode) opts.mode = 'rule';
    if (t.testWriter) opts.testWriter = typeof t.testWriter === 'object' ? { vendor: t.testWriter.vendor || null, model: t.testWriter.model || null } : {};
    return opts;
  }
  // ---------- map tasks (PRD "Software Factory" part 5) ----------
  /** The map task's own row's brief: its fields, and what the map does. */
  function mapBrief(t, requirements) {
    const m = t.map;
    const own = goals.renderBrief({ ...t, brief: t.brief || '' }, requirements).trim();
    const what = m.script ? `A script map: the broker runs its script as a Flow with no model, on a sample of ${MAP_SAMPLE} items first.`
      : `${m.brief.trim()}\n\nItems: ${m.items ? `${m.items.length} listed` : `the output of \`${m.itemsFrom.join(' ')}\``}, in batches of ${batchSize(t)}; each batch is its own worker task.`;
    return `${own || `# ${t.title || t.name}`}\n\n## Map\n\n${what}`;
  }
  /** One batch of a map task as a plan task: the map's fields, its brief with the batch's items, no dependencies. */
  function batchSpec(t, b, n) {
    const { map, testWriter: _tw, ...rest } = t;
    const k = b.name.slice(t.name.length + 1);
    const items = `## Items (batch ${k} of ${n})\n\nWork on these items only: the map's other batches have the rest and run at the same time.\n\n${b.items.map(x => `- ${x}`).join('\n')}`;
    const spec = { ...rest, name: b.name, dependsOn: [], title: `${t.title || t.name}: batch ${k}/${n}`.slice(0, 72), brief: [t.brief, b.brief ?? map.brief, items].filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()).join('\n\n') };
    if (b.model) { spec.model = b.model; if (!b.vendor) delete spec.vendor; }
    if (b.vendor) spec.vendor = b.vendor;
    return spec;
  }
  const planMaps = (p) => { try { return JSON.parse(p?.maps || '{}') || {}; } catch { return {}; } };
  function setMap(planId, name, rec) {
    const all = planMaps(planRow(planId));
    all[name] = rec;
    db.prepare('UPDATE plans SET maps = ? WHERE id = ?').run(JSON.stringify(all), planId);
  }
  /** The record of a map task as its current agent started it (null before it started, or after a retry). */
  const mapRec = (p, name) => {
    const r = planMaps(p)[name];
    const cur = taskAgent(p.id, name)?.id;
    return r && cur && (r.agent === cur || r.followup === cur) ? r : null; // a script map's leftovers follow-up keeps its record
  };
  /** The map task a batch's task name ("m.2") belongs to, else null. Task names have no dots, batch names do. */
  function mapOfBatch(p, name) {
    const i = String(name || '').lastIndexOf('.');
    if (!p || i < 1) return null;
    const m = name.slice(0, i);
    return planTasks(p).some(t => t.name === m && t.map) ? m : null;
  }
  /** A plan task's spec by name; a batch's is made from its map task. */
  function taskSpecOf(p, name) {
    if (!p || !name) return null;
    const tasks = planTasks(p);
    const t = tasks.find(x => x.name === name);
    if (t) return t;
    const m = mapOfBatch(p, name);
    const rec = m && planMaps(p)[m];
    const b = rec?.batches?.find(x => x.name === name);
    return b ? batchSpec(tasks.find(x => x.name === m), b, rec.batches.length) : null;
  }
  /** How many batches an item map fans out into, for estimates; null when its items come from `itemsFrom`. */
  const mapBatches = (t) => (t.map?.items ? Math.ceil(t.map.items.length / batchSize(t)) : null);
  /** A map task's row has fanned out into batches (so it has started, though its own row still waits). */
  function mapStarted(a) {
    const p = a?.plan && planRow(a.plan);
    return Boolean(p && mapRec(p, a.task)?.batches?.length);
  }
  /** `itemsFrom` output: a JSON array, else its non-empty lines. */
  function parseItems(stdout) {
    const s = String(stdout ?? '').trim();
    let items = null;
    if (s.startsWith('[')) { try { const j = JSON.parse(s); if (Array.isArray(j)) items = j.map(x => (typeof x === 'string' ? x : JSON.stringify(x))); } catch {} }
    items = (items ?? s.split('\n')).map(x => x.trim()).filter(Boolean);
    const bad = itemsProblem(items, { empty: true });
    if (bad) throw new Error(`its output ${bad}`);
    return items;
  }
  /** Runs `itemsFrom` on the map task's start point (its base: a map task starts once its dependencies merged). */
  async function listItems(a, argv) {
    if (!host.runItemsJob) throw new Error('this host has no way to run "itemsFrom"');
    const env = isGithub(a) ? await github.gitAuthEnv() : {};
    return host.runItemsJob({ id: `items-${a.id}`, url: cloneUrl(a), ref: a.base || '', argv, timeout_s: 300 }, { env });
  }
  /**
   * A map task starts (its dependencies merged): an item map lists its items (`itemsFrom` on its start point) and fans
   * out into one plan task per batch; its own row waits until they have all merged. A script map is queued: its own
   * row runs the script (mapLaunch). `itemsFrom` failing, or the batches refused, fail the map task (a lost task:
   * `plan retry` redoes it).
   */
  async function fanOut(planId, name, id) {
    const p = planRow(planId);
    const w = agentRow(id);
    if (!p || p.state !== 'active' || w?.state !== 'waiting' || taskAgent(planId, name)?.id !== id) return;
    const t = planTasks(p).find(x => x.name === name);
    if (!t?.map) return;
    let items = t.map.items;
    if (t.map.itemsFrom) {
      setStatus(id, `waiting: listing its items (${t.map.itemsFrom.join(' ')})`.slice(0, STATUS_MAX));
      try { items = parseItems(await listItems(w, t.map.itemsFrom)); }
      catch (e) { return mapFailed(planId, name, id, `"itemsFrom" (${t.map.itemsFrom.join(' ')}) failed: ${shortError(e.message)}`); }
      if (agentRow(id)?.state !== 'waiting' || planRow(planId)?.state !== 'active') return; // killed or cancelled meanwhile
    }
    if (t.map.script) return mapQueue(p, t, id, items ?? null);
    const size = batchSize(t);
    const tooMany = batchesProblem(items.length, size);
    if (tooMany) return mapFailed(planId, name, id, tooMany);
    if (!items.length) {
      setMap(planId, name, { agent: id, kind: 'items', state: 'done', items: 0, batch: size, batches: [] });
      setStatus(id, 'merged: no items, nothing to do');
      update(id, { state: 'merged' });
      return;
    }
    const n = Math.ceil(items.length / size);
    const batches = Array.from({ length: n }, (_, i) => ({ name: `${name}.${i + 1}`, items: items.slice(i * size, (i + 1) * size) }));
    await readPlanSlots();
    let made;
    try {
      made = allOrNothing(() => {
        setMap(planId, name, { agent: id, kind: 'items', state: 'fanned', items: items.length, batch: size, batches });
        return batches.map(b => spawnRows(taskSpawn(p.delegator, planId, batchSpec(t, b, n), false, planReqs(p))).id);
      });
    } catch (e) { return mapFailed(planId, name, id, `its batches were refused: ${shortError(e.message)}`); }
    setStatus(id, `map: 0/${n} batches merged (${batches[0].name}${n > 1 ? `–${batches[n - 1].name}` : ''})`.slice(0, STATUS_MAX));
    emit(p.delegator, id, 'map-started', `${id} (plan ${planId}, task ${name}): ${items.length} items in ${n} batch${n > 1 ? 'es' : ''} of up to ${size}: ${made.map((x, i) => `${batches[i].name} ${x}`).join(', ')}`.slice(0, 1500), now(), { plan: planId, task: name, batches: made.map((x, i) => ({ task: batches[i].name, agent: x })) });
    await startQueued(p.delegator);
  }
  /** A map task that couldn't start: failed (a lost plan task), so its dependents are held and a goal retries it. */
  function mapFailed(planId, name, id, why) {
    const script = Boolean(planTasks(planRow(planId)).find(x => x.name === name)?.map?.script);
    setMap(planId, name, { agent: id, kind: script ? 'script' : 'items', state: 'failed', error: why.slice(0, 400) });
    update(id, { state: 'failed' });
    setStatus(id, `failed: ${why}`.slice(0, STATUS_MAX));
    emit(planRow(planId).delegator, id, 'failed', `${id} (plan ${planId}, map task ${name}) failed: ${why.slice(0, 400)}. Fix the map (amend the plan), then \`hauptling plan retry ${planId} ${name}\`.`, now(), { plan: planId, task: name });
  }
  /** A batch merged or was lost: the map task merges once all its batches have; a loss holds what depends on the map. */
  async function batchChanged(p, mapName, a, state) {
    const m = taskAgent(p.id, mapName);
    const rec = mapRec(p, mapName);
    if (!m || !rec?.batches?.length) return;
    const n = rec.batches.length;
    if (state === 'merged') {
      if (m.state !== 'waiting') return;
      const merged = rec.batches.filter(b => taskAgent(p.id, b.name)?.state === 'merged').length;
      if (merged < n) { setStatus(m.id, `map: ${merged}/${n} batches merged`); return; }
      setMap(p.id, mapName, { ...rec, state: 'done' });
      setStatus(m.id, `merged: all ${n} batches merged`);
      update(m.id, { state: 'merged' });
      return;
    }
    if (p.state !== 'active' || kvGet(db, `dep-lost:${a.id}`)) return;
    kvSet(db, `dep-lost:${a.id}`, now());
    const held = dependentsOf(p, mapName).filter(x => !ENDED.includes(x.state) && !TASK_LOST.includes(x.state));
    emit(p.delegator, a.id, 'dep-lost', `${a.id} (plan ${p.id}, batch ${a.task} of map task ${mapName}) ${state}; the map waits for it${held.length ? `, and so do ${held.map(x => `${x.task} (${x.id})`).join(', ')}` : ''}. \`hauptling plan retry ${p.id} ${a.task}\` redoes it.`, now(), { plan: p.id, task: a.task, map: mapName, state, held: held.map(x => ({ task: x.task, agent: x.id })) });
  }

  // ---------- script maps (PRD "Software Factory" part 5): the map task's own row runs its script as a Flow ----------
  /** A script map runs on this many items first; a clean sample goes on to the full run. */
  const MAP_SAMPLE = 5;
  /** In the map task's clone: the script and its items (kept out of git with the rest of .hauptling/), and its flow. */
  const MAP_DIR = '.hauptling/map';
  const MAP_FLOW = 'map';
  /** A run whose container vanished without a result is started again this many times, then the task fails. */
  const MAP_LOST_MAX = 2;
  /** The map task's current agent row running a script map: `{ p, t, rec }`, else null. */
  function scriptMapOf(a) {
    if (!a?.plan || !a.task || a.role !== 'impl') return null;
    const p = planRow(a.plan);
    const t = p && planTasks(p).find(x => x.name === a.task);
    if (!t?.map?.script) return null;
    const rec = planMaps(p)[t.name];
    return rec?.agent === a.id ? { p, t, rec } : null;
  }
  /** Its script and items are in its container right now (not between the sample and a fixed script, not reported). */
  const mapRunning = (a) => a?.state === 'working' && ['sample', 'full'].includes(scriptMapOf(a)?.rec.state);
  /** Script maps whose container this broker process waits on. */
  const mapWaits = new Set();
  /** A script map started (its dependencies merged, its items listed): its own row is queued and takes a slot like a worker. */
  async function mapQueue(p, t, id, items, version = 1) {
    setMap(p.id, t.name, { agent: id, kind: 'script', state: 'queued', version, ...(items ? { items } : {}) });
    update(id, { state: 'queued', idle: 0 });
    setStatus(id, `queued: a script map; a sample of ${MAP_SAMPLE} items runs first`);
    emit(p.delegator, id, 'map-started', `${id} (plan ${p.id}, task ${t.name}): a script map${items ? ` over ${items.length} items` : ''}; it runs as a Flow with no model, on a sample of ${MAP_SAMPLE} items first`, now(), { plan: p.id, task: t.name });
    await startQueued(p.delegator);
  }
  /** `launch` of a script map: a fresh clone and branch of its own, the script and items written into it, then the sample. */
  async function mapLaunch(a) {
    a = await cloneWorker(a);
    if (await ended(a.id)) return;
    const m = scriptMapOf(a);
    if (!m) throw new Error('not a script map any more (the plan changed)');
    step(a.id, 'writing the script');
    const write = `printf '%s\\n' ${CLONE_EXCLUDES.join(' ')} >> "$0/.git/info/exclude" && mkdir -p "$0/${MAP_DIR}" && cat > "$0/${MAP_DIR}/script.mjs"`;
    await host.run(a.slot, ['sh', '-c', write, a.dir], { input: m.t.map.script });
    if (m.rec.items) await host.run(a.slot, ['sh', '-c', 'cat > "$0"', `${a.dir}/${MAP_DIR}/items.json`], { input: JSON.stringify(m.rec.items) });
    if (!(await stillStarting(a))) return;
    update(a.id, { ...STARTED, state: 'working', base: a.base, idle: 0 });
    await mapRun(agentRow(a.id), 'sample');
  }
  /** Starts one run (`sample` or `full`) of the script in its container, then waits for its end in the background. */
  async function mapRun(a, phase, lost = 0) {
    const m = scriptMapOf(a);
    if (!m) return;
    setMap(m.p.id, m.t.name, { ...m.rec, state: phase, lost });
    const items = m.rec.items ? ` over ${m.rec.items.length} items` : '';
    setStatus(a.id, (phase === 'sample' ? `working: script map, a sample of ${MAP_SAMPLE} items` : `working: script map, the full run${items}`).slice(0, STATUS_MAX));
    const argv = ['hauptling', 'flow', 'exec', MAP_FLOW, `${MAP_DIR}/script.mjs`, ...(phase === 'sample' ? ['--sample', String(MAP_SAMPLE)] : []), ...(m.rec.items ? ['--items', `${MAP_DIR}/items.json`] : [])];
    try {
      if (!host.startMapJob) throw new Error('this host can\'t run script maps');
      await host.startMapJob({ slot: a.slot, id: a.id, dir: a.dir, argv });
    } catch (e) {
      const cur = agentRow(a.id);
      if (cur?.state === 'working') failAgent(cur, `script map: starting its ${phase} run failed: ${e.message}`, `${a.id} (plan ${m.p.id}, script map ${m.t.name}) failed: starting its ${phase} run failed: ${shortError(e.message)}. \`hauptling plan retry ${m.p.id} ${m.t.name}\` runs it again.`);
      return;
    }
    mapWait(a.id);
  }
  function mapWait(id) {
    if (mapWaits.has(id)) return;
    mapWaits.add(id);
    Promise.resolve().then(() => host.waitMapJob(id))
      .then(code => { mapWaits.delete(id); return mapEnded(id, code, null); }, e => { mapWaits.delete(id); return mapEnded(id, null, e); })
      .catch(e => log(`script map ${id}: ${e.message}`));
  }
  /** The flow's result in the clone: `{ state, counts, digest, unfinished }`, or null when the runner left none. */
  async function mapResult(a) {
    const dir = `${a.dir}/.hauptling/flows/${MAP_FLOW}`;
    const read = (f) => Promise.resolve(host.run(a.slot, ['cat', `${dir}/${f}`])).then(r => r?.stdout || '', () => '');
    const [stateText, digestText, ledgerText] = await Promise.all([read('state.json'), read('digest.txt'), read('ledger.jsonl')]);
    let st = null;
    try { st = JSON.parse(stateText); } catch {}
    if (!st || st.state === 'running') return null;
    const counts = { total: st.total || 0, ok: st.ok || 0, failed: st.failed || 0, look: st.look || 0, pending: st.pending || 0 };
    const unfinished = [...parseLedger(ledgerText).values()].filter(e => e.status !== 'ok')
      .map(e => ({ item: String(e.key).slice(String(e.key).indexOf('/') + 1), status: e.status, error: e.error || null }));
    return { state: st.state, counts, digest: digestText.trim().slice(0, DIGEST_MAX), unfinished };
  }
  /** A run's container ended: the sample goes on to the full run or back to the planner; the full run is reported. */
  async function mapEnded(id, code, err) {
    const a = agentRow(id);
    if (!mapRunning(a)) return; // killed, failed or replaced meanwhile
    const m = scriptMapOf(a);
    const phase = m.rec.state;
    await host.stopWorker(a.slot, a.id).catch(e => log(`stop ${a.id}: ${e.message}`));
    const r = await mapResult(a);
    if (!mapRunning(agentRow(id))) return;
    const where = `(plan ${m.p.id}, script map ${m.t.name})`;
    if (!r) {
      const why = err ? shortError(err.message) : `its runner exited ${code} without a result`;
      if ((m.rec.lost || 0) < MAP_LOST_MAX) { log(`script map ${id}: ${phase} run lost (${why}); starting it again`); return mapRun(a, phase, (m.rec.lost || 0) + 1); }
      return failAgent(a, `script map: its ${phase} run ended without a result: ${why}`, `${id} ${where} failed: its ${phase} run ended without a result ${MAP_LOST_MAX + 1} times (${why}). \`hauptling plan retry ${m.p.id} ${m.t.name}\` runs it again.`);
    }
    const rec = { ...m.rec, lost: 0, flow: r.state, counts: r.counts, digest: r.digest };
    if (phase === 'sample') {
      if (r.state === 'finished' && !r.counts.failed && !r.counts.look) { setMap(m.p.id, m.t.name, rec); return mapRun(agentRow(id), 'full'); }
      setMap(m.p.id, m.t.name, { ...rec, state: 'sample-failed' });
      update(id, { state: 'waiting', idle: 0 }); // gives up its slot until the script is fixed
      const how = goalRow(m.p.delegator) ? `hauptling goal map-script ${m.t.name} FILE` : `hauptling plan map-script ${m.p.id} ${m.t.name} FILE`;
      setStatus(id, `waiting: its sample didn't come out clean (${countsLine(r.counts)}); fix the script`.slice(0, STATUS_MAX));
      emit(m.p.delegator, id, 'map-sample', `${id} ${where}: its sample run on ${MAP_SAMPLE} items didn't come out clean, so the full run waits. Fix the script (not a plan amendment) and resubmit only it: \`${how}\` (it runs a fresh sample).\n${r.digest}`, now(), { plan: m.p.id, task: m.t.name, counts: r.counts, flow: r.state });
      await startQueued(a.delegator);
      return;
    }
    const keep = `${dirname(host.workRoot)}/maps/${id}`;
    await host.run(a.slot, ['sh', '-c', 'mkdir -p "$1" && cp "$0"/ledger.jsonl "$0"/digest.txt "$1"/', `${a.dir}/.hauptling/flows/${MAP_FLOW}`, keep]).catch(e => log(`script map ${id}: keeping its ledger: ${e.message}`));
    const clean = r.state === 'finished' && !r.unfinished.length && !r.counts.pending;
    // What a leftovers follow-up gets listed in its brief (the kept ledger has them all).
    setMap(m.p.id, m.t.name, { ...rec, state: 'reported', ledger: `${keep}/ledger.jsonl`, ...(clean ? {} : { leftovers: r.unfinished.slice(0, FOLLOWUP_ITEMS_MAX) }) });
    const text = `Script map ${m.t.name}: ${r.digest.split('\n')[0]}`.slice(0, MAIL_MAX);
    let res;
    try { res = await report({ agent: id }, { text, status: clean ? 'done' : 'partial', followups: clean ? [] : leftovers(r, keep) }); }
    catch (e) {
      const cur = agentRow(id);
      if (cur?.state === 'working') failAgent(cur, `script map: its report failed: ${e.message}`, `${id} ${where} failed: its full run ended (${countsLine(r.counts)}) but reporting it failed: ${shortError(e.message)}. \`hauptling plan retry ${m.p.id} ${m.t.name}\` runs it again.`);
      return;
    }
    if (!res.pushed && clean) { // nothing to merge: it just completes, which counts as merged for its dependents
      await cleanup(agentRow(id), 'merged');
      setStatus(id, `merged: script map, no changes (${countsLine(r.counts)})`.slice(0, STATUS_MAX));
      return;
    }
    // Reported with its container gone: parked, so it holds no slot while its gate, review and PR run.
    if (agentRow(id)?.state === 'done') update(id, { state: 'parked', idle: 0 });
    setStatus(id, `${clean ? 'done' : 'partial'}: script map (${countsLine(r.counts)})`.slice(0, STATUS_MAX));
  }
  /** Runs argv in a container like the script's, on the map task's clone (its auto-fix); a non-zero exit throws. */
  async function mapExec(a, argv) {
    try {
      await host.startMapJob({ slot: a.slot, id: a.id, dir: a.dir, argv });
      const code = await host.waitMapJob(a.id);
      if (code) throw new Error(`${argv.join(' ')} exited ${code}`);
    } finally { await host.stopWorker(a.slot, a.id).catch(() => {}); }
  }
  const countsLine = (n) => [`${n.ok} ok`, `${n.failed} failed`, n.look ? `${n.look} need a look` : null, n.pending ? `${n.pending} not attempted` : null].filter(Boolean).join(', ');
  /** A partial script map's followups: why it stopped, then one line per unfinished item (the rest counted), each ≤ MAIL_MAX. */
  function leftovers(r, keep) {
    const out = [];
    if (r.state !== 'finished') out.push(r.digest.split('\n')[0]);
    if (r.counts.pending) out.push(`${r.counts.pending} items not attempted`);
    const room = REPORT_LIST_MAX - out.length;
    const items = r.unfinished.map(e => `${e.status === 'look' ? 'needs a look' : 'failed'}: ${e.item}${e.error ? ` (${e.error})` : ''}`);
    if (items.length <= room) out.push(...items);
    else out.push(...items.slice(0, room - 1), `… and ${items.length - room + 1} more unfinished items: ${keep}/ledger.jsonl`);
    return out.map(x => x.slice(0, MAIL_MAX));
  }

  // ---------- map files: a map task's digest (and a script map's ledger) in the clones that need them ----------
  /** In a clone, kept out of git with the rest of .hauptling/: `<MAP_FILES>/<task>/digest.txt`, … */
  const MAP_FILES = '.hauptling/maps';
  /** The map tasks whose files go into this agent's clone: its map dependencies, and its own script map as its follow-up. */
  function mapFilesFor(a) {
    const p = a?.plan && planRow(a.plan);
    if (!p) return [];
    const tasks = planTasks(p);
    const names = depsOf(a).filter(n => tasks.find(t => t.name === n)?.map);
    const f = followupOf(a.id);
    if (f && f.map === f.task) names.push(f.map);
    return [...new Set(names)];
  }
  /** An item map's digest: its batches, their agents and what each reported. */
  function itemMapDigest(p, name) {
    const rec = planMaps(p)[name];
    if (!rec) return `Map task ${name} (plan ${p.id}): not started.`;
    const lines = (rec.batches || []).map(b => { const x = taskAgent(p.id, b.name); return `- ${b.name} (${b.items.length} items; ${x ? `${x.id}, ${x.state}` : 'no agent'}): ${x?.report || '(no report)'}`; });
    return [`Map task ${name} (plan ${p.id}): ${rec.items} items in ${lines.length} batch${lines.length === 1 ? '' : 'es'} of up to ${rec.batch}.`, ...lines].join('\n');
  }
  /** Writes the map files (mapFilesFor) into the agent's clone; the brief names them. */
  async function writeMapFiles(a) {
    const p = a.plan && planRow(a.plan);
    for (const n of mapFilesFor(a)) {
      const t = planTasks(p).find(x => x.name === n);
      const rec = planMaps(p)[n];
      const dir = `${a.dir}/${MAP_FILES}/${n}`;
      const put = (file, text) => host.run(a.slot, ['sh', '-c', 'mkdir -p "$(dirname "$0")" && cat > "$0"', `${dir}/${file}`], { input: text });
      if (!t.map.script) { await put('digest.txt', `${itemMapDigest(p, n)}\n`); continue; }
      await put('digest.txt', `${rec?.digest || `Script map ${n}: no digest yet.`}\n`);
      if (rec?.ledger) await host.run(a.slot, ['cp', rec.ledger, `${dir}/ledger.jsonl`]).catch(e => log(`map files ${a.id}: ${n}'s ledger: ${e.message}`));
      if (followupOf(a.id)?.map === n) {
        await put('script.mjs', t.map.script);
        if (rec?.items) await put('items.json', JSON.stringify(rec.items));
      }
    }
  }

  // ---------- leftovers (PRD "Software Factory" part 5): one follow-up worker finishes what a map task left ----------
  /** Items a follow-up's brief lists; the rest are in the ledger in its clone. */
  const FOLLOWUP_ITEMS_MAX = 200;
  /** A leftovers follow-up's record (kv `leftovers:<id>`: { plan, task, map, gen, from, source }), else null. */
  function followupOf(id) {
    try { return JSON.parse(kvGet(db, `leftovers:${id}`) || 'null'); } catch { return null; }
  }
  /** The map task whose leftovers a partial report of this agent leaves (a script map's own row, or a batch), else null. */
  function leftoversMap(a) {
    if (a?.role !== 'impl' || !a.plan || !a.task || followupOf(a.id)) return null;
    if (scriptMapOf(a)) return a.task;
    return mapOfBatch(planRow(a.plan), a.task);
  }
  /** The brief of the follow-up for a partial script map or batch `a`: what is left, from its digest or report. */
  function followupBrief(p, a, mapName) {
    const files = `.hauptling/maps/${mapName}`;
    const t = planTasks(p).find(x => x.name === mapName);
    const keep = `Your branch goes on from ${a.id}'s branch${a.gate === 'none' ? ' (it committed nothing)' : ', so its work is already in it: don\'t redo or revert that'}. Finish the leftovers (by hand, or with a Flow of your own for many items), then report as usual.`;
    if (a.task === mapName) { // a script map
      const rec = planMaps(p)[mapName] || {};
      const list = (rec.leftovers || []).map(e => `- ${e.status === 'look' ? 'needs a look' : 'failed'}: ${e.item}${e.error ? ` (${e.error})` : ''}`);
      const more = (rec.counts ? rec.counts.failed + rec.counts.look : list.length) - list.length;
      const own = goals.renderBrief({ ...t, brief: t.brief || '' }, planReqs(p)).trim();
      return [`# Leftovers of script map ${mapName} (plan ${p.id})`,
        `The script map ${mapName} ran its script as a Flow with no model and left items unfinished (${rec.counts ? countsLine(rec.counts) : 'counts unknown'}). ${keep}`,
        `Its script, items, ledger and digest are in ${files}/ (script.mjs, ${rec.items ? 'items.json, ' : ''}ledger.jsonl, digest.txt; kept out of git). An item with no ledger line was not attempted.`,
        own ? `## The task\n\n${own}` : '',
        rec.digest ? `## Digest\n\n${rec.digest}` : '',
        `## Items left\n\n${[...list, ...(rec.counts?.pending ? [`- ${rec.counts.pending} items not attempted`] : []), ...(more > 0 ? [`- … and ${more} more: ${files}/ledger.jsonl`] : [])].join('\n') || '- (none listed: see the ledger)'}`,
      ].filter(Boolean).join('\n\n');
    }
    const spec = taskSpecOf(p, a.task);
    let followups = [];
    try { followups = JSON.parse(a.followups || '[]') || []; } catch {}
    return [`# Leftovers of ${a.task} (map task ${mapName}, plan ${p.id})`,
      `The worker on this batch (${a.id}) reported partial work: ${a.report || '(no report)'}`,
      followups.length ? `What it left:\n${followups.map(x => `- ${x}`).join('\n')}` : '',
      keep,
      `## The batch's brief\n\n${spec?.brief || ''}`,
    ].filter(Boolean).join('\n\n');
  }
  /**
   * The rules' `followup` action: the leftovers of a partial script map or batch go to one new worker on the same plan
   * task (so dependents wait for it), on the source's branch; the source is handed off and its partial PR closed.
   * `leftovers-lost` (or a `plan retry` of a lost follow-up, `retry`) spawns a lost follow-up again with its brief.
   */
  async function spawnFollowup(src, rule, { retry = false, dry = false, vendor, model, brief: newBrief } = {}) {
    src = src && agentRow(src.id);
    const p = src?.plan && planRow(src.plan);
    if (!p || p.state !== 'active' || taskAgent(p.id, src.task)?.id !== src.id) return null; // cancelled, or replaced already
    const prev = followupOf(src.id);
    let brief, from, gen, mapName;
    if (prev) {
      if (!TASK_LOST.includes(src.state) && !(dry && src.state === 'exited')) return null; // brought back meanwhile
      ({ from, map: mapName } = prev);
      brief = newBrief != null ? bounded(newBrief, 100000, 'Brief') : src.brief;
      gen = prev.gen + 1;
    } else {
      mapName = rule === 'leftovers' && leftoversMap(src);
      if (!mapName || !REPORTED.includes(src.state) || src.report_status !== 'partial') return null;
      brief = followupBrief(p, src, mapName);
      from = src.gate !== 'none' && src.sha ? src.branch : null;
      gen = 1;
    }
    const { map: _m, testWriter: _tw, goal: _g, acceptance: _a, notes: _n, covers: _c, checks: _k, ...rest } = taskSpecOf(p, src.task);
    const spec = { ...rest, brief, title: `${rest.title || src.task}: leftovers`.slice(0, 72) };
    if (model) { spec.model = model; if (!vendor) delete spec.vendor; }
    if (vendor) spec.vendor = vendor;
    await readPlanSlots();
    const rows = () => {
      const r = spawnRows(taskSpawn(p.delegator, p.id, spec, false, planReqs(p)));
      if (from) update(r.id, { start_from: from });
      kvSet(db, `leftovers:${r.id}`, JSON.stringify({ plan: p.id, task: src.task, map: mapName, gen: retry ? 1 : gen, from, source: prev?.source || src.id }));
      if (mapName === src.task) { const rec = planMaps(p)[mapName]; if (rec) setMap(p.id, mapName, { ...rec, followup: r.id }); }
      return r;
    };
    const made = retry ? retryRows(p.id, src.task, src, dry, rows) : allOrNothing(rows);
    if (dry) return { dry };
    if (!prev) { // the source hands its task to the follow-up; its partial PR is carried by the follow-up's
      await cleanup(src, 'handed-off', { resumeQueue: false });
      setStatus(src.id, `handed-off: its leftovers went to ${made.id}`.slice(0, STATUS_MAX));
      const slug = githubSlug(src.repo);
      if (slug && src.pr_number && github.prClose) Promise.resolve(github.prClose(slug, src.pr_number, `Partial: its leftovers went to ${made.id}, which goes on from this branch (hauptling).`)).catch(e => log(`close PR ${src.id}: ${e.message}`));
    }
    kvDel(db, `dep-lost:${src.id}`);
    emit(p.delegator, made.id, 'map-leftovers', `${made.id} (plan ${p.id}, task ${src.task}) takes the leftovers of ${prev ? `${prev.source}: ${src.id}, the follow-up before it, was ${src.state}` : `${src.id} (partial)`}${from ? `, going on from ${from}` : ''}`, now(), { plan: p.id, task: src.task, map: mapName, source: src.id, gen });
    await startQueued(p.delegator);
    return { plan: p.id, task: src.task, id: made.id, replaces: src.id, state: agentRow(made.id).state };
  }

  /**
   * `hauptling plan map-script P TASK FILE` (a goal's planner: `goal map-script TASK FILE`): replaces a script map's
   * script, not a plan amendment. After a sample that didn't come out clean it runs again (a fresh clone, a fresh
   * sample); before the task starts, or once it is lost (`plan retry`), the new script is just stored.
   */
  async function mapScript({ plan, task, script }) {
    const p = mustPlan(plan);
    if (p.state !== 'active') throw new Error(`Plan ${p.id} is ${p.state}`);
    const tasks = planTasks(p);
    const t = tasks.find(x => x.name === task);
    if (!t) throw new Error(`Plan ${p.id} has no task ${task}`);
    if (!t.map?.script) throw new Error(`${task} is not a script map`);
    const errors = [];
    checkMap({ ...t, map: { ...t.map, script } }, task, errors);
    if (errors.length) throw new Error(errors.join('; '));
    const a = taskAgent(p.id, task);
    const rec = a && mapRec(p, task);
    const rerun = rec?.state === 'sample-failed' && a.state === 'waiting';
    if (a && rec && !rerun && !TASK_LOST.includes(a.state)) throw new Error(`${task} (${a.id}) is ${rec.state === 'reported' ? 'reported' : `${a.state}${['sample', 'full'].includes(rec.state) ? `, in its ${rec.state} run` : ''}`}: a script is replaced only before the task starts, after its sample didn't come out clean, or once it is lost`);
    db.prepare('UPDATE plans SET tasks = ? WHERE id = ?').run(JSON.stringify(tasks.map(x => (x.name === task ? { ...x, map: { ...x.map, script } } : x))), p.id);
    if (!rerun) return { plan: p.id, task, stored: true, ...(a ? { agent: a.id, state: a.state } : {}) };
    await mapQueue(planRow(p.id), { ...t, map: { ...t.map, script } }, a.id, rec.items ?? null, (rec.version || 1) + 1);
    return { plan: p.id, task, agent: a.id, state: agentRow(a.id).state, version: (rec.version || 1) + 1 };
  }
  /** Broker start: a script map's run that was going on waits again for its container, or starts again (its ledger kept). */
  async function recoverMaps() {
    const out = [];
    for (const a of db.prepare("SELECT * FROM agents WHERE host = 'hub' AND state = 'working' AND plan IS NOT NULL").all()) {
      if (!mapRunning(a) || mapWaits.has(a.id)) continue;
      const phase = scriptMapOf(a).rec.state;
      const s = await Promise.resolve(host.mapJobState?.(a.id)).catch(() => 'unknown');
      if (s === 'missing') { log(`recovering ${a.id}: its script map's ${phase} run has no container; starting it again`); await mapRun(a, phase); }
      else { log(`recovering ${a.id}: waiting again for its script map's ${phase} run (${s})`); mapWait(a.id); }
      out.push(a.id);
    }
    return out;
  }
  /**
   * Broker start: a restart between a partial map or batch report and its rule's action lost the follow-up, with the
   * rule already counted: it is spawned now. One whose action failed isn't tried again (its delegator heard).
   */
  async function recoverLeftovers() {
    const out = [];
    if (satellite) return out;
    for (const a of db.prepare(`SELECT * FROM agents WHERE host = 'hub' AND report_status = 'partial' AND plan IS NOT NULL AND state IN (${REPORTED.map(() => '?').join(',')})`).all(...REPORTED)) {
      if (!leftoversMap(a) || !ruleCounts(a.id).leftovers || !rulesOn(a.delegator)) continue;
      const p = planRow(a.plan);
      if (p?.state !== 'active' || taskAgent(p.id, a.task)?.id !== a.id) continue; // cancelled, or the follow-up exists
      const failed = `(rules: ${DONE_WORDS.followup} failed:`;
      if (db.prepare("SELECT 1 FROM events WHERE agent = ? AND kind = 'report' AND instr(text, ?) > 0").get(a.id, failed)) continue;
      try {
        const made = await spawnFollowup(a, 'leftovers');
        if (made) { log(`recovering ${a.id}: its leftovers went to ${made.id}`); out.push(a.id); }
      } catch (e) {
        log(`recovering ${a.id}: leftovers: ${e.message}`);
        const line = `${a.id} (partial: not merging): ${a.report}`.slice(0, 400);
        emit(a.delegator, a.id, 'report', `${line} ${failed} ${shortError(e.message)})`, now(), { status: 'partial', noRule: true, ruleFailed: 'leftovers', plan: a.plan, task: a.task });
      }
    }
    return out;
  }
  /** Lifecycle verbs that would start a CLI refuse a script map's row. */
  function noScriptMap(a, verb) {
    const m = scriptMapOf(a);
    if (m) throw new Error(`${a.id} is script map ${m.t.name} (no CLI): it can't be ${verb}. \`hauptling kill ${a.id}\`, then \`hauptling plan retry ${m.p.id} ${m.t.name}\` runs it again.`);
  }

  /** Inserts rows in one transaction: all of them, or (on any error) none. */
  function allOrNothing(fn) {
    db.exec('BEGIN');
    try { const out = fn(); db.exec('COMMIT'); return out; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  /** `hauptling plan submit`: every task becomes an agent now; those with dependencies wait for them. */
  async function planSubmit({ delegator, plan: input, requireRequirements = false }) {
    if (satellite) throw new Error('This broker is a satellite: submit plans on the hub');
    const d = delegatorId(delegator);
    const order = checkPlan(typeof input === 'string' ? JSON.parse(input) : input, { requireRequirements });
    if (order.some(t => t.gpu) && !(await host.gpuAvailable?.())) throw new Error('A task asks for a GPU, but this host has none (plan tasks run on the hub)');
    await readPlanSlots();
    const id = `p_${hex(3)}`;
    const title = String(input?.title || '').trim().slice(0, 120);
    const made = allOrNothing(() => {
      db.prepare('INSERT INTO plans (id, delegator, title, tasks, created_at, requirements) VALUES (?, ?, ?, ?, ?, ?)').run(id, d, title, JSON.stringify(order), now(), order.requirements.length ? JSON.stringify(order.requirements) : null);
      return order.map(t => {
        try { return { task: t.name, deps: t.dependsOn, ...spawnRows(taskSpawn(d, id, t, t.dependsOn.length > 0, order.requirements)) }; }
        catch (e) { throw new Error(`Plan refused: task ${t.name}: ${e.message}`); }
      });
    });
    for (const m of made) if (m.deps.length) setStatus(m.tw?.id || m.id, `waiting: for ${m.deps.join(', ')}`.slice(0, STATUS_MAX));
    emit(d, null, 'plan-started', `plan ${id}${title ? ` (${title})` : ''}: ${made.length} tasks; ${made.filter(m => !m.deps.length).length} start now, the rest wait for their dependencies`);
    releasePlan(id); // map tasks without dependencies fan out
    await startQueued(d);
    return { plan: id, tasks: made.map(m => ({ task: m.task, id: m.id, ...(m.tw ? { testWriter: m.tw.id } : {}), state: agentRow(mail.resolve(db, m.id)).state, ...(m.deps.length ? { dependsOn: m.deps } : {}) })) };
  }

  /**
   * Starts the plan's waiting tasks whose dependencies have all passed gate and review or merged. One that builds on
   * unmerged ones starts from their heads (several: merged by its clone); a dependency already in another one's head
   * (a chain) isn't merged twice.
   */
  function releasePlan(planId) {
    const p = planRow(planId);
    if (!p || p.state !== 'active') return;
    const tasks = planTasks(p);
    const anc = ancestorMap(tasks);
    let released = false;
    for (const w of db.prepare("SELECT * FROM agents WHERE plan = ? AND state = 'waiting' AND depends_on IS NULL").all(planId)) {
      const t = tasks.find(x => x.name === w.task);
      const deps = t?.dependsOn || [];
      const states = deps.map(n => [n, depState(planId, n)]);
      // A map task starts from base once its dependencies merged (not from their heads), and only once.
      if (t?.map) {
        if (planMaps(p)[t.name]?.agent === w.id || states.some(([, s]) => s !== 'merged')) continue;
        setMap(planId, t.name, { agent: w.id, kind: t.map.script ? 'script' : 'items', state: 'starting' });
        later(`plan ${planId}: map task ${t.name}`, () => fanOut(planId, t.name, w.id));
        continue;
      }
      if (states.some(([, s]) => s !== 'merged' && s !== 'cleared')) continue;
      if (kvGet(db, `stack-wait:${w.id}`) && states.some(([, s]) => s !== 'merged')) continue; // their heads conflicted: after they land
      let open = states.filter(([, s]) => s === 'cleared').map(([n]) => n);
      open = open.filter(n => !open.some(m => m !== n && anc.get(m).has(n)));
      const heads = open.map(n => taskAgent(planId, n));
      update(w.id, { state: 'queued', start_from: heads[0]?.branch ?? null, stack: heads.length ? JSON.stringify(Object.fromEntries(heads.map(h => [h.task, h.branch]))) : null, stack_base: null });
      setStatus(w.id, `queued: ${heads.length ? `builds on ${open.join(', ')}` : 'its dependencies merged'}`.slice(0, STATUS_MAX));
      released = true;
    }
    if (released) later(`plan ${planId}: start released tasks`, () => startQueued(p.delegator));
  }
  /**
   * In a fresh clone of a released plan task: the dependency heads it builds on (the first is checked out; the others
   * are merged in), recorded as `stack` and `stack_base`. Merge conflict: it waits for them to land instead.
   */
  async function checkoutStack(a) {
    const heads = Object.entries(JSON.parse(a.stack));
    const shas = {};
    for (const [t, branch] of heads) shas[t] = await git(a, ['rev-parse', `origin/${branch}`]);
    for (const [t, branch] of heads.slice(1)) {
      try { await git(a, ['-c', 'user.name=hauptling', '-c', 'user.email=hauptling@localhost', 'merge', '--quiet', '--no-edit', `origin/${branch}`]); }
      catch (e) {
        await git(a, ['merge', '--abort']).catch(() => {});
        throw Object.assign(new Error(`${heads.map(([n]) => n).join(' and ')} don't merge cleanly (${t}: ${shortError(e.message)}); it starts once they land on ${a.base}`), { stackWait: true });
      }
    }
    const base = await git(a, ['rev-parse', 'HEAD']);
    update(a.id, { stack: JSON.stringify(shas), stack_base: base });
    return { ...a, stack: JSON.stringify(shas), stack_base: base };
  }
  /** Its dependency heads conflicted: back to waiting, to start from base once they have all merged. */
  function stackWait(a, e) {
    kvSet(db, `stack-wait:${a.id}`, now());
    update(a.id, { state: 'waiting', step: null, stack: null, stack_base: null, start_from: null });
    setStatus(a.id, `waiting: ${e.message}`.slice(0, STATUS_MAX));
    log(`${a.id}: ${e.message}`);
    later(`start after ${a.id} went back to waiting`, () => startQueued(a.delegator));
  }

  /** The "Builds on" part of a plan task's brief: what each dependency did, and whether its work is in this branch. */
  function buildsOn(a) {
    const deps = depsOf(a);
    let stack = {};
    try { stack = JSON.parse(a.stack || '{}') || {}; } catch {}
    const p = a.plan && planRow(a.plan);
    const paths = taskSpecOf(p, a.task)?.paths;
    const scope = paths?.length ? `\n\nPlan ${a.plan}, task ${a.task}. Other tasks of the plan run at the same time: change only ${paths.join(', ')} (and tests for them). If the task needs more, say so in your report.` : '';
    if (!deps.length) return scope;
    const lines = deps.map(n => {
      const d = taskAgent(a.plan, n);
      const where = d?.state === 'merged' ? `merged into ${a.base}` : stack[n] ? `its head ${/^[0-9a-f]{40}$/.test(stack[n]) ? stack[n].slice(0, 8) : stack[n]} is in your branch` : 'in your branch through another task';
      const map = planTasks(p).find(t => t.name === n)?.map;
      const files = map ? `\n  A map task: its digest is ${MAP_FILES}/${n}/digest.txt${map.script ? ` (its ledger: ${MAP_FILES}/${n}/ledger.jsonl)` : ''}.` : '';
      return `- ${n} (${d?.id || 'no agent'}, ${where}): ${d?.report || '(no report yet)'}${files}`;
    });
    return `${scope}\n\n## Builds on\n\n${lines.join('\n')}\n${Object.keys(stack).length ? `Their work is already in your branch and merges before yours: don't redo or revert it; your change is what you add on top. If one of them changes or merges meanwhile, you are told, and your branch is moved onto ${a.base} when you report.` : ''}`;
  }

  /** A plan task's changed files that no glob of its `paths` covers (its own change: from its stack base, else base). */
  async function outsidePaths(a) {
    const p = a.plan && planRow(a.plan);
    const paths = taskSpecOf(p, a.task)?.paths;
    if (!paths?.length) return [];
    const res = paths.map(globRegex);
    const files = (await git(a, ['diff', '--name-only', a.stack_base ? `${a.stack_base}..HEAD` : `origin/${a.base}...HEAD`])).split('\n').filter(Boolean);
    return files.filter(f => !res.some(r => r.test(f)));
  }

  /** For a stacked task's PR: what it is stacked on and where its own change starts. */
  function stackedNote(a) {
    if (!a.stack_base) return '';
    const open = openDeps(a).map(n => { const d = taskAgent(a.plan, n); return d?.pr_number ? `#${d.pr_number} (${n})` : n; });
    return open.length ? `\n\nStacked on ${open.join(', ')}: merges after ${open.length > 1 ? 'them' : 'it'}. Its own change: \`git diff ${a.stack_base.slice(0, 12)}..${a.branch}\`.` : '';
  }

  /** A plan task's `checks` ([argv]); [] for anything else. */
  function taskChecks(a) {
    if (!a?.plan || !a.task || a.role !== 'impl') return [];
    const p = planRow(a.plan);
    const c = taskSpecOf(p, a.task)?.checks;
    return Array.isArray(c) ? c : [];
  }
  /** For the dashboard: what a plan task still waits on (waiting: to pass gate and review; afterwards: to merge). */
  function planWaits(a) {
    if (!a?.plan || ENDED.includes(a.state)) return null;
    return depsOf(a).filter(n => { const st = depState(a.plan, n); return a.state === 'waiting' ? st !== 'merged' && st !== 'cleared' : st !== 'merged'; });
  }

  /** A plan task passed gate and review on its reported head: tasks waiting on it may start from it. */
  function markCleared(a) {
    if (!a.plan || a.role !== 'impl' || !a.sha || kvGet(db, `cleared:${a.id}`) === a.sha) return;
    kvSet(db, `cleared:${a.id}`, a.sha);
    releasePlan(a.plan);
  }
  /** Before a plan task merges: true (and it waits) while a task it builds on hasn't merged. */
  function awaitDeps(a) {
    const open = openDeps(a);
    if (!open.length) return false;
    setStatus(a.id, `stacked: merges after ${open.join(', ')}`.slice(0, STATUS_MAX));
    return true;
  }
  /** Before any merge: its plan dependencies, then protected paths. */
  const awaitHolds = (a) => awaitDeps(a) || awaitProtect(a);

  // ---------- protected paths (PRD "Software Factory" part 3) ----------
  const PROTECT_DEFAULT = ['.github/**', '**/.env*'];
  /**
   * At report: the files of its change that match the repo's `protect` globs (default PROTECT_DEFAULT; a plan task's
   * own `paths` pre-allow theirs), and its size against `maxDiffLines`. Saved on the agent (null when nothing breaks them).
   */
  async function checkProtected(a) {
    const cfg = await repoConfig(a);
    const globs = Array.isArray(cfg.protect) ? cfg.protect.filter(g => typeof g === 'string') : PROTECT_DEFAULT;
    const max = Number.isFinite(cfg.maxDiffLines) && cfg.maxDiffLines > 0 ? cfg.maxDiffLines : null;
    const range = a.stack_base ? `${a.stack_base}..HEAD` : `origin/${a.base}...HEAD`;
    const files = (await git(a, ['diff', '--name-only', range])).split('\n').filter(Boolean);
    const p = a.plan && planRow(a.plan);
    const own = taskSpecOf(p, a.task)?.paths || [];
    const ownRes = own.map(globRegex);
    const res = globs.map(globRegex);
    const hit = files.filter(f => res.some(r => r.test(f)) && !ownRes.some(r => r.test(f)));
    let lines = null;
    if (max) {
      const stat = await git(a, ['diff', '--shortstat', range]);
      lines = [/(\d+) insertion/, /(\d+) deletion/].reduce((n, re) => n + Number(re.exec(stat)?.[1] || 0), 0);
    }
    const over = max && lines > max;
    const found = hit.length || over ? { sha: a.sha, files: hit.slice(0, 50), lines, max } : null;
    update(a.id, { protected: found ? JSON.stringify(found) : null });
    return found;
  }
  const protectOf = (a) => { try { return a.protected ? JSON.parse(a.protected) : null; } catch { return null; } };
  const protectWhy = (p) => [p.files.length && `touches protected ${p.files.slice(0, 5).join(', ')}${p.files.length > 5 ? ` and ${p.files.length - 5} more` : ''}`, p.max && p.lines > p.max && `changes ${p.lines} lines (max ${p.max})`].filter(Boolean).join('; ');
  /** True (and it waits, `[protected]` once per head) while its change breaks a protect rule nobody allowed. */
  function awaitProtect(a) {
    const p = protectOf(a);
    if (!p || p.sha !== a.sha || kvGet(db, `allowed:${a.id}`) === a.sha) return false;
    setStatus(a.id, `held: ${protectWhy(p)}`.slice(0, STATUS_MAX));
    if (kvGet(db, `protected-told:${a.id}`) !== a.sha) {
      kvSet(db, `protected-told:${a.id}`, a.sha);
      emit(a.delegator, a.id, 'protected', `${a.id} passed, but its change ${protectWhy(p)}: not merging. \`hauptling allow ${a.id}\` (or the dashboard's Allow) merges it; or reply to it with what to change.`, now(), { sha: a.sha, files: p.files, lines: p.lines, max: p.max });
      toast(a.id, { title: `${a.id} needs your OK to merge`, body: protectWhy(p), choices: [], links: null, dashboard: `${publicUrl}/` });
    }
    return true;
  }
  /** `hauptling allow`: the held merge goes on (for this reported head only). */
  async function allow({ agent }) {
    const a = mustAgent(agent);
    const p = protectOf(a);
    if (!p || p.sha !== a.sha) throw new Error(`${a.id} is not held for protected paths`);
    kvSet(db, `allowed:${a.id}`, a.sha);
    if (awaitingMerge(a) && !heldMerge(a.id)) await resumeMerge(agentRow(a.id));
    return { allowed: a.id, sha: a.sha };
  }
  /** A held merge goes on from where it waited: the CI path, a gate that is off, or a passed gate (else the gate's result merges). */
  async function resumeMerge(a) {
    if (a.gate === 'ci') return awaitHolds(a) ? null : delegatorRow(a.delegator).automerge ? autoMerge(a) : emitReady(a);
    if (a.gate === 'off' || (a.gate === 'push' && !delegatorRow(a.delegator).gate)) return land(a);
    const round = gateRound(a.id, a.sha);
    if (round.length && round.every(x => x.report?.status === 'pass')) return gatePassed(a);
  }

  /**
   * Moves a plan task whose dependencies have all merged onto base: `rebase --onto origin/<base> <stack_base>` keeps
   * only its own commits (the dependencies landed as squash merges, so their commits must go). Local repos merge
   * without squashing: nothing to move. Returns 'clean', 'conflict' (aborted; the stack is dropped, so the worker's own
   * rebase is final) or null (nothing to do, or its head moved since it reported).
   */
  async function restack(a) {
    if (!a.stack_base) return null;
    if (!githubSlug(a.repo)) { update(a.id, { stack: null, stack_base: null }); return null; }
    await git(a, ['fetch', '--quiet', 'origin', a.base]);
    if (REPORTED.includes(a.state) && await git(a, ['rev-parse', 'HEAD']) !== a.sha) return null;
    const r = await rebase(a, ['--onto', `origin/${a.base}`, a.stack_base]);
    update(a.id, { stack: null, stack_base: null });
    return r;
  }

  // ---------- mechanical conflicts (PRD "Software Factory" part 3) ----------
  /** Built-in generated files and the command that writes each again (run in the file's directory). */
  const REGENERATE = {
    '**/package-lock.json': ['npm', 'install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'],
    '**/pnpm-lock.yaml': ['pnpm', 'install', '--lockfile-only', '--ignore-scripts'],
    '**/yarn.lock': ['yarn', 'install', '--mode=update-lockfile'],
    '**/Cargo.lock': ['cargo', 'generate-lockfile'],
    '**/uv.lock': ['uv', 'lock'],
  };
  /**
   * `git rebase <args>` in the agent's clone. A stop whose conflicts are all in generated files (the repo's
   * `regenerate` globs, then REGENERATE) is finished here: each such file is taken from the new base and written again
   * by its command in the worker's container (only while it has one), then the rebase continues; up to 20 stops.
   * Returns 'clean' or 'conflict' (aborted).
   */
  async function rebase(a, args) {
    try { await git(a, ['rebase', '--quiet', ...args]); return 'clean'; } catch {}
    const cfg = await repoConfig(a).catch(() => ({}));
    const own = cfg.regenerate && typeof cfg.regenerate === 'object' && !Array.isArray(cfg.regenerate) ? cfg.regenerate : {};
    const rules = [...Object.entries(own), ...Object.entries(REGENERATE)]
      .filter(([g, argv]) => typeof g === 'string' && Array.isArray(argv) && argv.length && argv.every(x => typeof x === 'string'))
      .map(([g, argv]) => ({ re: globRegex(g), argv }));
    const live = Boolean(host.workerExec && a.slot && !a.parked && ['working', 'blocked', 'done'].includes(agentRow(a.id)?.state));
    for (let stop = 0; live && stop < 20; stop++) {
      const files = (await git(a, ['diff', '--name-only', '--diff-filter=U']).catch(() => '')).split('\n').filter(Boolean);
      if (!files.length) break;
      const plan = files.map(f => ({ f, rule: rules.find(r => r.re.test(f)) }));
      if (plan.some(x => !x.rule)) break;
      try {
        for (const { f, rule } of plan) {
          await git(a, ['checkout', '--ours', '--', f]); // during a rebase "ours" is the new base
          const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.';
          await host.workerExec(a.id, ['sh', '-c', 'cd "$1" && shift && exec "$@"', 'sh', dir, ...rule.argv], { timeout: 600e3 });
          await git(a, ['add', '--', f]);
        }
      } catch (e) {
        log(`rebase ${a.id}: regenerating ${files.join(', ')} failed: ${e.message}`);
        break;
      }
      try {
        await git(a, ['-c', 'core.editor=true', 'rebase', '--continue']);
        log(`rebase ${a.id}: regenerated ${files.join(', ')}`);
        return 'clean';
      } catch (e) {
        // `--continue` stopped at a later commit's conflicts: those are looked at next; anything else gives up.
        if (await git(a, ['diff', '--name-only', '--diff-filter=U']).catch(() => '')) continue;
        log(`rebase ${a.id}: continuing failed: ${e.message}`);
        break;
      }
    }
    await git(a, ['rebase', '--abort']).catch(() => {});
    return 'conflict';
  }
  /**
   * A PR that won't merge (conflicts with base) while its worker is reported: the broker rebases it onto base itself.
   * Clean (or only generated files in the way): pushed and gated again, a review approval kept. Else null.
   */
  async function rebaseReported(a) {
    if (!githubSlug(a.repo) || !REPORTED.includes(a.state) || a.stack_base || heldMerge(a.id)) return null;
    if (kvGet(db, `rebased:${a.id}`) === a.sha) return null; // its own rebase didn't merge either: the worker takes over
    await git(a, ['fetch', '--quiet', 'origin', a.base]);
    if (await git(a, ['rev-parse', 'HEAD']) !== a.sha) return null;
    if (await rebase(a, [`origin/${a.base}`]) !== 'clean') return null;
    if (await git(a, ['rev-parse', 'HEAD']) === a.sha) return null; // nothing moved: not a conflict a rebase fixes
    const sha = await pushBranch(a);
    kvSet(db, `rebased:${a.id}`, sha);
    const keep = approved(a);
    update(a.id, { sha, gate: null, ...(keep ? { review_sha: sha } : {}) });
    emit(a.delegator, a.id, 'rebased', `${a.id}: its PR conflicted with ${a.base}; the broker rebased it (${sha.slice(0, 8)}), gate runs again${keep ? ', review approval kept' : ''}`, now(), { sha });
    gate(a.id).catch(e => emit(a.delegator, a.id, 'gate-error', `${a.id}: ${e.message}`));
    return sha;
  }
  const restackHow = (a, from) => `run \`git rebase --onto origin/${a.base} ${from.slice(0, 12)}\` (it keeps only your own commits), resolve the conflicts, test, then report again`;
  /** A reported plan task after its last dependency merged: restacked, pushed and gated again (a clean move keeps its review approval). */
  async function restackReported(x, why) {
    const from = x.stack_base;
    const r = await restack(x);
    // Nothing to move (a local repo, which merges without squashing, or no stack): the held merge goes on, from the gate.
    if (!r) return gate(x.id).catch(e => emit(x.delegator, x.id, 'gate-error', `${x.id}: ${e.message}`));
    if (r === 'conflict') {
      reworkAgent(x.id, 'restack conflict');
      emit(x.delegator, x.id, 'restack-conflict', `${x.id}: ${why}; moving its commits onto ${x.base} conflicts, so it rebases itself and reports again`);
      await sendMail('hauptling', x.id, `${why}; moving your commits onto ${x.base} conflicts: ${restackHow(x, from)}`.slice(0, MAIL_MAX));
      return;
    }
    const a = agentRow(x.id);
    const sha = await pushBranch(a);
    const keep = approved(a);
    update(a.id, { sha, gate: null, ...(keep ? { review_sha: sha } : {}) });
    emit(a.delegator, a.id, 'restacked', `${a.id}: ${why}; moved onto ${a.base} (${sha.slice(0, 8)}), gate runs again${keep ? ', review approval kept' : ''}`);
    gate(a.id).catch(e => emit(a.delegator, a.id, 'gate-error', `${a.id}: ${e.message}`));
  }

  /** A plan task merged or was lost (from `update`): its dependents restack, start or are held; the plan may be done. */
  async function planChanged(planId, id, state) {
    const p = planRow(planId);
    const a = agentRow(id);
    if (!p || !a || taskAgent(planId, a.task)?.id !== id) return; // a replaced agent
    const mapName = mapOfBatch(p, a.task);
    // A lost leftovers follow-up: the rules spawn it again, or its lost event wakes (not [dep-lost]).
    if (TASK_LOST.includes(state) && followupOf(id)) return;
    if (mapName) return batchChanged(p, mapName, a, state);
    if (state === 'merged') {
      for (const x of dependentsOf(p, a.task)) {
        if (ENDED.includes(x.state) || TASK_LOST.includes(x.state) || x.state === 'waiting' || openDeps(x).length) continue;
        const why = `${a.task} (${a.id}), which it builds on, merged into ${a.base}`;
        if (REPORTED.includes(x.state)) await restackReported(x, why).catch(e => log(`restack ${x.id}: ${e.message}`));
        else if (x.stack_base) await sendMail('hauptling', x.id, `${a.task} (${a.id}), which your branch builds on, merged into ${x.base}. Keep working: when you report, your branch is moved onto ${x.base} for you.`.slice(0, MAIL_MAX));
      }
      releasePlan(planId);
      if (planTasks(p).every(t => taskAgent(planId, t.name)?.state === 'merged')) {
        db.prepare("UPDATE plans SET state = 'done', ended_at = ? WHERE id = ? AND state = 'active'").run(now(), planId);
        emit(p.delegator, null, 'plan-done', `plan ${planId}${p.title ? ` (${p.title})` : ''}: every task merged`, now(), { plan: planId });
      }
      return;
    }
    if (p.state !== 'active' || kvGet(db, `dep-lost:${id}`)) return;
    const held = dependentsOf(p, a.task).filter(x => !ENDED.includes(x.state) && !TASK_LOST.includes(x.state));
    if (!held.length) return;
    kvSet(db, `dep-lost:${id}`, now());
    emit(p.delegator, id, 'dep-lost', `${id} (plan ${planId}, task ${a.task}) ${state}; held until it is redone: ${held.map(x => `${x.task} (${x.id})`).join(', ')}. \`hauptling plan retry ${planId} ${a.task}\` redoes it; \`hauptling plan detach ${planId} <task>\` lets one go on without it; or kill them.`, now(), { plan: planId, task: a.task, state, held: held.map(x => ({ task: x.task, agent: x.id })) });
  }

  /** `hauptling plan show [P]`: the delegator's plans, or one plan's tasks. */
  function planShow({ delegator, plan }) {
    if (!plan) {
      const d = delegatorId(delegator);
      return { plans: db.prepare('SELECT id, title, state, created_at FROM plans WHERE delegator = ? ORDER BY created_at DESC LIMIT 20').all(d).map(p => ({ ...p, tasks: planTasks(planRow(p.id)).length })) };
    }
    const p = mustPlan(plan);
    return {
      plan: p.id, title: p.title, state: p.state, delegator: p.delegator,
      tasks: planTasks(p).map(t => {
        const a = taskAgent(p.id, t.name);
        const tw = a?.depends_on && a.state === 'waiting' ? agentRow(a.depends_on) : null;
        const status = a ? db.prepare('SELECT text FROM status WHERE identity = ?').get(tw?.id || a.id)?.text ?? null : null;
        return { task: t.name, agent: a?.id ?? null, state: a?.state ?? null, ...(tw ? { testWriter: tw.id, testWriterState: tw.state } : {}), dependsOn: t.dependsOn, paths: t.paths, ...(a?.pr_url ? { pr: a.pr_url } : {}), ...(status ? { status } : {}), ...(t.map ? { map: mapShow(p, t) } : {}) };
      }),
    };
  }

  /** The dashboard's plans for active interactive delegators, including those that ended in the last day. */
  function planPanel() {
    const since = new Date(Date.now() - 24 * 3600e3).toISOString();
    return db.prepare(`
      SELECT p.id FROM plans p JOIN delegators d ON d.id = p.delegator
      WHERE d.active = 1 AND d.kind IS NOT 'goal'
        AND NOT EXISTS (SELECT 1 FROM goals g WHERE g.plan = p.id)
        AND (p.state = 'active' OR (p.state IN ('done', 'cancelled') AND p.ended_at >= ?))
      ORDER BY p.created_at DESC, p.rowid DESC
    `).all(since).map(({ id }) => {
      const plan = planShow({ plan: id });
      return { ...plan, merged: plan.tasks.filter(t => t.state === 'merged').length };
    });
  }

  /** A map task in `plan show`: its kind, item count, batch size and batches (each with its agent). */
  function mapShow(p, t) {
    const rec = mapRec(p, t.name);
    const batches = (rec?.batches || []).map(b => {
      const a = taskAgent(p.id, b.name);
      const status = a ? db.prepare('SELECT text FROM status WHERE identity = ?').get(a.id)?.text ?? null : null;
      return { task: b.name, agent: a?.id ?? null, state: a?.state ?? null, items: b.items.length, ...(a && followupOf(a.id) ? { followup: true } : {}), ...(a?.pr_url ? { pr: a.pr_url } : {}), ...(status ? { status } : {}) };
    });
    if (t.map.script) {
      const f = rec?.followup && agentRow(rec.followup);
      // A script map: where its run is (queued, sample, full, sample-failed, reported), its counts and digest, the kept ledger.
      return { kind: 'script', batches, ...(rec ? { state: rec.state, version: rec.version || 1, ...(rec.items ? { items: rec.items.length } : {}) } : {}), ...(t.map.itemsFrom ? { itemsFrom: t.map.itemsFrom } : {}),
        ...(rec?.counts ? { counts: rec.counts } : {}), ...(rec?.digest ? { digest: rec.digest } : {}), ...(rec?.ledger ? { ledger: rec.ledger } : {}), ...(rec?.error ? { error: rec.error } : {}),
        ...(f ? { followup: { agent: f.id, state: f.state } } : {}) };
    }
    return { kind: 'items', batch: batchSize(t), items: rec?.items ?? t.map.items?.length ?? null, ...(t.map.itemsFrom ? { itemsFrom: t.map.itemsFrom } : {}), ...(rec?.error ? { error: rec.error } : {}), batches };
  }

  /** The dashboard's map block for an agent of a map task (its own row, a batch: `batchTask`, or a follow-up: `isFollowup`), else null. */
  function mapPanel(a) {
    const p = a?.plan && a.task && planRow(a.plan);
    if (!p) return null;
    const name = mapOfBatch(p, a.task) || a.task;
    const t = planTasks(p).find(x => x.name === name);
    if (!t?.map) return null;
    return { task: name, ...(name !== a.task ? { batchTask: a.task } : {}), ...(followupOf(a.id) ? { isFollowup: true } : {}), ...mapShow(p, t) };
  }

  /** `hauptling plan retry P TASK`: respawn a lost task, or an exited task of an interactive plan. Dependents follow the task name. */
  async function planRetry(args) {
    const a = taskAgent(mustPlan(args.plan).id, args.task);
    if (a?.state !== 'exited') return retryLost(args);
    // Giving up an exited worker drops its clone: first make sure its replacement would be accepted.
    await retryLost(args, true);
    await giveUpExited(a);
    return retryLost(args);
  }
  /** `dry`: validate an interactive plan's exited worker and roll back the replacement spawn. */
  async function retryLost({ plan, task, vendor, model, brief }, dry = false) {
    const p = mustPlan(plan);
    if (p.state !== 'active') throw new Error(`Plan ${p.id} is ${p.state}`);
    const tasks = planTasks(p);
    const t = taskSpecOf(p, task);
    if (!t) throw new Error(`Plan ${p.id} has no task ${task} (has: ${tasks.map(x => x.name).join(', ')})`);
    const cur = taskAgent(p.id, task);
    if (cur && !TASK_LOST.includes(cur.state)) {
      const goal = delegatorRow(p.delegator)?.kind === 'goal' || db.prepare('SELECT 1 FROM goals WHERE plan = ?').get(p.id);
      if (goal || !dry || cur.state !== 'exited') {
        const states = goal ? 'killed, failed or closed' : 'killed, failed, closed or exited';
        throw new Error(`${task} is ${cur.state} (${cur.id}): retry is for a ${states} task`);
      }
    }
    if (cur && followupOf(cur.id)) { // a lost leftovers follow-up: spawned again, its brief and start kept
      if (brief != null && !String(brief).trim()) throw new Error('Brief is empty');
      const r = await spawnFollowup(cur, 'leftovers-lost', { retry: true, dry, vendor, model, brief });
      if (!r) throw new Error(`${task}'s follow-up ${cur.id} can't be spawned again now`);
      return r;
    }
    const mapName = mapOfBatch(p, task);
    if (mapName) return batchRetry(p, mapName, task, cur, { vendor, model, brief, dry });
    const spec = { ...t };
    if (model) { spec.model = model; if (!vendor) delete spec.vendor; }
    if (vendor) spec.vendor = vendor;
    if (brief != null) {
      if (!String(brief).trim()) throw new Error('Brief is empty');
      // A map task's --brief is its batches' brief.
      if (spec.map) { if (spec.map.script) throw new Error(`${task} is a script map: amend the plan to change it`); spec.map = { ...spec.map, brief: String(brief) }; }
      else { spec.brief = String(brief); delete spec.goal; delete spec.acceptance; delete spec.notes; }
    }
    await readPlanSlots();
    const made = retryRows(p.id, task, cur, dry, () => {
      const r = spawnRows(taskSpawn(p.delegator, p.id, spec, t.dependsOn.length > 0, planReqs(p)));
      db.prepare('UPDATE plans SET tasks = ? WHERE id = ?').run(JSON.stringify(planTasks(planRow(p.id)).map(x => (x.name === task ? spec : x))), p.id);
      return r;
    });
    if (dry) return null;
    if (cur) kvDel(db, `dep-lost:${cur.id}`);
    if (t.dependsOn.length) setStatus(made.tw?.id || made.id, `waiting: for ${t.dependsOn.join(', ')}`.slice(0, STATUS_MAX));
    releasePlan(p.id);
    await startQueued(p.delegator);
    const now_ = agentRow(mail.resolve(db, made.id));
    return { plan: p.id, task, id: now_.id, replaces: cur?.id ?? null, state: now_.state };
  }
  /**
   * A retry's replacement rows, made in one transaction that rechecks the plan and task: both may have changed
   * while the retry waited (a cancel, another retry). `dry` rolls it all back and returns null.
   */
  function retryRows(planId, task, cur, dry, make) {
    const rollback = Symbol('dry run');
    try {
      return allOrNothing(() => {
        const p = planRow(planId);
        if (p.state !== 'active') throw new Error(`Plan ${p.id} is ${p.state}`);
        const now_ = taskAgent(planId, task);
        if (!taskSpecOf(p, task) || now_?.id !== cur?.id || (now_ && !TASK_LOST.includes(now_.state) && !(dry && now_.state === 'exited'))) throw new Error(`${task} changed meanwhile: not retried`);
        const out = make();
        if (dry) throw rollback;
        return out;
      });
    } catch (e) {
      if (e === rollback) return null;
      throw e;
    }
  }
  /** An exited worker still holds its slot: it is killed (on its host) before its task is retried. */
  async function giveUpExited(a) {
    if (a.host !== 'hub' && hub) {
      await onItsHost('kill', kill)({ agent: a.id });
      if (!ENDED.includes(agentRow(a.id).state)) update(a.id, { state: 'killed', idle: 0 }); // its state isn't mirrored yet
    } else {
      await lifecycle(a.id, async x => {
        if (x.state !== 'exited') throw new Error(`${x.task} is ${x.state} (${x.id}) now: not retried`);
        await cleanup(x, 'killed', { resumeQueue: false });
      });
    }
  }
  /** A lost batch of a map task, spawned again (its `--vendor/--model/--brief` kept for later retries of it). */
  async function batchRetry(p, mapName, task, cur, { vendor, model, brief, dry }) {
    const rec = mapRec(p, mapName);
    if (!rec?.batches?.length) throw new Error(`Map task ${mapName} has no batches now: retry ${mapName} itself`);
    if (brief != null && !String(brief).trim()) throw new Error('Brief is empty');
    const batches = rec.batches.map(b => {
      if (b.name !== task) return b;
      const nb = { ...b };
      if (model) { nb.model = model; if (!vendor) delete nb.vendor; }
      if (vendor) nb.vendor = vendor;
      if (brief != null) nb.brief = String(brief);
      return nb;
    });
    const t = planTasks(p).find(x => x.name === mapName);
    await readPlanSlots();
    const made = retryRows(p.id, task, cur, dry, () => {
      setMap(p.id, mapName, { ...mapRec(planRow(p.id), mapName), batches });
      return spawnRows(taskSpawn(p.delegator, p.id, batchSpec(t, batches.find(b => b.name === task), batches.length), false, planReqs(p)));
    });
    if (dry) return null;
    if (cur) kvDel(db, `dep-lost:${cur.id}`);
    await startQueued(p.delegator);
    const now_ = agentRow(mail.resolve(db, made.id));
    return { plan: p.id, task, id: now_.id, replaces: cur?.id ?? null, state: now_.state };
  }

  /** `hauptling plan detach P TASK`: the task drops its dependencies and goes on from base (moved there when it reports). */
  async function planDetach({ plan, task }) {
    const p = mustPlan(plan);
    const tasks = planTasks(p);
    const t = tasks.find(x => x.name === task);
    if (!t) throw new Error(`Plan ${p.id} has no task ${task}`);
    if (!t.dependsOn.length) throw new Error(`${task} depends on nothing`);
    const dropped = t.dependsOn;
    db.prepare('UPDATE plans SET tasks = ? WHERE id = ?').run(JSON.stringify(tasks.map(x => (x.name === task ? { ...x, dependsOn: [] } : x))), p.id);
    const a = taskAgent(p.id, task);
    if (a) kvDel(db, `stack-wait:${a.id}`);
    releasePlan(p.id);
    if (a && REPORTED.includes(a.state)) await restackReported(a, `detached from ${dropped.join(', ')}`);
    return { plan: p.id, task, dropped, agent: a?.id ?? null };
  }

  /** `hauptling plan cancel P [--all]`: kills its unstarted tasks (with --all, every unmerged one); merged work stays. */
  async function planCancel({ plan, all = false }) {
    const p = mustPlan(plan);
    if (p.state !== 'active') throw new Error(`Plan ${p.id} is ${p.state}`);
    db.prepare("UPDATE plans SET state = 'cancelled', ended_at = ? WHERE id = ?").run(now(), p.id);
    const rows = db.prepare('SELECT * FROM agents WHERE plan = ?').all(p.id);
    const victims = rows.filter(a => (all ? ![...ENDED, 'failed'].includes(a.state) : ['queued', 'waiting'].includes(a.state)));
    const killed = [];
    for (const a of victims) {
      try { await kill({ agent: a.id }); killed.push(a.id); } catch (e) { log(`plan cancel ${a.id}: ${e.message}`); }
    }
    const left = rows.filter(a => !victims.includes(a) && ![...ENDED, 'failed'].includes(a.state)).map(a => a.id);
    emit(p.delegator, null, 'plan-cancelled', `plan ${p.id} cancelled: ${killed.length} killed${left.length ? `; still running to merge: ${left.join(', ')}` : ''}`);
    return { plan: p.id, killed, running: left };
  }

  // ---------- goals (PRD "Software Factory", part 4) ----------
  // A goal is a delegator of kind 'goal' with no CLI: its events go to this engine (after the rules engine), which
  // drives a planner worker (role 'plan'), the plan's tasks, a final gate on base and a final reviewer (role 'verify').
  const goalRow = (id) => db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
  const mustGoal = (id) => {
    const g = goalRow(String(id || ''));
    if (g) return g;
    const act = db.prepare("SELECT id FROM goals WHERE state NOT IN ('done', 'killed') ORDER BY created_at").all();
    if (!id && act.length === 1) return goalRow(act[0].id);
    throw new Error(id ? `No goal ${id}` : act.length ? `Several goals are live: ${act.map(x => x.id).join(', ')}; name one` : 'No live goal');
  };
  const goalOf = (d) => (d && delegatorRow(d)?.kind === 'goal' ? goalRow(d) : null);
  const goalJson = (text, fallback) => { try { return JSON.parse(text ?? 'null') ?? fallback; } catch { return fallback; } };
  function goalSet(id, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE goals SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map(k => (fields[k] != null && typeof fields[k] === 'object' ? JSON.stringify(fields[k]) : fields[k])), now(), id);
    bus.emit('goals');
    return goalRow(id);
  }
  const goalAgents = (g) => db.prepare('SELECT * FROM agents WHERE delegator = ? ORDER BY created_at').all(g.id);
  /** Every worker of the goal counts: planner, implementers, test writers, reviewers, fix tasks, final reviewer. */
  function goalSpend(g) {
    const sum = { usd: 0, tokens: 0, priced: true };
    for (const a of goalAgents(g)) {
      const s = goals.agentSpend(goalJson(a.usage, null));
      sum.usd += s.usd; sum.tokens += s.tokens; sum.priced &&= s.priced;
    }
    sum.usd = Math.round(sum.usd * 10000) / 10000;
    return sum;
  }
  const goalPointRows = (g) => db.prepare('SELECT vendor, window, points, expires_at FROM goal_points WHERE goal = ?').all(g.id);
  const goalBudget = (g) => goals.budgetUse(g, goalSpend(g), goals.pointCaps(g) ? goalPointRows(g) : []);
  /**
   * Point caps: the enabled vendors a goal's new tasks may start on now, { room, capped, resumeAt, use } (null: no
   * point caps, or a person drives it).
   */
  function goalRoom(g) {
    const caps = goals.pointCaps(g);
    if (!caps || g.state === 'adopted') return null;
    const use = goals.pointsUse(caps, goalPointRows(g));
    return { ...goals.pointsRoom(use, enabledVendors(models())), use };
  }
  /** A queued agent whose goal has spent its points on the agent's vendor (`room`: its goal's goalRoom). */
  const pointsCapped = (a, room = goalRoom(goalOf(a.delegator))) => Boolean(room) && a.vendor !== 'local' && !room.room.includes(a.vendor); // local costs no points
  /**
   * A queued goal agent at its goal's cap on its vendor moves to the next enabled vendor with room under the caps
   * and a free slot here, at the same tier (a rotation-chosen one as the rotation would pick). The planner (it
   * prefers Claude) and an unparking agent wait instead.
   */
  function pointsRevendor(a, room, drow, hubGpu) {
    if (a.unpark || a.role === 'plan' || changing.has(a.id)) return null;
    const cfg = models();
    const opts = goalJson(a.auto, null);
    const tier = cfg.vendors[a.vendor]?.models.find(m => m.id === a.model)?.tier;
    for (const vendor of vendorsAfter(cfg, a.vendor).filter(v => room.room.includes(v))) {
      let entry, effort;
      try {
        const list = cfg.vendors[vendor]?.models || [];
        entry = opts ? checkTier(cfg, vendor, pick(cfg, vendor, opts.mode, opts.difficulty), opts.allowTier)
          : [...list].sort((x, y) => Math.abs(x.tier - tier) - Math.abs(y.tier - tier) || x.tier - y.tier)[0];
        if (!entry) continue;
        effort = effortFor(cfg, vendor, entry, opts?.effort ?? undefined);
      } catch (e) { log(`points: ${a.id} can't move to ${vendor}: ${e.message}`); continue; }
      const moved = { ...a, vendor, model: entry.id, effort };
      if (!roomy(vendor, entry.id)) continue;
      const place = placements(moved, drow, hubGpu).find(p => p.name === 'hub');
      if (!place) continue;
      return shift(a, moved, place, `points: goal ${a.delegator} is at its ${a.vendor} cap`);
    }
    return null;
  }
  const blocksOf = (g) => goalJson(g.blocks, []);
  /**
   * Opens a block (banner, toast; a comment on the goal's issue). One per kind and agent. `pause`: it clears by
   * itself (point caps until a window resets): a `goal-paused` event only, no toast or comment.
   */
  function goalBlock(g, kind, text, agent = null, { pause = false } = {}) {
    g = goalRow(g.id);
    const list = blocksOf(g);
    if (list.some(b => b.kind === kind && (b.agent || null) === agent)) return;
    goalSet(g.id, { blocks: [...list, { kind, text: String(text).slice(0, 400), agent, at: now(), ...(pause ? { pause: true } : {}) }] });
    if (pause) return emit(g.id, agent, 'goal-paused', `goal ${g.id} paused (${kind}): ${text}`, now(), { goal: g.id, block: kind });
    emit(g.id, agent, 'goal-blocked', `goal ${g.id} blocked (${kind}): ${text}`, now(), { goal: g.id, block: kind });
    toast(agent, { title: `Goal ${g.id} needs you`, body: String(text).slice(0, 300), choices: [], links: null, dashboard: `${publicUrl}/` });
    goalIssueComment(g, `**Hauptling: goal blocked (${kind})**\n\n${text}`);
  }
  /** Blocks that hold a goal's new starts. */
  const HOLDING = ['budget', 'points'];
  function goalUnblock(g, kind, agent) {
    g = goalRow(g.id);
    const list = blocksOf(g);
    const left = list.filter(b => !(b.kind === kind && (agent === undefined || (b.agent || null) === agent)));
    if (left.length !== list.length) goalSet(g.id, { blocks: left });
    if (kind === 'points' && left.length !== list.length) emit(g.id, null, 'goal-resumed', `goal ${g.id} resumed: a vendor has room under its point caps again`, now(), { goal: g.id });
    if (HOLDING.includes(kind) && left.length !== list.length) later(`goal ${g.id}: start`, () => startQueued(g.id));
  }
  function goalIssueComment(g, body) {
    const slug = githubSlug(g.repo);
    if (!g.issue || !slug || !github.issueComment) return;
    Promise.resolve(github.issueComment(slug, g.issue, body.slice(0, 60000))).catch(e => log(`goal ${g.id}: issue comment: ${e.message}`));
  }
  /** startQueued holds a goal's queue: killed, done, paused, out of budget or points (not while a person drives it). */
  function goalHolds(d) {
    const g = goalOf(d);
    if (!g) return false;
    if (g.state === 'done') return !goalJson(g.review, null)?.followup?.budget; // its follow-up task may run
    if (g.state === 'killed') return true;
    if (g.state === 'adopted') return false;
    return Boolean(g.paused) || blocksOf(g).some(b => HOLDING.includes(b.kind));
  }
  /** Vendors with a model whose price models.json doesn't know: a `$` budget can't count them. */
  const unpricedVendors = () => { const cfg = models(); return enabledVendors(cfg).filter(v => cfg.vendors[v].models.some(m => m.usd_in == null || m.usd_out == null)); };
  /** The planner's model: `--planner-model`, else Claude's top tier. */
  function plannerModel(cfg, want) {
    if (isDisabled(cfg, 'claude')) throw new Error('The planner runs on Claude, which is disabled: `hauptling vendor enable claude`');
    if (want) return findModel(cfg, 'claude', want);
    const list = cfg.vendors.claude?.models || [];
    if (!list.length) throw new Error('models.json has no Claude models for the planner');
    const top = Math.max(...list.map(m => m.tier));
    return list.find(m => m.tier === top);
  }

  /** `hauptling goal start`: the goal's delegator, its row, and its planner. */
  async function goalStart({ spec, issue, repo, base = '', title, max = 3, approvePlan = false, approveAmendments = false, budget = null, plannerModel: want = null }) {
    if (satellite) throw new Error('This broker is a satellite: start goals on the hub');
    if (!repo) throw new Error('--repo is required (GitHub owner/name or URL, or a local path)');
    checkHost('hub', repo);
    const slug = githubSlug(repo);
    if (issue != null) {
      if (!slug) throw new Error('--issue needs a GitHub repo');
      const n = Number(issue);
      if (!Number.isInteger(n) || n <= 0) throw new Error('--issue takes an issue number');
      const it = await github.issueView(slug, n);
      spec = `# ${it.title}\n\n${it.body || ''}`.trim();
      title ||= it.title;
      issue = n;
    } else issue = null;
    if (!spec || !String(spec).trim()) throw new Error('A goal needs --spec FILE or --issue N');
    spec = String(spec).slice(0, 60000);
    const b = goals.parseBudget(budget, Object.keys(models().vendors));
    if (b?.usd) {
      const unpriced = unpricedVendors();
      if (unpriced.length) throw new Error(`A dollar budget can't count ${unpriced.join(', ')}: models.json has no prices for some of its models. Give the budget in tokens ("5M"), or \`hauptling vendor disable ${unpriced[0]}\``);
    }
    if (!(Number.isInteger(Number(max)) && Number(max) >= 1 && Number(max) <= 20)) throw new Error('--max must be 1–20');
    const cfg = models();
    const pm = plannerModel(cfg, want);
    const id = `g_${hex(3)}`;
    title = String(title || spec.match(/^#+\s*(.+)$/m)?.[1] || spec.trim().split('\n')[0]).slice(0, 100);
    allOrNothing(() => {
      db.prepare("INSERT INTO delegators (id, cli, repo, max_agents, gate, automerge, created_at, host, review, review_order, fix_rounds, rules, kind) VALUES (?, NULL, ?, ?, 1, 1, ?, 'hub', 1, 'after-gate', 3, 1, 'goal')").run(id, repo, Number(max), now());
      db.prepare('INSERT INTO goals (id, title, repo, base, spec, issue, state, approve_plan, approve_amend, budget_usd, budget_tokens, budget_points, planner_model, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, title, repo, base || '', spec, issue, 'planning', approvePlan ? 1 : 0, approveAmendments ? 1 : 0, b?.usd ?? null, b?.tokens ?? null, b?.points ? JSON.stringify(b.points) : null, pm.id, now(), now());
    });
    const p = spawnPlanner(goalRow(id));
    emit(id, null, 'goal-started', `goal ${id} (${title}) on ${repo}: planner ${p.id} (claude ${p.model}) reads the spec${approvePlan ? '; its plan waits for your approval' : ''}${approveAmendments ? '; its amendments wait for your approval' : ''}${b ? `; budget ${goals.budgetText(goalRow(id))}` : ''}`, now(), { goal: id });
    await startQueued(id);
    return { goal: id, title, planner: p.id, model: p.model, state: 'planning' };
  }

  /** A planner row, queued ahead of the goal's tasks. `digest`: a fresh planner's start (the old one's cache went cold). */
  function spawnPlanner(g, { digest = null } = {}) {
    const cfg = models();
    const entry = plannerModel(cfg, g.planner_model);
    const id = `claude_${sanitizeModel(entry.id)}_${hex(3).slice(0, 5)}`;
    const front = db.prepare('SELECT COALESCE(MIN(priority), 1) - 1 n FROM agents WHERE delegator = ?').get(g.id).n;
    db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, test_writer, state, token, created_at, updated_at, role, effort, want_host, priority)
      VALUES (?, ?, 'claude', ?, ?, ?, ?, ?, ?, 0, 'queued', ?, ?, ?, 'plan', ?, 'hub', ?)`).run(
      id, g.id, entry.id, g.repo, g.base || '', `hl/${id}`, g.spec, `Plan: ${g.title}`.slice(0, 72), token(), now(), now(), effortFor(cfg, 'claude', entry), front);
    mail.addIdentity(db, id, 'claude', sanitizeModel(entry.id), g.repo);
    if (digest) kvSet(db, `planner-digest:${id}`, digest);
    goalSet(g.id, { planner: id });
    return { id, model: entry.id };
  }

  /** The planner's brief: what it is for, its verbs, the spec (and a fresh planner's digest). */
  function plannerBrief(a) {
    const g = goalRow(a.delegator);
    const digest = kvGet(db, `planner-digest:${a.id}`);
    return `# Planner for goal ${g.id}: ${g.title}

You plan and steer an unattended goal: the spec below becomes merged PRs, written by other workers. You don't write the code: don't edit tracked files, commit or push. Your clone is a read-only checkout of ${g.base || 'the base branch'}, moved to its latest commit whenever you are woken; read the code there.

1. Read the spec and the code. Number the spec's requirements R1…Rn, each one checkable.
2. Write the plan as JSON to .hauptling/plan.json: {"title": "…", "requirements": [{"id": "R1", "text": "…"}], "tasks": [ … ]}. Per task:
   - "name" (letters, digits, - or _), "goal" (what to do), "acceptance" (how to tell it is done), "notes" (optional),
   - "paths": the repo paths or globs it changes (tasks that may run at the same time must not share them),
   - "dependsOn": task names it builds on (it starts from their heads once they pass gate and review),
   - "covers": the requirement ids it delivers (every requirement must be covered),
   - "difficulty": easy | normal | hard (picks the model; "model" overrides),
   - "checks" (optional): up to 5 test commands, each a list of strings, that the gate runs beside the repo's tests. Each must fail on the task's start point and pass on its head, so name the tests the task adds.
   - "map" (optional), for the same change over many items (files, endpoints, records): {"items": ["…", …], "brief": "what to do to each item"}, or {"itemsFrom": ["git", "ls-files", "src/*.js"], "brief": "…"} (its output lines are the items, listed when the task starts), plus optional "batch" (items per worker; default by difficulty: easy 20, normal 10, hard 5). The task fans out into one worker task per batch, named TASK.1, TASK.2, …; tasks depending on it start once every batch merged. Each batch gets the task's paths and checks, so checks must pass per batch. For a change a script can make with no judgment (a rename, a codemod, a generated file per item), {"script": "export default async function ({ map, sh, items }) { … }"} instead of "brief" runs it as a Flow with no model and no tokens (\`hauptling flow help\` shows the API; "items"/"itemsFrom" arrive as \`items\`): on a sample of 5 items first, then on all; its changes become the task's PR. A sample that isn't clean comes back to you: fix the script and resubmit it alone with \`hauptling goal map-script TASK FILE\`. Items a script map or a batch leaves (failed, need a look) go to one follow-up worker on the same task by rule; you hear only if that follow-up is lost twice. Dependents get the map's digest at .hauptling/maps/TASK/digest.txt. A script map costs no tokens; an item map is estimated per batch.
3. Submit it: \`hauptling goal submit .hauptling/plan.json\`. Problems come back at once: fix the file and submit again.${g.approve_plan ? ' The user approves the plan before it starts (you may get a revision request by mail).' : ''}${g.approve_amend ? ' Amendments wait for the user\'s approval before they apply, unless small (you may get a revision request by mail).' : ''}
4. Write .hauptling/notes.md: what you decided and why, for a planner that may take over from you later. Then end your turn.

You are woken by mail when the goal needs judgment: a worker's question, a task stuck or lost twice, a review that won't approve, a partial report, the final review's gaps. \`hauptling goal status\` shows the whole state. Act, update notes.md, end your turn. Your verbs (this goal's tasks only):
- \`hauptling goal mail TASK "text"\` tells a task's worker something (it answers its question; at most 300 characters, longer is refused).
- \`hauptling goal retry TASK [--model M] [--brief FILE]\` redoes a lost task (at most ${g.retry_limit} retries per task); \`hauptling goal detach TASK\` lets it go on without its dependencies; \`hauptling goal cancel-task TASK\` drops an unstarted task.
- \`hauptling goal submit FILE\` with the whole changed plan is an amendment (${g.amend_limit} per goal): keep the names of tasks that started; new and unstarted tasks take the new version.
You can't merge, kill running work or change settings. Blocked on something only the user can decide: \`hauptling ask "…" --choice "A" --choice "B"\`, then end your turn.

## Spec

${g.spec.trim()}${digest ? `\n\n---\n\n${digest}` : ''}

---
Hauptling worker notes: you are ${a.id}, the planner of goal ${g.id}. Work only in this clone; write only under .hauptling/.`;
  }

  /** A diff from a reviewer's clone as a brief shows it, or how to read it when git can't give it. */
  async function diffFor(r, range) {
    try { return diffBlock(await git(r, ['diff', range]), { more: `\`git diff ${range} -- <file>\`` }); }
    catch (e) { return `Not included (${shortError(e.message)}): run \`git diff --stat ${range}\`, then the hunks you need.`; }
  }
  /**
   * What a reviewer's brief carries up front: the diff of what it reviews and the facts already computed for it.
   * A final reviewer's `mixed`: commits of others between the goal's first and last commit on base.
   */
  async function reviewContext(a) {
    if (a.role === 'review') {
      const impl = agentRow(a.depends_on);
      if (!impl) return null;
      const range = impl.stack_base ? `${impl.stack_base.slice(0, 12)}..HEAD` : `origin/${a.base}...HEAD`;
      return { diff: await diffFor(a, range), facts: factsNow(a) };
    }
    const v = verifyRange(goalRow(a.delegator));
    if (!v) return null;
    let mixed = null;
    if (v.commits) {
      const all = await git(a, ['rev-list', v.range]).then(x => x.split('\n').filter(Boolean), () => []);
      const others = all.filter(c => !v.commits.some(g => g.startsWith(c) || c.startsWith(g)));
      if (others.length) mixed = `${others.length} commit${others.length === 1 ? '' : 's'}`;
    }
    return { diff: await diffFor(a, v.range), facts: factsNow(a), mixed };
  }
  /**
   * A PR reviewer's round file, `.hauptling/round-<n>.md` in its clone: the diff since its last verdict and the facts
   * (PRD "Fewer, smaller turns" item 1). Mail is typed into the CLI, so the round mail points here instead.
   */
  async function writeRound(r, a, facts) {
    const round = a.review_round || 1;
    const prev = db.prepare('SELECT sha FROM reviews WHERE agent = ? ORDER BY id DESC LIMIT 1').get(a.id)?.sha;
    const full = a.stack_base ? `${a.stack_base.slice(0, 12)}..HEAD` : `origin/${a.base}...HEAD`;
    const since = prev && prev !== a.sha ? `${prev.slice(0, 12)}..HEAD` : null;
    const ok = since ? await git(r, ['cat-file', '-e', `${prev}^{commit}`]).then(() => true, () => false) : false;
    const range = ok ? since : full;
    const text = `# Review round ${round} of ${a.id} (head ${String(a.sha).slice(0, 8)})

${ok ? `The change since your last verdict (on ${prev.slice(0, 8)}) is below; the whole change: \`git diff ${full}\`.` : `${prev ? `Your last verdict's head (${prev.slice(0, 8)}) is gone (rebased): the` : 'The'} whole change is below.`} Check your earlier findings were addressed (\`hauptling review show\`), then give your verdict.

## Review facts

${factsSection({ facts, factsLate: !facts })}

## The change (\`git diff ${range}\`)

${await diffFor(r, range)}
`;
    const path = `${r.dir}/.hauptling/round-${round}.md`;
    await host.run(r.slot, ['sh', '-c', 'mkdir -p "$(dirname "$0")" && cat > "$0"', path], { input: text });
    return `.hauptling/round-${round}.md`;
  }
  /** The final reviewer's range (short shas): the previous final review's head..this one's (incremental), else the goal's commits. */
  function verifyRange(g) {
    const fin = goalJson(g?.final, {});
    const inc = fin.incremental;
    if (inc?.from) { const to = inc.to || fin.sha; return to ? { range: `${inc.from.slice(0, 12)}..${to.slice(0, 12)}`, sha: to } : null; }
    const c = fin.commits || [];
    return c.length ? { range: `${c[0].slice(0, 12)}^..${c.at(-1).slice(0, 12)}`, sha: c.at(-1), commits: c } : null;
  }
  /** The final reviewer's brief: the requirements, and the goal's own squash commits on base (incremental: the previous gaps and the diff since). */
  function verifierBrief(a) {
    const g = goalRow(a.delegator);
    const reqs = goalJson(g.requirements, []);
    const fin = goalJson(g.final, {});
    const commits = fin.commits || [];
    const inc = fin.incremental;
    const severity = `Give each gap a "severity":
- "blocking": a requirement not met, a regression, data loss, a security problem. E.g. the endpoint the spec asks for is missing; an existing command now crashes; a migration drops rows; a token is logged.
- "minor": an edge case unlikely in practice, polish, a legacy-data corner case, a missing extra test. E.g. a message is worded oddly; a record written by a version two releases old isn't migrated; a branch has no test of its own.
Only blocking gaps send the goal back for another round; minor ones go to one follow-up task after the goal is done.`;
    const ending = `then run \`hauptling goal verdict --file .hauptling/verdict.json\` and end your turn. A gap needs a reason the planner can act on.`;
    const footer = `---
Hauptling worker notes: you are ${a.id}, the final reviewer of goal ${g.id}. Work only in this clone.`;
    // The review facts and the diff, up front (PRD "Fewer, smaller turns" item 1); without them, the commands.
    const extra = (cmd) => (a.ctx ? `
## Review facts

${factsSection(a.ctx)}

## The change (\`${cmd}\`)

${a.ctx.diff || `Not included: run \`${cmd.replace(/^git diff /, 'git diff --stat ')}\`, then the hunks you need.`}
` : '');
    if (inc) {
      const from = inc.from.slice(0, 12), to = (inc.to || 'HEAD').slice(0, 12);
      const byId = new Map(reqs.map(r => [r.id, r.text]));
      return `# Final review of goal ${g.id}: ${g.title} (incremental)

The previous final review of this goal found the gaps below, and a small amendment answered them. Its tasks have merged and the full test suite passes on ${g.base}. Your clone is at the latest ${g.base}. Don't edit, commit or push.

Check only two things: that each gap below is closed, and that the change since that review breaks nothing. The change: \`git diff ${from}..${to}\` (commits: \`git log --oneline ${from}..${to}\`). Don't re-check the other requirements: the previous review found them met.

## Gaps of the previous review

${inc.gaps.map(x => `- ${x.id}${byId.has(x.id) ? ` (${byId.get(x.id)})` : ''}: ${x.reason}`).join('\n')}

Write your verdict as JSON to .hauptling/verdict.json: one entry per gap above, [{"id": "${inc.gaps[0]?.id || 'R1'}", "met": true, "reason": "…"}] or [{"id": "…", "met": false, "severity": "blocking", "reason": "what is still missing or wrong"}]. Add an entry for another requirement only if the change breaks it. ${ending}

${severity}

${BATCH_RULES}

## All requirements, for reference

${reqs.map(r => `- ${r.id}: ${r.text}`).join('\n')}
${extra(`git diff ${from}..${to}`)}
${footer}`;
    }
    const range = verifyRange(g);
    const rangeText = commits.length ? `The goal's commits on ${g.base}, oldest first: ${commits.map(c => c.slice(0, 12)).join(', ')}. ${a.ctx?.mixed ? `Other commits sit between them on ${g.base} (${a.ctx.mixed}), so the diff below holds those too: \`git show\` each goal commit to tell them apart.` : a.ctx ? 'The diff below is all of them.' : `If \`git log --oneline ${commits[0].slice(0, 12)}^..HEAD\` shows only them, read them as one diff (\`git diff ${commits[0].slice(0, 12)}^..${commits.at(-1).slice(0, 12)}\`); otherwise read each with \`git show\`.`}` : 'The goal\'s commits are on the base branch; `git log` shows them.';
    return `# Final review of goal ${g.id}: ${g.title}

Every task of this goal has merged and the full test suite passes on ${g.base}. Your clone is at the latest ${g.base}. Judge, for each requirement below, whether the code now meets it. Don't edit, commit or push.
${rangeText}

Write your verdict as JSON to .hauptling/verdict.json: [{"id": "R1", "met": true, "reason": "…"}, {"id": "R2", "met": false, "severity": "blocking", "reason": "what is missing or wrong"}], one entry per requirement, ${ending}

${severity}

## Requirements

${reqs.map(r => `- ${r.id}: ${r.text}`).join('\n')}

## Spec

${g.spec.trim()}

${BATCH_RULES}
${extra(range ? `git diff ${range.range}` : 'git log')}
${footer}`;
  }

  /** A planner's or final reviewer's clone moved to the latest base (the broker fetches: workers hold no credentials). */
  async function syncToBase(a) {
    await git(a, ['fetch', '--quiet', 'origin']);
    await git(a, ['checkout', '--quiet', '--force', '-B', a.branch, `origin/${a.base}`]);
  }
  const lastSeen = (a) => Math.max(Date.parse(db.prepare('SELECT seen_at FROM identities WHERE identity = ?').get(a.id)?.seen_at) || 0, Date.parse(a.last_activity_at) || 0);
  const NOTES_MAX = 16384;
  const NOTES_TRUNC = '\n… (truncated)';
  const capNotes = (text) => {
    const s = typeof text === 'string' ? text.trimEnd() : '';
    if (!s.trim()) return '';
    return s.length <= NOTES_MAX ? s : `${s.slice(0, NOTES_MAX - NOTES_TRUNC.length).trimEnd()}${NOTES_TRUNC}`;
  };
  async function plannerNotes(p) {
    if (!p?.slot || !p.dir) return '';
    return host.run(p.slot, ['cat', `${p.dir}/.hauptling/notes.md`]).then(r => r.stdout || '', () => '');
  }
  /** Copies a planner's `.hauptling/notes.md` onto its goal (capped at 16 KiB); empty/missing never erases stored notes. */
  async function savePlannerNotes(p) {
    if (!p || p.role !== 'plan') return '';
    const g = goalRow(p.delegator);
    if (!g) return '';
    const text = capNotes(await plannerNotes(p));
    if (!text) return g.notes || '';
    if (text !== g.notes) goalSet(g.id, { notes: text, notes_at: now(), notes_by: p.id });
    return text;
  }
  /** The digest a fresh planner starts from. */
  function goalDigest(g, notes, event) {
    const p = g.plan && planRow(g.plan);
    const retries = goalJson(g.retries, {});
    const tasks = p ? planTasks(p).map(t => { const a = taskAgent(p.id, t.name); return { name: t.name, state: a?.state, agent: a?.id, dependsOn: t.dependsOn, pr: a?.pr_url, covers: t.covers, retries: retries[t.name] || 0, report: a?.report, failure: a && a.state !== 'merged' ? kvGet(db, `fail-digest:${a.id}`) : null }; }) : [];
    return goals.plannerDigest({ goal: g, finalFailure: kvGet(db, `fail-digest:${g.id}`), requirements: goalJson(g.requirements, []), tasks, notes, event, budget: goalBudget(g), estimate: goalEstimate(g) });
  }

  /**
   * The planner is needed: mail it. Parked or reported within WARM_MS of its last turn, it is brought back (its session
   * resumes); colder, a fresh planner starts from the broker's digest and the old one's notes. No keep-warm turns.
   */
  async function wakePlanner(g, text) {
    g = goalRow(g.id);
    if (!goals.engineDrives(g)) return null;
    const line = `${text}`.slice(0, MAIL_MAX - 60) + ' `hauptling goal status` shows the state.';
    const p = g.planner ? agentRow(g.planner) : null;
    if (p && ['working', 'blocked', 'spawning', 'restarting', 'queued'].includes(p.state)) {
      await sendMail('hauptling', p.id, line);
      return p.id;
    }
    if (p && ['done', 'parked', 'paused'].includes(p.state) && Date.now() - lastSeen(p) < goals.WARM_MS) {
      reworkAgent(p.id, 'the goal needs judgment');
      await sendMail('hauptling', p.id, line);
      later(`goal ${g.id}: planner`, () => startQueued(g.id));
      return p.id;
    }
    const notes = (p ? await savePlannerNotes(p).catch(() => '') : '') || goalRow(g.id)?.notes || '';
    if (p && !ENDED.includes(p.state)) await cleanup(p, 'closed').catch(e => log(`goal ${g.id}: closing planner ${p.id}: ${e.message}`));
    const fresh = spawnPlanner(goalRow(g.id), { digest: goalDigest(goalRow(g.id), notes, text) });
    emit(g.id, fresh.id, 'planner-fresh', `goal ${g.id}: ${p ? `planner ${p.id}'s cache went cold; ` : ''}fresh planner ${fresh.id} starts from the broker's digest`);
    await startQueued(g.id);
    return fresh.id;
  }

  const historyRow = (r) => { const s = goals.agentSpend(goalJson(r.usage, null)); return { vendor: r.vendor, model: r.model, difficulty: r.difficulty, usd: s.usd || null, tokens: s.tokens || null, p5: r.points_5h, pw: r.points_week }; };
  /** Known spend and window points per model and difficulty from past implementers (for estimates). */
  function spendHistory() {
    return db.prepare("SELECT vendor, model, difficulty, usage, points_5h, points_week FROM agents WHERE role = 'impl' AND state = 'merged' AND usage IS NOT NULL ORDER BY updated_at DESC LIMIT 500").all().map(historyRow);
  }
  /** Each vendor's measured window points per $, from any worker with both. */
  const pointsPerUsd = () => goals.pointRates(db.prepare('SELECT vendor, model, difficulty, usage, points_5h, points_week FROM agents WHERE usage IS NOT NULL AND (points_5h IS NOT NULL OR points_week IS NOT NULL) ORDER BY updated_at DESC LIMIT 500').all().map(historyRow));
  /**
   * The vendor and model each task of a goal would start on, as spawn picks them; a task naming neither follows the
   * rotation from its last vendor, over the vendors the goal's point caps leave room on (without advancing it).
   */
  function taskTargets(g, tasks) {
    const cfg = models();
    const room = goalRoom(g)?.room;
    let last = kvGet(db, 'rr_vendor');
    return new Map(tasks.map(t => {
      const model = (v) => { try { return (t.model ? findModel(cfg, v, t.model) : pick(cfg, v, t.mode || (t.difficulty ? 'rule' : 'suggest'), t.difficulty || 'normal')).id; } catch { return null; } };
      let vendor = t.vendor || (t.model && impliedVendor(cfg, t.model));
      if (!vendor) {
        const next = vendorsAfter(cfg, last);
        vendor = next.find(v => (!room || room.includes(v)) && roomy(v, model(v))) || next[0];
        last = vendor;
      }
      return [t, vendor ? { vendor, model: model(vendor) } : null];
    }));
  }
  /** A plan's new tasks estimated in $ and tokens (estimatePlan), with `points` per vendor beside them. */
  function planEstimate(g, tasks) {
    const history = spendHistory();
    const targets = taskTargets(g, tasks.filter(t => !t.map?.script));
    return { ...goals.estimatePlan(tasks, history, undefined, mapBatches), points: goals.estimatePoints(tasks, history, pointsPerUsd(), t => targets.get(t), mapBatches) };
  }
  /** The last submitted plan's estimate, worded against the goal's budget now ('' before any). */
  const goalEstimate = (g) => { const e = goalJson(g.estimate, null); return e ? goals.estimateText(e, g) : ''; };
  /** Other live goals' unmerged tasks whose paths may overlap this plan's: a warning, not a refusal. */
  function goalOverlaps(g, order) {
    const out = [];
    for (const o of db.prepare("SELECT * FROM goals WHERE id != ? AND repo = ? AND plan IS NOT NULL AND state NOT IN ('done', 'killed')").all(g.id, g.repo)) {
      const op = planRow(o.plan);
      if (!op) continue;
      for (const t of planTasks(op)) {
        if (taskAgent(op.id, t.name)?.state === 'merged') continue;
        for (const mine of order) {
          const hit = mine.paths.find(x => t.paths.some(y => mayOverlap(x, y)));
          if (hit) out.push(`${mine.name} / ${o.id}:${t.name} (${hit})`);
        }
      }
    }
    return out.slice(0, 10);
  }

  /** `hauptling goal submit` from the planner: the first plan, or an amendment. Errors go back to it. */
  async function goalSubmit(who, { plan: input }) {
    const r = agentRow(who.agent);
    if (r?.role !== 'plan') throw new Error('Only a goal\'s planner submits its plan; delegators use `hauptling plan submit`');
    let g = goalRow(r.delegator);
    if (!g || g.planner !== r.id) throw new Error('You are no longer this goal\'s planner. End your turn.');
    if (!goals.engineDrives(g)) throw new Error(`Goal ${g.id} is ${g.state}: nothing to submit. End your turn.`);
    if (typeof input === 'string') { try { input = JSON.parse(input); } catch (e) { throw new Error(`The plan is not JSON: ${e.message}`); } }
    const order = checkPlan(input, { requireRequirements: true });
    if (!g.base && r.base) g = goalSet(g.id, { base: r.base });
    const amend = Boolean(g.plan);
    const free = kvGet(db, `goal-free-amend:${g.id}`);
    if (amend && !free && g.amendments >= g.amend_limit) {
      goalBlock(g, 'amendments', `the planner wants a ${g.amendments + 1}th amendment; the limit is ${g.amend_limit}. Raise it (\`hauptling goal raise ${g.id} --amendments N\`), adopt the goal, or kill it.`);
      throw new Error(`Amendments are used up (${g.amend_limit}); the user decides now. End your turn.`);
    }
    // An amendment's new tasks, unstarted ones it changes and lost ones it starts again are estimated.
    const before = amend ? planTasks(planRow(g.plan)) : [];
    const isNew = (t) => {
      const a = amend && taskAgent(g.plan, t.name);
      return !a || TASK_LOST.includes(a.state) || (['queued', 'waiting'].includes(a.state) && !a.dir && !mapStarted(a) && JSON.stringify(before.find(o => o.name === t.name)) !== JSON.stringify(t));
    };
    const est = planEstimate(g, order.filter(isNew));
    const left = (() => { const b = goalBudget(g); return b && b.unit !== 'points' ? b.cap - b.used : null; })();
    const cost = g.budget_usd != null ? est.usd : est.tokens;
    if (left != null && est.known && cost > left) throw new Error(`The plan is estimated at ${g.budget_usd != null ? `$${est.usd.toFixed(2)}` : goals.kfmt(est.tokens)} from past tasks, over the ${g.budget_usd != null ? `$${left.toFixed(2)}` : goals.kfmt(left)} left of the budget: make it smaller, or ask the user (\`hauptling ask\`) to raise the budget.`);
    // Point caps: only `/total` refuses; rate caps are shown in the note.
    const caps = goals.pointCaps(g);
    const tooBig = caps ? goals.overTotal(est.points, goals.pointsUse(caps, goalPointRows(g))) : [];
    if (tooBig.length) throw new Error(`The plan is estimated from past tasks at ${tooBig.map(x => `≈ ${x.est} ${x.vendor} points, over the ${x.left} left of its ${x.cap}pt total`).join('; ')}: make it smaller, or ask the user (\`hauptling ask\`) to raise the budget.`);
    const estNote = goals.estimateText(est, g);
    goalSet(g.id, { estimate: { ...est, amend } });
    const overlap = goalOverlaps(g, order);
    const warn = overlap.length ? `; may overlap other goals' unmerged tasks: ${overlap.join(', ')}` : '';
    // The first plan waits on approve_plan; an amendment on approve_amend, unless it is small.
    const small = amend && g.approve_amend && isSmall(g, est) && before.every(t => order.some(n => n.name === t.name)) && sameRequirements(g, order.requirements);
    if (amend ? g.approve_amend && !small : g.approve_plan) {
      goalSet(g.id, { pending: JSON.stringify({ ...input, amend, estimate: est }), state: 'approval', prior_state: amend ? 'running' : 'planning' });
      emit(g.id, r.id, 'plan-ready', `goal ${g.id}: ${amend ? 'amended plan' : 'plan'} with ${order.length} tasks waits for your approval (${estNote}${warn}). \`hauptling goal approve ${g.id}\` or \`hauptling goal revise ${g.id} "what to change"\`.`, now(), { goal: g.id, tasks: order.length, amend, estimate: est });
      goalBlock(goalRow(g.id), 'approval', `${amend ? 'an amended plan' : 'the plan'} (${order.length} tasks, ${estNote}) waits for your approval`);
      return { status: 'approval', note: 'The plan waits for the user\'s approval. Write .hauptling/notes.md, then end your turn; a revision request would come as mail.' };
    }
    const passed = small ? `small amendment (${smallText(g, est)}): no approval needed` : '';
    const res = await applyGoalPlan(goalRow(g.id), input, { amend, note: `${estNote}${warn}${passed ? `; ${passed}` : ''}`, estimate: est });
    goalUnblock(g, 'approval'); // a small amendment supersedes one that was waiting
    return { status: amend ? 'amended' : 'started', ...res, note: `${amend ? 'Amendment applied' : 'Plan started'} (${estNote}${passed ? `; ${passed}` : ''}). Write .hauptling/notes.md, then end your turn; you are woken when the goal needs you.` };
  }

  /** A small fix: its estimate is known and under `smallFixPoints` (a points budget), else `smallFixUsd`. */
  const isSmall = (g, est) => Boolean(est) && (goals.pointCaps(g) ? goals.smallFixPoints(est.points, smallFixPoints()) : goals.smallFix(est, smallFixUsd()));
  const smallText = (g, est) => (goals.pointCaps(g) ? `estimate ${goals.fiveHourPoints(est.points)} 5h points, under ${smallFixPoints()}` : `estimate $${est.usd.toFixed(2)}, under $${smallFixUsd().toFixed(2)}`);
  const sameRequirements = (g, reqs) => JSON.stringify(reqs) === JSON.stringify(goalJson(g.requirements, []));

  /** A checked goal plan goes live: the first one through `planSubmit`, an amendment through `planAmend`. */
  async function applyGoalPlan(g, input, { amend, note = '', estimate = null }) {
    const { amend: _a, estimate: _e, ...plan } = input;
    if (!amend) {
      const r = await planSubmit({ delegator: g.id, plan: plan, requireRequirements: true });
      goalSet(g.id, { plan: r.plan, requirements: JSON.stringify(checkPlan(plan, { requireRequirements: true }).requirements), state: 'running', pending: null, prior_state: null });
      emit(g.id, null, 'goal-planned', `goal ${g.id}: plan ${r.plan} started, ${r.tasks.length} tasks${note ? ` (${note})` : ''}`, now(), { goal: g.id, plan: r.plan });
      return { plan: r.plan, tasks: r.tasks.length };
    }
    const r = await planAmend(g.plan, plan, { requireRequirements: true });
    const free = kvGet(db, `goal-free-amend:${g.id}`);
    kvDel(db, `goal-free-amend:${g.id}`);
    // Answering a final review's blocking gaps (PRD part 4, "Faster goal endings"): a small fix skips its tasks'
    // review; the next final review is incremental while every such amendment was small and only added tasks.
    const rv = goalJson(g.review, null);
    const answers = Boolean(rv?.gaps?.length);
    const small = answers && isSmall(g, estimate);
    let review = {};
    if (answers) {
      const sameReqs = sameRequirements(g, r.requirements);
      review = { review: JSON.stringify({ ...rv, small: rv.small !== false && small && !r.replaced.length && !r.dropped.length && sameReqs }) };
      if (small) for (const name of [...r.added, ...r.replaced]) { const a = taskAgent(g.plan, name); if (a && !ENDED.includes(a.state)) update(a.id, { review: 0 }); }
    }
    goalSet(g.id, { requirements: JSON.stringify(r.requirements), amendments: g.amendments + (free ? 0 : 1), state: 'running', pending: null, prior_state: null, final: null, ...review });
    const fix = !small ? '' : `; small fix (${smallText(g, estimate)}): no task review`;
    emit(g.id, null, 'goal-amended', `goal ${g.id}: amendment ${goalRow(g.id).amendments}/${g.amend_limit}: ${r.added.length} new, ${r.replaced.length} replaced, ${r.dropped.length} dropped${note ? ` (${note})` : ''}${fix}`, now(), { goal: g.id, ...r, requirements: undefined, small });
    if (r.allMerged) later(`goal ${g.id}: final gate`, () => goalFinalGate(goalRow(g.id)));
    return { plan: g.plan, added: r.added, replaced: r.replaced, dropped: r.dropped };
  }

  /**
   * An amendment: tasks that started keep their agent and their old spec; new tasks, and unstarted ones that changed,
   * get the new version (an unstarted one is replaced); unstarted tasks left out are dropped. Dropping a started task
   * is refused. The merged plan is checked whole, as at submit.
   */
  async function planAmend(planId, input, opts = {}) {
    const p = mustPlan(planId);
    const old = planTasks(p);
    const unstarted = (a) => !a || TASK_LOST.includes(a.state) || (['queued', 'waiting'].includes(a.state) && !a.dir && !(a.depends_on && agentRow(a.depends_on)?.dir) && !mapStarted(a));
    const errors = [];
    const fresh = checkPlan(input, opts);
    for (const t of old) {
      const a = taskAgent(p.id, t.name);
      if (!fresh.some(n => n.name === t.name) && a && !unstarted(a)) errors.push(`task ${t.name} has started (${a.state}, ${a.id}): keep it in the plan`);
    }
    if (errors.length) throw new Error(`Amendment refused:\n- ${errors.join('\n- ')}`);
    const merged = fresh.map(t => { const prev = old.find(o => o.name === t.name); const a = prev && taskAgent(p.id, t.name); return a && !unstarted(a) ? prev : t; });
    const order = checkPlan({ ...input, tasks: merged }, opts);
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    const added = [], replaced = [], dropped = [];
    const stale = [];
    await readPlanSlots();
    allOrNothing(() => {
      db.prepare("UPDATE plans SET tasks = ?, requirements = ?, state = 'active', ended_at = NULL, title = COALESCE(NULLIF(?, ''), title) WHERE id = ?").run(JSON.stringify(order), order.requirements.length ? JSON.stringify(order.requirements) : null, String(input.title || '').slice(0, 120), p.id);
      for (const t of order) {
        const prev = old.find(o => o.name === t.name);
        const a = prev && taskAgent(p.id, t.name);
        if (a && !unstarted(a)) continue;
        if (prev && a && !TASK_LOST.includes(a.state) && same(prev, t)) continue;
        try { spawnRows(taskSpawn(p.delegator, p.id, t, t.dependsOn.length > 0, order.requirements)); }
        catch (e) { throw new Error(`Amendment refused: task ${t.name}: ${e.message}`); }
        (prev ? replaced : added).push(t.name);
        if (a && !TASK_LOST.includes(a.state)) stale.push(a);
      }
      for (const t of old) if (!order.some(n => n.name === t.name)) { dropped.push(t.name); const a = taskAgent(p.id, t.name); if (a && !TASK_LOST.includes(a.state) && a.state !== 'merged') stale.push(a); }
    });
    for (const a of stale) {
      for (const x of [a, a.depends_on && agentRow(a.depends_on)].filter(Boolean)) if (!ENDED.includes(x.state)) await cleanup(x, 'killed', { resumeQueue: false }).catch(e => log(`amend ${p.id}: ${x.id}: ${e.message}`));
    }
    for (const t of order) if (t.dependsOn.length) { const a = taskAgent(p.id, t.name); if (a?.state === 'waiting') setStatus(a.depends_on && agentRow(a.depends_on)?.state === 'waiting' ? a.depends_on : a.id, `waiting: for ${t.dependsOn.join(', ')}`.slice(0, STATUS_MAX)); }
    releasePlan(p.id);
    await startQueued(p.delegator);
    const allMerged = order.every(t => taskAgent(p.id, t.name)?.state === 'merged');
    return { added, replaced, dropped, requirements: order.requirements, allMerged };
  }

  /** The planner's task verbs, limited to its own goal. */
  function plannerTask(who, task) {
    const r = agentRow(who.agent);
    if (r?.role !== 'plan') throw new Error('Only a goal\'s planner uses goal task verbs');
    const g = goalRow(r.delegator);
    if (!g || g.planner !== r.id) throw new Error('You are no longer this goal\'s planner. End your turn.');
    if (!g.plan) throw new Error('No plan yet: submit one first (`hauptling goal submit FILE`)');
    if (task != null && !taskSpecOf(planRow(g.plan), task)) throw new Error(`The plan has no task ${task}`);
    return { r, g };
  }
  async function goalMail(who, { task, text }) {
    const { r, g } = plannerTask(who, task);
    const a = taskAgent(g.plan, task);
    if (!a || ENDED.includes(a.state)) throw new Error(`${task} has no live worker (${a?.state || 'none'})`);
    const body = bounded(text, MAIL_MAX, 'Mail');
    const open = db.prepare('SELECT id FROM asks WHERE agent = ? AND answered_at IS NULL ORDER BY id DESC LIMIT 1').get(a.id);
    if (open) return { task, agent: a.id, ...(await answer({ ask: open.id, text: body.slice(0, 250) })) };
    questionAnswered(a.id); // the planner's mail answers too
    return { task, agent: a.id, sent: await sendMail(r.id, a.id, body) };
  }
  async function goalRetry(who, args) { return retryTask(plannerTask(who, args.task).g, args); }
  /** A task redone (planner or user); past `retry_limit` only the user may. */
  async function retryTask(g, { task, model, brief }, byUser = false) {
    const retries = goalJson(g.retries, {});
    if (!byUser && (retries[task] || 0) >= g.retry_limit) {
      goalBlock(g, 'retries', `task ${task} was retried ${retries[task]} times (the limit); the planner wants another. Raise it (\`hauptling goal raise ${g.id} --retries N\`), adopt the goal, or kill it.`, taskAgent(g.plan, task)?.id || null);
      throw new Error(`${task} was retried ${retries[task]} times, the limit: the user decides now. End your turn.`);
    }
    const res = await planRetry({ plan: g.plan, task, model, brief });
    goalSet(g.id, { retries: { ...retries, [task]: (retries[task] || 0) + 1 } });
    return res;
  }
  async function goalCancelTask(who, args) { return cancelTask(plannerTask(who, args.task).g, args); }
  async function cancelTask(g, { task }) {
    const a = taskAgent(g.plan, task);
    if (a && !['queued', 'waiting'].includes(a.state) && !TASK_LOST.includes(a.state)) throw new Error(`${task} has started (${a.state}): only unstarted tasks can be cancelled`);
    if (mapStarted(a)) throw new Error(`${task} has fanned out into batches: only unstarted tasks can be cancelled`);
    const p = planRow(g.plan);
    if (mapOfBatch(p, task)) throw new Error(`${task} is a batch of map task ${mapOfBatch(p, task)}: it can't be cancelled on its own`);
    const deps = planTasks(p).filter(t => t.dependsOn.includes(task)).map(t => t.name);
    if (deps.length) throw new Error(`${deps.join(', ')} depend on ${task}: amend the plan instead`);
    const covers = planTasks(p).find(t => t.name === task)?.covers || [];
    const left = goals.uncovered(planReqs(p), planTasks(p).filter(t => t.name !== task));
    if (covers.length && left.length) throw new Error(`${task} is the only task covering ${left.join(', ')}: amend the plan instead`);
    db.prepare('UPDATE plans SET tasks = ? WHERE id = ?').run(JSON.stringify(planTasks(p).filter(t => t.name !== task)), p.id);
    for (const x of [a, a?.depends_on && agentRow(a.depends_on)].filter(Boolean)) if (!ENDED.includes(x.state)) await cleanup(x, 'killed', { resumeQueue: false });
    if (planTasks(planRow(p.id)).every(t => taskAgent(p.id, t.name)?.state === 'merged')) later(`goal ${g.id}: final gate`, () => goalFinalGate(goalRow(g.id)));
    return { cancelled: task };
  }
  async function goalDetach(who, { task }) {
    const { g } = plannerTask(who, task);
    return planDetach({ plan: g.plan, task });
  }

  /** The dashboard's task buttons (and `hauptling goal task`): the planner's verbs, by the user; a retry may pass the limit. */
  async function goalTask({ goal, task, action, model }) {
    const g = mustGoal(goal);
    if (!g.plan) throw new Error(`Goal ${g.id} has no plan yet`);
    if (!taskSpecOf(planRow(g.plan), task)) throw new Error(`The plan has no task ${task}`);
    const before = taskAgent(g.plan, task)?.id ?? null; // a retries block names the task's lost worker
    const res = action === 'retry' ? await retryTask(g, { task, model }, true)
      : action === 'detach' ? await planDetach({ plan: g.plan, task })
        : action === 'cancel' ? await cancelTask(g, { task })
          : (() => { throw new Error('action is retry, detach or cancel'); })();
    if (action !== 'detach') goalUnblock(g, 'retries', before);
    emit(g.id, null, 'goal-task', `goal ${g.id}: the user ran ${action} on task ${task}`, now(), { goal: g.id, task, action });
    return { goal: g.id, task, action, ...res };
  }
  /** "Run again": a new goal with an ended one's spec, repo, base, limits and budget. */
  async function goalAgain({ goal }) {
    const g = mustGoal(goal);
    if (goals.engineDrives(g) || g.state === 'adopted') throw new Error(`Goal ${g.id} is still ${g.state}`);
    const max = db.prepare('SELECT max_agents FROM delegators WHERE id = ?').get(g.id)?.max_agents || 3;
    const budget = goals.budgetSpec(g);
    return goalStart({ spec: g.spec, repo: g.repo, base: g.base, title: g.title, max, approvePlan: Boolean(g.approve_plan), approveAmendments: Boolean(g.approve_amend), budget, plannerModel: g.planner_model });
  }

  /** `hauptling goal approve`: the waiting plan or amendment goes live. */
  async function goalApprove({ goal }) {
    const g = mustGoal(goal);
    if (g.state !== 'approval' || !g.pending) throw new Error(`Goal ${g.id} has no plan waiting for approval`);
    return { goal: g.id, approved: true, ...(await applyPending(g, 'approved')) };
  }
  async function applyPending(g, note) {
    const input = JSON.parse(g.pending);
    goalUnblock(g, 'approval');
    return applyGoalPlan(g, input, { amend: Boolean(input.amend), note, estimate: input.estimate || null });
  }
  /** `hauptling goal set`: settings of a live goal. Turning approve-amendments off applies a waiting amendment. */
  async function goalSettings({ goal, approveAmendments }) {
    const g = mustGoal(goal);
    if (['done', 'killed'].includes(g.state)) throw new Error(`Goal ${g.id} is ${g.state}`);
    if (typeof approveAmendments !== 'boolean') throw new Error('goal set: approve-amendments is on or off');
    goalSet(g.id, { approve_amend: approveAmendments ? 1 : 0 });
    emit(g.id, null, 'goal-set', `goal ${g.id}: approve amendments ${approveAmendments ? 'on' : 'off'}`, now(), { goal: g.id, approveAmendments });
    const released = !approveAmendments && g.state === 'approval' && Boolean(g.pending) && Boolean(JSON.parse(g.pending).amend);
    if (released) await applyPending(goalRow(g.id), 'released: approve-amendments off');
    return { goal: g.id, approveAmendments, released };
  }
  /** `hauptling goal revise "text"`: back to the planner, which submits again (not an amendment). */
  async function goalRevise({ goal, text }) {
    const g = mustGoal(goal);
    if (g.state !== 'approval' || !g.pending) throw new Error(`Goal ${g.id} has no plan waiting for approval`);
    const amend = Boolean(JSON.parse(g.pending).amend);
    goalSet(g.id, { pending: null, state: g.prior_state || (amend ? 'running' : 'planning'), prior_state: null });
    goalUnblock(g, 'approval');
    if (amend) kvSet(db, `goal-free-amend:${g.id}`, '1');
    const planner = await wakePlanner(goalRow(g.id), `The user asks you to revise the ${amend ? 'amendment' : 'plan'}: ${bounded(text, 2000, 'Revision')}`.slice(0, 260) + ' Submit again.');
    return { goal: g.id, planner };
  }

  /** Every goal event, after the rules engine: routine ones are its or the rules'; judgment ones wake the planner. */
  function goalEvent(d, eventId, agent, kind, text, data, ruled) {
    const g = goalOf(d);
    if (!g || g.state === 'adopted') return;
    // Nobody `wait`s on a goal: its events are the engine's (the dashboard still shows them).
    db.prepare('UPDATE events SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').run(now(), eventId);
    if (!goals.engineDrives(g) || ruled) return;
    later(`goal ${g.id}: ${kind}`, () => goalReact(g, agent, kind, text, data || {}));
  }
  /** Events the engine itself sent, or that need nothing from it (a lost dependency is handled where the task was lost). */
  const ENGINE_KINDS = new Set(['plan-ready', 'planner-fresh', 'plan-started', 'plan-cancelled', 'dep-lost']);
  async function goalReact(g, agent, kind, text, data) {
    g = goalRow(g.id);
    if (!goals.engineDrives(g) || kind.startsWith('goal-') || ENGINE_KINDS.has(kind)) return;
    goalBudgetCheck(g);
    const a = agent ? agentRow(agent) : null;
    const fin = goalJson(g.final, {});
    if (kind === 'plan-done') return goalFinalGate(g);
    if (a && fin.fix === a.id) {
      if (kind === 'merged') return goalFinalGate(g);
      if (['killed', 'failed', 'closed', 'exited'].includes(kind)) return goalFixLost(g, a, kind, text);
    }
    if (a?.role === 'plan') {
      if (['failed', 'exited', 'stuck'].includes(kind) && a.id === g.planner) {
        const n = Number(kvGet(db, `goal-planner-lost:${g.id}`) || 0);
        if (n >= 1 || kind === 'stuck') return goalBlock(g, 'planner', `the planner ${a.id} ${kind}: ${String(text).slice(0, 200)}. Look at it (\`hauptling attach ${a.id}\`), \`hauptling restart ${a.id}\`, adopt the goal, or kill it.`, a.id);
        kvSet(db, `goal-planner-lost:${g.id}`, String(n + 1));
        if (kind !== 'stuck' && g.state === 'planning' && !g.plan) { await cleanup(a, 'closed').catch(() => {}); return wakePlanner(goalRow(g.id), `The planner before you ${kind}: start over from the spec.`); }
      }
      return;
    }
    if (a?.role === 'verify') {
      if (['killed', 'failed', 'exited', 'closed'].includes(kind) && fin.verifier === a.id) {
        if (fin.verifierLost) return goalBlock(g, 'verifier', `the final reviewer ${a.id} ${kind} twice: \`hauptling goal raise ${g.id}\` to try again, adopt the goal, or kill it.`, a.id);
        goalSet(g.id, { final: { ...fin, verifierLost: true } });
        return goalVerify(goalRow(g.id));
      }
      if (kind === 'stuck') return goalBlock(g, 'verifier', `the final reviewer ${a.id} is stuck: ${String(text).slice(0, 200)}`, a.id);
      return;
    }
    if (kind === 'protected') return goalBlock(g, 'protected', `${agent} passed but ${String(text).replace(/^.*its change /, '').slice(0, 200)} — \`hauptling allow ${agent}\` (or the dashboard's Allow) merges it`, agent);
    if (kind === 'failed' && (data.class === 'disk' || /no space left/i.test(text))) return goalBlock(g, 'disk', String(text).slice(0, 300), agent);
    if (a?.plan && a.role === 'impl' && ['killed', 'failed', 'closed', 'exited'].includes(kind) && a.plan === g.plan) return goalTaskLost(g, a, kind, text);
    if (a && ['killed', 'failed', 'closed', 'exited'].includes(kind) && a.role === 'tests') {
      const impl = db.prepare("SELECT * FROM agents WHERE depends_on = ? AND state = 'waiting'").get(a.id);
      if (impl) { await cleanup(impl, 'killed', { resumeQueue: false }).catch(() => {}); return goalTaskLost(g, { ...impl, state: 'killed' }, kind, `its test writer ${a.id} ${kind}`); }
      return;
    }
    const why = {
      question: () => `${agent} (task ${a?.task || '?'}) asks: ${(data.questions || []).join(' | ') || text}. Answer with \`hauptling goal mail ${a?.task || 'TASK'} "…"\`.`,
      stuck: () => `${agent} (task ${a?.task || '?'}) may be stuck: ${String(text).slice(0, 160)}.`,
      'review-stuck': () => `${agent} (task ${a?.task || '?'}): its review still requests changes after the fix rounds. Mail it what to do, or amend.`,
      report: () => (data.status === 'partial' ? `${agent} (task ${a?.task || '?'}) reported partial work: ${String(a?.report || text).slice(0, 160)}. Mail it what to finish, or amend.` : null),
      'gate-error': () => `${agent}: ${String(text).slice(0, 180)}`,
      escalated: () => (data.failed ? `${agent} (task ${a?.task || '?'}, a local worker): ${String(text).slice(0, 200)}` : null),
      'map-sample': () => `${agent} (script map ${a?.task || '?'}): its sample run didn't come out clean (${data.counts ? countsLine(data.counts) : data.flow || '?'}); \`hauptling goal status\` shows its digest. Fix the script, then \`hauptling goal map-script ${a?.task || 'TASK'} FILE\`.`,
      'map-rework': () => `${agent} (script map ${a?.task || '?'}) is needed again but has no worker: ${String(text).replace(/^.*?is needed again /, '').slice(0, 160)}`,
      'checks-weak': () => `${agent} (task ${a?.task || '?'}): ${String(text).replace(/^\S+: /, '').slice(0, 170)}. Mail it stronger tests, or amend the task's checks.`,
    }[kind]?.();
    if (why) await wakePlanner(g, why);
  }

  /** A plan task lost (killed, failed, its PR closed): one retry by the engine, then the planner, then a block. */
  async function goalTaskLost(g, a, kind, text) {
    g = goalRow(g.id);
    if (taskAgent(g.plan, a.task)?.id !== a.id) return; // replaced already
    if (!TASK_LOST.includes(agentRow(a.id)?.state)) await cleanup(agentRow(a.id), 'killed', { resumeQueue: false }); // exited twice: lost too
    const f = followupOf(a.id);
    if (f) { // a leftovers follow-up: spawned again once (exited twice reaches here unruled), then the planner hears
      if (f.gen < 2 && rulesOn(g.id) && await spawnFollowup(a, 'leftovers-lost').catch(() => null)) return;
      return wakePlanner(g, `The follow-up for the leftovers of ${a.task} was lost twice (${a.id} ${kind}: ${String(text).slice(0, 100)}). \`hauptling goal retry ${a.task}\` spawns it again (maybe with --model or --brief), or amend.`);
    }
    const retries = goalJson(g.retries, {});
    const n = retries[a.task] || 0;
    if (n >= g.retry_limit) return goalBlock(g, 'retries', `task ${a.task} was lost again (${kind}) after ${n} retries: \`hauptling goal raise ${g.id} --retries N\` lets the planner retry it, or adopt the goal, or kill it.`, a.id);
    if (n === 0) {
      goalSet(g.id, { retries: { ...retries, [a.task]: 1 } });
      const r = await planRetry({ plan: g.plan, task: a.task }).catch(e => ({ error: e.message }));
      if (r.error) return wakePlanner(g, `Task ${a.task} (${a.id}) ${kind}; retrying it failed: ${r.error}`);
      emit(g.id, r.id, 'goal-retry', `goal ${g.id}: task ${a.task} ${kind} (${a.id}); retried as ${r.id} (rules: 1/${g.retry_limit})`);
      return;
    }
    return wakePlanner(g, `Task ${a.task} was lost twice (${a.id} ${kind}: ${String(text).slice(0, 100)}). \`hauptling goal retry ${a.task}\` (maybe with --model or --brief), detach its dependents, or amend.`);
  }

  /** Budget: 80% → a warning; at the cap the goal blocks (no new task starts) until raised or adopted. */
  function goalBudgetCheck(g) {
    g = goalRow(g.id);
    if (!g || g.state === 'adopted') return;
    const b = goalBudget(g);
    if (!b) return;
    if (b.unit === 'points') return goalPointsCheck(g, b);
    if (b.over) return goalBlock(g, 'budget', `the budget is spent (${b.unit === 'usd' ? `$${b.used.toFixed(2)} of $${b.cap.toFixed(2)}` : `${goals.kfmt(b.used)} of ${goals.kfmt(b.cap)} tokens`}); running workers finish their turn, nothing new starts. \`hauptling goal raise ${g.id} --budget …\` or adopt it.`);
    if (b.warn && !g.warned) {
      goalSet(g.id, { warned: 1 });
      emit(g.id, null, 'goal-budget', `goal ${g.id}: ${b.pct}% of its budget spent`, now(), { goal: g.id, pct: b.pct });
    }
  }

  /**
   * Point caps: 80% of a cap → one warning per cap and period. A vendor at a cap gets no new task of the goal (they
   * spill to vendors with room, see pointsRevendor); no enabled vendor with room → the goal pauses until the earliest
   * rate-capped window resets, or blocks until raised when every vendor's total is spent.
   */
  function goalPointsCheck(g, b) {
    for (const u of b.caps.filter(c => c.warn && !c.over)) {
      const key = `points:warn:${g.id}:${u.vendor}:${u.per}:${u.pt}:${u.resets_at || 'total'}`;
      if (kvGet(db, key)) continue;
      kvSet(db, key, now());
      emit(g.id, null, 'goal-budget', `goal ${g.id}: ${u.pct}% of its ${u.vendor} ${u.per === 'total' ? 'total' : `/${u.per}`} points spent (${goals.capText(u)})`, now(), { goal: g.id, pct: u.pct, vendor: u.vendor, per: u.per });
    }
    const room = goals.pointsRoom(b.caps, enabledVendors(models()));
    if (room.room.length) return goalUnblock(g, 'points');
    const at = b.caps.filter(u => u.over).map(goals.capText).join(', ');
    if (Object.values(room.capped).includes('rate')) {
      return goalBlock(g, 'points', `every vendor is at its point cap (${at}); running workers finish their turn, new tasks wait. It resumes by itself${room.resumeAt ? ` at ${clock(Date.parse(room.resumeAt))}, when the earliest window resets` : ' when a window resets'}, or \`hauptling goal raise ${g.id} --budget …\`.`, null, { pause: true });
    }
    goalUnblock(g, 'points');
    goalBlock(g, 'budget', `the point budget is spent on every vendor (${at}); running workers finish their turn, nothing new starts. \`hauptling goal raise ${g.id} --budget VENDOR:Npt/total\` or adopt it.`);
  }

  /** The commit at the tip of the goal's base branch. */
  async function goalBaseHead(g) {
    const base = g.base || 'main';
    if (!githubSlug(g.repo)) return (await host.hostGit(g.repo, ['rev-parse', `refs/heads/${base}`])).trim();
    const out = (await host.run(slots()[0], ['git', 'ls-remote', cloneUrl(g), `refs/heads/${base}`], { env: await authEnv(g) })).stdout;
    const sha = out.trim().split(/\s/)[0];
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`${base} not found on ${g.repo}`);
    return sha;
  }
  /** The goal's own squash commits on base, oldest first (a PR's merge commit, or a local task's merged head). */
  async function goalCommits(g) {
    const rows = goalAgents(g).filter(a => a.state === 'merged' && a.role === 'impl').sort((x, y) => Date.parse(x.updated_at) - Date.parse(y.updated_at));
    const slug = githubSlug(g.repo);
    const out = [];
    for (const a of rows) {
      if (slug && a.pr_number) { const pr = await github.prView(slug, a.pr_number).catch(() => null); if (pr?.mergeCommit?.oid) { out.push(pr.mergeCommit.oid); continue; } }
      if (a.sha) out.push(a.sha);
    }
    return out;
  }
  /** A test job of the goal's end (final gate or a bisect step): full suite at `sha`. */
  function goalJob(g, sha, step) {
    const job = requestTest({ requester: 'hauptling', sha, purpose: 'goal', repo: g.repo, branch: g.base || null, reuse: passedOn(g.repo, sha, false, false) });
    kvSet(db, `goal-job:${job.id}`, JSON.stringify({ goal: g.id, step, sha }));
    if (job.reused) later(`goal ${g.id}: ${step}`, () => goalJobResult(job.id, job.report));
    return job;
  }
  /** Every task merged: the full gate on base. */
  async function goalFinalGate(g) {
    g = goalRow(g.id);
    if (!goals.engineDrives(g) || g.state === 'approval') return;
    const sha = await goalBaseHead(g);
    const prev = goalJson(g.final, {});
    goalSet(g.id, { state: 'final', final: { stage: 'gate', sha, fix: null, fixLosses: prev.fixLosses || 0 } });
    const job = goalJob(goalRow(g.id), sha, 'gate');
    goalSet(g.id, { final: { ...goalJson(goalRow(g.id).final, {}), job: job.id } });
    emit(g.id, null, 'goal-final', `goal ${g.id}: every task merged; final gate ${job.id} on ${g.base || 'base'} (${sha.slice(0, 8)})`, now(), { goal: g.id, job: job.id, sha });
  }
  // Failure digests (PRD "Local models", Digests): long failure output of a gate or CI run gets a local digest, as a
  // quiet event for the delegator and in the next planner's digest. Nothing waits on it; no answer, nothing changes.
  const dropDigest = (key) => { kvDel(db, `fail-job:${key}`); kvDel(db, `fail-digest:${key}`); };
  /** `key`: the agent or goal that failed; `output`: its failure text, or a promise of it. */
  function digestFailure({ key, job, delegator, agent, what, command, output }) {
    if (!local) return;
    dropDigest(key);
    kvSet(db, `fail-job:${key}`, job);
    later(`failure digest ${job}`, async () => {
      const d = await failureDigest(local, await output(), { agent });
      if (!d || kvGet(db, `fail-job:${key}`) !== job) return; // passed or failed again meanwhile
      kvSet(db, `fail-digest:${key}`, `${d.text}\nFull: ${command}`);
      emit(delegator, agent, 'failure-digest', `${what} failed; digest by ${d.model}, full text: \`${command}\`\n${d.text}`, now(), { job, model: d.model });
    });
  }
  /** A PR's failed Actions jobs: their logs, digested. Other checks have no log to fetch. */
  function digestCi(a, slug, head, failed) {
    const jobs = failed.map(c => /\/actions\/runs\/\d+\/job\/(\d+)/.exec(c.detailsUrl || '')?.[1]).filter(Boolean).slice(0, 3);
    if (!jobs.length || !github.failedLog) return;
    digestFailure({ key: a.id, job: `ci:${head}`, delegator: a.delegator, agent: a.id, what: `${a.id} CI on ${head.slice(0, 8)}`,
      command: jobs.map(j => `gh run view --job ${j} --log-failed -R ${slug}`).join('; '),
      output: async () => (await Promise.all(jobs.map(j => github.failedLog(slug, j)))).join('\n\n') });
  }

  /** A final-gate or bisect job ended. */
  async function goalJobResult(id, report) {
    const meta = goalJson(kvGet(db, `goal-job:${id}`), null);
    if (!meta) return;
    kvDel(db, `goal-job:${id}`);
    const g = goalRow(meta.goal);
    if (!g || g.state !== 'final' || report.status === 'cancelled') return;
    const fin = goalJson(g.final, {});
    if (meta.step === 'gate') {
      if (fin.job !== id) return;
      if (report.status === 'pass') { dropDigest(g.id); return goalVerify(g); }
      digestFailure({ key: g.id, job: id, delegator: g.id, agent: null, what: `goal ${g.id} final gate job ${id}`, command: `hauptling test get ${id}`, output: () => failureText(report) });
      const commits = await goalCommits(g);
      const failing = (report.failures || []).slice(0, 5).map(f => f.test_id).filter(Boolean);
      goalSet(g.id, { final: { ...fin, stage: 'bisect', failing, commits, results: { [fin.sha]: 'fail' } } });
      emit(g.id, null, 'goal-final', `goal ${g.id}: final gate failed (${report.failed} failed${failing.length ? `: ${failing.join('; ')}` : ''}); bisecting ${commits.length} goal commit(s)`, now(), { goal: g.id, job: id, status: report.status });
      return goalBisect(goalRow(g.id));
    }
    if (meta.step === 'bisect' && fin.stage === 'bisect') {
      goalSet(g.id, { final: { ...fin, results: { ...fin.results, [meta.sha]: report.status === 'pass' ? 'pass' : 'fail' } } });
      return goalBisect(goalRow(g.id));
    }
  }
  /** One bisect step, or its end: a fix task naming the culprit (no amendment). */
  async function goalBisect(g) {
    const fin = goalJson(g.final, {});
    const next = goals.bisectNext(fin.commits || [], fin.results || {});
    if (next.test) { const job = goalJob(g, next.test, 'bisect'); goalSet(g.id, { final: { ...fin, job: job.id } }); return; }
    if (!next.culprit) return goalBlock(g, 'final-gate', `the final gate fails on ${g.base || 'base'} (${(fin.failing || []).join('; ') || 'see the job'}), but at none of the goal's commits: something else on ${g.base || 'base'} broke it. Fix it, then \`hauptling goal raise ${g.id}\` reruns the final gate; or adopt the goal.`);
    const culprit = goalAgents(g).find(a => a.sha === next.culprit) || null;
    const slug = githubSlug(g.repo);
    let task = culprit;
    if (!task && slug) for (const a of goalAgents(g).filter(x => x.state === 'merged' && x.pr_number)) { const pr = await github.prView(slug, a.pr_number).catch(() => null); if (pr?.mergeCommit?.oid === next.culprit) { task = a; break; } }
    const brief = `# Fix the final gate of goal ${g.id}

Every task of goal ${g.id} (${g.title}) merged, but the full test suite now fails on ${g.base || 'the base branch'}. A bisect over the goal's commits names ${next.culprit.slice(0, 12)}${task ? ` (task ${task.task || task.title}, ${task.pr_url || task.id})` : ''} as the first commit where it fails.
Failing: ${(fin.failing || []).join('; ') || 'see the test job'}.

Find why and fix it with the smallest change; keep what that commit was for. Run the whole suite before you report.`;
    const r = await spawn({ delegator: g.id, repo: g.repo, base: g.base || undefined, brief, title: `Fix final gate: ${g.title}`.slice(0, 72), mode: 'rule', difficulty: 'hard', host: 'hub', allowTier: true });
    goalSet(g.id, { final: { ...fin, stage: 'fix', culprit: next.culprit, fix: r.id } });
    emit(g.id, r.id, 'goal-final', `goal ${g.id}: bisect names ${next.culprit.slice(0, 8)}${task ? ` (${task.task || task.id})` : ''}; fix task ${r.id}`, now(), { goal: g.id, culprit: next.culprit, fix: r.id });
  }
  /** The fix task was lost: once more, then the planner amends. */
  async function goalFixLost(g, a, kind, text) {
    const fin = goalJson(g.final, {});
    const losses = (fin.fixLosses || 0) + 1;
    if (losses < 2) {
      if (!ENDED.includes(agentRow(a.id)?.state)) await cleanup(agentRow(a.id), 'killed', { resumeQueue: false });
      const r = await respawn({ ...a, plan: null });
      goalSet(g.id, { final: { ...fin, fix: r.id, fixLosses: losses } });
      emit(g.id, r.id, 'goal-final', `goal ${g.id}: fix task ${a.id} ${kind}; respawned as ${r.id}`);
      return;
    }
    goalSet(g.id, { state: 'running', final: { ...fin, stage: null, fix: null, fixLosses: losses } });
    return wakePlanner(g, `The final gate fails on ${g.base || 'base'} (${(fin.failing || []).join('; ') || 'tests'}); bisect named ${String(fin.culprit).slice(0, 8)}, and its fix task was lost twice (${kind}). Amend the plan with a task that fixes it.`);
  }

  /** The final gate passed: a fresh reviewer (another vendor than the planner's if one has headroom) judges each requirement. */
  async function goalVerify(g) {
    g = goalRow(g.id);
    const fin = goalJson(g.final, {});
    const commits = fin.commits?.length ? fin.commits : await goalCommits(g);
    const cfg = models();
    const hard = (v) => { try { return pick(cfg, v, 'rule', 'hard'); } catch { return null; } };
    const vendor = vendorsAfter(cfg, 'claude').filter(v => v !== 'claude').find(v => hard(v) && roomy(v, hard(v).id)) || 'claude';
    const entry = vendor === 'claude' ? plannerModel(cfg, null) : hard(vendor);
    const id = `${vendor}_${sanitizeModel(entry.id)}_${hex(3).slice(0, 5)}`;
    const front = db.prepare('SELECT COALESCE(MIN(priority), 1) - 1 n FROM agents WHERE delegator = ?').get(g.id).n;
    db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, test_writer, state, token, created_at, updated_at, role, effort, want_host, priority)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'queued', ?, ?, ?, 'verify', ?, 'hub', ?)`).run(id, g.id, vendor, entry.id, g.repo, g.base || '', `hl/${id}`, g.spec, `Final review: ${g.title}`.slice(0, 72), token(), now(), now(), effortFor(cfg, vendor, entry), front);
    mail.addIdentity(db, id, vendor, sanitizeModel(entry.id), g.repo);
    // Incremental after small fixes only (PRD part 4, "Faster goal endings"): the previous gaps and the diff since.
    const rv = goalJson(g.review, null);
    const incremental = rv?.gaps?.length && rv.small === true && rv.sha && fin.sha ? { from: rv.sha, to: fin.sha, gaps: rv.gaps } : null;
    goalSet(g.id, { state: 'verifying', final: { ...fin, stage: 'verify', commits, verifier: id, incremental } });
    emit(g.id, id, 'goal-final', `goal ${g.id}: final gate passed; final reviewer ${id} (${vendor} ${entry.id}) checks ${incremental ? `the previous gap(s) ${incremental.gaps.map(x => x.id).join(', ')} and the diff since ${incremental.from.slice(0, 8)} (incremental)` : `${goalJson(g.requirements, []).length} requirement(s)`}`, now(), { goal: g.id, verifier: id, incremental: Boolean(incremental) });
    await startQueued(g.id);
  }
  /** `hauptling goal verdict --file v.json` from the final reviewer. */
  async function goalVerdict(who, { verdict }) {
    const v = agentRow(who.agent);
    if (v?.role !== 'verify') throw new Error('Only a goal\'s final reviewer gives a verdict');
    const g = goalRow(v.delegator);
    const fin = goalJson(g?.final, {});
    if (!g || g.state !== 'verifying' || fin.verifier !== v.id) throw new Error('No final review is waiting on you. End your turn.');
    if (typeof verdict === 'string') { try { verdict = JSON.parse(verdict); } catch (e) { throw new Error(`The verdict is not JSON: ${e.message}`); } }
    const reqs = goalJson(g.requirements, []);
    const inc = fin.incremental;
    const given = goals.checkVerdict(verdict, reqs, inc ? inc.gaps.map(x => x.id) : null);
    const list = inc ? goals.mergeVerdict(goalJson(g.verdict, []), given, reqs) : given;
    const rv = goalJson(g.review, null) || {};
    const minor = goals.carryMinor(rv.minor, given);
    const blocking = list.filter(x => goals.severityOf(x) === 'blocking');
    goalSet(g.id, { verdict: JSON.stringify(list), review: JSON.stringify({ ...rv, sha: fin.sha || rv.sha || null, gaps: blocking.map(x => ({ id: x.id, reason: x.reason })), minor, small: null }) });
    update(v.id, { state: 'done', report: `${list.filter(x => x.met).length}/${list.length} requirements met${minor.length ? `, ${minor.length} minor gap(s)` : ''}${inc ? ' (incremental)' : ''}`, gate: 'none' });
    later(`goal ${g.id}: close verifier`, () => cleanup(agentRow(v.id), 'closed'));
    if (!blocking.length) {
      await goalDone(goalRow(g.id));
      return { recorded: true, note: `${minor.length ? 'No blocking gap: the goal is done, the minor ones go to a follow-up task' : 'All requirements met: the goal is done'}. End your turn.` };
    }
    goalSet(g.id, { state: 'running', final: { ...fin, stage: null } });
    const said = (xs) => xs.map(x => `${x.id}: ${x.reason}`).join(' | ');
    emit(g.id, v.id, 'goal-final', `goal ${g.id}: final review found ${blocking.length} blocking gap(s): ${said(blocking)}${minor.length ? `; ${minor.length} minor, kept for the end: ${said(minor)}` : ''}`.slice(0, 600), now(), { goal: g.id, gaps: blocking.map(x => x.id), minor: minor.map(x => x.id) });
    const cur = goalRow(g.id);
    if (cur.amendments >= cur.amend_limit) goalBlock(cur, 'amendments', `the final review found blocking gaps (${blocking.map(x => x.id).join(', ')}) but the amendments are used up. Raise them, adopt the goal, or kill it.`);
    else await wakePlanner(cur, `The final review found blocking gaps: ${said(blocking)}`.slice(0, 200) + `${minor.length ? ` (minor ones, ${minor.map(x => x.id).join(', ')}, go to a follow-up after the goal; leave them)` : ''} Amend the plan to close them.`);
    return { recorded: true, note: 'Blocking gaps go to the planner. End your turn.' };
  }
  /**
   * The goal is done: planner closed, `[goal-done]`, the issue commented and closed. Minor gaps left by the final
   * review go to one follow-up task under the goal, if its budget has room; else they are only listed.
   */
  async function goalDone(g) {
    const rv = goalJson(g.review, null) || {};
    const minor = rv.minor || [];
    const b = minor.length ? goalBudget(g) : null;
    const room = !minor.length ? false : !b ? true : b.unit === 'points' ? goals.pointsRoom(b.caps, enabledVendors(models())).room.length > 0 : !b.over;
    const setFollow = (f) => goalSet(g.id, { review: JSON.stringify({ ...rv, followup: { gaps: minor, agent: null, budget: room, ...f } }) });
    // Recorded before it spawns: a done goal holds its queue, except for its follow-up.
    if (minor.length) setFollow({});
    goalSet(g.id, { state: 'done', done_at: now(), blocks: [] });
    const p = g.planner && agentRow(g.planner);
    if (p) await savePlannerNotes(p).catch(e => log(`goal ${g.id}: saving planner notes failed: ${e.message}`));
    if (p && !ENDED.includes(p.state)) await cleanup(p, 'closed').catch(e => log(`goal ${g.id}: planner: ${e.message}`));
    db.prepare('UPDATE delegators SET active = 0 WHERE id = ?').run(g.id);
    let follow = null;
    if (room) {
      try {
        follow = await spawn({ delegator: g.id, repo: g.repo, base: g.base || undefined, brief: goals.followupBrief(g, minor), title: `Follow-ups: ${g.title}`.slice(0, 72), mode: 'rule', difficulty: 'normal', host: 'hub', allowTier: true });
        setFollow({ agent: follow.id });
      } catch (e) { log(`goal ${g.id}: follow-up: ${e.message}`); setFollow({ error: e.message.slice(0, 300) }); }
    }
    const merged = goalAgents(g).filter(a => a.state === 'merged' && a.role === 'impl');
    const spent = goalSpend(g);
    const why = follow ? `follow-up task ${follow.id}` : room ? 'the follow-up task could not start: listed only' : 'no budget left for a follow-up: listed only';
    const left = minor.length ? `; ${minor.length} minor gap(s) left (${why}): ${minor.map(x => `${x.id}: ${x.reason}`).join('; ').slice(0, 300)}` : '';
    const text = `goal ${g.id} (${g.title}) done: ${merged.length} PR(s) merged, every requirement met${minor.length ? ' but for minor gaps' : ''}; spent ${spent.usd ? `$${spent.usd.toFixed(2)}, ` : ''}${goals.kfmt(spent.tokens)} tokens${left}`;
    emit(g.id, null, 'goal-done', text, now(), { goal: g.id, merged: merged.length, minor: minor.map(x => x.id), followup: follow?.id || null });
    toast(null, { title: `Goal ${g.id} done`, body: text, choices: [], links: null, dashboard: `${publicUrl}/` });
    const slug = githubSlug(g.repo);
    if (g.issue && slug) {
      const gaps = minor.length ? `\n\nMinor gaps left by the final review (${why}):\n${minor.map(x => `- ${x.id}: ${x.reason}`).join('\n')}` : '';
      goalIssueComment(g, `**Hauptling: goal done.** ${merged.length} PR(s) merged:\n${merged.map(a => `- ${a.pr_url || a.title}`).join('\n')}${gaps}`);
      Promise.resolve(github.issueClose?.(slug, g.issue)).catch(e => log(`goal ${g.id}: closing issue: ${e.message}`));
    }
  }

  /** `hauptling goal status [ID]` (also the planner's own goal): its row, tasks, budget, planner, blocks. */
  function goalStatus({ goal } = {}, who = { role: 'admin' }) {
    let g;
    if (who.role === 'agent') { const r = agentRow(who.agent); if (!['plan', 'verify'].includes(r?.role)) throw new Error('goal status is for a goal\'s planner'); g = goalRow(r.delegator); }
    else g = mustGoal(goal);
    const p = g.plan && planRow(g.plan);
    const planner = g.planner ? agentRow(g.planner) : null;
    const retries = goalJson(g.retries, {});
    const tasks = p ? planTasks(p).map(t => {
      const a = taskAgent(p.id, t.name);
      const status = a ? db.prepare('SELECT text FROM status WHERE identity = ?').get(a.id)?.text ?? null : null;
      return { task: t.name, agent: a?.id ?? null, state: a?.state ?? null, dependsOn: t.dependsOn, covers: t.covers || [], difficulty: t.difficulty || null, pr: a?.pr_url ?? null, status, retries: retries[t.name] || 0, report: a?.report ?? null, spent: a ? goals.agentSpend(goalJson(a.usage, null)) : null, ...(t.map ? { map: mapShow(p, t) } : {}) };
    }) : [];
    const warmLeft = planner && ['done', 'parked'].includes(planner.state) ? Math.max(0, Math.round((goals.WARM_MS - (Date.now() - lastSeen(planner))) / 60e3)) : null;
    const { spec, ...row } = g;
    const byRole = {};
    for (const a of goalAgents(g)) {
      const k = a.role === 'impl' && !a.plan ? 'fix' : a.role || 'impl';
      const x = goals.agentSpend(goalJson(a.usage, null));
      byRole[k] = { usd: Math.round(((byRole[k]?.usd || 0) + x.usd) * 100) / 100, tokens: (byRole[k]?.tokens || 0) + x.tokens, n: (byRole[k]?.n || 0) + 1 };
    }
    // Minor gaps and the done goal's follow-up task (PRD part 4, "Faster goal endings").
    const rv = goalJson(g.review, null);
    const fa = rv?.followup?.agent ? agentRow(rv.followup.agent) : null;
    const followup = rv?.followup ? { ...rv.followup, state: fa?.state ?? null, pr: fa?.pr_url ?? null } : null;
    return {
      ...row, spec, byRole, max_agents: db.prepare('SELECT max_agents FROM delegators WHERE id = ?').get(g.id)?.max_agents ?? null, requirements: goalJson(g.requirements, []), blocks: blocksOf(g), final: goalJson(g.final, null), verdict: goalJson(g.verdict, null), retries,
      review: rv, minor: rv?.minor || [], followup,
      pending: g.pending ? JSON.parse(g.pending) : null, budget: goalBudget(g), estimate: goalEstimate(g), spent: goalSpend(g), tasks,
      merged: tasks.filter(t => t.state === 'merged').length,
      planner: planner ? { id: planner.id, state: planner.state, model: planner.model, warmMinutes: warmLeft } : null,
    };
  }
  const goalList = () => db.prepare('SELECT id FROM goals ORDER BY created_at DESC LIMIT 50').all().map(({ id }) => {
    const s = goalStatus({ goal: id });
    return { id, title: s.title, state: s.state, repo: s.repo, merged: s.merged, tasks: s.tasks.length, blocks: s.blocks.length, budget: s.budget, approveAmendments: Boolean(s.approve_amend) };
  });

  /** `hauptling goal adopt`: a delegator session drives it; the engine and planner go idle, caps and budget stop. */
  function goalAdopt({ goal }) {
    const g = mustGoal(goal);
    if (!goals.engineDrives(g)) throw new Error(`Goal ${g.id} is ${g.state}`);
    goalSet(g.id, { state: 'adopted', prior_state: g.state });
    emit(g.id, null, 'goal-adopted', `goal ${g.id} adopted: a delegator session drives it now; \`hauptling goal release ${g.id}\` hands it back`);
    later(`goal ${g.id}: start`, () => startQueued(g.id));
    return { goal: g.id, delegator: g.id, note: `Run \`hauptling resume --delegator ${g.id}\` in the delegator session (/delegator), then pass --delegator ${g.id}.` };
  }
  /** `hauptling goal release`: back to the engine, its counters reset; the planner hears what changed. */
  async function goalRelease({ goal }) {
    const g = mustGoal(goal);
    if (g.state !== 'adopted') throw new Error(`Goal ${g.id} is not adopted`);
    const p = g.plan && planRow(g.plan);
    const back = p && planTasks(p).every(t => taskAgent(p.id, t.name)?.state === 'merged') ? 'running' : g.prior_state === 'approval' ? (g.plan ? 'running' : 'planning') : g.prior_state || (g.plan ? 'running' : 'planning');
    goalSet(g.id, { state: back, prior_state: null, amendments: 0, retries: '{}', blocks: [], pending: null, warned: 0 });
    db.prepare('UPDATE events SET consumed_at = ? WHERE delegator = ? AND consumed_at IS NULL').run(now(), g.id);
    emit(g.id, null, 'goal-released', `goal ${g.id} released back to the engine; counters reset`);
    if (back === 'running' && p && planTasks(p).every(t => taskAgent(p.id, t.name)?.state === 'merged')) await goalFinalGate(goalRow(g.id));
    else await wakePlanner(goalRow(g.id), 'A person drove this goal for a while and handed it back: check the state and carry on.');
    return { goal: g.id, state: goalRow(g.id).state };
  }
  /** `hauptling goal kill`: the planner and every queued, waiting and running task; merged work is never touched. */
  async function goalKill({ goal }) {
    const g = mustGoal(goal);
    if (['done', 'killed'].includes(g.state)) throw new Error(`Goal ${g.id} is ${g.state}`);
    goalSet(g.id, { state: 'killed', done_at: now() });
    if (g.plan && planRow(g.plan)?.state === 'active') db.prepare("UPDATE plans SET state = 'cancelled', ended_at = ? WHERE id = ?").run(now(), g.plan);
    const p = g.planner && agentRow(g.planner);
    if (p) await savePlannerNotes(p).catch(e => log(`goal kill ${p.id}: saving planner notes failed: ${e.message}`));
    const killed = [];
    for (const a of goalAgents(g).filter(x => ![...ENDED, 'failed'].includes(x.state))) {
      try { await cleanup(a, 'killed', { resumeQueue: false }); killed.push(a.id); } catch (e) { log(`goal kill ${a.id}: ${e.message}`); }
    }
    for (const t of db.prepare("SELECT id, state FROM tests WHERE purpose = 'goal' AND state IN ('queued', 'running')").all()) if (goalJson(kvGet(db, `goal-job:${t.id}`), {}).goal === g.id) cancelTests([t], 'goal killed');
    db.prepare('UPDATE delegators SET active = 0 WHERE id = ?').run(g.id);
    emit(g.id, null, 'goal-killed', `goal ${g.id} killed: ${killed.length} worker(s) stopped; merged work stays`);
    return { goal: g.id, killed };
  }
  /** `hauptling goal raise`: more budget, max, amendments or retries; the blocks they caused clear. Without options: clears every block (and reruns a blocked final gate). */
  async function goalRaise({ goal, budget, max, amendments, retries }) {
    const g = mustGoal(goal);
    const f = {};
    if (budget != null) {
      const b = goals.parseBudget(budget, Object.keys(models().vendors));
      if (b?.usd && unpricedVendors().length) throw new Error(`A dollar budget can't count ${unpricedVendors().join(', ')} (no prices in models.json): give tokens`);
      // A cap at or under what is already used would block at once, which is never meant.
      const spent = b?.points ? goals.pointsUse(b.points, goalPointRows(g)).filter(u => u.over).map(u => `${u.vendor} /${u.per} has used ${Math.round(u.used * 10) / 10} pt`)
        : b?.usd ? [goalSpend(g).usd].filter(u => u >= b.usd).map(u => `$${u.toFixed(2)} is used`)
          : b?.tokens ? [goalSpend(g).tokens].filter(u => u >= b.tokens).map(u => `${goals.kfmt(u)} tokens are used`) : [];
      if (spent.length) throw new Error(`--budget ${budget} is not above what goal ${g.id} has already used (${spent.join(', ')}): it would block at once; give more`);
      // Points: the caps given replace those of the same vendor and period, the others stay.
      const points = b?.points ? goals.mergePoints(goals.pointCaps(g), b.points) : null;
      Object.assign(f, { budget_usd: b?.usd ?? null, budget_tokens: b?.tokens ?? null, budget_points: points, warned: 0 });
    }
    if (amendments != null) f.amend_limit = Math.max(g.amendments, Number(amendments));
    if (retries != null) f.retry_limit = Number(retries);
    if (max != null) { if (!(Number(max) >= 1 && Number(max) <= 20)) throw new Error('--max must be 1–20'); db.prepare('UPDATE delegators SET max_agents = ? WHERE id = ?').run(Number(max), g.id); }
    if (Object.keys(f).length) goalSet(g.id, f);
    const kinds = { budget: budget != null, points: budget != null, amendments: amendments != null, retries: retries != null };
    const plain = !Object.values(kinds).some(Boolean) && max == null;
    const before = blocksOf(goalRow(g.id));
    for (const b of before) if (plain || kinds[b.kind]) goalUnblock(goalRow(g.id), b.kind, b.agent ?? null);
    if (plain && before.some(b => b.kind === 'final-gate')) await goalFinalGate(goalRow(g.id));
    if (plain && before.some(b => b.kind === 'verifier')) await goalVerify(goalRow(g.id));
    if (kinds.retries || kinds.amendments) await wakePlanner(goalRow(g.id), `The user raised ${[kinds.retries && `retries to ${f.retry_limit} per task`, kinds.amendments && `amendments to ${f.amend_limit}`].filter(Boolean).join(' and ')}: carry on.`);
    goalBudgetCheck(goalRow(g.id));
    await startQueued(g.id);
    return { goal: g.id, blocks: blocksOf(goalRow(g.id)), budget: goalBudget(goalRow(g.id)) };
  }
  /** `hauptling goal ask ID "text"`: a note from you; the planner is woken (unparked) with it. */
  async function goalAsk({ goal, text }) {
    const g = mustGoal(goal);
    const planner = await wakePlanner(g, `From the user: ${bounded(text, 2000, 'Note')}`.slice(0, 240));
    if (!planner) throw new Error(`Goal ${g.id} is ${g.state}: no planner to ask`);
    return { goal: g.id, planner };
  }
  /** `hauptling goal spec ID --file F`: the spec changes (an amendment); the planner replans from it. */
  async function goalSpec({ goal, spec }) {
    const g = mustGoal(goal);
    if (!goals.engineDrives(g)) throw new Error(`Goal ${g.id} is ${g.state}`);
    if (!String(spec || '').trim()) throw new Error('The spec is empty');
    if (g.plan && g.amendments >= g.amend_limit) throw new Error(`Amendments are used up (${g.amend_limit}); \`hauptling goal raise ${g.id} --amendments N\` first`);
    const rv = goalJson(g.review, null);
    goalSet(g.id, { spec: String(spec).slice(0, 60000), amendments: g.plan ? g.amendments + 1 : g.amendments, ...(rv ? { review: JSON.stringify({ ...rv, small: false }) } : {}) });
    if (g.plan) kvSet(db, `goal-free-amend:${g.id}`, '1');
    const planner = await wakePlanner(goalRow(g.id), 'The user edited the spec: `hauptling goal status --spec` prints the new one (your brief has the old). Submit the plan again for it.');
    return { goal: g.id, planner };
  }
  function goalPause({ goal, paused }) {
    const g = mustGoal(goal);
    goalSet(g.id, { paused: paused ? 1 : 0 });
    if (!paused) later(`goal ${g.id}: start`, () => startQueued(g.id));
    return { goal: g.id, paused: Boolean(paused) };
  }
  /** Every poll: budgets of live goals. */
  function goalTick() {
    for (const { id } of db.prepare("SELECT id FROM goals WHERE state IN ('planning', 'approval', 'running', 'final', 'verifying')").all()) {
      try { goalBudgetCheck(goalRow(id)); } catch (e) { log(`goal ${id}: ${e.message}`); }
    }
  }

  // ---------- adversarial review (PRD "Software Factory", part 1) ----------
  /** The review rules for a reported implementer, or null when it isn't reviewed (off, not an implementer, on a satellite). */
  function reviewOf(a) {
    if (!a || a.role !== 'impl' || a.host !== 'hub') return null;
    const d = delegatorRow(a.delegator);
    if (!d || a.review === 0 || !(a.review || d.review)) return null;
    return { order: REVIEW_ORDERS.includes(d.review_order) ? d.review_order : 'after-gate', rounds: Math.max(0, Number(d.fix_rounds ?? 3)) };
  }
  const approved = (a) => a.review_state === 'approved' && a.review_sha === a.sha;

  /** At the start of the gate: 'before-gate' reviews first (true: the gate waits); 'parallel' starts the review beside it. */
  async function reviewFirst(a) {
    const rv = reviewOf(a);
    if (!rv || approved(a) || rv.order === 'after-gate') return false;
    await requestReview(a);
    if (rv.order === 'before-gate') { setStatus(a.id, 'review: waiting for it before the gate'); return true; }
    return false;
  }

  /** Before a merge: true while the reported head still needs an approval (its review is requested if it isn't running). */
  async function awaitReview(a) {
    const rv = reviewOf(a);
    if (!rv || approved(a)) return false;
    if (a.review_state === 'stuck' && a.review_sha === a.sha) return true;
    await requestReview(a);
    return true;
  }

  /**
   * Reviews the implementer's reported head: its reviewer (spawned on the first round, kept for later ones) is given
   * the round. A review already running on this head is left alone.
   */
  async function requestReview(a) {
    a = agentRow(a.id);
    if (['reviewing', 'stuck'].includes(a.review_state) && a.review_sha === a.sha) return;
    const round = (a.review_round || 0) + 1;
    update(a.id, { review_state: 'reviewing', review_sha: a.sha, review_round: round });
    let r = a.reviewer ? agentRow(a.reviewer) : null;
    if (r && [...ENDED, 'failed', 'exited'].includes(r.state)) r = null;
    if (!r) {
      r = spawnReviewer(a);
      kvSet(db, `review-turns:${r.id}`, JSON.stringify({ round, since: null })); // a new reviewer: its whole session counts
      emit(a.delegator, a.id, 'review-requested', `${a.id} review round ${round} on ${a.sha.slice(0, 8)}: reviewer ${r.id} (${r.vendor} ${r.model})${r.note ? `; ${r.note}` : ''}`);
      later(`review ${a.id}`, () => startQueued(a.delegator));
      return;
    }
    emit(a.delegator, a.id, 'review-requested', `${a.id} review round ${round} on ${a.sha.slice(0, 8)}: ${r.id}`);
    // A new round starts a fresh turn count (PRD "Fewer, smaller turns" item 3).
    kvSet(db, `review-turns:${r.id}`, JSON.stringify({ round, since: now() }));
    const live = ['working', 'blocked', 'done'].includes(r.state) && r.slot;
    // A reviewer that gave its verdict is back at work (unparked if parked); a queued or starting one starts at the new head anyway.
    if (['done', 'parked', 'paused'].includes(r.state)) reworkAgent(r.id, `review round ${round}`);
    const text = `Review round ${round}: ${a.id} reported again (head ${a.sha.slice(0, 8)}); your clone is now at that head. Read .hauptling/round-${round}.md first: the diff since your last verdict and fresh review facts, in one file. Check your earlier findings were addressed (\`hauptling review show\`), then give your verdict.`;
    if (!live) { // its round file is written again, with facts, when it starts (workerOptions)
      await sendMail('hauptling', r.id, text);
      return;
    }
    await syncReviewer(agentRow(r.id)).catch(e => log(`review ${r.id}: moving to the new head failed: ${e.message}`));
    // The round's diff and facts go in a file before the mail, so the reviewer starts with all of it.
    later(`review round ${a.id}`, async () => {
      const facts = await factsWithin(agentRow(r.id));
      if (agentRow(a.id).review_round !== round) return; // a newer round took over meanwhile
      await writeRound(agentRow(r.id), agentRow(a.id), facts).catch(e => log(`review round ${r.id}: ${e.message}`));
      await sendMail('hauptling', r.id, text);
    });
  }

  // ---------- review pre-pass (PRD "Software Factory" part 3) ----------
  /** Lines a diff adds that are usually left over from debugging. */
  const LEFTOVERS = [[/\bconsole\.(log|debug)\(/, 'console.log'], [/\bdebugger\b/, 'debugger'], [/\b(it|test|describe)\.only\(/, '.only'], [/\b(TODO|FIXME|XXX)\b/, 'TODO'], [/\bbreakpoint\(\)|pdb\.set_trace\(/, 'breakpoint']];
  const FACT_CMDS = ['lint', 'typecheck', 'coverage'];
  const tail = (text, n = 30) => String(text || '').trim().split('\n').slice(-n).join('\n');
  /**
   * Facts for the reviewer of `r.depends_on` at its reported head, computed once per head in the reviewer's container
   * (its clone is at that head): the repo's `lint`/`typecheck`/`coverage` argv (hauptling.json), debug leftovers the
   * diff adds, and CodeGraph's view of the changed files. Stored in kv `review-facts:<implementer>`; also a PR comment.
   */
  /**
   * What a reviewer's facts are about: a PR reviewer's implementer at its head, or a final reviewer's goal range.
   * `key` is where they are kept (kv), `sha` the head they hold for, `impl` the implementer (PR reviewers only).
   */
  function factsSubject(r) {
    if (r?.role === 'review') {
      const a = agentRow(r.depends_on);
      return a?.sha ? { key: `review-facts:${a.id}`, sha: a.sha, range: a.stack_base ? `${a.stack_base}..${a.sha}` : `origin/${a.base}...${a.sha}`, label: a.id, impl: a } : null;
    }
    if (r?.role === 'verify') {
      const v = verifyRange(goalRow(r.delegator));
      return v ? { key: `review-facts:${r.id}`, sha: v.sha, range: v.range, label: `goal ${r.delegator}`, impl: null } : null;
    }
    return null;
  }
  /** The facts already computed for the reviewer's current subject, or null. */
  function factsNow(r) {
    const s = factsSubject(r);
    if (!s) return null;
    try { const f = JSON.parse(kvGet(db, s.key) || '{}'); return f.sha === s.sha ? f.text : null; } catch { return null; }
  }
  /** One run per subject head at a time: the SessionStart hook, a brief and a round mail may all ask at once. */
  const factsRuns = new Map();
  function reviewFacts(r) {
    const s = factsSubject(r);
    if (!s || !r.slot || !r.dir) return Promise.resolve(null);
    const k = `${s.key}@${s.sha}`;
    if (!factsRuns.has(k)) factsRuns.set(k, computeFacts(r, s).finally(() => factsRuns.delete(k)));
    return factsRuns.get(k);
  }
  /** The reviewer's facts, computed if need be, waiting at most `ms`; null when not ready by then (they go on). */
  async function factsWithin(r, ms = FACTS_WAIT_MS) {
    const have = factsNow(r);
    if (have) return have;
    let t;
    await Promise.race([reviewFacts(r).catch(e => log(`review facts ${r.id}: ${e.message}`)), new Promise(res => { t = setTimeout(res, ms); t.unref?.(); })]);
    clearTimeout(t);
    return factsNow(r);
  }
  async function computeFacts(r, s) {
    const a = s.impl;
    const key = s.key;
    try { if (JSON.parse(kvGet(db, key) || '{}').sha === s.sha) return null; } catch {}
    const range = s.range;
    const cfg = await repoConfig(r);
    const parts = [];
    for (const name of FACT_CMDS) {
      const argv = cfg[name];
      if (!Array.isArray(argv) || !argv.length || !argv.every(x => typeof x === 'string') || !host.workerExec) continue;
      try {
        const out = await host.workerExec(r.id, argv, { timeout: 300e3 });
        parts.push(`## ${name}: passed\n${tail(`${out.stdout || ''}${out.stderr || ''}`, 10) || '(no output)'}`);
      } catch (e) {
        parts.push(`## ${name}: failed\n${tail(`${e.stdout || ''}\n${e.message}`)}`);
      }
    }
    const diff = await host.run(r.slot, ['git', '-C', r.dir, 'diff', '-U0', range]).then(x => x.stdout, () => '');
    const hits = [];
    let file = null;
    for (const line of diff.split('\n')) {
      if (line.startsWith('+++ ')) { file = line.replace(/^\+\+\+ (b\/)?/, ''); continue; }
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
      for (const [re, what] of LEFTOVERS) if (re.test(line)) { hits.push(`${file}: ${what}: ${line.slice(1).trim().slice(0, 120)}`); break; }
    }
    const gateJob = a && db.prepare("SELECT report FROM tests WHERE agent = ? AND sha = ? AND purpose = 'gate' AND gpu = 0 AND on_host = 0 AND report IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(a.id, a.sha);
    const cr = goalJson(gateJob?.report, null);
    if (cr?.checks?.length) {
      const how = (c) => (c.head !== 'pass' ? 'fails on the head' : c.zero ? 'ran zero tests: proves nothing' : c.start === 'pass' ? 'passes on the start point too: proves nothing' : c.start === 'fail' ? 'fails on the start point, passes on the head: proves the change' : 'not run on the start point');
      parts.push(`## The task's checks (the planner's tests for it)\n${cr.checks.map(c => `- \`${c.argv.join(' ')}\`: ${how(c)}`).join('\n')}${cr.checks_changed?.length ? `\nCheck files the implementer changed (were they weakened?): ${cr.checks_changed.join(', ')}` : ''}${cr.checks_error ? `\n(${cr.checks_error})` : ''}`);
    }
    parts.push(`## Debug leftovers added by the diff\n${hits.length ? hits.slice(0, 20).join('\n') + (hits.length > 20 ? `\n… and ${hits.length - 20} more` : '') : 'none'}`);
    const files = (await host.run(r.slot, ['git', '-C', r.dir, 'diff', '--name-only', range]).then(x => x.stdout, () => '')).split('\n').filter(Boolean);
    if (codegraph.enabled(cfg) && host.workerExec && files.length) {
      const seen = [];
      for (const f of files.slice(0, 5)) {
        const out = await host.workerExec(r.id, ['codegraph', 'node', f], { timeout: 60e3 }).then(x => x.stdout, () => '');
        if (out.trim()) seen.push(`### ${f}\n${String(out).trim().split('\n').slice(0, 25).join('\n')}`);
      }
      if (seen.length) parts.push(`## Where the changed files are used (CodeGraph)\n${seen.join('\n')}`);
    }
    const text = `# Facts for ${s.label} at ${s.sha.slice(0, 8)} (computed by Hauptling, no model)\n\n${parts.join('\n\n')}`.slice(0, 12000);
    kvSet(db, key, JSON.stringify({ sha: s.sha, text }));
    bus.emit(`facts:${key}`);
    const slug = a && githubSlug(a.repo);
    if (slug && a.pr_number && github.prComment) Promise.resolve(github.prComment(slug, a.pr_number, `### Pre-review facts (${a.sha.slice(0, 8)})\n\n${text.replace(/^# .*\n\n/, '')}`.slice(0, 60000))).catch(e => log(`facts comment ${a.id}: ${e.message}`));
    return text;
  }
  /** `hauptling review facts` (a reviewer): the facts for its implementer's head, waiting up to `timeout` s for them. */
  async function reviewFactsGet(who, { timeout = 240 } = {}) {
    const r = agentRow(who.agent);
    if (!['review', 'verify'].includes(r?.role)) throw new Error('Only reviewers have review facts');
    const s = factsSubject(r);
    if (!s) return { text: 'No change to give facts about yet.' };
    const read = () => factsNow(r);
    let text = read();
    if (!text) {
      later(`review facts ${s.label}`, () => reviewFacts(r));
      const end = Date.now() + Math.min(Number(timeout) || 240, 540) * 1000;
      while (!text && Date.now() < end) {
        await new Promise(res => { const t = setTimeout(res, Math.min(5000, end - Date.now())); bus.once(`facts:${s.key}`, () => { clearTimeout(t); res(); }); });
        text = read();
      }
    }
    return { text: text || 'Facts are not ready yet (still running). Review without them, or run `hauptling review facts` again later.' };
  }

  /**
   * `list`'s models for a reviewer wanting `tier`: those at the nearest tier (at or above it first), cheapest first,
   * unknown prices last.
   */
  function reviewModels(list, tier) {
    const rank = (m) => (m.tier >= tier ? m.tier - tier : 100 + tier - m.tier);
    const price = (m) => (m.usd_in == null || m.usd_out == null ? Number.MAX_VALUE : m.usd_in + m.usd_out);
    const best = Math.min(...list.map(rank));
    return list.filter(m => rank(m) === best).sort((x, y) => price(x) - price(y));
  }

  /**
   * The reviewer's vendor and model: the implementer's tier, at least 2; on another enabled vendor with headroom, else
   * the implementer's vendor with a different model at that tier or higher. `review_with` overrides.
   */
  function reviewerChoice(cfg, a) {
    const want = (() => { try { return JSON.parse(a.review_with || '{}') || {}; } catch { return {}; } })();
    const own = cfg.vendors[a.vendor]?.models || [];
    const tier = Math.max(2, own.find(m => m.id === a.model)?.tier ?? 0);
    const fitting = (v) => reviewModels(cfg.vendors[v]?.models || [], tier);
    const withRoom = (v) => fitting(v).find(m => roomy(v, m.id));
    if (want.vendor || want.model) {
      const vendor = want.vendor || impliedVendor(cfg, want.model);
      if (!vendor) throw new Error(`No vendor has model ${want.model}`);
      const entry = want.model ? findModel(cfg, vendor, want.model) : withRoom(vendor) || fitting(vendor)[0];
      if (!entry) throw new Error(`No models for ${vendor}`);
      return { vendor, entry };
    }
    for (const vendor of vendorsAfter(cfg, a.vendor).filter(v => v !== a.vendor)) {
      const entry = withRoom(vendor);
      if (entry) return { vendor, entry };
    }
    const others = own.filter(m => m.id !== a.model);
    const entry = reviewModels(others, tier)[0] || own.find(m => m.id === a.model);
    return { vendor: a.vendor, entry, note: 'same vendor: no other has headroom' };
  }

  /** A reviewer row for the implementer, queued ahead of its delegator's new tasks (behind unparking agents), on the hub. */
  function spawnReviewer(a) {
    const cfg = models();
    const { vendor, entry, note } = reviewerChoice(cfg, a);
    const id = `${vendor}_${sanitizeModel(entry.id)}_${hex(3).slice(0, 5)}`;
    const front = db.prepare('SELECT COALESCE(MIN(priority), 1) - 1 n FROM agents WHERE delegator = ?').get(a.delegator).n;
    db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, test_writer, state, token, created_at, updated_at, role, depends_on, start_from, effort, want_host, priority)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'queued', ?, ?, ?, 'review', ?, ?, ?, 'hub', ?)`).run(
      id, a.delegator, vendor, entry.id, a.repo, a.base, `hl/${id}`, a.brief, `Review: ${a.title}`.slice(0, 72), token(), now(), now(), a.id, a.branch, effortFor(cfg, vendor, entry), front);
    mail.addIdentity(db, id, vendor, sanitizeModel(entry.id), a.repo);
    update(a.id, { reviewer: id });
    return { id, vendor, model: entry.id, note };
  }

  /** Moves a reviewer's clone to its implementer's pushed head (the broker fetches: workers hold no GitHub credentials). */
  async function syncReviewer(r) {
    const a = agentRow(r.depends_on);
    if (!a) return;
    await git(r, ['fetch', '--quiet', 'origin']);
    await git(r, ['checkout', '--quiet', '--force', '-B', r.branch, `origin/${a.branch}`]);
  }

  /** Approved: the merge goes on where the review held it (the gate first for 'before-gate'). */
  async function reviewPassed(a) {
    if (reviewOf(a)?.order === 'before-gate') return gate(a.id);
    if (a.gate === 'ci') return delegatorRow(a.delegator).automerge ? autoMerge(a) : emitReady(a, ' (review approved)');
    if (a.gate === 'off') return land(a);
    if (a.gate === 'push' && !delegatorRow(a.delegator).gate) return land(a);
    const round = gateRound(a.id, a.sha);
    if (round.length && round.every(x => x.report?.status === 'pass')) return gatePassed(a);
    // The gate is still running: its result merges.
  }

  /** `findings` as the reviewer gave them → checked [{file, line, severity, text}]. */
  function checkFindings(findings) {
    if (findings == null) return [];
    if (!Array.isArray(findings)) throw new Error('Findings must be a JSON array of {file, line?, severity, text}');
    if (findings.length > FINDINGS_MAX) throw new Error(`At most ${FINDINGS_MAX} findings; keep the ones worth a fix round`);
    return findings.map((f, i) => {
      const at = `Finding ${i + 1}`;
      if (!f || typeof f !== 'object') throw new Error(`${at} is not an object`);
      if (typeof f.text !== 'string' || !f.text.trim()) throw new Error(`${at} has no "text"`);
      if (f.text.length > FINDING_TEXT_MAX) throw new Error(`${at}: "text" is over ${FINDING_TEXT_MAX} characters`);
      const severity = String(f.severity || 'medium').toLowerCase();
      if (!SEVERITIES.includes(severity)) throw new Error(`${at}: severity must be high, medium or low`);
      if (f.file != null && typeof f.file !== 'string') throw new Error(`${at}: "file" must be a path`);
      const line = f.line == null ? null : Number(f.line);
      if (line != null && !(Number.isInteger(line) && line > 0)) throw new Error(`${at}: "line" must be a positive whole number`);
      return { file: f.file ? String(f.file).slice(0, 300) : null, line, severity, text: f.text.trim() };
    });
  }

  /** The PR comment for one verdict (also the text `review show` prints). */
  function reviewText(rev, findings) {
    const head = `**Hauptling review, round ${rev.round}** (${rev.reviewer}, ${rev.sha.slice(0, 8)}): ${rev.verdict === 'approve' ? 'approved' : 'changes requested'}${rev.summary ? `\n\n${rev.summary}` : ''}`;
    const lines = findings.map(f => `- **${f.severity}**${f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ''}\`` : ''}: ${f.text}`);
    return [head, ...(lines.length ? ['', ...lines] : [])].join('\n');
  }

  /** `hauptling review approve|changes` from a reviewer: recorded, posted on the PR, and the implementer merges or fixes. */
  async function reviewSubmit(who, { verdict, summary = '', findings = [] }) {
    const r = agentRow(who.agent);
    if (r.role !== 'review') throw new Error('Only a reviewer gives a verdict; run `hauptling report` when your task is done');
    if (!['approve', 'changes'].includes(verdict)) throw new Error('Verdict must be approve or changes');
    const text = String(summary || '').trim() ? bounded(String(summary).trim(), MAIL_MAX, 'Summary') : '';
    const list = checkFindings(findings);
    if (verdict === 'changes' && !list.length) throw new Error('Requesting changes needs at least one finding (--file findings.json)');
    const a = agentRow(r.depends_on);
    if (!a || ENDED.includes(a.state)) throw new Error(`${r.depends_on} has ended: there is nothing left to review. End your turn.`);
    if (a.review_state !== 'reviewing') throw new Error(`No review of ${a.id} is waiting on you now (it is being fixed, or your verdict is in). End your turn; a new round comes as a message.`);
    const rev = { agent: a.id, reviewer: r.id, round: a.review_round, sha: a.review_sha, verdict, summary: text };
    db.prepare('INSERT INTO reviews (agent, reviewer, round, sha, verdict, summary, findings, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(rev.agent, rev.reviewer, rev.round, rev.sha, verdict, text, JSON.stringify(list), now());
    update(r.id, { state: 'done', report: text || verdict, idle: 0, gate: 'none' });
    setStatus(r.id, `done: reviewed ${a.id} (${verdict === 'approve' ? 'approved' : 'changes requested'})`.slice(0, STATUS_MAX));
    const slug = githubSlug(a.repo);
    if (slug && a.pr_number && github.prComment) {
      Promise.resolve(github.prComment(slug, a.pr_number, reviewText(rev, list))).catch(e => log(`review comment ${a.id}: ${e.message}`));
    }
    const rv = reviewOf(a);
    if (verdict === 'approve') {
      update(a.id, { review_state: 'approved', review_fixes: 0 });
      emit(a.delegator, a.id, 'review-approved', `${a.id} approved by ${r.id} (round ${rev.round})${text ? `: ${text}` : ''}`, now(), { reviewer: r.id, round: rev.round, sha: rev.sha });
      const cur = agentRow(a.id);
      if (cur.sha === rev.sha && awaitingMerge(cur) && !heldMerge(a.id)) await reviewPassed(cur);
      return { recorded: 'approve', note: 'Approved. End your turn; keep the session open in case the worker reports again.' };
    }
    const fixes = (a.review_fixes || 0) + 1;
    const gist = text || `${list.length} finding(s)`;
    if (rv && fixes > rv.rounds) {
      update(a.id, { review_state: 'stuck', review_fixes: 0 });
      setStatus(a.id, `blocked: review still requests changes after ${rv.rounds} fix round(s)`.slice(0, STATUS_MAX));
      emit(a.delegator, a.id, 'review-stuck', `${a.id} stuck: review: ${r.id} still requests changes after ${rv.rounds} fix round(s): ${gist}. Not merging. Reply to ${a.id} with what to do (it reports again and is reviewed again), \`hauptling merge ${a.id}\` to merge it as it is, or kill it.`, now(), { reviewer: r.id, round: rev.round, sha: rev.sha, fixes: rv.rounds, findings: list.length });
      return { recorded: 'changes', note: 'Recorded. The fix rounds are used up, so the delegator decides now. End your turn.' };
    }
    update(a.id, { review_state: 'changes', review_fixes: fixes });
    emit(a.delegator, a.id, 'review-changes', `${a.id} changes requested by ${r.id} (round ${rev.round}, fix ${fixes}/${rv?.rounds ?? '?'}): ${gist}`, now(), { reviewer: r.id, round: rev.round, sha: rev.sha, fix: fixes, findings: list.length });
    if (awaitingMerge(a) && !heldMerge(a.id)) {
      reworkAgent(a.id, 'review requested changes');
      await sendMail('hauptling', a.id, `Review round ${rev.round} requested changes (${list.length} finding(s)): ${gist}`.slice(0, MAIL_MAX - 90) + ` \`hauptling review show\` lists them. Fix, commit, then report again.`);
    }
    return { recorded: 'changes', note: 'Recorded; the worker fixes and reports again, and you get the next round as a message. End your turn.' };
  }

  /** The verdicts on a task, newest first: a reviewer's or implementer's own (workers), or any agent's (admin). */
  function reviewShow({ agent } = {}, who = { role: 'admin' }) {
    let id;
    if (who.role === 'agent') {
      const me = agentRow(who.agent);
      id = me.role === 'review' ? me.depends_on : me.id;
    } else id = mustAgent(agent).id;
    const rows = db.prepare('SELECT * FROM reviews WHERE agent = ? ORDER BY id DESC').all(id).map(x => ({ ...x, findings: JSON.parse(x.findings || '[]') }));
    return { agent: id, reviews: rows, text: rows.map(x => reviewText(x, x.findings)).join('\n\n') || `No review of ${id} yet` };
  }

  /** A reviewer ended (killed, failed) while its implementer waits on it: a new reviewer takes the round. */
  function reviewerGone(r) {
    const a = agentRow(r.depends_on);
    if (!a || a.reviewer !== r.id || ENDED.includes(a.state)) return;
    update(a.id, { reviewer: null, ...(a.review_state === 'reviewing' ? { review_state: null } : {}) });
    if (a.review_state === 'reviewing' && awaitingMerge(a) && !heldMerge(a.id)) later(`review ${a.id}`, () => awaitReview(agentRow(a.id)));
  }

  /**
   * Stores a question and notifies you; the answer page is keyed by a random nonce, not a token. A worker's own
   * question (`own`, not the broker's test-round ask) also reaches its delegator as `[question]`.
   */
  function postAsk(a, question, choices, { remoteId = null, own = true } = {}) {
    const nonce = token();
    const r = db.prepare('INSERT INTO asks (agent, question, choices, at, nonce, remote_id) VALUES (?, ?, ?, ?, ?, ?)').run(a.id, question, JSON.stringify(choices), now(), nonce, remoteId);
    const id = Number(r.lastInsertRowid);
    if (satellite) { // the hub notifies you and keeps the answer page
      satellite.queue(a.id, 'ask', JSON.stringify({ ask: id, question, choices, own }));
      return id;
    }
    const page = `${publicUrl}/ask/${id}?k=${nonce}`;
    notify({ title: `${a.id} asks`, body: question, choices, links: { page, choice: (i) => `${page}&choice=${i}` }, dashboard: `${publicUrl}/` });
    log(`ask ${id} from ${a.id}: ${page}`);
    if (own && a.delegator) {
      const how = `\n  Answer with \`hauptling reply ${a.id} "<answer>"\`, or on ${page}`;
      const what = `${a.id} asks: ${question}${choices.length ? `\n  choices: ${choices.join(' | ')}` : ''}`;
      emit(a.delegator, a.id, 'question', `${what.slice(0, 600 - how.length)}${how}`, now(), { questions: [question], choices, ask: id });
    }
    return id;
  }

  async function ask(who, { question, choices = [] }) {
    const a = agentRow(who.agent);
    const q = bounded(question, MAIL_MAX, 'Question');
    const opts = choices.map(c => bounded(c, 80, 'Choice'));
    kvDel(db, `nudged:${a.id}`); // an ask ends the idle episode (PRD "No stuck agents, part 2")
    kvDel(db, `watch:${a.id}`);
    update(a.id, { state: 'blocked' });
    setStatus(a.id, `blocked: ${q}`.slice(0, STATUS_MAX));
    const id = postAsk(a, q, opts);
    return { ask: id, note: 'Question sent to the user. End your turn now; the answer arrives as your next message.' };
  }

  async function answer({ ask: askId, choice, text }) {
    const q = db.prepare('SELECT * FROM asks WHERE id = ?').get(Number(askId));
    if (!q) throw new Error(`No question ${askId}`);
    if (q.answered_at) return { already: q.answer };
    const value = text ?? JSON.parse(q.choices)[Number(choice)];
    if (value == null) throw new Error('No such choice');
    db.prepare('UPDATE asks SET answer = ?, answered_at = ? WHERE id = ?').run(String(value), now(), q.id);
    const a = agentRow(q.agent);
    if (a.host !== 'hub' && hub) return { answered: value, ...(await remote(a, 'answer', { agent: a.id, ask: q.remote_id, text: String(value) })) };
    if (a.state === 'blocked') update(a.id, { state: 'working' });
    if (a.state === 'paused' && a.paused_state === 'blocked') update(a.id, { paused_state: 'working' });
    setStatus(a.id, `working: ${a.title}`.slice(0, STATUS_MAX));
    await sendMail('user', a.id, `Answer to "${q.question.slice(0, 120)}": ${value}`.slice(0, MAIL_MAX));
    return { answered: value };
  }

  /** Free-text reply from you: answers the agent's open question if it has one. */
  async function reply({ agent, text }) {
    const a = mustAgent(agent);
    const open = db.prepare('SELECT id FROM asks WHERE agent = ? AND answered_at IS NULL ORDER BY id DESC LIMIT 1').get(a.id);
    if (open) return answer({ ask: open.id, text: bounded(text, 250, 'Reply') });
    if (a.host !== 'hub' && hub) return remote(a, 'reply', { agent: a.id, text });
    return { sent: await sendMail('user', a.id, text) };
  }

  // ---------- tests ----------
  const testRoundAsk = () => Math.max(1, Math.floor(Number(host.testRoundAsk?.() ?? TEST_ROUND_ASK)) || TEST_ROUND_ASK);
  /**
   * `reuse`: a full-suite job that already passed on this commit (`passedOn`). The new job is then done at once
   * with that result and never runs (PRD "Faster test loop").
   */
  function requestTest({ agent, requester, sha, branch, selector = '', gpu = false, artifacts = [], timeout_s = 1800, purpose = 'agent', repo, onHost = false, reuse = null }) {
    const a = agent ? agentRow(agent) : null;
    const round = a && purpose === 'agent' ? db.prepare("SELECT COUNT(*) n FROM tests WHERE agent = ? AND purpose = 'agent'").get(a.id).n + 1 : 1;
    if (a && purpose === 'gate') supersedeGates(a.id, sha);
    const id = `t_${hex(4)}`;
    db.prepare(`INSERT INTO tests (id, agent, requester, repo, sha, branch, selector, gpu, artifacts, timeout_s, round, purpose, state, created_at, on_host)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`).run(id, a?.id ?? null, requester, repo || a.repo, sha, branch || a?.branch || null, selector, gpu ? 1 : 0, JSON.stringify(artifacts), Number(timeout_s), round, purpose, now(), onHost ? 1 : 0);
    if (reuse) {
      const report = { ...reuse.report, id, reused: reuse.id, duration_s: 0, resources: undefined, notes: `not run again: ${reuse.id} already passed on this commit` };
      db.prepare("UPDATE tests SET state = 'done', report = ?, claimed_at = ?, done_at = ? WHERE id = ?").run(JSON.stringify(report), now(), now(), id);
      testSynced(id);
      bus.emit('tests');
      return { id, round, reused: reuse.id, report };
    }
    testSynced(id);
    if (a && round % testRoundAsk() === 0 && PAUSABLE.includes(a.state)) {
      const q = `${a.id} is on test round ${round}. Keep iterating?`;
      // The rules engine answers the first such ask for you (quiet event); later ones go to the user.
      const ruled = emit(a.delegator, a.id, 'test-rounds', q, now(), { round });
      if (!ruled) {
        update(a.id, { state: 'blocked' });
        setStatus(a.id, `blocked: test round ${round}`);
        postAsk(a, q, ['Keep going', 'Stop and report what you have'], { own: false });
      }
    }
    bus.emit('tests');
    pump().catch(e => log(`test pump: ${e.message}`));
    return { id, round };
  }

  /**
   * Cancels test jobs: queued ones are marked done/cancelled, running ones too and their container is
   * stopped. A cancelled job never reaches testReport or gateResult (its late result is discarded).
   */
  function cancelTests(rows, notes, { resumeQueue = true } = {}) {
    for (const { id, state } of rows) {
      const report = JSON.stringify({ id, status: 'cancelled', passed: 0, failed: 0, skipped: 0, failures: [], notes });
      db.prepare("UPDATE tests SET state = 'done', report = ?, done_at = ? WHERE id = ?").run(report, now(), id);
      testSynced(id);
      kvDel(db, `gpu:need:${id}`);
      kvDel(db, `gpu:wait:${id}`);
      bus.emit(`test:${id}`);
      if (state === 'running' && hostRuns.has(id)) hostRuns.get(id).abort();
      else if (state === 'running') Promise.resolve(host.killTestJob?.(id)).catch(e => log(`kill test ${id}: ${e.message}`));
    }
    if (rows.length && resumeQueue) pump().catch(e => log(`test pump: ${e.message}`));
  }
  /** A newer report supersedes the agent's gate jobs for other shas. */
  function supersedeGates(agentId, sha) {
    cancelTests(db.prepare("SELECT id, state FROM tests WHERE agent = ? AND purpose = 'gate' AND state IN ('queued', 'running') AND sha != ?").all(agentId, sha), 'superseded by a newer report');
  }
  /** An agent that ended (killed, closed, failed, merged, handed off) gives up all its queued and running test jobs. */
  function cancelAgentTests(agentId, why, options) {
    cancelTests(db.prepare("SELECT id, state FROM tests WHERE agent = ? AND state IN ('queued', 'running')").all(agentId), `agent ${why}`, options);
  }

  const errorReport = (job, notes) => ({ id: job.id, sha: job.sha, status: 'error', passed: 0, failed: 0, skipped: 0, failures: [], duration_s: 0, notes: String(notes).slice(0, 300) });

  /**
   * Two queues, each job in a fresh container. A job starts when the host has room for what its repo's runs
   * were measured to use (PRD "Tests scale with the host"): RAM and cores for both queues, VRAM for GPU jobs
   * (`--gpus all`). `testConcurrency` (host, and per repo in hauptling.json on the base branch) and
   * `gpuConcurrency` are upper limits when set. With `"testScaling": "fixed"`: 3 CPU jobs, one per repo, one GPU
   * job. External runners use test.claim (the same rules; GPU: `hauptling runner --gpu`). With `"gpuRunner": "host"`
   * in config.json the broker starts no GPU containers and leaves GPU jobs to that runner.
   */
  /** Resource-based admission (PRD "Tests scale with the host"): on unless the host can't say what it has, or `"testScaling": "fixed"`. */
  const scaling = () => Boolean(host.resources) && host.testScaling?.() !== 'fixed';
  /** Most CPU jobs at once: the host's `testConcurrency` if set; else one per core when scaling, 3 when fixed. */
  const concurrency = () => {
    const set = Math.floor(Number(host.testConcurrency?.()));
    if (set >= 1) return set;
    return scaling() ? Math.max(1, Number(host.resources().cores) || 1) : 3;
  };

  // ----- measured test cost and admission (PRD "Tests scale with the host") -----
  const COST_RUNS = 5;
  /** A job that started less than this ago hasn't claimed its memory yet: its whole estimate stays reserved. */
  const SETTLE_MS = 120e3;
  /** A job that has waited this long for room stops younger ones from starting ahead of it. */
  const STARVE_MS = 300e3;
  const costKey = (t) => `test:cost:${t.gpu ? 'gpu' : 'cpu'}:${t.repo}`;
  const costRuns = (t) => { try { return JSON.parse(kvGet(db, costKey(t)) || '[]'); } catch { return []; } };
  /** A finished run's own numbers (the runner reads its container's cgroup) join the repo's last few. */
  function recordCost(t, report) {
    const r = report.resources;
    if (!r || !['pass', 'fail'].includes(report.status)) return;
    const mem = Number(r.mem_peak_mb), secs = Number(report.duration_s);
    if (!(mem > 0 && mem < 1e6)) return;
    const cores = secs > 1 && Number(r.cpu_s) >= 0 ? Math.round((Number(r.cpu_s) / secs) * 100) / 100 : null;
    kvSet(db, costKey(t), JSON.stringify([...costRuns(t), { mem, cores }].slice(-COST_RUNS)));
  }
  /**
   * RAM (MiB) and cores a job is counted as: the highest of the repo's last measured runs plus a fifth, never
   * above its container's limits; a repo with no measured run counts as those limits.
   */
  function estimate(t) {
    const lim = host.testLimits?.(Boolean(t.gpu)) || {};
    const memMax = lim.memMB || (t.gpu ? 6144 : 2560), cpuMax = lim.cpus || (t.gpu ? 4 : 3);
    const runs = costRuns(t);
    if (!runs.length) return { memMB: memMax, cores: cpuMax, measured: false };
    const cores = Math.max(...runs.map(r => r.cores ?? cpuMax));
    return { memMB: Math.min(memMax, Math.ceil(Math.max(...runs.map(r => r.mem)) * 1.2) + 128), cores: Math.min(cpuMax, Math.max(0.5, Math.round(cores * 12) / 10)), measured: true };
  }
  const localTests = () => db.prepare("SELECT id, repo, gpu, claimed_at FROM tests WHERE state = 'running' AND host = 'hub' AND on_host = 0").all();
  /**
   * What the host is short of for this job beside the running ones ({ what, need, have }), or null when it fits.
   * It always fits as the first job. RAM: what is free now, less a margin and the estimates of jobs too young to
   * have claimed theirs. CPU: cores less the higher of the load and the running jobs' estimates.
   */
  function shortOf(t, at = Date.now()) {
    if (!scaling()) return null;
    const running = localTests();
    if (!running.length) return null;
    const res = host.resources(), e = estimate(t);
    const young = running.filter(r => at - Date.parse(r.claimed_at) < SETTLE_MS).reduce((n, r) => n + estimate(r).memMB, 0);
    const margin = Math.max(1024, res.memTotalMB * 0.1);
    if (res.memFreeMB - young - margin < e.memMB) return { what: 'RAM', need: e.memMB, have: Math.max(0, Math.round(res.memFreeMB - young - margin)) };
    const busy = Math.max(Number(res.load1) || 0, running.reduce((n, r) => n + estimate(r).cores, 0));
    return res.cores - busy >= e.cores ? null : { what: 'cores', need: e.cores, have: Math.max(0, Math.round((res.cores - busy) * 10) / 10) };
  }
  const fits = (t, at = Date.now()) => !shortOf(t, at);
  const median = (xs) => { const s = xs.filter(n => n != null && Number.isFinite(n)).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
  /**
   * What work costs per repo (host info panel): test jobs (measured RAM, cores, VRAM and the usual run time),
   * implementation tasks (spawn to first report, tokens, cost: medians of the last 10) and the start steps.
   */
  function repoCosts() {
    const repos = new Map();
    const of = (repo) => { if (!repos.has(repo)) repos.set(repo, { repo, cpu: null, gpu: null, impl: null, start: null }); return repos.get(repo); };
    for (const t of db.prepare("SELECT DISTINCT repo, gpu FROM tests WHERE state = 'done'").all()) {
      const runs = db.prepare("SELECT report FROM tests WHERE repo = ? AND gpu = ? AND state = 'done' AND report IS NOT NULL ORDER BY done_at DESC LIMIT 5").all(t.repo, t.gpu)
        .map(r => { try { const j = JSON.parse(r.report); return ['pass', 'fail'].includes(j.status) && !j.reused ? Number(j.duration_s) : null; } catch { return null; } });
      of(t.repo)[t.gpu ? 'gpu' : 'cpu'] = { secs: median(runs), runs: costRuns(t).length, ...estimate(t), ...(t.gpu ? { vramMB: Number(measuredNeed(t.repo)) || null } : {}) };
    }
    const tasks = db.prepare(`SELECT a.repo, a.created_at, a.usage, (SELECT MIN(e.at) FROM events e WHERE e.agent = a.id AND e.kind = 'report') reported
      FROM agents a WHERE a.role = 'impl' ORDER BY a.created_at DESC LIMIT 400`).all().filter(a => a.reported);
    for (const repo of new Set(tasks.map(a => a.repo))) {
      const mine = tasks.filter(a => a.repo === repo).slice(0, 10);
      const usage = mine.map(a => { try { return JSON.parse(a.usage || 'null'); } catch { return null; } });
      of(repo).impl = { n: mine.length, secs: median(mine.map(a => (Date.parse(a.reported) - Date.parse(a.created_at)) / 1000)),
        tokens: median(usage.map(u => (u ? (u.tokens_in || 0) + (u.tokens_out || 0) : null))), cost: median(usage.map(u => u?.cost_usd ?? null)) };
    }
    for (const r of db.prepare("SELECT key, value FROM kv WHERE key LIKE 'start:steps:%'").all()) {
      try { of(r.key.slice('start:steps:'.length)).start = Object.fromEntries(Object.entries(JSON.parse(r.value)).map(([s, xs]) => [s, median(xs)])); } catch {}
    }
    return [...repos.values()].sort((a, b) => a.repo.localeCompare(b.repo));
  }
  /** Workers and test jobs on this host right now, for the host info panel. */
  const hostCounts = () => ({
    workers: { running: workerCount(), max: maxWorkers(), slots: slots().length, queued: db.prepare("SELECT COUNT(*) n FROM agents WHERE state = 'queued' AND host = 'hub'").get().n },
    tests: { running: localTests().length, queued: db.prepare("SELECT COUNT(*) n FROM tests WHERE state = 'queued' AND host = 'hub'").get().n },
  });

  /** What the queues are working from, for `hauptling test scale` and the dashboard. */
  function testScale() {
    const repos = db.prepare("SELECT key FROM kv WHERE key LIKE 'test:cost:%'").all().map(r => { const [, , kind, ...rest] = r.key.split(':'); return { repo: rest.join(':'), gpu: kind === 'gpu' ? 1 : 0 }; })
      .map(t => ({ repo: t.repo, gpu: Boolean(t.gpu), runs: costRuns(t).length, ...estimate(t), ...(t.gpu ? { vramMB: measuredNeed(t.repo) } : {}) }));
    return { scaling: scaling(), host: host.resources?.() ?? null, cpuLimit: concurrency(), gpuLimit: gpuLimit() === Infinity ? null : gpuLimit(), running: localTests().length, repos };
  }
  const pumping = { gpu: false };
  async function pump() { await Promise.all([pumpCpu(), pumpGpu(), pumpHost()]); }

  // ---------- host jobs (PRD "Host tests in the gate") ----------
  /** Running host jobs: id → AbortController (cancelTests aborts it: the child and its commands are killed). */
  const hostRuns = new Map();
  /** One host job at a time, oldest first, run by the broker itself in a child process (host.runHostJob). */
  async function pumpHost() {
    if (!host.runHostJob || satellite) return;
    const t = tx(db, () => {
      if (db.prepare("SELECT 1 FROM tests WHERE state = 'running' AND on_host = 1 AND host = 'hub'").get()) return null;
      const q = db.prepare(`SELECT q.* FROM tests q WHERE q.state = 'queued' AND q.on_host = 1 AND q.host = 'hub' AND ${TEST_ELIGIBLE} ORDER BY q.created_at, q.rowid LIMIT 1`).get();
      if (!q) return null;
      q.claimed_at = now();
      db.prepare("UPDATE tests SET state = 'running', claimed_at = ? WHERE id = ?").run(q.claimed_at, q.id);
      return q;
    });
    if (!t) return;
    bus.emit('tests');
    runHost(jobFor(t)).catch(e => log(`host job ${t.id}: ${e.message}`));
  }
  async function runHost(job) {
    const ac = new AbortController();
    hostRuns.set(job.id, ac);
    let report;
    try {
      const gitEnv = job.url.startsWith('https://github.com/') ? await github.gitAuthEnv() : {};
      report = await host.runHostJob(job, { gitEnv, signal: ac.signal, onProgress: ({ step, line, results }) => kvSet(db, `test:progress:${job.id}`, JSON.stringify({ step, line, results, at: Date.now() })) });
    } catch (e) { report = errorReport(job, e.message); }
    finally { if (hostRuns.get(job.id) === ac) hostRuns.delete(job.id); }
    const row = db.prepare('SELECT state, claimed_at FROM tests WHERE id = ?').get(job.id);
    if (!ac.signal.aborted && row?.state === 'running' && row.claimed_at === job.claimed_at) await testReport({ id: job.id, report }).catch(e => log(`test report ${job.id}: ${e.message}`));
    pump().catch(e => log(`test pump: ${e.message}`));
  }
  async function pumpCpu() {
    if (!host.runTestJob) return;
    const loading = loadLimits();
    if (loading) await loading;
    while (db.prepare("SELECT COUNT(*) n FROM tests WHERE state = 'running' AND gpu = 0 AND host = 'hub' AND on_host = 0").get().n < concurrency()) {
      const t = grab(false);
      if (!t) break;
      runJob(jobFor(t)).catch(e => log(`test run ${t.id}: ${e.message}`));
    }
  }
  async function pumpGpu() {
    if (pumping.gpu || !host.runTestJob || host.gpuRunner?.() === 'host') return;
    pumping.gpu = true;
    try {
      // Up to `gpuConcurrency` at once (default 1), each only when its VRAM fits beside the running ones.
      for (;;) {
        if (!(await gpuReady())) break;
        const t = grab(true);
        if (!t) break;
        runJob(jobFor(t)).catch(e => log(`test run ${t.id}: ${e.message}`));
      }
    } finally { pumping.gpu = false; }
  }
  /**
   * Runs a claimed job to its report; a job cancelled or requeued meanwhile (`gpu pause --now`, the
   * watchdog) has its result discarded. A report marked `lost` (container ended without a result) goes to
   * the watchdog. The watchdog can abandon the run, so a hung runner doesn't hold the GPU queue.
   */
  async function runJob(job, collect) {
    let report;
    const run = { claimed_at: job.claimed_at };
    const abandoned = new Promise(r => { run.abandon = () => r(null); });
    localRuns.set(job.id, run);
    try {
      const start = collect || (async () => host.runTestJob(job, { env: job.url.startsWith('https://github.com/') ? await github.gitAuthEnv() : {} }));
      report = await Promise.race([start(), abandoned]);
    } catch (e) { report = errorReport(job, e.message); }
    finally { if (localRuns.get(job.id) === run) localRuns.delete(job.id); }
    if (run.lost) { await run.lost; report = null; } // the watchdog took it: wait until it is requeued or failed
    const row = db.prepare('SELECT state, claimed_at FROM tests WHERE id = ?').get(job.id);
    if (report && row.state === 'running' && row.claimed_at === job.claimed_at) {
      if (report.lost) await runnerLost(job.id, job.claimed_at, report.lost).catch(e => log(`test watchdog ${job.id}: ${e.message}`));
      else await testReport({ id: job.id, report }).catch(e => log(`test report ${job.id}: ${e.message}`));
    }
    // A finished job frees RAM and cores for either queue.
    pump().catch(e => log(`test pump: ${e.message}`));
  }

  // ---------- per-repo test limit ----------
  /** `repo\0base` → { limit, at, loading }. */
  const limits = new Map();
  const LIMIT_TTL_MS = 60e3;
  const limitKey = (repo, base) => `${repo}\0${base}`;
  /** The repo's own `testConcurrency`; unset: no limit of its own when scaling (the host's resources decide), else 1. */
  const repoLimit = (t) => limits.get(limitKey(t.repo, t.base || ''))?.limit ?? (scaling() ? Infinity : 1);

  /**
   * "testConcurrency" in hauptling.json on the base branch, read host-side: a worker controls its clone (refs
   * included), so that is never asked. Missing or invalid: null (the default applies).
   */
  async function readLimit(repo, base) {
    const n = (await baseConfig(repo, base))?.testConcurrency;
    return Number.isInteger(n) && n >= 1 ? n : null;
  }

  /** hauptling.json on the base branch, read host-side (never the worker's clone); null when absent or invalid. */
  async function baseConfig(repo, base) {
    const slug = githubSlug(repo);
    let text;
    try {
      text = slug ? await github.fileAt(slug, 'hauptling.json', base) : await host.hostGit(repo, ['show', `${base || 'HEAD'}:hauptling.json`]);
    } catch (e) {
      if (/404|does not exist|exists on disk, but not in/i.test(e.message)) return null;
      throw e;
    }
    try { const c = JSON.parse(text); return c && typeof c === 'object' ? c : null; } catch { return null; }
  }

  /**
   * Refreshes the limits the CPU queue needs: those of queued jobs whose repo has another job queued or
   * running (a lone job may always start). Null when all are fresh, so the queue then moves synchronously.
   */
  function loadLimits() {
    const rows = db.prepare(`SELECT q.repo, COALESCE(a.base, '') base FROM tests q LEFT JOIN agents a ON a.id = q.agent
      WHERE q.state = 'queued' AND q.gpu = 0 AND q.host = 'hub' AND q.on_host = 0
      AND (SELECT COUNT(*) FROM tests r WHERE r.repo = q.repo AND r.gpu = 0 AND r.host = 'hub' AND r.on_host = 0 AND r.state IN ('queued', 'running')) > 1`).all();
    const waits = [];
    for (const { repo, base } of rows) {
      const key = limitKey(repo, base);
      const c = limits.get(key) || {};
      limits.set(key, c);
      if (!c.loading && !(Date.now() - c.at < LIMIT_TTL_MS)) {
        c.loading = readLimit(repo, base)
          .then(n => { c.limit = n; }, e => log(`testConcurrency ${repo}: ${e.message}`))
          .finally(() => { c.at = Date.now(); c.loading = null; });
      }
      if (c.loading) waits.push(c.loading);
    }
    return waits.length ? Promise.all(waits) : null;
  }

  // ---------- test watchdog ----------
  /** Locally running jobs: id → { claimed_at, abandon() }. Jobs claimed by external runners aren't watched. */
  const localRuns = new Map();
  const watchCfg = () => {
    const c = host.testWatchdog?.() || {};
    const n = (v, d) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : d);
    return { stallSec: Math.max(1, n(c.stallSec, 300)), retries: Math.max(0, n(c.retries, 2)) };
  };

  /**
   * Every poll: a local job whose container is gone or exited without a result, or whose log and runner
   * heartbeat haven't changed for `testStallSec`, is lost. Jobs still in checkout/image build aren't watched;
   * `timeout_s` stays the hard cap (the runner's own timeout, never retried).
   */
  async function watchTests(at = Date.now()) {
    if (!host.testLiveness) return;
    const { stallSec } = watchCfg();
    for (const [id, run] of [...localRuns]) {
      const t = db.prepare('SELECT state, claimed_at FROM tests WHERE id = ?').get(id);
      if (t?.state !== 'running' || t.claimed_at !== run.claimed_at) continue;
      const l = await host.testLiveness(id).catch(() => ({ state: 'unknown' }));
      const idle = Math.round((at - (l.activity ?? at)) / 1000);
      const why = l.state === 'gone' ? 'container gone'
        : l.state === 'exited' ? 'container exited without a result'
          : l.state === 'running' && idle > stallSec ? `no output or heartbeat for ${idle}s` : null;
      if (why) await runnerLost(id, run.claimed_at, why).catch(e => log(`test watchdog ${id}: ${e.message}`));
    }
  }

  /**
   * A job's runner is lost: remove its container, release its runner (for a GPU job, the GPU queue), then
   * requeue the same row at the front of its repo (same created_at, no extra round), or after `testRetries`
   * reruns report it failed through the usual path (test wait, gate-failed).
   */
  async function runnerLost(id, claimedAt, reason) {
    const t = db.prepare('SELECT * FROM tests WHERE id = ?').get(id);
    if (t?.state !== 'running' || t.claimed_at !== claimedAt) return;
    const max = watchCfg().retries + 1;
    // Its runJob (if still waiting) holds off until the row is requeued or failed: no late result, and the
    // GPU queue doesn't move on to another job while the container is being removed.
    const run = localRuns.get(id);
    let release = () => {};
    if (run?.claimed_at === claimedAt) { localRuns.delete(id); run.lost = new Promise(r => { release = r; }); }
    try {
      await host.killTestJob?.(id).catch(e => log(`kill test ${id}: ${e.message}`));
      run?.abandon(); // a hung runner that the kill didn't end
      if (t.attempt >= max) {
        log(`test ${id} killed: ${reason}; runner unresponsive (${t.attempt} attempts), failed`);
        await testReport({ id, report: errorReport(t, `runner unresponsive (${t.attempt} attempts): ${reason}`) });
        return;
      }
      const note = `retrying (${t.attempt + 1}/${max}): ${reason}`;
      const r = db.prepare("UPDATE tests SET state = 'queued', claimed_at = NULL, attempt = ?, retry_note = ? WHERE id = ? AND state = 'running' AND claimed_at = ?").run(t.attempt + 1, note.slice(0, 300), id, claimedAt);
      if (!r.changes) return;
      testSynced(id);
      kvDel(db, `gpu:wait:${id}`);
      log(`test ${id} killed: ${note}`);
      bus.emit('tests');
    } finally { release(); }
    pump().catch(e => log(`test pump: ${e.message}`));
  }

  /** Dashboard "Run now": starts a queued CPU job at once, past the host and per-repo limits. */
  function testRunNow({ id }) {
    const t = db.prepare('SELECT * FROM tests WHERE id = ?').get(id);
    if (!t) throw new Error(`No test ${id}`);
    if (t.host !== 'hub' && hub) return remote(agentRow(t.agent) || { host: t.host }, 'test-run', { agent: t.agent, test: id });
    if (t.state !== 'queued') throw new Error(`Test ${id} is ${t.state}, not queued`);
    if (t.agent && ['paused', 'restarting'].includes(agentRow(t.agent)?.state)) throw new Error(`Agent ${t.agent} is paused or restarting`);
    if (t.gpu) throw new Error('GPU jobs run one at a time; use the GPU queue controls');
    if (t.on_host) throw new Error('Host jobs run one at a time, in line');
    if (!host.runTestJob) throw new Error('No local test runner');
    t.claimed_at = now();
    db.prepare("UPDATE tests SET state = 'running', claimed_at = ? WHERE id = ? AND state = 'queued'").run(t.claimed_at, id);
    testSynced(id);
    runJob(jobFor(t)).catch(e => log(`test run ${id}: ${e.message}`));
    return { started: id };
  }

  // ---------- GPU queue ----------
  const gpuCfg = () => ({ memMB: 6144, waitMinutes: 30, ...host.gpuConfig?.() });
  /** Most GPU jobs at once: `gpuConcurrency` if set; else as many as fit when scaling, 1 when fixed. */
  const gpuLimit = () => { const set = Math.floor(Number(gpuCfg().concurrency)); return set >= 1 ? set : scaling() ? Infinity : 1; };
  const gpuRunning = () => db.prepare("SELECT id, repo FROM tests WHERE state = 'running' AND gpu = 1 AND host = 'hub'").all();

  // ----- measured VRAM per repo (PRD "GPU jobs in parallel") -----
  /** Peaks kept per repo; the need is taken from the highest of them. */
  const GPU_PEAKS = 5;
  const GPU_SAMPLE_MS = 5000;
  /** The repo's measured peaks in MiB, newest last. */
  const gpuPeaks = (repo) => { try { return JSON.parse(kvGet(db, `gpu:measured:${repo}`) || '[]'); } catch { return []; } };
  /** A measured peak plus headroom: a fifth and 256 MiB, since the desktop's own use moves during a run. */
  const measuredNeed = (repo) => { const p = gpuPeaks(repo); return p.length ? Math.ceil(Math.max(...p) * 1.2) + 256 : null; };
  /** MiB a job is counted as: the repo's `"gpuMemMB"`, else what its runs were measured to use, else the default. */
  const gpuNeed = (t) => Number(kvGet(db, `gpu:need:${t.id}`)) || measuredNeed(t.repo) || gpuCfg().memMB;
  /** job id → { repo, startFree, minFree, shared } for running GPU jobs started by this broker process. */
  const gpuRuns = new Map();
  let gpuTimer = null;
  /** A GPU job was just claimed, `free` MiB having been free: start measuring it. */
  function gpuStarted(t, free) {
    const others = gpuRunning().filter(r => r.id !== t.id);
    // Beside another job the two can't be told apart: neither is measured.
    for (const r of others) if (gpuRuns.has(r.id)) gpuRuns.get(r.id).shared = true;
    gpuRuns.set(t.id, { repo: t.repo, startFree: free, minFree: free, shared: others.length > 0 });
    if (!others.length && free != null) kvSet(db, 'gpu:baseline', free); // free VRAM before the batch: what it has claimed since is the difference
    if (!gpuTimer && host.gpuFreeMB) { gpuTimer = setInterval(() => gpuSample().catch(() => {}), GPU_SAMPLE_MS); gpuTimer.unref?.(); }
  }
  /** One reading of free VRAM, kept as each running job's lowest. */
  async function gpuSample() {
    const live = new Set(gpuRunning().map(r => r.id));
    for (const id of gpuRuns.keys()) if (!live.has(id)) gpuRuns.delete(id);
    if (!gpuRuns.size) { clearInterval(gpuTimer); gpuTimer = null; return; }
    const free = await host.gpuFreeMB?.().catch(() => null);
    if (free == null) return;
    for (const r of gpuRuns.values()) if (r.minFree == null || free < r.minFree) r.minFree = free;
  }
  /** A GPU job ended: a run that had the GPU to itself and finished its tests adds its peak to the repo's. */
  function gpuEnded(id, status) {
    const r = gpuRuns.get(id);
    gpuRuns.delete(id);
    if (!r || r.shared || r.startFree == null || !['pass', 'fail'].includes(status)) return;
    const peak = r.startFree - r.minFree;
    if (!(peak > 0)) return;
    kvSet(db, `gpu:measured:${r.repo}`, JSON.stringify([...gpuPeaks(r.repo), peak].slice(-GPU_PEAKS)));
    log(`gpu measured ${r.repo}: ${peak} MiB (job ${id}); need now ${measuredNeed(r.repo)} MiB`);
  }
  /** VRAM (MiB) the running GPU jobs are counted as but haven't claimed yet, given what is free now. */
  const gpuReserved = (running, free) => Math.max(0, running.reduce((n, r) => n + gpuNeed(r), 0) - Math.max(0, Number(kvGet(db, 'gpu:baseline') || 0) - free));
  const nextGpuJob = () => db.prepare(`SELECT q.* FROM tests q WHERE q.state = 'queued' AND q.gpu = 1 AND q.host = 'hub' AND ${TEST_ELIGIBLE} ORDER BY q.created_at, q.rowid LIMIT 1`).get();

  /**
   * May the next GPU job start? Not while paused. Otherwise it needs enough free VRAM (your desktop
   * shares the GPU): short → wait (rechecked each minute by poll); waiting past `waitMinutes` →
   * `error: GPU busy`. Waiting doesn't count toward the job's timeout_s (that starts in the container).
   */
  /** The job the last successful `gpuReady` was for, and the free VRAM it saw. */
  let gpuCheck = null;
  async function gpuReady(at = Date.now()) {
    if (kvGet(db, 'gpu:paused')) return false;
    for (;;) {
      const t = nextGpuJob();
      if (!t) return true;
      if (gpuRunning().length >= gpuLimit()) return false;
      const need = gpuNeed(t);
      const free = await host.gpuFreeMB?.().catch(() => null);
      if (kvGet(db, 'gpu:paused')) return false;
      if (nextGpuJob()?.id !== t.id) continue;
      const running = gpuRunning();
      if (running.length >= gpuLimit() || !fits(t, at)) return false; // RAM and CPU, beside every running test job
      if (running.length) {
        // Beside running jobs: what they are counted as but haven't claimed yet stays reserved for them. Our own
        // jobs holding the memory is not "GPU busy": no wait clock.
        if (free == null) return false;
        if (free - gpuReserved(running, free) < need) return false;
        kvDel(db, `gpu:wait:${t.id}`);
        gpuCheck = { id: t.id, free };
        return true;
      }
      if (free == null || free >= need) { kvDel(db, `gpu:wait:${t.id}`); gpuCheck = { id: t.id, free }; return true; }
      const since = Number(kvGet(db, `gpu:wait:${t.id}`) || 0);
      if (!since) { kvSet(db, `gpu:wait:${t.id}`, at); log(`gpu busy: ${free} MiB free, ${t.id} needs ${need}`); return false; }
      if (at - since < gpuCfg().waitMinutes * 60e3) return false;
      kvDel(db, `gpu:wait:${t.id}`);
      db.prepare("UPDATE tests SET state = 'running', claimed_at = ? WHERE id = ?").run(now(), t.id);
      await testReport({ id: t.id, report: errorReport(t, `GPU busy: ${free} MiB free, needs ${need} MiB, waited ${gpuCfg().waitMinutes} min`) }).catch(e => log(`test report ${t.id}: ${e.message}`));
    }
  }

  /** `gpu pause [--now]`: hold the GPU queue. --now kills the running job and requeues it (same row: no extra round). */
  async function gpuPause({ now: hard = false } = {}) {
    kvSet(db, 'gpu:paused', 1);
    const running = db.prepare("SELECT id FROM tests WHERE state = 'running' AND gpu = 1 AND host = 'hub'").all();
    if (!hard) return { paused: true, running: running.map(r => r.id) };
    for (const { id } of running) {
      db.prepare("UPDATE tests SET state = 'queued', claimed_at = NULL WHERE id = ?").run(id);
      testSynced(id);
      await host.killTestJob?.(id).catch(e => log(`kill test ${id}: ${e.message}`));
    }
    return { paused: true, requeued: running.map(r => r.id) };
  }
  function gpuResume() { kvDel(db, 'gpu:paused'); pump().catch(e => log(`test pump: ${e.message}`)); return { paused: false }; }
  /**
   * An external runner's heartbeat: `{ id, progress }` for the job it runs. The progress (step, latest line, result
   * count; see runner.mjs progressTracker) is kept for the dashboard while the job runs.
   */
  function testHeartbeat({ id, progress } = {}) {
    if (!id || !progress || typeof progress !== 'object') return { ok: true };
    if (!db.prepare("SELECT 1 FROM tests WHERE id = ? AND state = 'running'").get(id)) return { ok: true };
    const { step, line, results } = progress;
    kvSet(db, `test:progress:${id}`, JSON.stringify({ step: String(step || '').slice(0, 16), line: String(line || '').slice(0, 160), results: Number(results) || 0, at: Date.now() }));
    return { ok: true };
  }

  /**
   * A running job's live progress: the external runner's last heartbeat, else the test container's progress.json.
   * Progress from before `claimedAt` belongs to an earlier attempt (requeued) and is ignored.
   */
  function testProgress(id, claimedAt) {
    const since = claimedAt ? Date.parse(claimedAt) : 0;
    let p = null;
    try { p = JSON.parse(kvGet(db, `test:progress:${id}`) || 'null'); } catch {}
    if (!p || p.at < since) p = host.testProgress?.(id) ?? null;
    return p && p.at >= since ? p : null;
  }

  async function gpuStatus() {
    const c = gpuCfg();
    const running = db.prepare("SELECT id, repo, agent, purpose, claimed_at, timeout_s FROM tests WHERE state = 'running' AND gpu = 1 AND host = 'hub'").all();
    const queued = db.prepare("SELECT id, repo, agent, purpose, created_at FROM tests WHERE state = 'queued' AND gpu = 1 AND host = 'hub' ORDER BY created_at").all()
      .map(t => ({ ...t, waiting_since: kvGet(db, `gpu:wait:${t.id}`) ? new Date(Number(kvGet(db, `gpu:wait:${t.id}`))).toISOString() : null }));
    const measured = db.prepare("SELECT key, value FROM kv WHERE key LIKE 'gpu:measured:%'").all().map(r => ({ repo: r.key.slice('gpu:measured:'.length), peaksMB: gpuPeaks(r.key.slice('gpu:measured:'.length)), needMB: measuredNeed(r.key.slice('gpu:measured:'.length)) }));
    const need = (t) => ({ ...t, needMB: gpuNeed(t) });
    return { available: Boolean(await host.gpuAvailable?.()), paused: Boolean(kvGet(db, 'gpu:paused')), freeMB: await host.gpuFreeMB?.().catch(() => null) ?? null, needMB: c.memMB, concurrency: gpuLimit() === Infinity ? null : gpuLimit(), measured, running: running.map(need), queued: queued.map(need) };
  }

  /** Checks a GPU request before it is queued: a GPU on this host and a "gpu" command in hauptling.json. */
  async function checkGpu(cfg) {
    if (!(await host.gpuAvailable?.())) throw new Error('no GPU on this host (GPU tests disabled; see `hauptling doctor`)');
    if (cfg && !Array.isArray(cfg.gpu)) throw new Error('--gpu needs a "gpu": [argv] command in hauptling.json (same {selector} and {junit} placeholders as "test")');
  }
  function gpuRequest(args, cfg) {
    const r = requestTest({ ...args, gpu: true });
    if (cfg?.gpuMemMB) kvSet(db, `gpu:need:${r.id}`, Number(cfg.gpuMemMB));
    return r;
  }

  /**
   * Broker start: cancel ended agents’ jobs; adopt the running jobs whose container still runs or left a result;
   * requeue the rest first in line and remove their containers.
   */
  async function recover() {
    const starts = await recoverStarts();
    const maps = await recoverMaps();
    const followups = await recoverLeftovers();
    const over = [...ENDED, 'failed', 'exited'];
    const agents = db.prepare(`SELECT DISTINCT a.id, a.state FROM agents a JOIN tests t ON t.agent = a.id
      WHERE a.host = 'hub' AND a.state IN (${over.map(() => '?').join(',')}) AND t.state IN ('queued', 'running')`).all(...over);
    for (const a of agents) cancelAgentTests(a.id, a.state, { resumeQueue: false });
    const adopted = [];
    let requeued = 0;
    for (const t of db.prepare("SELECT * FROM tests WHERE state = 'running' AND host = 'hub'").all()) {
      const job = jobFor(t);
      const found = !t.on_host && await host.adoptTestJob?.(job).catch(e => { log(`adopt test ${t.id}: ${e.message}`); return null; });
      if (found) { adopted.push({ job, collect: found.collect }); continue; }
      db.prepare("UPDATE tests SET state = 'queued', claimed_at = NULL WHERE id = ?").run(t.id);
      testSynced(t.id);
      requeued++;
    }
    await host.removeTestContainers?.(adopted.map(x => x.job.id)).catch(e => log(`remove test containers: ${e.message}`));
    if (requeued) log(`requeued ${requeued} test job(s) after restart`);
    if (adopted.length) log(`adopted ${adopted.map(x => x.job.id).join(', ')} after restart`);
    // An adopted GPU job holds the GPU queue until it ends.
    const gpu = adopted.filter(x => x.job.gpu);
    if (gpu.length) pumping.gpu = true;
    const run = ({ job, collect }) => runJob(job, collect).catch(e => log(`test run ${job.id}: ${e.message}`));
    for (const x of adopted.filter(x => !x.job.gpu)) run(x);
    if (gpu.length) Promise.all(gpu.map(run)).then(() => { pumping.gpu = false; return pump(); }).catch(e => log(`test pump: ${e.message}`));
    return { requeued, ...(adopted.length ? { adopted: adopted.length } : {}), ...(starts.length ? { starts } : {}), ...(maps.length ? { maps } : {}), ...(followups.length ? { followups } : {}) };
  }

  async function agentTestRequest(who, args) {
    const a = agentRow(who.agent);
    if (args.host && args.gpu) throw new Error('--host and --gpu: pick one');
    if (args.host) {
      const suite = await hostSuite(a);
      if (!suite) throw new Error('No "host": [argv] command in hauptling.json');
      if (suite !== 'run') throw new Error(hostRefusal(a, suite));
    }
    const cfg = args.gpu ? await repoConfig(a) : null;
    if (args.gpu) await checkGpu(cfg);
    // A reported worker's push would move the branch its merge is pinned to (PRD "Merge gate").
    if (merging.has(a.id)) throw new Error('Your report is being merged right now; request the test after it');
    await commitFor(a, `wip: ${a.title}`);
    const local = await git(a, ['rev-parse', 'HEAD']);
    const cur = agentRow(a.id);
    if (awaitingMerge(cur) && local !== cur.sha) await headMoved(cur, local); // before the push: auto-merge goes off first
    const head = await pushBranch(a);
    if (args.sha && !head.startsWith(args.sha)) throw new Error(`--sha ${args.sha} is not your HEAD (${head})`);
    const { host: onHost, ...rest } = args;
    const req = { ...rest, agent: a.id, requester: a.id, sha: head, onHost: Boolean(onHost) };
    return args.gpu ? gpuRequest(req, cfg) : requestTest(req);
  }

  /** The oldest queued CPU job whose repo runs fewer CPU jobs than its limit. */
  function nextCpuJob() {
    const running = db.prepare("SELECT COUNT(*) n FROM tests WHERE state = 'running' AND gpu = 0 AND host = 'hub' AND on_host = 0 AND repo = ?");
    const queue = db.prepare(`SELECT q.*, a.base FROM tests q LEFT JOIN agents a ON a.id = q.agent WHERE q.state = 'queued' AND q.gpu = 0 AND q.host = 'hub' AND q.on_host = 0 AND ${TEST_ELIGIBLE} ORDER BY q.created_at, q.rowid`).all();
    const at = Date.now();
    for (const t of queue) {
      if (running.get(t.repo).n >= repoLimit(t)) continue;
      if (fits(t, at)) return t;
      // No room for it: smaller jobs behind it may go first, until it has waited long enough.
      if (at - Date.parse(t.created_at) >= STARVE_MS) return undefined;
    }
    return undefined;
  }

  /**
   * Why the oldest queued job of each queue hasn't started (host info panel): the checks of `nextCpuJob` and
   * `gpuReady` in their order, read-only. [{ queue, id, repo, agent, waited_s, queued, reason }], a queue with
   * nothing waiting left out.
   */
  async function testWaits(at = Date.now()) {
    const out = [];
    const short = (s) => (s.what === 'RAM' ? `short on RAM: needs ${s.need} MiB, ${s.have} MiB to spare` : `short on cores: needs ${s.need}, ${s.have} idle`);
    const external = 'waits for an external runner (`hauptling runner`)';
    for (const gpu of [0, 1]) {
      const all = db.prepare(`SELECT q.*, a.base, a.state agent_state FROM tests q LEFT JOIN agents a ON a.id = q.agent
        WHERE q.state = 'queued' AND q.gpu = ? AND q.host = 'hub' AND q.on_host = 0 ORDER BY q.created_at, q.rowid`).all(gpu);
      if (!all.length) continue;
      const t = all.find(q => !['paused', 'restarting'].includes(q.agent_state));
      const first = t || all[0];
      let reason = null;
      if (!t) reason = `its agent is ${first.agent_state}`;
      else if (!host.runTestJob) reason = external;
      else if (gpu) {
        const running = gpuRunning();
        const s = shortOf(t, at);
        if (kvGet(db, 'gpu:paused')) reason = 'the GPU queue is paused (`hauptling gpu resume`)';
        else if (host.gpuRunner?.() === 'host') reason = 'left to the host GPU runner (`hauptling runner --gpu`)';
        else if (running.length >= gpuLimit()) reason = `all ${gpuLimit()} GPU job slots are in use`;
        else if (s) reason = short(s);
        else {
          const need = gpuNeed(t), free = await host.gpuFreeMB?.().catch(() => null) ?? null;
          const held = running.length && free != null ? gpuReserved(running, free) : 0;
          if (running.length && free == null) reason = 'free VRAM is unknown while another GPU job runs';
          else if (free != null && free - held < need) {
            reason = `short on VRAM: needs ${need} MiB, ${free} MiB free${held ? `, ${held} MiB of it held for running jobs` : ` (fails as "GPU busy" after ${gpuCfg().waitMinutes} min)`}`;
          }
        }
      } else {
        const s = shortOf(t, at);
        const cpu = db.prepare("SELECT COUNT(*) n FROM tests WHERE state = 'running' AND gpu = 0 AND host = 'hub' AND on_host = 0").get().n;
        const mine = db.prepare("SELECT COUNT(*) n FROM tests WHERE state = 'running' AND gpu = 0 AND host = 'hub' AND on_host = 0 AND repo = ?").get(t.repo).n;
        if (cpu >= concurrency()) reason = `all ${concurrency()} CPU job slots are in use`;
        else if (mine >= repoLimit(t)) reason = `${t.repo} already runs its limit of ${repoLimit(t)}`;
        else if (s) reason = short(s);
      }
      out.push({ queue: gpu ? 'gpu' : 'cpu', id: first.id, repo: first.repo, agent: first.agent, waited_s: Math.max(0, Math.round((at - Date.parse(first.created_at)) / 1000)), queued: all.length, reason: reason || 'nothing: it starts on the next check' });
    }
    const hostQueued = db.prepare("SELECT * FROM tests WHERE state = 'queued' AND on_host = 1 AND host = 'hub' ORDER BY created_at, rowid").all();
    if (hostQueued.length) {
      const first = hostQueued[0], busy = db.prepare("SELECT id FROM tests WHERE state = 'running' AND on_host = 1 AND host = 'hub'").get();
      const reason = busy ? `host jobs run one at a time; ${busy.id} is running` : !host.runHostJob ? 'this broker runs no host jobs' : null;
      out.push({ queue: 'host', id: first.id, repo: first.repo, agent: first.agent, waited_s: Math.max(0, Math.round((at - Date.parse(first.created_at)) / 1000)), queued: hostQueued.length, reason: reason || 'nothing: it starts on the next check' });
    }
    return out;
  }

  /** Claims the oldest queued job of a queue (CPU: skipping repos at their limit). */
  const grab = (gpu) => tx(db, () => {
    const t = gpu ? nextGpuJob() : nextCpuJob();
    if (!t) return null;
    t.claimed_at = now();
    db.prepare("UPDATE tests SET state = 'running', claimed_at = ? WHERE id = ?").run(t.claimed_at, t.id);
    if (gpu) gpuStarted(t, gpuCheck?.id === t.id ? gpuCheck.free : null);
    testSynced(t.id);
    return t;
  });
  function jobFor(t) {
    const a = t.agent ? agentRow(t.agent) : null;
    // A worker's own CPU request without a selector runs the tests for what it changed (stage 3).
    const select = a && t.requester === t.agent && t.purpose !== 'gate' && !t.selector && !t.gpu && !t.on_host && a.base ? { base: a.base } : null;
    const shards = shardsFor(t);
    const checks = t.purpose === 'gate' ? goalJson(kvGet(db, `checks:${t.id}`), null) : null;
    return { id: t.id, repo: t.repo, url: cloneUrl(a || { repo: t.repo }), sha: t.sha, selector: t.selector, timeout_s: t.timeout_s, artifacts: JSON.parse(t.artifacts), gpu: Boolean(t.gpu), ...(t.on_host ? { host: true } : {}), ...(select ? { select } : {}), ...(shards > 1 ? { shards } : {}), ...(checks ? { checks: checks.checks, checkFrom: checks.from } : {}), claimed_at: t.claimed_at, attempt: t.attempt || 1 };
  }

  /** A full suite slower than this (median, a sharded run counted as its time × shards) is split into shards. */
  const SHARD_OVER_S = 180;
  /**
   * How many shards a starting job runs (PRD "Faster test loop", stage 3): 1 unless it is a full-suite run whose
   * repo and kind has a median test time over SHARD_OVER_S; then the cores free beside the other running jobs, at
   * most `testShards` (default 4). The runner ignores it when the repo declares no "shard" command.
   */
  function shardsFor(t) {
    if (t.selector || t.on_host || !scaling()) return 1;
    const max = Math.floor(Number(host.testShards?.() ?? 4));
    if (!(max > 1)) return 1;
    const times = db.prepare("SELECT report FROM tests WHERE repo = ? AND gpu = ? AND on_host = 0 AND state = 'done' AND report IS NOT NULL AND (selector IS NULL OR selector = '') ORDER BY done_at DESC LIMIT 20").all(t.repo, t.gpu ? 1 : 0)
      .map(x => { try { const r = JSON.parse(x.report); return ['pass', 'fail'].includes(r.status) && !r.reused && Number(r.test_s) > 0 ? Number(r.test_s) * (Number(r.shards) || 1) : null; } catch { return null; } });
    const mid = median(times);
    if (mid == null || mid <= SHARD_OVER_S) return 1;
    const res = host.resources();
    const busy = Math.max(Number(res.load1) || 0, localTests().filter(r => r.id !== t.id).reduce((n, r) => n + estimate(r).cores, 0));
    const n = Math.min(max, Math.floor((Number(res.cores) || 0) - busy));
    return n >= 2 ? n : 1;
  }

  async function claim({ wait = 25, gpu = false } = {}) {
    const next = async () => {
      const loading = !gpu && loadLimits();
      if (loading) await loading;
      // GPU: the same gate as the broker's own queue (gpu pause, `gpuConcurrency`, free VRAM).
      if (gpu && !(await gpuReady())) return null;
      return grab(gpu);
    };
    let t = await next();
    if (!t && wait > 0) {
      await new Promise(r => { const timer = setTimeout(r, wait * 1000); bus.once('tests', () => { clearTimeout(timer); r(); }); });
      t = await next();
    }
    return { job: t ? jobFor(t) : null };
  }

  async function testReport({ id, report }) {
    const t = db.prepare('SELECT * FROM tests WHERE id = ?').get(id);
    if (!t) throw new Error(`No test ${id}`);
    if (t.state === 'done') throw new Error(`Test ${id} already reported`);
    if (report.sha !== t.sha) throw new Error(`Report is for ${report.sha}, request was ${t.sha}: rejected`);
    if (!['pass', 'fail', 'error', 'timeout'].includes(report.status)) throw new Error('Bad status');
    report = { ...report, id, notes: report.notes?.slice(0, 300), failures: (report.failures || []).slice(0, 20).map(f => ({ ...f, message: String(f.message || '').slice(0, 300), excerpt: String(f.excerpt || '').split('\n').slice(0, 20).join('\n') })) };
    db.prepare("UPDATE tests SET state = 'done', report = ?, done_at = ? WHERE id = ?").run(JSON.stringify(report), now(), id);
    testSynced(id);
    recordCost(t, report);
    if (t.gpu) gpuEnded(id, report.status);
    kvDel(db, `gpu:need:${id}`);
    kvDel(db, `gpu:wait:${id}`);
    kvDel(db, `test:progress:${id}`);
    kvDel(db, `checks:${id}`);
    bus.emit(`test:${id}`);
    if (t.purpose === 'goal') await goalJobResult(id, report).catch(e => log(`goal job ${id}: ${e.stack || e.message}`));
    if (t.purpose === 'rerun' && t.agent) {
      await rerunResult(t, report).catch(e => log(`rerun ${id}: ${e.stack || e.message}`));
    }
    if (t.purpose === 'gate' && t.agent) {
      // The job is done and can't be reported again: a gate that breaks here would leave the worker waiting with no one told.
      await gateResult(agentRow(t.agent), t, report).catch(e => {
        const a = agentRow(t.agent);
        log(`gate ${t.agent} after ${id}: ${e.stack || e.message}`);
        emit(a.delegator, a.id, 'gate-error', `${a.id}: its gate job ${id} ended (${report.status}), but handling the result failed: ${String(e.message).slice(0, 200)}. \`hauptling unstick ${a.id}\` or \`hauptling restart ${a.id}\`.`);
      });
    }
    // A worker's own job: the result reaches it as mail, so it neither waits nor polls (PRD "Faster test loop").
    if (t.purpose === 'agent' && t.agent && t.requester === t.agent && !ENDED.includes(agentRow(t.agent)?.state)) {
      const kind = t.on_host ? 'Host test' : t.gpu ? 'GPU test' : 'Test';
      const text = `${kind} job ${id} on ${t.sha.slice(0, 8)} ${gateSummary(report)}${report.status === 'pass' ? '.' : `. \`hauptling test get ${id}\` for details.`}`;
      await sendMail('hauptling', t.agent, text.slice(0, MAIL_MAX), { worker: true }).catch(e => log(`test mail ${id}: ${e.message}`));
    }
    return { ok: true };
  }

  /**
   * The gate jobs of the agent's latest gating of `sha` (from its latest container CPU job on; cancelled ones left
   * out), each with its parsed report (null while queued or running).
   */
  function gateRound(agentId, sha) {
    const rows = db.prepare("SELECT rowid, id, gpu, on_host, state, report FROM tests WHERE agent = ? AND purpose = 'gate' AND sha = ? ORDER BY rowid").all(agentId, sha);
    const start = rows.findLast(x => !x.gpu && !x.on_host)?.rowid ?? 0;
    return rows.filter(x => x.rowid >= start).map(x => ({ ...x, report: x.report ? JSON.parse(x.report) : null })).filter(x => x.report?.status !== 'cancelled');
  }
  const gateKind = (t) => (t.on_host ? 'host gate' : t.gpu ? 'GPU gate' : 'gate');
  const gateSummary = (r) => `${r.status}: ${r.passed} passed, ${r.failed} failed${r.failures?.length ? ` — ${r.failures.slice(0, 2).map(f => f.test_id).join('; ')}` : ''}`;

  /**
   * A gate job finished. Order-independent over the report's gate jobs (container, GPU when `gateGpu`, host): the
   * first failure fails the gate (the others are cancelled); a passing container job queues the GPU gate; it
   * merges once every one passed.
   */
  async function gateResult(a, t, r) {
    if (a.sha !== t.sha || ENDED.includes(a.state) || heldMerge(a.id)) return;
    if (['paused', 'restarting'].includes(a.state)) {
      kvSet(db, `held-gate:${a.id}`, t.id);
      return;
    }
    if (!reportStands(a)) return; // back at work (a sibling job failed the gate first)
    const round = gateRound(a.id, t.sha);
    const failed = round.find(x => x.id === t.id && x.report && x.report.status !== 'pass') || round.find(x => x.report && x.report.status !== 'pass');
    // Its class (decision model, PRD "Decision models"): labelled by the flaky rerun; a calibrated flaky/infra answer reruns it.
    const cls = failed ? await gateClass(a, failed) : null;
    if (cls && !cls.fallback && (agentRow(a.id)?.sha !== t.sha || heldMerge(a.id) || !reportStands(agentRow(a.id)))) return;
    const infra = Boolean(cls?.acts && bd.RERUN_CLASSES.includes(cls.answer) && failed.report.status !== 'fail' && !failed.gpu && !failed.on_host
      && !kvGet(db, `rerun-of:${failed.id}`) && takeRule(a.delegator, a.id, 'gate-failed', { class: cls.answer, classBy: 'decision' }));
    // A failed container job reruns its failing tests once first (PRD "Software Factory" part 3, flaky tests).
    if (failed && await flakyRerun(a, failed, { infra })) return;
    if (failed) {
      const pending = round.filter(x => !x.report);
      if (pending.length) cancelTests(pending, `the ${gateKind(failed)} job ${failed.id} failed`);
      const kind = gateKind(failed), summary = gateSummary(failed.report);
      reworkAgent(a.id, 'gate failed');
      digestFailure({ key: a.id, job: failed.id, delegator: a.delegator, agent: a.id, what: `${a.id} ${kind} test job ${failed.id}`, command: `hauptling test get ${failed.id}`, output: () => failureText(failed.report) });
      emit(a.delegator, a.id, 'gate-failed', `${a.id} ${kind} tests ${summary}`, now(), { sha: t.sha, job: failed.id, kind, status: failed.report.status, passed: failed.report.passed, failed: failed.report.failed, tests: (failed.report.failures || []).slice(0, 10).map(f => f.test_id) });
      await sendMail('hauptling', a.id, `${kind[0].toUpperCase()}${kind.slice(1)} test job ${failed.id} on ${t.sha.slice(0, 8)} ${summary}. \`hauptling test get ${failed.id}\` for details. Fix, commit, then report again.`.slice(0, MAIL_MAX));
      return;
    }
    const cpu = round.find(x => !x.gpu && !x.on_host);
    if (cpu?.report?.checks_weak?.length && kvGet(db, `checks-told:${a.id}`) !== t.sha) {
      kvSet(db, `checks-told:${a.id}`, t.sha);
      emit(a.delegator, a.id, 'checks-weak', `${a.id}: its checks prove nothing: ${cpu.report.checks_weak.join('; ')}`.slice(0, 600), now(), { sha: t.sha, job: cpu.id, weak: cpu.report.checks_weak, ...(a.plan ? { plan: a.plan, task: a.task } : {}) });
    }
    if (cpu?.report?.status === 'pass' && !round.some(x => x.gpu)) {
      // Per-repo opt-in ("gateGpu": true): the GPU command must pass too before merging.
      const cfg = await repoConfig(a);
      const gpu = cfg.gateGpu && Array.isArray(cfg.gpu) && await host.gpuAvailable?.();
      const current = agentRow(a.id);
      if (heldMerge(a.id)) return;
      if (current.state !== a.state || current.sha !== t.sha) return gateResult(current, t, r);
      if (gpu && !gateRound(a.id, t.sha).some(x => x.gpu)) {
        gpuRequest({ agent: a.id, requester: 'hauptling', sha: t.sha, purpose: 'gate' }, cfg);
        setStatus(a.id, 'gate: waiting for GPU');
        emit(a.delegator, a.id, 'gate-cpu-passed', `${a.id} gate tests ${gateSummary(cpu.report)}; GPU gate queued`);
        return;
      }
    }
    const pending = gateRound(a.id, t.sha).filter(x => !x.report);
    if (pending.length) {
      setStatus(a.id, `gate: waiting for ${[...new Set(pending.map(x => (x.on_host ? 'host tests' : x.gpu ? 'GPU' : 'tests')))].join(' and ')}`);
      return;
    }
    if (await awaitReview(a)) { setStatus(a.id, 'gate passed: waiting for the review'); return; }
    return gatePassed(a);
  }

  // ---------- self-improvement loop, part A (PRD "Self-improvement loop") ----------
  const measuring = new Set();
  const transcriptsRoot = () => host.transcriptsRoot?.() || null;
  /**
   * Copies an agent's vendor transcript into the transcripts store (src/improve.mjs copyTranscript: the newest copy of
   * each file wins, so a parked agent's saved session isn't replaced by an older one left in its slot). Agents on a
   * satellite keep theirs there. `where`: 'slot' (its slot and parked copy), 'all' (every slot: backfill), 'host'.
   * Returns the kept files, or null. Never throws.
   */
  function keepTranscript(a, { where = 'slot', kind = 'agent', sessionIds = a?.session_id ? [a.session_id] : [] } = {}) {
    const root = transcriptsRoot();
    if (!a || !root || !sessionIds.length || (a.host && a.host !== 'hub') || !host.transcriptSources) return null;
    try {
      const vendor = a.vendor;
      const r = improve.copyTranscript({ sources: host.transcriptSources({ slot: a.slot, vendor, id: a.id, where }), dest: join(root, improve.safeName(a.id)), vendor, sessionIds });
      if (!r.files.length) return null;
      improve.saveTranscriptRow(db, { agent: a.id, kind, vendor, sessionIds, files: r.files, bytes: r.bytes });
      return r;
    } catch (e) { log(`keep transcript ${a.id}: ${e.message}`); return null; }
  }
  const IMPROVE_PRUNE_MS = 3600e3;
  function pruneTranscripts() {
    const root = transcriptsRoot();
    const last = Number(kvGet(db, 'improve:pruned-at')) || 0;
    if (!root || Date.now() - last < IMPROVE_PRUNE_MS) return;
    kvSet(db, 'improve:pruned-at', Date.now());
    const n = improve.pruneTranscripts(db, root);
    if (n) log(`transcripts: pruned ${n} older than ${improve.KEEP_DAYS} days`);
  }
  const loadKept = (id, vendor) => { const root = transcriptsRoot(); return root && improve.transcriptRow(db, id) ? improve.loadTranscript(join(root, improve.safeName(id)), vendor) : null; };
  /** An ended agent: transcript kept, measured, linted (src/improve.mjs measure). Again when it ends again after a restart. */
  async function measureAgent(id, { where = 'slot', screen = true } = {}) {
    if (measuring.has(id)) return null;
    measuring.add(id);
    try {
      const a = agentRow(id);
      if (!a || !IMPROVE_END.has(a.state) || (a.host && a.host !== 'hub')) return null;
      keepTranscript(a, { where });
      const lints = await improve.loadLints(improve.LINTS_DIR, log);
      const cur = agentRow(id);
      if (!cur || !IMPROVE_END.has(cur.state)) return null; // brought back meanwhile
      const r = improve.measure(db, cur, loadKept(id, cur.vendor), { lints, log });
      pruneTranscripts();
      judged(r, { screen });
      return r;
    } finally { measuring.delete(id); }
  }
  /**
   * A `delegator run` CLI's hook calls carry its tmux session: its vendor session ids are recorded on the active
   * delegator paired with that session (kv `dlg-sessions:<id>`, the latest 20), so its transcript can be kept at its end.
   */
  function delegatorSessionSeen(tmux, s) {
    if (typeof tmux !== 'string' || !SESSION_RE.test(tmux) || !s.sessionId) return;
    const d = db.prepare('SELECT id FROM delegators WHERE tmux = ? AND active = 1').get(tmux)?.id;
    if (!d) return;
    const key = `dlg-sessions:${d}`;
    let list = [];
    try { list = JSON.parse(kvGet(db, key) || '[]'); } catch {}
    if (list.some(x => x.sessionId === String(s.sessionId))) return;
    kvSet(db, key, JSON.stringify([...list, { vendor: s.vendor, sessionId: String(s.sessionId), identity: s.identity }].slice(-20)));
  }
  /** `delegator end`: its CLI's transcript (from the host's own session dirs) kept and measured like an agent's. */
  async function measureDelegator(d) {
    const drow = delegatorRow(d);
    let list = [];
    try { list = JSON.parse(kvGet(db, `dlg-sessions:${d}`) || '[]'); } catch {}
    if (!drow || !list.length) return null;
    const vendor = list.at(-1).vendor;
    const sessions = list.filter(x => x.vendor === vendor);
    const identities = sessions.map(x => x.identity);
    const model = identities.length ? db.prepare('SELECT model FROM identities WHERE identity = ?').get(identities.at(-1))?.model : null;
    const a = { id: d, kind: 'delegator', role: 'delegator', vendor, model: model || null, repo: drow.repo, delegator: d, state: 'ended', created_at: drow.created_at, host: 'hub' };
    keepTranscript(a, { where: 'host', kind: 'delegator', sessionIds: sessions.map(x => x.sessionId) });
    const lints = await improve.loadLints(improve.LINTS_DIR, log);
    const facts = { ...improve.agentFacts(db, a, identities), test_rounds: 0, gate_failures: 0, ci_failures: 0, review_rounds: 0 };
    const r = improve.measure(db, a, loadKept(d, vendor), { lints, facts, log });
    judged(r);
    return r;
  }
  /**
   * `hauptling improve backfill`: ended agents on this host with no kept transcript get theirs from whichever slot
   * still holds it, and every ended agent not measured yet is measured. One at a time, yielding between them.
   */
  async function improveBackfill() {
    const ended = db.prepare(`SELECT id, session_id FROM agents WHERE host = 'hub' AND state IN (${[...IMPROVE_END].map(() => '?').join(',')}) ORDER BY created_at`).all(...IMPROVE_END);
    let kept = 0, measured = 0;
    for (const { id, session_id: sid } of ended) {
      const had = improve.transcriptRow(db, id);
      const fresh = !had && sid ? Boolean(keepTranscript(agentRow(id), { where: 'all' })) : false;
      if (fresh) kept++;
      if (fresh || !db.prepare('SELECT 1 FROM agent_metrics WHERE agent = ?').get(id)) { if (await measureAgent(id, { screen: false })) measured++; }
      await new Promise(r => setImmediate(r));
    }
    return { agents: ended.length, kept, measured, filled: improve.backfillTurns(db, loadKept) };
  }

  // ---------- self-improvement loop, part B (PRD "Self-improvement loop"; src/judge.mjs) ----------
  /** The built-in delegator Score and Improve workers belong to: inactive (no CLI to wake), on the hub. */
  function improveDelegator() {
    db.prepare(`INSERT OR IGNORE INTO delegators (id, cli, repo, max_agents, gate, automerge, created_at, host, review, review_order, fix_rounds, rules, kind, active)
      VALUES (?, NULL, NULL, 3, 1, 1, ?, 'hub', 0, 'after-gate', 3, 1, 'improve', 0)`).run(judge.DELEGATOR, now());
    return judge.DELEGATOR;
  }
  const improveEvent = (text, data = null) => { improveDelegator(); emit(judge.DELEGATOR, null, 'proposal', text, now(), data); };
  /**
   * A measured agent: drawn for judging (flagged, or the random share), then a batch may be due. Then the local
   * triage (`screen`: not for a backfill's old agents), which may queue it too.
   */
  function judged(row, { screen = true } = {}) {
    if (!row) return;
    try { if (judge.considerAgent(db, row, { rand: judgeRand })) later('score batches', scoreKick); } catch (e) { log(`judge ${row.agent}: ${e.message}`); }
    if (screen && local && row.has_transcript) { triageLater(row.agent); candidatesLater(row.agent); }
  }
  /** Lint candidates, one transcript at a time, in their own queue so triage doesn't wait for them. */
  let scanning = Promise.resolve();
  function candidatesLater(id) {
    scanning = scanning.then(async () => {
      const { t, meta } = judgeInput(id);
      const endedAt = meta.metrics.ended_at;
      if (t && !candidates.scanned(db, id, endedAt)) await candidates.scan(db, local, t, { agent: id, endedAt, at: now(), log });
    }).catch(e => log(`lint candidates ${id}: ${e.message}`));
  }
  /** `improve candidates [--since D]`: with a date, agents ended since then and not looked through are queued. */
  function improveCandidates({ since = null, question = null } = {}) {
    const queued = since && local ? candidates.unscanned(db, since) : [];
    for (const id of queued) candidatesLater(id);
    return { queued: queued.length, groups: candidates.grouped(db, { since, question }) };
  }
  /** One triage at a time, so a call's timeout doesn't run out behind the others'. Nothing waits on it. */
  let triaging = Promise.resolve();
  function triageLater(id) {
    triaging = triaging.then(() => triageAgent(id)).catch(e => log(`triage ${id}: ${e.message}`));
  }
  /** What `condense` says about a measured agent: {t, meta}. */
  function judgeInput(id) {
    const m = db.prepare('SELECT * FROM agent_metrics WHERE agent = ?').get(id) || {};
    const row = agentRow(id);
    return { t: loadKept(id, m.vendor || row?.vendor), meta: { agent: id, role: m.role, vendor: m.vendor, model: m.model, repo: m.repo, state: m.state, title: row?.title, brief: row?.brief, metrics: m, hits: improve.lintHits(db, id) } };
  }
  async function triageAgent(id) {
    const { t, meta } = judgeInput(id);
    if (!t) return;
    const r = await triage.screen(db, local, t, meta, { log });
    if (r.fallback === 'bad answer') log(`triage ${id}: unusable answer`);
    if (!r.decisions) return;
    if (triage.recordTriage(db, id, r, now(), { endedAt: meta.metrics.ended_at })) later('score batches', scoreKick);
  }
  const liveScorers = () => db.prepare(`SELECT id, vendor FROM agents WHERE role = 'score' AND state NOT IN (${IMPROVE_END_LIST})`).all(...IMPROVE_END);
  /** May `vendor` judge now (PRD: no Score worker live there, under its daily cap, below 80% of every window)? {model} or null. */
  function canJudge(vendor, scoredVendors) {
    const cfg = models();
    if (isDisabled(cfg, vendor) || liveScorers().some(r => r.vendor === vendor)) return null;
    const entry = judge.judgeModel(cfg, vendor, scoredVendors);
    if (!entry || refused(vendor, entry.id)) return null;
    if (judge.spentToday(db, vendor) >= judge.settings(db).cap) return null;
    if (billingFor(vendor, entry.id) !== 'api' && over(vendor, entry.id, judge.WINDOW_MAX_PCT).length) return null;
    return { model: entry.id };
  }
  let kicking = false;
  /** Starts every due batch (PRD: ~10 transcripts, or the oldest waited 24 h), one Score worker per judge vendor. */
  async function scoreKick() {
    if (satellite || kicking) return [];
    kicking = true;
    const started = [];
    try {
      for (;;) {
        const b = judge.nextBatch(judge.waiting(db, liveScorers().map(r => r.id)), { enabledInOrder: enabledVendors(models()), canJudge });
        if (!b) break;
        started.push(spawnScorer(b));
      }
    } finally { kicking = false; }
    if (started.length) await startQueued(judge.DELEGATOR);
    return started;
  }
  /** A `Score:` worker row for a batch, on the Hauptling repo, on the hub. Its brief lists the batch and the proposals. */
  function spawnScorer(b) {
    const d = improveDelegator();
    const cfg = models();
    const entry = findModel(cfg, b.vendor, b.model);
    const id = `${b.vendor}_${sanitizeModel(entry.id)}_${hex(3).slice(0, 5)}`;
    const items = b.agents.map(q => { const m = db.prepare('SELECT role, repo FROM agent_metrics WHERE agent = ?').get(q.agent) || {}; return { agent: q.agent, role: m.role, repo: m.repo, file: `${improve.safeName(q.agent)}.md` }; });
    const brief = judge.scoreBrief({ items, proposals: judge.matchable(db), hauptlingRepo: judge.settings(db).repo, candidates: candidates.grouped(db, { agents: b.agents.map(q => q.agent) }) });
    const repo = judge.settings(db).repo;
    tx(db, () => {
      db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, test_writer, state, token, created_at, updated_at, role, effort, want_host, priority)
        VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, 0, 'queued', ?, ?, ?, 'score', ?, 'hub', ?)`).run(
        id, d, b.vendor, entry.id, repo, `hl/${id}`, brief, `Score: ${items.length} transcript(s)`, token(), now(), now(), effortFor(cfg, b.vendor, entry), nextPriority(d));
      mail.addIdentity(db, id, b.vendor, sanitizeModel(entry.id), repo);
      judge.assignBatch(db, id, b.agents.map(q => q.agent));
    });
    log(`score: ${id} (${b.vendor} ${entry.id}) judges ${items.map(x => x.agent).join(', ')}`);
    return id;
  }
  /**
   * The batch's condensed transcripts and the rubrics, into the Score worker's `.hauptling/score/` (outside git).
   * Long ones get a local summary of their middle, within SUMMARY_BATCH_MS for the batch; once the endpoint doesn't
   * answer, the rest go as they are.
   */
  async function writeScoreFiles(a) {
    const put = (path, text) => host.run(a.slot, ['sh', '-c', 'mkdir -p "$(dirname "$0")" && cat > "$0"', `${a.dir}/.hauptling/score/${path}`], { input: text });
    for (const r of judge.rubricFiles()) await put(`rubrics/${r.name}`, r.text);
    let summarizer = local;
    const until = Date.now() + SUMMARY_BATCH_MS;
    if (summarizer) step(a.id, 'summarising transcripts');
    for (const q of judge.batchOf(db, a.id)) {
      const { t, meta } = judgeInput(q.agent);
      const left = until - Date.now();
      const r = await judge.condenseSummarized(t, meta, { local: left > 1000 ? summarizer : null, timeoutMs: Math.min(judge.SUMMARY_TIMEOUT_MS, left) });
      if (r.fallback && !['empty', 'error'].includes(r.fallback)) summarizer = null;
      await put(`${improve.safeName(q.agent)}.md`, r.text);
    }
  }
  /** An agent ended: a Score worker's unscored batch goes back to the queue; an Improve worker moves its proposal on. */
  function improveEnded(id, state) {
    const a = agentRow(id);
    if (!a) return;
    if (a.role === 'score') {
      const r = judge.releaseBatch(db, id);
      if (r.requeued || r.dropped) log(`score: ${id} ${state} without scores: ${r.requeued} requeued, ${r.dropped} dropped`);
      later('score batches', scoreKick);
      return;
    }
    const p = judge.workerEnded(db, id, state);
    if (p) improveEvent(p.state === 'watching' ? `proposal ${p.id} watching: its fix ${id} merged; ${judge.VERIFY_AFTER} judged agents without a recurrence verify it` : `proposal ${p.id} open again: its fix ${id} ended ${state} without merging`, { proposal: p.id, state: p.state, worker: id });
  }
  /** `hauptling improve submit FILE` from a Score worker: checked against its batch, stored, the worker closed. */
  async function improveSubmit(who, { scores: sub }) {
    const a = agentRow(who.agent);
    if (a.role !== 'score') throw new Error('Only a Score worker submits scores; run `hauptling report` when your task is done');
    const batch = judge.batchOf(db, a.id);
    if (!batch.length) throw new Error('Your batch is already scored (or was handed back). End your turn.');
    const ids = batch.map(q => q.agent);
    const repos = Object.fromEntries(ids.map(x => [x, db.prepare('SELECT repo FROM agent_metrics WHERE agent = ?').get(x)?.repo || null]));
    const known = new Map(db.prepare('SELECT * FROM proposals').all().map(p => [p.id, p]));
    const v = judge.validateSubmission(sub, { batch: ids, repos, known, hauptlingRepo: judge.settings(db).repo });
    if (bd.calibrated(db, bd.PROPOSAL_MATCH)) await matchProposals(v.proposals, a.id);
    else later(`proposal match ${a.id}`, () => matchProposals(v.proposals.map(p => ({ ...p })), a.id, { act: false })); // advisory: labels only
    const newId = () => { let x; do x = `ip_${hex(3)}`; while (judge.proposalRow(db, x)); return x; };
    const r = judge.recordSubmission(db, { id: a.id, vendor: a.vendor, model: a.model }, v, { newId });
    for (const e of r.events) improveEvent(e.text, { proposal: e.proposal, change: e.kind, judge: a.id });
    for (const p of judge.checkVerified(db, { hauptlingRepo: judge.settings(db).repo })) improveEvent(`proposal ${p.id} verified: ${p.judged} judged agents since its fix merged, no recurrence: ${p.title}`, { proposal: p.id, state: 'verified' });
    for (const x of ids) triage.labelFromScores(db, x, now());
    for (const path of triage.PATHS) {
      const quiet = triage.checkQuality(db, now(), path);
      if (quiet) emit(judge.DELEGATOR, null, 'triage', quiet, now(), triage.stopped(db, path));
    }
    const failed = v.scores.filter(s => s.label != null && s.label < judge.FAIL_BELOW).length;
    emit(judge.DELEGATOR, a.id, 'scored', `${a.id} scored ${ids.length} agent(s): ${failed} failed score(s), ${r.events.filter(e => e.kind === 'new').length} new proposal(s)`, now(), { agents: ids.length, failed });
    update(a.id, { state: 'done', report: `scored ${ids.length} agent(s)`, idle: 0, gate: 'none' });
    setStatus(a.id, `done: scored ${ids.length} agent(s)`);
    setTimeout(() => later(`close ${a.id}`, async () => { const cur = agentRow(a.id); if (cur && !IMPROVE_END.has(cur.state)) await cleanup(cur, 'closed'); }), scoreCloseMs).unref?.();
    return { recorded: r.scores, proposals: r.events, note: 'Accepted. End your turn: you are done.' };
  }
  /** `hauptling improve approve <p>`: one worker on the proposal's target repo, model by rule from its difficulty. */
  async function improveApprove({ proposal }) {
    const before = judge.proposalRow(db, String(proposal))?.state;
    const p = judge.approve(db, String(proposal));
    let r;
    try {
      const ev = judge.showProposal(db, p.id).evidence;
      r = await spawn({ delegator: improveDelegator(), repo: p.target, brief: judge.improveBrief(p, ev), title: `Improve: ${p.title}`.slice(0, 72), mode: 'rule', difficulty: p.difficulty, host: 'hub', allowTier: true });
    } catch (e) {
      db.prepare("UPDATE proposals SET state = ?, updated_at = ? WHERE id = ? AND state = 'approved'").run(before, now(), p.id);
      throw e;
    }
    judge.setWorker(db, p.id, r.id);
    improveEvent(`proposal ${p.id} approved: ${r.id} (${r.vendor} ${r.model}) works on ${p.target}`, { proposal: p.id, state: 'approved', worker: r.id });
    return { proposal: p.id, worker: r.id, vendor: r.vendor, model: r.model, state: r.state };
  }
  function improveReject({ proposal }) {
    const p = judge.reject(db, String(proposal));
    improveEvent(`proposal ${p.id} rejected: ${p.title}`, { proposal: p.id, state: 'rejected' });
    return { proposal: p.id, state: p.state };
  }

  // ---------- flaky tests (PRD "Software Factory" part 3) ----------
  /**
   * A failed container gate job (status fail, not error or timeout) gets one rerun job of its failing test files
   * (every failure must name its file; else the whole suite). True while that rerun is queued or running, or just
   * queued; false once it is done (the job then fails the gate as usual) or for jobs that aren't rerun.
   */
  async function flakyRerun(a, failed, { infra = false } = {}) {
    if (failed.gpu || failed.on_host || (failed.report.status !== 'fail' && !infra) || failed.report.flaky) return false;
    if (host.flakyRerun?.() === false) return false; // config.json "flakyRerun": false turns reruns off
    const prior = kvGet(db, `rerun-of:${failed.id}`);
    if (prior) return ['queued', 'running'].includes(db.prepare('SELECT state FROM tests WHERE id = ?').get(prior)?.state);
    const fails = failed.report.failures || [];
    const files = fails.map(f => String(f.loc || '').replace(/:\d+(:\d+)?$/, '')).filter(Boolean);
    const selector = fails.length && files.length === fails.length ? [...new Set(files)].join(' ') : '';
    const job = requestTest({ agent: a.id, requester: 'hauptling', sha: failed.report.sha || a.sha, purpose: 'rerun', selector });
    kvSet(db, `rerun-of:${failed.id}`, job.id);
    kvSet(db, `rerun:${job.id}`, failed.id);
    setStatus(a.id, `gate: rerunning ${selector ? 'the failing tests' : 'the suite'} once`.slice(0, STATUS_MAX));
    log(`gate ${a.id}: ${failed.id} failed; rerun ${job.id}${selector ? ` (${selector})` : ' (whole suite)'}`);
    return true;
  }
  /** Known flaky: 3 or more hits in the last 14 days. */
  const FLAKY_DAYS = 14, FLAKY_HITS = 3;
  const recentHits = (hits, at = Date.now()) => hits.filter(h => at - Date.parse(h) < FLAKY_DAYS * 864e5).length;
  /** A rerun job ended: passing turns its original job into a pass (its failures recorded as flaky); either way the gate goes on. */
  async function rerunResult(t, report) {
    const origId = kvGet(db, `rerun:${t.id}`);
    const orig = origId && db.prepare('SELECT * FROM tests WHERE id = ?').get(origId);
    if (!orig?.report) return;
    let r = JSON.parse(orig.report);
    try {
      const gc = JSON.parse(kvGet(db, `gate-class:${orig.id}`) || 'null');
      if (gc?.call && ['pass', 'fail'].includes(report.status)) label(gc.call, bd.gateTruth(gc.answer, report.status === 'pass'));
    } catch {}
    if (report.status === 'pass') {
      const ids = (r.failures || []).map(f => f.test_id).filter(Boolean);
      const known = [];
      for (const id of ids) {
        const row = db.prepare('SELECT hits FROM flaky WHERE repo = ? AND test_id = ?').get(orig.repo, id);
        const hits = [...(row ? JSON.parse(row.hits) : []), now()].slice(-20);
        db.prepare('INSERT INTO flaky (repo, test_id, hits, last_at) VALUES (?, ?, ?, ?) ON CONFLICT (repo, test_id) DO UPDATE SET hits = excluded.hits, last_at = excluded.last_at').run(orig.repo, id, JSON.stringify(hits), now());
        if (recentHits(hits) >= FLAKY_HITS) known.push(id);
      }
      r = { ...r, status: 'pass', flaky: ids, notes: `failed, then passed when rerun (${t.id}): ${ids.length ? ids.slice(0, 5).join('; ') : 'whole suite'}`.slice(0, 300) };
      db.prepare('UPDATE tests SET report = ? WHERE id = ?').run(JSON.stringify(r), orig.id);
      testSynced(orig.id);
      const a = agentRow(orig.agent);
      if (a) emit(a.delegator, a.id, 'flaky', `${a.id}: ${ids.length || 'the'} test(s) failed, then passed when rerun: ${ids.slice(0, 5).join('; ') || 'whole suite'}${known.length ? ` (known flaky: ${known.slice(0, 5).join('; ')})` : ''}`, now(), { job: orig.id, rerun: t.id, tests: ids, known });
    }
    const a = agentRow(orig.agent);
    if (a) await gateResult(a, orig, r);
  }
  function flakyList({ repo } = {}) {
    const rows = db.prepare(`SELECT * FROM flaky ${repo ? 'WHERE repo = ?' : ''} ORDER BY last_at DESC`).all(...(repo ? [repo] : []));
    return rows.map(r => { const hits = JSON.parse(r.hits); return { repo: r.repo, test: r.test_id, hits: hits.length, recent: recentHits(hits), known: recentHits(hits) >= FLAKY_HITS, last: r.last_at }; });
  }
  function flakyClear({ repo, test } = {}) {
    const where = [repo && 'repo = ?', test && 'test_id = ?'].filter(Boolean);
    const r = db.prepare(`DELETE FROM flaky${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`).run(...[repo, test].filter(Boolean));
    return { cleared: Number(r.changes) };
  }

  /** Every gate job of the report passed (and its review approved, when on): merge, or stop at [ready]. */
  async function gatePassed(a) {
    dropDigest(a.id);
    markCleared(a);
    if (awaitHolds(a)) return;
    if (!delegatorRow(a.delegator).automerge) return emitReady(a, ' (gate tests passed)');
    if (a.gate === 'push') return autoMerge(a);
    if (githubSlug(a.repo)) {
      if (await autoMerge(a)) return;
      emit(a.delegator, a.id, 'gate-passed', `${a.id} gate tests passed; PR ${a.pr_url} merged`, now(), { sha: a.sha, pr: a.pr_number, merged: true });
      await poll();
    } else emit(a.delegator, a.id, 'gate-passed', `${a.id} tests passed; run \`hauptling merge ${a.id}\` to merge ${a.branch} into ${a.base}`, now(), { sha: a.sha, local: true });
  }

  /**
   * Where test time goes, per repo and kind (PRD "Faster test loop"): medians over the last 20 jobs that ran to a
   * pass or fail. [{ repo, kind: 'cpu'|'gpu'|'host', runs, queue_s, setup_s, install_s, test_s }], slowest first.
   */
  function testTimes() {
    const out = [];
    for (const g of db.prepare("SELECT DISTINCT repo, gpu, on_host FROM tests WHERE state = 'done'").all()) {
      const runs = db.prepare("SELECT created_at, claimed_at, done_at, report FROM tests WHERE repo = ? AND gpu = ? AND on_host = ? AND state = 'done' AND report IS NOT NULL ORDER BY done_at DESC LIMIT 60").all(g.repo, g.gpu, g.on_host)
        .map(t => { try { const r = JSON.parse(t.report); return ['pass', 'fail'].includes(r.status) ? testTiming(t, r) : null; } catch { return null; } }).filter(Boolean).slice(0, 20);
      if (!runs.length) continue;
      const mid = (k) => median(runs.map(x => x[k]));
      out.push({ repo: g.repo, kind: g.on_host ? 'host' : g.gpu ? 'gpu' : 'cpu', runs: runs.length, queue_s: mid('queue_s'), setup_s: mid('setup_s'), install_s: mid('install_s'), test_s: mid('test_s'), run_s: mid('run_s') });
    }
    return out.sort((a, b) => (b.queue_s + b.run_s) - (a.queue_s + a.run_s));
  }

  function testGet({ id }) {
    const t = db.prepare('SELECT * FROM tests WHERE id = ?').get(id);
    if (!t) throw new Error(`No test ${id}`);
    return { ...t, artifacts: JSON.parse(t.artifacts), report: t.report ? JSON.parse(t.report) : null };
  }

  async function testWait({ id, timeout = 540 }) {
    const done = () => db.prepare('SELECT state FROM tests WHERE id = ?').get(id)?.state === 'done';
    if (!db.prepare('SELECT 1 FROM tests WHERE id = ?').get(id)) throw new Error(`No test ${id}`);
    if (!done()) await new Promise(r => { const timer = setTimeout(r, timeout * 1000); bus.once(`test:${id}`, () => { clearTimeout(timer); r(); }); });
    return done() ? testGet({ id }) : { id, state: 'pending', note: 'Still running; wait again.' };
  }

  // ---------- delegator ----------
  /**
   * The delegator's next events. Quiet events alone don't end it: they come with the next waking event, or once the
   * oldest has waited QUIET_HOLD_MS; `all` takes them now. `untilEvent`: the CLI calls again on an empty result, so that is no wake-up.
   */
  async function wait({ delegator, timeout = 540, untilEvent = false, all = false }) {
    const d = delegatorId(delegator);
    const unread = 'delegator = ? AND consumed_at IS NULL';
    /** ms until the oldest quiet event is due, or null with none. */
    const quietDue = () => {
      const at = db.prepare(`SELECT MIN(at) at FROM events WHERE ${unread} AND quiet = 1`).get(d).at;
      return at ? Math.max(0, Date.parse(at) + QUIET_HOLD_MS - Date.now()) : null;
    };
    const take = () => tx(db, () => {
      const waking = db.prepare(`SELECT id FROM events WHERE ${unread} AND quiet = 0 ORDER BY id LIMIT 1`).get(d);
      if (!waking && !all && quietDue() !== 0) return [];
      const rows = db.prepare(`SELECT * FROM events WHERE ${unread} ORDER BY id LIMIT 20`).all(d);
      const woke = (rows.find(r => r.id === waking?.id) || rows[0])?.id;
      for (const r of rows) db.prepare('UPDATE events SET consumed_at = ?, woke = ? WHERE id = ?').run(now(), r.id === woke ? 1 : 0, r.id);
      return rows;
    });
    const end = Date.now() + timeout * 1000;
    let rows = take();
    while (!rows.length && Date.now() < end) {
      const ms = Math.min(end - Date.now(), quietDue() ?? Infinity);
      await new Promise(r => {
        const done = () => { clearTimeout(timer); bus.off(`ev:${d}`, done); r(); };
        const timer = setTimeout(done, Math.max(ms, 1));
        bus.once(`ev:${d}`, done);
      });
      rows = take();
    }
    if (!rows.length && !untilEvent) kvSet(db, `wait_timeouts:${d}`, Number(kvGet(db, `wait_timeouts:${d}`) || 0) + 1);
    return { events: rows.map(r => ({ kind: r.kind, agent: r.agent, text: r.text, at: r.at, ...(r.data ? { data: JSON.parse(r.data) } : {}) })) };
  }

  /** What `wait` handed this delegator, per event kind: events, bytes as printed, and the wake-ups each kind caused. */
  function delegatorStats({ delegator }) {
    const d = delegatorId(delegator);
    const kinds = db.prepare(`SELECT kind, COUNT(*) events, SUM(LENGTH(CAST(kind AS BLOB)) + LENGTH(CAST(text AS BLOB)) + 4) bytes, SUM(woke) wakes
      FROM events WHERE delegator = ? AND consumed_at IS NOT NULL GROUP BY kind ORDER BY bytes DESC`).all(d);
    const held = db.prepare('SELECT COUNT(*) n FROM events WHERE delegator = ? AND consumed_at IS NULL').get(d).n;
    return { delegator: d, kinds, timeouts: Number(kvGet(db, `wait_timeouts:${d}`) || 0), held };
  }

  function agents({ delegator, all = false }) {
    const rows = delegator || !all
      ? db.prepare(`SELECT * FROM agents WHERE delegator = ? ${all ? '' : `AND state NOT IN (${ENDED.map(x => `'${x}'`).join(',')})`} ORDER BY created_at`).all(delegatorId(delegator))
      : db.prepare('SELECT * FROM agents ORDER BY created_at').all();
    const offline = new Set(db.prepare('SELECT name FROM hosts WHERE online = 0').all().map(h => h.name));
    return rows.map(({ token: _t, brief: _b, ...r }) => ({ ...r, status: db.prepare('SELECT text FROM status WHERE identity = ?').get(r.id)?.text || null, headroom: headroomNote(r), ...(offline.has(r.host) ? { host_offline: true } : {}) }));
  }

  // ---------- queue priority ----------
  /** A delegator's queue on this host, in the order it starts (paused agents keep their place). */
  const queueRows = (d) => db.prepare(`SELECT * FROM agents WHERE delegator = ? AND host = 'hub' AND ${IN_QUEUE} ORDER BY ${QUEUE_ORDER}`).all(d);
  function queueList({ delegator }) {
    const d = delegatorId(delegator);
    return { delegator: d, queue: queueRows(d).map((a, i) => ({ position: i + 1, id: a.id, title: a.title, paused: a.state === 'paused', unparking: Boolean(a.unpark) })) };
  }
  /**
   * Moves a queued agent within its delegator's queue: `before`/`after` another one, or to the `top`/`bottom`.
   * The queue's priorities are reshuffled among its members, so agents still waiting keep their place.
   */
  async function queueMove({ agent, before, after, top, bottom }) {
    if ([before, after, top || null, bottom || null].filter(Boolean).length !== 1) throw new Error('Give one of --before OTHER, --after OTHER, --top or --bottom');
    const a = mustAgent(agent);
    const d = a.delegator;
    const order = tx(db, () => {
      const rows = queueRows(d);
      const me = rows.find(r => r.id === a.id);
      if (!me) throw new Error(a.host !== 'hub' ? `${a.id} is on ${a.host}: only the hub's queue can be reordered` : `${a.id} is ${a.state}; only queued agents can be moved`);
      // Unparking agents start before all others, so each group is ordered on its own.
      const group = rows.filter(r => Boolean(r.unpark) === Boolean(me.unpark));
      const rest = group.filter(r => r.id !== me.id);
      let at = top ? 0 : rest.length;
      if (before || after) {
        const other = mustAgent(before || after);
        if (other.id === me.id) return null;
        if (!rows.some(r => r.id === other.id)) throw new Error(`${other.id} is not in the queue of ${d}`);
        at = rest.findIndex(r => r.id === other.id);
        if (at < 0) throw new Error('Unparking agents always start first: move within the unparking agents, or within the others');
        if (after) at++;
      }
      rest.splice(at, 0, me);
      const priorities = group.map(r => r.priority).sort((x, y) => x - y);
      rest.forEach((r, i) => { if (r.priority !== priorities[i]) update(r.id, { priority: priorities[i] }); });
      return true;
    });
    if (order) log(`queue ${d}: moved ${a.id}`);
    return queueList({ delegator: d });
  }

  async function lifecycle(agent, change) {
    const a = mustAgent(agent);
    if (changing.has(a.id) || merging.has(a.id)) throw new Error(`${a.id} already has a lifecycle action in progress`);
    changing.add(a.id);
    try { return await change(a); }
    finally { changing.delete(a.id); }
  }

  function refreshAgent(a, state, idle = a.idle) {
    if (state === 'working' && asking(a.id)) state = 'blocked';
    update(a.id, { state, idle, paused_state: null });
    mail.touch(db, a.id);
    setStatus(a.id, `${state}: ${a.title}`.slice(0, STATUS_MAX));
  }

  async function releaseHeldWork(id) {
    const key = `held-gate:${id}`;
    const gateId = kvGet(db, key);
    if (gateId) {
      kvDel(db, key);
      const t = testGet({ id: gateId });
      await gateResult(agentRow(id), t, t.report).catch(e => log(`held gate ${id}: ${e.message}`));
    }
    const landKey = `held-land:${id}`;
    const sha = kvGet(db, landKey);
    if (sha) {
      kvDel(db, landKey);
      const a = agentRow(id);
      if (a.sha === sha && !ENDED.includes(a.state)) await land(a).catch(e => log(`held merge ${id}: ${e.message}`));
    }
    bus.emit('tests');
    pump().catch(e => log(`test pump: ${e.message}`));
  }

  /** Pausing only freezes; a queued agent already waiting for the slot then has it parked (`giveWay`). */
  async function pause(args) {
    const r = await freeze(args);
    await startAll();
    return r;
  }
  const freeze = ({ agent }) => lifecycle(agent, async a => {
    noScriptMap(a, 'paused');
    if (a.state === 'paused') return { paused: a.id };
    if (a.state === 'queued') { // not started: startQueued skips it until unpaused
      update(a.id, { state: 'paused', paused_state: 'queued' });
      emit(a.delegator, a.id, 'paused', `${a.id} paused (queued)`);
      return { paused: a.id };
    }
    if (a.state === 'parked') { // no container to freeze: holds its gate and merge only
      update(a.id, { state: 'paused', paused_state: 'parked' });
      emit(a.delegator, a.id, 'paused', `${a.id} paused (parked)`);
      return { paused: a.id };
    }
    if (!a.slot || !PAUSABLE.includes(a.state)) throw new Error(`${a.id} is ${a.state}; no worker to pause`);
    // A frozen container can't be read: the screen is saved now, in case it is parked.
    const screen = await grabScreen(a);
    if (screen) kvSet(db, `screen:${a.id}`, screen);
    const cur = agentRow(a.id); // it may have moved on while the screen was read
    if (!PAUSABLE.includes(cur.state)) throw new Error(`${a.id} is ${cur.state}; no worker to pause`);
    a = cur;
    update(a.id, { state: 'paused', paused_state: a.state, paused_at: now() });
    try { await host.pauseWorker(a.slot, a.id); }
    catch (e) {
      update(a.id, { state: a.state, paused_state: null });
      await releaseHeldWork(a.id);
      throw e;
    }
    emit(a.delegator, a.id, 'paused', `${a.id} paused`);
    return { paused: a.id };
  });

  const unpause = ({ agent }) => lifecycle(agent, async a => {
    if (a.state !== 'paused') throw new Error(`${a.id} is ${a.state}; only paused workers can resume`);
    if (a.paused_state === 'queued') { // back in the queue at its old priority
      update(a.id, { state: 'queued', paused_state: null });
      await releaseHeldWork(a.id);
      emit(a.delegator, a.id, 'resumed', `${a.id} resumed (queued)`);
      await startQueued(a.delegator);
      return { resumed: a.id };
    }
    if (a.parked) { // parked to give way: back to the front of the queue, to resume where it was
      unpark(a, 'unpaused');
      emit(a.delegator, a.id, 'resumed', `${a.id} resumed (queued to unpark)`);
      await releaseHeldWork(a.id);
      await startQueued(a.delegator);
      return { resumed: a.id };
    }
    if (['parked', 'unpark'].includes(a.paused_state)) { // paused while parked: no container
      update(a.id, { state: 'parked', paused_state: null });
      setStatus(a.id, `parked: ${a.title}`.slice(0, STATUS_MAX));
      await releaseHeldWork(a.id);
      if (a.paused_state === 'unpark' && agentRow(a.id).state === 'parked') unpark(agentRow(a.id), 'reworked while paused');
      await wake(a.id).catch(e => log(`wake ${a.id}: ${e.message}`));
      emit(a.delegator, a.id, 'resumed', `${a.id} resumed`);
      return { resumed: a.id };
    }
    await host.unpauseWorker(a.slot, a.id);
    update(a.id, { state: agentRow(a.id).paused_state, paused_state: null });
    mail.touch(db, a.id);
    await releaseHeldWork(a.id);
    await wake(a.id).catch(e => log(`wake ${a.id}: ${e.message}`));
    emit(a.delegator, a.id, 'resumed', `${a.id} resumed`);
    return { resumed: a.id };
  });

  /**
   * `hauptling unstick <agent>` (PRD "No stuck agents, part 2"): the recovery and repair for one agent, and what it
   * found and did. A starting agent is adopted or its start continued; a running one gets its fields repaired, a
   * relaunch when it has no CLI, and its screen read; a blocked one with no prompt on screen and no open question
   * goes back to working.
   */
  async function unstick({ agent }) {
    const a = mustAgent(agent);
    const found = [];
    const did = [];
    const result = () => ({ agent: a.id, state: agentRow(a.id).state, found, did: did.length ? did : ['nothing wrong'] });
    if (isStarting(a.state)) {
      if (launching.has(a.id)) {
        found.push(`starting: ${a.step || 'no step yet'} for ${Math.round((Date.now() - Date.parse(a.step_at || a.updated_at)) / 1000)} s, in this broker`);
        return result();
      }
      const r = await lifecycle(a.id, async () => { const x = await resumeStart(a); await x.run; return x; });
      if (r.adopted) did.push(`adopted: its ${a.vendor} CLI was up; now ${r.state}`);
      else if (r.failed) did.push('failed: no slot or clone dir recorded; spawn it again');
      else did.push(`relaunched: start continued on ${a.slot} (CLI ${r.cli})`);
      return result();
    }
    if (!['working', 'blocked'].includes(a.state) || !a.slot) {
      found.push(`${a.state}: no running worker to check`);
      return result();
    }
    const fix = {};
    if (!a.base && a.dir) { const base = await baseOf(a).catch(() => null); if (base) fix.base = base; }
    if (a.step || a.step_at || a.step_error) Object.assign(fix, STARTED);
    if (Object.keys(fix).length) {
      update(a.id, fix);
      did.push(`fields repaired: ${Object.keys(fix).join(', ')}`);
    }
    const cli = await cliState(a);
    if (!['up', 'unknown'].includes(cli)) {
      found.push(`no ${a.vendor} CLI (${NO_CLI[cli] || 'it quit'})`);
      await restart({ agent: a.id });
      did.push(`relaunched on its clone and branch: now ${agentRow(a.id).state}`);
      return result();
    }
    const view = readScreen(a.vendor, await host.tmuxCapture?.(a.slot, a.id, 25).catch(() => '') || '');
    if (view.prompt) {
      found.push(`${view.what} on screen`);
      did.push(`still blocked on ${view.what}: \`hauptling attach ${a.id}\` to answer it`);
      return result();
    }
    if (view.background) found.push('background work running');
    const open = db.prepare('SELECT 1 FROM asks WHERE agent = ? AND answered_at IS NULL').get(a.id);
    if (open || asking(a.id)) found.push('waiting for your answer to its question');
    else if (a.state === 'blocked') {
      refreshAgent(a, 'working'); // its quiet clock starts again
      did.push('back to working: no prompt on screen and no open question');
    }
    kvDel(db, `stall:${a.id}`);
    kvDel(db, `watch:${a.id}`); // the next reconcile pass clears its [stuck] causes
    return result();
  }
  /** Agents on this host with open stuck causes (`hauptling doctor`). */
  const stuckList = () => db.prepare(`SELECT id, state, vendor, stuck FROM agents WHERE stuck IS NOT NULL AND state NOT IN (${ENDED.map(x => `'${x}'`).join(', ')}) ORDER BY id`).all()
    .map(r => ({ id: r.id, state: r.state, vendor: r.vendor, stuck: JSON.parse(r.stuck) })).filter(r => r.stuck.length);

  /** `fresh`: a context rotation, so the vendor session is not resumed and the brief asks for the progress note. */
  const restart = ({ agent, fresh = false }) => lifecycle(agent, async a => {
    noScriptMap(a, 'restarted');
    await holdMerge(a.id, 'restart');
    if (a.state === 'parked' || (isHeld(a) && (a.paused_state !== 'queued' || a.unpark))) {
      // No container: unpark it (front of the queue, any free slot); its saved session resumes.
      unpark(a, 'restart');
      await startQueued(a.delegator);
      if (a.state === 'paused') await releaseHeldWork(a.id);
      return { restarted: a.id, state: agentRow(a.id).state };
    }
    if (a.state === 'spawning' && a.host === 'hub') {
      if (launching.has(a.id)) throw new Error(`${a.id} is starting: ${a.step || 'no step yet'} for ${Math.round((Date.now() - Date.parse(a.step_at || a.updated_at)) / 1000)} s; wait, or kill it`);
      const r = await resumeStart(a);
      await r.run;
      return { restarted: a.id, state: agentRow(a.id).state, ...(r.adopted ? { adopted: true } : {}) };
    }
    if (![...PAUSABLE, 'paused', 'exited', 'failed', 'restarting'].includes(a.state) || !a.dir) throw new Error(`${a.id} is ${a.state}; no worker to restart`);
    await readPlanSlots();
    // A plan worker restarted above the ceiling still needs a signed-in slot.
    const free = freeSlots(a.vendor, a.id).filter(s => a.billing === 'api' || planSlot(a.vendor, a.model, s));
    const slot = a.slot && free.includes(a.slot) ? a.slot : free[0];
    if (!slot) throw new Error(`No slot free for ${a.vendor}`);
    if (!ACTIVE.includes(a.state) && workerCount(a.id) >= maxWorkers()) throw new Error(`maxWorkers (${maxWorkers()}) workers are running; free one first`);
    kvDel(db, `nudged:${a.id}`);
    kvDel(db, `watch:${a.id}`);
    update(a.id, { state: 'restarting', slot, idle: 0, step: null, step_at: now(), step_error: null });
    let newClone = false;
    let attempted = false;
    try {
      // Work normally lives in a host bind mount, which survives container removal.
      try { await git(a, ['rev-parse', '--is-inside-work-tree']); }
      catch (e) {
        const exists = await host.run(a.slot, ['test', '-e', a.dir]).then(() => true, () => false);
        if (exists) throw e;
        a = await cloneWorker(a, { restart: true });
        newClone = true;
      }
      const options = await workerOptions({ ...a, slot }, { restart: true, newClone, fresh: Boolean(fresh) });
      if (a.slot !== slot) options.resumeArgv = undefined; // vendor sessions are stored in the original slot
      update(a.id, { session_id: null });
      attempted = true;
      const reused = a.slot === slot && await host.restartWorker(options);
      if (!reused) await host.startWorker(options);
    } catch (e) {
      if (agentRow(a.id).state !== 'restarting') { // failed by the watchdog, or proven alive, meanwhile
        if (await ended(a.id)) log(`restart ${a.id}: ${e.message}`);
        throw e;
      }
      if (!attempted) {
        update(a.id, { state: a.state, slot: a.slot, idle: a.idle, session_id: a.session_id });
        if (a.state !== 'paused') await releaseHeldWork(a.id);
      } else {
        refreshAgent(a, 'exited', 0);
        if (!agentRow(a.id).session_id) update(a.id, { session_id: a.session_id });
      }
      update(a.id, { step_error: shortError(e.message) });
      throw e;
    }
    if (!(await stillStarting({ ...a, slot }))) return { restarted: a.id, state: agentRow(a.id).state };
    update(a.id, { ...STARTED, base: a.base });
    refreshAgent(a, 'working', 0);
    emit(a.delegator, a.id, 'restarted', `${a.id} restarted`);
    await releaseHeldWork(a.id);
    return { restarted: a.id };
  });

  const kill = ({ agent }) => lifecycle(agent, async a => {
    await cleanup(a, 'killed');
    const waiting = db.prepare("SELECT id FROM agents WHERE depends_on = ? AND state = 'waiting'").get(a.id);
    emit(a.delegator, a.id, 'killed', `${a.id} killed${waiting ? `; ${waiting.id} still waits for spec tests (kill it too, or spawn a new test writer)` : ''}`);
    return { killed: a.id };
  });

  /** Manual merge, for when auto-merge is off (or local repos): needs a passing gate test unless the gate is off or GitHub's own checks gate it. */
  /** `hauptling merge` (and the dashboard's Merge): skips the report checks. `auto`: the rules' merge, which runs them. */
  async function merge({ agent, auto = false }) {
    const a = mustAgent(agent);
    if (!reportStands(a) || a.state === 'paused') throw new Error(`${a.id} is ${a.state}; merge works after it reports`);
    if (heldMerge(a.id)) throw new Error(`${a.id} was given more work after its report; it merges after its next report`);
    if (a.gate === 'partial') throw new Error(`${a.id} reported partial work; reply with what to finish (it reports again), or kill it`);
    const open = openDeps(a);
    if (open.length) throw new Error(`${a.id} is stacked on ${open.join(', ')}: it merges after them (\`hauptling plan detach ${a.plan} ${a.task}\` drops them)`);
    if (githubSlug(a.repo) && !a.pr_number && a.gate !== 'push') throw new Error(`${a.id} has no PR yet`);
    if (delegatorRow(a.delegator).gate && a.gate !== 'ci') {
      const round = gateRound(a.id, a.sha);
      if (!round.length || round.some(x => x.report?.status !== 'pass')) throw new Error('No passing gate test job for the reported sha (every gate job of the report, host tests included, must pass)');
    }
    if (auto && await reportHeld(a)) return { held: a.id };
    const failed = await mergeNow(a);
    if (failed) throw new Error(`Merge of ${a.id} failed: ${failed}`);
    if (githubSlug(a.repo)) await poll();
    return { merged: a.id };
  }

  /** Per running agent: its screen's hash and since when it has been unchanged (in memory; a broker restart starts over). */
  const screens = new Map();
  function rememberScreen(id, screen, at) {
    const hash = screenHash(screen);
    const prev = screens.get(id);
    if (prev?.hash === hash) return { changed: false, since: prev.since };
    screens.set(id, { hash, since: at });
    return { changed: true, since: at };
  }
  /** The last sign of life: a hook call (heartbeat) or any other worker call. */
  const lastActive = (a) => Math.max(Date.parse(a.seen_at) || 0, Date.parse(a.last_activity_at) || 0);
  /**
   * A working agent that stopped making progress: `blocked: <status>` and one notification now; the watcher's verdict
   * (kv `watch:<agent>`) is what the reconciler's screen checks report as `[stuck]` (src/reconcile.mjs `CHECKS`).
   */
  function stuckBlock(a, cause, f, status, body, title = `${a.id} may be stuck`) {
    kvSet(db, `watch:${a.id}`, JSON.stringify({ cause, ...f })); // cleared when it leaves blocked (hook, report, ask, restart, unstick, end)
    update(a.id, { state: 'blocked' });
    setStatus(a.id, `blocked: ${status}`.slice(0, STATUS_MAX));
    toast(a.id, { title, body, choices: [], links: null, dashboard: `${publicUrl}/` });
    log(`stuck ${a.id}: ${status}`);
  }
  /** The watcher's open verdict on a blocked agent, for the reconciler (null once it moved on). */
  function watched(a) {
    if (a.state !== 'blocked') return null;
    try { return JSON.parse(kvGet(db, `watch:${a.id}`) || 'null'); } catch { return null; }
  }
  /**
   * Every minute: a worker whose TUI exited is marked `exited` (no CLI at all: `failed`); each running worker's screen
   * is read once (PRD "No stuck agents, part 2"): a known prompt, a stall (no heartbeat, screen unchanged), a long
   * quiet spell, or idling without a report (after one nudge) blocks it with `[stuck]` and one notification.
   */
  async function watch(at = Date.now()) {
    await watchStarts(at).catch(e => log(`start watchdog: ${e.message}`));
    // Reported workers whose TUI has been quiet for `parkMinutes` give up their container (PRD "Parking").
    for (const a of db.prepare("SELECT a.id, i.seen_at FROM agents a JOIN identities i ON i.identity = a.id WHERE a.state = 'done' AND a.slot IS NOT NULL AND a.host = 'hub'").all()) {
      if (at - Date.parse(a.seen_at) >= parkMinutes * 60e3) await park(a.id).catch(e => log(`park ${a.id}: ${e.message}`));
    }
    for (const a of db.prepare("SELECT a.*, i.seen_at FROM agents a JOIN identities i ON i.identity = a.id WHERE a.state IN ('working','blocked') AND a.slot IS NOT NULL AND a.host = 'hub'").all()) {
      const unchanged = () => {
        const current = agentRow(a.id);
        const seen = db.prepare('SELECT seen_at FROM identities WHERE identity = ?').get(a.id)?.seen_at;
        return !changing.has(a.id) && current.state === a.state && current.updated_at === a.updated_at && seen === a.seen_at;
      };
      try {
        if (!unchanged() || mapRunning(a)) continue; // a script map's container has no CLI to watch
        const alive = await host.tmuxAlive(a.slot, a.id);
        if (!unchanged()) continue;
        if (!alive && host.cliState) {
          // No CLI at all (as opposed to one that quit, below): nothing to attach to, so the delegator restarts or respawns.
          const cli = await cliState(a);
          if (!unchanged() || cli === 'up' || cli === 'unknown') continue;
          if (NO_CLI[cli]) {
            const why = `stuck in ${a.state} with no ${a.vendor} CLI (${NO_CLI[cli]}) for ${Math.max(0, Math.floor((at - Date.parse(a.seen_at)) / 60e3))} min`;
            update(a.id, { state: 'failed', report: why, step: null, step_error: why, idle: 0 });
            setStatus(a.id, `failed: ${a.title}`.slice(0, STATUS_MAX));
            cancelAgentTests(a.id, 'failed');
            await host.stopWorker(a.slot, a.id).catch(e => log(`stop ${a.id}: ${e.message}`));
            emit(a.delegator, a.id, 'failed', `${a.id} failed: ${why}. \`hauptling restart ${a.id}\` starts it again on its branch, or spawn it again.`, now(), { cause: 'no-cli', cli });
            await startQueued(a.delegator);
            continue;
          }
        }
        if (!alive) {
          const tail = (await host.tmuxCapture?.(a.slot, a.id, 8).catch(() => '') || '').trim().split('\n').slice(-3).join(' | ');
          if (!unchanged()) continue;
          update(a.id, { state: 'exited', idle: 0 });
          setStatus(a.id, `exited: ${a.title}`.slice(0, STATUS_MAX));
          emit(a.delegator, a.id, 'exited', `${a.id} TUI exited${tail ? `: ${tail}` : ''}. \`hauptling attach ${a.id}\` to look, \`hauptling kill ${a.id}\` to free its slot.`, now(), { cause: 'exited', error: tail.slice(0, 300) });
          await startQueued(a.delegator);
          continue;
        }
        // One capture a minute serves every screen check (PRD "No stuck agents, part 2").
        const screen = await host.tmuxCapture?.(a.slot, a.id, 25).catch(() => '') || '';
        if (!unchanged()) continue;
        const shot = rememberScreen(a.id, screen, at);
        if (a.billing === 'api') {
          if (outOfCredit(a.vendor, screen) && apiOut(a)) continue;
        } else if (host.signinStamp && at - Date.parse(a.seen_at) >= SIGNIN_QUIET_MS) {
          // A worker that lost its sign-in makes no hook calls: only quiet ones are looked at.
          if (signedOut(a.vendor, screen)) { await signinLost(a); continue; }
        }
        if (a.state !== 'working') continue;
        const view = readScreen(a.vendor, screen);
        const quiet = at - lastActive(a);
        const min = (ms) => Math.max(0, Math.floor(ms / 60e3));
        const look = `\`hauptling unstick ${a.id}\` checks and repairs it; \`hauptling attach ${a.id}\` to look`;
        const once = () => { if (kvGet(db, `stall:${a.id}`) === a.seen_at) return false; kvSet(db, `stall:${a.id}`, a.seen_at); return true; };
        if (view.prompt && !shot.changed && quiet >= QUIET_BUDGETS.prompt * 60e3) {
          // A prompt waits for you: named, never answered for the worker.
          if (once()) {
            screenLabel(a, screen);
            stuckBlock(a, 'prompt on screen', { what: `${view.what} on screen`, todo: `\`hauptling attach ${a.id}\` to answer it (nothing is answered for it)`, since: lastActive(a), minutes: QUIET_BUDGETS.prompt },
              view.what, `${view.what} on screen for ${min(quiet)} min. Run: hauptling attach ${a.id} to answer it`);
          }
          continue;
        }
        // No pattern reads this still, quiet screen: the decision model's `screen-state`, once per screen; a calibrated
        // answer is handled as a pattern would be (a prompt blocks it; waiting at its input box makes it idle).
        if (!view.prompt && !a.idle && !shot.changed && quiet >= QUIET_BUDGETS.prompt * 60e3) {
          const s = await screenState(a, screen);
          if (!unchanged()) continue;
          if (s === 'prompt') {
            if (once()) {
              stuckBlock(a, 'prompt on screen', { what: 'a prompt on screen (decision model)', todo: `\`hauptling attach ${a.id}\` to answer it (nothing is answered for it)`, since: lastActive(a), minutes: QUIET_BUDGETS.prompt },
                'a prompt on screen', `A prompt on screen for ${min(quiet)} min (decision model). Run: hauptling attach ${a.id} to answer it`);
            }
            continue;
          }
          if (s === 'waiting') { update(a.id, { idle: 1 }); log(`watch ${a.id}: waiting at its input (decision model): idle`); continue; }
        }
        if (a.idle) {
          // Ended its turn without `hauptling report` (e.g. asked a question in plain text), unless it waits on background work.
          if (view.background) {
            if (quiet >= QUIET_BUDGETS.background * 60e3 && once()) {
              stuckBlock(a, 'background work', { what: 'idle with background work running', todo: look, since: lastActive(a), minutes: QUIET_BUDGETS.background },
                'idle with background work running', `Idle with background work running for ${min(quiet)} min. Run: hauptling attach ${a.id}`);
            }
            continue;
          }
          // Waiting for its own test job, whose result arrives as mail (PRD "Faster test loop").
          if (db.prepare("SELECT 1 FROM tests WHERE agent = ? AND purpose = 'agent' AND state IN ('queued', 'running')").get(a.id)) continue;
          const nudged = kvGet(db, `nudged:${a.id}`);
          if (at - Math.max(lastActive(a), nudged ? Date.parse(nudged) : 0) < idleMinutes * 60e3) continue;
          if (kvGet(db, `stall:${a.id}`) === a.seen_at) continue; // already notified this idle period
          if (!nudged && delegatorRow(a.delegator)?.nudge !== 0 && !db.prepare('SELECT 1 FROM asks WHERE agent = ? AND answered_at IS NULL').get(a.id)) {
            // One canned mail per idle episode (the episode ends with a report, an ask, a restart or rework).
            kvSet(db, `nudged:${a.id}`, new Date(at).toISOString());
            await sendMail('hauptling', a.id, { review: REVIEW_NUDGE_TEXT, plan: PLAN_NUDGE_TEXT, verify: VERIFY_NUDGE_TEXT }[a.role] || NUDGE_TEXT);
            log(`nudged ${a.id}: idle without report for ${min(quiet)} min`);
            continue;
          }
          once();
          const tail = screen.split('\n').map(l => l.trim()).filter(Boolean).slice(-3).join(' | ');
          stuckBlock(a, 'idle without report', { what: `idle without report${nudged ? ' (reminded once)' : ''}`, todo: look, since: lastActive(a), minutes: idleMinutes },
            'idle without report', `${tail ? `${tail}\n` : ''}Run: hauptling attach ${a.id}`, `${a.id} is idle without reporting`);
          continue;
        }
        // Busy (not idle) with no heartbeat: an unchanged screen is a stall; a changing one a long command; background work gets longest.
        const still = at - shot.since >= stallMinutes * 60e3;
        const budget = view.background ? QUIET_BUDGETS.background : still ? stallMinutes : QUIET_BUDGETS.busy;
        if (quiet < budget * 60e3 || !once()) continue;
        const why = view.background ? `no activity for ${budget} min with background work running`
          : still ? `no activity for ${budget} min, screen unchanged` : `no activity for ${budget} min (screen still changing)`;
        stuckBlock(a, view.background ? 'background work' : still ? 'stalled' : 'quiet', { what: why.replace(` for ${budget} min`, ''), todo: look, since: lastActive(a), minutes: budget },
          why, `${why}. Run: hauptling attach ${a.id}`);
      } catch (e) { log(`watch ${a.id}: ${e.message}`); }
    }
  }

  /** Every minute: PR state for done agents (merged → free the slot; CI failure → wake the worker). */
  const reviewTurns = () => { const n = Number(host.reviewTurns?.() ?? REVIEW_TURNS); return Number.isInteger(n) && n > 0 ? n : REVIEW_TURNS; };
  /**
   * Turn budget (PRD "Fewer, smaller turns" item 3): a PR or final reviewer whose verdict is due and that has used
   * `reviewTurns` turns of this round (its live transcript) is mailed once to give its verdict now. kv
   * `review-turns:<reviewer>` = {round, since, mailed}; requestReview starts each round's count.
   */
  async function reviewTurnBudget() {
    if (!host.transcriptSources) return;
    const budget = reviewTurns();
    for (const r of db.prepare("SELECT * FROM agents WHERE role IN ('review', 'verify') AND state = 'working' AND host = 'hub' AND session_id IS NOT NULL").all()) {
      let round = 1, due;
      if (r.role === 'review') { const a = agentRow(r.depends_on); due = a?.reviewer === r.id && a.review_state === 'reviewing'; round = a?.review_round || 1; }
      else { const g = goalRow(r.delegator); due = g?.state === 'verifying' && goalJson(g.final, {}).verifier === r.id; }
      if (!due) continue;
      let st = goalJson(kvGet(db, `review-turns:${r.id}`), {});
      if (st.round !== round) { st = { round, since: round === 1 ? null : now() }; kvSet(db, `review-turns:${r.id}`, JSON.stringify(st)); }
      if (st.mailed) continue;
      const file = improve.liveTranscriptFile({ sources: host.transcriptSources({ slot: r.slot, vendor: r.vendor, id: r.id }), vendor: r.vendor, sessionId: r.session_id });
      const turns = file ? improve.turnCount(file, { since: st.since }) : null;
      if (turns == null || turns < budget) continue;
      kvSet(db, `review-turns:${r.id}`, JSON.stringify({ ...st, mailed: true, turns }));
      const how = r.role === 'review' ? '`hauptling review approve --summary "…"` or `hauptling review changes --file .hauptling/findings.json --summary "…"`' : '`hauptling goal verdict --file .hauptling/verdict.json`';
      await sendMail('hauptling', r.id, `Turn budget: ${turns} turns on this ${r.role === 'review' ? `review round` : 'final review'} (budget ${budget}). Give your verdict now with what you have: ${how}.`);
      emit(r.delegator, r.depends_on || r.id, 'review-turns', `${r.id} used ${turns} turns on ${r.role === 'review' ? `review round ${round} of ${r.depends_on}` : `the final review of ${r.delegator}`} (budget ${budget}): told to give its verdict now`, now(), { reviewer: r.id, round, turns, budget });
    }
  }
  async function poll() {
    await refreshUsage({ force: true }).catch(e => log(`usage: ${e.message}`));
    // A usage window may have reset: queued spawns that were waiting for it can start.
    endHeadroomStretch();
    // A rotation pending across a broker restart: its watcher starts again.
    if (db.prepare("SELECT 1 FROM kv WHERE key LIKE 'rotate:%'").get()) rotateSoon();
    for (const { key } of db.prepare("SELECT key FROM kv WHERE key LIKE 'rotate-worker:%'").all()) await rotateWorker(key.slice('rotate-worker:'.length)).catch(e => log(`context rotation: ${e.message}`));
    // The reconciler also starts every queue (PRD "Standing checks").
    await reconcile().catch(e => log(`reconcile: ${e.message}`));
    await watch();
    try { reportMergeLabels(); } catch (e) { log(`report check labels: ${e.message}`); }
    await watchTests().catch(e => log(`test watchdog: ${e.message}`));
    syncTests();
    goalTick();
    await reviewTurnBudget().catch(e => log(`review turns: ${e.message}`));
    await localWatch().catch(e => log(`local workers: ${e.message}`));
    for (const a of db.prepare("SELECT * FROM agents WHERE state IN ('done','parked','working','queued','spawning','blocked') AND pr_number IS NOT NULL AND host = 'hub'").all()) {
      if (!['done', 'parked', 'working'].includes(a.state) && !peerWoken(a.id)) continue;
      try {
        const slug = githubSlug(a.repo);
        const pr = await github.prView(slug, a.pr_number);
        if (changing.has(a.id) || agentRow(a.id).state !== a.state) continue;
        if (pr.state === 'MERGED' || pr.state === 'CLOSED') {
          const state = pr.state.toLowerCase();
          await lifecycle(a.id, async current => {
            const note = state === 'merged' ? unreadNote(current) : null;
            await cleanup(current, state, { resumeQueue: false });
            const message = state === 'merged' ? `merged: ${a.pr_url}` : 'PR closed without merge';
            emit(a.delegator, a.id, state, `${a.id} ${message}`);
            emitUnread(a, note);
          });
          continue;
        }
        const failed = (pr.statusCheckRollup || []).filter(c => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED'].includes(c.conclusion || c.state));
        if (failed.length && a.ci_note !== pr.headRefOid) {
          reworkAgent(a.id, 'CI failed', { ci_note: pr.headRefOid });
          digestCi(a, slug, pr.headRefOid, failed);
          await sendMail('hauptling', a.id, `CI failed on ${pr.headRefOid.slice(0, 8)}: ${failed.map(c => c.name || c.context).join(', ')}. Reproduce it in your clone, fix, commit, then report again.`.slice(0, MAIL_MAX));
        }
      } catch (e) { log(`poll ${a.id}: ${e.message}`); }
    }
    pump().catch(e => log(`test pump: ${e.message}`)); // also rechecks a GPU job held for VRAM
  }

  // ---------- delegator lifecycle ----------
  /** `host`: bind its agents to a host (`hub` or a satellite); unset or `auto` places each agent automatically. */
  /** A review order and fix-round cap as given (CLI, dashboard, /h), checked. */
  function checkReview({ reviewOrder, fixRounds }) {
    if (reviewOrder != null && !REVIEW_ORDERS.includes(reviewOrder)) throw new Error(`Review order must be ${REVIEW_ORDERS.join(', ')}`);
    if (fixRounds != null && !(Number.isInteger(Number(fixRounds)) && Number(fixRounds) >= 0 && Number(fixRounds) <= 20)) throw new Error('Fix rounds must be a whole number from 0 to 20');
  }

  function delegatorStart({ cli, repo, max = 3, gate = true, automerge = true, review = false, reviewOrder = 'after-gate', fixRounds = 3, rules = true, host: bind, tmux }) {
    const h = checkHost(bind, repo);
    checkReview({ reviewOrder, fixRounds });
    const id = `d_${hex(3)}`;
    db.prepare('INSERT INTO delegators (id, cli, repo, max_agents, gate, automerge, created_at, host, review, review_order, fix_rounds, rules) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, cli || null, repo || null, Number(max), gate ? 1 : 0, automerge ? 1 : 0, now(), h, review ? 1 : 0, reviewOrder, Number(fixRounds), rules ? 1 : 0);
    pairSession(id, tmux);
    return { id, ...(h ? { host: h } : {}) };
  }

  /**
   * The CLI runs in a host tmux session (`delegator run`, PRD "Delegators on the dashboard"): pairs it with this
   * delegator, and takes it off any other one. Anything but a `dlg-` session name is ignored.
   */
  function pairSession(d, tmux) {
    if (typeof tmux !== 'string' || !SESSION_RE.test(tmux)) return;
    db.prepare('UPDATE delegators SET tmux = NULL WHERE tmux = ? AND id != ?').run(tmux, d);
    db.prepare('UPDATE delegators SET tmux = ? WHERE id = ?').run(tmux, d);
  }

  /**
   * Changes a delegator's merge settings. Turning the gate off lands its reported agents whose gate job is
   * still queued or running (the job is cancelled); turning it on affects later reports only.
   */
  async function delegatorSet({ delegator, gate, automerge, nudge, review, reviewOrder, fixRounds, rules, host: bind }) {
    const d = delegatorId(delegator);
    checkReview({ reviewOrder, fixRounds });
    if (rules != null) db.prepare('UPDATE delegators SET rules = ? WHERE id = ?').run(rules ? 1 : 0, d);
    if (review != null) db.prepare('UPDATE delegators SET review = ? WHERE id = ?').run(review ? 1 : 0, d);
    if (reviewOrder != null) db.prepare('UPDATE delegators SET review_order = ? WHERE id = ?').run(reviewOrder, d);
    if (fixRounds != null) db.prepare('UPDATE delegators SET fix_rounds = ? WHERE id = ?').run(Number(fixRounds), d);
    if (bind != null) db.prepare('UPDATE delegators SET host = ? WHERE id = ?').run(checkHost(bind, delegatorRow(d).repo), d);
    if (gate != null) db.prepare('UPDATE delegators SET gate = ? WHERE id = ?').run(gate ? 1 : 0, d);
    if (automerge != null) db.prepare('UPDATE delegators SET automerge = ? WHERE id = ?').run(automerge ? 1 : 0, d);
    if (nudge != null) db.prepare('UPDATE delegators SET nudge = ? WHERE id = ?').run(nudge ? 1 : 0, d);
    if (gate === false) {
      const waiting = db.prepare("SELECT DISTINCT a.id FROM agents a JOIN tests t ON t.agent = a.id WHERE a.delegator = ? AND a.host = 'hub' AND a.state IN ('done', 'parked') AND t.purpose = 'gate' AND t.state IN ('queued', 'running') AND t.sha = a.sha").all(d);
      for (const { id } of waiting) {
        cancelTests(db.prepare("SELECT id, state FROM tests WHERE agent = ? AND purpose IN ('gate', 'rerun') AND state IN ('queued', 'running')").all(id), 'merge gate turned off');
        update(id, { gate: 'off' });
        await land(agentRow(id)).catch(e => emit(d, id, 'gate-error', `${id}: ${e.message}`));
      }
    }
    const row = delegatorRow(d);
    if (hub && (gate != null || automerge != null || nudge != null)) {
      // Satellites running its agents keep their own copy of the merge settings.
      for (const { host: h } of db.prepare(`SELECT DISTINCT host FROM agents WHERE delegator = ? AND host != 'hub' AND (state IN (${ACTIVE.map(() => '?').join(',')}) OR state = 'queued')`).all(d, ...ACTIVE)) {
        hub.command(h, 'delegator', { delegator: { id: d, gate: Boolean(row.gate), automerge: Boolean(row.automerge), nudge: Boolean(row.nudge) } });
      }
    }
    if (bind != null) placeSoon();
    if (review === false) {
      // Turned off: reports held only by their review go on to merge.
      for (const a of db.prepare("SELECT * FROM agents WHERE delegator = ? AND host = 'hub' AND state IN ('done', 'parked') AND review IS NULL AND review_state IN ('reviewing', 'changes', 'stuck') AND review_sha = sha").all(d)) {
        if (!awaitingMerge(a) || heldMerge(a.id)) continue;
        update(a.id, { review_state: null });
        await reviewPassed(agentRow(a.id)).catch(e => emit(d, a.id, 'gate-error', `${a.id}: ${e.message}`));
      }
    }
    return { delegator: d, gate: Boolean(row.gate), automerge: Boolean(row.automerge), nudge: Boolean(row.nudge), review: Boolean(row.review), reviewOrder: row.review_order, fixRounds: row.fix_rounds, rules: row.rules !== 0, ...(row.host ? { host: row.host } : {}) };
  }

  /** Marks a delegator ended, so commands without --delegator stop considering it. Refused while it has live agents. */
  function delegatorEnd({ delegator }) {
    const d = delegatorId(delegator);
    // Running or still to start; failed/exited ones need no delegator.
    const live = db.prepare(`SELECT id FROM agents WHERE delegator = ? AND state IN (${[...ACTIVE, 'parked', 'queued', 'waiting'].map(x => `'${x}'`).join(',')})`).all(d).map(r => r.id);
    if (live.length) throw new Error(`${d} still has agents: ${live.join(', ')}. Wait for them, or \`hauptling kill\` them first.`);
    db.prepare('UPDATE delegators SET active = 0 WHERE id = ?').run(d);
    later(`measure ${d}`, () => measureDelegator(d));
    // Its tmux session closes once the CLI exits (it runs this command, so not now).
    const sid = delegatorRow(d).tmux;
    if (sid && sessions) sessions.endAfterExit(sid).catch(e => log(`delegator session ${sid}: ${e.message}`));
    return { delegator: d };
  }

  function handoff({ delegator, text }) {
    const d = delegatorId(delegator);
    db.prepare('UPDATE delegators SET handoff = ?, handoff_at = ? WHERE id = ?').run(bounded(text, 8000, 'Handoff'), now(), d);
    return { delegator: d, state: stateSummary(d) };
  }

  /**
   * What the broker knows about a delegator's work, written by code (PRD "Software Factory" part 3): `resume` shows
   * it before the handoff note, so the note only needs decisions and next steps.
   */
  function stateSummary(d) {
    const rows = db.prepare('SELECT * FROM agents WHERE delegator = ? ORDER BY created_at').all(d);
    const name = (a) => `${a.id} (${a.title}${a.task ? `, task ${a.task}` : ''})`;
    const group = (label, list, more = () => '') => (list.length ? [`- ${label}: ${list.slice(0, 12).map(a => `${name(a)}${more(a)}`).join('; ')}${list.length > 12 ? `; and ${list.length - 12} more` : ''}`] : []);
    const lines = [
      ...group('Working', rows.filter(a => ['working', 'spawning', 'restarting', 'unparking'].includes(a.state))),
      ...group('Blocked', rows.filter(a => a.state === 'blocked'), a => (a.report_status === 'question' ? ': asked you a question' : '')),
      ...group('Reported, not merged', rows.filter(a => REPORTED.includes(a.state) && a.role === 'impl'), a => (a.gate === 'partial' ? ': partial' : a.protected ? ': held (protected)' : a.pr_url ? `: ${a.pr_url}` : '')),
      ...group('Queued or waiting', rows.filter(a => ['queued', 'waiting'].includes(a.state))),
      ...group('Paused', rows.filter(a => a.state === 'paused')),
      ...group('Failed or exited', rows.filter(a => ['failed', 'exited'].includes(a.state))),
    ];
    const merged = rows.filter(a => a.state === 'merged' && a.role === 'impl');
    if (merged.length) lines.push(`- Merged: ${merged.length} (latest: ${merged.slice(-5).map(a => a.title).join('; ')})`);
    for (const p of db.prepare("SELECT * FROM plans WHERE delegator = ? AND state = 'active'").all(d)) {
      const tasks = planTasks(p);
      const done = tasks.filter(t => taskAgent(p.id, t.name)?.state === 'merged').length;
      lines.push(`- Plan ${p.id}${p.title ? ` (${p.title})` : ''}: ${done}/${tasks.length} tasks merged`);
    }
    return lines.length ? lines.join('\n') : '- No agents yet.';
  }

  /** `repo`: names this session's repo may go by (path, owner/name); then only that repo's active delegator resumes. */
  function resume({ delegator, cli, repo, tmux }) {
    let d;
    if (!delegator && repo) {
      const names = [repo].flat().filter(Boolean);
      d = db.prepare(`SELECT id FROM delegators WHERE active = 1 AND kind IS NOT 'goal' AND repo IN (${names.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT 1`).get(...names)?.id;
      if (!d) return { delegator: null, repo: names[0] };
    } else d = delegatorId(delegator);
    if (cli) db.prepare('UPDATE delegators SET cli = ? WHERE id = ?').run(cli, d);
    pairSession(d, tmux);
    const row = db.prepare('SELECT * FROM delegators WHERE id = ?').get(d);
    const pending = db.prepare('SELECT COUNT(*) n FROM events WHERE delegator = ? AND consumed_at IS NULL').get(d).n;
    return { delegator: row, agents: agents({ delegator: d }), pendingEvents: pending, state: stateSummary(d) };
  }

  /** The answer page's view of a question, if the nonce matches. */
  function askForPage(id, nonce) {
    const q = db.prepare('SELECT * FROM asks WHERE id = ?').get(Number(id));
    if (!q || !q.nonce || q.nonce !== nonce) return null;
    return { id: q.id, agent: q.agent, question: q.question, choices: JSON.parse(q.choices), answer: q.answer };
  }


  // ---------- hub ↔ satellite (PRD "Part 2") ----------
  /** Runs `fn` after the current transaction (hub events are applied inside one; mail and placement open their own). */
  const later = (what, fn) => Promise.resolve().then(fn).catch(e => log(`${what}: ${e.message}`));
  const placeSoon = () => later('placement', startAll);

  /**
   * On the hub: an action on an agent that runs on a satellite becomes a command. Open link: waits up to
   * `remoteWaitMs` for the satellite's answer. Offline: stored and delivered when it reconnects.
   */
  async function remote(a, type, body = { agent: a.id }) {
    const { id, sent } = hub.command(a.host, type, body);
    if (!sent) return { queued: true, host: a.host, command: id, note: `host offline: ${a.host} gets it when it reconnects` };
    const r = await hub.result(id, remoteWaitMs);
    if (!r) return { sent: true, host: a.host, command: id, note: `sent to ${a.host}; no answer yet` };
    if (!r.ok) throw new Error(`${a.host}: ${r.error}`);
    return r.result;
  }

  /** pause, unpause, restart, kill, merge: run here, or on the agent's satellite. */
  const onItsHost = (name, local) => async (args, who) => {
    const a = args?.agent ? mustAgent(args.agent) : null;
    if (!a || a.host === 'hub' || !hub) return local(args, who);
    const r = await remote(a, HOST_CMDS[name], { agent: a.id });
    if (name === 'kill' && r?.queued && !ENDED.includes(agentRow(a.id).state)) {
      // Frees the delegator's place now; the satellite stops the worker when it is back.
      update(a.id, { state: 'killed', idle: 0, paused_state: null });
      mail.setStatus(db, a.id, `killed: ${a.title}`.slice(0, STATUS_MAX));
      emit(a.delegator, a.id, 'killed', `${a.id} killed (${a.host} is offline; its worker stops when it reconnects)`);
      placeSoon();
    }
    return r;
  };

  /**
   * On the hub: one event from satellite `name` for its agent `a` (already checked to run there), inside the
   * events transaction. Mirror kinds update the hub's rows; the rest are delegator events, as if local.
   * Its `state` never revives an agent the hub already ended (killed while its host was offline).
   */
  function receive(name, a, kind, text, at, data = null) {
    const json = () => { try { return JSON.parse(text); } catch { throw new Error(`bad ${kind} payload`); } };
    if (kind === 'state') {
      const { status, ...fields } = json();
      if (ENDED.includes(a.state)) delete fields.state;
      const cols = Object.keys(fields).filter(k => MIRROR_FIELDS.includes(k));
      if (cols.length) db.prepare(`UPDATE agents SET ${cols.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...cols.map(k => fields[k] ?? null), now(), a.id);
      if (typeof status === 'string' && status) mail.setStatus(db, a.id, status.slice(0, STATUS_MAX));
      const cur = agentRow(a.id);
      if (cur.state !== 'paused' || isHeld(cur)) yielding.delete(a.id);
      // A place freed up, or a paused worker now holds one a queued agent may need.
      if (('state' in fields && (!ACTIVE.includes(fields.state) || fields.state === 'paused')) || fields.parked || ['queued', 'parked', 'unpark'].includes(fields.paused_state)) placeSoon();
      bus.emit('agents');
      return;
    }
    if (kind === 'test') {
      const t = json();
      if (typeof t.id !== 'string' || !/^t_[0-9a-f]{4,16}$/.test(t.id)) throw new Error('bad test id');
      const mine = db.prepare('SELECT host FROM tests WHERE id = ?').get(t.id);
      if (mine && mine.host !== name) throw new Error(`test ${t.id} belongs to ${mine.host}`);
      const cols = TEST_FIELDS.filter(k => k !== 'id' && k in t);
      const row = { ...t, agent: a.id };
      db.prepare(`INSERT INTO tests (id, host, ${cols.join(', ')}) VALUES (?, ?, ${cols.map(() => '?').join(', ')})
        ON CONFLICT (id) DO UPDATE SET ${cols.map(k => `${k} = excluded.${k}`).join(', ')}`).run(t.id, name, ...cols.map(k => row[k] ?? null));
      if (t.state === 'done') bus.emit(`test:${t.id}`);
      return;
    }
    if (kind === 'ask') {
      const q = json();
      postAsk(a, bounded(q.question, MAIL_MAX, 'Question'), (Array.isArray(q.choices) ? q.choices : []).map(c => bounded(String(c), 80, 'Choice')), { remoteId: Number(q.ask) || null, own: q.own !== false });
      return;
    }
    if (kind === 'notify') {
      const n = json();
      notify({ title: `${String(n.title).slice(0, 120)} (${name})`, body: String(n.body ?? '').slice(0, 600), choices: [], links: null, dashboard: `${publicUrl}/` });
      return;
    }
    if (kind === 'mail') {
      const m = json();
      later(`mail from ${a.id}`, () => sendMail(a.id, String(m.to), String(m.text), { worker: true }));
      return;
    }
    emit(a.delegator, a.id, kind, text, at, data);
    if (kind === 'tests-ready') {
      // The spec tests are on GitHub: the implementer can start on any host.
      const impl = db.prepare("SELECT id FROM agents WHERE depends_on = ? AND state = 'waiting'").get(a.id);
      if (impl) { const tw = agentRow(a.id); update(impl.id, { state: 'queued', start_from: tw.branch, base: tw.base }); placeSoon(); }
    }
  }

  /** On the hub: a command's answer. A spawn the satellite refused fails the agent here. */
  function commandDone(name, c, r) {
    if (c.type === 'park' && !(r?.ok && r.result?.parked)) yielding.delete(c.agent);
    if (c.type !== 'spawn' || r?.ok) return;
    const a = agentRow(c.agent?.id);
    if (!a || a.host !== name || a.state !== 'spawning') return;
    update(a.id, { state: 'failed', report: `spawn on ${name} failed: ${r?.error}`.slice(0, 600) });
    emit(a.delegator, a.id, 'failed', `${a.id} failed to start on ${name}: ${r?.error}`, now(), { cause: 'spawn', host: name, error: String(r?.error ?? '').slice(0, 400) });
    placeSoon();
  }

  /** On a satellite: a command from the hub, through the usual local code paths. */
  async function command(c) {
    const agent = typeof c.agent === 'string' ? c.agent : null;
    switch (c.type) {
      case 'spawn': return accept(c);
      case 'kill': return kill({ agent });
      case 'pause': return pause({ agent });
      case 'park': return { parked: await lifecycle(agent, a => parkPaused(a.id, c.for)).then(async (done) => { await startAll(); return done; }) };
      case 'resume': return unpause({ agent });
      case 'restart': return restart({ agent });
      case 'unstick': return unstick({ agent });
      case 'merge': return merge({ agent });
      case 'allow': return allow({ agent });
      case 'reply': return reply({ agent, text: c.text });
      case 'answer': return answer({ ask: c.ask, text: c.text });
      case 'mail': return { sent: await sendMail(c.from, agent, c.text, { worker: c.worker === true }) };
      case 'test-run': return testRunNow({ id: c.test });
      case 'delegator': copyDelegator(c.delegator); return delegatorSet({ delegator: c.delegator.id, gate: c.delegator.gate, automerge: c.delegator.automerge, nudge: c.delegator.nudge });
      default: throw new Error(`Unknown command ${c.type}`);
    }
  }
  /** The satellite's copy of a hub delegator: inactive (no local CLI uses it), no limit of its own (the hub counts). */
  function copyDelegator(d) {
    db.prepare(`INSERT INTO delegators (id, max_agents, active, created_at, gate, automerge, nudge) VALUES (?, 1000, 0, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET gate = excluded.gate, automerge = excluded.automerge, nudge = excluded.nudge`).run(d.id, now(), d.gate ? 1 : 0, d.automerge ? 1 : 0, d.nudge === false ? 0 : 1);
  }
  /** `spawn` on a satellite: the hub's agent row, with this host's own worker token; started like a local spawn. */
  async function accept({ agent: x, delegator: d }) {
    if (!x?.id || !d?.id) throw new Error('spawn: agent and delegator required');
    if (!githubSlug(x.repo)) throw new Error(`${x.repo} is a local path: local repos run on the hub only`);
    if (!isFamily(x.vendor)) throw new Error(`bad vendor ${x.vendor}`);
    if (!agentRow(x.id)) {
      if (refused(x.vendor)) throw new Error(refusal(x.vendor));
      copyDelegator(d);
      db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, test_writer, state, token, created_at, updated_at, role, depends_on, start_from, effort, gpu, priority)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(x.id, d.id, x.vendor, x.model, x.repo, x.base || '', x.branch, x.brief, x.title, x.test_writer ? 1 : 0,
        token(), now(), now(), x.role || 'impl', x.depends_on ?? null, x.start_from ?? null, x.effort ?? null, x.gpu ? 1 : 0, nextPriority(d.id));
      mail.addIdentity(db, x.id, x.vendor, sanitizeModel(x.model), x.repo);
      synced(x.id);
    }
    await startQueued(d.id);
    return { state: agentRow(x.id).state };
  }

  const handlers = {
    whoami: (a, who) => who,
    hook: (a, who) => hook(who, a),
    report: (a, who) => report(who, a),
    ask: (a, who) => ask(who, a),
    answer, reply, spawn, wait, agents, poll,
    pause: onItsHost('pause', pause), unpause: onItsHost('unpause', unpause), restart: onItsHost('restart', restart), unstick: onItsHost('unstick', unstick), 'stuck.list': () => stuckList(), kill: onItsHost('kill', kill), merge: onItsHost('merge', merge),
    'queue.list': queueList, 'queue.move': queueMove,
    'agent.get': ({ agent }) => { const { token: _t, ...r } = mustAgent(agent); return r; },
    // What the CLI was given → the agent's id now; `renamed`: it was an old one.
    'agent.resolve': ({ agent }) => {
      const { id } = mustAgent(agent);
      const renamed = db.prepare('SELECT old FROM aliases WHERE new = ?').all(id).some(r => r.old === agent || (/^[0-9a-f]{5,}$/.test(agent) && r.old.endsWith(agent)));
      return { id, renamed };
    },
    'attach': ({ agent }) => {
      const a = mustAgent(agent);
      if (isHeld(a) && a.parked) throw new Error(`${a.id} is paused and parked: its container was removed to free its slot. \`hauptling unpause ${a.id}\` brings it back with its session.`);
      if (a.state === 'parked' || (a.state === 'queued' && a.unpark) || (isHeld(a) && (a.paused_state !== 'queued' || a.unpark))) {
        throw new Error(`${a.id} is parked: its container was removed after it reported, to free its slot. \`hauptling restart ${a.id}\` brings it back with its session; mail to it does too.`);
      }
      if (a.host !== 'hub') {
        if (!hub) throw new Error(`${a.id} runs on ${a.host}: run \`hauptling attach ${a.id}\` on that host`);
        return { remote: a.host, online: hub.linked(a.host) }; // the CLI relays it: term.screen / term.keys
      }
      return { argv: host.attachArgv(a.slot, a.id) };
    },
    // `hauptling attach` on the hub for an agent on a satellite (PRD "Part 3"): its screen and keys over the link.
    'term.screen': ({ agent, since = null, sinceHistory = null }) => { const a = onSatellite(agent); return hub.rpc(a.host, 'term.screen', { agent: a.id, since, sinceHistory }); },
    'term.keys': ({ agent, keys }) => { const a = onSatellite(agent); return hub.rpc(a.host, 'term.keys', { agent: a.id, keys: checkKeys(keys) }); },
    'delegator.start': delegatorStart, 'delegator.stats': delegatorStats, 'delegator.end': delegatorEnd,
    // `hauptling delegator run|attach` (src/delegators.mjs): the same launch as the dashboard's "New delegator".
    'delegator.launch': (a) => mustSessions().launch(a), 'delegator.progress': ({ launch }) => mustSessions().progress(launch),
    'delegator.session': async ({ target }) => {
      const s = mustSessions();
      const sid = SESSION_RE.test(String(target)) ? target : db.prepare('SELECT tmux FROM delegators WHERE id = ?').get(String(target))?.tmux;
      const live = sid && await s.find(sid);
      if (!live) throw new Error(sid ? `${target}'s session ${sid} is gone (closed, or the host restarted)` : `${target} is not running under Hauptling: start it with \`hauptling delegator run\``);
      return live;
    }, 'delegator.set': delegatorSet, 'delegator.list': () => db.prepare('SELECT * FROM delegators ORDER BY created_at DESC').all(),
    handoff, resume,
    'mail.send': ({ from, to, text }, who) => sendMail(who.role === 'agent' ? who.agent : from, to, text, { worker: who.role === 'agent' }),
    'mail.check': ({ identity }, who) => mail.take(db, who.role === 'agent' ? who.agent : identity),
    'mail.status': ({ identity, text }, who) => setStatus(who.role === 'agent' ? who.agent : identity, text),
    'mail.peers': ({ all }) => mail.peers(db, all),
    'mail.prune': ({ hours = 12, force = false }) => mail.prune(db, Number(hours), Date.now(), force),
    'test.request': async (a, who) => {
      if (who.role === 'agent') return agentTestRequest(who, a);
      if (a.host) throw new Error('--host is for workers (the merge gate runs host tests itself)');
      if (!a.gpu) return requestTest({ requester: 'user', ...a });
      await checkGpu(null);
      return gpuRequest({ requester: 'user', ...a }, null);
    },
    'test.wait': testWait, 'test.get': testGet, 'test.run': testRunNow, 'test.times': testTimes,
    'test.claim': claim, 'test.report': testReport, 'test.heartbeat': testHeartbeat,
    'usage.report': (a, who) => usageReport(who, a),
    'flow.beat': (a, who) => flowBeat(who, a), 'flow.done': (a, who) => flowDone(who, a),
    'flow.decide': (a, who) => decide(local, a, { agent: flowWorker(who).id }),
    'decision.ask': (a, who) => brokerAsk(local, a, { agent: who.role === 'agent' ? agentRow(who.agent).id : null }),
    'review.submit': (a, who) => { if (who.role !== 'agent') throw new Error('review approve|changes is for reviewer workers'); return reviewSubmit(who, a); },
    'review.show': (a, who) => reviewShow(a, who),
    'review.facts': (a, who) => reviewFactsGet(who, a),
    'flaky.list': flakyList, 'flaky.clear': flakyClear, allow: onItsHost('allow', allow),
    // Self-improvement loop, part A: metrics and lint hits of ended agents.
    'improve.stats': (a) => ({ ...improve.stats(db, { repo: a.repo, role: a.role, since: a.since }), triage: triage.quality(db, { repo: a.repo, role: a.role, since: a.since }) }),
    'improve.show': ({ agent }) => { let id = String(agent); if (!agentRow(id)) { try { id = mail.resolve(db, id) || id; } catch {} } const r = improve.show(db, id); if (!r) throw new Error(`Nothing measured for ${agent} (it hasn't ended, or ended before this was built: \`hauptling improve backfill\`)`); return { ...r, scores: judge.scoresOf(db, id), triage: triage.triageOf(db, id), decisions: triage.decisionsOf(db, id), queue: db.prepare('SELECT reason, outcome, judge FROM judge_queue WHERE agent = ?').get(id) || null }; },
    'improve.backfill': () => improveBackfill(),
    'improve.candidates': (a) => improveCandidates(a),
    'improve.trends': (a) => trends(db, { role: a.role, model: a.model, repo: a.repo, judge: a.judge, days: a.days, hauptlingRepo: judge.settings(db).repo }),
    // Part B: proposals, the judge's settings and its submissions.
    'improve.list': (a) => judge.listProposals(db, { state: a.state }),
    'improve.proposal': ({ proposal }) => judge.showProposal(db, String(proposal)),
    'improve.approve': (a) => improveApprove(a),
    'improve.reject': (a) => improveReject(a),
    'improve.set': (a) => { const r = judge.setSettings(db, a); later('score batches', scoreKick); return r; },
    'improve.settings': () => judge.settings(db),
    'improve.submit': (a, who) => { if (who.role !== 'agent') throw new Error('improve submit is for Score workers'); return improveSubmit(who, a); },
    // Goals (PRD "Software Factory" part 4): the user's verbs, then the planner's and the final reviewer's.
    'goal.start': goalStart, 'goal.list': goalList, 'goal.approve': goalApprove, 'goal.revise': goalRevise, 'goal.adopt': goalAdopt,
    'goal.task': goalTask, 'goal.again': goalAgain, 'goal.release': goalRelease, 'goal.kill': goalKill, 'goal.raise': goalRaise, 'goal.ask': goalAsk, 'goal.spec': goalSpec, 'goal.pause': goalPause, 'goal.set': goalSettings,
    'goal.status': (a, who) => goalStatus(a, who),
    'goal.submit': (a, who) => { if (who.role !== 'agent') throw new Error('goal submit is for a goal\'s planner'); return goalSubmit(who, a); },
    'goal.mail': (a, who) => { if (who.role !== 'agent') throw new Error('goal mail is for a goal\'s planner (you: `hauptling goal ask`)'); return goalMail(who, a); },
    'goal.retry': (a, who) => { if (who.role !== 'agent') throw new Error('goal retry is for a goal\'s planner (you: `hauptling plan retry`)'); return goalRetry(who, a); },
    'goal.detach': (a, who) => { if (who.role !== 'agent') throw new Error('goal detach is for a goal\'s planner (you: `hauptling plan detach`)'); return goalDetach(who, a); },
    'goal.cancelTask': (a, who) => { if (who.role !== 'agent') throw new Error('goal cancel-task is for a goal\'s planner'); return goalCancelTask(who, a); },
    'goal.verdict': (a, who) => { if (who.role !== 'agent') throw new Error('goal verdict is for a goal\'s final reviewer'); return goalVerdict(who, a); },
    'goal.mapScript': (a, who) => { if (who.role !== 'agent') throw new Error('goal map-script is for a goal\'s planner (you: `hauptling plan map-script`)'); return mapScript({ ...a, plan: plannerTask(who, a.task).g.plan }); },
    'plan.submit': planSubmit, 'plan.show': planShow, 'plan.retry': planRetry, 'plan.detach': planDetach, 'plan.cancel': planCancel, 'plan.mapScript': mapScript,
    'usage.host': ({ vendor, payload, session }) => {
      if (!isFamily(vendor)) throw new Error(`Vendor must be claude, codex or agy, got "${vendor}"`);
      const u = recordHostUsage(vendor, normalizeUsage(vendor, scrub(payload)));
      // agy has no trigger until its context size can be read (PRD "Leaner long sessions", part C).
      if (session && vendor !== 'agy') contextReading(session, u.context_pct);
      return { text: statusText(u) };
    },
    'usage.refresh': () => refreshAllUsage(),
    // `hauptling login` runs in the user's terminal: it says so, so no refresh touches that sign-in meanwhile.
    'signin.begin': ({ slot, vendor }) => { const release = holdSignin(slot, vendor); kvSet(db, `signin:${signinOf(slot, vendor)}:${vendor}`, now()); release(); return { ok: true }; },
    'signin.out': signOut,
    'signin.count': signinCount,
    'signin.end': ({ slot, vendor }) => { kvDel(db, `signin:${signinOf(slot, vendor)}:${vendor}`); return { ok: true }; },
    'dashboard.token': ({ rotate = false }) => ({ token: dashToken(db, { rotate }), url: publicUrl }),
    'gpu.pause': gpuPause, 'gpu.resume': gpuResume, 'gpu.status': gpuStatus, 'test.scale': testScale,
    'models.prefer': ({ value }) => (value ? savePrefer(value) : preferOf(models())),
    'vendor.enable': vendorEnable,
    'slots.get': () => slots(),
    // `src/update.mjs`, just before it restarts the broker (the events are stored, so they outlive it).
    'update.announce': ({ from, to }) => {
      const active = db.prepare('SELECT id FROM delegators WHERE active = 1').all();
      for (const d of active) emit(d.id, null, 'updated', `${from} → ${to}`);
      return { delegators: active.length };
    },
    'slots.set': ({ slots: s }) => { kvSet(db, 'slots', JSON.stringify(s)); return s; },
    'hub.token': () => mustHub().issueToken(),
    'satellite.list': () => mustHub().list(),
    'satellite.revoke': (a) => mustHub().revoke(a),
  };
  const mustHub = () => { if (!hub) throw new Error('This broker has no hub'); return hub; };
  const onSatellite = (id) => {
    const a = mustAgent(id);
    if (a.host === 'hub' || !hub) throw new Error(`${a.id} runs on this host: \`hauptling attach ${a.id}\` uses tmux directly`);
    return a;
  };

  async function call(name, args = {}, who = { role: 'admin' }) {
    if (who.role === 'satellite' && !SATELLITE_CALLS.has(name)) throw new Error(`${name} is not allowed for satellite ${who.host}`);
    const fn = handlers[name];
    if (!fn) throw new Error(`Unknown call ${name}`);
    if (who.role === 'agent' && !AGENT_CALLS.has(name)) throw new Error(`${name} is not allowed for workers`);
    if (who.role === 'runner' && !RUNNER_CALLS.has(name)) throw new Error(`${name} is not allowed for the test runner`);
    if (who.role === 'agent' && PROOF_CALLS.has(name)) await proofOfLife(who.agent);
    if (who.role === 'agent' && ['report', 'ask', 'test.request', 'review.submit', 'improve.submit'].includes(name)) {
      try {
        const r = await lifecycle(who.agent, a => {
          if (!PAUSABLE.includes(a.state)) throw new Error(`Agent is ${a.state}`);
          return fn(args, who);
        });
        callOk(who.agent, name);
        return r;
      } catch (e) {
        callFailed(who.agent, name, String(e.message).slice(0, 400));
        throw e;
      }
    }
    return fn(args, who);
  }

  /** Token → caller. `hostHeader`: X-Hauptling-Host, which a satellite key must match. */
  function authenticate(tok, adminToken, hostHeader) {
    if (tok && tok === adminToken) return { role: 'admin' };
    if (tok && tok === runnerToken) return { role: 'runner' };
    const a = tok && db.prepare('SELECT id, state FROM agents WHERE token = ?').get(tok);
    if (a && !ENDED.includes(a.state)) return { role: 'agent', agent: a.id };
    return hub?.authenticate(tok, hostHeader) || null;
  }

  hub?.bind({ receive, onState: placeSoon, onResult: commandDone });
  if (satellite) syncTests();

  return { call, authenticate, emit, goalPanel: () => db.prepare("SELECT id FROM goals WHERE state NOT IN ('done', 'killed') OR COALESCE(done_at, updated_at) >= ? ORDER BY created_at DESC LIMIT 30").all(new Date(Date.now() - 7 * 86400e3).toISOString()).map(x => goalStatus({ goal: x.id })), planPanel, vendorOff, keyOut, reconcile, ceiling, command, startAll, syncTests, freeSlots, headroomNote, blockerNote, planWaits, mapPanel, spend, testProgress, testScale, testWaits, repoCosts, hostCounts, gpuSample, poll, watch, watchTests, startQueued, bus, askForPage, answer, pump, recover, gpuReady, refreshUsage, refreshAllUsage, lastRefresh, holdSignin, recordUsage, budgetState, billingFor, rotateDue, rotateWorker, localWatch, escalate, matchProposals, reportMergeLabels };
}
