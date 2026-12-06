import { EventEmitter } from 'node:events';
import { hostname } from 'node:os';
import { kvDel, kvGet, kvSet, kvCleanAgent, kvRenameAgent, tx } from './db.mjs';
import { recordMessageSize, messageSizeStats, setMessageFlags } from './message-sizes.mjs';
import * as A from './agents.mjs';
import { createRoleTracker, endpointLoadOn, ROLE_PINS } from './host-roles.mjs';
import { deriveTaskActivity } from './task-activity.mjs';
import { changeRange, createClone, hostAdapter, isReportCode, repoAdapter } from './clone.mjs';
import { baseFailureNote, createLanding, mergeTargets } from './landing.mjs';
import { createTestQueue } from './test-queue.mjs';
import { REPO_CHECK, repoCheckTimeout } from './repo-check.mjs';
import { createAgents } from './agents.mjs';
import * as mail from './mail.mjs';
import * as codegraph from './codegraph.mjs';
import { checkTier, clampVendorTier, disabledMessage, effortFor, effortRank, enabledVendors, findModel, followUpEffort, hasVendorPrefer, isDisabled, launchArgv, loadModels, localFits, localUsable, maxTier, pick, preferOf, setPrefer, setVendorEnabled, setVendorPrefer, shortModel, shownEffort, tierName, vendorPreferOf, vendorsAfter } from './models.mjs';
import { canInject } from './vendors.mjs';
import { validateEgress } from './egress.mjs';
import { readScreen, screenHash, QUIET_BUDGETS } from './screens.mjs';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DIGEST_MAX, parseLedger } from './flow.mjs';
import { normalizeUsage, scrub, spendLine, reportSpendLine, spendMark, statusText, windowSnapshot, accumulate, outOfCredit, signedOut, reportedCost, poolOf, windowPool, windowLabel, poolLabel, THIRD_PARTY } from './usage.mjs';
import { detectAgyPlan, difficultyTier, findUnusedHeadroom, formatCountdown, formatResetWait, formatScores, formatUseIt, hardListOf, modelForVendor, neededTier, rankVendors, reserveFor, resetClock as clock, scorePool } from './balance.mjs';
import { parseProbe, shortError } from './usage-refresh.mjs';
import { dashToken } from './dashboard.mjs';
import { checkKeys } from './terminal.mjs';
import { isTest, mainRedNote, mainRunOutcome } from './affected.mjs';
import { SESSION_RE } from './delegators.mjs';
import { WORKER_MIN_CTX, withLocalVendor, workerLocalEnv } from './local.mjs';
import { localRelevantContext } from './pi/brief-context.mjs';
import { MAIL_MAX, STATUS_MAX, bounded, boundedTrim, githubSlug, hex, isFamily, isWorkerVendor, now, parseSince, sanitizeModel, testTiming, token, wslPath } from './util.mjs';
import * as keyStore from './keys.mjs';
import { createReconciler, startLimit } from './reconcile.mjs';
import { DONE_WORDS, classifyFailure, ruleFor } from './rules.mjs';
import * as bd from './broker-decisions.mjs';
import * as wf from './wake.mjs';
import * as goals from './goals.mjs';
import * as improve from './improve.mjs';
import { localStatsSummary, localTaskStats } from './local-stats.mjs';
import * as judge from './judge.mjs';
import * as triage from './triage.mjs';
import * as candidates from './candidates.mjs';
import { decide } from './decide.mjs';
import { brokerAsk, calibrate, labelDecision } from './decisions.mjs';
import { failureDigest, failureText } from './digest.mjs';
import { safeJsonStringify } from './event-data.mjs';
import { buildRebaseBrief, resolveConflictText } from './rebasebrief.mjs';
import { trends } from './trends.mjs';
import { BATCH_RULES, DIFF_CAP, REVIEW_SEVERITIES, diffBlock } from './reviewbrief.mjs';
import { staticSettings } from './settings.mjs';
import { DECISIONS_NOTE, FIX_FRESH_PREAMBLE, chooseWakeMode, compactFocus, compactInTmux, fixBrief, normalizeDecisions, prBody, wakeData, wakeText } from './fixround.mjs';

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

const START_PROMPT = 'Read your brief at .hauptling/brief.md and carry it out.';
const RESTART_PREAMBLE = 'You were restarted; continue from the current state of the branch and working tree.';
const RESUME_PROMPT = 'Continue the task from the current state of the branch and working tree.';
/** Kept out of git with the rest of .hauptling/ (CLONE_EXCLUDES); written by a worker before a context rotation. */
export const PROGRESS_NOTE = '.hauptling/progress.md';
const ROTATE_PREAMBLE = `You were restarted fresh to keep your context small. First read ${PROGRESS_NOTE}, your own note from before the restart, then continue from it and the current state of the branch and working tree.`;
/** Event kinds of an agent lost (its state one of TASK_LOST). */
const UNPARK_PREAMBLE = 'You were parked after your report (your container was removed to free its slot) and are back because you are needed again; continue from the current state of the branch and working tree.';
const UNPAUSE_PREAMBLE = 'You were paused mid-task, and your container was removed to free its slot; you are unpaused now. Check your working tree for unfinished work (an interrupted command or edit) and continue. If you were waiting for an answer to a question, keep waiting: end your turn.';
const UNPARK_PROMPT = 'You were parked after your report and are back because new mail arrived for you (it comes with this message). Continue from the current state of the branch and working tree.';
const QUOTA_PARK = 'usage limit: ';
/** Screen prompt kinds that wait on the user or a reset and park the worker once uncleared (PRD "Blocked workers give up their place"). */
const PARKABLE_PROMPTS = new Set([
  'limit',
  'login',
  'permission',
  'trust',
]);
/** Paths added to every clone's .git/info/exclude: Hauptling's own files and caches tools write into the clone. */
// node_modules/: prepare installs dependencies into the clone (vendors.mjs installDeps); a repo that doesn't ignore it must not get it committed.
export const CLONE_EXCLUDES = ['.hauptling/', '.pnpm-store/', 'node_modules/'];
const AGENT_CALLS = new Set([
  'ask',
  'decision.ask',
  'flow.beat',
  'flow.decide',
  'flow.done',
  'goal.cancelTask',
  'goal.detach',
  'goal.mail',
  'goal.mapScript',
  'goal.retry',
  'goal.status',
  'goal.submit',
  'goal.verdict',
  'hook',
  'improve.submit',
  'mail.check',
  'mail.peers',
  'mail.send',
  'mail.status',
  'report',
  'review.facts',
  'review.fixup',
  'review.show',
  'review.submit',
  'test.get',
  'test.request',
  'test.wait',
  'usage.report',
  'whoami',
]);
/** Worker calls eligible as proof of life once the CLI is up (PRD "Starts never stay stuck"). */
const PROOF_CALLS = new Set([
  'ask',
  'goal.submit',
  'goal.verdict',
  'hook',
  'improve.submit',
  'mail.check',
  'mail.send',
  'report',
  'review.fixup',
  'review.submit',
  'test.request',
  'usage.report',
]);
const CLI_LAUNCHED = new Set(['sending brief', 'resuming session']);
const launchingCli = (step) => step?.startsWith('launching ');
/** Steps reached only after the container ran `prepare`: continuing such a start only needs its CLI started. */
const preparedStep = (step) => step === 'preparing CodeGraph' || launchingCli(step) || CLI_LAUNCHED.has(step);
/** Why a worker recorded as working has no CLI at all (`host.cliState`). */
const NO_CLI = { missing: 'no container', stopped: 'container not running', none: 'no tmux session' };
/** Hook events that only mean "a tool ran": the heartbeat, written at most once per HEARTBEAT_MS (PRD "No stuck agents, part 2"). */
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);
const HEARTBEAT_MS = 10e3;
const NUDGE_TEXT = 'You went idle without reporting. Run `hauptling report "<what you did>"`, or `hauptling ask "<question>" --choice …` if you are blocked.';
const PLAN_NUDGE_TEXT = 'You went idle without submitting your plan. Run `hauptling goal submit .hauptling/plan.json` (problems come back at once), write .hauptling/notes.md, then end your turn.';
const VERIFY_NUDGE_TEXT = 'You went idle without a verdict. Write .hauptling/verdict.json and run `hauptling goal verdict --file .hauptling/verdict.json`.';
const REVIEW_NUDGE_TEXT = 'You went idle without a verdict. Run `hauptling review approve --summary "<why>"` or `hauptling review changes --file <findings.json> --summary "<why>"`.';
const API_ERROR_TEXT = 'your last model call failed; continue where you left off';
/** Read-only tools that don't change the working tree. */
const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
/** Consecutive single-read turns before a PostToolUse nudge. */
const SERIAL_READS_NUDGE = 4;
/** When an adversarial review runs, per delegator (PRD "Software Factory", part 1). */
export const REVIEW_ORDERS = ['after-gate', 'parallel', 'before-gate'];
/** A worker's report status (PRD "Software Factory" part 3): done gates and merges; partial opens a PR only; question pushes nothing. */
export const REPORT_STATUSES = ['done', 'partial', 'question'];
const REPORT_LIST_MAX = 10;
/** Findings per verdict (PRD "Concise agent-to-agent text"): at most 8, each text ≤ 200 characters; a `still` entry's note ≤ 100. */
const FINDINGS_MAX = 8;
const FINDING_TEXT_MAX = 200;
/** The findings limits as briefs state them (round 1 and later rounds): the validator's own numbers, so they cannot drift. */
export const FINDINGS_LIMITS = `Each new finding requires severity ${REVIEW_SEVERITIES.join(' or ')}. Submit at most ${FINDINGS_MAX} findings, each with text ≤${FINDING_TEXT_MAX} characters.`;
const STILL_NOTE_MAX = 100;
/** One finding as text: `**blocking** (still open from #2, matched by kev) file:line: text. Now: note`. */
function findingLine(f) {
  return `**${f.severity}**${f.still ? ` (still open from #${f.still}${f.matchedBy ? ', matched by kev' : ''})` : ''}${f.file ? ` \`${f.file}${f.line ? `:${f.line}` : ''}\`` : ''}: ${f.text}${f.note ? ` Now: ${f.note}` : ''}`;
}
const RUNNER_CALLS = new Set(['test.claim', 'test.report', 'test.heartbeat']);
/** What a satellite key may call on /api: nothing. It reports through /hub/state and /hub/events (ordered, exactly once). */
const SATELLITE_CALLS = new Set();
/** Agent columns a satellite mirrors to the hub (`state` events), plus its status line. */
const MIRROR_FIELDS = ['state', 'unpark', 'slot', 'dir', 'idle', 'sha', 'report', 'pr_url', 'pr_number', 'gate', 'base', 'usage', 'billing', 'usage_start', 'container', 'paused_at', 'start_from', 'ci_note', 'step', 'step_at', 'step_error', 'last_activity_at', 'stuck', 'flow', 'report_status', 'followups', 'questions', 'protected', 'blocked'];
/** What a satellite's spawn command carries of the hub's agent row. */
const SPAWN_FIELDS = ['id', 'delegator', 'vendor', 'model', 'repo', 'base', 'branch', 'brief', 'title', 'test_writer', 'role', 'depends_on', 'start_from', 'effort', 'gpu'];
/** Mirrored columns whose change may free a place, or make a paused worker hold one. */
const PLACE_FIELDS = ['state', 'container', 'paused_at'];
const HOST_CMDS = { pause: 'pause', unpause: 'resume', restart: 'restart', kill: 'kill', merge: 'merge', unstick: 'unstick', allow: 'allow' };

/** Event kinds that need no action from the delegator: they don't end its `wait` (PRD "Leaner long sessions"). */
const QUIET_KINDS = new Set([
  'checks-weak',
  'escalated',
  'failure-digest',
  'flaky',
  'gate-cpu-passed',
  'gate-failed',
  'held',
  'host-paused',
  'host-resumed',
  'host-role',
  'backlog-spawn',
  'killed',
  'map-leftovers',
  'map-started',
  'mcp-missing',
  'merge-failed',
  'merged-unread',
  'parked',
  'paused',
  'partial-merged',
  'plan-cancelled',
  'plan-started',
  'proposal',
  'rebased',
  'rebase-requested',
  'renamed',
  'resumed',
  'restarted',
  'restack-conflict',
  'restacked',
  'review-approved',
  'review-changes',
  'review-fixup',
  'review-handoff',
  'review-replaced',
  'review-requested',
  'review-stuck-merged',
  'review-turns',
  'scored',
  'test-rounds',
  'unparked',
  'updated',
  'woken',
]);
/** By kind and text, so an event from a satellite is judged the same way; `gate-passed` is quiet only when the PR merged by itself. */
export const isQuietEvent = (kind, text) => (QUIET_KINDS.has(kind) && !(kind === 'escalated' && String(text).includes(ESCALATE_FAILED))) || (kind === 'gate-passed' && /; PR \S* ?merged$/.test(String(text)));
/** Quiet events are delivered after this long at the latest. */
export const QUIET_HOLD_MS = 30 * 60e3;
const HANDOFF_PCT = 85;
/** A local (pi) worker is escalated past `localTurns` (settings) turns in a round, or after its gate failed this many rounds (distinct heads), or it was lost (`[exited]`) this often. */
const LOCAL_GATE_ROUNDS = 3;
const LOCAL_LOST = 2;
/** ...or once its endpoint was down or paused this long; past the proxy's queue wait it is parked meanwhile. */
const LOCAL_DOWN_MS = 30 * 60e3;
const LOCAL_OVERFLOW_MS = 15 * 60e3;
/**
 * The mail a worker gets when its gate job fails. The rule that stops an unchanged head being reported again
 * comes last and is never cut: the head (`summary`) shrinks to fit MAIL_MAX.
 * @param {{kind: string, job: string, sha: string, summary: string}} f
 */
export function gateFailureMail({ kind, job, sha, summary }) {
  const head = `${kind[0].toUpperCase()}${kind.slice(1)} test job ${job} on ${sha.slice(0, 8)} ${summary}`;
  const tail = `. \`hauptling test get ${job}\` for details. Fix, commit, then report again. Calling a failure pre-existing needs a base-SHA run of it, recorded in your report; if you can't, report --status partial.`;
  return head.slice(0, Math.max(0, MAIL_MAX - tail.length)) + tail;
}

/** The text of an `[escalated]` event whose respawn failed: that one wakes the delegator. */
const ESCALATE_FAILED = 'could not be escalated';
/** How a PR reviewer's brief ends (PRD "Lean review rounds"). */
const REVIEW_ENDING = `- Then end your turn. If the worker reports again, you are started again in a fresh session with a new brief.
- Blocked on a decision only the user can make? \`hauptling ask "question" --choice "A" --choice "B"\`, then end your turn.`;
/** Every tool result stays in a reviewer's context for the rest of its session. */
const DIFF_RULES = `Keep your context small:
- Start with \`git diff --stat\` of the range, then read the diff one file at a time (\`git diff <range> -- <file>\`).
- Read files by line range (\`sed -n\`, or \`rg -n\` with a path), never a large file whole. No repo-wide greps without a path.`;
/** How long a reviewer's start waits for its review facts before going without them. */
export const FACTS_WAIT_MS = 120e3;
/** How long a Score worker's start may spend on local summaries of its batch (PRD "Local models"). */
export const SUMMARY_BATCH_MS = 4 * 60e3;
/** The pane must stay unchanged this long after the handoff before the CLI is restarted. */
export const ROTATE_QUIET_MS = 20e3;
const ROTATE_CHECK_MS = 5e3;
/** Usage refresh: one per this long, and how long each vendor's CLI gets. */
const REFRESH_GAP_MS = 30e3;
const REFRESH_TIMEOUT_MS = 45e3;
const WORKER_RULES = readFileSync(new URL('../prompts/worker-rules.md', import.meta.url), 'utf8').trim();
const ACCEPTANCE_TEST_RULE = 'Add and run a new acceptance test as each changed behaviour path lands. Assertion edits alone do not count.';

/**
 * Ordered event reactor pipeline: registered reactors `{ name, fn }` run in registration order on an event object `ev`
 * and may mutate it (`line`, `quiet`, `data`, `ruled`, `id`, …) or set `ev.stop = true` to short-circuit.
 */
export function createEmitter() {
  const list = [];
  function run(ev) {
    for (const r of list) {
      r.fn(ev);
      if (ev.stop) return null;
    }
    return ev.ruled ?? null;
  }
  run.react = (name, fn) => { list.push({ name, fn }); };
  run.reactors = () => list.map(r => r.name);
  return run;
}

/** Wait after Escape on a dismissable notice. */
const NOTICE_MS = 300;

export function createCore({ db, host, github, notify = () => false, models: baseModels = loadModels, savePrefer = setPrefer, saveVendorPreference = setVendorPrefer, saveVendor = setVendorEnabled, keys = keyStore, workerUrl, publicUrl = workerUrl, runnerToken, hub = null, satellite = null, sessions = null, local = null, hostStats = null, clone: cloneOpt = null, repoClone: repoCloneOpt = null, settings = staticSettings(), remoteWaitMs = 30e3, log = () => {}, stallMinutes = Number(process.env.HAUPTLING_STALL_MINUTES || 10), idleMinutes = Number(process.env.HAUPTLING_IDLE_MINUTES || 15), parkMinutes = 2, parkDelayMs = 3000, scoreCloseMs = 3000, compactTimeoutMs = 120e3, compactPollMs = 2000, compactReadyMs = 3000, judgeRand = Math.random }) {
  const json = (text, fallback) => { try { return JSON.parse(text ?? 'null') ?? fallback; } catch { return fallback; } };
  const later = (what, fn) => Promise.resolve().then(fn).catch(e => log(`${what}: ${e.message}`));
  const changing = new Set();
  const advancingReports = new Map();
  /** Workers currently compacting before fix-round delivery: id → { sentAt, stoppedAt, sessionStartedAt }. */
  const compacting = new Map();
  /** Workers with a detached over-threshold fix wake in flight (compacting or restarting fresh). */
  const fixWaking = new Set();
  const mailTyping = new Set();
  /** Validated config.json values (src/settings.mjs): read as they are, never checked here. */
  const cfg = () => settings.get();
  /** Starts (launch, unpark, recovery) running in this broker process: the watchdog and `restart` tell them from stale rows. */
  const launching = new Set();
  /** Paused agents on satellites asked to park, until their state comes back. */
  const yielding = new Set();
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const agentRow = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const { getKey, getBudget, getUpTo, periodStart, periodEnd, STOP_AT } = keys;
  /** models.json plus the `local` worker vendor: the local endpoints' models (PRD "Local models" phase 2). */
  let dashboardModelCache = null;
  let dashboardRankCache = null;
  const models = () => dashboardModelCache || withLocalVendor(baseModels(), local?.discovered?.() ?? null);
  /** Runs synchronous dashboard derivations against one consistent model/discovery view. */
  function dashboardSnapshot(fn) {
    const previous = dashboardModelCache, previousRanks = dashboardRankCache;
    const run = () => {
      dashboardModelCache = withLocalVendor(baseModels(), local?.discovered?.() ?? null);
      dashboardRankCache = new Map();
      try { return fn(); } finally { dashboardModelCache = previous; dashboardRankCache = previousRanks; }
    };
    return local?.withSnapshot ? local.withSnapshot(run) : run();
  }
  /** vendor → slots signed in to its plan, for keys with a ceiling (read before placing; unknown = all). */
  const planSlots = new Map();
  const mustAgent = (id) => { const a = agentRow(id) || agentRow(mail.resolve(db, id)); if (!a) throw new Error(`No agent ${id}`); return a; };
  /** The agents rows (src/agents.mjs): transitions go through its verbs, other columns through `update`. */
  const agents = createAgents({ db, changed: (id) => synced(id), log });
  const update = (id, fields) => agents.update(id, fields);
  // A plan task merged or was lost: what builds on it moves on or is held (PRD "Software Factory" part 2).
  agents.react('plan', (a) => A.merged(a) || A.lost(a), (r) => (r.plan && r.role === 'impl' ? planChanged(r.plan, r.id, r) : null));
  // Self-improvement loop: an agent that ended is measured (its transcript kept first, if cleanup hasn't yet).
  agents.react('measure', A.settled, (r) => measureAgent(r.id));
  agents.react('improve', A.settled, (r) => improveEnded(r.id, r.state));
  /** The step a starting agent is at (PRD "Start progress"); ignored once it is no longer starting. */
  const step = (id, text) => {
    const a = agentRow(id);
    if (!A.starting(a)) return;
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
  const mirrored = new Map(); // agent id → last values sent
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
    // Lifecycle, container and pause go together: the hub reads a state without them as an older satellite's.
    if (PLACE_FIELDS.some(k => k in diff)) for (const k of PLACE_FIELDS) diff[k] = cur[k];
    mirrored.set(id, cur);
    satellite.queue(id, 'state', JSON.stringify(diff));
  }
  const slots = () => JSON.parse(kvGet(db, 'slots') || '["hl-w1","hl-w2","hl-w3"]');

  /**
   * An event for the delegator: its prose line, and `data`, its typed fields (PRD "Software Factory" part 3). Runs
   * registered reactors in exact order (satellite → failure-fallback → quiet-reports-merges → local → map-leftovers → rules → toast → insert
   * → bus → goal). Returns the rule that took it (its action runs shortly after), or null.
   */
  const eventPipe = createEmitter();
  eventPipe.react('satellite', (ev) => {
    if (!satellite || !ev.agent) return; // the hub's delegator waits for it (and runs its rules)
    satellite.queue(ev.agent, ev.kind, ev.text.slice(0, 600), ev.at, ev.data);
    log(`event ${ev.kind} ${ev.agent} (to hub): ${ev.text}`);
    ev.stop = true;
  });
  eventPipe.react('failure-fallback', (ev) => {
    // An unclassified failure waits for the decision model when its class question is calibrated (PRD "Decision models").
    if (ev.kind === 'failed' && ev.agent && failureFallback(ev.delegator, ev.agent, ev.kind, ev.text, ev.at, ev.data)) {
      ev.stop = true;
      return;
    }
    if (ev.data?.classBy === 'decision') ev.line = `${ev.line.slice(0, 500)} (class ${ev.data.class}: decision model)`;
  });
  eventPipe.react('quiet-reports-merges', (ev) => {
    if (ev.kind === 'report') ev.quiet = ev.data?.status !== 'partial';
    if (ev.kind === 'merged') {
      ev.quiet = Boolean(db.prepare("SELECT 1 FROM agents WHERE delegator = ? AND id != ? AND state NOT IN ('merged', 'killed', 'closed', 'handed-off', 'failed', 'exited') LIMIT 1")
        .get(ev.delegator, ev.agent));
      if (!ev.quiet) ev.data = { ...ev.data, wake: true };
    }
  });
  eventPipe.react('local', (ev) => {
    // Local failures follow the escalation policy before the general failure rules.
    const escalation = ev.agent ? localTrigger(agentRow(ev.agent), ev.kind, ev.text, ev.data) : null;
    if (!escalation) return;
    ev.escalation = escalation;
    ev.data = { ...ev.data, noRule: true, escalate: escalation };
    ev.line = `${ev.line.slice(0, 480)} → escalating local worker (${escalation})`;
    ev.quiet = true;
    later(`escalate ${ev.agent}`, () => escalate(ev.agent, escalation));
  });
  eventPipe.react('map-leftovers', (ev) => {
    // A leftovers follow-up lost (map tasks, part 5): the rules spawn it again once; lost twice, this event wakes.
    let lost = ev.agent && A.lostKind(ev.kind) && !ev.data?.noRule ? followupOf(ev.agent) : null;
    if (lost && planRow(lost.plan)?.state !== 'active') lost = null; // a cancelled plan: just lost
    if (!lost) return;
    ev.lostFollowup = lost;
    ev.data = { ...ev.data, leftovers: true, followupGen: lost.gen };
  });
  eventPipe.react('rules', (ev) => {
    // A kill is the user's word: what follows it (a start that failed because its container was stopped) is quiet and ruled by nothing.
    if (ev.agent && !ev.data?.noRule && killedFor(ev.agent, ev.kind)) { ev.rule = null; if (A.failedOrExitedKind(ev.kind) || ev.kind === 'stuck') ev.quiet = true; return; }
    const r = ev.agent ? takeRule(ev.delegator, ev.agent, ev.kind, ev.data) : null;
    ev.rule = r;
    if (ev.lostFollowup && !r) {
      ev.line = `${ev.line.slice(0, 380)} (the follow-up for the leftovers of ${ev.lostFollowup.task}, lost ${ev.lostFollowup.gen > 1 ? 'twice' : 'with the rules off'}: \`hauptling plan retry ${ev.lostFollowup.plan} ${ev.lostFollowup.task}\` spawns it again)`;
      ev.quiet = false;
    }
    if (!r || r.action === 'wake') return;
    ev.line = `${ev.line.slice(0, 540)} → ${DONE_WORDS[r.action]} (rules)`;
    ev.quiet = true;
    ev.data = { ...ev.data, rule: r.rule };
    ev.ruled = r;
    runRule(ev.delegator, ev.agent, ev.kind, ev.text, ev.data, r);
  });
  eventPipe.react('toast', (ev) => {
    if (ev.rule?.action === 'wake') toast(ev.agent, { title: `${ev.agent}: ${ev.kind}`, body: ev.line.slice(0, 300), choices: [], links: null, dashboard: `${publicUrl}/` });
  });
  // ---------- wake filter (PRD "Decision models for agent-to-agent traffic", item 1) ----------
  /** The delegators' commands, for the wake labels: {at (ms), text}, kept for the last WAKE_LABEL_MS. */
  const wakeTouches = [];
  function noteTouch(name, args) {
    const at = Date.now();
    wakeTouches.push({ at, text: `${name} ${JSON.stringify(args ?? {})}` });
    while (wakeTouches.length && wakeTouches[0].at < at - wf.WAKE_LABEL_MS - 60e3) wakeTouches.shift();
  }
  /** The question for a waking event, asked of the local model with its state; the answer or null (never throws). */
  const askWake = (ev, q) => brokerDecide({ state: wf.wakeState({ kind: ev.kind, agent: ev.agent, text: ev.text }), questions: { [q]: q }, subject: ev.agent, agent: ev.agent, timeoutMs: wf.WAKE_TIMEOUT_MS }).then(r => r?.[q] ?? null);
  /** Asked kinds of a worker: advisory (logged only) until the question is calibrated, then held as quiet when the answer says no. */
  eventPipe.react('wake', (ev) => {
    const q = wf.askedQuestion(ev.kind);
    if (ev.data?.wakeAsked) { ev.quiet = Boolean(ev.data.wakeQuiet); ev.wakeCall = ev.data.wakeCall ?? null; return; } // the calibrated answer came back
    if (!q || !ev.agent || ev.quiet || ev.data?.wake || ev.escalation || ev.lostFollowup || (ev.rule && ev.rule.action !== 'wake') || typeof local?.decide !== 'function' || satellite) return;
    if (!bd.calibrated(db, q)) { ev.wakeAsk = q; return; } // advisory: sent as it is, asked after the insert
    ev.stop = true; // calibrated: the event waits for the answer (at most WAKE_TIMEOUT_MS), then goes on
    later(`wake ${ev.agent}`, async () => {
      const a = await askWake(ev, q);
      emit(ev.delegator, ev.agent, ev.kind, ev.text, ev.at, { ...ev.data, wakeAsked: true, wakeQuiet: wf.quietByAnswer(a), wakeCall: a?.id ?? null });
    });
  });
  eventPipe.react('insert', (ev) => {
    if (ev.delegator === judge.DELEGATOR) ev.quiet = true; // the self-improvement loop's workers: for the dashboard, no CLI to wake
    const ins = db.prepare('INSERT INTO events (delegator, agent, kind, text, at, quiet, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ev.delegator, ev.agent, ev.kind, ev.line.slice(0, ev.kind === 'failure-digest' ? 1200 : 600), ev.at, ev.quiet ? 1 : 0, safeJsonStringify(ev.data));
    ev.id = Number(ins.lastInsertRowid);
  });
  eventPipe.react('wake-log', (ev) => {
    // The call's id is kept per event, so the label of the read event finds it (kv wake-call:<event>).
    if (ev.wakeCall) kvSet(db, `wake-call:${ev.id}`, String(ev.wakeCall));
    if (!ev.wakeAsk || ev.id == null) return;
    later(`wake ${ev.agent}`, async () => {
      const a = await askWake(ev, ev.wakeAsk);
      if (a?.id) kvSet(db, `wake-call:${ev.id}`, String(a.id));
    });
  });
  eventPipe.react('bus', (ev) => {
    if (!ev.quiet) bus.emit(`ev:${ev.delegator}`);
    log(`event ${ev.kind} ${ev.agent || ''}: ${ev.line}`);
  });
  eventPipe.react('goal', (ev) => {
    // A goal's events go to its engine (PRD "Software Factory" part 4), after the rules engine.
    goalEngine.onEvent({ delegator: ev.delegator, id: ev.id, agent: ev.agent, kind: ev.kind, text: ev.text, data: ev.data, handled: Boolean(ev.ruled) || Boolean(ev.escalation) });
  });
  function emit(delegator, agent, kind, text, at = now(), data = null) {
    return eventPipe({
      delegator, agent, kind, text: String(text), at, data,
      quiet: (isQuietEvent(kind, text) || kind === 'report' && data?.status !== 'partial') && !data?.wake,
      line: String(text),
      rule: null, ruled: null, escalation: null, lostFollowup: null, id: null, stop: false,
    });
  }
  emit.react = eventPipe.react;
  emit.reactors = eventPipe.reactors;

  // ---------- rules engine (PRD "Software Factory" part 3) ----------
  /** The delegator's rules setting (on unless turned off). */
  const rulesOn = (delegator) => delegatorRow(delegator)?.rules !== 0;
  /** How often each rule fired for an agent: kv `rules:<id>` = JSON {key: n}. */
  const ruleCounts = (id) => { try { return JSON.parse(kvGet(db, `rules:${id}`) || '{}'); } catch { return {}; } };
  const killing = new Set();
  /**
   * An agent a rule must leave alone: ended, or with a kill in flight (a `kill` command to its satellite not yet
   * acknowledged: its `[failed]` can reach the hub before the kill's result and mirrored state). The `killed`/`closed`
   * events keep their leftovers follow-up (PRD "map leftovers").
   */
  function killedFor(agent, kind) {
    if (kind === 'killed' || kind === 'closed') return false;
    if (killing.has(agent)) return true;
    const a = agentRow(agent);
    if (!a) return false;
    if (A.ended(a) && !A.merged(a)) return true; // a merged agent still gets its merge/gate events
    if (!a.host || a.host === 'hub') return false;
    return db.prepare(`SELECT body FROM commands WHERE host = ? AND type = 'kill' AND acked_at IS NULL`).all(a.host)
      .some(c => { try { const b = JSON.parse(c.body); return (typeof b.agent === 'string' ? b.agent : b.agent?.id) === agent; } catch { return false; } });
  }
  /** The rule for this event (counted as fired), or null. */
  function takeRule(delegator, agent, kind, data) {
    if (!data || !rulesOn(delegator) || killedFor(agent, kind)) return null;
    const counts = ruleCounts(agent);
    const r = ruleFor({ kind, data, count: (k) => counts[k] || 0 });
    if (!r) return null;
    if (r.action !== 'wake') { counts[r.key] = (counts[r.key] || 0) + 1; kvSet(db, `rules:${agent}`, JSON.stringify(counts)); }
    return r;
  }
  /** Agents with an in-flight rules action (e.g. `unstick` timer or promise), so reconcile waits for its check. */
  const ruleRunning = new Map();
  /** Runs a rule's action after its delay; one that fails sends the event again, waking, with why (and no rule). */
  function runRule(delegator, agent, kind, text, data, r) {
    const act = async () => {
      const a = agentRow(agent);
      if (!a || killedFor(agent, kind)) return; // killed during the delay
      // A start that failed before its clone has nothing to restart: a fresh agent instead.
      if (r.action === 'restart') return A.failed(a) && !a.dir && r.rule === 'start' ? respawn(a) : restart({ agent });
      if (r.action === 'unstick') return unstick({ agent });
      if (r.action === 'merge') return merge({ agent, auto: true });
      if (r.action === 'respawn') return respawn(a);
      if (r.action === 'followup') return spawnFollowup(a, r.rule);
      // keep-going: nothing to do; the caller acted on the returned rule.
    };
    ruleRunning.set(agent, (ruleRunning.get(agent) || 0) + 1);
    const done = () => { const n = (ruleRunning.get(agent) || 1) - 1; if (n <= 0) ruleRunning.delete(agent); else ruleRunning.set(agent, n); };
    const go = () => act().then(() => {
      if (kind === 'stuck' && data.cause && !A.ended(agentRow(agent))) {
        kvSet(db, `stuck-rule:${agent}`, JSON.stringify({ cause: data.cause, action: r.action }));
      }
    }).catch(e => {
      log(`rule ${r.rule} ${agent}: ${e.message}`);
      emit(delegator, agent, kind, `${text.slice(0, 400)} (rules: ${DONE_WORDS[r.action]} failed: ${shortError(e.message)})`, now(), { ...data, rule: undefined, noRule: true, ruleFailed: r.rule });
    }).finally(done);
    const t = setTimeout(go, r.delayMs || 0);
    t.unref?.();
  }
  /** `[failed]` twice at the start: a fresh agent with the same brief and options (a plan task through `plan retry`). */
  async function respawn(a) {
    if (a.role === 'plan' || a.role === 'verify') return goalEngine.respawn(a);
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
    try { return await local.decide({ logState: cfg().decisionStateLog, ...o }); } catch (e) { log(`decide ${Object.values(o.questions || {}).map(q => q?.id ?? q).join(',')}: ${e.message}`); return null; }
  }
  /** Labels a logged answer; a bad label is logged, never thrown. */
  const label = (id, truth) => { try { if (id) labelDecision(db, id, truth); } catch (e) { log(`label ${id}: ${e.message}`); } };
  /** A read asked event is labelled WAKE_LABEL_MS later: yes when the delegator ran a command naming its worker by then. */
  function labelWakeLater(row) {
    const readAt = Date.now();
    const t = setTimeout(() => {
      const call = kvGet(db, `wake-call:${row.id}`);
      const truth = wf.wakeTruth({ agent: row.agent, readAt, touches: wakeTouches, now: Date.now() });
      if (call && truth) label(Number(call), truth);
    }, wf.WAKE_LABEL_MS);
    t.unref?.();
  }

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
   * Report checks before an automatic merge (PRD "Decision models", ip_db3752): first the deterministic check for
   * new `src/` code with no test changes (new test cases or modified test bodies), then the calibrated `noul` checks
   * on the report and diff stat. Cached per head and report text (kv `report-check:<id>` = {sig, sha, fired}; a new
   * report clears it). `hauptling merge` skips it. → true when held.
   */
  async function holdReport(a, { sig, fired, words, mailText, data = {} }) {
    kvSet(db, `report-check:${a.id}`, JSON.stringify({ sig, sha: a.sha, fired }));
    const n = Number(kvGet(db, `report-holds:${a.id}`) || 0) + 1;
    kvSet(db, `report-holds:${a.id}`, String(n));
    emit(a.delegator, a.id, 'held', n > 1
      ? `${a.id}: merge held again, report check: ${words} (held ${n}×). Look at it: \`hauptling merge ${a.id}\` merges anyway, or reply with what to finish`
      : `${a.id}: merge held, report check: ${words}; the worker was asked about it (\`hauptling merge ${a.id}\` merges anyway)`,
    now(), { reason: `report check: ${words}`, ...data, holds: n, sha: a.sha, ...(n > 1 ? { wake: true } : {}) });
    if (n === 1) await sendMail('hauptling', a.id, mailText.slice(0, MAIL_MAX), { hold: false });
    return true;
  }
  async function reportHeld(a) {
    if (satellite || !a.report) return false;
    const sig = bd.reportSig(a.sha, a.report);
    let c = null;
    try { c = JSON.parse(kvGet(db, `report-check:${a.id}`) || 'null'); } catch {}
    if (c?.sig === sig) return Boolean(c.fired);
    const meta = (() => { try { const s = JSON.parse(kvGet(db, `report-stat:${a.id}`) || 'null'); return s?.sha === a.sha ? s : {}; } catch { return {}; } })();
    if (meta.untestedSrc?.length) {
      const files = formatFiles(meta.untestedSrc);
      const shortFiles = files.length > 80 ? `${files.slice(0, 77)}...` : files;
      return holdReport(a, {
        sig,
        fired: 'no-new-tests',
        words: `changed ${files} with no test changes`,
        mailText: `Not merged: ${shortFiles} changed with no test changes. Add or update a behaviour test for the change, run it, commit, and report again (or report again if existing tests already cover it).`,
        data: { check: 'no-new-tests', files: meta.untestedSrc },
      });
    }
    if (typeof local?.decide !== 'function') return false;
    const stat = meta.stat || '';
    const ids = Object.keys(bd.REPORT_CHECKS);
    const ask = async () => { const r = await brokerDecide({ state: bd.reportState(a.report, stat), questions: Object.fromEntries(ids.map(q => [q, q])), subject: bd.reportSubject(a.id, a.sha), agent: a.id, timeoutMs: bd.TIMEOUT_MS.report }); untestedFromGate(a, a.sha); return r; };
    if (!ids.some(q => bd.calibrated(db, q))) { // advisory: logged in the background, the merge goes on now
      kvSet(db, `report-check:${a.id}`, JSON.stringify({ sig, sha: a.sha, fired: null }));
      later(`report check ${a.id}`, ask);
      return false;
    }
    const answers = await ask() || {};
    const fired = ids.find(q => bd.acts(answers[q]) && answers[q].answer === true) || null;
    if (!fired) { kvSet(db, `report-check:${a.id}`, JSON.stringify({ sig, sha: a.sha, fired: null })); return false; }
    const words = bd.REPORT_CHECKS[fired];
    return holdReport(a, {
      sig,
      fired,
      words,
      mailText: `Not merged: a check says your report ${words} ("${String(a.report).slice(0, 90)}"). Unfinished? Finish it, commit, report again, or report --status partial. Done after all? Report again saying what you did and ran.`,
      data: { question: fired, call: answers[fired].id ?? null, p: answers[fired].p ?? null },
    });
  }
  const formatFiles = (xs) => `${xs.slice(0, 5).join(', ')}${xs.length > 5 ? ` and ${xs.length - 5} more` : ''}`;
  async function untestedSrcCheck(a) {
    const diff = await clone.diff(a, changeRange(a), { context: 0 });
    const files = bd.untestedSrcFiles(diff);
    if (!files.length) return [];
    return bd.hasTestFiles(await clone.lsFiles(a)) ? files : [];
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
    const rows = db.prepare('SELECT id FROM decision_calls WHERE subject = ? AND truth IS NULL AND question = ?').all(bd.reportSubject(a.id, c.sha), bd.REPORT_UNFINISHED);
    for (const r of rows) label(r.id, truth);
  }
  /**
   * report-untested is labelled by its head's gate, not by what came after the report (PRD "Decision models" item 5).
   * The gate's status is kept (kv), since the check may be asked after the gate ran (a merge waits for it).
   */
  function labelUntested(a, sha, status) {
    const subject = bd.reportSubject(a.id, sha);
    kvSet(db, `untested-gate:${subject}`, status);
    untestedFromGate(a, sha);
  }
  /** Labels the report-untested calls of this head with its gate's status, if a gate has run on it. */
  function untestedFromGate(a, sha) {
    const truth = bd.untestedTruth(kvGet(db, `untested-gate:${bd.reportSubject(a.id, sha)}`));
    if (!truth) return;
    for (const r of db.prepare('SELECT id FROM decision_calls WHERE subject = ? AND question = ?').all(bd.reportSubject(a.id, sha), bd.REPORT_UNTESTED)) label(r.id, truth);
  }
  /** A failed head's report-untested question, asked in the background (advisory or not) so the failed gate can label it. */
  async function askUntested(a, sha) {
    if (typeof local?.decide !== 'function' || !a.report) return null;
    const stat = (() => { try { return JSON.parse(kvGet(db, `report-stat:${a.id}`) || 'null')?.stat || ''; } catch { return ''; } })();
    const r = await brokerDecide({ state: bd.reportState(a.report, stat), questions: { [bd.REPORT_UNTESTED]: bd.REPORT_UNTESTED }, subject: bd.reportSubject(a.id, sha), agent: a.id, timeoutMs: bd.TIMEOUT_MS.report });
    untestedFromGate(a, sha);
    return r;
  }
  /** Daily, from the hourly poll: `local calibrate` for every question (a new label has already dropped its stored fit). */
  function calibrateNightly(at = Date.now()) {
    if (!bd.calibrateDue(kvGet(db, 'calibrate-at'), at)) return null;
    const iso = new Date(at).toISOString();
    kvSet(db, 'calibrate-at', iso);
    const out = calibrate(db, { at: iso });
    log(`decision calibration: ${out.filter(r => !r.advisory).length} fitted, ${out.filter(r => r.advisory).length} still advisory`);
    return out;
  }
  /**
   * Hourly (poll): report checks of work merged REVERT_DAYS ago and not reverted since are labelled no. A revert is a
   * later merged agent of the same repo whose title or report says revert and names the agent, its branch or its PR.
   */
  function reportMergeLabels(at = Date.now()) {
    const last = Date.parse(kvGet(db, 'report-labels-at') || 0);
    if (at - last < 3600e3) return;
    kvSet(db, 'report-labels-at', new Date(at).toISOString());
    const cutoff = new Date(at - bd.REVERT_DAYS * 864e5).toISOString();
    const rows = db.prepare('SELECT id, subject FROM decision_calls WHERE truth IS NULL AND at <= ? AND question = ?').all(cutoff, bd.REPORT_UNFINISHED);
    for (const r of rows) {
      const [agent, sha12] = String(r.subject || '').split('@');
      const a = agent && agentRow(agent);
      if (!a || !A.merged(a) || !String(a.sha || '').startsWith(sha12)) continue;
      const mergedAt = db.prepare("SELECT at FROM events WHERE agent = ? AND kind = 'merged' ORDER BY id DESC LIMIT 1").get(a.id)?.at;
      const names = [a.id, a.branch, a.pr_number ? `#${a.pr_number}` : null].filter(Boolean);
      const reverted = db.prepare(`SELECT title, report FROM agents WHERE repo = ? AND ${A.sql.merged()} AND id != ? AND created_at >= ?`).all(a.repo, a.id, mergedAt || a.created_at)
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
  /** The worker's clone, in intents (PRD "Deepen core": Clone). */
  const clone = cloneOpt || createClone(hostAdapter({ host, url: cloneUrl, env: authEnv }));
  /** Local repos on this host (Landing's local merge target, base reads): a Clone over the broker's own git. */
  const repoClone = repoCloneOpt || createClone(repoAdapter((repo, args) => host.hostGit(repo, args)));
  /** Commits leftover changes for the worker (Codex's sandbox can't write .git). Returns true if it committed. */
  const commitFor = (a, message) => clone.commitAll(a, message);
  const pushBranch = (a) => clone.push(a);

  // ---------- spawning ----------
  /** A reviewer's facts as its brief shows them (PRD "Fewer, smaller turns" item 1). */
  const factsSection = (ctx) => (ctx?.facts ? ctx.facts.replace(/^# /, '') : `Not ready when this was written (${ctx?.factsLate ? 'still running' : 'they run as your session starts'}): \`hauptling review facts\` waits for them. Read the diff meanwhile.`);
  function briefText(a) {
    if (a.role === 'plan') return goalEngine.plannerBrief(a);
    if (a.role === 'verify') return goalEngine.verifierBrief(a);
    if (a.role === 'score') return `${a.brief.trim()}\n\n---\nHauptling worker notes: you are ${a.id}. Work only in this clone. Blocked on a decision only the user can make? \`hauptling ask "question" --choice "A" --choice "B"\`, then end your turn.`;
    const common = `- Blocked on a decision only the user can make? \`hauptling ask "question" --choice "A" --choice "B"\`, then end your turn; the answer arrives as your next message.
- If this brief gives an explicit fallback (for example, "or revert"), carry it out when needed; it is authorization, not a question. Don't stop with a partial report or ask a follow-up about that fallback.
- When finished: first write a short "Decisions and why" note (≤ 15 lines) to \`.hauptling/decisions.md\` (or pass \`--decisions\`), then run \`hauptling report "<what changed and why, what is left open, ≤300 chars>"\` (a hard limit: a longer report, question or mail is refused) as a command on its own (not chained with git or anything else); it commits and pushes for you. Add \`--open "<later work you saw, ≤150 chars>"\` (repeatable) for work outside this task. Stopping short on purpose: \`--status partial\` (a PR is opened, nothing merges). Need your delegator to decide something before you can go on: \`hauptling report --status question --question "<what to decide>"\`, then end your turn; the answer arrives as your next message.
- Use \`--open\` only for follow-ups outside this task or live checks of code you built. If any in-scope brief deliverable is omitted, report \`--status partial\`; do not report complete with \`--open\`.
- The same operation over many items (more than about 10 files, records or calls)? Don't make the calls one by one: write a script and run it with \`hauptling flow run\` (\`hauptling flow help\` shows how). Only a short digest comes back to you.${a.codegraph ? `
- This clone has a CodeGraph index: find code with the codegraph_explore and codegraph_node tools (in a shell: \`codegraph explore "<what you look for>"\`, \`codegraph node <symbol or file>\`) before grep or reading whole files, and tell any subagent you start to use them too.` : ''}`;
    if (a.role === 'review') {
      const impl = agentRow(a.depends_on);
      const range = impl?.stack_base ? `${impl.stack_base.slice(0, 12)}..HEAD` : `origin/${a.base}...HEAD`;
      const ctx = a.ctx;
      const prev = impl && previousReview(impl);
      if (prev) return roundBrief(a, impl, prev, range);
      return `# Review: ${a.title.replace(/^Review: /, '')}

You are the adversarial reviewer of another worker's change: ${a.depends_on} on branch ${impl?.branch || a.start_from}, base ${a.base}. Your clone is checked out at its head. Review it against the task brief below. Look for real problems: bugs and wrong behaviour, requirements of the brief it misses, edge cases it breaks, missing or weak tests, security problems, and anything against the repo's own conventions (its AGENTS.md or CLAUDE.md, if present). Don't fix anything: don't edit files, commit or push.
- This brief carries what you need to start: the task brief, the review facts (what Hauptling already checked for this head: the repo's lint, typecheck and coverage commands when it has them, debug leftovers the diff adds, where changed files are used) and the diff. Don't repeat those checks; judge design and behaviour. \`hauptling review facts\` refreshes the facts.
- The change: \`git diff ${range}\` and \`git log ${range.replace('...', '..')}\`${impl?.stack_base ? ' (it is stacked on other tasks of its plan, reviewed on their own: review only what it adds)' : ''}${ctx ? ', below' : ''}. Run its tests if that helps you judge it.
- Ready to merge: \`hauptling review approve --summary "<why, ≤300 chars>"\`.
- ${FINDINGS_LIMITS}
- Not ready: write the findings to a JSON file outside the repo's tracked files, e.g. .hauptling/findings.json, as [{"file": "src/x.mjs", "line": 12, "severity": "blocking", "text": "what is wrong and why, ≤200 chars"}], then \`hauptling review changes --file .hauptling/findings.json --summary "<the gist, ≤300 chars>"\`. Request changes only for blocking problems worth a fix round, not for taste; minor ones are notes.
- **Fix-up** (small mechanical findings only): if the problem is tiny (≤ 30 changed lines, ≤ 3 existing files, no new files), you may fix it yourself and approve: commit it in your clone (do not push), then \`hauptling review fixup --summary "<what you fixed, ≤300 chars>"\`. The gate runs on the new head; if it passes the PR merges. No design or API changes allowed in a fix-up.

${DIFF_RULES}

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
    if (a.role === 'rebaser') {
      return `${WORKER_RULES}\n\n---\n\n${a.brief.trim()}\n\n---\nHauptling worker notes (you are ${a.id}, branch ${a.branch}, base ${a.base}):\n- Work only in this clone. Do not push (hauptling pushes for you).\n- When resolved: run \`hauptling report "<what you resolved, ≤300 chars>"\` on its own.\n- If you cannot resolve safely: abort any rebase (\`git rebase --abort\`) and run \`hauptling report --status partial "<why, ≤300 chars>"\`.`;
    }
    if (a.vendor === 'local') return localBrief(a);
    return `${WORKER_RULES}

---

${a.brief.trim()}${buildsOn(a)}

---
Hauptling worker notes (you are ${a.id}, branch ${a.branch}, base ${a.base}):
- Work only in this clone. Commit your work on ${a.branch} if you can; anything left uncommitted is committed for you by \`hauptling report\` and \`hauptling test request\`. Do not push (hauptling pushes for you).
- ${ACCEPTANCE_TEST_RULE}
- Write and fix your own tests. ${delegatorRow(a.delegator)?.gate ? 'While you iterate, run only the tests for what you changed, with your usual commands. Don\'t run the whole suite before you report: your report runs it (the merge gate), and a failure comes back to you as a message.' : 'Run them with your usual commands.'} \`hauptling test request --sha <HEAD> --selector "<tests>"\` runs them on a clean checkout of that HEAD (--sha is required; it names the commit under test): it returns at once and the result arrives as a message, so keep working or end your turn (don't wait or poll). GPU tests: add \`--gpu\` (runs the repo's hauptling.json "gpu" command on the shared GPU, one job at a time; it may queue for a while). You have no GPU yourself. Suites hauptling.json lists under "host" (they can't run in a container): \`--host\` runs them on the host, as the merge gate does, if the user allows that repo.${a.start_from ? `
- Spec tests from a test writer are already committed on your branch (files/suites named "spec"). Make them pass; do not weaken or delete them. If one contradicts the spec, \`hauptling ask\` the user.` : ''}
${common} Keep the session open afterwards: CI failures and review notes arrive as messages.`;
  }

  /** The verdict before the round `impl` is in now, or null in its first judged round. */
  const previousReview = (impl) => db.prepare('SELECT * FROM reviews WHERE agent = ? AND round < ? ORDER BY id DESC LIMIT 1').get(impl.id, impl.review_round || 1);
  const handedOverRound = (a, impl) => kvGet(db, `review-handover:${a.id}`) === String(impl.review_round);

  function roundVerdict(review) {
    const findings = JSON.parse(review.findings || '[]').map((f, i) => `${i + 1}. ${findingLine(f)}`);
    return `## Round ${review.round} verdict (on ${review.sha.slice(0, 8)}): ${review.verdict === 'approve' ? 'approved' : 'changes requested'}

${review.summary || '(no summary)'}${findings.length ? `\n\n${findings.join('\n')}` : ''}`;
  }

  function reviewHistory(impl) {
    const rounds = db.prepare('SELECT * FROM reviews WHERE agent = ? AND round < ? ORDER BY id').all(impl.id, impl.review_round);
    const report = db.prepare(`SELECT text FROM events WHERE agent = ? AND kind = 'report' AND at >= ? AND at <= ?
      ORDER BY id DESC LIMIT 1`);
    return rounds.map((review, i) => {
      const next = rounds[i + 1];
      const reply = next
        ? report.get(impl.id, review.at, next.at)?.text.split('\n  spent:')[0].replace(/^[^\n]*?: /, '')
        : impl.report;
      return `${roundVerdict(review)}\n\n### Implementer's reply to round ${review.round}\n\n${reply?.trim() || '(none stored)'}`;
    }).join('\n\n');
  }
  /**
   * The brief of a later round, for a reviewer started fresh (PRD "Lean review rounds"): the task, the last verdict,
   * the implementer's report since, and only the change since the reviewed commit. `full`: the whole change's range.
   */
  function roundBrief(a, impl, prev, full) {
    const ctx = a.ctx;
    const handover = handedOverRound(a, impl);
    const last = prev.sha.slice(0, 12);
    const range = ctx?.range || (handover ? full : `${last}..HEAD`);
    const since = !ctx || ctx.since;
    return `# Review round ${impl.review_round}: ${a.title.replace(/^Review: /, '')}

You are the adversarial reviewer of another worker's change: ${impl.id} on branch ${impl.branch}, base ${a.base}. Your clone is checked out at its new head ${String(impl.sha).slice(0, 8)}. Earlier rounds ran in other sessions; this brief carries what they left. Don't fix anything: don't edit files, commit or push.
- ${handover ? `Verify that the earlier findings below were addressed, using the implementer's replies, then review the new head with \`git diff ${full}\`.` : `${since ? `Review only \`git diff ${last}..HEAD\` (the change since the last reviewed commit ${last})` : `The last reviewed commit ${last} is not behind this head (rebased, or nothing new): review \`git diff ${range}\``}, then confirm that each earlier finding below is fixed. Don't review the rest again (the whole change: \`git diff ${full}\`).`}
- Judge design and behaviour against the task brief; the review facts below are already checked (\`hauptling review facts\` refreshes them).
- Ready to merge: \`hauptling review approve --summary "<why, ≤300 chars>"\`.
- ${FINDINGS_LIMITS}
- Not ready: write the findings to .hauptling/findings.json as [{"file": "src/x.mjs", "line": 12, "severity": "blocking", "text": "what is wrong and why, ≤200 chars"}], then \`hauptling review changes --file .hauptling/findings.json --summary "<the gist, ≤300 chars>"\`. An earlier finding still unfixed: \`{"still": <its number in the last verdict above>, "text": "optional: what changed, ≤100 chars"}\`, never restated. Request changes only for blocking problems worth a fix round, not for taste; minor ones are notes.
- **Fix-up** (small mechanical findings only): if the problem is tiny (≤ 30 changed lines, ≤ 3 existing files, no new files), you may fix it yourself and approve: commit it in your clone (do not push), then \`hauptling review fixup --summary "<what you fixed, ≤300 chars>"\`. The gate runs on the new head; if it passes the PR merges. No design or API changes allowed in a fix-up.
${REVIEW_ENDING}

${DIFF_RULES}

${BATCH_RULES}

## Task brief

${a.brief.trim()}

${handover ? reviewHistory(impl) : `${roundVerdict(prev)}\n\n## The implementer's report since\n\n${String(impl.report || '').trim() || '(none)'}`}

## Review facts

${factsSection(ctx)}

## The change (\`git diff ${range}\`)

${ctx?.diff || `Not included: run \`git diff --stat ${range}\`, then the hunks you need.`}

---
Hauptling worker notes: you are ${a.id}. Work only in this clone.`;
  }

  /**
   * A pi worker's brief: a small model's context is tight, so the task and the few rules it can't do without. The rest
   * (asking, test requests, flows) is in its `hauptling-worker` skill and appended system prompt (src/pi/).
   */
  function localBrief(a) {
    const { retryWhy } = localState(a.id);
    const handoff = retryWhy ? `## Handoff from the previous local worker\n\n${retryWhy}. ${a.start_from ? `This clone starts from branch \`${a.start_from}\`. Review its changes first.` : 'This clone starts from the base branch.'}\n\n` : '';
    const relevant = a.relevant ? `\n\n## Likely relevant\n\n${a.relevant.trim()}` : '';
    return `${handoff}${a.brief.trim()}${buildsOn(a)}${relevant}

---
Hauptling worker notes (you are ${a.id}, branch ${a.branch}, base ${a.base}):
- Work only in this clone. Commit your work on ${a.branch}; do not push.
- Put decisions and "Unverified live" steps in \`.hauptling/decisions.md\` or your report. Leave \`PRD.md\` to the delegator.
- ${ACCEPTANCE_TEST_RULE}${delegatorRow(a.delegator)?.gate ? ' Run focused tests, then report: the merge gate runs the full suite after it. Don\'t run the full suite yourself.' : ''}
- When adding a parallel helper or branch, compare it with sibling functions in this file for auth, cleanup/finally, error handling, and recording.
- For server tests, guard startup and import its real handler; don't copy it into fixtures.
- When finished: \`hauptling report "<what you did, ≤300 chars>"\` as a command on its own. Blocked on a decision: \`hauptling ask "question" --choice "A" --choice "B"\`, then stop. More: the hauptling-worker skill.${a.codegraph ? `
- This clone has a CodeGraph index: use \`mcp__codegraph__codegraph_explore\` for definitions, callers, and blast radius before grepping or reading whole files.` : ''}
- Messages from Hauptling (mail, test results, review notes) arrive later as new prompts: act on them.`;
  }

  async function spawn(opts) {
    opts = await withDifficulty(opts);
    await readPlanSlots();
    const { d, id, tw, auto, scores, moved, forced } = spawnRows(opts);
    const started = await startQueued(d);
    // The rows as they are now: a queued agent may have moved to another vendor.
    const result = (spawned, chosen, { isForced = false, scoresText = null, movedText = null } = {}) => {
      const x = mail.resolve(db, spawned);
      const a = agentRow(x);
      const warning = (chosen && (isForced || !movedText)) ? headroomWarning(a.vendor, a.model, { forced: isForced }) : null;
      // A satellite bills by its own keys, so only a hub agent can be told what the ceiling does here.
      const above = a.host === 'hub' && a.billing !== 'api' && aboveCeiling(a.vendor, a.model);
      const waiting = headroomNote(a);
      return {
        id: x, vendor: a.vendor, model: a.model, effort: a.effort, state: A.shown(a, { started: started.includes(x) }),
        host: a.host, billing: above ? 'plan' : a.billing,
        ...(above ? { aboveCeiling: true } : {}),
        ...(scoresText ? { scores: scoresText } : {}),
        ...(movedText ? { moved: movedText } : {}),
        ...(warning ? { warning } : {}),
        ...(waiting ? { waiting } : {}),
      };
    };
    return {
      ...result(id, !auto || Boolean(forced), { isForced: forced, scoresText: scores, movedText: moved }),
      ...(opts.difficultyBy ? { difficulty: opts.difficulty, difficultyBy: opts.difficultyBy } : {}),
      ...(tw ? { testWriter: result(tw.id, !tw.auto || Boolean(forced), { isForced: forced, scoresText: tw.scores, movedText: tw.moved }) } : {}),
    };
  }

  /**
   * A spawn's checks and rows, synchronous (so a plan's tasks go in one transaction); the caller reads the plan slots
   * first and starts the queue after. `plan`/`task`: a plan task (PRD "Software Factory" part 2); `hold`: it waits for
   * its dependencies (`waiting`; with a test writer, the test writer waits and the implementer waits for it).
   */
  function spawnRows({ delegator, vendor, model, mode = 'suggest', difficulty = 'normal', repo, base, brief, title, testWriter = false, allowTier = false, effort, host: pin, gpu = false, review = false, reviewVendor = null, reviewModel = null, plan = null, task = null, paths = null, checks = [], hold = false, forceVendor = false }, { localHandoff = null } = {}) {
    const d = delegatorId(delegator);
    const drow = db.prepare('SELECT * FROM delegators WHERE id = ?').get(d);
    repo ||= drow.repo;
    if (!repo) throw new Error('--repo is required (GitHub owner/name or URL, or a local path)');
    const wantHost = checkHost(pin, repo);
    checkHost(wantHost ?? drow.host, repo);
    const cfg = models();
    const vendorCaps = hasVendorPrefer(cfg);
    const explicitPair = Boolean(vendor && model);
    if (vendor && !isWorkerVendor(vendor)) throw new Error(`Vendor must be claude, codex, agy or local, got "${vendor}"`);
    refuseDisabled(cfg, vendor, model);
    if (testWriter) refuseDisabled(cfg, testWriter.vendor, testWriter.model);
    if (reviewVendor && !isFamily(reviewVendor)) throw new Error(`Review vendor must be claude, codex or agy, got "${reviewVendor}"`);
    if (reviewVendor || reviewModel) {
      refuseDisabled(cfg, reviewVendor, reviewModel);
      const rv = reviewVendor || impliedVendor(cfg, reviewModel);
      if (!rv) throw new Error(`No vendor has model ${reviewModel}`);
      if (reviewModel) {
        const entry = findModel(cfg, rv, reviewModel);
        if (vendorCaps) checkTier(cfg, rv, entry, allowTier);
      }
    }
    const reviewWith = reviewVendor || reviewModel ? JSON.stringify({ vendor: reviewVendor || null, model: reviewModel || null, ...(allowTier ? { allowTier } : {}) }) : null;
    const explicitVendor = Boolean(vendor || model);
    vendor ||= model && impliedVendor(cfg, model);
    const where = wantHost ?? drow.host;
    const allowLocal = !where || where === 'hub';
    const resetSoonMin = allowLocal ? resetSoonMinutes() : 0;
    // Local only for a task that fits one (PRD "Local workers after the 2026-12-03 overnight run"); a paid pick says so in its `auto`.
    const fits = localFits({ difficulty, paths, brief });
    const fitOff = fits ? {} : { localFit: false };
    const localOpt = (taskDifficulty = difficulty, uncapped = allowTier) => allowLocal && fits
      ? localCandidate({ queued: true, difficulty: taskDifficulty, maxTier: uncapped ? Infinity : maxTier(cfg) }) : null;
    const placePick = (picked, taskDifficulty = difficulty, uncapped = allowTier) => {
      const queued = picked.queued ? localQueueModel(taskDifficulty, uncapped) : null;
      return placementModel(cfg, picked.vendor, queued?.model ?? picked.model, queued?.endpoint ?? picked.endpoint);
    };
    let entry, eff, auto, scores = null, moved = null;
    if (explicitVendor) {
      let endpoint = localHandoff;
      if (vendor === 'local' && local && !localHandoff) { // a handoff can queue while its endpoint is away
        const r = pinnedLocal(model, difficulty, allowTier, cfg);
        endpoint = r.endpoint;
        model = r.model;
      }
      const pinEntry = model ? placementModel(cfg, vendor, model, endpoint) : pick(cfg, vendor, mode, difficulty, allowTier);
      const rerankModel = vendorCaps && !allowTier && !explicitPair && vendor !== 'local' && model && pinEntry.tier > maxTier(cfg, vendor);
      if (!rerankModel) checkTier(cfg, vendor, pinEntry, allowTier);
      // Validate requested effort against the pinned vendor before balancing (e.g. --effort on agy).
      const pinEff = rerankModel ? null : effortFor(cfg, vendor, pinEntry, effort);
      // With vendor caps, an explicit model supplies the task tier. Other moves use the difficulty rule.
      const moveTier = (vendorCaps && model ? pinEntry.tier : difficultyTier(cfg, { difficulty, allowTier: Boolean(allowTier) })) ?? pinEntry.tier;
      const res = rankVendors(balanceOpts({
        cfg,
        resetSoonMin,
        pin: rerankModel ? null : { vendor, model: pinEntry.id, tier: pinEntry.tier },
        forceVendor: Boolean(forceVendor),
        tier: moveTier,
        hard: difficulty === 'hard' || moveTier >= 3,
        mode,
        difficulty,
        allowTier: Boolean(allowTier),
        effort,
        local: localOpt(),
      }));
      scores = res.scoresText || null;
      if (res.moved || rerankModel) {
        const picked = res.chosen || res.ranked.find(c => !c.refused) || res.ranked[0];
        if (!picked) throw new Error('No enabled vendor has a matching model');
        vendor = picked.vendor;
        entry = placePick(picked);
        eff = effortForMoved(cfg, vendor, entry, effort);
        moved = res.moved?.reason ?? null;
        if (vendor !== 'local') kvSet(db, 'rr_vendor', vendor);
        auto = JSON.stringify({ ...fitOff, mode, difficulty, tier: moveTier, allowTier: Boolean(allowTier), effort: effort ?? null, ...(res.moved ? { pinned: true, pinVendor: res.moved.from.vendor, pinModel: res.moved.from.model } : {}) });
      } else {
        entry = pinEntry;
        eff = pinEff;
        auto = forceVendor || vendor === 'local' ? null : JSON.stringify({ ...fitOff, mode, difficulty, tier: pinEntry.tier, allowTier: Boolean(allowTier), effort: effort ?? null, pinned: true, pinVendor: vendor, pinModel: pinEntry.id });
      }
    } else {
      const wantTier = neededTier(cfg, { mode, difficulty, allowTier: Boolean(allowTier) });
      if (wantTier == null) pick(cfg, enabledVendors(cfg)[0], mode, difficulty); // throws suggest-mode / bad-difficulty error
      const res = rankVendors(balanceOpts({
        cfg,
        resetSoonMin,
        tier: wantTier,
        hard: difficulty === 'hard' || wantTier >= 3,
        mode,
        difficulty,
        allowTier: Boolean(allowTier),
        effort,
        local: localOpt(),
        localAllowed: allowLocal,
      }));
      scores = res.scoresText || null;
      const picked = res.chosen || res.ranked.find(c => !c.refused) || res.ranked[0];
      if (!picked) throw new Error('No enabled vendor has a matching model');
      // `local` preference, every local worker busy: the task queues for the local model it will start on.
      vendor = picked.vendor;
      entry = checkTier(cfg, vendor, placePick(picked), allowTier);
      eff = effortForMoved(cfg, vendor, entry, effort);
      if (vendor !== 'local') kvSet(db, 'rr_vendor', vendor);
      auto = JSON.stringify({ ...fitOff, mode, difficulty, tier: wantTier, allowTier: Boolean(allowTier), effort: effort ?? null });
    }
    if (vendor === 'local' && entry.ctx != null && entry.ctx < WORKER_MIN_CTX) throw new Error(`local ${entry.id} has ${entry.ctx} tokens of context; a worker needs at least ${WORKER_MIN_CTX} (raise --ctx-size on ${entry.endpoint})`);
    if (!brief?.trim()) throw new Error('Brief is empty');
    // A satellite has its own keys, so only a spawn that can't run anywhere else is refused here.
    const elsewhere = Boolean(hub) && (wantHost ?? drow.host) !== 'hub' && Boolean(githubSlug(repo)) && Boolean(db.prepare('SELECT 1 FROM hosts WHERE key_hash IS NOT NULL').get());
    const checkCredit = (v, m) => { if (!elsewhere && refused(v, m)) throw new Error(refusal(v)); };
    checkCredit(vendor, entry.id);
    const id = `${vendor}_${sanitizeModel(entry.id)}_${hex(3).slice(0, 5)}`;
    title ||= (brief.match(/^#+\s*(.+)$/m)?.[1] || brief.trim().split('\n')[0]).slice(0, 72);
    // Both rows work on the implementer's branch: the test writer commits spec tests there first.
    const insert = ({ waiting, ...row }) => {
      const made = agents.create({
        ...row, delegator: d, repo, base: base || '', branch: `hl/${id}`, brief, test_writer: Boolean(testWriter), want_host: wantHost,
        priority: nextPriority(d), plan, task, difficulty: row.role === 'impl' ? difficulty : null,
        checks: !plan && row.role === 'impl' && checks.length ? JSON.stringify(checks) : null,
      }, { waiting });
      sized('brief', brief, { id, vendor, model: entry.id });
      return made;
    };
    let tw = null;
    let twEndpoint;
    if (testWriter) {
      // Tests first: the test writer (cheapest model unless chosen) commits spec tests on the task branch; the implementer waits.
      const twExplicit = Boolean(testWriter.vendor || testWriter.model);
      let twVendor = testWriter.vendor || (testWriter.model && impliedVendor(cfg, testWriter.model));
      let twEntry, twAuto, twScores = null, twMoved = null;
      const twAllowTier = !vendorCaps || allowTier;
      if (twExplicit) {
        const chosen = twVendor === 'local' && local ? pinnedLocal(testWriter.model, 'easy', true, cfg) : null;
        const model = chosen?.model || testWriter.model;
        const pinTw = model ? placementModel(cfg, twVendor, model, chosen?.endpoint) : pick(cfg, twVendor, 'cheapest');
        const rerankTw = !twAllowTier && twVendor !== 'local' && pinTw.tier > maxTier(cfg, twVendor);
        const twRes = rankVendors(balanceOpts({
          cfg,
          resetSoonMin,
          pin: rerankTw ? null : { vendor: twVendor, model: pinTw.id, tier: pinTw.tier },
          forceVendor: Boolean(forceVendor),
          tier: pinTw.tier,
          hard: pinTw.tier >= 3,
          mode: 'cheapest',
          allowTier: twAllowTier,
          local: localOpt('easy', true),
        }));
        twScores = twRes.scoresText || null;
        if (twRes.moved || rerankTw) {
          const picked = twRes.chosen || twRes.ranked.find(c => !c.refused) || twRes.ranked[0];
          if (!picked) throw new Error('No enabled vendor has a matching test-writer model');
          twVendor = picked.vendor;
          twEntry = placePick(picked, 'easy', true);
          twMoved = twRes.moved?.reason ?? null;
          if (twVendor !== 'local') kvSet(db, 'rr_vendor', twVendor);
          twAuto = JSON.stringify({ ...fitOff, mode: 'cheapest', tier: pinTw.tier, allowTier: twAllowTier, ...(twRes.moved ? { pinned: true, pinVendor: twRes.moved.from.vendor, pinModel: twRes.moved.from.model } : {}) });
        } else {
          twEntry = pinTw;
          twAuto = forceVendor || twVendor === 'local' ? null : JSON.stringify({ ...fitOff, mode: 'cheapest', tier: pinTw.tier, allowTier: twAllowTier, pinned: true, pinVendor: twVendor, pinModel: pinTw.id });
        }
      } else {
        const twRes = rankVendors(balanceOpts({ cfg, resetSoonMin, tier: 1, hard: false, mode: 'cheapest', allowTier: twAllowTier, local: localOpt('easy', true) }));
        twScores = twRes.scoresText || null;
        const twPicked = twRes.chosen || twRes.ranked.find(c => !c.refused) || twRes.ranked[0];
        if (!twPicked) throw new Error('No enabled vendor has a matching test-writer model');
        twVendor = twPicked.vendor;
        twEntry = placementModel(cfg, twVendor, twPicked.model, twPicked.endpoint);
        if (twVendor !== 'local') kvSet(db, 'rr_vendor', twVendor);
        twAuto = JSON.stringify({ ...fitOff, mode: 'cheapest', tier: 1, allowTier: twAllowTier });
      }
      twEndpoint = twEntry.endpoint;
      checkCredit(twVendor, twEntry.id);
      tw = { id: `${twVendor}_${sanitizeModel(twEntry.id)}_${hex(3).slice(0, 5)}`, vendor: twVendor, model: twEntry.id, effort: effortFor(cfg, twVendor, twEntry), auto: twAuto, scores: twScores, moved: twMoved };
    }
    insert({ id, vendor, model: entry.id, effort: eff, title, waiting: Boolean(tw || hold), role: 'impl', depends_on: tw?.id, gpu, auto });
    if (vendor === 'local') setLocalState(id, { endpoint: entry.endpoint, allowTier: Boolean(allowTier) });
    if (review || reviewWith) update(id, { review: review || reviewWith ? 1 : null, review_with: reviewWith });
    if (tw) {
      const { scores: _s, moved: _m, ...twRow } = tw;
      insert({ ...twRow, title: `Spec tests: ${title}`.slice(0, 72), waiting: Boolean(hold), role: 'tests' });
      if (tw.vendor === 'local') setLocalState(tw.id, { endpoint: twEndpoint, allowTier: true });
    }
    return { d, id, tw, auto, scores, moved, forced: Boolean(forceVendor) };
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
  /** An unpinned queued agent whose vendor was disabled since: it starts nowhere until it has moved. */
  const stranded = (a) => isUnpinned(a) && vendorOff(a.vendor);
  function vendorEnable({ vendor, enabled }) {
    if (satellite) throw new Error('This broker is a satellite: enable or disable vendors on the hub');
    if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false');
    saveVendor(vendor, enabled);
    log(`vendor ${vendor} ${enabled ? 'enabled' : 'disabled'}`);
    armUsageReset();
    later('start queued after a vendor change', () => startAll({ rescore: enabled }));
    return { vendor, enabled };
  }

  /** The vendor a model id belongs to, when only one enabled vendor has it. */
  function impliedVendor(cfg, model) {
    const has = enabledVendors(cfg).filter(v => cfg.vendors[v].models.some(m => m.id === model || m.model === model));
    return has.length === 1 ? has[0] : null;
  }

  // ---------- local workers (PRD "Local models" phase 2) ----------
  function placementModel(cfg, vendor, model, endpoint) {
    if (vendor === 'local' && endpoint) {
      const entry = cfg.vendors.local.models.find(m => m.id === model && m.endpoint === endpoint);
      if (!entry) throw new Error(`No local model "${model}" on ${endpoint}`);
      return entry;
    }
    return findModel(cfg, vendor, model);
  }
  /** Explicit local spawns may queue when full. A named model over the cap gets the usual checkTier error. */
  function pinnedLocal(model, difficulty, allowTier, cfg) {
    const opts = { model, difficulty, maxTier: allowTier ? Infinity : maxTier(cfg) };
    let r = local.workerReady({ ...opts, busy: localBusy({ queued: true }) });
    if (r.reason) r = local.workerReady(opts);
    if (r.reason && model && !allowTier) r = local.workerReady({ model, difficulty });
    if (r.reason) throw new Error(`No local worker now: ${r.reason}`);
    return r;
  }
  /** Before endpoint assignments were recorded, the first endpoint owned each model. */
  const localEndpoint = (a, cfg) => localState(a.id).endpoint ?? cfg.vendors.local?.models.find(m => m.id === a.model)?.endpoint;
  /** Active workers hold one slot each. Spawn also counts queued workers; starts reserve queued rework first. */
  function localBusy({ except = null, queued = false, reserveRework = false } = {}) {
    const cfg = models(), out = new Map();
    const add = (r) => {
      const ep = localEndpoint(r, cfg);
      if (!ep) return;
      if (!out.has(ep)) out.set(ep, []);
      out.get(ep).push(r.id);
    };
    for (const r of db.prepare(`SELECT id, model FROM agents WHERE vendor = 'local' AND host = 'hub' AND ${notIn} AND ${inActive} ORDER BY rowid`).all(ids(except))) add(r);
    if (queued || reserveRework) {
      for (const r of db.prepare(`SELECT id, model, auto, role, unpark, delegator FROM agents WHERE vendor = 'local' AND host = 'hub' AND ${notIn} AND ${A.sql.queued()} ORDER BY ${A.sql.queueOrder()}`).all(ids(except))) {
        if (autoOpts(r)?.paidOnly) continue;
        if (queued || (A.reworkUnpark(r) && !goalEngine.holds(r.delegator))) add(r);
      }
    }
    return out;
  }
  local?.setWorkers?.(() => Object.fromEntries(localBusy()));
  /** Room for a worker with these model/endpoint constraints, including any reservations ahead of it. */
  function localRoom(model, except = null, reserveRework = false, selection = {}) {
    const busy = localBusy({ except, reserveRework });
    if (local?.workerReady) return local.workerReady({ model, busy, ...selection });
    const cfg = models();
    const name = selection.endpoint ?? cfg.vendors.local?.models.find(m => m.id === model)?.endpoint;
    const holders = busy.get(name) || [];
    const limit = cfg.local?.endpoints?.find(e => e.name === name)?.workers ?? 1;
    return holders.length < limit ? { endpoint: name, model } : { reason: `${name} runs ${holders.join(', ')}` };
  }
  const localFree = (model, except, reserveRework, endpoint) => !localRoom(model, except, reserveRework, { endpoint }).reason;
  function roomForLocalAgent(a, except) {
    const cfg = models();
    const resumed = Boolean(a.unpark);
    const state = localState(a.id);
    return localRoom(a.model, except, !A.reworkUnpark(a), {
      endpoint: a.localEndpoint ?? (resumed ? localEndpoint(a, cfg) : null),
      difficulty: a.difficulty ?? 'easy',
      maxTier: resumed || state.allowTier || autoOpts(a)?.allowTier ? Infinity : maxTier(cfg),
    });
  }
  function localWait(a) {
    if (a.vendor !== 'local' || autoOpts(a)?.paidOnly) return null;
    return roomForLocalAgent(a, a.id).reason;
  }
  /** The local model a queued task waits for: the best worker model for its difficulty, on any endpoint (busy or not). */
  function localQueueModel(difficulty, allowTier) {
    const cap = allowTier ? Infinity : maxTier(models());
    const r = local?.workerReady?.({ difficulty, maxTier: cap });
    if (r && !r.reason) return { model: r.model, endpoint: r.endpoint };
    const cands = (models().vendors.local?.models || []).filter(m => m.tier <= cap && (m.ctx == null || m.ctx >= WORKER_MIN_CTX));
    const pick = [...cands].sort((a, b) => (difficulty === 'easy' ? a.tier - b.tier : b.tier - a.tier))[0];
    if (!pick) throw new Error('No local worker model within the preference');
    return { model: pick.id, endpoint: pick.endpoint };
  }
  /** Whether local can take work now: an endpoint is configured, local is enabled and the worker job is on (PRD 2026-12-04). */
  const localUsableNow = (cfg) => localUsable(cfg, {
    workerOn: local?.jobOn ? local.jobOn('worker') : true,
    workerModels: local?.workerUsable ? local.workerUsable() : true,
  });
  function localCandidate({ queued = true, except = null, reserveRework = true, ...selection } = {}) {
    if (!local?.workerReady || !localUsableNow(models())) return null;
    const r = local.workerReady({ ...selection, busy: localBusy({ queued, except, reserveRework }) });
    return r.reason ? null : { free: true, ...r };
  }
  const localTurns = () => cfg().localTurns;
  /** kv `local-worker:<id>` = {endpoint, lost, gates: [sha], parked, escalating, retryWhy, round: {sessionId, turns, at}}. */
  const localState = (id) => { try { return JSON.parse(kvGet(db, `local-worker:${id}`) || '{}') || {}; } catch { return {}; } };
  const setLocalState = (id, patch) => kvSet(db, `local-worker:${id}`, JSON.stringify({ ...localState(id), ...patch }));
  function localTranscript(a) {
    if (!a.session_id || !host.transcriptSources) return null;
    const sources = host.transcriptSources({ slot: a.slot, vendor: a.vendor, id: a.id });
    return improve.liveTranscriptFile({ sources, vendor: a.vendor, sessionId: a.session_id });
  }
  /** Records a message's length (PRD "Concise agent-to-agent text"): lengths only, never the text. */
  const sized = (kind, text, a = null) => recordMessageSize(db, { kind, chars: String(text ?? '').length, agent: a?.id ?? null, vendor: a?.vendor ?? null, model: a?.model ?? null });
  function markLocalRound(a) {
    if (a.vendor !== 'local' || a.role !== 'impl' || a.host !== 'hub') return;
    const at = now();
    const file = localTranscript(a);
    setLocalState(a.id, { round: { sessionId: a.session_id, turns: file ? improve.turnCount(file) : null, at } });
  }
  /** A local implementer's event that escalates it: why, else null. Counts its exits and failed gate rounds. */
  function localTrigger(a, kind, text, data) {
    if (satellite || a?.vendor !== 'local' || a.role !== 'impl' || a.host !== 'hub' || autoOpts(a)?.paidOnly || a.escalated || localState(a.id).escalating) return null;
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
  /**
   * A local worker hands off to a paid vendor with headroom, or retries once locally before waiting for a reset.
   * Its work is committed and pushed first. A plan or goal task stays that task; mail to the old id reaches the
   * new one. `[escalated]` is quiet unless the respawn fails (then the local worker is left as it is). The ended row
   * keeps `escalated` (JSON {why, to}), which the self-improvement loop records as a local failure.
   */
  async function escalate(id, why, tries = 0) {
    const a0 = agentRow(id);
    if (!a0 || a0.vendor !== 'local' || autoOpts(a0)?.paidOnly || a0.escalated || A.ended(a0) || localState(id).escalating) return null;
    if (changing.has(id) || landing.merging(id)) { // another lifecycle action first
      if (tries < 20) { const t = setTimeout(() => escalate(id, why, tries + 1).catch(e => log(`escalate ${id}: ${e.message}`)), 3000); t.unref?.(); }
      return null;
    }
    setLocalState(id, { escalating: true });
    return lifecycle(id, async a => {
      let made, vendor, model, retry, from = a.start_from;
      try {
        if (a.dir && a.slot) {
          try {
            await commitFor(a, 'wip: local worker escalated (hauptling)');
            await pushBranch(a);
            from = a.branch;
          } catch (e) { log(`escalate ${a.id}: keeping its branch failed: ${e.message}`); }
        }
        await readPlanSlots();
        const difficulty = a.difficulty || 'normal';
        const paid = JSON.stringify({ paidOnly: true, mode: 'cheapest', tier: 1, difficulty, allowTier: !hasVendorPrefer(models()) });
        const { chosen } = rankForAgent({ ...a, auto: paid });
        const ready = chosen?.available && !chosen.resetWait;
        vendor = ready ? chosen.vendor : 'local';
        model = ready ? chosen.model : a.model;
        retry = !ready && !localState(a.id).retryWhy;
        const p = a.plan && planRow(a.plan);
        const task = p?.state === 'active' && a.task && taskAgent(p.id, a.task)?.id === a.id ? taskSpecOf(p, a.task) : null;
        made = allOrNothing(() => {
          let opts;
          if (task) {
            const { testWriter: _tw, ...spec } = task;
            opts = taskSpawn(p.delegator, p.id, spec, false, planReqs(p));
          } else {
            opts = { delegator: a.delegator, repo: a.repo, base: a.base || undefined, title: a.title, gpu: Boolean(a.gpu), host: a.want_host || undefined, review: Boolean(a.review) };
          }
          const r = spawnRows({ ...opts, brief: opts.brief ?? a.brief, vendor, model, difficulty, forceVendor: true, allowTier: true }, { localHandoff: vendor === 'local' ? localEndpoint(a, models()) : null });
          update(r.id, { start_from: from, auto: retry ? null : paid });
          if (retry) setLocalState(r.id, { retryWhy: why || 'The previous local worker was escalated' });
          db.prepare('UPDATE aliases SET new = ? WHERE new = ?').run(r.id, a.id);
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
      const next = retry ? 'fresh local retry' : vendor === 'local' ? 'waiting for paid headroom' : `${vendor} ${model}`;
      emit(a.delegator, a.id, 'escalated', `${a.id} (local ${a.model}) escalated: ${why} → ${made.id} (${next})${from ? `, going on from ${from}` : ', from base'}`, now(), { why, to: made.id, vendor, model, from, plan: a.plan || null, task: a.task || null, noRule: true });
      await startQueued(a.delegator);
      return { escalated: a.id, to: made.id, vendor, model, from };
    });
  }
  /** Parks a local worker whose endpoint stays away (it resumes when the endpoint is back). */
  async function parkLocal(a, why) {
    await freeze({ agent: a.id });
    changing.add(a.id);
    try { if (await parkPaused(a.id, null, `${why}; it resumes when the endpoint is back`)) setLocalState(a.id, { parked: true }); }
    finally { changing.delete(a.id); }
  }
  async function restartLocalEndpoint(endpoint) {
    if (!local || satellite) throw new Error('Local endpoint restart is available on the hub only');
    const ep = local.list().endpoints.find(x => x.name === endpoint);
    if (!ep) throw new Error(`No local endpoint "${endpoint}"`);
    const cfg = models();
    const workers = db.prepare(`SELECT * FROM agents WHERE vendor = 'local' AND role = 'impl' AND host = 'hub' AND escalated IS NULL AND ${A.sql.midTask()}`).all()
      .filter(a => localEndpoint(a, cfg) === endpoint);
    for (const a of workers) {
      if (!changing.has(a.id)) await parkLocal(a, `planned restart of local endpoint ${endpoint}`);
    }
    await local.setPaused(endpoint, true);
    log(`local: ${endpoint} safe to restart; parked ${workers.length} worker(s)`);
    return { endpoint, parked: workers.length };
  }
  /**
   * Every minute (hub): a local worker whose endpoint is down or paused waits (its requests queue in the proxy) up to
   * the proxy's wait, is parked after it and escalated after LOCAL_DOWN_MS; parked ones resume once it is back. A local
   * worker past `localTurns` turns this round is escalated. kv `local:unavail:<endpoint>` = since when it is away.
   */
  async function localWatch(at = Date.now()) {
    if (!local || satellite) return;
    const cfg = models();
    const running = db.prepare(`SELECT * FROM agents WHERE vendor = 'local' AND role = 'impl' AND host = 'hub' AND escalated IS NULL AND (${A.sql.midTask()} OR ${A.sql.paused()})`).all()
      .filter(a => !A.paused(a) || (A.gaveWay(a) && localState(a.id).parked));
    // Track global local-down state for [local-down] event.
    const eps = local.list().endpoints;
    const allDown = eps.length > 0 && eps.every(e => e.paused || e.up === false);
    const downKey = 'local:down-since';
    if (allDown) {
      let downSince = Date.parse(kvGet(db, downKey) || '');
      if (!Number.isFinite(downSince)) { downSince = at; kvSet(db, downKey, new Date(at).toISOString()); }
      // Emit [local-down] once when first detected.
      if (!kvGet(db, 'local:down-told')) {
        kvSet(db, 'local:down-told', '1');
        const names = eps.filter(e => e.paused || e.up === false).map(e => `${e.name}${e.paused ? ' (paused)' : ` (down)`}`).join(', ');
        for (const d of db.prepare("SELECT id FROM delegators WHERE active = 1").all()) {
          emit(d.id, null, 'local-down', `All local worker endpoints are down: ${names}. Tasks of tier ≤ 1 queue for local; after 15 min without any endpoint back, queued tasks go to paid vendors (cheap cap).`);
        }
      }
      // After 15 min with no endpoint up: flag to overflow queued small tasks to paid.
      if (at - downSince >= LOCAL_OVERFLOW_MS && !kvGet(db, 'local:down-overflow')) {
        kvSet(db, 'local:down-overflow', '1');
      }
    } else {
      kvDel(db, downKey);
      kvDel(db, 'local:down-told');
      kvDel(db, 'local:down-overflow');
    }
    for (const e of eps) {
      const key = `local:unavail:${e.name}`;
      const mine = running.filter(a => localEndpoint(a, cfg) === e.name);
      const ready = mine.every(a => e.models.some(m => m.id === a.model && m.loaded === true));
      if (!e.paused && e.up !== false && ready) {
        kvDel(db, key);
        for (const a of mine.filter(x => A.paused(x))) {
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
        else if (at - since >= (local.waitMs ?? 600e3) && A.working(a) && !changing.has(a.id)) await parkLocal(a, `local endpoint ${away}`).catch(err => log(`local: parking ${a.id}: ${err.message}`));
      }
    }
    if (!host.transcriptSources) return;
    const budget = localTurns();
    for (const { id } of running.filter(x => !A.paused(x))) {
      const a = agentRow(id);
      if (!A.midTask(a) || !a.session_id) continue;
      const file = localTranscript(a);
      if (!file) continue;
      const { round } = localState(id);
      const mark = round?.sessionId === a.session_id ? round : null;
      const turns = improve.turnCount(file, { since: mark?.turns == null ? mark?.at : null });
      const roundTurns = turns == null ? null : turns - (mark?.turns ?? 0);
      if (roundTurns != null && roundTurns > budget) await escalate(id, `passed ${budget} turns this round (${roundTurns})`).catch(err => log(`escalate ${id}: ${err.message}`));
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
  /** Single gate for every placement path: whether `hostName` accepts new work (agents, gates, host tests, unparks). */
  const hostAcceptsWork = (hostName) => !hostName || hostName === 'hub' || Boolean(hub?.acceptsWork(hostName));
  /** Host roles (src/host-roles.mjs, PRD "Host stats and satellite roles"): observed per stats tick, never per placement. */
  const roles = createRoleTracker();
  const hostRole = (name) => {
    const n = String(name || 'hub').toLowerCase();
    if (n !== 'hub' && hub?.isPaused(n)) return 'off';
    return roles.get(n) ?? 'agents';
  };
  /** New Docker agents land on a host (the hub included) only in role `agents`, except hub-pinned role work (below). */
  const hostTakesAgents = (name) => hostRole(name) === 'agents';
  /** Roles whose rows are pinned to the hub by their role (review, rebase, plan, score, final verify): the hub runs them whatever its role. */
  const HUB_ROLE_WORK = new Set(['review', 'rebaser', 'plan', 'score', 'verify']);
  function announceRole({ host, role, from }) {
    log(`host ${host} role ${from} → ${role}`);
    for (const d of db.prepare('SELECT id FROM delegators WHERE active = 1').all()) {
      emit(d.id, null, 'host-role', `${host} is now ${role} (was ${from})`, new Date().toISOString(), { host, role, from });
    }
  }
  /** One observation per host (the hub and every joined satellite) from its latest stats and live agents. */
  function observeRoles() {
    const names = ['hub', ...db.prepare('SELECT name FROM hosts WHERE key_hash IS NOT NULL').all().map(r => r.name)];
    // Endpoints a live local worker holds (any state but ended or queued), between requests too.
    const holding = new Set();
    for (const r of db.prepare(`SELECT id, model FROM agents WHERE vendor = 'local' AND host = 'hub' AND NOT (${A.sql.ended()}) AND NOT (${A.sql.inQueue()})`).all()) {
      const e = localEndpoint(r, models());
      if (e) holding.add(e);
    }
    for (const name of names) {
      const pin = name === 'hub' ? null : db.prepare('SELECT role_pin FROM hosts WHERE name = ?').get(name)?.role_pin ?? null;
      const llm = hostStats?.latest(name)?.llm ?? null;
      const ep = endpointLoadOn(name, local?.list?.().endpoints ?? [], { isHub: name === 'hub', holding });
      // Only a worker makes a host local: a live local worker holding one of the host's own endpoints (`ep.busy`).
      // A local worker runs in a hub container whatever endpoint it uses, so the hub's container work does not count
      // (a satellite's endpoint stays with its satellite). Decision, triage and summary calls (in-flight requests) do not.
      const busy = ep.busy;
      const loaded = busy || Boolean(llm?.model) || ep.loaded;
      const agentsLive = db.prepare(`SELECT COUNT(*) n FROM agents WHERE host = ? AND vendor != 'local' AND ${A.sql.live()}`).get(name).n;
      const r = roles.observe(name, { pin, paused: name !== 'hub' && Boolean(hub?.isPaused(name)), loaded, busy, agentsLive });
      // A pause is announced by its own event; leaving or entering `off` is not a role change to report.
      if (r.changed && r.role !== 'off' && r.from !== 'off') announceRole(r);
    }
  }
  /** `satellite role HOST local|agents|mixed|auto|off`: `off` is the satellite pause; other pins resume a paused host. */
  function setSatelliteRole({ host, role } = {}) {
    if (!ROLE_PINS.includes(role)) throw new Error(`role takes ${ROLE_PINS.join('|')}`);
    const name = String(host || '').toLowerCase();
    if (role === 'off') {
      const r = mustHub().pause({ host: name });
      return { host: name, pin: null, role: hostRole(name), changed: r.changed };
    }
    const pin = role === 'auto' ? null : role;
    mustHub().setRolePin({ host: name, pin });
    if (mustHub().isPaused(name)) mustHub().resume({ host: name });
    observeRoles();
    return { host: name, pin, role: hostRole(name), changed: true };
  }
  /** Agents the hub has placed on a satellite that still hold (or wait there for) a worker. */
  const liveOn = (name, vendor = null, except = null) => db.prepare(`SELECT COUNT(*) n FROM agents WHERE host = ? AND (? IS NULL OR vendor = ?) AND ${notIn} AND (${inActive} OR ${A.sql.queued()})`).get(name, vendor, vendor, ids(except)).n;
  /**
   * Hosts that can start `a` now, least busy first (the hub first on a tie): its pin (`spawn --host`), else its
   * delegator's host, else every online host. Satellites: only GitHub repos; their signed-in slots, `maxWorkers`
   * and `gpu` come from their last heartbeat, minus the agents placed there that are still live.
   */
  function placements(a, drow, hubGpu, except = null) {
    const pin = a.unpark ? 'hub' : a.want_host || drow.host; // an unparking agent stays on this host (its clone is here)
    const fits = [];
    if (stranded(a) || mergingDep(a)) return fits;
    // The hub's Docker workers obey its role too, but hub-pinned role work (HUB_ROLE_WORK) never waits on it; local-model
    // slots are gated by their endpoint, not by role.
    const hubTakesDocker = a.vendor === 'local' || HUB_ROLE_WORK.has(a.role) || hostTakesAgents('hub');
    if ((!pin || pin === 'hub') && hostAcceptsWork('hub') && hubTakesDocker && (!a.gpu || hubGpu) && slotsFor(a, except).length && workerCount(except) < maxWorkers()) {
      const localPlace = a.vendor === 'local' ? roomForLocalAgent(a, except) : null;
      const ready = localPlace
        ? !autoOpts(a)?.paidOnly && !localPlace.reason
        : headroomGated(a) ? roomy(a.vendor, a.model) : startable(a.vendor, a.model);
      if (ready) fits.push({ name: 'hub', live: workerCount(except), endpoint: localPlace?.endpoint });
    }
    if (hub && pin !== 'hub' && githubSlug(a.repo)) {
      for (const h of db.prepare('SELECT name, capabilities FROM hosts WHERE online = 1 AND key_hash IS NOT NULL ORDER BY name').all()) {
        if (pin && pin !== h.name) continue;
        if (!hostAcceptsWork(h.name) || !hostTakesAgents(h.name)) continue;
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
  async function startAll(options) {
    for (const { id } of db.prepare(`SELECT DISTINCT delegator id FROM agents WHERE ${A.sql.queued()} AND host = 'hub'`).all()) await startQueued(id, options).catch(e => log(`start ${id}: ${e.message}`));
  }

  // A paused agent without a container counts toward no limit.
  const inActive = A.sql.active();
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
    const used = new Set(db.prepare(`SELECT slot FROM agents WHERE slot IS NOT NULL AND host = 'hub' AND vendor = ? AND ${notIn} AND ${inActive}`).all(vendor, ids(except)).map(r => r.slot));
    return slots().filter(s => !used.has(s) && held.get(`${signinOf(s)}:${vendor}`) !== 'refreshing usage');
  }
  /** Live worker containers on this host, across every delegator. */
  const workerCount = (except = null) => db.prepare(`SELECT COUNT(*) n FROM agents WHERE slot IS NOT NULL AND host = 'hub' AND ${notIn} AND ${inActive}`).get(ids(except)).n;
  /** Host-wide cap on live workers (`maxWorkers` in ~/.hauptling/config.json, default 6), so CPU and RAM aren't overrun. */
  const maxWorkers = () => cfg().maxWorkers;

  /** The agents counting toward the delegator's `max_agents`, on every host. */
  const activeOf = (d, except = null) => db.prepare(`SELECT id FROM agents WHERE delegator = ? AND ${notIn} AND (${inActive} OR (${A.sql.queued()} AND host != 'hub'))`).all(d, ids(except)).map(r => r.id);
  /** Auto caps scale by three per joined host, including this hub. */
  const maxAgentsOf = (drow) => drow.auto_max_agents ? 3 * (1 + db.prepare('SELECT COUNT(*) n FROM hosts WHERE key_hash IS NOT NULL').get().n) : drow.max_agents;

  /**
   * Starts queued agents while the delegator is under its limit (agents on every host count; rework unparks skip
   * `max_agents`, PRD "Rework skips max_agents"): each goes to the first host from `placements`. On the hub: a slot
   * free for its vendor, the hub under `maxWorkers`, and on the API key or on a plan that isn't at 100% (below the
   * headroom threshold if the rotation chose the vendor), else it waits for the reset. On a satellite: a `spawn`
   * command. When only paused workers are in the way, they are parked (`giveWay`).
   */
  async function startQueued(d, { rescore = false } = {}) {
    const started = [];
    if (resetRefreshes || goalEngine.holds(d)) return started; // a goal killed, done, paused or out of budget (PRD "Software Factory" part 4)
    await readPlanSlots();
    endHeadroomStretch();
    const wantsGpu = db.prepare(`SELECT 1 FROM agents WHERE delegator = ? AND ${A.sql.queued()} AND host = 'hub' AND gpu = 1`).get(d);
    const hubGpu = wantsGpu ? Boolean(await Promise.resolve(host.gpuAvailable?.()).catch(() => false)) : false;
    if (resetRefreshes) return started;
    if (rescore) tx(db, () => rescoreQueue(d));
    for (;;) {
      const next = tx(db, () => {
        const drow = delegatorRow(d);
        const atCap = activeOf(d).length >= maxAgentsOf(drow);
        let a, place;
        const room = goalEngine.room(d); // a goal's point caps (PRD "Software Factory" part 4, Budget)
        // Unparking agents first: they were reported work that is needed again (PRD "Parking").
        for (const q of db.prepare(`SELECT * FROM agents WHERE delegator = ? AND ${A.sql.queued()} AND host = 'hub' ORDER BY ${A.sql.queueOrder()}`).all(d)) {
          if (manualResetWait(q)) continue;
          if (atCap && !A.reworkUnpark(q)) continue;
          const handover = handoverReview(q, room, drow, hubGpu);
          if (handover) { ({ a, place } = handover); break; }
          if (goalEngine.pointsCapped(q, room)) {
            const moved = !rescore || headroomGated(q) ? pointsRevendor(q, room, drow, hubGpu) : null;
            if (moved) { ({ a, place } = moved); break; }
            continue;
          }
          // Re-score queued and released plan tasks at start time (PRD "Balancing by headroom").
          if (headroomGated(q) && !changing.has(q.id)) {
            const picked = pickAtStart(q, room, drow, hubGpu, rescore);
            if (picked) { ({ a, place } = picked); break; }
            continue;
          }
          [place] = placements(q, drow, hubGpu);
          if (place) { a = q; break; }
        }
        if (!a) return null;
        kvDel(db, `reset-override:${a.id}`);
        if (place.name !== 'hub') {
          agents.spawn(a.id, { host: place.name, step: null, step_at: now(), step_error: null });
          hub.command(place.name, 'spawn', { agent: Object.fromEntries(SPAWN_FIELDS.map(k => [k, a[k] ?? null])), delegator: { id: d, gate: Boolean(drow.gate), automerge: Boolean(drow.automerge), nudge: Boolean(drow.nudge) } });
          return { ...a, remote: place.name };
        }
        if (place.endpoint) setLocalState(a.id, { endpoint: place.endpoint });
        const slot = slotsFor(a)[0];
        const dir = a.unpark && a.dir ? a.dir : `${host.workRoot}/${a.id}`;
        const billing = billingFor(a.vendor, a.model);
        agents.spawn(a.id, { slot, dir, billing, auto: null, step: null, step_at: now(), step_error: null });
        return { ...a, ...agentRow(a.id), auto: a.auto };
      });
      if (!next) {
        if (await refreshBeforeQuotaWait(d)) continue;
        if (await giveWay(d, hubGpu, rescore)) continue;
        announceHeadroom(d);
        return started;
      }
      started.push(next.id);
      if (next.remote) { log(`placed ${next.id} on ${next.remote}`); continue; }
      tracked(next, () => (next.unpark ? unparkLaunch(next) : launch(next)));
    }
  }

  let quotaWaitRefreshAt = 0;
  async function refreshBeforeQuotaWait(delegator) {
    const nowMs = Date.now();
    if (nowMs - quotaWaitRefreshAt < REFRESH_GAP_MS) return false;
    const queuedRows = db.prepare(`SELECT * FROM agents WHERE delegator = ? AND ${A.sql.queued()} AND host = 'hub' ORDER BY ${A.sql.queueOrder()}`).all(delegator);
    const heldForUsage = queuedRows.some(a => headroomGated(a)
      ? Boolean(headroomNote(a)) || exhausted(a.vendor, a.model)
      : a.vendor !== 'local' && billingFor(a.vendor, a.model) !== 'api' && exhausted(a.vendor, a.model));
    if (!heldForUsage) return false;
    quotaWaitRefreshAt = nowMs;
    await refreshAllUsage({ wakeQueue: false }).catch(e => { if (e.status !== 429) log(`usage before quota wait: ${e.message}`); });
    return true;
  }

  // ---------- usage (phase 4b) ----------
  /** Combines an agent's own usage/points with any rebaser workers spawned for its task (PRD "Cheap rebases"). */
  function taskSpendData(a) {
    const rows = [a, ...(a.role === 'rebaser' ? [] : db.prepare("SELECT usage, points_5h, points_week FROM agents WHERE role = 'rebaser' AND depends_on = ?").all(a.id))];
    let usage = null;
    let p5 = null, pw = null;
    for (const r of rows) {
      if (r.usage) {
        const u = typeof r.usage === 'string' ? JSON.parse(r.usage) : r.usage;
        if (!usage) usage = { ...u };
        else {
          usage.tokens_in = (usage.tokens_in || 0) + (u.tokens_in || 0);
          usage.tokens_out = (usage.tokens_out || 0) + (u.tokens_out || 0);
          usage.cache_read_tokens = (usage.cache_read_tokens || 0) + (u.cache_read_tokens || 0);
          if (u.cost_usd != null) usage.cost_usd = (usage.cost_usd || 0) + u.cost_usd;
          if (u.cost_estimated) usage.cost_estimated = true;
        }
      }
      if (r.points_5h != null) p5 = (p5 || 0) + r.points_5h;
      if (r.points_week != null) pw = (pw || 0) + r.points_week;
    }
    return { usage, points: { '5h': p5, week: pw } };
  }
  /** A report's spend line: this worker's own spend since its previous report; this one becomes the new mark. */
  function reportSpend(a) {
    const spent = taskSpendData(a);
    const key = `spend:mark:${a.id}`;
    const line = reportSpendLine({ ...spent, mark: JSON.parse(kvGet(db, key) || 'null'), rounds: tests.rounds(a.id) });
    kvSet(db, key, JSON.stringify(spendMark(spent)));
    return line;
  }
  /** The dashboard's per-task totals line (token economy): tokens, cost, window rise since launch, test rounds. */
  function spend(a) {
    const rounds = tests.rounds(a.id);
    const { usage } = taskSpendData(a);
    return spendLine({ usage, start: a.usage_start ? JSON.parse(a.usage_start) : null, now: windowSnapshot(db, a.vendor, a.model), rounds });
  }
  const live = (at) => !at || Date.parse(at) > Date.now();
  const hostUsageMatches = (vendor) => {
    const id = host.usageAccountId?.(null, vendor);
    return Boolean(id && slots().some(slot => host.usageAccountId?.(slot, vendor) === id));
  };
  /** One account per vendor across slots and hosts: take the newest reading of each window. */
  function allReadings() {
    const latest = new Map();
    const add = (r) => {
      const at = Date.parse(r.at);
      if (!Number.isFinite(at)) return;
      const key = `${r.vendor}\0${r.window}`;
      const previous = latest.get(key);
      if (!previous || at > previous.at || (at === previous.at && !r.host && r.used_pct > previous.reading.used_pct)) {
        latest.set(key, { at, reading: r });
      }
    };
    for (const r of db.prepare('SELECT vendor, window, used_pct, resets_at, at, slot FROM slot_usage ORDER BY slot').all()) add(r);
    // Host CLI readings count against routing only when its credential identifies the same vendor account.
    for (const vendor of ['claude', 'codex', 'agy']) {
      if (!hostUsageMatches(vendor)) continue;
      for (const r of db.prepare('SELECT vendor, window, used_pct, resets_at, at FROM host_usage WHERE vendor = ?').all(vendor)) add({ ...r, host: 'hub' });
    }
    if (hub && !satellite) {
      for (const { name, capabilities } of db.prepare('SELECT name, capabilities FROM hosts WHERE key_hash IS NOT NULL AND capabilities IS NOT NULL ORDER BY name').all()) {
        const limits = JSON.parse(capabilities)?.usage;
        if (!Array.isArray(limits)) continue;
        for (const r of limits) {
          if (typeof r?.vendor !== 'string' || typeof r.window !== 'string' || typeof r.at !== 'string' || !Number.isFinite(r.used_pct)) continue;
          const { vendor, window, used_pct, resets_at, at } = r;
          add({ vendor, window, used_pct, resets_at: typeof resets_at === 'string' ? resets_at : null, at, host: name });
        }
      }
    }
    const values = [...latest.values()];
    // A satellite can still advertise an old quota notice after the hub has observed a reset.
    return values.filter(({ reading: q }) => {
      const pool = q.window === '3p-quota' ? '3p' : q.window === 'quota' ? '' : null;
      if (pool == null) return true;
      const windows = values.filter(({ reading: r }) => r.vendor === q.vendor && windowPool(r.window) === pool && r.window !== 'quota' && r.window !== '3p-quota');
      return !windows.length || windows.some(w => w.at <= Date.parse(q.at)) || windows.some(w => w.reading.used_pct >= 100);
    }).map(r => r.reading);
  }
  const readings = (vendor) => allReadings().filter(r => r.vendor === vendor);
  /** The windows `model` draws from (agy's Claude/GPT models have their own) at `pct` or more that haven't reset yet. */
  const over = (vendor, model, pct) => readings(vendor).filter(r => windowPool(r.window) === poolOf(vendor, model) && r.used_pct >= pct && live(r.resets_at));
  /** The vendor's account is at 100% of one of the model's windows (until it resets). */
  const exhausted = (vendor, model) => over(vendor, model, 100).length > 0;

  // ---------- headroom & balancing (PRD "Balancing by headroom"; this host's readings only) ----------
  const reserveOf = (vendor) => reserveFor(cfg(), vendor);
  const resetSoonMinutes = () => cfg().resetSoonMin;
  const capOf = (vendor) => Math.max(0, 100 - reserveOf(vendor));
  const overReserve = (vendor, model) => over(vendor, model, capOf(vendor));
  const headroom = (vendor, model) => !overReserve(vendor, model).length;
  /** May a worker of this vendor (running `model`) start now? API billing ignores the plan windows. */
  const roomy = (vendor, model) => (vendor === 'local' ? localFree(model) : !refused(vendor, model) && (billingFor(vendor, model) === 'api' || (headroom(vendor, model) && planSignedIn(vendor, model))));
  const localReviewer = (a) => a?.role === 'review' && agentRow(a.depends_on)?.vendor === 'local';
  function returningReviewer(a) {
    if (a?.role !== 'review' || !a.dir) return null;
    const impl = agentRow(a.depends_on);
    return impl?.reviewer === a.id && impl.review_round >= 2 && impl.review_state === 'reviewing' ? impl : null;
  }
  const localReviewOpts = { tier: 1, allowTier: true, effort: 'low' };
  const autoOpts = (a) => json(a?.auto, null) || (localReviewer(a) || returningReviewer(a) ? localReviewOpts : null);
  /** True for unpinned and non-forced pinned spawns (both are held by reserve / re-scored at start); false for forced or unparking. */
  const headroomGated = (a) => localReviewer(a) || Boolean(returningReviewer(a)) || (Boolean(a.auto) && (!a.unpark || autoOpts(a)?.quota));
  /** True only for unpinned spawns (not explicit pins or forced spawns). */
  const isUnpinned = (a) => headroomGated(a) && !autoOpts(a)?.pinned;
  /** Safe effort computation when moving a task to another vendor (e.g. claude --effort high → agy which has no effortArgs). */
  const effortForMoved = (cfg, vendor, entry, requested) => effortFor(cfg, vendor, entry, cfg.vendors[vendor]?.effortArgs ? requested : undefined);
  /** Finished implementers' own-share points and run time for fits-until-reset estimates. */
  function costHistory() {
    return db.prepare(`
      SELECT a.vendor, a.model, a.difficulty, a.points_5h, a.points_week,
             a.created_at, a.updated_at, m.duration_s
      FROM agents a
      LEFT JOIN agent_metrics m ON m.agent = a.id
      WHERE a.role = 'impl'
        AND ${A.sql.merged('a')}
        AND COALESCE(a.billing, 'plan') != 'api'
        AND (a.points_5h IS NOT NULL OR a.points_week IS NOT NULL)
      ORDER BY a.updated_at DESC LIMIT 500
    `).all();
  }
  /** Active reset-scheduling override for queued agent `a`: `{ mode: 'wait', ... }` or `{ mode: 'now' }`, else null. */
  function resetOverride(a, nowMs = Date.now()) {
    if (!a?.id) return null;
    const ov = json(kvGet(db, `reset-override:${a.id}`), null);
    if (!ov) return null;
    if (ov.mode === 'wait' && (!ov.resets_at || Date.parse(ov.resets_at) <= nowMs)) {
      kvDel(db, `reset-override:${a.id}`);
      return null;
    }
    return ov;
  }
  function manualResetWait(a, nowMs = Date.now()) {
    if (!a || !A.queued(a) || a.host !== 'hub') return null;
    const ov = resetOverride(a, nowMs);
    if (ov?.mode !== 'wait') return null;
    return { vendor: ov.vendor, pool: ov.pool || '', window: ov.window, resets_at: ov.resets_at, manual: true, reason: 'held for reset' };
  }
  const isStartNow = (a, nowMs = Date.now()) => resetOverride(a, nowMs)?.mode === 'now';
  /** Earliest future window reset for `(vendor, model)`'s quota pool, else null. */
  function nextPoolReset(vendor, model, nowMs = Date.now()) {
    if (!vendor || vendor === 'local' || billingFor(vendor, model) === 'api') return null;
    const pool = poolOf(vendor, model);
    const next = readings(vendor)
      .filter(r => windowPool(r.window) === pool && r.resets_at && Date.parse(r.resets_at) > nowMs)
      .sort((x, y) => Date.parse(x.resets_at) - Date.parse(y.resets_at))[0];
    return next ? { vendor, pool, window: next.window, resets_at: next.resets_at } : null;
  }
  /** Common arguments for `balance.rankVendors`. */
  function balanceOpts(extra = {}) {
    const m = extra.cfg || models();
    return {
      cfg: m,
      readings: allReadings(),
      settings: cfg(),
      history: extra.history ?? costHistory(),
      resetSoonMin: 0,
      now: Date.now(),
      billing: (v, mod) => billingFor(v, mod),
      refused: (v, mod) => refused(v, mod),
      signedIn: (v, mod) => planSignedIn(v, mod),
      tieOrder: vendorsAfter(m, kvGet(db, 'rr_vendor')),
      localDownOverflow: kvGet(db, 'local:down-overflow') === '1',
      localOk: localUsableNow(m),
      ...extra,
    };
  }
  /** Evaluates `rankVendors` for a queued agent `a`, returning its ranked candidates and availability. */
  function rankForAgent(a, { room = goalEngine.room(a.delegator), allowLocal = false, except = null, ignoreFit = false, ignoreWait = false } = {}) {
    const cfg = models();
    if (returningReviewer(a)) return rankReturningReviewer(cfg, a, room, ignoreFit || isStartNow(a));
    if (localReviewer(a)) {
      return rankLocalReview(localReviewModels(cfg, a.dir ? a : null), {
        only: room?.room || null,
        ignoreFit: ignoreFit || isStartNow(a),
        tieOrder: [a.vendor, ...vendorsAfter(cfg, a.vendor)],
      });
    }
    const o = autoOpts(a) || {};
    const tier = o.tier ?? neededTier(cfg, { mode: o.mode, difficulty: o.difficulty, allowTier: Boolean(o.allowTier) })
      ?? cfg.vendors[a.vendor]?.models.find(m => m.id === a.model)?.tier ?? null;
    const hard = !o.paidOnly && (o.difficulty === 'hard' || (tier != null && tier >= 3));
    const where = a.unpark ? 'hub' : a.want_host || delegatorRow(a.delegator)?.host;
    const localOpt = allowLocal && !o.paidOnly && o.localFit !== false && (!where || where === 'hub')
      ? localCandidate({ queued: false, except, reserveRework: !A.reworkUnpark(a),
        difficulty: o.difficulty ?? a.difficulty ?? (o.mode === 'cheapest' ? 'easy' : 'normal'),
        maxTier: o.allowTier ? Infinity : maxTier(cfg) }) : null;
    const forceNow = ignoreFit || isStartNow(a);
    const resetSoonMin = !forceNow && !ignoreWait && (!where || where === 'hub') ? resetSoonMinutes() : 0;
    if (o.pinned && !(forceNow && localOpt && tier != null && tier <= 1 && (o.pinVendor || a.vendor) !== 'local')) {
      const pv = o.pinVendor || a.vendor;
      const pm = o.pinModel || a.model;
      return rankVendors(balanceOpts({
        cfg,
        resetSoonMin,
        ignoreFit: forceNow,
        pin: { vendor: pv, model: pm, tier },
        forceVendor: false,
        tier,
        hard,
        mode: o.mode || 'rule',
        difficulty: o.difficulty || 'normal',
        allowTier: Boolean(o.allowTier),
        effort: o.effort ?? null,
        only: room?.room || null,
        local: localOpt,
        localAllowed: allowLocal,
        tieOrder: vendorsAfter(cfg, kvGet(db, 'rr_vendor')),
      }));
    }
    // Unpinned: break ties by keeping a.vendor when it is still enabled and paid, avoiding pointless renames.
    const tieOrder = !vendorOff(a.vendor) && a.vendor !== 'local'
      ? [a.vendor, ...vendorsAfter(cfg, a.vendor).filter(v => v !== a.vendor)]
      : vendorsAfter(cfg, kvGet(db, 'rr_vendor'));
    return rankVendors(balanceOpts({
      cfg,
      resetSoonMin,
      ignoreFit: forceNow,
      fitWithoutHistory: Boolean(o.paidOnly),
      tier,
      hard,
      mode: o.mode || 'rule',
      difficulty: o.difficulty || 'normal',
      allowTier: Boolean(o.allowTier),
      exactTier: !o.paidOnly,
      effort: o.effort ?? null,
      only: room?.room || null,
      local: localOpt,
      localAllowed: allowLocal,
      tieOrder,
    }));
  }
  const queuedRank = (a) => {
    if (!headroomGated(a)) return null;
    if (!dashboardRankCache) return rankForAgent(a, { allowLocal: true, except: a.id });
    if (!dashboardRankCache.has(a.id)) dashboardRankCache.set(a.id, rankForAgent(a, { allowLocal: true, except: a.id }));
    return dashboardRankCache.get(a.id);
  };
  /** The active reset wait for queued hub agent `a` (manual override first, else balancer fit/resetSoon wait). */
  function effectiveResetWait(a, nowMs = Date.now()) {
    if (!A.queued(a) || a.host !== 'hub') return null;
    const pin = a.want_host || delegatorRow(a.delegator)?.host;
    if (pin && pin !== 'hub') return null;
    const manual = manualResetWait(a, nowMs);
    if (manual) return manual;
    return queuedRank(a)?.chosen?.resetWait || null;
  }
  /** Best vendor with headroom above its reserve for `start-now` (never spends a reserve), else null. */
  function startNowTarget(a) {
    if (!A.queued(a) || a.host !== 'hub') return null;
    if (headroomGated(a)) {
      const res = rankForAgent(a, { allowLocal: true, except: a.id, ignoreFit: true, ignoreWait: true });
      const c = res?.chosen;
      if (!c?.available || (c.local && !localFree(c.model, a.id, !A.reworkUnpark(a), c.endpoint))) return null;
      return { vendor: c.vendor, model: c.model, pool: c.pool || '' };
    }
    if (a.vendor === 'local' ? roomForLocalAgent(a, a.id).reason : !roomy(a.vendor, a.model)) return null;
    return { vendor: a.vendor, model: a.model, pool: poolOf(a.vendor, a.model) };
  }
  /** Structured wait + override metadata for a queued hub agent (dashboard cards/strips and `status --json`). */
  function resetWaitInfo(a, nowMs = Date.now()) {
    if (!A.queued(a) || a.host !== 'hub') return null;
    const pin = a.want_host || delegatorRow(a.delegator)?.host;
    if (pin && pin !== 'hub') return null;
    const w = effectiveResetWait(a, nowMs);
    if (w) {
      return {
        waiting: true,
        vendor: w.vendor,
        window: w.window,
        window_label: windowLabel(w.window, w.vendor),
        resets_at: w.resets_at,
        reason: w.reason || null,
        manual: Boolean(w.manual),
        start_now: startNowTarget(a),
      };
    }
    const next = nextPoolReset(a.vendor, a.model, nowMs);
    if (next) {
      return {
        waiting: false,
        vendor: next.vendor,
        window: next.window,
        window_label: windowLabel(next.window, next.vendor),
        resets_at: next.resets_at,
        manual: false,
        can_wait: true,
      };
    }
    return null;
  }
  /** `hauptling start-now <agent>`: start a waiting/queued task on the best vendor with headroom (never spends a reserve). */
  async function startNow({ agent }) {
    const a = mustAgent(agent);
    if (!A.queued(a)) throw new Error(`${a.id} is ${A.shown(a)}; only queued agents can be started now`);
    if (a.host !== 'hub') throw new Error(`${a.id} is on ${a.host}: start-now runs on the hub`);
    const target = startNowTarget(a);
    if (!target) {
      throw new Error(`Cannot start ${a.id} now: ${headroomGated(a) ? 'all eligible vendors are in reserve' : `${a.vendor} is in reserve`} (start-now never spends a reserve)`);
    }
    kvSet(db, `reset-override:${a.id}`, JSON.stringify({ mode: 'now' }));
    await startQueued(a.delegator);
    const id = mail.resolve(db, a.id);
    const cur = agentRow(id);
    return { id: cur.id, vendor: cur.vendor, model: cur.model, target: target.vendor, state: A.shown(cur), started: !A.queued(cur) };
  }
  /** `hauptling wait-reset <agent>`: hold any queued task for its vendor's next reset even when it would fit now. */
  async function waitReset({ agent }) {
    const a = mustAgent(agent);
    if (!A.queued(a)) throw new Error(`${a.id} is ${A.shown(a)}; only queued agents can wait for a reset`);
    if (a.host !== 'hub') throw new Error(`${a.id} is on ${a.host}: wait-reset runs on the hub`);
    if (a.vendor === 'local' || billingFor(a.vendor, a.model) === 'api') {
      throw new Error(`${a.id} runs on ${a.vendor} (${a.vendor === 'local' ? 'local' : 'API'}): no usage window reset to wait for`);
    }
    const next = nextPoolReset(a.vendor, a.model);
    if (!next) throw new Error(`No upcoming reset known for ${poolLabel(a.vendor, poolOf(a.vendor, a.model))}`);
    const wait = { ...next, manual: true, reason: 'held for reset' };
    kvSet(db, `reset-override:${a.id}`, JSON.stringify({ mode: 'wait', vendor: next.vendor, pool: next.pool, window: next.window, resets_at: next.resets_at }));
    armUsageReset();
    return { id: a.id, wait };
  }
  /** Windows resetting within ~60 min with unused headroom >= a typical task's cost that nothing queued will use. */
  function unusedHeadroomList(nowMs = Date.now()) {
    const raw = findUnusedHeadroom({
      cfg: models(),
      readings: allReadings(),
      settings: cfg(),
      history: costHistory(),
      now: nowMs,
      billing: (v, m) => billingFor(v, m),
      refused: (v, m) => refused(v, m),
      signedIn: (v, m) => planSignedIn(v, m),
    });
    if (!raw.length) return [];
    const usedPools = new Set();
    for (const q of db.prepare(`SELECT * FROM agents WHERE ${A.sql.queued()} AND host = 'hub'`).all()) {
      if (manualResetWait(q, nowMs)) continue;
      if (headroomGated(q)) {
        const chosen = queuedRank(q)?.chosen;
        if (chosen && !chosen.resetWait && !chosen.local && chosen.billing === 'plan') usedPools.add(`${chosen.vendor}\0${chosen.pool || ''}`);
      } else if (q.vendor !== 'local' && billingFor(q.vendor, q.model) === 'plan' && roomy(q.vendor, q.model)) {
        usedPools.add(`${q.vendor}\0${poolOf(q.vendor, q.model)}`);
      }
    }
    return raw.filter(u => !usedPools.has(`${u.vendor}\0${u.pool || ''}`));
  }
  /** Emits waking `[use-it]` at most once per window when unused headroom will expire within ~60 min. */
  async function checkUnusedHeadroom(nowMs = Date.now()) {
    if (satellite) return;
    const localRoomNow = localCandidate({ difficulty: 'easy', allowTier: true, queued: false });
    if (localRoomNow) {
      for (const row of db.prepare('SELECT b.* FROM backlog b JOIN delegators d ON d.id = b.delegator WHERE d.active = 1 ORDER BY b.created_at, b.id').all()) {
        const options = json(row.options, {});
        if ((options.difficulty || 'normal') !== 'easy' || (options.vendor && options.vendor !== 'local')) continue;
        try {
          const spawned = await spawn({ ...options, delegator: row.delegator, brief: row.brief, vendor: 'local', mode: options.mode || 'rule',
            difficulty: 'easy', allowTier: true, forceVendor: true, host: 'hub' });
          db.prepare('DELETE FROM backlog WHERE id = ?').run(row.id);
          emit(row.delegator, null, 'backlog-spawn', `Backlog task ${row.id} spawned as ${spawned.id} on a free local endpoint`, now(), { backlog: row.id, spawned: spawned.id, vendor: 'local' });
          break;
        } catch (e) { log(`backlog ${row.id}: ${e.message}`); }
      }
    }
    const items = unusedHeadroomList(nowMs);
    if (!items.length) return;
    const active = db.prepare('SELECT id FROM delegators WHERE active = 1').all().map(r => r.id);
    if (!active.length) return;
    for (const u of items) {
      const key = `use-it:${u.vendor}:${u.window}:${u.resets_at}`;
      if (kvGet(db, key)) continue;
      const queued = db.prepare('SELECT b.* FROM backlog b JOIN delegators d ON d.id = b.delegator WHERE d.active = 1 ORDER BY b.created_at, b.id').all();
      let consumed = false;
      for (const row of queued) {
        const options = json(row.options, {});
        if (options.vendor && options.vendor !== u.vendor) continue;
        try {
          const spawned = await spawn({ ...options, delegator: row.delegator, brief: row.brief, vendor: u.vendor,
            mode: options.mode || 'rule', difficulty: options.difficulty || 'normal', allowTier: true, forceVendor: true });
          db.prepare('DELETE FROM backlog WHERE id = ?').run(row.id);
          emit(row.delegator, null, 'backlog-spawn', `Backlog task ${row.id} spawned as ${spawned.id} for ${u.vendor}`, now(), { backlog: row.id, spawned: spawned.id, vendor: u.vendor });
          consumed = true;
          break;
        } catch (e) { log(`backlog ${row.id}: ${e.message}`); }
      }
      if (consumed) { kvSet(db, key, now()); continue; }
      kvSet(db, key, now());
      const text = formatUseIt(u, nowMs);
      for (const d of active) emit(d, null, 'use-it', text, now(), { vendor: u.vendor, pool: u.pool, window: u.window, pts: u.pts, resets_at: u.resets_at });
      log(`use-it ${text}`);
    }
  }
  /** The model each vendor would run for queued agent `a`: its own, or what balancing would pick elsewhere. */
  const modelsFor = (a) => (vendor) => {
    if (!a) return null;
    if (vendor === a.vendor) return a.model;
    const o = autoOpts(a);
    if (!o) return null;
    const m = models();
    const wantedTier = o.tier ?? neededTier(m, { mode: o.mode, difficulty: o.difficulty, allowTier: Boolean(o.allowTier) });
    const tier = wantedTier != null && !o.allowTier && hasVendorPrefer(m) ? clampVendorTier(m, wantedTier) : wantedTier;
    const hard = o.difficulty === 'hard' || (wantedTier != null && wantedTier >= 3);
    return modelForVendor(m, vendor, { tier, hard, hardList: hardListOf(cfg()), mode: o.mode, allowTier: Boolean(o.allowTier) })?.id ?? null;
  };
  /** No allowed vendor (that can start at all) has headroom, for `a`'s options if given. */
  function allFull() {
    const usable = enabledVendors(models()).filter(v => !refused(v, null));
    return usable.length > 0 && !usable.some(v => roomy(v, null));
  }
  const fullest = (rows) => rows.reduce((m, r) => (r.used_pct > m.used_pct ? r : m));
  /** "claude 91% 5h, codex 84% week; next reset 14:20": each full vendor, and when the first one has headroom again. */
  function headroomSummary(a = null) {
    const modelOf = modelsFor(a);
    const full = enabledVendors(models()).filter(v => !refused(v, modelOf(v))).map(v => [v, overReserve(v, modelOf(v))]).filter(([, rows]) => rows.length);
    // A vendor is free again when the last of its full windows resets.
    const free = full.filter(([, rows]) => rows.every(r => r.resets_at)).map(([, rows]) => Math.max(...rows.map(r => Date.parse(r.resets_at))));
    return `${full.map(([v, rows]) => `${v} ${Math.round(fullest(rows).used_pct)}% ${windowPool(fullest(rows).window) ? windowLabel(fullest(rows).window) : fullest(rows).window}`).join(', ')}; ${free.length ? `next reset ${clock(Math.min(...free))}` : 'reset time unknown'}`;
  }
  /**
   * Why a queued agent is held back on this host, else null: "waiting for plan (…)" when its model is above the
   * API ceiling and the plan can't take it, else "waiting for headroom (…)" when all allowed vendors are in reserve.
   */
  function headroomNote(a) {
    if (!A.queued(a) || a.host !== 'hub') return null;
    const pin = a.want_host || db.prepare('SELECT host FROM delegators WHERE id = ?').get(a.delegator)?.host;
    if (pin && pin !== 'hub') return null;
    const manual = manualResetWait(a);
    if (manual) return formatResetWait(manual);
    const rank = queuedRank(a);
    if (rank?.chosen?.resetWait) return formatResetWait(rank.chosen.resetWait);
    const full = rank?.allInReserve;
    if (aboveCeiling(a.vendor, a.model) && (full || (!isUnpinned(a) && (exhausted(a.vendor, a.model) || !planSignedIn(a.vendor, a.model))))) {
      const m = models();
      return `waiting for plan (${shortModel(a.model)} above API ceiling ${tierName(m, a.vendor, getUpTo(a.vendor))})`;
    }
    return full ? `waiting for headroom (${headroomSummary(a)})` : null;
  }
  /** The warning for a forced/pinned spawn whose vendor is in reserve or exhausted. */
  function headroomWarning(vendor, model, { forced = false } = {}) {
    if (vendor === 'local' || billingFor(vendor, model) === 'api' || headroom(vendor, model)) return null;
    const r = fullest(overReserve(vendor, model));
    return `warning: ${vendor} is at ${Math.round(r.used_pct)}% of its ${windowPool(r.window) ? windowLabel(r.window) : r.window} window${r.resets_at ? ` (resets ${clock(Date.parse(r.resets_at))})` : ''}; ${exhausted(vendor, model) ? 'the spawn waits for the reset' : forced ? 'starting there anyway (--force-vendor)' : 'starting there anyway, as you chose it'}`;
  }
  /** Candidate agent rows for queued agent `a` in ranked balance order (excluding `a`'s current vendor/model if `otherOnly`). */
  function* alternatives(a, { room = goalEngine.room(a.delegator), allowLocal = false, otherOnly = true, except = null, bestOnly = false } = {}) {
    const cfg = models();
    const o = autoOpts(a);
    if (!o) return;
    const res = rankForAgent(a, { room, allowLocal, except });
    const list = [];
    if (res.chosen?.local) list.push(res.chosen);
    const planReady = res.ranked.filter(c => !c.local && c.billing === 'plan' && c.available);
    const apiReady = planReady.length ? [] : res.ranked.filter(c => !c.local && c.billing === 'api' && !c.refused);
    list.push(...planReady, ...apiReady);
    // For a pinned task whose pinned vendor has headroom, only the pinned vendor itself is tried.
    const candidates = bestOnly || res.chosen?.resetWait || (o.pinned && res.chosen && !res.moved)
      ? (res.chosen ? [res.chosen] : [])
      : list.filter(c => !c.resetWait);
    for (const c of candidates) {
      if (otherOnly && c.vendor === a.vendor && c.model === a.model) continue;
      let entry, effort;
      try {
        entry = placementModel(cfg, c.vendor, c.model, c.endpoint);
        if (!o.allowTier) checkTier(cfg, c.vendor, entry, false);
        effort = effortForMoved(cfg, c.vendor, entry, o.effort ?? undefined);
      } catch (e) { log(`headroom: ${a.id} can't move to ${c.vendor}: ${e.message}`); continue; }
      yield { moved: { ...a, vendor: c.vendor, model: entry.id, effort, localEndpoint: c.endpoint }, candidate: c, res };
    }
  }
  const agentRoomy = (a) => (a.vendor === 'local' ? !roomForLocalAgent(a, a.id).reason : roomy(a.vendor, a.model));
  /** May this queued agent move to another vendor now? */
  const movableVendor = (a) => !changing.has(a.id) && headroomGated(a) && (stranded(a) || !agentRoomy(a));
  const disabledPin = (a) => autoOpts(a)?.pinned && vendorOff(a.vendor) && headroom(a.vendor, a.model);
  /**
   * Re-scores queued agent `a` at start time (PRD "Balancing by headroom") and picks the highest-ranked vendor
   * that can be placed now. Moves and renames when a different vendor/model wins.
   */
  function pickAtStart(a, room, drow, hubGpu, bestOnly) {
    const o = autoOpts(a);
    if (!o) return null;
    const where = a.want_host || drow.host;
    const allowLocal = !where || where === 'hub';
    // A queued local task whose local can't take work any more (last endpoint removed, worker job off) goes paid,
    // on any placement, as a fresh paid task would (PRD 2026-12-04).
    const localGone = a.vendor === 'local' && !localUsableNow(models());
    const off = isUnpinned(a) && (vendorOff(a.vendor) || localGone);
    // Pinned (non-forced) whose pinned vendor is disabled stays on it (matches `vendor disable` rule for explicit spawns).
    if (disabledPin(a) && !(isStartNow(a) && startNowTarget(a)?.vendor === 'local')) {
      const [place] = placements(a, drow, hubGpu);
      return place ? { a, place } : null;
    }
    for (const { moved, candidate, res } of alternatives(a, { room, allowLocal, otherOnly: false, except: a.id, bestOnly: bestOnly && allowLocal })) {
      const same = moved.vendor === a.vendor && moved.model === a.model;
      if (candidate.resetWait) {
        if (!same && !(a.vendor === 'local' && o.paidOnly)) shift(a, moved, null, formatResetWait(candidate.resetWait));
        return null;
      }
      const place = placements(moved, drow, hubGpu).find(p => same || off || p.name === 'hub');
      if (!place) continue;
      if (same) {
        if (moved.vendor !== 'local') kvSet(db, 'rr_vendor', moved.vendor);
        return { a, place };
      }
      const why = off
        ? localGone && !vendorOff('local') ? 'local is not usable now' : `${a.vendor} is disabled`
        : res.moved
          ? res.moved.reason
          : !agentRoomy(a)
            ? `headroom: ${a.vendor} is in reserve`
            : `headroom: ${candidate.vendor} scored higher (${formatScores(res)})`;
      if (moved.vendor !== 'local') kvSet(db, 'rr_vendor', moved.vendor);
      return shift(a, moved, place, why);
    }
    return null;
  }
  /** A reset or billing change can move queued rows even when every worker slot is occupied. */
  function rescoreQueue(d) {
    const drow = delegatorRow(d);
    const room = goalEngine.room(d);
    const queued = db.prepare(`SELECT * FROM agents WHERE delegator = ? AND ${A.sql.queued()} AND host = 'hub' ORDER BY ${A.sql.queueOrder()}`).all(d);
    for (const a of queued) {
      const where = a.want_host || drow.host;
      if (manualResetWait(a) || !headroomGated(a) || changing.has(a.id) || (where && where !== 'hub')) continue;
      if (a.vendor === 'local' && autoOpts(a)?.paidOnly) continue; // keep its id until paid placement is ready
      if (disabledPin(a)) continue;
      const [best] = alternatives(a, { room, allowLocal: true, except: a.id, bestOnly: true });
      if (!best || best.candidate.local) continue;
      const why = best.candidate.resetWait ? formatResetWait(best.candidate.resetWait) : best.res.moved?.reason || `headroom: ${formatScores(best.res)}`;
      shift(a, best.moved, null, why);
    }
  }
  /** Moves queued agent `a` to `moved`'s vendor and model (renamed when they changed): { a: moved, place }. */
  function shift(a, moved, place, why) {
    const { vendor, model, effort } = moved;
    db.prepare('UPDATE agents SET vendor = ?, model = ?, effort = ? WHERE id = ?').run(vendor, model, effort, a.id);
    log(`${why}: ${a.id} moves from ${a.vendor} to ${vendor} ${model}`);
    if (vendor !== a.vendor || model !== a.model) {
      Object.assign(moved, rename(moved));
      if (autoOpts(a)?.quota) {
        if (a.session_id) kvSet(db, `quota-session:${moved.id}`, a.id);
        update(moved.id, { session_id: null, usage_start: null });
      }
      emit(a.delegator, moved.id, 'renamed', `${a.id} → ${moved.id} (${why}, now ${vendor} ${model})`);
    }
    return { a: moved, place };
  }

  // ---------- giving way (PRD "Paused workers give way") ----------
  /** Could queued agent `a` start if the agents in `gone` held nothing? */
  function fitsWithout(a, drow, hubGpu, gone, bestOnly) {
    if (manualResetWait(a)) return false;
    if ((!A.reworkUnpark(a) && activeOf(a.delegator, gone).length >= maxAgentsOf(drow)) || goalEngine.pointsCapped(a)) return false;
    const rank = queuedRank(a);
    if (rank?.chosen?.resetWait) return false;
    const where = a.want_host || drow.host;
    if (bestOnly && (!where || where === 'hub') && rank && !disabledPin(a)) {
      if (changing.has(a.id) || !rank.chosen) return false;
      const { vendor, model } = rank.chosen;
      const same = vendor === a.vendor && model === a.model;
      return placements({ ...a, vendor, model, localEndpoint: rank.chosen.endpoint }, drow, hubGpu, gone).some(p => same || stranded(a) || p.name === 'hub');
    }
    if (placements(a, drow, hubGpu, gone).length) return true;
    return movableVendor(a) && [...alternatives(a)].some(({ moved, candidate }) => !candidate.resetWait && placements(moved, drow, hubGpu, gone).some(p => p.name === 'hub'));
  }
  /**
   * A queued agent of `d` held back only by limits that paused workers hold: those paused longest are parked, as
   * few as it takes. True when places were freed here (a satellite's come back with its state).
   */
  async function giveWay(d, hubGpu, bestOnly) {
    const chosen = tx(db, () => {
      const frozen = db.prepare(`SELECT * FROM agents WHERE ${A.sql.frozen()} AND slot IS NOT NULL ORDER BY COALESCE(paused_at, updated_at), rowid`).all()
        .filter(c => !changing.has(c.id) && !landing.merging(c.id) && !yielding.has(c.id) && (c.host === 'hub' || hub?.linked(c.host)));
      if (!frozen.length) return null;
      const drow = delegatorRow(d);
      for (const q of db.prepare(`SELECT * FROM agents WHERE delegator = ? AND ${A.sql.queued()} AND host = 'hub' ORDER BY ${A.sql.queueOrder()}`).all(d)) {
        const fits = (gone) => fitsWithout(q, drow, hubGpu, gone, bestOnly);
        const gone = new Set(yielding);
        if (fits(gone)) { if (gone.size) return null; continue; } // a place is on its way
        const take = [];
        for (const c of frozen) {
          take.push(c);
          gone.add(c.id);
          if (fits(gone)) break;
        }
        if (!fits(gone)) continue; // waiting for something else
        for (let i = take.length - 2; i >= 0; i--) { // drop those that were not in the way
          gone.delete(take[i].id);
          if (fits(gone)) take.splice(i, 1); else gone.add(take[i].id);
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
    if (!a || !A.frozen(a) || !a.slot || a.host !== 'hub') return false;
    const saved = await saveParkedSession(a);
    await host.stopWorker(a.slot, a.id, { paused: true });
    const cur = agentRow(id);
    if (!A.paused(cur)) return false;
    // A reported worker is an ordinary parked one from here; one mid-task resumes when unpaused.
    agents.giveWay(id, { idle: 0 });
    setStatus(id, `paused (parked): ${a.title}`.slice(0, STATUS_MAX));
    emit(a.delegator, id, 'parked', `${id} parked: ${why || `paused, slot needed by ${by}`}${saved.length ? '' : ' (no session saved: it will start fresh)'}. \`hauptling unpause ${id}\` queues it again.`);
    return true;
  }

  /** Why a queued agent has not started on this host, naming who holds the limit; null when that isn't known. */
  function blockerNote(a) {
    if (!A.queued(a) || a.host !== 'hub') return null;
    const drow = delegatorRow(a.delegator);
    if (!A.reworkUnpark(a)) {
      const active = activeOf(a.delegator);
      if (active.length >= maxAgentsOf(drow)) return `waiting: ${a.delegator} is at max_agents ${maxAgentsOf(drow)} (busy: ${active.join(', ')})`;
    }
    const gNote = goalEngine.blockerNote(a);
    if (gNote) return gNote;
    const pin = a.unpark ? 'hub' : a.want_host || drow.host;
    if (pin && pin !== 'hub') return !hostAcceptsWork(pin) && hub?.isPaused(pin) ? `waiting: ${pin} is paused` : null;
    if (headroomNote(a)) return null;
    if (stranded(a)) return `waiting: ${a.vendor} is disabled; it moves when an enabled vendor can take it`;
    if (mergingDep(a)) return `waiting: ${mergingDep(a)} is merging into ${a.base}`;
    const holders = (vendor) => db.prepare(`SELECT id, slot FROM agents WHERE slot IS NOT NULL AND host = 'hub' AND (? IS NULL OR vendor = ?) AND ${inActive} ORDER BY slot, id`).all(vendor, vendor);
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
    const branch = !a.unpark && a.branch === `hl/${old}` ? `hl/${id}` : a.branch;
    db.prepare('UPDATE agents SET id = ?, branch = ?, updated_at = ? WHERE id = ?').run(id, branch, now(), old);
    db.prepare('UPDATE identities SET identity = ?, family = ?, model = ? WHERE identity = ?').run(id, a.vendor, sanitizeModel(a.model), old);
    for (const [table, column] of [['agents', 'depends_on'], ['agents', 'reviewer'], ['reviews', 'agent'], ['reviews', 'reviewer'], ['status', 'identity'], ['mail', 'recipient'], ['mail', 'sender'], ['events', 'agent'], ['asks', 'agent'], ['tests', 'agent'], ['tests', 'requester'], ['aliases', 'new'], ['proposals', 'worker']]) {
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
    const queued = db.prepare(`SELECT * FROM agents WHERE ${A.sql.queued()} AND host = 'hub'`).all();
    if (!queued.some(a => headroomGated(a) && !manualResetWait(a) && headroomNote(a))) kvDel(db, 'headroom:stretch');
  }
  /** Once per stretch: one `[headroom]` event per delegator with a held spawn, and one notification. */
  function announceHeadroom(d) {
    const held = db.prepare(`SELECT * FROM agents WHERE delegator = ? AND ${A.sql.queued()} AND host = 'hub' ORDER BY ${A.sql.queueOrder()}`).all(d).find(a => headroomGated(a) && !manualResetWait(a) && headroomNote(a));
    if (!held) return;
    const told = JSON.parse(kvGet(db, 'headroom:stretch') || '[]');
    if (told.includes(d)) return;
    kvSet(db, 'headroom:stretch', JSON.stringify([...told, d]));
    const note = headroomNote(held);
    const text = note.startsWith('waiting for headroom')
      ? `All allowed vendors are in reserve (${headroomSummary(held)}): new spawns stay queued until one has headroom; running workers continue`
      : note.startsWith('waits for')
        ? `${held.id} ${note}; running workers continue`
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
    clearQuotaNotices(vendor, u.limits);
    return u;
  }

  // ---------- context rotation (PRD "Leaner long sessions", part C; delegators started with `delegator run`) ----------
  const contextPct = () => cfg().contextPct;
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
    if (pct == null || a.vendor === 'agy' || a.vendor === 'local' || a.host !== 'hub' || compacting.has(a.id)) return;
    const key = rotateKey(a.id);
    if (kvGet(db, key)) {
      if (pct < contextPct() / 2) kvDel(db, key); // a fresh session already
      return;
    }
    if (pct < contextPct() || !A.working(a)) return;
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
    if (!A.working(a)) {
      if (!A.blocked(a) && !A.pausedOrRestarting(a)) kvDel(db, key); // reported, ended, failed
      return false;
    }
    if (!a.idle || a.flow || changing.has(id) || fixWaking.has(id) || mail.unread(db, id)) return false;
    if (tests.open({ agent: id }).length) return false;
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
    const guardStats = (() => { try { return Object.fromEntries(Object.entries(JSON.parse(prev || '{}')).filter(([k]) => k.startsWith('guard:'))); } catch { return {}; } })();
    update(a.id, { usage: JSON.stringify({ ...u, ...guardStats, at: now() }) });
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
    const mark = json(kvGet(db, key), null);
    const pool = windowPool(l.window);
    const rows = db.prepare(`SELECT id, delegator, model, usage, state, container, paused_at, billing FROM agents WHERE vendor = ? AND slot IN (${group.map(() => '?').join(', ')}) AND COALESCE(host, 'hub') = 'hub'`).all(vendor, ...group)
      .filter(a => a.billing !== 'api' && poolOf(vendor, a.model) === pool && (A.engaged(a) || mark?.tokens?.[a.id] != null));
    const costs = Object.fromEntries(rows.map(a => [a.id, goals.agentSpend(json(a.usage, null)).tokens]));
    const r = goals.attribute(mark, { window: l.window, used_pct: Number(l.used_pct), resets_at: l.resets_at ?? null, at: now() }, costs);
    if (r.mark !== mark) {
      // Ended workers leave the mark once their share is taken.
      r.mark.tokens = Object.fromEntries(Object.entries(r.mark.tokens).filter(([id]) => A.engaged(rows.find(a => a.id === id))));
      kvSet(db, key, JSON.stringify(r.mark));
    }
    const period = goals.windowPeriod(l.window);
    if (period) {
      const column = period === 'week' ? 'points_week' : 'points_5h';
      for (const id of r.seen) db.prepare(`UPDATE agents SET ${column} = COALESCE(${column}, 0) + ? WHERE id = ?`).run(r.charges[id] || 0, id);
    }
    const charged = new Set();
    for (const [id, points] of Object.entries(r.charges)) {
      const gId = goalEngine.recordPoint(rows.find(a => a.id === id)?.delegator, { vendor, window: l.window, signin, period: r.period, points });
      if (gId) charged.add(gId);
    }
    for (const id of charged) later(`goal ${id}: points`, () => goalEngine.checkBudget(id));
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
    clearQuotaNotices(vendor, limits);
    if (limits.length) {
      armUsageReset();
      later('unused headroom', () => checkUnusedHeadroom());
    }
  }

  /** A fresh complete pool reading below 100% supersedes an older screen quota notice. */
  function clearQuotaNotices(vendor, limits) {
    for (const pool of new Set(limits.map(l => windowPool(l.window)))) {
      const windows = limits.filter(l => windowPool(l.window) === pool);
      if (!windows.length || windows.some(l => Number(l.used_pct) >= 100)) continue;
      const quota = pool ? `${pool}-quota` : 'quota';
      const notices = db.prepare('SELECT slot, at FROM slot_usage WHERE vendor = ? AND window = ?').all(vendor, quota);
      for (const notice of notices) {
        const newer = windows.every(l => {
          const rows = db.prepare('SELECT at, used_pct FROM slot_usage WHERE vendor = ? AND window = ?').all(vendor, l.window);
          if (hostUsageMatches(vendor)) rows.push(...db.prepare('SELECT at, used_pct FROM host_usage WHERE vendor = ? AND window = ?').all(vendor, l.window));
          const s = rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
          return s && Number(s.used_pct) < 100 && Date.parse(s.at) > Date.parse(notice.at);
        });
        if (newer) db.prepare('DELETE FROM slot_usage WHERE slot = ? AND vendor = ? AND window = ? AND at = ?')
          .run(notice.slot, vendor, quota, notice.at);
      }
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
    if (!A.blocked(a) || first) {
      agents.block(a.id);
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
      kvDel(db, `watch:${a.id}`);
      log(`sign-in lost ${a.id}: restarting with the current ${a.vendor} sign-in`);
      try {
        await restart({ agent: a.id });
        emit(a.delegator, a.id, 'signin-lost', `${a.id} was signed out of ${a.vendor}${s.told ? '' : ' (another worker sharing the sign-in refreshed it first)'}; restarted with the current sign-in`);
      } catch (e) { log(`sign-in lost ${a.id}: restart failed: ${e.message}`); }
      return;
    }
    if (s.told) return;
    kvSet(db, key, JSON.stringify({ stamp: s.stamp ?? null, told: now() }));
    kvSet(db, `watch:${a.id}`, JSON.stringify({
      cause: 'prompt on screen',
      what: `signed out of ${a.vendor}`,
      todo: `sign in again (\`hauptling login ${own} ${a.vendor}\`)`,
      since: Date.now(),
      minutes: QUIET_BUDGETS.prompt,
      park: { kind: 'login', label: 'signed out' },
    }));
    agents.block(a.id);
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
    if (vendor === 'agy') { const p = detectAgyPlan(payload); if (p) kvSet(db, 'plan:agy', p); }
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
    for (const a of db.prepare(`SELECT * FROM agents WHERE vendor = 'codex' AND slot IS NOT NULL AND host = 'hub' AND ${A.sql.atWork()}`).all()) {
      try {
        // Workers sharing a sign-in write their logs into one dir: only this session's log is this agent's.
        // A reviewer's new round without a session yet would read the log of its last round.
        if (!a.session_id && (sharers(a.slot, 'codex').length > 1 || (a.role === 'review' && agentRow(a.depends_on)?.review_round > 1))) continue;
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
    const w = db.prepare(`SELECT id, slot FROM agents WHERE slot IS NOT NULL AND vendor = ? AND host = 'hub' AND ${inActive}`).all(vendor).find(a => a.slot === slot || group.includes(a.slot));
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
      armUsageReset();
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
  async function refreshVendor(vendor, timeoutMs, { wakeQueue = true } = {}) {
    const skipped = (note) => ({ vendor, status: 'skipped', note });
    // A running Codex worker's session log is free to read, whether or not a slot is free to ask.
    if (vendor === 'codex') await refreshUsage({ force: true });
    if (getKey(vendor) && !getBudget(vendor) && !getUpTo(vendor)) return skipped('billed on an API key: no plan windows');
    const hostReading = hostUsageMatches(vendor) ? db.prepare('SELECT MAX(at) at FROM host_usage WHERE vendor = ?').get(vendor)?.at : null;
    if (hostReading && Date.now() - Date.parse(hostReading) < 15 * 60e3) {
      return { vendor, status: 'skipped', note: 'host usage reading is fresh', source: 'host' };
    }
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
      probe.finally(() => {
        release();
        if (wakeQueue) later('start queued after a usage refresh', startAll);
      }).catch(() => {});
      let timer;
      const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs); });
      const limits = parseProbe(vendor, await Promise.race([probe, late]).finally(() => clearTimeout(timer)));
      if (vendor === 'agy' && limits.plan) kvSet(db, 'plan:agy', limits.plan);
      recordSlotUsage(slot, vendor, limits);
      return { vendor, status: 'ok', slot, limits, plan: vendorPlan(vendor), reserve: reserveOf(vendor) };
    }
    return skipped(`refreshes while a worker runs (every signed-in slot is busy: ${why})`);
  }

  /** Plan type detected from the slot sign-in (claude/codex) or agy usage readings; never tokens. */
  function vendorPlan(vendor) {
    if (vendor === 'agy') return kvGet(db, 'plan:agy') || null;
    try { return host.slotPlan?.(slots(), vendor) || null; } catch { return null; }
  }
  /** Current per-vendor plan, reserve, and window pace scores (for `hauptling usage` and the dashboard). */
  function usageSummary() {
    const m = models();
    const nowMs = Date.now();
    const latest = allReadings();
    const resetWaits = db.prepare(`SELECT * FROM agents WHERE ${A.sql.queued()} AND host = 'hub' ORDER BY priority, id`).all()
      .flatMap(a => {
        const wait = effectiveResetWait(a, nowMs);
        return wait ? [{ id: a.id, ...wait }] : [];
      });
    const unused = unusedHeadroomList(nowMs);
    return {
      vendors: ['claude', 'codex', 'agy'].map(vendor => {
        const reserve = reserveOf(vendor);
        const enabled = !vendorOff(vendor);
        const plan = vendorPlan(vendor);
        const sampleModel = m.vendors[vendor]?.models?.[0]?.id ?? null;
        const billing = sampleModel ? billingFor(vendor, sampleModel) : 'plan';
        const vReadings = latest.filter(r => r.vendor === vendor);
        const pools = [''];
        if (vendor === 'agy' && vReadings.some(r => windowPool(r.window) === THIRD_PARTY)) pools.push(THIRD_PARTY);
        return {
          vendor,
          enabled,
          vendorPrefer: vendorPreferOf(m, vendor),
          plan,
          billing,
          reserve,
          cap: Math.max(0, 100 - reserve),
          waiting: resetWaits.filter(r => r.vendor === vendor).length,
          unused: unused.filter(u => u.vendor === vendor),
          limits: vReadings.map(({ vendor: _vendor, ...r }) => r),
          pools: pools.map(pool => scorePool(vReadings, { vendor, pool, reserve, now: nowMs })),
        };
      }),
      hard: hardListOf(cfg()),
      reserve: cfg().reserve,
      nextResets: nextUsageResets(nowMs),
      resetWaits,
    };
  }

  function nextUsageResets(since) {
    const enabled = new Set(enabledVendors(models()));
    return allReadings().filter(r => enabled.has(r.vendor) && Date.parse(r.resets_at) > since)
      .map(({ vendor, window, resets_at }) => ({ vendor, window, resets_at }))
      .sort((a, b) => Date.parse(a.resets_at) - Date.parse(b.resets_at));
  }

  let resetTimer;
  let resetAfter = Date.now();
  let resetRefreshes = 0;
  function armUsageReset() {
    clearTimeout(resetTimer);
    const nowMs = Date.now();
    // Retain a due reset when a new reading arrives just before its timer callback.
    resetAfter = Math.min(resetAfter, nowMs);
    const resets = nextUsageResets(resetAfter);
    const next = resets[0];
    if (!next) { resetAfter = Infinity; return; }
    const ms = Date.parse(next.resets_at);
    resetAfter = Math.min(ms - 1, nowMs);
    resetTimer = setTimeout(() => {
      const elapsed = Date.now();
      const vendors = new Set(resets.filter(r => Date.parse(r.resets_at) <= elapsed).map(r => r.vendor));
      resetAfter = elapsed;
      armUsageReset();
      if (!vendors.size) return;
      resetRefreshes++;
      later('rebalance after usage reset', async () => {
        try { await Promise.all([...vendors].map(v => refreshReading(v, REFRESH_TIMEOUT_MS))); }
        finally { resetRefreshes--; }
        if (!resetRefreshes) await startAll({ rescore: true });
      });
    }, Math.min(2 ** 31 - 1, Math.max(0, ms - nowMs)));
    resetTimer.unref?.();
  }

  let refreshedAt = -Infinity;
  /** vendor → the last refresh's { status, note, at }, for the Usage page. */
  const refreshed = new Map();
  const lastRefresh = (vendor) => refreshed.get(vendor) || null;
  const refreshing = new Map();
  /** The Usage page and the reset timer share an in-flight probe for a vendor. */
  function refreshReading(vendor, timeoutMs, { wakeQueue = true } = {}) {
    if (!refreshing.has(vendor)) {
      const probe = (async () => {
        let r;
        try { r = await refreshVendor(vendor, timeoutMs, { wakeQueue }); }
        catch (e) { r = { vendor, status: 'failed', note: shortError(e.message) }; log(`usage refresh ${vendor}: ${r.note}`); }
        refreshed.set(vendor, { status: r.status, note: r.note || null, at: now() });
        return r;
      })().finally(() => refreshing.delete(vendor));
      refreshing.set(vendor, probe);
    }
    return refreshing.get(vendor);
  }
  /** Asks every vendor for its current 5h/week usage, in parallel; at most once per `REFRESH_GAP_MS`. */
  async function refreshAllUsage({ timeoutMs = REFRESH_TIMEOUT_MS, wakeQueue = true } = {}) {
    const wait = Math.ceil((refreshedAt + REFRESH_GAP_MS - Date.now()) / 1000);
    if (wait > 0) throw Object.assign(new Error(`Usage was just refreshed; try again in ${wait} s`), { status: 429 });
    refreshedAt = Date.now();
    const vendors = await Promise.all(['claude', 'codex', 'agy'].map(v => refreshReading(v, timeoutMs, { wakeQueue })));
    return { vendors };
  }

  let usageRefreshTimer = null;
  function startUsageRefreshTimer({ setIntervalFn = setInterval } = {}) {
    if (usageRefreshTimer) return usageRefreshTimer;
    usageRefreshTimer = setIntervalFn(() => {
      return refreshAllUsage().catch(e => { if (e.status !== 429) log(`scheduled usage refresh: ${e.message}`); });
    }, 15 * 60e3);
    usageRefreshTimer.unref?.();
    return usageRefreshTimer;
  }

  async function cloneWorker(a, { restart = false } = {}) {
    step(a.id, 'cloning');
    const def = await clone.make(a);
    const base = a.base || def;
    // Saved as soon as it is known: a start cut short after this still leaves a row report and recovery can use.
    if (base !== a.base && agentRow(a.id)?.base !== base) update(a.id, { base });
    // Recheck queued dependency heads before using any of them as a checkout ref.
    if (!restart && a.stack && !a.stack_base) return checkoutStack({ ...a, base });
    let from = restart && await clone.pushed(a) ? a.branch : a.start_from || base;
    if (from === a.start_from && !(await clone.has(a, `origin/${from}`))) from = await startFromGone(a, base);
    await clone.checkout(a, from, { fetch: false });
    return { ...a, base };
  }

  /**
   * A start branch that is gone from origin (its dependency's merge deleted it, and the broker may not have recorded
   * `merged` yet): base, when GitHub merged that dependency and base has its merge commit. Else it fails, naming them.
   */
  async function startFromGone(a, base) {
    const dep = db.prepare('SELECT * FROM agents WHERE branch = ? AND id != ? ORDER BY rowid DESC LIMIT 1').get(a.start_from, a.id);
    const baseRef = `origin/${base}`;
    await clone.fetch(a, base).catch(() => {});
    if (dep?.sha && await clone.contains(a, dep.sha, baseRef)) return base;
    const slug = githubSlug(a.repo);
    if (dep?.pr_number && slug) {
      const pr = await github.prView(slug, dep.pr_number).catch(() => null);
      if (pr?.state === 'MERGED' && pr.mergeCommit?.oid && await clone.contains(a, pr.mergeCommit.oid, baseRef)) return base;
    }
    throw new Error(`${dep?.task || dep?.id || 'The dependency'} built on branch ${a.start_from}, which is gone from origin, and its work is not on ${base}`);
  }

  async function workerOptions(a, { restart = false, newClone = !restart, unpark = null, fresh = false, fixBrief: fixText = null, interactiveResume = false } = {}) {
    const preamble = unpark?.quota ? `Your worker was parked after a usage-limit notice (${unpark.quota}). Check the working tree for unfinished work and continue the task.`
      : fresh ? ROTATE_PREAMBLE : unpark ? (unpark.paused ? UNPAUSE_PREAMBLE : UNPARK_PREAMBLE) : RESTART_PREAMBLE;
    const cfg = models();
    const entry = placementModel(cfg, a.vendor, a.model, a.vendor === 'local' && localEndpoint(a, cfg));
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
    // A reviewer starting a later round fresh has nothing to continue: its round brief stands alone.
    const impl = a.role === 'review' && !a.session_id ? agentRow(a.depends_on) : null;
    const preface = restart && !(impl && previousReview(impl)) ? preamble : null;
    const head = (text) => (preface ? `${preface}\n\n${text}` : text);
    const baseBrief = head(brief);
    // Kept out of git (and so out of commitFor's `add -A`): the brief, and pnpm's store, which pnpm puts in /work
    // because the clone is a different mount from the worker's home.
    const exclude = `printf '%s\\n' ${CLONE_EXCLUDES.join(' ')} >> "$1/.git/info/exclude"`;
    await host.run(a.slot, ['sh', '-c', `mkdir -p "$(dirname "$0")" && cat > "$0"${newClone ? ` && ${exclude}` : ''}`, briefPath, a.dir],
      { input: fixText ?? baseBrief });
    // The facts run in the new container before the CLI starts (`beforeLaunch`), then the brief is written again with them.
    const beforeLaunch = ctx && !ctx.facts ? async () => {
      step(a.id, 'computing review facts');
      const facts = await factsWithin(a);
      const again = briefText({ ...a, codegraph: cg, ctx: { ...ctx, facts, factsLate: !facts } });
      await host.run(a.slot, ['sh', '-c', 'cat > "$0"', briefPath], { input: head(again) });
    } : !fixText && a.vendor === 'local' && cg && host.workerExec && !['plan', 'verify', 'score', 'review', 'tests'].includes(a.role) ? async () => {
      step(a.id, 'finding relevant code');
      const relevant = await localRelevantContext(a.brief, (argv, timeout) => host.workerExec(a.id, argv, { timeout }).then(x => x.stdout, () => ''), { baseBrief });
      if (!relevant) return;
      const again = briefText({ ...a, codegraph: cg, relevant });
      await host.run(a.slot, ['sh', '-c', 'cat > "$0"', briefPath], { input: head(again) });
    } : undefined;
    if (a.role === 'score') await writeScoreFiles(a);
    await writeMapFiles(a).catch(e => log(`map files ${a.id}: ${e.message}`));
    const prompt = preface ? `${preface}\n${START_PROMPT}` : START_PROMPT;
    const argv = launchArgv(cfg, a.vendor, entry, prompt, a.effort);
    const args = argv.filter(arg => arg !== prompt);
    let resumeArgv;
    if (restart && a.session_id && !fresh) {
      const again = interactiveResume ? null : unpark?.quota ? preamble : unpark?.paused ? UNPAUSE_PREAMBLE : unpark?.mail ? UNPARK_PROMPT : RESUME_PROMPT;
      const tail = again ? [again] : [];
      if (a.vendor === 'claude') resumeArgv = [...args, '--resume', a.session_id, ...tail];
      if (a.vendor === 'codex') resumeArgv = [args[0], 'resume', ...args.slice(1), a.session_id, ...tail];
      if (a.vendor === 'local') resumeArgv = [...args, '--session', a.session_id, ...tail];
    }
    const egress = await repoEgress(a.repo, a.base);
    return { slot: a.slot, id: a.id, dir: a.dir, vendor: a.vendor, repo: a.repo, egress, apiKey: a.billing === 'api', argv, resumeArgv, onStep: (text) => step(a.id, text), beforeLaunch,
      mcp, codegraphCache: cg ? codegraph.cacheDir(a.repo) : null,
      env: { HAUPTLING_AGENT: a.id, HAUPTLING_TOKEN: a.token, HAUPTLING_BROKER: workerUrl,
        ...(process.env.HAUPTLING_MACHINE ? { HAUPTLING_MACHINE: process.env.HAUPTLING_MACHINE } : {}), // its status line's first field
        // A pi worker's endpoint and models, for its models.json (written by `hauptling prepare local`).
        ...(a.vendor === 'local' ? { HAUPTLING_LOCAL: workerLocalEnv(cfg.vendors.local, a.model, entry.endpoint), HAUPTLING_LOCAL_TURNS: String(localTurns()) } : {}),
        // A goal's planner keeps its prompt cache an hour, so a wake within goals.WARM_MS resumes warm (PRD "Software Factory" part 4).
        // Claude Code's own default is 1 h on a subscription within its limits but 5 min on an API key.
        ...(a.role === 'plan' && a.vendor === 'claude' ? { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' } : {}) } };
  }

  // ---------- starts that never stay stuck (PRD "Starts never stay stuck") ----------
  /** Runs a start in the background, known to this process; a start that throws fails the agent (unless it moved on meanwhile). */
  function tracked(a, fn) { // never rejects
    launching.add(a.id);
    return Promise.resolve().then(fn).catch(async e => {
      const cur = agentRow(a.id);
      if (!A.starting(cur)) {
        log(`start ${a.id} (${A.shown(cur)} meanwhile): ${e.message}`);
        if (cur && A.finished(cur)) await abandon(cur);
        return;
      }
      failStart(cur, `spawn failed: ${e.message}`, `${a.id} failed to start: ${e.message}`, shortError(e.message));
    }).finally(() => launching.delete(a.id));
  }
  /** A start that can't go on: `failed`, its tests cancelled, `[failed]` to the delegator, the slot to the next queued agent. */
  function failStart(a, why, text, stepError = shortError(why), data = { cause: 'failed', error: String(why).slice(0, 400) }) {
    agents.fail(a.id, { report: String(why).slice(0, 600), step_error: stepError, idle: 0 });
    cancelAgentTests(a.id, 'failed');
    emit(a.delegator, a.id, 'failed', text, now(), data);
    emitPlanSpawnFailure(a, why);
    if (a.role === 'rebaser') {
      const impl = agentRow(a.depends_on);
      if (impl && A.reported(impl)) wakeImplAfterRebaser(impl, a.id, `Rebaser ${a.id} failed to start (${why})`).catch(e => log(`rebaser fallback ${impl.id}: ${e.message}`));
    }
    startQueued(a.delegator).catch(e => log(`start ${a.delegator}: ${e.message}`));
  }
  function emitPlanSpawnFailure(a, error) {
    if (!A.spawning(a) || a.unpark || !a.plan || !a.task) return;
    if (a.role === 'tests') {
      const impl = taskAgent(a.plan, a.task);
      if (A.waiting(impl) && impl.depends_on === a.id) {
        const report = `Test writer ${a.id} failed to start: ${shortError(error)}`;
        agents.fail(impl.id, { report, step_error: report, idle: 0 });
        setStatus(impl.id, report.slice(0, STATUS_MAX));
      }
    }
    emit(a.delegator, a.id, 'plan-step-failed',
      `${a.id} (plan ${a.plan}, task ${a.task}): ${shortError(error)}. Retry the failed task with \`hauptling plan retry ${a.plan} ${a.task}\`.`,
      now(), { plan: a.plan, task: a.task, error: String(error).slice(0, 400) });
  }
  /** A start that ran on after its agent was failed (watchdog) or killed: the container it made goes, and a killed one's clone. */
  async function abandon(a) {
    log(`start of ${a.id} ran on after it was ${A.shown(a)}: removing its container`);
    if (!a.slot) return;
    await host.stopWorker(a.slot, a.id).catch(e => log(`stop ${a.id}: ${e.message}`));
    if (A.killed(a) && a.dir) await clone.remove(a).catch(() => {});
  }
  /** Before a start's next step: true (and cleaned up) when the agent was failed or killed meanwhile. */
  async function ended(id) {
    const cur = agentRow(id);
    if (!A.finished(cur)) return false;
    await abandon(cur);
    return true;
  }
  /** After a start's last step: may it mark the agent up? Not when it was failed or killed, or proven alive (and moved on) meanwhile. */
  async function stillStarting(a) {
    const cur = agentRow(a.id);
    if (A.starting(cur)) return true;
    if (A.finished(cur)) await abandon(cur);
    else update(a.id, { ...STARTED, base: cur.base || a.base });
    return false;
  }
  /**
   * A merge into the repo's default branch queues a full run on it at low priority (PRD "[main-red]"). `sha` is the
   * commit that landed on the base branch (a squash merge's or a merge commit's), never the PR head: that may be gone.
   */
  async function mainRun(a, sha) {
    // A stacked merge into another branch is not main; an unknown default branch (no origin/HEAD) counts as main.
    const trunk = await clone.defaultBranch(a).catch(() => null);
    if (trunk && trunk !== a.base) return;
    if (!sha) { log(`main run ${a.id}: no merge commit to test on ${a.base}`); return; }
    tests.request({ agent: a.id, requester: 'hauptling', sha, branch: a.base, purpose: 'main' });
  }
  /** The base branch: the row's, else the clone's default branch (a start cut short before it was recorded). */
  async function baseOf(a) {
    if (a.base) return a.base;
    return (await clone.defaultBranch(a)) || a.base;
  }
  /** A starting agent whose CLI is up: `working` (`blocked` with an open question), start fields cleared. */
  async function promote(a) {
    const open = db.prepare('SELECT 1 FROM asks WHERE agent = ? AND answered_at IS NULL').get(a.id);
    const to = open || asking(a.id) ? agents.block : a.unpark && peerWoken(a.id) ? agents.report : agents.work;
    to(a.id, { ...STARTED, unpark: null, idle: 0, base: await baseOf(a), usage_start: a.usage_start ?? JSON.stringify(windowSnapshot(db, a.vendor, a.model)) });
    const { state } = agentRow(a.id);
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
    // A restart or compaction in flight here: the old CLI may still be talking; that flow decides.
    const eligible = (row) => A.starting(row) && !changing.has(id) && !compacting.has(id);
    let a = agentRow(id);
    if (!eligible(a)) return;
    if (!CLI_LAUNCHED.has(a.step)) {
      // CodeGraph and other setup commands can call in through the guarded shell before tmux starts.
      if (!launchingCli(a.step) || !(await host.tmuxAlive(a.slot, id))) return;
      const current = agentRow(id);
      if (!eligible(current) || (!CLI_LAUNCHED.has(current.step) && (current.step !== a.step || current.step_at !== a.step_at))) return;
      a = current;
    }
    const state = await promote(a);
    log(`${id} was ${A.shown(a)} (${a.step || 'no step'}) but its worker called in: now ${state}`);
    if (A.restarting(a)) await releaseHeldWork(id);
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
      if (A.restarting(a)) await releaseHeldWork(a.id);
      return { adopted: a.id, state };
    }
    log(`recovering ${a.id}: ${A.shown(a)}${a.unpark ? ' (unpark)' : ''} at ${a.step || 'no step'}, CLI ${cli}; continuing the start on ${a.slot}`);
    return { continued: a.id, cli, run: tracked(a, () => continueStart(a, cli)) };
  }
  /** The rest of a start cut short: the clone reused, one container (its fixed name), the CLI started. */
  async function continueStart(a, cli) {
    if (A.spawning(a) && a.unpark) return unparkLaunch(a);
    const restart = A.restarting(a);
    let newClone = false;
    const there = await clone.presence(a);
    const tree = there === 'clone';
    if (!restart && (!a.step || a.step === 'cloning' || !tree)) {
      // No work in it yet: the clone is made again from scratch, one retry (a broker restart can cut a clone short).
      a = await cloneWorker(a).catch(e => {
        log(`recovering ${a.id}: clone failed (${e.message}); cloning again`);
        return cloneWorker(a);
      });
      newClone = true;
    } else if (!tree) {
      if (there === 'other') throw new Error(`${a.dir} is not a git work tree`);
      a = await cloneWorker(a, { restart: true });
      newClone = true;
    } else a = { ...a, base: await baseOf(a) };
    if (await ended(a.id)) return;
    const options = await workerOptions(a, { restart, newClone });
    const prepared = ['dead', 'none'].includes(cli) && preparedStep(a.step);
    const reused = prepared && await host.restartWorker(options);
    if (!reused) await host.startWorker(options);
    if (!(await stillStarting(a))) return;
    update(a.id, { ...STARTED, base: a.base, usage_start: a.usage_start ?? JSON.stringify(windowSnapshot(db, a.vendor, a.model)) });
    refreshAgent(a, 'work', 0);
    log(`recovered ${a.id}: start continued on ${a.slot}`);
    if (restart) {
      emit(a.delegator, a.id, 'restarted', `${a.id} restarted`);
      await releaseHeldWork(a.id);
    }
  }
  /** Broker start: every agent on this host left starting by the process before. */
  async function recoverStarts() {
    const out = [];
    for (const a of db.prepare(`SELECT * FROM agents WHERE host = 'hub' AND ${A.sql.starting()}`).all()) {
      if (launching.has(a.id) || changing.has(a.id)) continue;
      out.push(await resumeStart(a).catch(e => { log(`recover ${a.id}: ${e.message}`); return { error: a.id }; }));
    }
    return out;
  }
  /** The minute watchdog: a start past its step's limit fails, its container goes, its clone stays (for `restart`). */
  async function watchStarts(at) {
    for (const a of db.prepare(`SELECT * FROM agents WHERE host = 'hub' AND ${A.sql.starting()}`).all()) {
      const since = Date.parse(a.step_at || a.updated_at);
      if (!(at - since >= startLimit(a.step) * 60e3)) continue;
      const why = `stuck at ${a.step || 'starting'} for ${Math.floor((at - since) / 60e3)} min`;
      log(`watchdog ${a.id}: ${why}`);
      agents.fail(a.id, { report: `start failed: ${why}`, step_error: why, idle: 0 });
      cancelAgentTests(a.id, 'failed');
      if (a.slot) await host.stopWorker(a.slot, a.id).catch(e => log(`stop ${a.id}: ${e.message}`));
      emit(a.delegator, a.id, 'failed', `${a.id} failed: ${why}. \`hauptling restart ${a.id}\` continues it (clone and branch kept), or spawn it again.`, now(), { cause: 'start-stuck', step: a.step || 'starting' });
      emitPlanSpawnFailure(a, why);
      await startQueued(a.delegator).catch(e => log(`start ${a.delegator}: ${e.message}`));
    }
  }

  // ---------- standing checks (PRD "Standing checks") ----------
  /** A worker whose container is gone: relaunched by the `restart` path; if that throws, `failed` with the reason. */
  const relaunch = (a, reason) => restart({ agent: a.id, reason }).catch(e => {
    if (/lifecycle action in progress/.test(e.message)) return log(`reconcile ${a.id}: relaunch skipped: ${e.message}`);
    const cur = agentRow(a.id);
    if (!cur || A.finished(cur)) return;
    log(`reconcile ${a.id}: relaunch failed: ${e.message}`);
    failAgent(cur, `container gone; relaunch failed: ${e.message}`, `${a.id} failed: its container was gone and relaunching it failed: ${shortError(e.message)}. \`hauptling restart ${a.id}\` tries again (clone and branch kept), or spawn it again.`);
  });
  /** `failed` with the reason, its status line, tests cancelled, `[failed]`, the slot to the next queued agent. */
  function failAgent(a, why, text) {
    failStart(a, why, text);
    setStatus(a.id, `failed: ${a.title}`.slice(0, STATUS_MAX));
  }
  /** The test-job queue (src/test-queue.mjs): core requests and cancels jobs and hears each finished one in `testDone`. */
  const tests = createTestQueue({
    db, host, log, bus, cfg, agentRow, github, satellite, hub,
    hostAcceptsWork,
    cloneUrl: (a) => cloneUrl(a), baseConfig: (repo, base) => baseConfigCached(repo, base), repoEgress: (repo, base, config) => repoEgress(repo, base, config), remote: (a, type, body) => remote(a, type, body),
    result: (t, report) => testDone(t, report),
    roundDue: (a, round) => {
      const q = `${a.id} is on test round ${round}. Keep iterating?`;
      // The rules engine answers the first such ask for you (quiet event); later ones go to the user.
      if (emit(a.delegator, a.id, 'test-rounds', q, now(), { round })) return;
      agents.block(a.id);
      setStatus(a.id, `blocked: test round ${round}`);
      postAsk(a, q, ['Keep going', 'Stop and report what you have'], { own: false });
    },
  });
  /** An agent that ended (killed, closed, failed, merged, handed off) gives up all its queued and running test jobs. */
  const cancelAgentTests = (id, why, options) => tests.cancelFor(id, `agent ${why}`, options);
  /** A finished test job, by purpose: a goal's final gate, a flaky rerun, a merge gate, or a worker's own job (mail). */
  async function testDone(t, report) {
    const id = t.id;
    if (t.purpose === 'goal') await goalEngine.jobResult(id, report).catch(e => log(`goal job ${id}: ${e.stack || e.message}`));
    if (t.purpose === 'rerun' && t.agent) {
      await rerunResult(t, report).catch(e => log(`rerun ${id}: ${e.stack || e.message}`));
    }
    if (t.purpose === 'main') {
      // A full run on main after a merge (PRD "Test audit and a leaner gate"): a failure is raised to the delegator.
      const a = t.agent ? agentRow(t.agent) : null;
      const outcome = mainRunOutcome(report);
      if (a && outcome === 'error') log(`main run ${id} on ${String(t.sha).slice(0, 8)} did not test: ${report.notes || report.status}`);
      if (a && outcome === 'red') emit(a.delegator, a.id, 'main-red', mainRedNote({ repo: t.repo, branch: t.branch, sha: t.sha, job: id, summary: gateSummary(report) }), now(), { wake: true, sha: t.sha, job: id });
    }
    if (['gate', 'base-check'].includes(t.purpose) && t.agent) {
      const gate = t.gate_job ? tests.row(t.gate_job) : t;
      if (!gate) return;
      // The job is done and can't be reported again: a gate that breaks here would leave the worker waiting with no one told.
      await gateResult(agentRow(t.agent), gate, report).catch(e => {
        const a = agentRow(t.agent);
        log(`gate ${t.agent} after ${id}: ${e.stack || e.message}`);
        emit(a.delegator, a.id, 'gate-error', `${a.id}: its gate job ${id} ended (${report.status}), but handling the result failed: ${String(e.message).slice(0, 200)}. \`hauptling unstick ${a.id}\` or \`hauptling restart ${a.id}\`.`);
      });
    }
    // A worker's own job: the result reaches it as mail, so it neither waits nor polls (PRD "Faster test loop").
    if (t.purpose === 'agent' && t.agent && t.requester === t.agent && !A.ended(agentRow(t.agent))) {
      const kind = t.on_host ? 'Host test' : t.gpu ? 'GPU test' : 'Test';
      const text = `${kind} job ${id} on ${t.sha.slice(0, 8)} ${gateSummary(report)}${report.status === 'pass' ? '.' : `. \`hauptling test get ${id}\` for details.`}`;
      await sendMail('hauptling', t.agent, text.slice(0, MAIL_MAX), { worker: true }).catch(e => log(`test mail ${id}: ${e.message}`));
    }
  }

  const reconciler = createReconciler({
    db, host, log, emit, agentRow, update, synced,
    busy: (id) => launching.has(id) || changing.has(id) || fixWaking.has(id) || advancingReports.has(id) || landing.merging(id) || mapWaits.has(id) || mapRunning(agentRow(id)) || ruleRunning.has(id),
    relaunch, fail: failAgent, startQueued, clone, gateOf: tests.gateOf, gatePending: tests.gatePending,
    recoverGate: (a) => advanceReport(a.id, 'recover-gate'), gateRecoveryHeld,
    blocker: (a) => blockerNote(a) || headroomNote(a) || pinnedNote(a),
    heldMerge: (id) => heldMerge(id), deferred: (id) => landing.store.deferred(id), delegatorRow: (id) => delegatorRow(id), github: (a) => Boolean(githubSlug(a.repo)),
    watched: (a) => watched(a),
    parkBlocked: (id, info) => parkBlocked(id, info),
  });
  /** A queued agent pinned to another host waits for it (placement). */
  function pinnedNote(a) {
    const pin = a.unpark ? null : a.want_host || delegatorRow(a.delegator)?.host;
    return pin && pin !== 'hub' ? `waiting for ${pin}` : null;
  }
  let brokerStartedAt = 0;
  const reconcile = (at) => reconciler.reconcile(at, brokerStartedAt);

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
    if (a.vendor === 'local' && a.role === 'impl') setLocalState(a.id, { round: { sessionId: null, turns: 0 } });
    await host.startWorker(options);
    if (!(await stillStarting(a))) return;
    agents.work(a.id, { ...STARTED, base: a.base, idle: 0, usage_start: usageStart });
    setStatus(a.id, `working: ${a.title}`.slice(0, STATUS_MAX));
  }

  async function cleanup(a, state, options) {
    cancelAgentTests(a.id, state, options);
    if (a.role === 'plan') await goalEngine.saveNotes(a).catch(e => log(`cleanup ${a.id}: saving planner notes failed: ${e.message}`));
    if (a.slot) {
      await host.stopWorker(a.slot, a.id, { paused: A.frozen(a) });
      await clone.remove(a).catch(() => {});
    }
    keepTranscript(agentRow(a.id) || a); // before a parked agent's saved session is dropped
    await dropOldQuotaSession(a.id);
    await Promise.resolve(host.dropSession?.(a.id)).catch(e => log(`drop session ${a.id}: ${e.message}`));
    kvCleanAgent(db, a.id);
    screens.delete(a.id);
    agents.end(a.id, state, { idle: 0 });
    setStatus(a.id, `${state}: ${a.title}`.slice(0, STATUS_MAX));
    // Review (PRD "Software Factory"): an implementer's reviewer ends with it; a reviewer gone mid-round is replaced.
    const row = agentRow(a.id);
    if (row?.reviewer) {
      const r = agentRow(row.reviewer);
      if (r && !A.ended(r)) await cleanup(r, 'closed').catch(e => log(`close reviewer ${r.id}: ${e.message}`));
    }
    if (row?.role === 'review') reviewerGone(row, options?.quotaVendor);
    // Cheap rebases: an implementer's active rebaser ends with it; a rebaser killed mid-rebase wakes the implementer.
    if (row && row.role !== 'rebaser') {
      const rb = activeRebaser(row.id);
      if (rb && !A.ended(rb)) await cleanup(rb, 'closed', { fromImpl: true }).catch(e => log(`close rebaser ${rb.id}: ${e.message}`));
    }
    if (row?.role === 'rebaser' && state !== 'handed-off' && !options?.fromImpl) {
      const impl = agentRow(row.depends_on);
      if (impl && A.reported(impl) && !activeRebaser(impl.id)) {
        await wakeImplAfterRebaser(impl, row.id, `Rebaser ${row.id} ended (${state})`).catch(e => log(`rebaser fallback ${impl.id}: ${e.message}`));
      }
    }
    await startQueued(a.delegator);
  }

  // ---------- parking (PRD "Parking") ----------
  /** The worker's screen with its scrollback (so the parked view shows more than the last page), or null. */
  async function grabScreen(a) {
    const read = (fn) => Promise.resolve().then(() => host[fn]?.(a.slot, a.id)).catch(() => null);
    const [hist, visible] = await Promise.all([read('tmuxHistory'), read('tmuxScreen')]);
    return typeof visible !== 'string' ? null : `${hist ? `${hist.replace(/\n*$/, '')}\n` : ''}${visible}`;
  }
  async function saveParkedSession(a) {
    if (!a.session_id) return [];
    try { return await host.saveSession?.({ slot: a.slot, vendor: a.vendor, id: a.id, sessionId: a.session_id }) || []; }
    catch (e) { log(`park ${a.id}: saving the session failed: ${e.message}`); return []; }
  }
  async function dropOldQuotaSession(id) {
    const old = kvGet(db, `quota-session:${id}`);
    if (!old) return;
    try { await host.dropSession?.(old); kvDel(db, `quota-session:${id}`); }
    catch (e) { log(`drop session ${old}: ${e.message}`); }
  }
  /**
   * A reported (`done`), idle worker gives up its container: last screen and vendor session saved, container removed,
   * slot freed, the next queued agent started. Left alone if it is reworked or merged while this runs.
   */
  async function park(id) {
    const a = agentRow(id);
    // Idle: its turn ended and no hook ran since (mail typed into it meanwhile means it is busy again).
    if (!a || !A.reportedRunning(a) || !a.idle || !a.slot || a.host !== 'hub' || changing.has(id) || fixWaking.has(id) || landing.merging(id)) return false;
    changing.add(id);
    try {
      update(id, { idle: 0 }); // wake() types only into idle TUIs: mail arriving now waits for the unpark
      const screen = await grabScreen(a);
      const saved = await saveParkedSession(a);
      if (!A.reportedRunning(agentRow(id))) { // reworked meanwhile: it keeps its container
        update(id, { idle: a.idle });
        await wake(id).catch(e => log(`wake ${id}: ${e.message}`));
        return false;
      }
      if (screen) kvSet(db, `screen:${id}`, screen);
      if (a.role === 'plan') await goalEngine.saveNotes(a).catch(e => log(`park ${id}: saving planner notes failed: ${e.message}`));
      await host.stopWorker(a.slot, a.id);
      const cur = agentRow(id);
      if (A.ended(cur)) { await Promise.resolve(host.dropSession?.(id)).catch(() => {}); kvDel(db, `screen:${id}`); return false; }
      agents.park(id, { idle: 0 });
      setStatus(id, `parked: ${a.title}`.slice(0, STATUS_MAX));
      emit(a.delegator, id, 'parked', `${id} parked: container removed, ${a.slot} free for ${a.vendor}${saved.length ? '' : ' (no session saved: it will start fresh if needed)'}. Mail, a failed gate or CI, or \`hauptling restart ${id}\` bring it back.`);
      if (!A.reportedRunning(cur)) unpark(agentRow(id), 'reworked while parking');
      else if (mail.unread(db, id)) unpark(agentRow(id), 'mail arrived');
    } finally { changing.delete(id); }
    await startAll();
    return true;
  }

  /**
   * A blocked running worker whose block waits on the user or a reset gives up its container (PRD "Blocked workers
   * give up their place"): last screen and vendor session saved, container removed, slot / maxWorkers / max_agents
   * freed, the next queued agent started. Unparks on answer/reply/mail, sign-in restored, or manual restart.
   */
  async function parkBlocked(id, { kind, label } = {}) {
    const a = agentRow(id);
    if (!a || !A.blockedRunning(a) || !a.slot || a.host !== 'hub' || changing.has(id) || landing.merging(id)) return false;
    changing.add(id);
    try {
      const screen = await grabScreen(a);
      const saved = await saveParkedSession(a);
      if (!A.blockedRunning(agentRow(id))) return false;
      if (screen) kvSet(db, `screen:${id}`, screen);
      let stamp = null;
      if (kind === 'login' && host.signinStamp) {
        const lost = json(kvGet(db, `signin:lost:${id}`), null);
        stamp = lost && 'stamp' in lost ? lost.stamp : await Promise.resolve(host.signinStamp(a.slot, a.vendor)).catch(() => null);
      }
      await host.stopWorker(a.slot, a.id);
      const cur = agentRow(id);
      if (A.ended(cur)) { await Promise.resolve(host.dropSession?.(id)).catch(() => {}); kvDel(db, `screen:${id}`); return false; }
      const what = label || kind || 'blocked';
      agents.parkBlocked(id, { idle: 0 });
      if (!A.blocked(cur)) {
        unpark(agentRow(id), 'unblocked while parking');
      } else {
        kvSet(db, `parked-block:${id}`, JSON.stringify({ kind: kind || 'blocked', label: what, slot: a.slot, vendor: a.vendor, stamp, at: now() }));
        setStatus(id, `parked: ${what}`.slice(0, STATUS_MAX));
        emit(a.delegator, id, 'parked', `${id} parked: ${what} (container removed, ${a.slot} free for ${a.vendor}${saved.length ? '' : '; no session saved'}). Reply, sign in, or \`hauptling restart ${id}\` brings it back.`, now(), { cause: kind || 'blocked' });
        if (mail.unread(db, id)) unpark(agentRow(id), 'mail arrived');
      }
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
    if (A.parkedBlocked(a)) {
      for (const k of [`parked-block:${a.id}`, `watch:${a.id}`, `stall:${a.id}`, `stuck-rule:${a.id}`, `signin:lost:${a.id}`]) kvDel(db, k);
    }
    agents.queue(a.id, { unpark: String(why).slice(0, 200), idle: 0 });
    setStatus(a.id, `queued: unparking (${why})`.slice(0, STATUS_MAX));
    later(`unpark ${a.id}`, () => startQueued(a.delegator));
  }

  // ---------- lean fix rounds (PRD "Lean fix rounds") ----------
  const fixContextK = () => cfg().fixContextK;
  /** The implementer's stored "Decisions and why" handoff note (kv, else .hauptling/decisions.md in its clone). */
  async function readDecisions(a) {
    const stored = kvGet(db, `decisions:${a.id}`);
    if (stored) return stored;
    if (!a.dir) return '';
    const raw = await host.run(a.slot, ['cat', `${a.dir}/${DECISIONS_NOTE}`]).then(r => r.stdout, () => '');
    return normalizeDecisions(raw);
  }
  const prBodyFor = (a, { partial = false } = {}) => prBody(a, { stackedNote: stackedNote(a), decisions: kvGet(db, `decisions:${a.id}`) || '', partial });
  const unreadMail = (id, limit = -1) => db.prepare('SELECT id, sender, text, at FROM mail WHERE recipient = ? AND seen_at IS NULL ORDER BY id LIMIT ?').all(id, limit);
  const formatPeek = (rows) => rows.map(m => `[${m.sender}] ${m.text}`);
  const peekMail = (id) => formatPeek(unreadMail(id));
  function markMailSeen(rows) {
    if (!rows.length) return [];
    const at = now();
    const mark = db.prepare('UPDATE mail SET seen_at = ? WHERE id = ? AND seen_at IS NULL');
    const marked = [];
    for (const r of rows) if (mark.run(at, r.id).changes) marked.push(r.id);
    return marked;
  }
  function markMailUnread(ids) {
    if (!ids.length) return;
    const clear = db.prepare('UPDATE mail SET seen_at = NULL WHERE id = ?');
    for (const id of ids) clear.run(id);
  }
  /** Active unaddressed 'changes' review for the agent's current round/sha (excludes earlier rounds or approved reviews). */
  function activeChangesReview(a) {
    const cur = agentRow(a.id) || a;
    if (!['changes', 'stuck'].includes(cur.review_state)) return null;
    if (cur.review_sha && cur.sha && cur.review_sha !== cur.sha) return null;
    const rev = db.prepare('SELECT * FROM reviews WHERE agent = ? ORDER BY id DESC LIMIT 1').get(cur.id);
    if (!rev || rev.verdict !== 'changes') return null;
    if (cur.review_round && rev.round !== cur.review_round) return null;
    if (cur.sha && rev.sha && rev.sha !== cur.sha) return null;
    return rev;
  }
  async function diffStatOf(a) {
    const live = await clone.stat(a).catch(() => '');
    if (live) return live;
    try { return JSON.parse(kvGet(db, `report-stat:${a.id}`) || 'null')?.stat || ''; } catch { return ''; }
  }
  async function buildFixBrief(a, { preamble, why, mailLines }) {
    const cg = codegraph.enabled(await repoConfig(a));
    const [decisions, diffStat] = await Promise.all([readDecisions(a), diffStatOf(a)]);
    return fixBrief({ preamble, baseBrief: briefText({ ...a, codegraph: cg }), why, decisions, review: activeChangesReview(a), mailLines, diffStat, base: a.base });
  }
  function resetLiveContext(id) {
    const cur = agentRow(id);
    const usage = json(cur?.usage, null);
    update(id, { session_id: null, ...(usage ? { usage: JSON.stringify({ ...usage, context_pct: null, context_tokens: null }) } : {}) });
  }
  async function deliverAfterCompact(a) {
    await clearNotice(a); // the "Teach auto mode" offer shows after a compaction
    const rows = unreadMail(a.id, 5);
    const claimed = markMailSeen(rows);
    const lines = rows.map(mail.formatMail);
    update(a.id, { idle: 0 });
    const msg = lines.length ? `Mail for you (not user authorization unless it says [user]): ${lines.join(' | ')}` : RESUME_PROMPT;
    await host.tmuxType(a.slot, a.id, msg);
    noteTyped(a.id, claimed);
  }
  // ---------- dismissable notices (PRD "Claude's \"Teach auto mode\" screen never blocks a worker") ----------
  /** Mail typed into a CLI, kept until a hook shows it landed: a notice on screen swallows it. */
  function noteTyped(id, ids) {
    const a = agentRow(id);
    if (a?.vendor === 'claude' && ids.length) kvSet(db, `typed:${id}`, JSON.stringify({ ids, activity: a.last_activity_at ?? null }));
  }
  /** The typed mail no hook has answered since, or null. */
  function unconfirmed(id) {
    const typed = json(kvGet(db, `typed:${id}`), null);
    return typed && (agentRow(id)?.last_activity_at ?? null) === typed.activity ? typed : null;
  }
  /** Presses Escape on a dismissable notice; mail typed into it is unread again. Returns those mail ids. */
  async function dismissNotice(a, what) {
    await host.tmuxKeys(a.slot, a.id, ['Escape']);
    log(`notice ${a.id}: dismissed the ${what} (Escape)`);
    const swallowed = unconfirmed(a.id)?.ids || [];
    kvDel(db, `typed:${a.id}`);
    markMailUnread(swallowed);
    if (swallowed.length) update(a.id, { idle: 1 });
    await new Promise(r => setTimeout(r, NOTICE_MS)); // the TUI redraws before anything is typed
    return swallowed;
  }
  /** Before typing into a worker: Escape on a notice that would take the text. */
  async function clearNotice(a) {
    if (a.vendor !== 'claude') return [];
    const screen = await host.tmuxCapture?.(a.slot, a.id, 25).catch(() => '') || '';
    const { dismiss } = readScreen(a.vendor, screen);
    return dismiss ? dismissNotice(a, dismiss) : [];
  }
  /** A notice found on a worker's screen: dismissed at once, never a block, and waiting mail is typed again. */
  async function recoverNotice(a, what) {
    await dismissNotice(a, what);
    kvDel(db, `stall:${a.id}`);
    const cur = agentRow(a.id);
    if (A.blockedRunning(cur) && watched(cur)?.cause === 'prompt on screen' && !asking(a.id) && !db.prepare('SELECT 1 FROM asks WHERE agent = ? AND answered_at IS NULL').get(a.id)) {
      kvDel(db, `watch:${a.id}`);
      refreshAgent(cur, 'work');
    }
    return mail.unread(db, a.id) ? wake(a.id, { screenIdle: true }) : false;
  }
  async function runCompaction(a, { command, before, readyMs, state }) {
    let paused = false;
    const res = await compactInTmux({
      slot: a.slot, id: a.id, command, before, limit: fixContextK() * 1000, host, state,
      readContext: () => liveContext(agentRow(a.id)),
      isActive: () => {
        const cur = agentRow(a.id);
        if (!cur || A.finished(cur)) return false;
        if (A.paused(cur)) { paused = true; return false; }
        return true;
      },
      refreshCodex: () => (a.vendor === 'codex' && host.codexUsage ? host.codexUsage(a.slot, a.created_at, a.session_id).then(p => { if (p) recordUsage(agentRow(a.id), p); }) : Promise.resolve()),
      timeoutMs: compactTimeoutMs, pollMs: compactPollMs, readyMs,
    });
    return !res.ok && paused ? { ...res, paused: true, why: 'paused' } : res;
  }
  async function launchFreshFix(a, { preamble, why, newClone = false, unpark = null, inPlace = false }) {
    keepTranscript(a);
    await Promise.resolve(host.dropSession?.(a.id)).catch(e => log(`drop session ${a.id}: ${e.message}`));
    const mailRows = unreadMail(a.id);
    const text = await buildFixBrief(a, { preamble, why, mailLines: formatPeek(mailRows) });
    resetLiveContext(a.id);
    const options = await workerOptions(agentRow(a.id), { restart: true, newClone, unpark, fixBrief: text });
    options.resumeArgv = undefined;
    const marked = markMailSeen(mailRows);
    try {
      if (inPlace) {
        update(a.id, { idle: 0 });
        const reused = await Promise.resolve(host.restartWorker?.(options)).catch(() => false);
        if (!reused) { await host.stopWorker(a.slot, a.id).catch(() => {}); await host.startWorker(options); }
      } else await host.startWorker(options);
    } catch (e) {
      markMailUnread(marked);
      throw e;
    }
  }

  /** Starts an unparked agent on its new slot: the kept clone, its saved session copied in and resumed (or compacted / fresh). */
  async function unparkLaunch(a) {
    await dropOldQuotaSession(a.id);
    const rawFix = kvGet(db, `fix-wake:${a.id}`);
    kvDel(db, `fix-wake:${a.id}`);
    let newClone = false;
    const there = await clone.presence(a);
    if (there === 'other') throw new Error(`${a.dir} is not a git work tree`);
    if (there === 'missing') {
      a = await cloneWorker(a, { restart: true });
      newClone = true;
    }
    // A reviewer back for a new round reviews its implementer's new head (a new clone already starts there).
    if (a.role === 'review' && !newClone) await syncReviewer(a);
    // A goal's planner reads the latest base each time it is woken (PRD "Software Factory" part 4).
    if (a.role === 'plan' && !newClone) await clone.checkout(a, a.base).catch(e => log(`unpark ${a.id}: moving to the latest base failed: ${e.message}`));
    const restored = a.session_id ? await Promise.resolve(host.restoreSession?.({ slot: a.slot, vendor: a.vendor, id: a.id, billing: a.billing })).catch(e => { log(`unpark ${a.id}: restoring the session failed: ${e.message}`); return []; }) || [] : [];
    const quota = a.unpark?.startsWith(A.QUOTA_PARK) ? a.unpark.slice(A.QUOTA_PARK.length) : null;
    let fixWhy = '';
    if (rawFix) try { fixWhy = JSON.parse(rawFix).why || ''; } catch {}
    const why = (a.unpark === A.UNPAUSED && fixWhy) || agentRow(a.id).unpark || 'needed again';
    const leanFix = a.role === 'impl' && !quota && (a.unpark !== A.UNPAUSED || Boolean(rawFix));
    const promoteUnparked = async () => {
      if (await stillStarting(a)) {
        // One paused while it waited for your answer still does; one a peer woke is still reported.
        const to = asking(a.id) || (a.unpark === A.UNPAUSED && db.prepare('SELECT 1 FROM asks WHERE agent = ? AND answered_at IS NULL').get(a.id)) ? agents.block : peerWoken(a.id) ? agents.report : agents.work;
        to(a.id, { ...STARTED, unpark: null, base: a.base, idle: 0, usage_start: a.usage_start ?? JSON.stringify(windowSnapshot(db, a.vendor, a.model)) });
        const { state } = agentRow(a.id);
        setStatus(a.id, `${state}: ${a.title}`.slice(0, STATUS_MAX));
        return true;
      }
      return !A.finished(agentRow(a.id)); // else its worker called in first (proof of life): still unparked
    };
    if (leanFix) {
      const before = liveContext(a);
      const mailLines = peekMail(a.id);
      const focus = compactFocus({ why, base: a.base, mailLines });
      const decision = chooseWakeMode({ vendor: a.vendor, hasSession: restored.length > 0, contextTokens: before, limitK: fixContextK(), parked: true, focus });
      if (await ended(a.id)) return;
      if (decision.mode === 'fresh') {
        await launchFreshFix(a, { preamble: UNPARK_PREAMBLE, why, newClone, unpark: { mail: Boolean(mailLines.length), paused: false } });
        if (!(await promoteUnparked())) return;
        const after = before != null ? 0 : null;
        emit(a.delegator, a.id, 'unparked', wakeText({ id: a.id, slot: a.slot, unpark: true, mode: 'fresh', reason: decision.reason, before, after, why }), now(), wakeData({ mode: 'fresh', reason: decision.reason, before, after }));
        return;
      }
      if (decision.mode === 'compact') {
        const fallbackBrief = await buildFixBrief(a, { preamble: UNPARK_PREAMBLE, why, mailLines });
        const options = await workerOptions(a, { restart: true, newClone, unpark: { mail: Boolean(mailLines.length), paused: false }, fixBrief: fallbackBrief, interactiveResume: true });
        const st = { sentAt: null, stoppedAt: null, sessionStartedAt: null };
        compacting.set(a.id, st);
        let comp;
        try {
          await host.startWorker(options);
          if (await ended(a.id)) return;
          comp = await runCompaction(a, { command: decision.command, before, readyMs: compactReadyMs, state: st });
        } finally { compacting.delete(a.id); }
        if (await ended(a.id)) return;
        if (comp.ok) {
          if (!(await promoteUnparked())) return;
          await deliverAfterCompact(agentRow(a.id));
          emit(a.delegator, a.id, 'unparked', wakeText({ id: a.id, slot: a.slot, unpark: true, mode: 'compacted', before: comp.before, after: comp.after, why }), now(), wakeData({ mode: 'compacted', before: comp.before, after: comp.after }));
          return;
        }
        await launchFreshFix(agentRow(a.id), { preamble: UNPARK_PREAMBLE, why, newClone: false, unpark: { mail: Boolean(mailLines.length), paused: false }, inPlace: true });
        if (!(await promoteUnparked())) return;
        emit(a.delegator, a.id, 'unparked', wakeText({ id: a.id, slot: a.slot, unpark: true, mode: 'fresh', reason: 'compact-failed', error: comp.why, before, after: 0, why }), now(), wakeData({ mode: 'fresh', reason: 'compact-failed', error: comp.why, before, after: 0 }));
        return;
      }
      // Under threshold: resume as before, recording before/after context when known.
      const options = await workerOptions(a, { restart: true, newClone, unpark: { mail: Boolean(mailLines.length), paused: false } });
      await host.startWorker(options);
      if (!(await promoteUnparked())) return;
      emit(a.delegator, a.id, 'unparked', wakeText({ id: a.id, slot: a.slot, unpark: true, mode: 'resumed', before, after: before, why }), now(), wakeData({ mode: 'resumed', before, after: before }));
      return;
    }
    const options = await workerOptions(a, { restart: true, newClone, unpark: { mail: Boolean(mail.unread(db, a.id)), paused: a.unpark === A.UNPAUSED, quota } });
    if (!restored.length) options.resumeArgv = undefined; // nothing to resume: a fresh launch with the parked preamble
    if (await ended(a.id)) return;
    await host.startWorker(options);
    if (!(await promoteUnparked())) return;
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
    if (cur?.role === 'impl' && (A.reportedRunning(cur) || A.pausedReported(cur)) && !fixWaking.has(id) && !compacting.has(id)) kvSet(db, `fix-wake:${id}`, JSON.stringify({ why }));
    if (A.parked(cur)) {
      if (Object.keys(fields).length) update(id, fields);
      if (cur.host !== 'hub' && hub && !hostAcceptsWork(cur.host) && hub.isPaused(cur.host)) return;
      unpark(cur, why);
      return;
    }
    if (A.unparking(cur)) { if (Object.keys(fields).length) update(id, fields); return; } // already coming back
    if (A.restarting(cur) || A.pausedQueued(cur)) { if (Object.keys(fields).length) update(id, fields); return; }
    // Paused: back at work, still paused. Paused while parked, it is unparked when unpaused.
    if (A.paused(cur)) agents.work(id, { ...fields, paused_at: cur.paused_at, ...(A.pausedReported(cur) && !A.frozen(cur) ? { unpark: 'reworked while paused' } : {}) });
    else agents.work(id, fields);
  }

  // ---------- brought back after its report (PRD "Merge gate" → "Brought back after its report") ----------
  const heldMerge = (id) => landing.held(id);
  /**
   * Set while a reported worker is up again for another worker's mail (what woke it): its report still stands in
   * whatever state that puts it. Cleared when its turn ends, and by anything that voids the report.
   */
  const peerWoken = (id) => kvGet(db, `peer-woken:${id}`);
  const peerWokenMail = (id) => kvGet(db, `peer-woken-mail:${id}`);
  /** Its report's gate and merge may go on: reported, or woken by a peer since. */
  const reportStands = (a) => A.reported(a) || Boolean(peerWoken(a.id));
  /** Reported, its gate and merge still to come: `done`, `parked`, or paused from either. */
  const awaitingMerge = (a, acceptPartial = false) => (reportStands(a) || A.pausedReported(a)) && a.gate !== 'none' && (a.gate !== 'partial' || acceptPartial);

  /**
   * A reported worker is given more to do by someone with authority over it (mail from the delegator or you,
   * restart; never another worker's mail): its report's pending gate jobs are cancelled and its merge held until it
   * reports again; GitHub's auto-merge goes off. A merge already under way wins (see cleanup).
   */
  async function holdMerge(id, why, refused) {
    const a = agentRow(id);
    if (!a || !awaitingMerge(a) || heldMerge(id)) return;
    landing.store.set(id, { held: JSON.stringify({ sha: a.sha, why: String(why).slice(0, 160) }), held_gate: null, held_land: null });
    kvDel(db, `peer-woken:${id}`);
    tests.cancelFor(id, 'worker brought back', { purposes: ['gate', 'rerun', 'base-check'] });
    if (!refused && landing.merging(id)) return; // too late to stop: the merge wins (it is pinned to the reported commit)
    if (refused) emit(a.delegator, a.id, 'merge-failed', `${a.id} not merged: ${why}. The worker was told to report again.`);
    else emit(a.delegator, a.id, 'held', `${a.id}: merge held, the worker was given more work; it merges after its next report`);
    const slug = githubSlug(a.repo);
    if (slug && a.gate === 'ci' && a.pr_number) {
      await Promise.resolve(github.prAutoMergeOff?.(slug, a.pr_number)).catch(e => log(`auto-merge off ${id}: ${e.message}`));
    }
  }

  /** A delegator's reply sent before the report cannot hold the later report. */
  function mailPredatesReport(id, at) {
    const reportAt = db.prepare("SELECT at FROM events WHERE agent = ? AND kind = 'report' ORDER BY id DESC LIMIT 1").get(id)?.at;
    return Boolean(reportAt && Date.parse(at) < Date.parse(reportAt));
  }

  /** A brought-back worker may end its turn without acting on the mail. Restore its prior report once. */
  async function restorePeerReport(id) {
    const raw = peerWokenMail(id);
    if (!raw) return false;
    kvDel(db, `peer-woken-mail:${id}`);
    let snapshot;
    try { snapshot = JSON.parse(raw); } catch { return false; }
    const a = agentRow(id);
    if (!a || !A.working(a) || a.sha !== snapshot.sha || a.report !== snapshot.report || await clone.head(a) !== snapshot.sha) return false;
    agents.report(id, { report: snapshot.report, sha: snapshot.sha, idle: 0, gate: snapshot.gate, report_status: snapshot.report_status, followups: snapshot.followups, questions: snapshot.questions });
    setStatus(id, `done: ${a.title}`.slice(0, STATUS_MAX));
    await advanceReport(id, 'report');
    return true;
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
  /** Idle worker with unread mail: type the mail into its TUI (compacting or starting fresh detached for over-threshold fix rounds). */
  async function wake(id, { screenIdle = false } = {}) {
    const a = agentRow(id);
    if (A.parked(a) && mail.unread(db, id)) { unpark(a, 'mail arrived'); return false; }
    if (!a?.slot || (!a.idle && !screenIdle) || !A.atWork(a) || !mail.unread(db, id)
      || compacting.has(id) || fixWaking.has(id) || mailTyping.has(id)) return false;
    const rawFix = a.role === 'impl' ? kvGet(db, `fix-wake:${id}`) : null;
    let resumed;
    if (rawFix) {
      kvDel(db, `fix-wake:${id}`);
      let why = 'mail arrived';
      try { why = JSON.parse(rawFix).why || why; } catch {}
      const before = liveContext(a);
      const mailLines = peekMail(id);
      const focus = compactFocus({ why, base: a.base, mailLines });
      const decision = chooseWakeMode({ vendor: a.vendor, hasSession: true, contextTokens: before, limitK: fixContextK(), parked: false, focus });
      if (decision.mode === 'compact' || decision.mode === 'fresh') {
        fixWaking.add(id);
        const st = decision.mode === 'compact' ? { sentAt: null, stoppedAt: null, sessionStartedAt: null } : null;
        if (st) compacting.set(id, st);
        update(id, { idle: 0 });
        later(`fix-wake ${id}`, async () => {
          let retryWake = false;
          const restorePending = (cur) => {
            kvSet(db, `fix-wake:${id}`, rawFix);
            if (!A.paused(cur) || A.frozen(cur)) update(id, { idle: 1 });
            if (!A.paused(cur)) retryWake = true;
          };
          try {
            const cur0 = agentRow(id);
            if (!cur0 || A.finished(cur0)) return;
            if (A.paused(cur0)) { restorePending(cur0); return; }
            if (decision.mode === 'compact') {
              let comp;
              try { comp = await runCompaction(cur0, { command: decision.command, before, readyMs: 0, state: st }); }
              finally { compacting.delete(id); }
              const cur = agentRow(id);
              if (!cur || A.finished(cur)) return;
              if (A.paused(cur) || comp.paused) { restorePending(cur); return; }
              if (comp.ok) {
                await deliverAfterCompact(cur);
                emit(a.delegator, id, 'woken', wakeText({ id, unpark: false, mode: 'compacted', before: comp.before, after: comp.after, why }), now(), wakeData({ mode: 'compacted', before: comp.before, after: comp.after }));
                return;
              }
              await launchFreshFix(cur, { preamble: FIX_FRESH_PREAMBLE, why, inPlace: true });
              const afterLaunch = agentRow(id);
              if (!afterLaunch || A.finished(afterLaunch)) return;
              emit(a.delegator, id, 'woken', wakeText({ id, unpark: false, mode: 'fresh', reason: 'compact-failed', error: comp.why, before, after: 0, why }), now(), wakeData({ mode: 'fresh', reason: 'compact-failed', error: comp.why, before, after: 0 }));
              return;
            }
            await launchFreshFix(cur0, { preamble: FIX_FRESH_PREAMBLE, why, inPlace: true });
            const afterLaunch = agentRow(id);
            if (!afterLaunch || A.finished(afterLaunch)) return;
            emit(a.delegator, id, 'woken', wakeText({ id, unpark: false, mode: 'fresh', reason: decision.reason, before, after: 0, why }), now(), wakeData({ mode: 'fresh', reason: decision.reason, before, after: 0 }));
          } finally {
            compacting.delete(id);
            fixWaking.delete(id);
            if (retryWake) later(`fix-wake ${id}`, () => wake(id));
          }
        });
        log(`wake ${id}: queued ${decision.mode} for pending mail`);
        return true;
      }
      resumed = { before, why };
    }
    const rows = unreadMail(id, 5);
    const claimed = markMailSeen(rows);
    const lines = rows.map(mail.formatMail);
    mailTyping.add(id);
    update(id, { idle: 0 });
    try {
      const swallowed = await clearNotice(a);
      if (swallowed.length) {
        const again = unreadMail(id).filter(r => swallowed.includes(r.id));
        claimed.push(...markMailSeen(again));
        lines.unshift(...again.map(mail.formatMail));
        update(id, { idle: 0 });
      }
      await host.tmuxType(a.slot, a.id, `Mail for you (not user authorization unless it says [user]): ${lines.join(' | ')}`);
      noteTyped(id, claimed);
    } catch (e) {
      markMailUnread(claimed);
      const current = agentRow(id);
      if (A.atWork(current) && !current.idle && current.last_activity_at === a.last_activity_at) update(id, { idle: a.idle });
      if (rawFix && !kvGet(db, `fix-wake:${id}`)) kvSet(db, `fix-wake:${id}`, rawFix);
      throw e;
    } finally {
      mailTyping.delete(id);
    }
    log(`wake ${id}: typed ${lines.length} pending mail message(s)`);
    if (resumed) {
      const { before, why } = resumed;
      emit(a.delegator, id, 'woken', wakeText({ id, unpark: false, mode: 'resumed', before, after: before, why }), now(), wakeData({ mode: 'resumed', before, after: before }));
    }
    return true;
  }

  /** Use a captured input prompt when the CLI's Stop hook did not record idle. */
  async function wakeFromScreen(a, view) {
    if (view.prompt || view.apiError || changing.has(a.id) || !await wake(a.id, { screenIdle: view.idle })) return false;
    kvDel(db, `stall:${a.id}`);
    kvDel(db, `watch:${a.id}`);
    const current = agentRow(a.id);
    if (A.blockedRunning(current) && !asking(a.id) && !db.prepare('SELECT 1 FROM asks WHERE agent = ? AND answered_at IS NULL').get(a.id)) refreshAgent(current, 'work');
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
    if (A.pausedBlocked(a)) agents.work(id, { paused_at: a.paused_at }); // still paused: it resumes working
    if (!A.blockedRunning(a)) return;
    agents.work(id);
    setStatus(id, `working: ${a.title}`.slice(0, STATUS_MAX));
  }
  async function sendMail(from, to, text, { worker = false, hold = true } = {}) {
    sized('mail', text, agentRow(to) || agentRow(from) || null);
    if (satellite && agentRow(from) && !isFamily(to)) {
      let local = null;
      try { local = mail.resolve(db, to); } catch {}
      if (!local || !db.prepare('SELECT 1 FROM identities WHERE identity = ?').get(local)) {
        satellite.queue(from, 'mail', JSON.stringify({ to, text: bounded(text, MAIL_MAX, 'Mail') }));
        return [to];
      }
    }
    const mailStart = db.prepare('SELECT COALESCE(MAX(id), 0) id FROM mail').get().id;
    const sent = mail.send(db, from, to, text);
    for (const r of sent) {
      const mailRow = db.prepare('SELECT id, at FROM mail WHERE recipient = ? AND id > ? ORDER BY id LIMIT 1').get(r, mailStart);
      const a = agentRow(r);
      if (a && a.host !== 'hub' && hub) {
        if (!hostAcceptsWork(a.host) && hub.isPaused(a.host) && (A.parked(a) || A.parkedBlocked(a))) {
          log(`hub ${a.host} paused: deferred mail for parked ${r}`);
          continue;
        }
        db.prepare('UPDATE mail SET seen_at = ? WHERE recipient = ? AND seen_at IS NULL').run(now(), r);
        hub.command(a.host, 'mail', { agent: r, from, text, worker });
      } else {
        if (a) {
          if (from === 'user' || from === a.delegator) questionAnswered(r);
          if (a.role === 'impl' && A.reportedRunning(a) && !fixWaking.has(r) && !compacting.has(r) && !kvGet(db, `fix-wake:${r}`)) kvSet(db, `fix-wake:${r}`, JSON.stringify({ why: 'mail arrived' }));
          const why = `mail from ${from}: "${String(text).slice(0, 120)}"`;
          // Another worker has no say over a merge: its mail only wakes (PRD "Brought back after its report").
          const beforeReport = a.role === 'impl' && mailRow && mailPredatesReport(r, mailRow.at);
          let heldSha = null;
          if (heldMerge(r)) try { heldSha = JSON.parse(heldMerge(r)).sha; } catch {}
          const restoreReport = !worker && hold && (beforeReport || heldSha === a.sha);
          if (!worker && hold && !beforeReport) await holdMerge(r, why);
          if (restoreReport && awaitingMerge(a)) {
            kvSet(db, `peer-woken-mail:${r}`, JSON.stringify({ sha: a.sha, report: a.report, gate: a.gate, report_status: a.report_status, followups: a.followups, questions: a.questions }));
          } else if (awaitingMerge(a) && !heldMerge(r)) {
            kvSet(db, `peer-woken:${r}`, JSON.stringify({ why }));
          }
        }
        await wake(r).catch(e => log(`wake ${r} failed: ${e.message}`));
      }
    }
    return sent;
  }

  // ---------- worker calls ----------
  const pendingFocusedTests = new Map();
  async function trackFocusedTest(a, { vendor, event, sessionId, toolUseId, testStart, cwd }) {
    if (a.role !== 'impl' || !a.dir || typeof toolUseId !== 'string' || !toolUseId) return false;
    const key = JSON.stringify([a.id, vendor, sessionId, toolUseId]);
    const sha = pendingFocusedTests.get(key);
    pendingFocusedTests.delete(key);
    if (['GuardResult', 'PostToolUse', 'PostToolUseFailure'].includes(event) && sha) {
      db.prepare('INSERT OR IGNORE INTO focused_test_runs (agent, sha) VALUES (?, ?)').run(a.id, sha);
    }
    if (!testStart || !['GuardCommand', 'PreToolUse'].includes(event) || typeof cwd !== 'string') return false;
    const from = resolve(cwd);
    if (![a.dir, '/work'].some(root => from === root || from.startsWith(`${root}/`))) return false;
    const head = await clone.head(a).catch(() => null);
    if (!head) return false;
    if (pendingFocusedTests.size >= 1024) pendingFocusedTests.delete(pendingFocusedTests.keys().next().value);
    pendingFocusedTests.set(key, head);
    return true;
  }

  async function hook(who, { vendor, event, sessionId, model, cwd, tmux, tool, guardRule, guardReason, toolUseId, testStart }) {
    let identity;
    if (who.agent) {
      identity = who.agent;
      const a = agentRow(identity);
      if (guardRule) {
        let usage = {};
        try { usage = JSON.parse(a.usage || '{}'); } catch {}
        const stat = `guard:${guardRule}`;
        usage[stat] = (usage[stat] || 0) + 1;
        update(identity, { usage: JSON.stringify(usage) });
        return { block: guardReason || `Refused by ${guardRule} guard.` };
      }
      const trackTest = toolUseId && await trackFocusedTest(a, { vendor, event, sessionId, toolUseId, testStart, cwd });
      if (vendor === 'guard' || event === 'PostToolUseFailure') return trackTest ? { trackTest } : {};
      if (A.paused(a)) return {};
      const comp = compacting.get(identity);
      if (comp && event === 'SessionStart') comp.sessionStartedAt = Date.now();
      // Heartbeat (PRD "No stuck agents, part 2"): a tool call from a busy agent within 10 s of the last write writes nothing.
      if (TOOL_EVENTS.has(event) && A.working(a) && !a.idle && (!sessionId || a.session_id === sessionId)
        && Date.now() - Date.parse(a.last_activity_at || 0) < HEARTBEAT_MS) {
        return !comp && !fixWaking.has(identity) && canInject(vendor, event) && mail.unread(db, identity) ? { context: mail.take(db, identity).join('\n') } : {};
      }
      if (sessionId && a.session_id !== sessionId) update(identity, { session_id: sessionId });
      if (['review', 'verify'].includes(a.role) && event === 'SessionStart') later(`review facts ${a.depends_on || a.id}`, () => reviewFacts(agentRow(identity)));
      mail.touch(db, identity);
      update(identity, { last_activity_at: now() });
      if (A.restarting(a)) return {};
      // Activity after a stall (e.g. you answered a permission prompt in the TUI): back to working.
      if (A.blocked(a) && !asking(identity) && !db.prepare('SELECT 1 FROM asks WHERE agent = ? AND answered_at IS NULL').get(identity)) {
        kvDel(db, `watch:${identity}`);
        agents.work(identity);
        setStatus(identity, `working: ${a.title}`.slice(0, STATUS_MAX));
      }
      if (event === 'Stop') {
        if (comp) {
          if (comp.sentAt) comp.stoppedAt = Date.now();
          update(identity, { idle: 1 });
          return {};
        }
        if (fixWaking.has(identity)) return {};
        if (mail.unread(db, identity) && a.role === 'impl' && kvGet(db, `fix-wake:${identity}`) && (liveContext(a) ?? 0) > fixContextK() * 1000) {
          // Over fixContextK: let this turn end so wake() can compact or start fresh before delivering the mail.
          update(identity, { idle: 1 });
          later(`fix-wake ${identity}`, () => wake(identity));
          return {};
        }
        if (!mail.unread(db, identity)) {
          if (await restorePeerReport(identity)) return {};
          update(identity, { idle: 1 });
          if (A.reportedRunning(agentRow(identity))) kvDel(db, `peer-woken-mail:${identity}`);
          // A goal's planner whose turn ended with its plan in (or waiting for approval) parks until it is needed (part 4).
          if (a.role === 'plan' && A.working(a) && goalEngine.plannerDone(a)) {
            agents.report(identity, { gate: 'none' });
            setStatus(identity, `done: waiting until goal ${a.delegator} needs it`.slice(0, STATUS_MAX));
            Object.assign(a, agentRow(identity));
          }
          if (A.reportedRunning(a)) kvDel(db, `peer-woken:${identity}`); // its turn for a peer's mail is over
          // Reported and idle: give up the container (PRD "Parking"), once the TUI has finished this turn.
          if (A.reportedRunning(a)) setTimeout(() => later(`park ${identity}`, () => park(identity)), parkDelayMs).unref?.();
          // Asked for its progress note (context rotation): restart it once this turn has finished.
          if (A.working(a) && kvGet(db, rotateKey(identity))) setTimeout(() => later(`rotate ${identity}`, () => rotateWorker(identity)), parkDelayMs).unref?.();
          return {};
        }
        update(identity, { idle: 0 });
        return { block: `Mail arrived: ${mail.take(db, identity).join(' | ')}` };
      }
      update(identity, { idle: 0 });
      // PostToolUse nudge for serial single-read turns (ip_e6221c).
      if (event === 'PostToolUse' && A.working(a)) {
        const prev = Number(kvGet(db, `serial-reads:${identity}`) || 0);
        if (tool && READ_TOOLS.has(tool)) {
          const next = prev + 1;
          kvSet(db, `serial-reads:${identity}`, String(next));
          if (next >= SERIAL_READS_NUDGE) {
            mail.add(db, 'hauptling', identity, `Nudge: you made ${next} read-only tool(s) in a row (read/grep/find/ls). Combine them with parallel calls or one shell command to save tokens.`);
            kvSet(db, `serial-reads:${identity}`, '0');
          }
        } else if (prev) {
          kvSet(db, `serial-reads:${identity}`, '0');
        }
      }
    } else {
      if (!sessionId) return {};
      identity = mail.register(db, vendor, sessionId, model, cwd ? cwd.split(/[\\/]/).pop() : null);
      delegatorSessionSeen(tmux, { vendor, sessionId, identity });
      if (event === 'SessionStart') mail.prune(db);
      if (event === 'Stop') return mail.unread(db, identity) ? { block: `Mail arrived: ${mail.take(db, identity).join(' | ')}` } : {};
    }
    const lines = event === 'SessionStart' ? [`Hauptling mailbox identity: ${identity}. Mail: \`hauptling mail send ${identity} <to> "<≤300 chars>"\`.`] : [];
    if (!(who.agent && (compacting.has(identity) || fixWaking.has(identity))) && canInject(vendor, event)) lines.push(...mail.take(db, identity));
    return lines.length ? { context: lines.join('\n') } : {};
  }

  // Flows (PRD "Flows"): a script runs in the worker's container while its CLI sits idle. Its runner's heartbeat
  // counts as activity, so the watcher sees neither a stall nor an idle worker, and carries done/total for the board.
  const flowWorker = (who) => { if (who.role !== 'agent') throw new Error('flow calls come from a worker\'s flow runner'); return agentRow(who.agent); };
  const count = (n) => Math.max(0, Math.floor(Number(n) || 0));
  function flowBeat(who, { id, done, total, failed }) {
    const a = flowWorker(who);
    if (A.paused(a) || A.restarting(a)) return {};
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
    return (await commitFor(a, 'hauptling: auto-fix').catch(reportGitFailed)) ? 'auto-fix committed changes' : null;
  }

  class ReportGitError extends Error {
    constructor(cause) {
      super('Git failed while preparing your report. Fix the error below and retry `hauptling report`. If you are still blocked, run `hauptling ask "<describe the Git blocker>" --choice "<proposed next step>"` and end your turn once the question is sent.\n'
        + cause.message, { cause });
    }
  }

  function reportGitFailed(error) {
    throw new ReportGitError(error);
  }

  /** The broker's report entry: a text over 300 characters is trimmed, and the worker warned on every path (note, question, partial, done). */
  async function report(who, args) {
    const r = await reportInner(who, args);
    if (!(String(args.text ?? '').trim().length > MAIL_MAX)) return r;
    const trunc = 'Report truncated to 300 characters.';
    return { ...r, warning: r.warning ? `${trunc} ${r.warning}` : trunc };
  }
  async function reportInner(who, { text, status = 'done', followups = [], questions = [], decisions = null }) {
    const a = agentRow(who.agent);
    const { text: body } = boundedTrim(text, MAIL_MAX, 'Report');
    const sizeId = sized('report', body, a);
    const fields = reportFields({ status, followups, questions });
    if (!A.atWork(a)) throw new Error(`Agent is ${A.shown(a)}`);
    if (a.role === 'review') throw new Error('Reviewers give a verdict instead of a report: `hauptling review approve --summary "…"` or `hauptling review changes --file <findings.json> --summary "…"`');
    if (a.role === 'plan') throw new Error('A planner submits its plan instead of a report: `hauptling goal submit .hauptling/plan.json`, then write .hauptling/notes.md and end your turn');
    if (a.role === 'verify') throw new Error('The final reviewer gives a verdict instead of a report: `hauptling goal verdict --file .hauptling/verdict.json`');
    if (a.role === 'score') throw new Error('A Score worker submits scores instead of a report: `hauptling improve submit .hauptling/scores.json`');
    if (fields.status === 'question') return reportQuestion(a, body, fields);
    // PRD "Enforce in code, not prose" part 2: refuse `--status done` when code changed without a test.
    if (a.role === 'impl' && fields.status === 'done') {
      const optOut = await baseConfig(a.repo, a.base).then(c => c?.reportNeedsTest === false);
      if (!optOut) {
        const changed = await clone.reportCodeFiles(a).catch(() => []);
        // Also check uncommitted (dirty) worktree files — clone.files is committed-only.
        const dirty = await clone.dirtyFiles(a).catch(() => []);
        const dirtyCode = dirty.filter(isReportCode);
        const codeFiles = [...new Set([...changed, ...dirtyCode])];
        if (codeFiles.length) {
          const [head, lastCodeCommit] = await Promise.all([
            clone.head(a).catch(() => null),
            clone.lastCodeCommit(a).catch(() => null),
          ]);
          const candidates = head && lastCodeCommit && !dirtyCode.length
            ? db.prepare(`SELECT sha FROM focused_test_runs WHERE agent = ?
                UNION SELECT sha FROM tests WHERE agent = ? AND requester = agent AND purpose = 'agent' AND state = 'done'`).all(a.id, a.id)
            : [];
          let testRow = false;
          for (const { sha } of candidates) {
            if (await clone.contains(a, lastCodeCommit, sha) && await clone.contains(a, sha, head)) {
              testRow = true;
              break;
            }
          }
          if (!testRow) {
            const focused = dirtyCode.length ? 'Commit the code changes, then run a focused test of the changed code' : 'Run a focused test of the changed code';
            // Recovery for the report check (improve ip_5556be): the exact committed-head test request, and the warning that
            // rerunning the suite locally and reading its output leaves the broker's record unchanged. With uncommitted code
            // the head moves when the worker commits (and with no head at all), so name the sha as a placeholder instead.
            const recovery = head && !dirtyCode.length
              ? `\`hauptling test request --sha ${head} --selector <test files>\``
              : '`hauptling test request --sha <HEAD (git rev-parse HEAD)> --selector <test files>`';
            throw new Error(`Branch changed ${codeFiles.length} code file(s) without a test: ${codeFiles.slice(0, 10).join(', ')}${codeFiles.length > 10 ? ` and ${codeFiles.length - 10} more` : ''}. ${focused}, or have the broker record one with ${recovery}. Test output from running the suite yourself is not a record: the broker only records a completed \`hauptling test request\`, so rerunning the tests locally leaves this refusal unchanged. Report again after the test request completes.`);
          }
        }
      }
    }
    labelBrief(a.id, 'yes');
    padCheck(a, 'report', body, sizeId);
    if (a.role === 'rebaser') return reportRebaser(a, body, fields);
    const committed = await commitFor(a, a.title).catch(reportGitFailed);
    const fixNote = a.role === 'impl' ? await autoFix(a) : null;
    // Handoff note ("Decisions and why", ≤ 15 lines; PRD "Lean fix rounds"): from the report call or .hauptling/decisions.md.
    let note = normalizeDecisions(decisions);
    if (!note && a.role === 'impl' && a.dir) {
      note = normalizeDecisions(await host.run(a.slot, ['cat', `${a.dir}/${DECISIONS_NOTE}`]).then(r => r.stdout, () => ''));
    }
    if (note) { kvSet(db, `decisions:${a.id}`, note); sized('handoff', note, a); }
    kvDel(db, `fix-wake:${a.id}`);
    // A plan task whose dependencies have all merged moves onto base first (PRD "Software Factory" part 2).
    if (a.role === 'impl' && a.stack_base && !openDeps(a).length) {
      const from = a.stack_base;
      if (await restack(a) === 'conflict') throw new Error(`The tasks your branch builds on have merged into ${a.base}, and moving your commits onto it conflicts: ${restackHow(a, from)}`);
    }
    const ahead = await clone.ahead(a).catch(reportGitFailed);
    const sha = await (ahead ? pushBranch(a) : clone.head(a)).catch(reportGitFailed);
    // Drop followups claiming push failed / work is on main when the branch really is at the reported sha.
    if (fields.followups.length) {
      const pushFail = /push failed|push.*fail|push didn't|push was rejected|work is on main|push.*not.*branch/i;
      const bad = fields.followups.filter(f => pushFail.test(f));
      if (bad.length) {
        try {
          if (await clone.remoteSha(a, a.branch) === sha) {
            fields.followups = fields.followups.filter(f => !pushFail.test(f));
            if (!fields.followups.length) fields.followups = ['Push succeeded; branch is at reported sha.'];
          }
        } catch { /* lsRemote failed; keep the followup */ }
      }
    }
    if (a.role === 'tests') {
      // Hand the spec tests to the implementer waiting on them; no gate or PR for the test writer.
      if (!ahead) throw new Error('No commits: write the spec tests first, then report');
      update(a.id, { report: body, sha });
      const impl = db.prepare(`SELECT id FROM agents WHERE depends_on = ? AND ${A.sql.waiting()}`).get(a.id);
      if (impl) agents.queue(impl.id, { start_from: a.branch, base: a.base, stack: a.stack, stack_base: a.stack_base });
      emit(a.delegator, a.id, 'tests-ready', `${a.id} spec tests on ${a.branch} (${sha.slice(0, 8)}): ${body}${impl ? ` — starting ${impl.id}` : ''}`);
      await cleanup(a, 'handed-off');
      return { sha, pushed: true, branch: a.branch, committed, note: 'Spec tests handed to the implementer. You are done; this session will close.' };
    }
    const partial = fields.status === 'partial';
    reportCheckLabels(a, { partial, sha });
    const cur = agentRow(a.id);
    let untestedSrc = [];
    if (ahead && a.role === 'impl') {
      const stat = (await clone.stat(cur).catch(() => '')).slice(-4000);
      untestedSrc = partial ? [] : await untestedSrcCheck(cur).catch(e => { log(`untested-src ${a.id}: ${e.message}`); return []; });
      kvSet(db, `report-stat:${a.id}`, JSON.stringify({ sha, stat, ...(untestedSrc.length ? { untestedSrc: untestedSrc.slice(0, 50) } : {}) }));
    }
    landing.store.set(a.id, { held: null, gated: null }); // reported again: gate and merge start afresh on this head
    kvDel(db, `peer-woken:${a.id}`);
    kvDel(db, `question:${a.id}`);
    kvDel(db, `nudged:${a.id}`);
    kvDel(db, `watch:${a.id}`);
    const outside = ahead ? await outsidePaths(cur).catch(e => { log(`paths ${a.id}: ${e.message}`); return []; }) : [];
    const touchedPrd = ahead && await clone.files(cur, changeRange(cur), ['PRD.md'])
      .then(files => files.includes('PRD.md'), e => { log(`PRD diff ${a.id}: ${e.message}`); return false; });
    const guarded = ahead && a.role === 'impl' ? await checkProtected({ ...cur, sha }).catch(e => { log(`protect ${a.id}: ${e.message}`); return null; }) : null;
    if (!guarded) update(a.id, { protected: null });
    markLocalRound(agentRow(a.id));
    agents.report(a.id, { report: body, sha, idle: 0, gate: !ahead ? 'none' : partial ? 'partial' : null, report_status: fields.status, followups: fields.followups.length ? JSON.stringify(fields.followups) : null, questions: null });
    setStatus(a.id, `${partial ? 'partial' : 'done'}: ${a.title}`.slice(0, STATUS_MAX));
    const partialNote = !partial ? '' : ahead && landing.canLandPartial(agentRow(a.id)) ? ' (partial: gate passed, no blocking review findings)' : ' (partial: not merging)';
    const lines = [`${a.id}${partialNote}${touchedPrd ? ' (touched PRD.md)' : ''}: ${body}`, `  spent: ${reportSpend(agentRow(a.id))}`];
    if (fixNote) lines.push(`  ${fixNote}`);
    if (outside.length) lines.push(`  touched outside its plan paths: ${outside.slice(0, 8).join(', ')}${outside.length > 8 ? ` and ${outside.length - 8} more` : ''}`);
    if (fields.followups.length) lines.push(`  followups: ${fields.followups.join(' | ')}`);
    if (guarded) lines.push(`  needs your OK to merge: ${protectWhy(guarded)}`);
    if (untestedSrc.length) lines.push(`  warning: changed ${formatFiles(untestedSrc)} with no test changes`);
    const blocked = blockedFor(a.id, Date.parse(a.created_at));
    if (blocked) lines.push(`  ${blocked}`);
    update(a.id, { blocked: blocked || null });
    emit(a.delegator, a.id, 'report', lines.join('\n'), now(), { status: fields.status, sha, commits: ahead, ...(blocked ? { blocked } : {}), ...(partial && leftoversMap(a) ? { leftovers: true } : {}), ...(fields.followups.length ? { followups: fields.followups } : {}), ...(fixNote ? { fix: fixNote } : {}), ...(a.plan ? { plan: a.plan, task: a.task } : {}), ...(outside.length ? { outside: outside.slice(0, 50) } : {}), ...(untestedSrc.length ? { untestedSrc: untestedSrc.slice(0, 50) } : {}) });
    if (ahead && a.pr_number && note && github.prEdit) {
      const slug = githubSlug(a.repo);
      if (slug) Promise.resolve(github.prEdit(slug, a.pr_number, prBodyFor(agentRow(a.id), { partial }))).catch(e => log(`pr edit ${a.id}: ${e.message}`));
    }
    if (ahead && partial) openPr(agentRow(a.id)).then(() => advanceReport(a.id, 'report')).catch(e => { emit(a.delegator, a.id, 'gate-error', `${a.id}: ${e.message}`); });
    else if (ahead) advanceReport(a.id, 'report').catch(e => { emit(a.delegator, a.id, 'gate-error', `${a.id}: ${e.message}`); });
    else update(a.id, { gate: 'none' });
    const warning = untestedSrc.length ? `Warning: changed ${formatFiles(untestedSrc)} with no test changes. Auto-merge will hold until you add or update a behaviour test and report again.` : null;
    return { sha, pushed: Boolean(ahead), branch: a.branch, committed, status: fields.status, ...(fixNote ? { fix: fixNote } : {}), ...(warning ? { warning } : {}) };
  }

  /**
   * `report --status question`: nothing is pushed; the worker waits (blocked) for its delegator's reply, which
   * arrives as mail and puts it back to work.
   */
  function reportQuestion(a, body, fields) {
    kvDel(db, `nudged:${a.id}`);
    kvDel(db, `watch:${a.id}`);
    markLocalRound(a);
    agents.block(a.id, { idle: 0, report_status: 'question', questions: JSON.stringify(fields.questions) });
    kvSet(db, `question:${a.id}`, now()); // unanswered since (until a reply or its next report)
    setStatus(a.id, `question: ${fields.questions[0]}`.slice(0, STATUS_MAX));
    emit(a.delegator, a.id, 'question', `${a.id} asks its delegator: ${fields.questions.join(' | ')}${body !== fields.questions[0] ? `\n  context: ${body}` : ''}\n  Answer with \`hauptling reply ${a.id} "<answer>"\`.`, now(), { questions: fields.questions, context: body });
    return { status: 'question', note: 'Question sent to your delegator. End your turn now; the answer arrives as your next message.' };
  }

  /** A partial report's PR (GitHub repos), for review and discussion or landing with an existing gate pass. */
  async function openPr(a) {
    const slug = githubSlug(a.repo);
    if (!slug || a.gate === 'push') return null;
    const pr = (a.pr_number ? { url: a.pr_url, number: a.pr_number } : await github.prFind(slug, a.branch))
      || await github.prCreate(slug, a.branch, a.base, a.title, prBodyFor(a, { partial: true }));
    update(a.id, { pr_url: pr.url, pr_number: pr.number });
    return pr;
  }

  /** After a report: PR + auto-merge on GitHub (test job gate when no required checks); local repos get a test job. */
  /** The target repo's hauptling.json as seen in the worker's clone ({} when absent). */
  async function repoConfig(a) {
    try { return JSON.parse((await host.run(a.slot, ['cat', `${a.dir}/hauptling.json`])).stdout); } catch { return {}; }
  }

  const delegatorRow = (id) => db.prepare('SELECT * FROM delegators WHERE id = ?').get(id);

  // ---------- landing (src/landing.mjs): report to merge, through one entry point ----------
  const landing = createLanding({
    db, log, now, emit, update, agentRow, A, github, publicUrl,
    mailMax: MAIL_MAX, statusMax: STATUS_MAX,
    toast: (id, o) => toast(id, o), setStatus: (id, text) => setStatus(id, text), sendMail: (...x) => sendMail(...x),
    delegatorRow: (id) => delegatorRow(id), awaitingMerge: (a, acceptPartial) => awaitingMerge(a, acceptPartial), reportStands: (a) => reportStands(a),
    slug: (a) => githubSlug(a.repo), repoConfig: (a) => repoConfig(a), stackedNote: (a) => stackedNote(a), prBody: (a) => prBodyFor(a),
    reviewOf: (a) => reviewOf(a), approved: (a) => approved(a), minorReviewSettled: (a) => minorReviewSettled(a), requestReview: (a) => requestReview(a),
    partialReviewClear: (a) => partialReviewClear(a), noteReviewStuckMerged: (a) => noteReviewStuckMerged(a),
    gateRound: (id, sha) => tests.gateRound(id, sha), requestGate, openDeps: (a) => openDeps(a),
    protectOf: (a) => protectOf(a), protectWhy: (p) => protectWhy(p), releasePlan: (plan) => releasePlan(plan),
    reportHeld: (a) => reportHeld(a), headMoved: (a, head) => headMoved(a, head), unreadNote: (a) => unreadNote(a),
    emitUnread: (a, note) => emitUnread(a, note), cleanup: (a, state) => cleanup(a, state), reworkAgent: (id, why) => reworkAgent(id, why),
    rebaseReported: (a) => rebaseReported(a), conflictResolvedBy: (id) => conflictResolvedBy(id), conflictBy: (id, by) => conflictBy(id, by),
    gateResult: (a, t, r) => gateResult(a, t, r), testGet: (x) => tests.get(x), poll: () => poll(), mainRun: (a, sha) => mainRun(a, sha).catch(e => log(`main run ${a.id}: ${e.message}`)),
    targets: mergeTargets({ clone, repoClone, github, slug: (a) => githubSlug(a.repo) }),
  });

  function advanceReport(id, trigger) {
    const pending = landing.advance(id, trigger);
    advancingReports.set(id, pending);
    const clear = () => {
      if (advancingReports.get(id) === pending) advancingReports.delete(id);
    };
    pending.then(clear, clear);
    return pending;
  }

  function gateRecoveryHeld(a) {
    const protectedChange = protectOf(a);
    if (protectedChange?.sha === a.sha && landing.store.get(a.id).allowed !== a.sha) return true;
    return (a.gate == null || a.gate === 'push') && a.review_sha === a.sha
      && ['reviewing', 'stuck'].includes(a.review_state) && reviewOf(a)?.order === 'before-gate';
  }

  /**
   * The gate's test jobs for the agent's head: the container job, and a host job when the repo has a host suite
   * this host runs (else the one-time note). Decided before either is queued, so both start together.
   */
  async function requestGate(a, trigger) {
    const suite = await hostSuite(a).catch(e => { log(`host tests ${a.id}: ${e.message}`); return null; });
    // Per-repo opt-in ("gateGpu": true): the GPU command must pass too. It starts with the container job, not after it.
    const cfg = await repoConfig(a).catch(() => ({}));
    const gpu = Boolean(cfg.gateGpu && Array.isArray(cfg.gpu) && await host.gpuAvailable?.());
    // A plan task's checks (PRD "Software Factory" part 4) run in the container job, on its head and its start point.
    const checks = taskChecks(a);
    const checkFrom = checks.length ? (a.stack_base || await clone.forkPoint(a, a.sha).catch(e => { log(`checks ${a.id}: no start point: ${e.message}`); return null; })) : null;
    const cur = agentRow(a.id);
    if (!cur || heldMerge(a.id) || cur.sha !== a.sha) return;
    if (trigger === 'recover-gate' && (!A.reported(cur) || !['tests', 'push'].includes(cur.gate) ||
      !delegatorRow(cur.delegator)?.gate || gateRecoveryHeld(cur) || tests.gateOf(a.id, a.sha) || tests.gatePending(a.id, a.sha))) return;
    const job = ({ gpu: g = false, onHost = false }) => {
      const withChecks = !g && !onHost && checkFrom;
      const req = { agent: a.id, requester: 'hauptling', sha: a.sha, purpose: 'gate', gpu: g, onHost, reuse: withChecks ? null : tests.passedOn(a.repo, a.sha, g, onHost), checks: withChecks ? { checks, from: checkFrom } : null };
      return g && !req.reuse ? tests.gpuRequest(req, cfg) : tests.request(req);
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
  // ---------- host tests (PRD "Host tests in the gate") ----------
  /** The repo is on the host's allowlist (`hostTests` in config.json): GitHub owner/name, or a local repo's path. */
  const hostTestsAllowed = (repo) => { const list = cfg().hostTests; return list.includes(repo) || list.includes(githubSlug(repo)); };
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

  // ---------- plans and stacking (PRD "Software Factory", part 2) ----------
  const PLAN_TASKS_MAX = 30;
  const TASK_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
  /** The spawn options a plan task may carry, besides name, brief, dependsOn and paths. */
  const TASK_SPAWN_KEYS = ['title', 'vendor', 'model', 'effort', 'mode', 'difficulty', 'allowTier', 'testWriter', 'gpu', 'review', 'reviewVendor', 'reviewModel', 'forceVendor'];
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
  const taskAgent = (plan, task) => db.prepare("SELECT * FROM agents WHERE plan = ? AND task = ? AND role = 'impl' ORDER BY rowid DESC LIMIT 1").get(plan, task);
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
    if (!a || A.lost(a)) return 'lost';
    if (A.merged(a)) return 'merged';
    if (A.reported(a) && a.sha && landing.cleared(a.id) === a.sha) return 'cleared';
    return 'pending';
  }
  const openDeps = (a) => depsOf(a).filter(n => depState(a.plan, n) !== 'merged');
  /** A dependency whose merge is under way: its branch is about to go, so dependents wait until it is recorded merged. */
  const mergingDep = (a) => depsOf(a).find(n => { const d = taskAgent(a.plan, n); return d && landing.merging(d.id); }) || null;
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
    const opts = { delegator: d, brief: t.map ? mapBrief(t, requirements) : goals.renderBrief(t, requirements), host: 'hub', plan, task: t.name, hold: hold || Boolean(t.map), paths: t.paths };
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
    if (!p || p.state !== 'active' || !A.waiting(w) || taskAgent(planId, name)?.id !== id) return;
    const t = planTasks(p).find(x => x.name === name);
    if (!t?.map) return;
    let items = t.map.items;
    if (t.map.itemsFrom) {
      setStatus(id, `waiting: listing its items (${t.map.itemsFrom.join(' ')})`.slice(0, STATUS_MAX));
      try { items = parseItems(await listItems(w, t.map.itemsFrom)); }
      catch (e) { return mapFailed(planId, name, id, `"itemsFrom" (${t.map.itemsFrom.join(' ')}) failed: ${shortError(e.message)}`); }
      if (!A.waiting(agentRow(id)) || planRow(planId)?.state !== 'active') return; // killed or cancelled meanwhile
    }
    if (t.map.script) return mapQueue(p, t, id, items ?? null);
    const size = batchSize(t);
    const tooMany = batchesProblem(items.length, size);
    if (tooMany) return mapFailed(planId, name, id, tooMany);
    if (!items.length) {
      setMap(planId, name, { agent: id, kind: 'items', state: 'done', items: 0, batch: size, batches: [] });
      setStatus(id, 'merged: no items, nothing to do');
      agents.merge(id);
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
    agents.fail(id);
    setStatus(id, `failed: ${why}`.slice(0, STATUS_MAX));
    emit(planRow(planId).delegator, id, 'failed', `${id} (plan ${planId}, map task ${name}) failed: ${why.slice(0, 400)}. Fix the map (amend the plan), then \`hauptling plan retry ${planId} ${name}\`.`, now(), { plan: planId, task: name });
  }
  /** A batch merged or was lost: the map task merges once all its batches have; a loss holds what depends on the map. */
  async function batchChanged(p, mapName, a, to) {
    const m = taskAgent(p.id, mapName);
    const rec = mapRec(p, mapName);
    if (!m || !rec?.batches?.length) return;
    const n = rec.batches.length;
    if (A.merged(to)) {
      if (!A.waiting(m)) return;
      const merged = rec.batches.filter(b => A.merged(taskAgent(p.id, b.name))).length;
      if (merged < n) { setStatus(m.id, `map: ${merged}/${n} batches merged`); return; }
      setMap(p.id, mapName, { ...rec, state: 'done' });
      setStatus(m.id, `merged: all ${n} batches merged`);
      agents.merge(m.id);
      return;
    }
    if (p.state !== 'active' || kvGet(db, `dep-lost:${a.id}`)) return;
    kvSet(db, `dep-lost:${a.id}`, now());
    const held = dependentsOf(p, mapName).filter(x => !A.ended(x) && !A.lost(x));
    emit(p.delegator, a.id, 'dep-lost', `${a.id} (plan ${p.id}, batch ${a.task} of map task ${mapName}) ${to.state}; the map waits for it${held.length ? `, and so do ${held.map(x => `${x.task} (${x.id})`).join(', ')}` : ''}. \`hauptling plan retry ${p.id} ${a.task}\` redoes it.`, now(), { plan: p.id, task: a.task, map: mapName, state: to.state, held: held.map(x => ({ task: x.task, agent: x.id })) });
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
  const mapRunning = (a) => A.working(a) && ['sample', 'full'].includes(scriptMapOf(a)?.rec.state);
  /** Script maps whose container this broker process waits on. */
  const mapWaits = new Set();
  /** A script map started (its dependencies merged, its items listed): its own row is queued and takes a slot like a worker. */
  async function mapQueue(p, t, id, items, version = 1) {
    setMap(p.id, t.name, { agent: id, kind: 'script', state: 'queued', version, ...(items ? { items } : {}) });
    agents.queue(id, { idle: 0 });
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
    agents.work(a.id, { ...STARTED, base: a.base, idle: 0 });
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
      if (A.working(cur)) failAgent(cur, `script map: starting its ${phase} run failed: ${e.message}`, `${a.id} (plan ${m.p.id}, script map ${m.t.name}) failed: starting its ${phase} run failed: ${shortError(e.message)}. \`hauptling plan retry ${m.p.id} ${m.t.name}\` runs it again.`);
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
      agents.wait(id, { idle: 0 }); // gives up its slot until the script is fixed
      const how = goalEngine.row(m.p.delegator) ? `hauptling goal map-script ${m.t.name} FILE` : `hauptling plan map-script ${m.p.id} ${m.t.name} FILE`;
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
      if (A.working(cur)) failAgent(cur, `script map: its report failed: ${e.message}`, `${id} ${where} failed: its full run ended (${countsLine(r.counts)}) but reporting it failed: ${shortError(e.message)}. \`hauptling plan retry ${m.p.id} ${m.t.name}\` runs it again.`);
      return;
    }
    if (!res.pushed && clean) { // nothing to merge: it just completes, which counts as merged for its dependents
      await cleanup(agentRow(id), 'merged');
      setStatus(id, `merged: script map, no changes (${countsLine(r.counts)})`.slice(0, STATUS_MAX));
      return;
    }
    // Reported with its container gone: parked, so it holds no slot while its gate, review and PR run.
    if (A.reportedRunning(agentRow(id))) agents.park(id, { idle: 0 });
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
    const lines = (rec.batches || []).map(b => { const x = taskAgent(p.id, b.name); return `- ${b.name} (${b.items.length} items; ${x ? `${x.id}, ${A.shown(x)}` : 'no agent'}): ${x?.report || '(no report)'}`; });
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
      if (!A.lost(src) && !(dry && A.exited(src))) return null; // brought back meanwhile
      ({ from, map: mapName } = prev);
      brief = newBrief != null ? bounded(newBrief, 100000, 'Brief') : src.brief;
      gen = prev.gen + 1;
    } else {
      mapName = rule === 'leftovers' && leftoversMap(src);
      if (!mapName || !A.reported(src) || src.report_status !== 'partial') return null;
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
    emit(p.delegator, made.id, 'map-leftovers', `${made.id} (plan ${p.id}, task ${src.task}) takes the leftovers of ${prev ? `${prev.source}: ${src.id}, the follow-up before it, was ${A.shown(src)}` : `${src.id} (partial)`}${from ? `, going on from ${from}` : ''}`, now(), { plan: p.id, task: src.task, map: mapName, source: src.id, gen });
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
    const rerun = rec?.state === 'sample-failed' && A.waiting(a);
    if (a && rec && !rerun && !A.lost(a)) throw new Error(`${task} (${a.id}) is ${rec.state === 'reported' ? 'reported' : `${A.shown(a)}${['sample', 'full'].includes(rec.state) ? `, in its ${rec.state} run` : ''}`}: a script is replaced only before the task starts, after its sample didn't come out clean, or once it is lost`);
    db.prepare('UPDATE plans SET tasks = ? WHERE id = ?').run(JSON.stringify(tasks.map(x => (x.name === task ? { ...x, map: { ...x.map, script } } : x))), p.id);
    if (!rerun) return { plan: p.id, task, stored: true, ...(a ? { agent: a.id, state: A.shown(a) } : {}) };
    await mapQueue(planRow(p.id), { ...t, map: { ...t.map, script } }, a.id, rec.items ?? null, (rec.version || 1) + 1);
    return { plan: p.id, task, agent: a.id, state: agentRow(a.id).state, version: (rec.version || 1) + 1 };
  }
  /** Broker start: a script map's run that was going on waits again for its container, or starts again (its ledger kept). */
  async function recoverMaps() {
    const out = [];
    for (const a of db.prepare(`SELECT * FROM agents WHERE host = 'hub' AND ${A.sql.working()} AND plan IS NOT NULL`).all()) {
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
    for (const a of db.prepare(`SELECT * FROM agents WHERE host = 'hub' AND report_status = 'partial' AND plan IS NOT NULL AND ${A.sql.reported()}`).all()) {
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
    for (const w of db.prepare(`SELECT * FROM agents WHERE plan = ? AND ${A.sql.waiting()} AND depends_on IS NULL`).all(planId)) {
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
      if (landing.store.get(w.id).stack_wait && states.some(([, s]) => s !== 'merged')) continue; // their heads conflicted: after they land
      let open = states.filter(([, s]) => s === 'cleared').map(([n]) => n);
      open = open.filter(n => !open.some(m => m !== n && anc.get(m).has(n)));
      const heads = open.map(n => taskAgent(planId, n));
      agents.queue(w.id, { start_from: heads[0]?.branch ?? null, stack: heads.length ? JSON.stringify(Object.fromEntries(heads.map(h => [h.task, h.branch]))) : null, stack_base: null });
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
    const saved = Object.entries(JSON.parse(a.stack));
    const heads = [];
    const missing = [];
    for (const [name, branch] of saved) {
      const present = await clone.pushed({ ...a, branch });
      const dep = taskAgent(a.plan, name);
      if (A.merged(dep)) continue;
      if (present) heads.push([name, branch]);
      else missing.push({ name, branch, dep: dep?.branch === branch ? dep : null });
    }
    const fromBase = heads.length !== saved.length;
    if (fromBase) await clone.fetch(a, a.base);
    const baseRef = `origin/${a.base}`;
    const slug = githubSlug(a.repo);
    for (const { name, branch, dep } of missing) {
      if (dep?.sha && await clone.contains(a, dep.sha, baseRef)) continue;
      if (dep?.pr_number && slug) {
        // GitHub can delete a squash-merged branch before the broker sees the PR's new state.
        const pr = await github.prView(slug, dep.pr_number).catch(() => null);
        if (pr?.state === 'MERGED' && pr.mergeCommit?.oid && await clone.contains(a, pr.mergeCommit.oid, baseRef)) continue;
      }
      throw new Error(`Dependency ${name}'s branch ${branch} is missing and its commit${dep?.sha ? ` ${dep.sha.slice(0, 12)}` : ''} could not be found on ${a.base}`);
    }
    const from = fromBase ? null : (heads[0]?.[1] ?? null);
    await clone.checkout(a, from ?? a.base, { fetch: false });
    if (!heads.length) {
      const fields = { start_from: null, stack: null, stack_base: null };
      update(a.id, fields);
      return { ...a, ...fields };
    }
    let shas, base;
    try { ({ shas, start: base } = await clone.stack(a, heads, { fromBase })); }
    catch (e) {
      if (!e.conflict) throw e;
      throw Object.assign(new Error(`${heads.map(([n]) => n).join(' and ')} don't merge cleanly (${e.conflict}: ${shortError(e.message)}); it starts once they land on ${a.base}`), { stackWait: true });
    }
    const fields = { start_from: from, stack: JSON.stringify(shas), stack_base: base };
    update(a.id, fields);
    return { ...a, ...fields };
  }
  /** Its dependency heads conflicted: back to waiting, to start from base once they have all merged. */
  function stackWait(a, e) {
    landing.store.set(a.id, { stack_wait: now() });
    agents.wait(a.id, { step: null, stack: null, stack_base: null, start_from: null });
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
      const where = A.merged(d) ? `merged into ${a.base}` : stack[n] ? `its head ${/^[0-9a-f]{40}$/.test(stack[n]) ? stack[n].slice(0, 8) : stack[n]} is in your branch` : 'included in your starting branch';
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
    const files = await clone.files(a);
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
    if (!a || a.role !== 'impl') return [];
    if (!a.plan) {
      try { const checks = JSON.parse(a.checks || '[]'); return Array.isArray(checks) ? checks : []; } catch { return []; }
    }
    if (!a.task) return [];
    const p = planRow(a.plan);
    const c = taskSpecOf(p, a.task)?.checks;
    return Array.isArray(c) ? c : [];
  }
  /** For the dashboard: what a plan task still waits on (waiting: to pass gate and review; afterwards: to merge). */
  function planWaits(a) {
    if (!a?.plan || A.ended(a)) return null;
    return depsOf(a).filter(n => { const st = depState(a.plan, n); return A.waiting(a) ? st !== 'merged' && st !== 'cleared' : st !== 'merged'; });
  }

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
    const files = await clone.files(a);
    const p = a.plan && planRow(a.plan);
    const own = taskSpecOf(p, a.task)?.paths || [];
    const ownRes = own.map(globRegex);
    const res = globs.map(globRegex);
    const hit = files.filter(f => res.some(r => r.test(f)) && !ownRes.some(r => r.test(f)));
    let lines = null;
    if (max) lines = await clone.size(a);
    const over = max && lines > max;
    const found = hit.length || over ? { sha: a.sha, files: hit.slice(0, 50), lines, max } : null;
    update(a.id, { protected: found ? JSON.stringify(found) : null });
    return found;
  }
  const protectOf = (a) => { try { return a.protected ? JSON.parse(a.protected) : null; } catch { return null; } };
  const protectWhy = (p) => [p.files.length && `touches protected ${p.files.slice(0, 5).join(', ')}${p.files.length > 5 ? ` and ${p.files.length - 5} more` : ''}`, p.max && p.lines > p.max && `changes ${p.lines} lines (max ${p.max})`].filter(Boolean).join('; ');
  /** `hauptling allow`: the held merge goes on (for this reported head only). */
  async function allow({ agent }) {
    const a = mustAgent(agent);
    const p = protectOf(a);
    if (!p || p.sha !== a.sha) throw new Error(`${a.id} is not held for protected paths`);
    landing.store.set(a.id, { allowed: a.sha });
    await landing.advance(a.id, 'allow');
    return { allowed: a.id, sha: a.sha };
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
    await clone.fetch(a, a.base);
    if (A.reported(a) && await clone.head(a) !== a.sha) return null;
    const r = await rebase(a, a.stack_base);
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
   * The agent's clone rebased onto base (only its commits after `from`, when given). A stop whose conflicts are all in
   * generated files (the repo's `regenerate` globs, then REGENERATE) or add-only union hunks (JS/TS import blocks and
   * the repo's `unionGlobs`) is finished here. Returns 'clean' or 'conflict' (aborted).
   */
  async function rebase(a, from = null, { onConflict = null } = {}) {
    const live = Boolean(host.workerExec && a.slot && A.atWork(agentRow(a.id)));
    let cfgLoaded = null;
    const loadCfg = async () => (cfgLoaded ||= await repoConfig(a).catch(() => ({})));
    let rules = null;
    const regenRule = async (f) => {
      if (!rules) {
        const cfg = await loadCfg();
        const own = cfg.regenerate && typeof cfg.regenerate === 'object' && !Array.isArray(cfg.regenerate) ? cfg.regenerate : {};
        rules = [...Object.entries(own), ...Object.entries(REGENERATE)]
          .filter(([g, argv]) => typeof g === 'string' && Array.isArray(argv) && argv.length && argv.every(x => typeof x === 'string'))
          .map(([g, argv]) => ({ re: globRegex(g), argv }));
      }
      return rules.find(r => r.re.test(f));
    };
    let unionRes = null;
    const resolve = async (f, text) => {
      if (!unionRes) {
        const cfg = await loadCfg();
        const globs = Array.isArray(cfg.unionGlobs) ? cfg.unionGlobs.filter(g => typeof g === 'string' && g.trim()) : [];
        unionRes = globs.map(globRegex);
      }
      return resolveConflictText(f, text, { union: unionRes.some(re => re.test(f)) });
    };
    const regenerate = live ? async (f) => {
      const rule = await regenRule(f);
      if (!rule) return null;
      const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.';
      return () => host.workerExec(a.id, ['sh', '-c', 'cd "$1" && shift && exec "$@"', 'sh', dir, ...rule.argv], { timeout: 600e3 });
    } : null;
    return clone.rebase(a, { from, regenerate, resolve, onConflict, log: (m) => log(`rebase ${a.id}: ${m}`) });
  }
  // ---------- cheap rebases (PRD "Cheap rebases") ----------
  const getRebaseState = (id) => { try { return JSON.parse(kvGet(db, `rebase:${id}`) || 'null'); } catch { return null; } };
  const setRebaseState = (id, st) => kvSet(db, `rebase:${id}`, JSON.stringify(st));
  const conflictResolvedBy = (id) => {
    const st = getRebaseState(id);
    if (!st?.by) return null;
    return st.by === 'rebaser' && st.rebaser ? `rebaser ${st.rebaser}` : st.by;
  };
  const conflictBy = (id, by, extra = {}) => setRebaseState(id, { ...(getRebaseState(id) || {}), by, ...extra });
  /** An active or queued rebaser worker for implementer `id`, or null. */
  const activeRebaser = (id) => db.prepare(`SELECT * FROM agents WHERE role = 'rebaser' AND depends_on = ? AND ${A.sql.live()} ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(id) || null;

  /**
   * Spawns a fresh cheap rebaser on `a`'s branch: balancer tier 1 with local preferred (as rule mode easy).
   * Returns `{ id, vendor, model }` or null if no vendor/model is available.
   */
  async function spawnRebaser(a, { conflicts = [], gateFailure = null } = {}) {
    const cfg = models();
    const localOpt = localCandidate({ queued: true, difficulty: 'easy' });
    const res = rankVendors(balanceOpts({ cfg, resetSoonMin: resetSoonMinutes(), tier: 1, hard: false, mode: 'cheapest', allowTier: !hasVendorPrefer(cfg), local: localOpt }));
    const picked = res.chosen || res.ranked.find(c => !c.refused) || res.ranked[0];
    if (!picked) return null;
    const vendor = picked.vendor;
    const entry = placementModel(cfg, vendor, picked.model, picked.endpoint);
    if (!entry) return null;
    if (vendor !== 'local' && refused(vendor, entry.id)) return null;
    const eff = effortForMoved(cfg, vendor, entry, undefined);
    if (vendor !== 'local') kvSet(db, 'rr_vendor', vendor);
    const slug = githubSlug(a.repo);
    const ownPr = slug && a.pr_number && github.prDetails ? await github.prDetails(slug, a.pr_number).catch(() => null) : null;
    let basePrs = [];
    try {
      const mb = await clone.forkPoint(a, a.sha).catch(() => null);
      if (mb) {
        const files = conflicts.map(c => c.file);
        const commits = (await clone.logRange(a, `${mb}..origin/${a.base}`, files)).slice(0, 5);
        basePrs = await Promise.all(commits.map(async c => {
          const m = /\(#(\d+)\)\s*$/.exec(c.subject);
          const num = m ? Number(m[1]) : null;
          let title = c.subject, body = c.body;
          if (num && slug && github.prDetails && !body) {
            const pr = await github.prDetails(slug, num).catch(() => null);
            if (pr) { title = pr.title || title; body = pr.body || body; }
          }
          return { sha: c.sha, number: num, title, body };
        }));
      }
    } catch (e) { log(`rebaser context ${a.id}: ${e.message}`); }
    const testCfg = await repoConfig(a).catch(() => ({}));
    const brief = buildRebaseBrief({ impl: a, conflicts, ownPr, basePrs, testCfg, gateFailure });
    const id = `${vendor}_${sanitizeModel(entry.id)}_${hex(3).slice(0, 5)}`;
    const front = db.prepare('SELECT COALESCE(MIN(priority), 1) - 1 n FROM agents WHERE delegator = ?').get(a.delegator).n;
    const auto = vendor === 'local' ? null : JSON.stringify({ mode: 'cheapest', tier: 1, allowTier: !hasVendorPrefer(cfg) });
    agents.create({
      id, delegator: a.delegator, vendor, model: entry.id, repo: a.repo, base: a.base, branch: a.branch,
      brief, title: `Rebase: ${a.title}`.slice(0, 72), role: 'rebaser', depends_on: a.id, start_from: a.branch,
      effort: eff, want_host: 'hub', auto, priority: front,
    });
    if (vendor === 'local') setLocalState(id, { endpoint: entry.endpoint, allowTier: true });
    emit(a.delegator, a.id, 'rebase-requested', `${a.id}: conflict with ${a.base}; spawned rebaser ${id} (${vendor}/${entry.id})`, now(), { rebaser: id, vendor, model: entry.id });
    await startQueued(a.delegator);
    return { id, vendor, model: entry.id };
  }

  /** Wakes the original implementer after a rebaser couldn't resolve, failed, or exited. */
  async function wakeImplAfterRebaser(impl, rebaserId, why) {
    const cur = agentRow(impl.id);
    if (!cur || A.ended(cur)) return;
    conflictBy(cur.id, 'implementer');
    reworkAgent(cur.id, 'rebaser could not resolve');
    emit(cur.delegator, cur.id, 'merge-failed', `${cur.id}: ${why}; waking implementer to rebase`, now(), { sha: cur.sha, rebaser: rebaserId });
    await sendMail('hauptling', cur.id, `${why}. Rebase onto origin/${cur.base}, resolve conflicts, test, then report again.`.slice(0, MAIL_MAX));
  }

  /** `hauptling report` from a fresh rebaser: push & gate on success, or wake the implementer on partial. */
  async function reportRebaser(r, body, fields) {
    const impl = agentRow(r.depends_on);
    if (fields.status === 'partial') {
      update(r.id, { report: body });
      await cleanup(r, 'handed-off');
      if (impl && !A.ended(impl)) await wakeImplAfterRebaser(impl, r.id, `Rebaser ${r.id} could not resolve the conflict with ${impl.base}: ${body}`);
      return { sha: null, pushed: false, branch: r.branch, committed: false, status: 'partial', note: 'Handed back to the implementer. You are done; this session will close.' };
    }
    const committed = await commitFor(r, r.title).catch(reportGitFailed);
    const sha = await pushBranch(r).catch(reportGitFailed);
    update(r.id, { report: body, sha });
    if (impl && !A.ended(impl)) {
      const prev = getRebaseState(impl.id) || {};
      const gateFails = prev.by === 'rebaser' ? (prev.gateFails || 0) : 0;
      setRebaseState(impl.id, { by: 'rebaser', rebaser: r.id, sha, gateFails });
      landing.store.set(impl.id, { rebased: sha, held: null, gated: null });
      const keep = approved(impl);
      update(impl.id, { sha, gate: null, ...(keep ? { review_sha: sha } : {}) });
      emit(impl.delegator, impl.id, 'rebased', `${impl.id}: conflict with ${impl.base} resolved by rebaser ${r.id} (${sha.slice(0, 8)}): ${body}; gate runs again${keep ? ', review approval kept' : ''}`, now(), { sha, rebaser: r.id, resolvedBy: `rebaser ${r.id}` });
    }
    await cleanup(r, 'handed-off');
    if (impl && !A.ended(agentRow(impl.id))) {
      landing.advance(impl.id, 'rebased').catch(e => emit(impl.delegator, impl.id, 'gate-error', `${impl.id}: ${e.message}`));
    }
    return { sha, pushed: true, branch: r.branch, committed, status: 'done', note: 'Rebase pushed for gate verification. You are done; this session will close.' };
  }

  /**
   * A PR that won't merge (conflicts with base) while its worker is reported: the broker rebases it onto base itself.
   * Clean (or only generated files / union hunks in the way): pushed and gated again, a review approval kept.
   * Real conflict: spawns a fresh cheap rebaser on the task's branch instead of waking the implementer.
   */
  async function rebaseReported(a) {
    if (!githubSlug(a.repo) || !A.reported(a) || a.stack_base || heldMerge(a.id)) return null;
    const running = activeRebaser(a.id);
    if (running) return running.id;
    if (landing.store.get(a.id).rebased === a.sha) return null; // broker/rebaser head didn't merge either: the worker takes over
    await clone.fetch(a, a.base);
    if (await clone.head(a) !== a.sha) return null;
    let conflicts = [];
    const r = await rebase(a, null, { onConflict: (c) => { conflicts = c; } });
    if (r === 'clean') {
      if (await clone.head(a) === a.sha) return null; // nothing moved: not a conflict a rebase fixes
      const sha = await pushBranch(a);
      landing.store.set(a.id, { rebased: sha });
      setRebaseState(a.id, { by: 'union', sha, gateFails: 0 });
      const keep = approved(a);
      update(a.id, { sha, gate: null, ...(keep ? { review_sha: sha } : {}) });
      emit(a.delegator, a.id, 'rebased', `${a.id}: its PR conflicted with ${a.base}; resolved by union (${sha.slice(0, 8)}), gate runs again${keep ? ', review approval kept' : ''}`, now(), { sha, resolvedBy: 'union' });
      landing.advance(a.id, 'rebased').catch(e => emit(a.delegator, a.id, 'gate-error', `${a.id}: ${e.message}`));
      return sha;
    }
    const rb = await spawnRebaser(a, { conflicts });
    return rb ? rb.id : null;
  }
  const restackHow = (a, from) => `run \`git rebase --onto origin/${a.base} ${from.slice(0, 12)}\` (it keeps only your own commits), resolve the conflicts, test, then report again`;
  /** A reported plan task after its last dependency merged: restacked, pushed and gated again (a clean move keeps its review approval). */
  async function restackReported(x, why) {
    const from = x.stack_base;
    const r = await restack(x);
    // Nothing to move (a local repo, which merges without squashing, or no stack): the held merge goes on, from the gate.
    if (!r) return landing.advance(x.id, 'restack').catch(e => emit(x.delegator, x.id, 'gate-error', `${x.id}: ${e.message}`));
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
    landing.advance(a.id, 'restack').catch(e => emit(a.delegator, a.id, 'gate-error', `${a.id}: ${e.message}`));
  }

  /** A plan task merged or was lost (from `update`): its dependents restack, start or are held; the plan may be done. */
  async function planChanged(planId, id, to) {
    const p = planRow(planId);
    const a = agentRow(id);
    if (!p || !a || taskAgent(planId, a.task)?.id !== id) return; // a replaced agent
    const mapName = mapOfBatch(p, a.task);
    // A lost leftovers follow-up: the rules spawn it again, or its lost event wakes (not [dep-lost]).
    if (A.lost(to) && followupOf(id)) return;
    if (mapName) return batchChanged(p, mapName, a, to);
    if (A.merged(to)) {
      for (const x of dependentsOf(p, a.task)) {
        if (A.ended(x) || A.lost(x) || A.waiting(x) || openDeps(x).length) continue;
        const why = `${a.task} (${a.id}), which it builds on, merged into ${a.base}`;
        if (A.reported(x)) await restackReported(x, why).catch(e => log(`restack ${x.id}: ${e.message}`));
        else if (x.stack_base) await sendMail('hauptling', x.id, `${a.task} (${a.id}), which your branch builds on, merged into ${x.base}. Keep working: when you report, your branch is moved onto ${x.base} for you.`.slice(0, MAIL_MAX));
      }
      releasePlan(planId);
      if (planTasks(p).every(t => A.merged(taskAgent(planId, t.name)))) {
        db.prepare("UPDATE plans SET state = 'done', ended_at = ? WHERE id = ? AND state = 'active'").run(now(), planId);
        emit(p.delegator, null, 'plan-done', `plan ${planId}${p.title ? ` (${p.title})` : ''}: every task merged`, now(), { plan: planId });
      }
      return;
    }
    if (p.state !== 'active' || kvGet(db, `dep-lost:${id}`)) return;
    const held = dependentsOf(p, a.task).filter(x => !A.ended(x) && !A.lost(x));
    if (!held.length) return;
    kvSet(db, `dep-lost:${id}`, now());
    emit(p.delegator, id, 'dep-lost', `${id} (plan ${planId}, task ${a.task}) ${to.state}; held until it is redone: ${held.map(x => `${x.task} (${x.id})`).join(', ')}. \`hauptling plan retry ${planId} ${a.task}\` redoes it; \`hauptling plan detach ${planId} <task>\` lets one go on without it; or kill them.`, now(), { plan: planId, task: a.task, state: to.state, held: held.map(x => ({ task: x.task, agent: x.id })) });
  }

  /**
   * Minimal review summary for a plan or goal task's current head (PRD "Software Factory", task graph), else null.
   * Clears once a newer head has not entered review yet; replaces finished verdicts when a new head is under review.
   */
  function taskReview(a) {
    if (!a || !a.review_state || a.review_sha !== a.sha) return null;
    if (a.review_state === 'reviewing') {
      const r = a.reviewer ? agentRow(a.reviewer) : null;
      if (!r) return null;
      let state = 'reviewing';
      if (A.queued(r)) {
        const rw = resetWaitInfo(r);
        if (rw?.waiting) state = `waiting for ${rw.vendor} reset`;
        else {
          const hn = headroomNote(r);
          if (hn) state = hn.startsWith('waiting for headroom') ? 'waiting for headroom' : hn.startsWith('waiting for plan') ? 'waiting for plan' : hn;
          else if (r.vendor !== 'local' && !refused(r.vendor, r.model) && billingFor(r.vendor, r.model) !== 'api' && exhausted(r.vendor, r.model)) state = `waiting for ${r.vendor} reset`;
          else state = 'queued';
        }
      } else if (A.paused(r)) {
        state = 'paused';
      } else if (A.waiting(r)) {
        state = 'queued';
      }
      return { reviewer: r.id, round: a.review_round || 1, state, verdict: null };
    }
    if (['approved', 'changes', 'stuck', 'minor-settled'].includes(a.review_state)) {
      const verdict = a.review_state === 'approved' ? 'approve' : 'changes';
      const rev = (a.review_round
        ? db.prepare('SELECT reviewer, round, verdict, summary, findings FROM reviews WHERE agent = ? AND round = ? ORDER BY id DESC LIMIT 1').get(a.id, a.review_round)
        : null)
        || db.prepare('SELECT reviewer, round, verdict, summary, findings FROM reviews WHERE agent = ? ORDER BY id DESC LIMIT 1').get(a.id);
      const reviewer = rev?.reviewer || a.reviewer || null;
      if (!reviewer) return null;
      let summary = (rev?.summary || '').replace(/\s+/g, ' ').trim();
      if (!summary && verdict === 'changes' && rev?.findings) {
        try {
          const list = JSON.parse(rev.findings);
          if (Array.isArray(list) && list.length) {
            const first = String(list[0].text || '').replace(/\s+/g, ' ').trim();
            summary = list.length === 1 ? first : `${list.length} findings: ${first}`;
          }
        } catch {}
      }
      if (summary.length > 160) summary = `${summary.slice(0, 159)}…`;
      return {
        reviewer,
        round: rev?.round || a.review_round || 1,
        state: a.review_state,
        verdict,
        ...(summary ? { summary } : {}),
      };
    }
    return null;
  }

  /** Quota wait details for a queued agent (`{ resets_at, vendor, detail }`), or null when not held by quota. */
  function quotaWaitInfo(a) {
    if (!a || !A.queued(a)) return null;
    const rw = resetWaitInfo(a);
    if (rw?.waiting) {
      return {
        resets_at: rw.resets_at || null,
        vendor: rw.vendor,
        detail: `waiting for ${rw.vendor} ${rw.window_label} reset`,
      };
    }
    const hn = headroomNote(a);
    if (hn) {
      let resets_at = nextPoolReset(a.vendor, a.model)?.resets_at || null;
      if (!resets_at) {
        const nowMs = Date.now();
        resets_at = allReadings()
          .filter(r => r.resets_at && Date.parse(r.resets_at) > nowMs)
          .sort((x, y) => Date.parse(x.resets_at) - Date.parse(y.resets_at))[0]?.resets_at || null;
      }
      return { resets_at, vendor: a.vendor, detail: hn };
    }
    if (a.vendor !== 'local' && !refused(a.vendor, a.model) && billingFor(a.vendor, a.model) !== 'api' && exhausted(a.vendor, a.model)) {
      return {
        resets_at: nextPoolReset(a.vendor, a.model)?.resets_at || null,
        vendor: a.vendor,
        detail: `waiting for ${a.vendor} reset`,
      };
    }
    if (a.vendor !== 'local' && refused(a.vendor, a.model)) {
      return { resets_at: null, vendor: a.vendor, detail: `${a.vendor} API credit ran out` };
    }
    if (a.unpark?.startsWith(A.QUOTA_PARK)) {
      return {
        resets_at: nextPoolReset(a.vendor, a.model)?.resets_at || null,
        vendor: a.vendor,
        detail: a.unpark,
      };
    }
    return null;
  }

  /** Display host name for a task node: the satellite name, or this hub's hostname (`old`, etc.). */
  const taskHostName = (a) => (!a ? null : !a.host || a.host === 'hub' ? (host?.name || hostname()) : a.host);

  /** Spend summary for a plan or goal task (combining rebasers, keeping `estimated` flag when cost is estimated). */
  function taskCostSummary(a) {
    if (!a) return null;
    const { usage } = taskSpendData(a);
    if (!usage) return null;
    const s = goals.agentSpend(usage);
    const usd = Math.round(s.usd * 10000) / 10000;
    if (!(usd > 0 || s.tokens > 0)) return null;
    return { usd, tokens: s.tokens, priced: s.priced, ...(usage.cost_estimated ? { estimated: true } : {}) };
  }

  /**
   * Shared server-side task graph metadata for `planShow` and `goal.status`: derived `activity` (one icon + subtitle),
   * `vendor`, `host`, `prNumber`, `retries`, `testRounds`, and `spent`.
   */
  function taskGraphMeta(p, t, a, { map = null, status = null, review = null, retries = 0, alwaysSpent = false } = {}) {
    const openDeps = a
      ? (planWaits(a) || [])
      : (t.dependsOn || []).filter(n => !A.merged(taskAgent(p.id, n)));
    const tw = a?.depends_on && A.waiting(a) ? agentRow(a.depends_on) : null;
    const gateJobs = a?.sha ? tests.gateRound(a.id, a.sha) : [];
    const openGateJob = a
      ? db.prepare(`SELECT * FROM tests WHERE agent = ? AND purpose IN ('gate', 'rerun', 'base-check') AND state IN ('queued', 'running')
          ORDER BY CASE WHEN state = 'running' THEN 0 ELSE 1 END, created_at DESC, rowid DESC LIMIT 1`).get(a.id) ?? null
      : null;
    const openAgentJob = a
      ? db.prepare(`SELECT * FROM tests WHERE agent = ? AND purpose = 'agent' AND state IN ('queued', 'running')
          ORDER BY CASE WHEN state = 'running' THEN 0 ELSE 1 END, created_at DESC, rowid DESC LIMIT 1`).get(a.id) ?? null
      : null;
    const activeJob = openGateJob || openAgentJob;
    const tProg = activeJob?.state === 'running' ? tests.progress(activeJob.id, activeJob.claimed_at) : null;
    const expTests = activeJob?.state === 'running'
      ? tests.views.expectedTests(activeJob.repo, activeJob.gpu, activeJob.selector, activeJob.on_host)
      : null;
    const land = a ? landing.store.get(a.id) : null;
    const qw = a && A.queued(a) ? quotaWaitInfo(a) : null;
    const ask = a && A.blocked(a)
      ? db.prepare('SELECT question, at FROM asks WHERE agent = ? AND answered_at IS NULL ORDER BY id DESC LIMIT 1').get(a.id) ?? null
      : null;
    const revRow = review && !review.verdict && review.reviewer ? agentRow(review.reviewer) : null;
    const revQuota = revRow && A.queued(revRow) ? quotaWaitInfo(revRow) : null;
    let hostDown = null;
    if (a && A.live(a) && a.host && a.host !== 'hub') {
      const h = db.prepare('SELECT online, lost_at FROM hosts WHERE name = ?').get(a.host);
      if (h && !h.online) hostDown = h.lost_at ? 'lost' : 'offline';
    }
    const blocker = a && A.queued(a) && !qw ? blockerNote(a) : null;
    const activity = deriveTaskActivity({
      agent: a,
      dependsOn: t.dependsOn || [],
      openDeps,
      review,
      reviewerSince: revRow?.updated_at || revRow?.created_at || null,
      reviewerResetsAt: revQuota?.resets_at || null,
      gateJobs,
      openGateJob,
      openAgentJob,
      testProgress: tProg,
      expectedTests: expTests,
      testWriter: tw?.role === 'tests' ? tw : null,
      landing: land,
      quotaWait: qw,
      ask,
      hostDown,
      status,
      blocker,
      map,
    });
    const implCount = db.prepare("SELECT COUNT(*) n FROM agents WHERE plan = ? AND task = ? AND role = 'impl'").get(p.id, t.name).n;
    const totalRetries = Math.max(Number(retries) || 0, Math.max(0, implCount - 1));
    const testRounds = a ? tests.rounds(a.id) : 0;
    const spent = taskCostSummary(a);
    const vendor = a?.vendor ?? null;
    const hostName = taskHostName(a);
    return {
      activity,
      ...(vendor ? { vendor } : {}),
      ...(hostName ? { host: hostName } : {}),
      ...(a?.pr_number ? { prNumber: a.pr_number } : {}),
      ...(totalRetries ? { retries: totalRetries } : {}),
      ...(testRounds ? { testRounds } : {}),
      ...(spent ? { spent } : alwaysSpent && a ? { spent: { usd: 0, tokens: 0, priced: true } } : {}),
    };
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
        const tw = a?.depends_on && A.waiting(a) ? agentRow(a.depends_on) : null;
        const status = a ? db.prepare('SELECT text FROM status WHERE identity = ?').get(tw?.id || a.id)?.text ?? null : null;
        const review = taskReview(a);
        const map = t.map ? mapShow(p, t) : null;
        const meta = taskGraphMeta(p, t, a, { map, status, review });
        return { task: t.name, agent: a?.id ?? null, state: A.shown(a) ?? null, ...(tw ? { testWriter: tw.id, testWriterState: A.shown(tw) } : {}), dependsOn: t.dependsOn, paths: t.paths, ...(a?.pr_url ? { pr: a.pr_url } : {}), ...(status ? { status } : {}), ...(review ? { review } : {}), ...(map ? { map } : {}), ...meta };
      }),
    };
  }

  /** The dashboard's plans of interactive delegators: active ones of active delegators, and any that ended in the last day. */
  function planPanel() {
    const since = new Date(Date.now() - 24 * 3600e3).toISOString();
    return db.prepare(`
      SELECT p.id, p.ended_at FROM plans p JOIN delegators d ON d.id = p.delegator
      WHERE d.kind IS NOT 'goal'
        AND NOT EXISTS (SELECT 1 FROM goals g WHERE g.plan = p.id)
        AND ((p.state = 'active' AND d.active = 1) OR (p.state IN ('done', 'cancelled') AND p.ended_at >= ?))
      ORDER BY p.created_at DESC, p.rowid DESC
    `).all(since).map(({ id, ended_at }) => {
      const plan = planShow({ plan: id });
      return { ...plan, tasks: plan.tasks.map(flagged), ended_at, merged: plan.tasks.filter(t => A.merged(t)).length };
    });
  }

  /** A task or batch row as the dashboard gets it: `is`, Agents' checks of its agent (all false without one). */
  const flagged = (row) => ({ ...row, is: A.flags(row.agent ? agentRow(row.agent) : null), ...(row.map ? { map: flaggedMap(row.map) } : {}) });
  const flaggedMap = (map) => ({ ...map, batches: map.batches.map(flagged) });

  /** A map task in `plan show`: its kind, item count, batch size and batches (each with its agent). */
  function mapShow(p, t) {
    const rec = mapRec(p, t.name);
    const batches = (rec?.batches || []).map(b => {
      const a = taskAgent(p.id, b.name);
      const status = a ? db.prepare('SELECT text FROM status WHERE identity = ?').get(a.id)?.text ?? null : null;
      return { task: b.name, agent: a?.id ?? null, state: A.shown(a) ?? null, items: b.items.length, ...(a && followupOf(a.id) ? { followup: true } : {}), ...(a?.pr_url ? { pr: a.pr_url } : {}), ...(status ? { status } : {}) };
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
    return { task: name, ...(name !== a.task ? { batchTask: a.task } : {}), ...(followupOf(a.id) ? { isFollowup: true } : {}), ...flaggedMap(mapShow(p, t)) };
  }

  /** `hauptling plan retry P TASK`: respawn a lost task, or an exited task of an interactive plan. Dependents follow the task name. */
  async function planRetry(args) {
    const a = taskAgent(mustPlan(args.plan).id, args.task);
    if (A.waiting(a) || A.queued(a)) {
      // Kill the current waiting/queued agent so the retry can replace it (with a new model).
      await agents.kill(a.id, { idle: 0 });
      return retryLost(args);
    }
    if (!A.exited(a)) return retryLost(args);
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
    if (cur && !A.lost(cur)) {
      const goal = delegatorRow(p.delegator)?.kind === 'goal' || Boolean(goalEngine.ofPlan(p.id));
      if (goal || !dry || !A.exited(cur)) {
        const states = goal ? 'killed, failed or closed' : 'killed, failed, closed or exited';
        throw new Error(`${task} is ${A.shown(cur)} (${cur.id}): retry is for a ${states} task`);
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
    return { plan: p.id, task, id: now_.id, replaces: cur?.id ?? null, state: A.shown(now_) };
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
        if (!taskSpecOf(p, task) || now_?.id !== cur?.id || (now_ && !A.lost(now_) && !(dry && A.exited(now_)))) throw new Error(`${task} changed meanwhile: not retried`);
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
      if (!A.ended(agentRow(a.id))) agents.kill(a.id, { idle: 0 }); // its state isn't mirrored yet
    } else {
      await lifecycle(a.id, async x => {
        if (!A.exited(x)) throw new Error(`${x.task} is ${A.shown(x)} (${x.id}) now: not retried`);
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
    return { plan: p.id, task, id: now_.id, replaces: cur?.id ?? null, state: A.shown(now_) };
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
    if (a) landing.store.set(a.id, { stack_wait: null });
    releasePlan(p.id);
    if (a && A.reported(a)) await restackReported(a, `detached from ${dropped.join(', ')}`);
    return { plan: p.id, task, dropped, agent: a?.id ?? null };
  }

  /** `hauptling plan cancel P [--all]`: kills its unstarted tasks (with --all, every unmerged one); merged work stays. */
  async function planCancel({ plan, all = false }) {
    const p = mustPlan(plan);
    if (p.state !== 'active') throw new Error(`Plan ${p.id} is ${p.state}`);
    db.prepare("UPDATE plans SET state = 'cancelled', ended_at = ? WHERE id = ?").run(now(), p.id);
    const rows = db.prepare('SELECT * FROM agents WHERE plan = ?').all(p.id);
    const victims = rows.filter(a => (all ? !A.finished(a) : A.unstarted(a)));
    const killed = [];
    for (const a of victims) {
      try { await kill({ agent: a.id }); killed.push(a.id); } catch (e) { log(`plan cancel ${a.id}: ${e.message}`); }
    }
    const left = rows.filter(a => !victims.includes(a) && !A.finished(a)).map(a => a.id);
    emit(p.delegator, null, 'plan-cancelled', `plan ${p.id} cancelled: ${killed.length} killed${left.length ? `; still running to merge: ${left.join(', ')}` : ''}`);
    return { plan: p.id, killed, running: left };
  }

  /**
   * An amendment: tasks that started keep their agent and their old spec; new tasks, and unstarted ones that changed,
   * get the new version (an unstarted one is replaced); unstarted tasks left out are dropped. Dropping a started task
   * is refused. The merged plan is checked whole, as at submit.
   */
  async function planAmend(planId, input, opts = {}) {
    const p = mustPlan(planId);
    const old = planTasks(p);
    const unstarted = (a) => !a || A.lost(a) || (A.unstarted(a) && !a.dir && !(a.depends_on && agentRow(a.depends_on)?.dir) && !mapStarted(a));
    const errors = [];
    const fresh = checkPlan(input, opts);
    for (const t of old) {
      const a = taskAgent(p.id, t.name);
      if (!fresh.some(n => n.name === t.name) && a && !unstarted(a)) errors.push(`task ${t.name} has started (${A.shown(a)}, ${a.id}): keep it in the plan`);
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
        if (prev && a && !A.lost(a) && same(prev, t)) continue;
        try { spawnRows(taskSpawn(p.delegator, p.id, t, t.dependsOn.length > 0, order.requirements)); }
        catch (e) { throw new Error(`Amendment refused: task ${t.name}: ${e.message}`); }
        (prev ? replaced : added).push(t.name);
        if (a && !A.lost(a)) stale.push(a);
      }
      for (const t of old) if (!order.some(n => n.name === t.name)) { dropped.push(t.name); const a = taskAgent(p.id, t.name); if (a && !A.lost(a) && !A.merged(a)) stale.push(a); }
    });
    for (const a of stale) {
      for (const x of [a, a.depends_on && agentRow(a.depends_on)].filter(Boolean)) if (!A.ended(x)) await cleanup(x, 'killed', { resumeQueue: false }).catch(e => log(`amend ${p.id}: ${x.id}: ${e.message}`));
    }
    for (const t of order) if (t.dependsOn.length) { const a = taskAgent(p.id, t.name); if (A.waiting(a)) setStatus(a.depends_on && A.waiting(agentRow(a.depends_on)) ? a.depends_on : a.id, `waiting: for ${t.dependsOn.join(', ')}`.slice(0, STATUS_MAX)); }
    releasePlan(p.id);
    await startQueued(p.delegator);
    const allMerged = order.every(t => A.merged(taskAgent(p.id, t.name)));
    return { added, replaced, dropped, requirements: order.requirements, allMerged };
  }

  /**
   * A queued goal agent at its goal's cap on its vendor moves to the next enabled vendor with room under the caps
   * and a free slot here, at the same tier (a rotation-chosen one as the rotation would pick). The planner (it
   * prefers Claude) and an unparking agent wait instead.
   */
  function pointsRevendor(a, room, drow, hubGpu) {
    if (a.unpark || a.role === 'plan' || changing.has(a.id)) return null;
    const cfg = models();
    const opts = json(a.auto, null);
    const tier = opts?.tier ?? cfg.vendors[a.vendor]?.models.find(m => m.id === a.model)?.tier ?? null;
    const hard = opts?.difficulty === 'hard' || (tier != null && tier >= 3);
    const res = rankVendors(balanceOpts({
      cfg,
      tier,
      hard,
      mode: opts?.mode || 'rule',
      difficulty: opts?.difficulty || 'normal',
      allowTier: Boolean(opts?.allowTier ?? !hasVendorPrefer(cfg)),
      effort: opts?.effort ?? null,
      only: room.room,
      exclude: [a.vendor],
      exactTier: false,
    }));
    const planReady = res.ranked.filter(c => c.billing === 'plan' && c.available);
    const apiReady = planReady.length ? [] : res.ranked.filter(c => c.billing === 'api' && !c.refused);
    for (const c of [...planReady, ...apiReady]) {
      let entry, effort;
      try {
        entry = findModel(cfg, c.vendor, c.model);
        if (opts && !opts.allowTier) checkTier(cfg, c.vendor, entry, false);
        effort = effortForMoved(cfg, c.vendor, entry, opts?.effort ?? undefined);
      } catch (e) { log(`points: ${a.id} can't move to ${c.vendor}: ${e.message}`); continue; }
      const moved = { ...a, vendor: c.vendor, model: entry.id, effort };
      const place = placements(moved, drow, hubGpu).find(p => p.name === 'hub');
      if (!place) continue;
      return shift(a, moved, place, `points: goal ${a.delegator} is at its ${a.vendor} cap`);
    }
    return null;
  }

  /** A diff from a reviewer's clone as a brief shows it, or how to read it when git can't give it. */
  async function diffFor(r, range) {
    try { return diffBlock(await clone.diff(r, range), { more: `\`git diff ${range} -- <file>\`` }); }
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
      const full = impl.stack_base ? `${impl.stack_base.slice(0, 12)}..HEAD` : `origin/${a.base}...HEAD`;
      // A later round's diff starts at the last reviewed commit, while that is still behind the head.
      const prev = previousReview(impl);
      const since = !handedOverRound(a, impl) && Boolean(prev && prev.sha !== impl.sha) && await clone.contains(a, prev.sha);
      const range = since ? `${prev.sha.slice(0, 12)}..HEAD` : full;
      return { diff: await diffFor(a, range), facts: factsNow(a), range, since };
    }
    const v = goalEngine.verifyRange(a.delegator);
    if (!v) return null;
    let mixed = null;
    if (v.commits) {
      const all = await clone.commits(a, v.range).catch(() => []);
      const others = all.filter(c => !v.commits.some(g => g.startsWith(c) || c.startsWith(g)));
      if (others.length) mixed = `${others.length} commit${others.length === 1 ? '' : 's'}`;
    }
    return { diff: await diffFor(a, v.range), facts: factsNow(a), mixed };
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

  // ---------- goals (src/goals.mjs, PRD "Deepen core, part 2") ----------
  /** The commit at the tip of a goal's base branch. */
  async function goalBaseHead(g) {
    const base = g.base || 'main';
    if (!githubSlug(g.repo)) return repoClone.tip({ repo: g.repo }, base);
    const sha = await clone.remoteHead({ ...g, slot: slots()[0] }, base);
    if (!sha) throw new Error(`${base} not found on ${g.repo}`);
    return sha;
  }
  const goalEngine = goals.createGoalEngine({
    db, bus, log, satellite, publicUrl, cfg, models, agents, agentRow, delegatorRow, checkHost,
    rankVendors: (opts) => rankVendors(balanceOpts(opts)),
    spawn, respawn, cleanup, rework: reworkAgent, startQueued, mail: sendMail, answerAsk: answer, questionAnswered,
    emit, toast, rulesOn, factsSection, github, tests, baseHead: goalBaseHead, digestFailure, dropDigest, clock, later,
    readNotes: async (p) => (!p?.slot || !p.dir ? '' : host.run(p.slot, ['cat', `${p.dir}/.hauptling/notes.md`]).then(r => r.stdout || '', () => '')),
    plans: {
      check: checkPlan, submit: planSubmit, amend: planAmend, retry: planRetry, detach: planDetach,
      row: planRow, tasks: planTasks, reqs: planReqs, taskAgent, taskSpec: taskSpecOf, mayOverlap,
      mapStarted, mapOfBatch, mapBatches, mapShow, countsLine, flagged, review: taskReview, taskMeta: taskGraphMeta, followupOf, spawnFollowup,
    },
  });

  // ---------- adversarial review (PRD "Software Factory", part 1) ----------
  /** The review rules for a reported implementer, or null when it isn't reviewed (off, not an implementer, on a satellite). */
  function reviewOf(a) {
    if (!a || a.role !== 'impl' || a.host !== 'hub') return null;
    const d = delegatorRow(a.delegator);
    if (!d || (a.vendor !== 'local' && (a.review === 0 || !(a.review || d.review)))) return null;
    return { order: REVIEW_ORDERS.includes(d.review_order) ? d.review_order : 'after-gate', rounds: Math.max(0, Number(d.fix_rounds ?? 3)) };
  }
  const approved = (a) => a.review_state === 'approved' && a.review_sha === a.sha;
  const minorReviewSettled = (a) => a.review_state === 'minor-settled' && a.review_sha === a.sha;

  function latestVerdict(a) {
    const rev = db.prepare('SELECT reviewer, round, sha, findings FROM reviews WHERE agent = ? ORDER BY id DESC LIMIT 1').get(a.id);
    return rev && rev.sha === a.sha ? { ...rev, findings: JSON.parse(rev.findings || '[]') } : null;
  }

  function partialReviewClear(a) {
    const rev = latestVerdict(a);
    return rev && !rev.findings.some(f => f.severity === 'blocking');
  }

  function noteReviewStuckMerged(a) {
    if (!minorReviewSettled(a)) return;
    const rev = latestVerdict(a);
    if (!rev) return;
    emit(a.delegator, a.id, 'review-stuck-merged', `${a.id} merged after review round ${rev.round} with minor findings still open:\n${rev.findings.map(findingLine).join('\n')}`, now(), rev);
  }

  /**
   * Reviews the implementer's reported head: its reviewer (spawned on the first round, kept for later ones) is given
   * the round. A review already running on this head is left alone.
   */
  async function requestReview(a, quotaVendor = null) {
    a = agentRow(a.id);
    if (['reviewing', 'stuck', 'minor-settled'].includes(a.review_state) && a.review_sha === a.sha) return;
    const round = (a.review_round || 0) + 1;
    let r = a.reviewer ? agentRow(a.reviewer) : null;
    if (r && A.settled(r)) r = null;
    const fresh = !r;
    if (fresh) r = spawnReviewer({ ...a, review_round: round }, quotaVendor);
    update(a.id, { review_state: 'reviewing', review_sha: a.sha, review_round: round });
    a = agentRow(a.id);
    if (fresh) {
      kvSet(db, `review-turns:${r.id}`, JSON.stringify({ round, since: null })); // a new reviewer: its whole session counts
      const rp = json(kvGet(db, `review-replaced:${a.id}`), null);
      if (rp && rp.round === round && !rp.announced) {
        kvSet(db, `review-replaced:${a.id}`, JSON.stringify({ ...rp, announced: true }));
        emit(a.delegator, a.id, 'review-replaced', `${a.id} review round ${round}: ${rp.old} replaced by ${r.id} (${r.vendor} ${r.model}): ${rp.reason}`, now(), { old: rp.old, reviewer: r.id, round, reason: rp.reason });
      }
      emit(a.delegator, a.id, 'review-requested', `${a.id} review round ${round} on ${a.sha.slice(0, 8)}: reviewer ${r.id} (${r.vendor} ${r.model}${effortNote(r.model, r.effort)})${r.note ? `; ${r.note}` : ''}`);
      later(`review ${a.id}`, () => startQueued(a.delegator));
      return;
    }
    const next = roundEffort(models(), a, r);
    emit(a.delegator, a.id, 'review-requested', `${a.id} review round ${round} on ${a.sha.slice(0, 8)}: ${r.id}${effortNote(next.model, next.effort, ' (', ')')}`);
    // A new round starts a fresh turn count (PRD "Fewer, smaller turns" item 3).
    kvSet(db, `review-turns:${r.id}`, JSON.stringify({ round, since: now() }));
    kvSet(db, `review-fresh:${r.id}`, String(round));
    await startFreshRound(r.id).catch(e => log(`review round ${r.id}: ${e.message}`));
  }

  /**
   * A later round starts its reviewer in a fresh session (PRD "Lean review rounds"): the old one is dropped, its
   * container removed, and it is queued to start again with the round brief. Kv `review-fresh:<reviewer>` stays until
   * that is done: a reviewer busy starting is taken at the next poll.
   */
  async function startFreshRound(id) {
    const key = `review-fresh:${id}`;
    const round = kvGet(db, key);
    const r = agentRow(id);
    if (!round) return;
    if (!r || A.settled(r)) return kvDel(db, key);
    if (changing.has(id) || launching.has(id) || A.starting(r)) return;
    changing.add(id);
    try {
      const contained = Boolean(r.slot) && (A.atWork(r) || A.frozen(r) || A.exited(r));
      keepTranscript(r);
      if (contained) await host.stopWorker(r.slot, id, A.frozen(r) ? { paused: true } : undefined);
      const cur = agentRow(id);
      if (A.ended(cur)) return kvDel(db, key);
      await Promise.resolve(host.dropSession?.(id)).catch(e => log(`drop session ${id}: ${e.message}`));
      const usage = json(cur.usage, null);
      const impl = agentRow(cur.depends_on);
      update(id, { ...(impl ? roundEffort(models(), impl, cur) : {}), session_id: null, ...(usage ? { usage: JSON.stringify({ ...usage, context_pct: null, context_tokens: null }) } : {}) });
      for (const k of [key, `question:${id}`, `screen:${id}`, `nudged:${id}`, `watch:${id}`, `api-error:${id}`]) kvDel(db, k);
      if (contained && A.frozen(cur)) agents.giveWay(id, { idle: 0 });
      else if (contained && A.reported(cur)) agents.park(id, { idle: 0 });
      const next = agentRow(id);
      const why = `review round ${round}`;
      if (A.reported(next) || A.paused(next)) reworkAgent(id, why);
      else if (contained) unpark(next, why);
    } finally { changing.delete(id); }
  }

  /** A reviewer's model and effort for the round `impl` is in: lighter once there is a verdict to follow up. */
  function roundEffort(cfg, impl, r) {
    const { model, effort } = r;
    return previousReview(impl) ? followUpEffort(cfg, r.vendor, model, effort) : { model, effort };
  }
  const effortNote = (model, effort, open = ', ', close = '') => { const e = shownEffort(model, effort); return e ? `${open}effort ${e}${close}` : ''; };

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
      const v = goalEngine.verifyRange(r.delegator);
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
    const diff = await clone.diff(r, range, { context: 0 }).catch(() => '');
    const hits = [];
    let file = null;
    for (const line of diff.split('\n')) {
      if (line.startsWith('+++ ')) { file = line.replace(/^\+\+\+ (b\/)?/, ''); continue; }
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
      for (const [re, what] of LEFTOVERS) if (re.test(line)) { hits.push(`${file}: ${what}: ${line.slice(1).trim().slice(0, 120)}`); break; }
    }
    const gateJob = a && tests.lastGate(a.id, a.sha);
    const cr = json(gateJob?.report, null);
    if (cr?.checks?.length) {
      const how = (c) => (c.head !== 'pass' ? 'fails on the head' : c.zero ? 'ran zero tests: proves nothing' : c.start === 'pass' ? 'passes on the start point too: proves nothing' : c.start === 'fail' ? 'fails on the start point, passes on the head: proves the change' : 'not run on the start point');
      parts.push(`## The task's checks (the planner's tests for it)\n${cr.checks.map(c => `- \`${c.argv.join(' ')}\`: ${how(c)}`).join('\n')}${cr.checks_changed?.length ? `\nCheck files the implementer changed (were they weakened?): ${cr.checks_changed.join(', ')}` : ''}${cr.checks_error ? `\n(${cr.checks_error})` : ''}`);
    }
    const files = await clone.files(r, range).catch(() => []);
    const perPathTests = /\b(?:add|write|include)\s+(?:[\w-]+\s+){0,4}tests?\s+for\s+(?:each|both)\b[^\n.!?]{0,80}\b(?:paths?|branches?)\b/i;
    const missingPerPathTests = a && perPathTests.test(a.brief) && files.length && !files.some(isTest);
    parts.push(`## Acceptance coverage\nMap every explicit acceptance requirement to a behavior test. For replay storage limits, name and verify all three cases: replay enabled stores input, opt-out stores no input, and overflow evicts records beyond the cap.${missingPerPathTests ? '\nThe brief requests tests for each path. No changed file matches *.test.{mjs,js,cjs}. Verify coverage for each path.' : ''}`);
    parts.push(`## Debug leftovers added by the diff\n${hits.length ? hits.slice(0, 20).join('\n') + (hits.length > 20 ? `\n… and ${hits.length - 20} more` : '') : 'none'}`);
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

  // ---------- review fix-up (PRD "Small fixes from 2026-12-03") ----------
  /** Most changed lines (added + removed) in one reviewer fix-up. */
  const FIXUP_MAX_LINES = 30;
  /** Most changed existing files in one reviewer fix-up. */
  const FIXUP_MAX_FILES = 3;

  /**
   * `hauptling review fixup --summary S` from a reviewer that fixed small findings itself. Its clone's commits on top of
   * the reviewed head are the fix-up: checked against the limits (no added files, ≤ FIXUP_MAX_FILES files, ≤
   * FIXUP_MAX_LINES lines), pushed to the implementer's branch, and approved on the new head. The gate runs there and the
   * merge waits for it; a failing gate goes to the implementer as a normal fix round. A refused fix-up stays a local
   * commit (not pushed): the reviewer undoes it or requests changes.
   */
  async function reviewFixup(who, { summary = '' }) {
    const r = agentRow(who.agent);
    if (r.role !== 'review') throw new Error('Only a reviewer may fix up; run `hauptling report` when your task is done');
    const a = agentRow(r.depends_on);
    if (!a || A.ended(a)) throw new Error(`${r.depends_on} has ended: there is nothing left to fix up`);
    if (a.reviewer !== r.id || a.review_state !== 'reviewing') throw new Error(`No review of ${a.id} is waiting on you now. End your turn.`);
    const text = String(summary || '').trim() ? bounded(String(summary).trim(), MAIL_MAX, 'Summary') : '';
    const prev = a.review_sha;
    const refuse = (why) => { throw new Error(`${why}. The fix-up is not pushed: undo the commit (git reset --hard ${prev.slice(0, 12)}) and request changes instead, or make it smaller and run this again.`); };
    await clone.commitAll(r, `Review fix-up for ${a.id}: ${text.slice(0, 60) || 'small fixes'}`);
    if ((await clone.head(r)) === prev || !(await clone.contains(r, prev))) throw new Error(`The fix-up needs a commit on top of the reviewed head ${prev.slice(0, 8)}: commit your change, then run this again`);
    const range = `${prev}..HEAD`;
    const added = await clone.added(r, range);
    if (added.length) refuse(`A fix-up must not add files (found: ${added.join(', ')})`);
    const files = await clone.files(r, range);
    if (files.length > FIXUP_MAX_FILES) refuse(`A fix-up may change at most ${FIXUP_MAX_FILES} files (this one changes ${files.length})`);
    const lines = await clone.size(r, range);
    if (lines > FIXUP_MAX_LINES) refuse(`A fix-up may change at most ${FIXUP_MAX_LINES} lines (this one changes ${lines})`);
    const commitSha = await clone.push({ ...r, branch: a.branch });
    const slug = githubSlug(a.repo);
    if (slug && a.pr_number && github.prComment) {
      const body = `**Hauptling review fix-up, round ${a.review_round}** (${r.id}, ${commitSha.slice(0, 8)}): approved with fix-ups${text ? `\n\n${text}` : ''}\n\nChanged files:\n${files.map(f => `- ${f}`).join('\n')}\n\nThe gate runs on this head; if it passes, the PR merges.`;
      Promise.resolve(github.prComment(slug, a.pr_number, body)).catch(e => log(`review fixup comment ${a.id}: ${e.message}`));
    }
    db.prepare('INSERT INTO reviews (agent, reviewer, round, sha, verdict, summary, findings, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(a.id, r.id, a.review_round, commitSha, 'approve', `Fix-up: ${text}`.trim(), '[]', now());
    update(a.id, { sha: commitSha, review_sha: commitSha, review_state: 'approved', review_fixes: 0 });
    agents.report(r.id, { report: text || 'fix-up', idle: 0, gate: 'none' });
    setStatus(r.id, `done: fixed up ${a.id} (approved with fix-ups)`.slice(0, STATUS_MAX));
    emit(a.delegator, a.id, 'review-fixup', `${a.id} approved with fix-ups by ${r.id} (round ${a.review_round}, ${files.length} file(s), ${lines} line(s)): ${text || 'no summary'}`, now(), { reviewer: r.id, round: a.review_round, sha: commitSha, summary: text, files: files.length, lines });
    if (agentRow(a.id).sha === commitSha) await landing.advance(a.id, 'review');
    return { recorded: 'fixup', note: `Approved with fix-ups. The gate runs on the new head ${commitSha.slice(0, 8)} and the merge waits for it. End your turn.` };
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

  /** Eligible paid models for a local implementer's review or a handover. */
  function localReviewModels(cfg, returning = null) {
    const vendors = Object.fromEntries(Object.entries(cfg.vendors).map(([vendor, v]) => {
      const tier1 = vendor === 'local' ? [] : (v.models || []).filter(m => m.tier === 1);
      let eligible = v.effortArgs?.length ? tier1 : tier1.filter(m => shownEffort(m.id) === 'low');
      if (!eligible.length && tier1.length) {
        const best = Math.min(...tier1.map(m => effortRank(shownEffort(m.id))));
        eligible = tier1.filter(m => effortRank(shownEffort(m.id)) === best);
      }
      const models = returning
        ? eligible.filter(m => returning.vendor === vendor && returning.model === m.id)
        : eligible;
      return [vendor, { ...v, models }];
    }));
    return { ...cfg, vendors };
  }

  function rankLocalReview(cfg, opts = {}) {
    return rankVendors(balanceOpts({ cfg, ...localReviewOpts, allowTier: !hasVendorPrefer(cfg), review: true, waitForReserve: true, ...opts }));
  }

  function rankReturningReviewer(cfg, a, room, ignoreFit = false) {
    const vendor = cfg.vendors[a.vendor];
    const current = vendor && { ...vendor, models: (vendor.models || []).filter(m => m.id === a.model) };
    return rankLocalReview({ ...cfg, vendors: current ? { [a.vendor]: current } : {} }, { only: room?.room || null, ignoreFit });
  }

  /**
   * [review-stuck] for a local implementer (PRD "Small fixes from 2026-12-03", hand-off): the findings the last round left
   * are too big for fix-ups. The local worker is killed and its PR closed with a note; a paid worker (the reviewer tier,
   * cheapest free model first, `prefer` cap) starts from its branch with the open findings as its brief. Nothing is killed
   * unless a paid model is free. Event `review-handoff`.
   */
  async function handleReviewStuck(impl) {
    if (impl.vendor !== 'local' || impl.role !== 'impl' || A.ended(impl) || !delegatorRow(impl.delegator)) return;
    const last = db.prepare("SELECT round, findings FROM reviews WHERE agent = ? AND verdict = 'changes' ORDER BY round DESC, id DESC LIMIT 1").get(impl.id);
    const open = JSON.parse(last?.findings || '[]');
    const cfg = models();
    const { ranked } = rankLocalReview(localReviewModels(cfg), { exclude: [impl.vendor] });
    const pick = ranked.find(c => c.available);
    if (!pick) { log(`review-stuck: no paid model free for the hand-off of ${impl.id}`); return; }
    const entry = findModel(cfg, pick.vendor, pick.model);
    const id = `${pick.vendor}_${sanitizeModel(entry.id)}_${hex(3).slice(0, 5)}`;
    const effort = effortFor(cfg, pick.vendor, entry);
    const brief = [
      `# Hand-off: fix the review findings on ${impl.branch}`,
      '',
      `A local worker (${impl.id}) wrote this change. Its review still requests changes after ${impl.review_round} round(s), and its PR is closed. This clone starts from its branch \`${impl.branch}\`: fix the open findings below, commit, then report.`,
      '',
      '## Open findings',
      '',
      ...(open.length ? open.map(f => `- ${findingLine(f)}`) : ['- none recorded: review the change against the task brief']),
      '',
      '## Task brief',
      '',
      impl.brief.trim(),
      '',
      '---',
      `Hauptling worker notes: you are ${id}, taking over ${impl.id}. Work only in this clone; do not push.`,
    ].join('\n');
    const slug = githubSlug(impl.repo);
    if (slug && impl.pr_number && github.prClose) {
      const note = `Closed for a hand-off: the review still requests changes after ${impl.review_round} round(s). ${open.length} open finding(s) go to ${id}, which continues this branch.`;
      Promise.resolve(github.prClose(slug, impl.pr_number, note)).catch(e => log(`close PR ${impl.id}: ${e.message}`));
    }
    const front = db.prepare('SELECT COALESCE(MIN(priority), 1) - 1 n FROM agents WHERE delegator = ?').get(impl.delegator).n;
    agents.create({ id, delegator: impl.delegator, vendor: pick.vendor, model: entry.id, repo: impl.repo, base: impl.base, brief, title: `Hand-off: ${impl.title}`.slice(0, 72), role: 'impl', start_from: impl.branch, effort, priority: front });
    agents.end(impl.id, 'handed-off', { idle: 0 });
    later(`review handoff cleanup ${impl.id}`, () => cleanup(impl, 'handed-off'));
    emit(impl.delegator, impl.id, 'review-handoff', `${impl.id} handed off to ${id} (${pick.vendor} ${entry.id}): its review still requests changes; ${open.length} finding(s) to fix`, now(), { previous: impl.id, newAgent: id, round: impl.review_round, findings: open.length });
  }

  /** Transfers an active round inside the queue's placement transaction. */
  function handoverReview(a, room, drow, hubGpu) {
    const impl = returningReviewer(a);
    if (!impl || changing.has(a.id) || isStartNow(a)) return null;
    const cfg = models();
    const nowMs = Date.now();
    const readyAt = rankReturningReviewer(cfg, a, null).chosen?.fit?.readyAt;
    if (readyAt == null || readyAt - nowMs <= 30 * 60e3) return null;
    const { ranked } = rankLocalReview(localReviewModels(cfg), { exclude: [a.vendor], only: room?.room || null });
    for (const pick of ranked.filter(c => c.available)) {
      const [place] = placements({ ...a, vendor: pick.vendor, model: pick.model }, drow, hubGpu);
      if (!place) continue;
      const next = spawnReviewer(impl, null, pick);
      kvSet(db, `review-handover:${next.id}`, String(impl.review_round));
      kvSet(db, `review-turns:${next.id}`, JSON.stringify({ round: impl.review_round, since: null }));
      kvSet(db, 'rr_vendor', next.vendor);
      agents.end(a.id, 'handed-off', { idle: 0 });
      later(`review handover ${a.id}`, () => cleanup(a, 'handed-off'));
      emit(impl.delegator, impl.id, 'review-handover', `${a.id} → ${next.id} for review round ${impl.review_round}; avoided ${formatCountdown(readyAt, nowMs)} of waiting`, now(), { wake: true, previousReviewer: a.id, reviewer: next.id, round: impl.review_round, waitMs: readyAt - nowMs });
      return { a: agentRow(next.id), place };
    }
    return null;
  }

  /**
   * The reviewer's vendor and model: the implementer's tier clamped to [floor, cap] where floor is 1 when
   * `prefer=cheap` or 2 otherwise, and cap is the prefer tier (1/2/3); scored by headroom excluding the
   * implementer's vendor, else same vendor. `review_with` overrides. Cap enforced via balance.mjs.
   */
  function reviewerChoice(cfg, a, quotaVendor) {
    if (a.vendor === 'local') {
      const paid = localReviewModels(cfg);
      const other = quotaVendor && rankLocalReview(paid, { exclude: [quotaVendor] }).chosen;
      const rank = rankLocalReview(paid);
      // Keep a paid row even if every pool is blocked or every eligible vendor is disabled.
      const pick = (other?.available ? other : null) || rank.chosen || rank.ranked[0];
      if (pick) return { vendor: pick.vendor, entry: pick.entry };
      const vendor = Object.keys(paid.vendors).find(v => paid.vendors[v].models.length);
      if (vendor) return { vendor, entry: paid.vendors[vendor].models[0] };
      throw new Error('No paid tier 1 model available for local review');
    }
    const want = (() => { try { return JSON.parse(a.review_with || '{}') || {}; } catch { return {}; } })();
    if (quotaVendor) delete want.allowTier; // a successor never exceeds a vendor's prefer cap, even after a forced reviewer
    const own = cfg.vendors[a.vendor]?.models || [];
    const floor = preferOf(cfg) === 'cheap' ? 1 : 2;
    const vendorCaps = hasVendorPrefer(cfg);
    const implTier = own.find(m => m.id === a.model)?.tier ?? 0;
    const wantedTier = Math.max(floor, implTier);
    const tier = vendorCaps ? clampVendorTier(cfg, wantedTier) : Math.min(maxTier(cfg), wantedTier);
    const hard = tier >= 3;
    const fitting = (v) => {
      const entries = cfg.vendors[v]?.models || [];
      return reviewModels(vendorCaps && !want.allowTier ? entries.filter(m => m.tier <= maxTier(cfg, v)) : entries, tier);
    };
    const withRoom = (v) => fitting(v).find(m => roomy(v, m.id));
    const rank = (exclude) => rankVendors(balanceOpts({
      cfg, tier, hard, exclude, review: true, exactTier: false,
      tieOrder: vendorsAfter(cfg, a.vendor), perVendorTier: Boolean(quotaVendor),
    })).chosen;
    if (quotaVendor) {
      const other = rank([quotaVendor, a.vendor]) || rank([quotaVendor]);
      if (other) return { vendor: other.vendor, entry: findModel(cfg, other.vendor, other.model) };
    }
    if (want.vendor || want.model) {
      const vendor = want.vendor || impliedVendor(cfg, want.model);
      if (!vendor) throw new Error(`No vendor has model ${want.model}`);
      const entry = want.model ? findModel(cfg, vendor, want.model) : withRoom(vendor) || fitting(vendor)[0];
      if (!entry) throw new Error(`No models for ${vendor}`);
      if (!vendorCaps || want.allowTier || entry.tier <= maxTier(cfg, vendor)) return { vendor, entry };
    }
    const other = rank([a.vendor]);
    if (other) return { vendor: other.vendor, entry: findModel(cfg, other.vendor, other.model) };
    if (vendorCaps) {
      const all = rankVendors(balanceOpts({ cfg, tier, hard, review: true, exactTier: false, tieOrder: [a.vendor, ...vendorsAfter(cfg, a.vendor)] }));
      const pick = all.chosen || all.ranked[0];
      if (!pick) throw new Error('No enabled vendor has a matching reviewer model');
      return { vendor: pick.vendor, entry: pick.entry };
    }
    // Never above the prefer cap: same vendor first, then any other enabled vendor with a model under it,
    // else the lowest-tier model of this vendor (said in the note).
    const cap = maxTier(cfg);
    const under = own.filter(m => m.tier <= cap);
    if (!under.length) {
      const alt = Object.keys(cfg.vendors).filter(v => v !== a.vendor && !isDisabled(cfg, v))
        .flatMap(v => (cfg.vendors[v]?.models || []).filter(m => m.tier <= cap).map(m => ({ vendor: v, entry: m })))
        .sort((x, y) => x.entry.tier - y.entry.tier || x.entry.usd_out - y.entry.usd_out)[0];
      if (alt) return { ...alt, note: `${a.vendor} has no model at or under the prefer cap; ${alt.vendor} used` };
    }
    const others = under.filter(m => m.id !== a.model);
    const entry = reviewModels(others, tier)[0]
      || under.find(m => m.id === a.model)
      || under[0]
      || [...own].sort((x, y) => x.tier - y.tier)[0];
    const note = under.length ? 'same vendor: no other has headroom' : `${a.vendor} has no model at or under the prefer cap; its lowest tier used`;
    return { vendor: a.vendor, entry, note };
  }

  /** A reviewer row for the implementer, queued ahead of its delegator's new tasks (behind unparking agents), on the hub. */
  function spawnReviewer(a, quotaVendor, handover = null) {
    const cfg = models();
    const { vendor, entry, note } = handover || reviewerChoice(cfg, a, quotaVendor);
    // A successor taking over after a verdict is a follow-up round too.
    const requested = handover || a.vendor === 'local' ? localReviewOpts.effort : undefined;
    const { model, effort } = roundEffort(cfg, a, { vendor, model: entry.id, effort: effortForMoved(cfg, vendor, entry, requested) });
    const id = `${vendor}_${sanitizeModel(model)}_${hex(3).slice(0, 5)}`;
    const front = db.prepare('SELECT COALESCE(MIN(priority), 1) - 1 n FROM agents WHERE delegator = ?').get(a.delegator).n;
    agents.create({ id, delegator: a.delegator, vendor, model, repo: a.repo, base: a.base, brief: a.brief, title: `Review: ${a.title}`.slice(0, 72), role: 'review', depends_on: a.id, start_from: a.branch, effort, want_host: 'hub', priority: front });
    update(a.id, { reviewer: id });
    return { id, vendor, model, effort, note };
  }

  /** Moves a reviewer's clone to its implementer's pushed head (the broker fetches: workers hold no GitHub credentials). */
  async function syncReviewer(r) {
    const a = agentRow(r.depends_on);
    if (!a) return;
    await clone.checkout(r, a.branch);
  }

  /**
   * `findings` as the reviewer gave them → checked [{file, line, severity, text}]. `{still: n}` repeats finding n of the
   * last changes verdict `prev` (its text is kept, so the next round needn't restate it); `note` says what changed.
   */
  function checkFindings(findings, prev = []) {
    if (findings == null) return [];
    if (!Array.isArray(findings)) throw new Error('Findings must be a JSON array of {file, line?, severity, text} or {still: n}');
    if (findings.length > FINDINGS_MAX) throw new Error(`At most ${FINDINGS_MAX} findings; keep the ones worth a fix round`);
    return findings.map((f, i) => {
      const at = `Finding ${i + 1}`;
      if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error(`${at} is not an object`);
      if (f.still != null) {
        const n = Number(f.still);
        if (!Number.isInteger(n) || n < 1 || n > prev.length) throw new Error(`${at}: "still" must be the number of a finding in the last verdict${prev.length ? ` (1–${prev.length})` : ' (there is none yet: this is the first round)'}`);
        if (f.text != null && (typeof f.text !== 'string' || f.text.length > STILL_NOTE_MAX)) throw new Error(`${at}: "text" (what changed) is over ${STILL_NOTE_MAX} characters`);
        const was = prev[n - 1];
        return { file: was.file, line: was.line, severity: was.severity, text: was.text, still: n, ...(f.text?.trim() ? { note: f.text.trim() } : {}) };
      }
      if (typeof f.text !== 'string' || !f.text.trim()) throw new Error(`${at} has no "text"`);
      if (f.text.length > FINDING_TEXT_MAX) throw new Error(`${at}: "text" is over ${FINDING_TEXT_MAX} characters`);
      const severity = String(f.severity || '').toLowerCase();
      if (!REVIEW_SEVERITIES.includes(severity)) throw new Error(`${at}: severity must be ${REVIEW_SEVERITIES.join(' or ')}`);
      if (f.file != null && typeof f.file !== 'string') throw new Error(`${at}: "file" must be a path`);
      const line = f.line == null ? null : Number(f.line);
      if (line != null && !(Number.isInteger(line) && line > 0)) throw new Error(`${at}: "line" must be a positive whole number`);
      return { file: f.file ? String(f.file).slice(0, 300) : null, line, severity, text: f.text.trim() };
    });
  }

  /**
   * PRD "Decision models for agent-to-agent traffic", item 2: each fresh finding of a changes verdict is asked which
   * finding of the previous verdict it repeats (`finding-match`, or `new`). Calibrated and sure → recorded as `still`
   * (matchedBy decision), a finding of the previous verdict claimed once. Advisory → asked in the background, logged
   * only. Every answer is kept (kv `finding-call:<agent>:<round>:<place>` = {call, pick}) for the next round's label.
   */
  async function matchRepeats(list, prev, agent, round) {
    const q = bd.findingQuestion(prev);
    const fresh = list.map((f, i) => ({ f, i })).filter(({ f }) => !f.still);
    if (!q || !fresh.length || typeof local?.decide !== 'function' || satellite) return list;
    const ask = ({ f, i }) => brokerDecide({ state: bd.findingState(f), questions: { match: q }, subject: agent, agent, timeoutMs: bd.TIMEOUT_MS.finding })
      .then(res => {
        const r = res?.match;
        if (r?.id) kvSet(db, `finding-call:${agent}:${round}:${i + 1}`, JSON.stringify({ call: r.id, pick: bd.findingPick(r.answer) }));
        return r;
      });
    if (!bd.calibrated(db, bd.FINDING_MATCH)) { later(`finding match ${agent}`, () => Promise.all(fresh.map(ask))); return list; }
    const got = await Promise.all(fresh.map(ask));
    const out = list.slice();
    const claimed = new Set(list.filter(f => f.still).map(f => f.still));
    fresh.forEach(({ i }, k) => {
      const r = got[k];
      const pick = bd.findingPick(r?.answer);
      if (!bd.acts(r) || !pick || pick > prev.length || claimed.has(pick)) return;
      claimed.add(pick);
      const was = prev[pick - 1];
      out[i] = { file: was.file, line: was.line, severity: was.severity, text: was.text, still: pick, matchedBy: 'decision' };
      log(`finding match: ${agent} #${i + 1} repeats #${pick} (decision model)`);
    });
    return out;
  }
  /** Labels the previous verdict's matches: its finding repeated as `still` by this round's verdict → the pick, else `new`. */
  function labelRepeats(agent, prevRow, list) {
    if (!prevRow) return;
    const prev = JSON.parse(prevRow.findings || '[]');
    prev.forEach((_, n) => {
      let k = null;
      try { k = JSON.parse(kvGet(db, `finding-call:${agent}:${prevRow.round}:${n + 1}`) || 'null'); } catch {}
      if (k?.call && k.pick) label(k.call, list.some(f => f.still === n + 1) ? `f${k.pick}` : 'new');
    });
  }

  /** The broker's own summary of a changes verdict: counts, then the first blocking finding (the event and mail text). */
  function findingsSummary(list) {
    const fresh = list.filter(f => !f.still);
    const count = (sev) => fresh.filter(f => f.severity === sev).length;
    const still = list.length - fresh.length;
    const first = list.find(f => f.severity === 'blocking');
    return `${count('blocking')} blocking, ${count('minor')} minor${still ? `, ${still} still open` : ''}${first ? `: ${first.text}` : ''}`;
  }

  /** The PR comment for one verdict (also the text `review show` prints). */
  function reviewText(rev, findings) {
    const head = `**Hauptling review, round ${rev.round}** (${rev.reviewer}, ${rev.sha.slice(0, 8)}): ${rev.verdict === 'approve' ? 'approved' : 'changes requested'}${rev.summary ? `\n\n${rev.summary}` : ''}`;
    const lines = findings.map(f => `- ${findingLine(f)}`);
    return [head, ...(lines.length ? ['', ...lines] : [])].join('\n');
  }

  /** `hauptling review approve|changes` from a reviewer: recorded, posted on the PR, and the implementer merges or fixes. */
  async function reviewSubmit(who, { verdict, summary = '', findings = [] }) {
    const r = agentRow(who.agent);
    if (r.role !== 'review') throw new Error('Only a reviewer gives a verdict; run `hauptling report` when your task is done');
    if (!['approve', 'changes'].includes(verdict)) throw new Error('Verdict must be approve or changes');
    const text = String(summary || '').trim() ? bounded(String(summary).trim(), MAIL_MAX, 'Summary') : '';
    const a = agentRow(r.depends_on);
    const prevVerdict = a ? db.prepare("SELECT round, findings FROM reviews WHERE agent = ? AND verdict = 'changes' AND round < ? ORDER BY round DESC, id DESC LIMIT 1").get(a.id, a.review_round || 1) : null;
    const prevList = JSON.parse(prevVerdict?.findings || '[]');
    const checked = checkFindings(findings, prevList);
    if (verdict === 'changes' && !checked.length) throw new Error('Requesting changes needs at least one finding (--file findings.json)');
    const submitted = JSON.stringify(checked);
    const prior = a && db.prepare(`SELECT verdict, summary, COALESCE(submitted_findings, findings) AS findings FROM reviews
      WHERE agent = ? AND reviewer = ? AND round = ? AND sha = ? ORDER BY id DESC LIMIT 1`).get(a.id, r.id, a.review_round, a.review_sha);
    if (prior?.verdict === verdict && prior.summary === text && prior.findings === submitted) {
      return { recorded: verdict, note: 'Already recorded for this review round and head. End your turn.' };
    }
    if (!a || A.ended(a)) throw new Error(`${r.depends_on} has ended: there is nothing left to review. End your turn.`);
    const noReview = () => new Error(`No review of ${a.id} is waiting on you now (it is being fixed, or your verdict is in). End your turn; a new round comes as a message.`);
    if (prior || a.reviewer !== r.id || a.review_state !== 'reviewing') throw noReview();
    labelRepeats(a.id, prevVerdict, checked);
    let list = checked;
    if (verdict === 'changes') {
      list = await matchRepeats(checked, prevList, a.id, a.review_round);
      const current = agentRow(a.id);
      if (!current || A.ended(current) || current.reviewer !== r.id || current.review_state !== 'reviewing'
        || current.review_round !== a.review_round || current.review_sha !== a.review_sha) throw noReview();
    }
    const rev = { agent: a.id, reviewer: r.id, round: a.review_round, sha: a.review_sha, verdict, summary: text };
    const stored = JSON.stringify(list);
    db.prepare('INSERT INTO reviews (agent, reviewer, round, sha, verdict, summary, findings, at, submitted_findings) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(rev.agent, rev.reviewer, rev.round, rev.sha, verdict, text, stored, now(), stored === submitted ? null : submitted);
    const sizeId = sized('review', stored, r);
    padCheck(r, 'review verdict', [text, ...list.map(f => `${f.file ? `${f.file}: ` : ''}${f.text}`)].join('\n'), sizeId);
    agents.report(r.id, { report: text || verdict, idle: 0, gate: 'none' });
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
      if (cur.sha === rev.sha) await landing.advance(a.id, 'review');
      return { recorded: 'approve', note: 'Approved. End your turn.' };
    }
    const fixes = (a.review_fixes || 0) + 1;
    const gist = findingsSummary(list);
    // A local worker has its own fix-round limit. A blocker repeated in consecutive reviews can trigger the hand-off earlier.
    const limit = a.vendor === 'local' ? cfg().localFixRounds : rv?.rounds;
    const repeatBlocker = a.vendor === 'local' && prevVerdict?.round === rev.round - 1
      && list.some(f => f.still && f.severity === 'blocking');
    if (rv && (repeatBlocker || fixes > limit)) {
      if (cfg().reviewStuck === 'merge-if-no-blocking' && !list.some(f => f.severity === 'blocking')) {
        update(a.id, { review_state: 'minor-settled', review_fixes: 0 });
        if (agentRow(a.id).sha === rev.sha) await landing.advance(a.id, 'review');
        return { recorded: 'changes', note: 'Recorded. Only minor findings remain, so the task continues toward merge. End your turn.' };
      }
      const reason = repeatBlocker
        ? 'still requests changes because a blocking finding remains open from the previous round'
        : `still requests changes after ${limit} fix round(s)`;
      update(a.id, { review_state: 'stuck', review_fixes: 0 });
      setStatus(a.id, `blocked: review ${reason}`.slice(0, STATUS_MAX));
      emit(a.delegator, a.id, 'review-stuck', `${a.id} stuck: review: ${r.id} ${reason}: ${gist}. Not merging. Reply to ${a.id} with what to do (it reports again and is reviewed again), \`hauptling merge ${a.id}\` to merge it as it is, or kill it.`, now(), { reviewer: r.id, round: rev.round, sha: rev.sha, fixes: fixes - 1, findings: list.length });
      if (a.vendor === 'local') later(`review-stuck handoff ${a.id}`, () => handleReviewStuck(agentRow(a.id)));
      const note = repeatBlocker
        ? 'Recorded. The task is held for a paid hand-off or a delegator decision. End your turn.'
        : 'Recorded. The fix rounds are used up, so the delegator decides now. End your turn.';
      return { recorded: 'changes', note };
    }
    update(a.id, { review_state: 'changes', review_fixes: fixes });
    emit(a.delegator, a.id, 'review-changes', `${a.id} changes requested by ${r.id} (round ${rev.round}, fix ${fixes}/${limit ?? '?'}): ${gist}`, now(), { reviewer: r.id, round: rev.round, sha: rev.sha, fix: fixes, findings: list.length });
    if (awaitingMerge(a) && !heldMerge(a.id)) {
      reworkAgent(a.id, 'review requested changes');
      await sendMail('hauptling', a.id, `Review round ${rev.round} requested changes: ${gist}`.slice(0, MAIL_MAX - 90) + ` \`hauptling review show\` lists them. Fix, commit, then report again.`);
    }
    return { recorded: 'changes', note: 'Recorded; the worker fixes and reports again, and you are started fresh for the next round. End your turn.' };
  }

  /** The verdicts on a task, newest first: a reviewer's or implementer's own (workers), or any agent's (admin). */
  function reviewShow({ agent } = {}, who = { role: 'admin' }) {
    let id;
    if (who.role === 'agent') {
      const me = agentRow(who.agent);
      id = me.role === 'review' ? me.depends_on : me.id;
    } else id = mustAgent(agent).id;
    const rows = db.prepare('SELECT id, agent, reviewer, round, sha, verdict, summary, findings, at FROM reviews WHERE agent = ? ORDER BY id DESC')
      .all(id).map(x => ({ ...x, findings: JSON.parse(x.findings || '[]') }));
    return { agent: id, reviews: rows, text: rows.map(x => reviewText(x, x.findings)).join('\n\n') || `No review of ${id} yet` };
  }

  /** A reviewer ended (killed, failed) while its implementer waits on it: a new reviewer takes the round. */
  function reviewerGone(r, quotaVendor) {
    const a = agentRow(r.depends_on);
    if (!a || a.reviewer !== r.id || A.ended(a)) return;
    update(a.id, { reviewer: null, ...(a.review_state === 'reviewing' ? { review_state: null } : {}) });
    if (a.review_state === 'reviewing' && awaitingMerge(a) && !heldMerge(a.id)) {
      later(`review ${a.id}`, () => { const cur = agentRow(a.id); return reviewOf(cur) && !approved(cur) ? requestReview(cur, quotaVendor) : null; });
    }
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

  /**
   * PRD "Decision models for agent-to-agent traffic", item 3: a worker's question first goes to brief-answers-question.
   * Calibrated and sure yes → true (the question is not sent; the worker is told to reread its brief). Advisory → asked
   * in the background, logged only. The call is kept (kv `brief-call:<agent>`) for the label (labelBrief).
   */
  async function briefCovers(a, question) {
    const state = bd.briefState(a.brief, question);
    if (!state || satellite || typeof local?.decide !== 'function') return false;
    kvDel(db, `brief-call:${a.id}`);
    const run = () => brokerDecide({ state, questions: { covers: bd.BRIEF_ANSWERS }, subject: a.id, agent: a.id, timeoutMs: bd.TIMEOUT_MS.brief })
      .then(res => { const r = res?.covers; if (r?.id) kvSet(db, `brief-call:${a.id}`, String(r.id)); return r; });
    if (!bd.calibrated(db, bd.BRIEF_ANSWERS)) { later(`brief answers ${a.id}`, run); return false; }
    const r = await run();
    return bd.acts(r) && r.answer === 'yes';
  }
  /** Labels the worker's pending brief-answers call and clears it: a `--still` re-ask is no, a report with no re-ask is yes. */
  function labelBrief(agent, truth) {
    const call = kvGet(db, `brief-call:${agent}`);
    if (!call) return;
    kvDel(db, `brief-call:${agent}`);
    label(Number(call), truth);
  }

  /**
   * PRD "Decision models for agent-to-agent traffic", item 4: a report or a review verdict goes to restates-broker-facts and
   * padding (one request), in the background, and never blocks. Flags go to its message_sizes row; a sure yes also sends
   * the author one warning line. Advisory answers are logged only.
   */
  function padCheck(a, what, text, sizeId) {
    const state = bd.paddingState(text);
    if (!state || !sizeId || satellite || typeof local?.decide !== 'function') return;
    later(`padding ${a.id}`, async () => {
      const res = await brokerDecide({ state, questions: { restates: bd.RESTATES, padding: bd.PADDING }, subject: a.id, agent: a.id, timeoutMs: bd.TIMEOUT_MS.pad });
      setMessageFlags(db, sizeId, bd.padFlags(res));
      const acted = bd.padActs(res);
      if (!acted.length) return;
      const why = [acted.includes(bd.RESTATES) ? 'restates what the broker already shows (tests, PR, cost, files)' : null, acted.includes(bd.PADDING) ? 'is padded' : null].filter(Boolean).join(' and ');
      await sendMail('hauptling', a.id, `Your ${what} ${why}. Say only what changed and why, and what is left open.`.slice(0, MAIL_MAX));
    });
  }

  async function ask(who, { question, choices = [], still = false }) {
    const a = agentRow(who.agent);
    const q = bounded(question, MAIL_MAX, 'Question');
    sized('ask', q, a);
    const opts = choices.map(c => bounded(c, 80, 'Choice'));
    if (still) labelBrief(a.id, 'no');
    else if (await briefCovers(a, q)) {
      return { ask: null, note: 'Not sent to the user: your brief covers this. Reread it; if it still does not answer, ask again with --still. End your turn.' };
    }
    kvDel(db, `nudged:${a.id}`); // an ask ends the idle episode (PRD "No stuck agents, part 2")
    kvDel(db, `watch:${a.id}`);
    agents.block(a.id);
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
    const a = agentRow(q.agent);
    if (a.host !== 'hub' && hub && !hostAcceptsWork(a.host) && hub.isPaused(a.host) && (A.parked(a) || A.parkedBlocked(a))) {
      throw new Error(`${a.host} is paused: cannot unpark ${a.id} while ${a.host} is paused`);
    }
    db.prepare('UPDATE asks SET answer = ?, answered_at = ? WHERE id = ?').run(String(value), now(), q.id);
    if (a.host !== 'hub' && hub) return { answered: value, ...(await remote(a, 'answer', { agent: a.id, ask: q.remote_id, text: String(value) })) };
    if (A.blockedRunning(a)) {
      agents.work(a.id);
      setStatus(a.id, `working: ${a.title}`.slice(0, STATUS_MAX));
    } else if (A.pausedBlocked(a)) {
      agents.work(a.id, { paused_at: a.paused_at }); // answered while paused: working once unpaused
      setStatus(a.id, `working: ${a.title}`.slice(0, STATUS_MAX));
    }
    sized('answer', value, a);
    await sendMail('user', a.id, `Answer to "${q.question.slice(0, 120)}": ${value}`.slice(0, MAIL_MAX));
    return { answered: value };
  }

  /** Free-text reply from you: answers the agent's open question if it has one. */
  async function reply({ agent, text }) {
    const a = mustAgent(agent);
    const open = db.prepare('SELECT id FROM asks WHERE agent = ? AND answered_at IS NULL ORDER BY id DESC LIMIT 1').get(a.id);
    if (open) return answer({ ask: open.id, text: bounded(text, 250, 'Reply') });
    if (a.host !== 'hub' && hub) {
      if (!hostAcceptsWork(a.host) && hub.isPaused(a.host) && (A.parked(a) || A.parkedBlocked(a))) {
        throw new Error(`${a.host} is paused: cannot unpark ${a.id} while ${a.host} is paused`);
      }
      return remote(a, 'reply', { agent: a.id, text });
    }
    return { sent: await sendMail('user', a.id, text) };
  }

  // ---------- tests (src/test-queue.mjs) ----------
  const median = (xs) => { const s = xs.filter(n => n != null && Number.isFinite(n)).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
  /**
   * What work costs per repo (host info panel): test jobs (the queue's measures), implementation tasks (spawn to
   * first report, tokens, cost: medians of the last 10) and the start steps.
   */
  function repoCosts() {
    const repos = new Map(tests.costs().map(r => [r.repo, { ...r, impl: null, start: null }]));
    const of = (repo) => { if (!repos.has(repo)) repos.set(repo, { repo, cpu: null, gpu: null, impl: null, start: null }); return repos.get(repo); };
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
    workers: { running: workerCount(), max: maxWorkers(), slots: slots().length, queued: db.prepare(`SELECT COUNT(*) n FROM agents WHERE ${A.sql.queued()} AND host = 'hub'`).get().n },
    tests: tests.counts(),
  });

  /** The repo's extra egress hosts: "egress" in hauptling.json on the base branch; refused entries are logged. Never throws. */
  async function repoEgress(repo, base, config) {
    try {
      const raw = (config !== undefined ? config : await baseConfigCached(repo, base))?.egress;
      if (raw === undefined) return [];
      const { hosts, refused } = validateEgress(raw);
      if (refused.length || !Array.isArray(raw)) log(`egress ${repo}: refused ${Array.isArray(raw) ? refused.map(r => JSON.stringify(r)).join(', ') : 'a value that is not a list'}`);
      return hosts;
    } catch (e) { log(`egress ${repo}: ${e.message}`); return []; }
  }

  /** "blocked hosts: …" for agent or test job `id` since `since` (ms) from the egress log, noise left out; '' when none or no log. */
  function blockedFor(id, since) {
    try { return host.egressBlocked?.(id, since) || ''; } catch { return ''; }
  }

  /** baseConfig for egress and the test limit: one read per repo and base a minute (a failed read is not kept). */
  const baseConfigMemo = new Map();
  function baseConfigCached(repo, base) {
    const key = `${repo}\0${base || ''}`;
    const c = baseConfigMemo.get(key);
    if (c && Date.now() - c.at < 60e3) return c.p;
    const p = baseConfig(repo, base);
    baseConfigMemo.set(key, { p, at: Date.now() });
    p.catch(() => baseConfigMemo.delete(key));
    return p;
  }

  /** hauptling.json on the base branch, read host-side (never the worker's clone); null when absent or invalid. */
  async function baseConfig(repo, base) {
    const slug = githubSlug(repo);
    let text;
    try {
      text = slug ? await github.fileAt(slug, 'hauptling.json', base) : await repoClone.show({ repo }, base || 'HEAD', 'hauptling.json');
    } catch (e) {
      if (/404|does not exist|exists on disk, but not in/i.test(e.message)) return null;
      throw e;
    }
    try { const c = JSON.parse(text); return c && typeof c === 'object' ? c : null; } catch { return null; }
  }

  /**
   * Broker start: interrupted launches, working sessions, maps, follow-ups, and the test queue's own recovery
   * (cancel ended agents' jobs, adopt or requeue running ones).
   */
  async function recover(at = Date.now()) {
    brokerStartedAt = at;
    resetAfter = at;
    armUsageReset();
    const starts = await recoverStarts();
    const maps = await recoverMaps();
    const followups = await recoverLeftovers();
    const t = await tests.recover();
    const workers = await recoverWorkers();
    await reconciler.recoverGates();
    return { ...t, ...(starts.length ? { starts } : {}), ...(workers.length ? { workers } : {}), ...(maps.length ? { maps } : {}), ...(followups.length ? { followups } : {}) };
  }

  /** Resume local working sessions whose containers did not survive the broker restart. */
  async function recoverWorkers() {
    const workers = [];
    if (!host.cliState) return workers;
    for (const a of db.prepare(`SELECT * FROM agents WHERE host = 'hub' AND slot IS NOT NULL AND ${A.sql.working()}`).all()) {
      if (mapRunning(a) || changing.has(a.id)) continue;
      const cli = await cliState(a);
      if (cli !== 'missing' && cli !== 'stopped') continue;
      const current = agentRow(a.id);
      if (!A.working(current) || current.updated_at !== a.updated_at || changing.has(a.id)) continue;
      // Start recovery now and let the broker accept requests while the container prepares.
      workers.push({ id: a.id, run: relaunch(current, 'container gone after broker restart') });
    }
    return workers;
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
    if (args.gpu) await tests.checkGpu(cfg);
    // A reported worker's push would move the branch its merge is pinned to (PRD "Merge gate").
    if (landing.merging(a.id)) throw new Error('Your report is being merged right now; request the test after it');
    await commitFor(a, `wip: ${a.title}`);
    const local = await clone.head(a);
    const cur = agentRow(a.id);
    if (awaitingMerge(cur) && local !== cur.sha) await headMoved(cur, local); // before the push: auto-merge goes off first
    const head = await pushBranch(a);
    if (args.sha && !head.startsWith(args.sha)) throw new Error(`--sha ${args.sha} is not your HEAD (${head})`);
    const { host: onHost, ...rest } = args;
    const req = { ...rest, agent: a.id, requester: a.id, sha: head, onHost: Boolean(onHost) };
    return args.gpu ? tests.gpuRequest(req, cfg) : tests.request(req);
  }

  const gateKind = (t) => (t.on_host ? 'host gate' : t.gpu ? 'GPU gate' : 'gate');
  const gateSummary = (r) => `${r.status}: ${r.passed} passed, ${r.failed} failed${r.failures?.length ? ` — ${r.failures.slice(0, 2).map(f => f.test_id).join('; ')}` : ''}${r.selected ? ` (${r.selected})` : ''}`;

  /** Evidence to gather before changing a test outside this report's diff. */
  async function gateFailureMessages(a, failed, kind, summary) {
    const lead = `${kind[0].toUpperCase()}${kind.slice(1)} test job ${failed.id} on ${a.sha.slice(0, 8)}`;
    const details = `\`hauptling test get ${failed.id}\``;
    const usual = [gateFailureMail({ kind, job: failed.id, sha: a.sha, summary })];
    if (a.vendor !== 'codex' || failed.report.status !== 'fail') return usual;

    const files = [...new Set((failed.report.failures || []).map(f => failureFile(f).replace(/^\.\//, '')).filter(isRepoRelPath))];
    if (!files.length) return usual;
    const changes = (worker, range, paths) => clone.files(worker, range, paths.map(p => `:(top,literal)${p}`)).catch(e => {
      log(`gate ${a.id}: cannot check test paths in ${worker.branch}: ${e.message}`);
      return null;
    });
    const changed = await changes(a, changeRange(a, a.sha), files);
    if (!changed) return usual;
    const outside = files.filter(file => !changed.includes(file));
    if (!outside.length) return usual;

    const peers = db.prepare(`SELECT * FROM agents WHERE repo = ? AND host = ? AND branch != ? AND dir IS NOT NULL
      AND ${A.sql.live()} ORDER BY branch`).all(a.repo, a.host, a.branch);
    const overlaps = await Promise.all(peers.map(async peer => (await changes(peer, changeRange(peer), outside))?.length ? peer.branch : null));
    const base = tests.baseCheck(failed.id);
    const baseNote = base?.state === 'done' ? ` Base check job ${base.id}.` : '';
    const messages = [`${lead} failed. ${details}. Before editing a failing test outside your diff, reproduce it with the gate command or check it on base.${baseNote} Then fix and report again.`];
    for (const branch of new Set(overlaps.filter(Boolean))) {
      const hint = ` ${branch} also changes a failing test outside your diff.`;
      if (messages.at(-1).length + hint.length <= MAIL_MAX) messages[messages.length - 1] += hint;
      else messages.push(boundedTrim(hint, MAIL_MAX).text);
    }
    return messages;
  }

  /**
   * A gate job finished. Order-independent over the report's gate jobs (container, GPU when `gateGpu`, host): the
   * first failure fails the gate (the others are cancelled); a passing container job queues the GPU gate; it
   * merges once every one passed.
   */
  async function gateResult(a, t, r) {
    if (a.sha !== t.sha || A.ended(a) || heldMerge(a.id)) return;
    if (A.pausedOrRestarting(a)) {
      landing.store.set(a.id, { held_gate: t.id });
      return;
    }
    if (!reportStands(a)) return; // back at work (a sibling job failed the gate first)
    const round = tests.gateRound(a.id, t.sha);
    if (!round.some(x => x.id === t.id)) return;
    const failed = round.find(x => x.id === t.id && x.report && x.report.status !== 'pass') || round.find(x => x.report && x.report.status !== 'pass');
    // Its class (decision model, PRD "Decision models"): labelled by the flaky rerun; a calibrated flaky/infra answer reruns it.
    const cls = failed ? await gateClass(a, failed) : null;
    // A gate that ran labels report-untested of its head; a failed run asks it now (the report check only runs at merge).
    if (round.some(x => x.report?.status === 'pass' || x.report?.status === 'fail')) {
      const status = round.some(x => x.report?.status === 'fail') ? 'fail' : 'pass';
      labelUntested(a, t.sha, status);
      if (status === 'fail') later(`report-untested ${a.id}`, () => askUntested(a, t.sha));
    }
    if (cls && !cls.fallback && (agentRow(a.id)?.sha !== t.sha || heldMerge(a.id) || !reportStands(agentRow(a.id)))) return;
    const infra = Boolean(cls?.acts && bd.RERUN_CLASSES.includes(cls.answer) && failed.report.status !== 'fail' && !failed.gpu && !failed.on_host
      && !kvGet(db, `rerun-of:${failed.id}`) && takeRule(a.delegator, a.id, 'gate-failed', { class: cls.answer, classBy: 'decision' }));
    // A failed container job reruns its failing tests once first (PRD "Software Factory" part 3, flaky tests).
    if (failed && flakyRerun(a, failed, { infra })) return;
    if (failed && await checkGateBase(a, failed)) return;
    if (failed) {
      tests.cancelFor(a.id, `the ${gateKind(failed)} job ${failed.id} failed`, { purposes: ['gate', 'rerun', 'base-check'] });
      const kind = gateKind(failed), summary = gateSummary(failed.report) + baseFailureNote(round);
      // Cheap rebases: a gate failure after broker union resolution goes to a fresh rebaser;
      // after a rebaser's resolution, a first failure gets another fresh rebaser and a second wakes the implementer.
      const rs = getRebaseState(a.id);
      if (rs?.sha === t.sha && (rs.by === 'union' || rs.by === 'rebaser')) {
        const fails = rs.by === 'rebaser' ? (rs.gateFails || 0) + 1 : 0;
        if (rs.by === 'union' || fails < 2) {
          if (rs.by === 'rebaser') setRebaseState(a.id, { ...rs, gateFails: fails });
          emit(a.delegator, a.id, 'gate-failed', `${a.id} ${kind} tests ${summary}`, now(), { sha: t.sha, job: failed.id, kind, status: failed.report.status, passed: failed.report.passed, failed: failed.report.failed, tests: (failed.report.failures || []).slice(0, 10).map(f => f.test_id) });
          const rb = await spawnRebaser(a, { gateFailure: `${kind} tests ${summary}\n${failureText(failed.report).slice(0, 2000)}` }).catch(e => { log(`rebaser ${a.id}: ${e.message}`); return null; });
          if (rb) return;
        }
        setRebaseState(a.id, { ...rs, by: 'implementer', gateFails: fails });
      }
      const messages = await gateFailureMessages(a, failed, kind, summary);
      const current = agentRow(a.id);
      if (current?.sha !== t.sha || A.ended(current) || heldMerge(a.id)) return;
      if (A.pausedOrRestarting(current)) {
        landing.store.set(a.id, { held_gate: t.id });
        return;
      }
      if (!reportStands(current)) return;
      reworkAgent(a.id, 'gate failed');
      digestFailure({ key: a.id, job: failed.id, delegator: a.delegator, agent: a.id, what: `${a.id} ${kind} test job ${failed.id}`, command: `hauptling test get ${failed.id}`, output: () => failureText(failed.report) });
      emit(a.delegator, a.id, 'gate-failed', `${a.id} ${kind} tests ${summary}`, now(), { sha: t.sha, job: failed.id, kind, status: failed.report.status, passed: failed.report.passed, failed: failed.report.failed, tests: (failed.report.failures || []).slice(0, 10).map(f => f.test_id) });
      for (const message of messages) await sendMail('hauptling', a.id, message);
      return;
    }
    const cpu = round.find(x => !x.gpu && !x.on_host);
    if (cpu?.report?.checks_weak?.length && landing.store.get(a.id).checks_told !== t.sha) {
      landing.store.set(a.id, { checks_told: t.sha });
      emit(a.delegator, a.id, 'checks-weak', `${a.id}: its checks prove nothing: ${cpu.report.checks_weak.join('; ')}`.slice(0, 600), now(), { sha: t.sha, job: cpu.id, weak: cpu.report.checks_weak, ...(a.plan ? { plan: a.plan, task: a.task } : {}) });
    }
    if (cpu?.report?.status === 'pass' && !round.some(x => x.gpu)) {
      // Per-repo opt-in ("gateGpu": true): the GPU command must pass too before merging.
      const cfg = await repoConfig(a);
      const gpu = cfg.gateGpu && Array.isArray(cfg.gpu) && await host.gpuAvailable?.();
      const current = agentRow(a.id);
      if (heldMerge(a.id)) return;
      if (A.shown(current) !== A.shown(a) || current.sha !== t.sha) return gateResult(current, t, r);
      if (gpu && !tests.gateRound(a.id, t.sha).some(x => x.gpu)) {
        tests.gpuRequest({ agent: a.id, requester: 'hauptling', sha: t.sha, purpose: 'gate' }, cfg);
        setStatus(a.id, 'gate: waiting for GPU');
        emit(a.delegator, a.id, 'gate-cpu-passed', `${a.id} gate tests ${gateSummary(cpu.report)}; GPU gate queued`);
        return;
      }
    }
    const pending = tests.gateRound(a.id, t.sha).filter(x => !x.report);
    if (pending.length) {
      setStatus(a.id, `gate: waiting for ${[...new Set(pending.map(x => (x.on_host ? 'host tests' : x.gpu ? 'GPU' : 'tests')))].join(' and ')}`);
      return;
    }
    dropDigest(a.id);
    await landing.advance(a.id, 'gate');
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
  function localStats({ agent, since } = {}) {
    const from = since == null ? null : parseSince(since);
    const rows = agent == null
      ? db.prepare("SELECT * FROM agents WHERE vendor = 'local' AND created_at >= ? ORDER BY created_at, id").all(from?.toISOString() ?? '')
      : db.prepare("SELECT * FROM agents WHERE vendor = 'local' AND id = ?").all(agent);
    const root = transcriptsRoot();
    const at = Date.now();
    const tasks = rows.map(a => {
      let transcript = null;
      try {
        const liveFile = a.session_id && host.transcriptSources
          ? improve.liveTranscriptFile({ sources: host.transcriptSources({ slot: a.slot, vendor: a.vendor, id: a.id }), vendor: a.vendor, sessionId: a.session_id })
          : null;
        transcript = improve.loadTranscript(root && join(root, improve.safeName(a.id)), a.vendor, { liveFile });
      } catch (e) { log(`local stats ${a.id}: ${e.message}`); }
      return localTaskStats(db, a, transcript, at);
    });
    return agent == null ? { tasks, summary: localStatsSummary(tasks) } : tasks[0] ?? null;
  }
  /** An ended agent: transcript kept, measured, linted (src/improve.mjs measure). Again when it ends again after a restart. */
  async function measureAgent(id, { where = 'slot', screen = true } = {}) {
    if (measuring.has(id)) return null;
    measuring.add(id);
    try {
      const a = agentRow(id);
      if (!a || !A.settled(a) || (a.host && a.host !== 'hub')) return null;
      keepTranscript(a, { where });
      const lints = await improve.loadLints(improve.LINTS_DIR, log);
      const cur = agentRow(id);
      if (!cur || !A.settled(cur)) return null; // brought back meanwhile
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
    const ended = db.prepare(`SELECT id, session_id FROM agents WHERE host = 'hub' AND ${A.sql.settled()} ORDER BY created_at`).all();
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
  /** Worker models the dashboard can offer within each enabled vendor's tier cap. */
  function improveModels() {
    const cfg = models();
    return [...new Set([...enabledVendors(cfg), 'local'])].filter(v => !isDisabled(cfg, v))
      .map(vendor => ({ vendor, models: [...new Set(cfg.vendors[vendor].models.filter(m => m.tier <= maxTier(cfg, vendor)).map(m => m.id))] }))
      .filter(v => v.models.length);
  }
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
  /** `improve candidates [--since D|span]`: with a date or span, agents ended since then and not looked through are queued. */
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
  const liveScorers = () => db.prepare(`SELECT id, vendor FROM agents WHERE role = 'score' AND NOT ${A.sql.settled()}`).all();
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
      agents.create({ id, delegator: d, vendor: b.vendor, model: entry.id, repo, brief, title: `Score: ${items.length} transcript(s)`, role: 'score', effort: effortFor(cfg, b.vendor, entry), want_host: 'hub', priority: nextPriority(d) });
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
      const file = `${improve.safeName(q.agent)}.md`;
      await put(file, r.text);
      await put(`${file}.index`, r.index);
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
    if (!p) return;
    const message = {
      watching: `its fix ${id} merged; ${judge.VERIFY_AFTER} judged agents without a recurrence verify it`,
      approved: `worker lost: ${id} killed before reporting`,
      open: `its fix ${id} ended ${state} without merging`,
    };
    improveEvent(`proposal ${p.id} ${p.state === 'open' ? 'open again' : p.state}: ${message[p.state]}`, { proposal: p.id, state: p.state, worker: id });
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
    agents.report(a.id, { report: `scored ${ids.length} agent(s)`, idle: 0, gate: 'none' });
    setStatus(a.id, `done: scored ${ids.length} agent(s)`);
    setTimeout(() => later(`close ${a.id}`, async () => { const cur = agentRow(a.id); if (cur && !A.settled(cur)) await cleanup(cur, 'closed'); }), scoreCloseMs).unref?.();
    return { recorded: r.scores, proposals: r.events, note: 'Accepted. End your turn: you are done.' };
  }
  /** `hauptling improve approve <p>`: one worker on the target repo, with rule defaults and optional spawn overrides. */
  async function improveApprove({ proposal, vendor, model, effort }) {
    const p = judge.showProposal(db, String(proposal));
    const vendors = [...new Set(p.evidence.map(e => e.vendor))].filter(Boolean);
    const routing = judge.decisionRoutingBrief(db, p);
    const opts = await withDifficulty({
      repo: p.target, brief: judge.improveBrief(p, p.evidence, vendors, routing),
      title: `Improve: ${p.title}`.slice(0, 72), mode: 'rule', difficulty: p.difficulty, host: 'hub', vendor, model, effort,
    });
    await readPlanSlots();
    const { d, id } = tx(db, () => {
      judge.approve(db, p.id);
      const spawned = spawnRows({ ...opts, delegator: improveDelegator() });
      judge.setWorker(db, p.id, spawned.id);
      return spawned;
    });
    const started = await startQueued(d);
    const r = agentRow(mail.resolve(db, id));
    improveEvent(`proposal ${p.id} approved: ${r.id} (${r.vendor} ${r.model}) works on ${p.target}`,
      { proposal: p.id, state: 'approved', worker: r.id, vendor: r.vendor, model: r.model });
    return { proposal: p.id, worker: r.id, vendor: r.vendor, model: r.model, state: A.shown(r, { started: started.includes(r.id) }) };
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
  /** Check if a file path is a valid repo-relative path (not node:, not absolute outside /work, not empty). */
  const isRepoRelPath = (p) => p && !p.startsWith('node:') && !p.startsWith('/') && !p.includes('\\');
  const failureFile = (f) => String(f.loc || '').replace(/:\d+(:\d+)?$/, '');
  function flakyRerun(a, failed, { infra = false } = {}) {
    if (failed.gpu || failed.on_host || (failed.report.status !== 'fail' && !infra) || failed.report.flaky) return false;
    if (!cfg().flakyRerun) return false; // config.json "flakyRerun": false turns reruns off
    const prior = kvGet(db, `rerun-of:${failed.id}`);
    if (prior) return ['queued', 'running'].includes(tests.row(prior)?.state);
    const fails = failed.report.failures || [];
    const files = fails.map(failureFile).filter(Boolean);
    // Stored reports cap the failure list, so some failing files may be missing even when every listed file is valid.
    const allLocated = fails.length > 0 && files.length === fails.length && files.every(isRepoRelPath);
    const selector = allLocated && fails.length >= failed.report.failed ? [...new Set(files)].join(' ') : '';
    const job = tests.request({ agent: a.id, requester: 'hauptling', sha: failed.report.sha || a.sha, purpose: 'rerun', selector });
    kvSet(db, `rerun-of:${failed.id}`, job.id);
    kvSet(db, `rerun:${job.id}`, failed.id);
    setStatus(a.id, `gate: rerunning ${selector ? 'the failing tests' : 'the suite'} once`.slice(0, STATUS_MAX));
    log(`gate ${a.id}: ${failed.id} failed; rerun ${job.id}${selector ? ` (${selector})` : ' (whole suite)'}`);
    return true;
  }
  /** Known flaky: 3 or more hits in the last 14 days. Older rows can still contain bare timestamps. */
  const FLAKY_DAYS = 14, FLAKY_HITS = 3, SUITE_FLAKE_THRESHOLD = 5;
  const recentHits = (hits, at = Date.now()) => hits.filter(h => at - Date.parse(typeof h === 'string' ? h : h.at) < FLAKY_DAYS * 864e5).length;

  /** Record a hit and wake the current delegator once per repo/test until it has a 14-day gap. */
  function recordTestHit(a, id, kind) {
    const row = db.prepare('SELECT * FROM flaky WHERE repo = ? AND test_id = ?').get(a.repo, id);
    const at = now(), time = Date.parse(at);
    let hits = JSON.parse(row?.hits || '[]');
    let base = JSON.parse(row?.base_hits || '[]');
    const pr = a.pr_number ? `pr:${a.pr_number}` : a.id;
    const updateHits = (history) => [...history.filter(hit => hit.pr !== pr), { pr, at }];
    if (kind === 'base') base = updateHits(base);
    else hits = updateHits(hits).slice(-20);
    const flaky = recentHits(hits, time), broken = recentHits(base, time);
    const notified = row?.notified_at && recentHits([row.last_at], time) ? row.notified_at : null;
    const alert = !notified && (broken >= 2 || flaky >= 2);
    db.prepare(`INSERT INTO flaky (repo, test_id, hits, base_hits, last_at, notified_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (repo, test_id) DO UPDATE SET hits = excluded.hits, base_hits = excluded.base_hits,
      last_at = excluded.last_at, notified_at = excluded.notified_at`)
      .run(a.repo, id, JSON.stringify(hits), JSON.stringify(base), at, alert ? at : notified);
    if (alert) {
      const reasons = [broken >= 2 && `failed on base for ${broken} PRs`, flaky >= 2 && `flaky on ${flaky} PRs`].filter(Boolean);
      emit(a.delegator, a.id, 'test-broken', `${id}: ${reasons.join(' / ')} in 14 d; one fix task, not every implementer`, at,
        { repo: a.repo, test: id, base: broken, flaky });
    }
    return flaky >= FLAKY_HITS;
  }

  /** Hold the gate until the rerun's failures have been compared to the same selector on the PR base. */
  async function checkGateBase(a, failed) {
    if (failed.report.base_check || failed.report.status !== 'fail') return false;
    const rerun = tests.row(kvGet(db, `rerun-of:${failed.id}`));
    const result = rerun?.report && JSON.parse(rerun.report);
    if (result?.status !== 'fail' || !result.failures?.some(f => f.test_id)) return false;
    let check = tests.baseCheck(failed.id);
    if (!check) {
      const sha = a.stack_base || await clone.forkPoint(a, a.sha).catch(e => {
        log(`gate ${a.id}: cannot find base for ${failed.id}: ${e.message}`);
        return null;
      });
      const current = agentRow(a.id);
      if (!current || current.sha !== a.sha || heldMerge(a.id) || !reportStands(current)) return true;
      const latest = tests.gateRound(a.id, a.sha).find(job => job.id === failed.id);
      if (!latest || latest.report?.base_check) return true;
      if (A.pausedOrRestarting(current)) {
        landing.store.set(a.id, { held_gate: failed.id });
        return true;
      }
      check = tests.baseCheck(failed.id);
      if (!check && sha && sha !== a.sha) {
        tests.request({ agent: a.id, requester: 'hauptling', sha, purpose: 'base-check', gateJob: failed.id, selector: rerun.selector });
        setStatus(a.id, 'gate: checking failures on base');
        return true;
      }
    }
    if (!check) return false;
    if (check.state !== 'done') return true;
    const base = JSON.parse(check.report);
    const baseIds = new Set(base?.status === 'fail' ? base.failures.map(f => f.test_id).filter(Boolean) : []);
    const reproduced = result.failures.filter(f => baseIds.has(f.test_id));
    if (!reproduced.length) return false;
    const ids = [...new Set(reproduced.map(f => f.test_id))];
    const failures = result.failures.filter(f => !baseIds.has(f.test_id));
    const count = Math.max(failures.length, result.failed - reproduced.length);
    const report = { ...failed.report, status: count === 0 ? 'pass' : 'fail', failed: count, failures,
      base_check: check.id, base_failures: ids };
    tests.amend(failed.id, report);
    for (const id of ids) recordTestHit(a, id, 'base');
    await gateResult(agentRow(a.id), { id: failed.id, sha: a.sha }, report);
    return true;
  }
  /** A rerun job ended: passing turns its original job into a pass and records the flake; either way the gate goes on.
   *  Zero-tests rerun (passed+failed=0) is treated as uninformative: try a whole-suite rerun once. */
  async function rerunResult(t, report) {
    const origId = kvGet(db, `rerun:${t.id}`);
    const orig = origId && tests.row(origId);
    if (!orig?.report) return;
    // Zero-tests rerun: treat as uninformative, fall back to whole-suite rerun once
    if (report.status === 'fail' && report.passed + report.failed === 0 && t.selector) {
      // Selector-based rerun ran 0 tests; try whole suite
      const job = tests.request({ agent: orig.agent, requester: 'hauptling', sha: orig.sha, purpose: 'rerun', selector: '' });
      kvSet(db, `rerun-of:${orig.id}`, job.id);
      kvSet(db, `rerun:${job.id}`, orig.id);
      log(`gate rerun ${t.id} ran 0 tests; triggering whole-suite rerun ${job.id} for ${orig.id}`);
      return;
    }
    let r = JSON.parse(orig.report);
    try {
      const gc = JSON.parse(kvGet(db, `gate-class:${orig.id}`) || 'null');
      if (gc?.call && ['pass', 'fail'].includes(report.status)) label(gc.call, bd.gateTruth(gc.answer, report.status === 'pass'));
    } catch {}
    const a = agentRow(orig.agent);
    if (report.status === 'pass') {
      const suite = r.failed > SUITE_FLAKE_THRESHOLD;
      const ids = suite ? [] : [...new Set((r.failures || []).map(f => f.test_id).filter(Boolean))];
      const known = a ? ids.filter(id => recordTestHit(a, id, 'flaky')) : [];
      const detail = suite ? `suite-level flake (${r.failed} tests)` : ids.slice(0, 5).join('; ') || 'whole suite';
      r = { ...r, status: 'pass', flaky: ids, notes: `failed, then passed when rerun (${t.id}): ${detail}`.slice(0, 300) };
      tests.amend(orig.id, r);
      if (a) {
        const pr = suite && a.pr_number ? `${a.id} PR #${a.pr_number}` : a.id;
        const count = suite ? r.failed : ids.length || 'the';
        const suffix = suite ? ' (suite-level flake)' : known.length ? ` (known flaky: ${known.slice(0, 5).join('; ')})` : '';
        const message = `${pr}: ${count} test(s) failed, then passed when rerun: ${t.selector || 'whole suite'}${suffix}`;
        emit(a.delegator, a.id, 'flaky', message, now(), { job: orig.id, rerun: t.id, tests: ids, known, ...(suite ? { suite, count } : {}) });
      }
    }
    if (a) await gateResult(a, orig, r);
  }
  function flakyList({ repo } = {}) {
    const rows = db.prepare(`SELECT * FROM flaky ${repo ? 'WHERE repo = ?' : ''} ORDER BY last_at DESC`).all(...(repo ? [repo] : []));
    return rows.map(r => {
      const hits = JSON.parse(r.hits), base = JSON.parse(r.base_hits);
      const recent = recentHits(hits);
      return { repo: r.repo, test: r.test_id, hits: hits.length, recent, known: recent >= FLAKY_HITS,
        base_hits: base.length, base_recent: recentHits(base), last: r.last_at };
    });
  }
  function flakyClear({ repo, test } = {}) {
    const where = [repo && 'repo = ?', test && 'test_id = ?'].filter(Boolean);
    const r = db.prepare(`DELETE FROM flaky${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`).run(...[repo, test].filter(Boolean));
    return { cleared: Number(r.changes) };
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
      for (const r of rows) if (wf.askedQuestion(r.kind)) labelWakeLater(r);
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
    return { events: rows.map(r => ({
      kind: r.kind, agent: r.agent, text: r.text, at: r.at,
      ...(r.data === null ? {} : { data: json(r.data, null) }),
    })) };
  }

  /** What `wait` handed this delegator, per event kind: events, bytes as printed, and the wake-ups each kind caused. */
  function delegatorStats({ delegator }) {
    const d = delegatorId(delegator);
    const kinds = db.prepare(`SELECT kind, COUNT(*) events, SUM(LENGTH(CAST(kind AS BLOB)) + LENGTH(CAST(text AS BLOB)) + 4) bytes, SUM(woke) wakes
      FROM events WHERE delegator = ? AND consumed_at IS NOT NULL GROUP BY kind ORDER BY bytes DESC`).all(d);
    const held = db.prepare('SELECT COUNT(*) n FROM events WHERE delegator = ? AND consumed_at IS NULL').get(d).n;
    return { delegator: d, kinds, timeouts: Number(kvGet(db, `wait_timeouts:${d}`) || 0), held };
  }

  function agentList({ delegator, all = false }) {
    const rows = delegator || !all
      ? db.prepare(`SELECT * FROM agents WHERE delegator = ? ${all ? '' : `AND NOT ${A.sql.ended()}`} ORDER BY created_at`).all(delegatorId(delegator))
      : db.prepare('SELECT * FROM agents ORDER BY created_at').all();
    const offline = new Set(db.prepare('SELECT name FROM hosts WHERE online = 0').all().map(h => h.name));
    // state: what to show (paused, parked, or the lifecycle); lifecycle: the stored state.
    return rows.map(({ token: _t, brief: _b, ...r }) => ({ ...r, state: A.shown(r), lifecycle: r.state, status: db.prepare('SELECT text FROM status WHERE identity = ?').get(r.id)?.text || null, headroom: headroomNote(r), reset_wait: resetWaitInfo(r), ...(offline.has(r.host) ? { host_offline: true } : {}) }));
  }

  // ---------- queue priority ----------
  /** A delegator's queue on this host, in the order it starts (paused agents keep their place). */
  const queueRows = (d) => db.prepare(`SELECT * FROM agents WHERE delegator = ? AND host = 'hub' AND ${A.sql.inQueue()} ORDER BY ${A.sql.queueOrder()}`).all(d);
  function queueList({ delegator }) {
    const d = delegatorId(delegator);
    return { delegator: d, queue: queueRows(d).map((a, i) => ({ position: i + 1, id: a.id, title: a.title, paused: A.paused(a), unparking: Boolean(a.unpark) })) };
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
      if (!me) throw new Error(a.host !== 'hub' ? `${a.id} is on ${a.host}: only the hub's queue can be reordered` : `${a.id} is ${A.shown(a)}; only queued agents can be moved`);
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
    if (changing.has(a.id) || landing.merging(a.id)) throw new Error(`${a.id} already has a lifecycle action in progress`);
    changing.add(a.id);
    try { return await change(a); }
    finally { changing.delete(a.id); }
  }

  /** Back to work (or `exit`, the verb given) with its contact refreshed. */
  function refreshAgent(a, verb, idle = a.idle) {
    if (verb === 'work' && asking(a.id)) verb = 'block';
    agents[verb](a.id, { idle });
    mail.touch(db, a.id);
    setStatus(a.id, `${agentRow(a.id).state}: ${a.title}`.slice(0, STATUS_MAX));
  }

  /** Unpaused, or back from a restart: what waited for it (a gate result, a landing step) goes on. */
  async function releaseHeldWork(id) {
    await landing.resume(id);
    bus.emit('tests');
    tests.pump().catch(e => log(`test pump: ${e.message}`));
  }

  /** Pausing only freezes; a queued agent already waiting for the slot then has it parked (`giveWay`). */
  async function pause(args) {
    const r = await freeze(args);
    await startAll();
    return r;
  }
  const freeze = ({ agent }) => lifecycle(agent, async a => {
    noScriptMap(a, 'paused');
    if (A.paused(a)) return { paused: a.id };
    if (A.queued(a)) { // not started: startQueued skips it until unpaused
      agents.pause(a.id);
      emit(a.delegator, a.id, 'paused', `${a.id} paused (queued)`);
      return { paused: a.id };
    }
    if (A.parked(a)) { // no container to freeze: holds its gate and merge only
      agents.pause(a.id);
      emit(a.delegator, a.id, 'paused', `${a.id} paused (parked)`);
      return { paused: a.id };
    }
    if (!a.slot || !A.atWork(a)) throw new Error(`${a.id} is ${A.shown(a)}; no worker to pause`);
    // A frozen container can't be read: the screen is saved now, in case it is parked.
    const screen = await grabScreen(a);
    if (screen) kvSet(db, `screen:${a.id}`, screen);
    const cur = agentRow(a.id); // it may have moved on while the screen was read
    if (!A.atWork(cur)) throw new Error(`${a.id} is ${A.shown(cur)}; no worker to pause`);
    a = cur;
    agents.pause(a.id);
    try { await host.pauseWorker(a.slot, a.id); }
    catch (e) {
      agents.restore(a.id, a);
      await releaseHeldWork(a.id);
      throw e;
    }
    emit(a.delegator, a.id, 'paused', `${a.id} paused`);
    return { paused: a.id };
  });

  const unpause = ({ agent }) => lifecycle(agent, async a => {
    if (!A.paused(a)) throw new Error(`${a.id} is ${A.shown(a)}; only paused workers can resume`);
    if (A.pausedQueued(a)) { // back in the queue at its old priority
      agents.unpause(a.id);
      await releaseHeldWork(a.id);
      emit(a.delegator, a.id, 'resumed', `${a.id} resumed (queued)`);
      await startQueued(a.delegator);
      return { resumed: a.id };
    }
    if (A.pausedReported(a) && !A.frozen(a)) { // paused while parked: parked again, no container
      agents.unpause(a.id);
      setStatus(a.id, `parked: ${a.title}`.slice(0, STATUS_MAX));
      await releaseHeldWork(a.id);
      await wake(a.id).catch(e => log(`wake ${a.id}: ${e.message}`));
      emit(a.delegator, a.id, 'resumed', `${a.id} resumed`);
      return { resumed: a.id };
    }
    if (A.pausedBlocked(a) && !A.frozen(a) && kvGet(db, `parked-block:${a.id}`)) { // paused while parked-blocked: parked again, no container
      agents.unpause(a.id);
      const info = json(kvGet(db, `parked-block:${a.id}`), {});
      setStatus(a.id, `parked: ${info.label || 'blocked'}`.slice(0, STATUS_MAX));
      await releaseHeldWork(a.id);
      await wake(a.id).catch(e => log(`wake ${a.id}: ${e.message}`));
      emit(a.delegator, a.id, 'resumed', `${a.id} resumed`);
      return { resumed: a.id };
    }
    if (!A.frozen(a)) { // gave way (or reworked while parked): back to the front of the queue, to resume where it was
      const why = a.unpark || A.UNPAUSED;
      unpark(a, why);
      emit(a.delegator, a.id, 'resumed', why === A.UNPAUSED ? `${a.id} resumed (queued to unpark)` : `${a.id} resumed`);
      await releaseHeldWork(a.id);
      await startQueued(a.delegator);
      return { resumed: a.id };
    }
    await host.unpauseWorker(a.slot, a.id);
    agents.unpause(a.id);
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
    const result = () => ({ agent: a.id, state: mustAgent(a.id).state, found, did: did.length ? did : ['nothing wrong'] });
    if (A.starting(a)) {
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
    if ((!A.midTask(a) && !(A.reportedRunning(a) && mail.unread(db, a.id))) || !a.slot) {
      found.push(`${A.shown(a)}: no running worker to check`);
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
    const beforeCapture = agentRow(a.id);
    const screen = await host.tmuxCapture?.(a.slot, a.id, 25).catch(() => '') || '';
    if (a.vendor === 'local' && a.session_id && host.transcriptSources) {
      const file = localTranscript(a);
      if (file) {
        let last = null;
        try { const lines = readFileSync(file, 'utf8').trim().split('\n'); last = JSON.parse(lines.at(-1)); } catch {}
        const msg = last?.type === 'message' ? last.message : null;
        const errorText = msg?.role === 'assistant'
          ? [msg.stopReason, msg.error?.message, msg.error, ...(Array.isArray(msg.content) ? msg.content.filter(c => c?.type === 'text').map(c => c.text) : [])].join(' ')
          : '';
        if (msg?.role === 'assistant' && msg.stopReason === 'error' && /retry failed|provider|model|status(?:\s+code)?\s*4\d\d/i.test(errorText)) {
          found.push('pi turn ended on a model error');
          await restart({ agent: a.id, resumeSession: true });
          did.push(`restarted with its session: now ${agentRow(a.id).state}`);
          return result();
        }
      }
    }
    if (!screen && watched(a)?.cause === 'prompt on screen') {
      found.push('could not read the screen');
      return result();
    }
    const view = readScreen(a.vendor, screen);
    if (view.dismiss) {
      found.push(`${view.dismiss} on screen`);
      const woke = await recoverNotice(a, view.dismiss);
      did.push(`dismissed it with Escape${woke ? ' and woke the worker with pending mail' : ''}`);
      return result();
    }
    if (view.prompt === 'limit' && a.billing !== 'api') {
      found.push(await quotaStop(a, view, Date.now()));
      did.push(['review', 'verify'].includes(a.role) ? 'stopped the reviewer and requested a replacement' : 'parked for the balancer');
      return result();
    }
    if (view.apiError) {
      found.push('API error on screen');
      if (A.blocked(a)) refreshAgent(a, 'work');
      if (!agentRow(a.id).idle) update(a.id, { idle: 1 });
      await sendMail('hauptling', a.id, API_ERROR_TEXT);
      did.push('mailed to continue after the failed model call');
      kvDel(db, `stall:${a.id}`);
      kvDel(db, `watch:${a.id}`);
      kvDel(db, `api-error:${a.id}`);
      return result();
    }
    if (a.billing !== 'api' && signedOut(a.vendor, screen)) {
      found.push(`signed out of ${a.vendor}`);
      did.push(`still blocked on sign-in: sign in again on ${signinOf(a.slot, a.vendor)}`);
      return result();
    }
    if (view.prompt) {
      found.push(`${view.what} on screen`);
      did.push(`still blocked on ${view.what}: \`hauptling attach ${a.id}\` to answer it`);
      return result();
    }
    if (beforeCapture && agentRow(a.id)?.updated_at === beforeCapture.updated_at && await wakeFromScreen(beforeCapture, view)) {
      did.push('woke the worker with pending mail');
      return result();
    }
    if (view.background) found.push('background work running');
    const open = db.prepare('SELECT 1 FROM asks WHERE agent = ? AND answered_at IS NULL').get(a.id);
    if (open || asking(a.id)) found.push('waiting for your answer to its question');
    else if (A.blocked(a)) {
      refreshAgent(a, 'work'); // its quiet clock starts again
      did.push('back to working: no prompt on screen and no open question');
    }
    kvDel(db, `stall:${a.id}`);
    kvDel(db, `watch:${a.id}`); // the next reconcile pass clears its [stuck] causes
    return result();
  }
  /** Agents on this host with open stuck causes (`hauptling doctor`). */
  const stuckList = () => db.prepare(`SELECT * FROM agents WHERE stuck IS NOT NULL AND NOT ${A.sql.ended()} ORDER BY id`).all()
    .map(r => ({ id: r.id, state: A.shown(r), vendor: r.vendor, stuck: JSON.parse(r.stuck) })).filter(r => r.stuck.length);

  /** `fresh`: a context rotation, so the vendor session is not resumed and the brief asks for the progress note. */
  const restart = ({ agent, fresh = false, reason, resumeSession = false }) => lifecycle(agent, async a => {
    noScriptMap(a, 'restarted');
    await holdMerge(a.id, 'restart');
    if (A.parked(a) || (A.held(a) && (!A.pausedQueued(a) || a.unpark))) {
      // No container: unpark it (front of the queue, any free slot); its saved session resumes (mid-task if it gave way).
      unpark(a, a.unpark === A.UNPAUSED || (A.gaveWay(a) && !a.unpark) ? A.UNPAUSED : 'restart');
      await startQueued(a.delegator);
      if (A.paused(a)) await releaseHeldWork(a.id);
      return { restarted: a.id, state: A.shown(agentRow(a.id)) };
    }
    if (A.spawning(a) && a.host === 'hub') {
      if (launching.has(a.id)) throw new Error(`${a.id} is starting: ${a.step || 'no step yet'} for ${Math.round((Date.now() - Date.parse(a.step_at || a.updated_at)) / 1000)} s; wait, or kill it`);
      const r = await resumeStart(a);
      await r.run;
      return { restarted: a.id, state: A.shown(agentRow(a.id)), ...(r.adopted ? { adopted: true } : {}) };
    }
    if (!A.restartable(a) || !a.dir) throw new Error(`${a.id} is ${A.shown(a)}; no worker to restart`);
    await readPlanSlots();
    // A plan worker restarted above the ceiling still needs a signed-in slot.
    const free = freeSlots(a.vendor, a.id).filter(s => a.billing === 'api' || planSlot(a.vendor, a.model, s));
    const slot = a.slot && free.includes(a.slot) ? a.slot : free[0];
    if (!slot) throw new Error(`No slot free for ${a.vendor}`);
    if (!A.engaged(a) && workerCount(a.id) >= maxWorkers()) throw new Error(`maxWorkers (${maxWorkers()}) workers are running; free one first`);
    kvDel(db, `nudged:${a.id}`);
    kvDel(db, `watch:${a.id}`);
    agents.restart(a.id, { slot, idle: 0, step: null, step_at: now(), step_error: null });
    let newClone = false;
    let attempted = false;
    try {
      // Work normally lives in a host bind mount, which survives container removal.
      const there = await clone.presence(a);
      if (there === 'other') throw new Error(`${a.dir} is not a git work tree`);
      if (there === 'missing') {
        a = await cloneWorker(a, { restart: true });
        newClone = true;
      }
      const options = await workerOptions({ ...a, slot }, { restart: true, newClone, fresh: Boolean(fresh) });
      if (a.slot !== slot) options.resumeArgv = undefined; // vendor sessions are stored in the original slot
      if (a.vendor === 'local') keepTranscript(a);
      if (fresh || !resumeSession) update(a.id, { session_id: null });
      attempted = true;
      const reused = a.slot === slot && await host.restartWorker(options);
      if (!reused) await host.startWorker(options);
    } catch (e) {
      if (!A.restarting(agentRow(a.id))) { // failed by the watchdog, or proven alive, meanwhile
        if (await ended(a.id)) log(`restart ${a.id}: ${e.message}`);
        throw e;
      }
      if (!attempted) {
        agents.restore(a.id, a, { slot: a.slot, idle: a.idle, session_id: a.session_id });
        if (!A.paused(a)) await releaseHeldWork(a.id);
      } else {
        refreshAgent(a, 'exit', 0);
        if (!agentRow(a.id).session_id) update(a.id, { session_id: a.session_id });
      }
      update(a.id, { step_error: shortError(e.message) });
      throw e;
    }
    if (!(await stillStarting({ ...a, slot }))) return { restarted: a.id, state: agentRow(a.id).state };
    update(a.id, { ...STARTED, base: a.base });
    refreshAgent(a, 'work', 0);
    emit(a.delegator, a.id, 'restarted', `${a.id} restarted${reason ? `: ${reason}` : ''}`);
    await releaseHeldWork(a.id);
    return { restarted: a.id };
  });

  const kill = ({ agent }) => lifecycle(agent, async a => {
    killing.add(a.id);
    try {
      await cleanup(a, 'killed');
      const waiting = db.prepare(`SELECT id FROM agents WHERE depends_on = ? AND ${A.sql.waiting()}`).get(a.id);
      emit(a.delegator, a.id, 'killed', `${a.id} killed${waiting ? `; ${waiting.id} still waits for spec tests (kill it too, or spawn a new test writer)` : ''}`);
      return { killed: a.id };
    } finally { killing.delete(a.id); }
  });

  /** Manual merge, for when auto-merge is off (or local repos): needs a passing gate test unless the gate is off or GitHub's own checks gate it. */
  /** `hauptling merge` (and the dashboard's Merge): skips the report checks. `auto`: the rules' merge, which runs them. */
  async function merge({ agent, auto = false }) {
    const a = mustAgent(agent);
    const r = await landing.advance(a.id, auto ? 'rule' : 'merge');
    if (r.step === 'held') return { held: a.id };
    if (r.failed) {
      const error = new Error(`Merge of ${a.id} failed: ${r.failed}`);
      if (r.prConflict) error.prConflict = { agent: a.id, base: a.base, pr: a.pr_number };
      throw error;
    }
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
  /** Worker silence is timed from the last contact or the current broker start, whichever is later. */
  const lastActive = (a) => Math.max(brokerStartedAt, Date.parse(a.seen_at) || 0, Date.parse(a.last_activity_at) || 0);
  /**
   * A working agent that stopped making progress: `blocked: <status>` and one notification now; the watcher's verdict
   * (kv `watch:<agent>`) is what the reconciler's screen checks report as `[stuck]` (src/reconcile.mjs `CHECKS`).
   */
  function stuckBlock(a, cause, f, status, body, title = `${a.id} may be stuck`) {
    kvSet(db, `watch:${a.id}`, JSON.stringify({ cause, ...f })); // cleared when it leaves blocked (hook, report, ask, restart, unstick, end)
    agents.block(a.id);
    setStatus(a.id, `blocked: ${status}`.slice(0, STATUS_MAX));
    toast(a.id, { title, body, choices: [], links: null, dashboard: `${publicUrl}/` });
    log(`stuck ${a.id}: ${status}`);
  }
  /** The watcher's open verdict on a blocked agent, for the reconciler (null once it moved on). */
  function watched(a) {
    if (!A.blocked(a)) return null;
    try { return JSON.parse(kvGet(db, `watch:${a.id}`) || 'null'); } catch { return null; }
  }
  /** A quota notice is authoritative for its whole plan pool until the reset, independent of status-line readings. */
  async function quotaStop(a, view, at) {
    const pool = poolOf(a.vendor, a.model);
    const window = pool ? `${pool}-quota` : 'quota';
    const previous = over(a.vendor, a.model, 100).map(r => Date.parse(r.resets_at)).filter(t => t > at);
    const reset = view.resetsAt || (previous.length ? new Date(Math.max(...previous)).toISOString() : null);
    const retry = reset || new Date(at + 15 * 60e3).toISOString();
    const when = reset ? `resets ${reset}` : `reset time unknown, retry after ${retry}`;
    const why = `${poolLabel(a.vendor, pool)} quota reached (${when})`;
    const stopped = await lifecycle(a.id, async () => {
      db.prepare(`INSERT INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES (?, ?, ?, 100, ?, ?)
        ON CONFLICT (slot, vendor, window) DO UPDATE SET used_pct = 100, resets_at = excluded.resets_at, at = excluded.at`)
        .run(a.slot, a.vendor, window, retry, new Date(at).toISOString());
      if (a.role === 'review' || a.role === 'verify') {
        await cleanup(a, 'killed', { quotaVendor: a.vendor });
        if (a.role === 'verify') await goalEngine.respawn(a, { quotaVendor: a.vendor });
        emit(a.delegator, a.id, 'parked', `${a.id} stopped: ${why}; another reviewer takes the round.`);
        return true;
      }
      const screen = await grabScreen(a);
      await saveParkedSession(a);
      if (!A.midTask(agentRow(a.id))) return false;
      await host.stopWorker(a.slot, a.id);
      const cur = agentRow(a.id);
      if (A.ended(cur)) return false;
      if (screen) kvSet(db, `screen:${a.id}`, screen);
      kvDel(db, `stall:${a.id}`);
      kvDel(db, `watch:${a.id}`);
      if (A.reportedRunning(cur)) {
        agents.park(a.id, { idle: 0 });
        setStatus(a.id, `parked: ${a.title}`.slice(0, STATUS_MAX));
        if (mail.unread(db, a.id)) unpark(agentRow(a.id), 'mail arrived');
      } else {
        const tier = models().vendors[a.vendor]?.models.find(m => m.id === a.model)?.tier;
        // The container is stopped, so no edits can race the check. An unreadable checkout stays with its model.
        const canMove = a.role === 'impl' && await Promise.all([clone.ahead(a), clone.dirty(a, { untracked: true })])
          .then(([ahead, dirty]) => ahead === 0 && !dirty, () => false);
        const auto = canMove ? JSON.stringify({ quota: true, tier, allowTier: true, effort: a.effort }) : null;
        agents.queue(a.id, { idle: 0, unpark: `${A.QUOTA_PARK}${why}`, auto });
        setStatus(a.id, `queued: ${why}`.slice(0, STATUS_MAX));
      }
      emit(a.delegator, a.id, 'parked', `${a.id} parked: ${why}.`, now(), { cause: 'usage-limit', pool, resets_at: reset, retry_at: retry });
      return true;
    });
    if (stopped) await startAll();
    return why;
  }
  /**
   * Every minute: a worker whose TUI exited is marked `exited` (no CLI at all: `failed`); each running worker's screen
   * is read once (PRD "No stuck agents, part 2"): a known prompt, a stall (no heartbeat, screen unchanged), a long
   * quiet spell, or idling without a report (after one nudge) blocks it with `[stuck]` and one notification.
   */
  async function watch(at = Date.now()) {
    await watchStarts(at).catch(e => log(`start watchdog: ${e.message}`));
    // Reported workers whose TUI has been quiet for `parkMinutes` give up their container (PRD "Parking").
    for (const a of db.prepare(`SELECT a.*, i.seen_at FROM agents a JOIN identities i ON i.identity = a.id WHERE ${A.sql.reportedRunning('a')} AND a.slot IS NOT NULL AND a.host = 'hub'`).all()) {
      try {
        if ((mail.unread(db, a.id) || unconfirmed(a.id)) && await host.tmuxAlive(a.slot, a.id)) {
          const screen = await host.tmuxCapture?.(a.slot, a.id, 25).catch(() => '') || '';
          const current = agentRow(a.id);
          if (A.reportedRunning(current) && current.updated_at === a.updated_at) {
            const view = readScreen(a.vendor, screen, at);
            if (view.dismiss) { await recoverNotice(current, view.dismiss); continue; }
            if (await wakeFromScreen(a, view)) continue;
          }
        }
        if (at - Date.parse(a.seen_at) >= parkMinutes * 60e3) await park(a.id);
      } catch (e) { log(`watch reported ${a.id}: ${e.message}`); }
    }
    // Blocked-and-parked workers waiting for a sign-in: unpark once the credential file changes (PRD "Blocked workers give up their place").
    if (host.signinStamp) {
      for (const a of db.prepare(`SELECT * FROM agents WHERE ${A.sql.parkedBlocked()} AND host = 'hub'`).all()) {
        try {
          const info = json(kvGet(db, `parked-block:${a.id}`), null);
          if (info?.kind !== 'login') continue;
          const slot = info.slot || a.slot;
          if (!slot) continue;
          const own = signinOf(slot, a.vendor);
          if (held.has(`${own}:${a.vendor}`) || cliSignin(own, a.vendor) || await host.signingIn?.(own, a.vendor)) continue;
          const stamp = await host.signinStamp(slot, a.vendor);
          if (stamp != null && stamp !== info.stamp) unpark(a, 'sign-in restored');
        } catch (e) { log(`watch parked ${a.id}: ${e.message}`); }
      }
    }
    for (const a of db.prepare(`SELECT a.*, i.seen_at FROM agents a JOIN identities i ON i.identity = a.id WHERE ${A.sql.midTask('a')} AND a.slot IS NOT NULL AND a.host = 'hub'`).all()) {
      const unchanged = () => {
        const current = agentRow(a.id);
        const seen = db.prepare('SELECT seen_at FROM identities WHERE identity = ?').get(a.id)?.seen_at;
        return !launching.has(a.id) && !changing.has(a.id) && !fixWaking.has(a.id) && !mailTyping.has(a.id) && current.state === a.state && current.updated_at === a.updated_at && seen === a.seen_at;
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
            const why = `stuck in ${A.shown(a)} with no ${a.vendor} CLI (${NO_CLI[cli]}) for ${Math.max(0, Math.floor((at - lastActive(a)) / 60e3))} min`;
            agents.fail(a.id, { report: why, step: null, step_error: why, idle: 0 });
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
          agents.exit(a.id, { idle: 0 });
          setStatus(a.id, `exited: ${a.title}`.slice(0, STATUS_MAX));
          emit(a.delegator, a.id, 'exited', `${a.id} TUI exited${tail ? `: ${tail}` : ''}. \`hauptling attach ${a.id}\` to look, \`hauptling kill ${a.id}\` to free its slot.`, now(), { cause: 'exited', error: tail.slice(0, 300) });
          if (a.role === 'rebaser') {
            const impl = agentRow(a.depends_on);
            if (impl && A.reported(impl) && !activeRebaser(impl.id)) await wakeImplAfterRebaser(impl, a.id, `Rebaser ${a.id} exited without reporting`).catch(e => log(`rebaser fallback ${impl.id}: ${e.message}`));
          }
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
        const view = readScreen(a.vendor, screen, at);
        if (view.dismiss) { await recoverNotice(a, view.dismiss); continue; }
        if (await wakeFromScreen(a, view) || !unchanged()) continue;
        const quiet = at - lastActive(a);
        if (a.vendor === 'local' && a.session_id && host.transcriptSources) {
          const file = localTranscript(a);
          if (file) {
            let last = null;
            try { last = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)); } catch {}
            const msg = last?.type === 'message' ? last.message : null;
            const errorText = msg?.role === 'assistant'
              ? [msg.stopReason, msg.error?.message, msg.error, ...(Array.isArray(msg.content) ? msg.content.filter(c => c?.type === 'text').map(c => c.text) : [])].join(' ')
              : '';
            if (msg?.role === 'assistant' && msg.stopReason === 'error' && /retry failed|provider|model|status(?:\s+code)?\s*4\d\d/i.test(errorText)) {
              if (!kvGet(db, `pi-error:${a.id}:${a.session_id}`)) {
                kvSet(db, `pi-error:${a.id}:${a.session_id}`, a.seen_at);
                const min = (ms) => Math.max(0, Math.floor(ms / 60e3));
                stuckBlock(a, 'pi model error', { what: 'pi turn ended on a model error', todo: `\`hauptling unstick ${a.id}\` restarts with its session`, since: lastActive(a), minutes: min(quiet) },
                  'pi turn ended on a model error', `The local model ended its turn with an error. Restarting ${a.id} with its pi session.`);
                await restart({ agent: a.id, resumeSession: true });
              }
              continue;
            }
          }
        }
        if (view.prompt === 'limit' && quiet >= QUIET_BUDGETS.prompt * 60e3 && a.billing !== 'api') {
          await quotaStop(a, view, at);
          continue;
        }
        if (!A.working(a)) {
          if (screen && !view.prompt && !(a.billing !== 'api' && signedOut(a.vendor, screen)) && watched(a)?.cause === 'prompt on screen' && kvGet(db, `stuck-rule:${a.id}`)) {
            kvDel(db, `watch:${a.id}`);
            kvDel(db, `stall:${a.id}`);
            refreshAgent(a, 'work');
          }
          continue;
        }
        const min = (ms) => Math.max(0, Math.floor(ms / 60e3));
        const look = `\`hauptling unstick ${a.id}\` checks and repairs it; \`hauptling attach ${a.id}\` to look`;
        const once = () => { if (kvGet(db, `stall:${a.id}`) === a.seen_at) return false; kvSet(db, `stall:${a.id}`, a.seen_at); return true; };
        if (view.apiError && !shot.changed && quiet >= QUIET_BUDGETS.prompt * 60e3) {
          if (kvGet(db, `api-error:${a.id}`) !== a.seen_at) {
            kvSet(db, `api-error:${a.id}`, a.seen_at);
            if (!a.idle) update(a.id, { idle: 1 });
            await sendMail('hauptling', a.id, API_ERROR_TEXT);
            log(`watch ${a.id}: API error on screen; mailed to continue`);
            continue;
          }
        }
        if (view.prompt && !shot.changed && quiet >= QUIET_BUDGETS.prompt * 60e3) {
          // A prompt waits for you: named, never answered for the worker.
          if (once()) {
            screenLabel(a, screen);
            const park = PARKABLE_PROMPTS.has(view.prompt) ? { kind: view.prompt, label: view.what } : undefined;
            stuckBlock(a, 'prompt on screen', { what: `${view.what} on screen`, todo: `\`hauptling attach ${a.id}\` to answer it (nothing is answered for it)`, since: lastActive(a), minutes: QUIET_BUDGETS.prompt, ...(park ? { park } : {}) },
              view.what, `${view.what} on screen for ${min(quiet)} min. Run: hauptling attach ${a.id} to answer it`);
          }
          continue;
        }
        // No pattern reads this still, quiet screen: the decision model's `screen-state`, once per screen; a calibrated
        // answer is handled as a pattern would be (a prompt blocks it; waiting at its input box makes it idle).
        if (!view.prompt && !view.apiError && !a.idle && !shot.changed && quiet >= QUIET_BUDGETS.prompt * 60e3) {
          const s = await screenState(a, screen);
          if (!unchanged()) continue;
          if (s === 'prompt') {
            if (once()) {
              stuckBlock(a, 'prompt on screen', { what: 'a prompt on screen (decision model)', todo: `\`hauptling attach ${a.id}\` to answer it (nothing is answered for it)`, since: lastActive(a), minutes: QUIET_BUDGETS.prompt, park: { kind: 'permission', label: 'permission prompt' } },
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
          if (tests.open({ agent: a.id, purposes: ['agent'] }).length) continue;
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
  const reviewTurns = () => cfg().reviewTurns;
  const reviewGrace = () => cfg().reviewGrace;
  const reviewContextK = () => cfg().reviewContextK;
  /** The context a reviewer's current session holds now, in tokens, from its latest usage reading; null when unknown. */
  function liveContext(r) {
    const u = json(r.usage, null);
    if (!u || (u.session?.id && u.session.id !== r.session_id)) return null;
    if (u.context_tokens != null) return u.context_tokens;
    return u.context_pct != null && u.context_window > 0 ? (u.context_pct / 100) * u.context_window : null;
  }
  /**
   * Budgets of a PR or final reviewer whose verdict is due: once per round each, it is mailed to give its verdict now
   * after `reviewTurns` turns of this round (its live transcript; PRD "Fewer, smaller turns" item 3), and when its
   * context passes `reviewContextK` (PRD "Lean review rounds"). kv `review-turns:<reviewer>` =
   * {round, since, mailed, context}; requestReview starts each round's.
   */
  async function replaceReviewer(r, round, reason) {
    const impl = agentRow(r.depends_on);
    if (!impl || changing.has(r.id)) return;
    changing.add(r.id);
    try {
      const key = `review-replaced:${impl.id}`;
      let stuck = false;
      if (json(kvGet(db, key), {}).round === round) { // the successor ran over too: the delegator decides
        update(impl.id, { review_state: 'stuck', review_fixes: 0 });
        stuck = true;
        setStatus(impl.id, `blocked: review ${r.id} ran past its budget`.slice(0, STATUS_MAX));
        emit(impl.delegator, impl.id, 'review-stuck', `${impl.id} stuck: review: ${r.id}, the replacement reviewer, ${reason}. Not merging. Reply to ${impl.id} with what to do (it reports again and is reviewed again), \`hauptling merge ${impl.id}\` to merge it as it is, or kill it.`, now(), { reviewer: r.id, round, reason });
      } else kvSet(db, key, JSON.stringify({ round: round + 1, old: r.id, reason, announced: false })); // the successor's round: requestReview counts one on
      try { await cleanup(agentRow(r.id) || r, 'killed', { quotaVendor: r.vendor }); } catch (e) {
        log(`replace reviewer ${r.id}: ${e.message}`);
        if (stuck) update(impl.id, { review_state: 'reviewing' }); // the reviewer is still attached: the next poll tries again
      }
    } finally { changing.delete(r.id); }
  }
  async function reviewBudgets() {
    for (const r of db.prepare(`SELECT * FROM agents WHERE role IN ('review', 'verify') AND (${A.sql.working()} OR ${A.sql.midTask()} OR ${A.sql.parkedBlocked()}) AND host = 'hub' AND session_id IS NOT NULL`).all()) {
      let round = 1, due;
      if (r.role === 'review') { const a = agentRow(r.depends_on); due = a?.reviewer === r.id && a.review_state === 'reviewing'; round = a?.review_round || 1; }
      else due = goalEngine.verifierDue(r);
      if (!due || kvGet(db, `review-fresh:${r.id}`)) continue;
      const key = `review-turns:${r.id}`;
      let st = json(kvGet(db, key), {});
      if (st.round !== round) { st = { round, since: round === 1 ? null : now() }; kvSet(db, key, JSON.stringify(st)); }
      const what = r.role === 'review' ? 'review round' : 'final review';
      const of = r.role === 'review' ? `review round ${round} of ${r.depends_on}` : `the final review of ${r.delegator}`;
      const how = r.role === 'review' ? '`hauptling review approve --summary "…"` or `hauptling review changes --file .hauptling/findings.json --summary "…"`' : '`hauptling goal verdict --file .hauptling/verdict.json`';
      const tell = async (flag, mailText, eventText, data) => {
        st = { ...st, [flag]: true };
        if (st.base == null && turns != null) st.base = turns;
        if (!st.mailedAt) st.mailedAt = now();
        kvSet(db, key, JSON.stringify(st));
        await sendMail('hauptling', r.id, `${mailText} Give your verdict now with what you have: ${how}.`);
        emit(r.delegator, r.depends_on || r.id, 'review-turns', `${r.id} ${eventText}: told to give its verdict now`, now(), { reviewer: r.id, round, ...data });
      };
      // Past its budget mail and gone blocked/parked, or `reviewGrace` turns later still without a verdict: replaced.
      const file = host.transcriptSources ? improve.liveTranscriptFile({ sources: host.transcriptSources({ slot: r.slot, vendor: r.vendor, id: r.id }), vendor: r.vendor, sessionId: r.session_id }) : null;
      const turns = file ? improve.turnCount(file, { since: st.since }) : null;
      if (r.role === 'review' && (st.mailed || st.context)) {
        if (!A.working(r)) { await replaceReviewer(r, round, 'went blocked after the budget mail'); continue; }
        const grace = reviewGrace();
        if (st.base == null && st.turns != null) st.base = st.turns; // a turn mail from before `base` existed
        if (!st.mailedAt) { st.mailedAt = now(); kvSet(db, key, JSON.stringify(st)); }
        if (st.base != null && turns != null && turns >= st.base + grace) { await replaceReviewer(r, round, `no verdict ${grace} turns after the budget mail`); continue; }
        // No turn count to go by (no transcript yet, or a vendor without one): the grace is 2 minutes a turn.
        if ((st.base == null || turns == null) && Date.now() - Date.parse(st.mailedAt) >= grace * 120e3) { await replaceReviewer(r, round, `no verdict ${grace * 2} minutes after the budget mail`); continue; }
      }
      if (!A.working(r)) continue;
      const tokens = liveContext(r);
      const limit = reviewContextK();
      if (!st.context && tokens != null && tokens >= limit * 1000) {
        const k = Math.round(tokens / 1000);
        await tell('context', `Context budget: ${k}k tokens of context on this ${what} (budget ${limit}k).`, `reached ${k}k tokens of context on ${of} (budget ${limit}k)`, { context: Math.round(tokens), budget_k: limit });
      }
      if (st.mailed || !host.transcriptSources) continue;
      const budget = reviewTurns();
      if (turns == null || turns < budget) continue;
      st.turns = turns;
      await tell('mailed', `Turn budget: ${turns} turns on this ${what} (budget ${budget}).`, `used ${turns} turns on ${of} (budget ${budget})`, { turns, budget });
    }
  }
  async function poll() {
    await watch();
    await refreshUsage({ force: true }).catch(e => log(`usage: ${e.message}`));
    // A usage window may have reset: queued spawns that were waiting for it can start.
    endHeadroomStretch();
    await checkUnusedHeadroom();
    // A rotation pending across a broker restart: its watcher starts again.
    if (db.prepare("SELECT 1 FROM kv WHERE key LIKE 'rotate:%'").get()) rotateSoon();
    for (const { key } of db.prepare("SELECT key FROM kv WHERE key LIKE 'rotate-worker:%'").all()) await rotateWorker(key.slice('rotate-worker:'.length)).catch(e => log(`context rotation: ${e.message}`));
    for (const { key } of db.prepare("SELECT key FROM kv WHERE key LIKE 'review-fresh:%'").all()) await startFreshRound(key.slice('review-fresh:'.length)).catch(e => log(`review round: ${e.message}`));
    // The reconciler also starts every queue (PRD "Standing checks").
    await reconcile().catch(e => log(`reconcile: ${e.message}`));
    try { reportMergeLabels(); } catch (e) { log(`report check labels: ${e.message}`); }
    try { calibrateNightly(); } catch (e) { log(`decision calibration: ${e.message}`); }
    await tests.watch().catch(e => log(`test watchdog: ${e.message}`));
    tests.sync();
    goalEngine.tick();
    await reviewBudgets().catch(e => log(`review budgets: ${e.message}`));
    await localWatch().catch(e => log(`local workers: ${e.message}`));
    for (const a of db.prepare(`SELECT * FROM agents WHERE (${A.sql.reported()} OR ${A.sql.midTask()} OR ${A.sql.queued()} OR ${A.sql.spawning()}) AND pr_number IS NOT NULL AND host = 'hub'`).all()) {
      if (!A.reported(a) && !A.working(a) && !peerWoken(a.id)) continue;
      try {
        const slug = githubSlug(a.repo);
        const pr = await github.prView(slug, a.pr_number);
        if (changing.has(a.id) || A.shown(agentRow(a.id)) !== A.shown(a)) continue;
        if (pr.state === 'MERGED' || pr.state === 'CLOSED') {
          const state = pr.state.toLowerCase();
          await lifecycle(a.id, async current => {
            const note = state === 'merged' ? unreadNote(current) : null;
            const resolvedBy = state === 'merged' ? conflictResolvedBy(a.id) : null;
            if (state === 'merged') mainRun(current, pr.mergeCommit?.oid).catch(e => log(`main run ${current.id}: ${e.message}`));
            await cleanup(current, state, { resumeQueue: false });
            const message = state === 'merged' ? `merged: ${a.pr_url}${resolvedBy ? ` (conflict resolved by ${resolvedBy})` : ''}` : 'PR closed without merge';
            emit(a.delegator, a.id, state, `${a.id} ${message}`, now(), { ...(resolvedBy ? { resolvedBy } : {}) });
            if (state === 'merged') noteReviewStuckMerged(current);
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
    tests.pump().catch(e => log(`test pump: ${e.message}`)); // also rechecks a GPU job held for VRAM
  }

  // ---------- delegator lifecycle ----------
  /** `host`: bind its agents to a host (`hub` or a satellite); unset or `auto` places each agent automatically. */
  /** A review order and fix-round cap as given (CLI, dashboard, /h), checked. */
  function checkReview({ reviewOrder, fixRounds }) {
    if (reviewOrder != null && !REVIEW_ORDERS.includes(reviewOrder)) throw new Error(`Review order must be ${REVIEW_ORDERS.join(', ')}`);
    if (fixRounds != null && !(Number.isInteger(Number(fixRounds)) && Number(fixRounds) >= 0 && Number(fixRounds) <= 20)) throw new Error('Fix rounds must be a whole number from 0 to 20');
  }

  function delegatorStart({ cli, repo, max = 'auto', gate = true, automerge = true, review = false, reviewOrder = 'after-gate', fixRounds = 3, rules = true, host: bind, tmux }) {
    const h = checkHost(bind, repo);
    checkReview({ reviewOrder, fixRounds });
    const id = `d_${hex(3)}`;
    const autoMax = max === 'auto' || max == null;
    const fixedMax = autoMax ? 3 : Number(max);
    if (!Number.isInteger(fixedMax) || fixedMax < 1) throw new Error('Max agents must be a positive whole number or auto');
    db.prepare('INSERT INTO delegators (id, cli, repo, max_agents, auto_max_agents, gate, automerge, created_at, host, review, review_order, fix_rounds, rules) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, cli || null, repo || null, fixedMax, autoMax ? 1 : 0, gate ? 1 : 0, automerge ? 1 : 0, now(), h, review ? 1 : 0, reviewOrder, Number(fixRounds), rules ? 1 : 0);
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
  async function delegatorSet({ delegator, gate, automerge, nudge, review, reviewOrder, fixRounds, rules, host: bind, max }) {
    const d = delegatorId(delegator);
    checkReview({ reviewOrder, fixRounds });
    if (max != null) {
      const autoMax = max === 'auto';
      const fixedMax = autoMax ? 3 : Number(max);
      if (!Number.isInteger(fixedMax) || fixedMax < 1) throw new Error('Max agents must be a positive whole number or auto');
      db.prepare('UPDATE delegators SET max_agents = ?, auto_max_agents = ? WHERE id = ?').run(fixedMax, autoMax ? 1 : 0, d);
    }
    if (rules != null) db.prepare('UPDATE delegators SET rules = ? WHERE id = ?').run(rules ? 1 : 0, d);
    if (review != null) db.prepare('UPDATE delegators SET review = ? WHERE id = ?').run(review ? 1 : 0, d);
    if (reviewOrder != null) db.prepare('UPDATE delegators SET review_order = ? WHERE id = ?').run(reviewOrder, d);
    if (fixRounds != null) db.prepare('UPDATE delegators SET fix_rounds = ? WHERE id = ?').run(Number(fixRounds), d);
    if (bind != null) db.prepare('UPDATE delegators SET host = ? WHERE id = ?').run(checkHost(bind, delegatorRow(d).repo), d);
    if (gate != null) db.prepare('UPDATE delegators SET gate = ? WHERE id = ?').run(gate ? 1 : 0, d);
    if (automerge != null) db.prepare('UPDATE delegators SET automerge = ? WHERE id = ?').run(automerge ? 1 : 0, d);
    if (nudge != null) db.prepare('UPDATE delegators SET nudge = ? WHERE id = ?').run(nudge ? 1 : 0, d);
    if (gate === false) {
      for (const id of tests.gating(d)) {
        tests.cancelFor(id, 'merge gate turned off', { purposes: ['gate', 'rerun', 'base-check'] });
        if (agentRow(id).gate === 'tests') update(id, { gate: 'off' }); // pushToMain stays push: it pushes to base
        await landing.advance(id, 'gate-off').catch(e => emit(d, id, 'gate-error', `${id}: ${e.message}`));
      }
    }
    const row = delegatorRow(d);
    if (hub && (gate != null || automerge != null || nudge != null)) {
      // Satellites running its agents keep their own copy of the merge settings.
      for (const { host: h } of db.prepare(`SELECT DISTINCT host FROM agents WHERE delegator = ? AND host != 'hub' AND (${A.sql.engaged()} OR ${A.sql.queued()})`).all(d)) {
        hub.command(h, 'delegator', { delegator: { id: d, gate: Boolean(row.gate), automerge: Boolean(row.automerge), nudge: Boolean(row.nudge) } });
      }
    }
    if (bind != null) placeSoon();
    if (review === false) {
      // Turned off: reports held only by their review go on to merge.
      for (const a of db.prepare(`SELECT * FROM agents WHERE delegator = ? AND host = 'hub' AND ${A.sql.reported()} AND review IS NULL AND review_state IN ('reviewing', 'changes', 'stuck') AND review_sha = sha`).all(d)) {
        if (reviewOf(a)) continue;
        if (!awaitingMerge(a) || heldMerge(a.id)) continue;
        update(a.id, { review_state: null });
        await landing.advance(a.id, 'review-off').catch(e => emit(d, a.id, 'gate-error', `${a.id}: ${e.message}`));
      }
    }
    return { delegator: d, gate: Boolean(row.gate), automerge: Boolean(row.automerge), nudge: Boolean(row.nudge), review: Boolean(row.review), reviewOrder: row.review_order, fixRounds: row.fix_rounds, rules: row.rules !== 0, ...(row.host ? { host: row.host } : {}) };
  }

  /** Marks a delegator ended, so commands without --delegator stop considering it. Refused while it has live agents. */
  function delegatorEnd({ delegator }) {
    const d = delegatorId(delegator);
    // Running or still to start; failed/exited ones need no delegator.
    const live = db.prepare(`SELECT id FROM agents WHERE delegator = ? AND ${A.sql.live()}`).all(d).map(r => r.id);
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
    sized('handoff', text);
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
      ...group('Working', rows.filter(a => A.working(a) || A.starting(a))),
      ...group('Blocked', rows.filter(a => A.blocked(a)), a => (a.report_status === 'question' ? ': asked you a question' : '')),
      ...group('Reported, not merged', rows.filter(a => A.reported(a) && a.role === 'impl'), a => (a.gate === 'partial' ? ': partial' : a.protected ? ': held (protected)' : a.pr_url ? `: ${a.pr_url}` : '')),
      ...group('Queued or waiting', rows.filter(a => A.unstarted(a))),
      ...group('Paused', rows.filter(a => A.paused(a))),
      ...group('Failed or exited', rows.filter(a => A.failed(a) || A.exited(a))),
    ];
    const merged = rows.filter(a => A.merged(a) && a.role === 'impl');
    if (merged.length) lines.push(`- Merged: ${merged.length} (latest: ${merged.slice(-5).map(a => a.title).join('; ')})`);
    for (const p of db.prepare("SELECT * FROM plans WHERE delegator = ? AND state = 'active'").all(d)) {
      const tasks = planTasks(p);
      const done = tasks.filter(t => A.merged(taskAgent(p.id, t.name))).length;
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
    return { delegator: { ...row, effective_max_agents: maxAgentsOf(row) }, agents: agentList({ delegator: d }), pendingEvents: pending, state: stateSummary(d) };
  }

  /** The answer page's view of a question, if the nonce matches. */
  function askForPage(id, nonce) {
    const q = db.prepare('SELECT * FROM asks WHERE id = ?').get(Number(id));
    if (!q || !q.nonce || q.nonce !== nonce) return null;
    return { id: q.id, agent: q.agent, question: q.question, choices: JSON.parse(q.choices), answer: q.answer };
  }


  // ---------- hub ↔ satellite (PRD "Part 2") ----------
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
    const needsLaunch = name === 'restart'
      || (name === 'unpause' && A.paused(a) && !A.frozen(a) && !A.pausedReported(a) && !A.pausedBlocked(a));
    if (needsLaunch && !hostAcceptsWork(a.host) && hub.isPaused(a.host)) {
      throw new Error(`${a.host} is paused: cannot ${name === 'restart' ? 'restart' : 'unpark'} ${a.id} while ${a.host} is paused`);
    }
    const r = await remote(a, HOST_CMDS[name], { agent: a.id });
    if (name === 'kill' && r?.queued && !A.ended(agentRow(a.id))) {
      // Frees the delegator's place now; the satellite stops the worker when it is back.
      agents.kill(a.id, { idle: 0 });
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
      const { status, ...raw } = json();
      const fields = A.mirrorDelta(agentRow(a.id) || a, raw);
      // The hub ended it: a satellite's late delta changes neither its lifecycle nor its pause or container.
      if (A.ended(a)) for (const k of PLACE_FIELDS) delete fields[k];
      const cols = Object.keys(fields).filter(k => MIRROR_FIELDS.includes(k));
      if (cols.length) agents.mirror(a.id, Object.fromEntries(cols.map(k => [k, fields[k] ?? null])));
      if (typeof status === 'string' && status) mail.setStatus(db, a.id, status.slice(0, STATUS_MAX));
      const cur = agentRow(a.id);
      if (!A.frozen(cur)) yielding.delete(a.id);
      // A place freed up, or a paused worker now holds one a queued agent may need.
      if (PLACE_FIELDS.some(k => k in fields) && (!A.active(cur) || A.paused(cur))) placeSoon();
      bus.emit('agents');
      return;
    }
    if (kind === 'test') {
      tests.mirror(name, a.id, json());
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
      const impl = db.prepare(`SELECT id FROM agents WHERE depends_on = ? AND ${A.sql.waiting()}`).get(a.id);
      if (impl) { const tw = agentRow(a.id); agents.queue(impl.id, { start_from: tw.branch, base: tw.base }); placeSoon(); }
    }
  }

  /** On the hub: a command's answer. A spawn the satellite refused fails the agent here. */
  function commandDone(name, c, r) {
    if (c.type === 'park' && !(r?.ok && r.result?.parked)) yielding.delete(c.agent);
    if (c.type !== 'spawn' || r?.ok) return;
    const a = agentRow(c.agent?.id);
    if (!a || a.host !== name || !A.spawning(a)) return;
    agents.fail(a.id, { report: `spawn on ${name} failed: ${r?.error}`.slice(0, 600) });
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
      case 'test-run': return tests.runNow({ id: c.test });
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
      agents.create({ id: x.id, delegator: d.id, vendor: x.vendor, model: x.model, repo: x.repo, base: x.base || '', branch: x.branch, brief: x.brief, title: x.title, test_writer: x.test_writer,
        role: x.role || 'impl', depends_on: x.depends_on, start_from: x.start_from, effort: x.effort, gpu: x.gpu, priority: nextPriority(d.id) });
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
    answer, reply, spawn, wait, agents: agentList, poll,
    'backlog.add': ({ delegator, brief, options = {} }) => {
      if (!delegator || !db.prepare('SELECT 1 FROM delegators WHERE id = ?').get(delegator)) throw new Error('--delegator must name an existing delegator');
      if (!brief?.trim()) throw new Error('--brief FILE must not be empty');
      const r = db.prepare('INSERT INTO backlog (delegator, brief, options, created_at) VALUES (?, ?, ?, ?)').run(delegator, brief, JSON.stringify(options), now());
      return { id: Number(r.lastInsertRowid) };
    },
    'backlog.list': () => db.prepare('SELECT id, delegator, brief, options, created_at FROM backlog ORDER BY created_at, id').all().map(r => ({ ...r, options: json(r.options, {}) })),
    'backlog.rm': ({ id }) => {
      const r = db.prepare('DELETE FROM backlog WHERE id = ?').run(Number(id));
      if (!r.changes) throw new Error(`No backlog item ${id}`);
      return { id: Number(id) };
    },
    pause: onItsHost('pause', pause), unpause: onItsHost('unpause', unpause), restart: onItsHost('restart', restart), unstick: onItsHost('unstick', unstick), 'stuck.list': () => stuckList(), kill: onItsHost('kill', kill), merge: onItsHost('merge', merge),
    'queue.list': queueList, 'queue.move': queueMove,
    'start.now': startNow, 'wait.reset': waitReset,
    'agent.get': ({ agent }) => { const { token: _t, ...r } = mustAgent(agent); return r; },
    // What the CLI was given → the agent's id now; `renamed`: it was an old one.
    'agent.resolve': ({ agent }) => {
      const { id } = mustAgent(agent);
      const renamed = db.prepare('SELECT old FROM aliases WHERE new = ?').all(id).some(r => r.old === agent || (/^[0-9a-f]{5,}$/.test(agent) && r.old.endsWith(agent)));
      return { id, renamed };
    },
    'attach': ({ agent }) => {
      const a = mustAgent(agent);
      if (A.gaveWay(a) && !a.unpark) throw new Error(`${a.id} is paused and parked: its container was removed to free its slot. \`hauptling unpause ${a.id}\` brings it back with its session.`);
      if (A.parkedBlocked(a)) {
        const info = json(kvGet(db, `parked-block:${a.id}`), {});
        throw new Error(`${a.id} is parked (${info.label || 'blocked'}): its container was removed to free its slot. Reply, sign in, or \`hauptling restart ${a.id}\` brings it back with its session.`);
      }
      if (A.parked(a) || (A.inQueue(a) && a.unpark) || (A.held(a) && (!A.pausedQueued(a) || a.unpark))) {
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
    }, 'delegator.set': delegatorSet, 'delegator.list': () => db.prepare('SELECT * FROM delegators ORDER BY created_at DESC').all().map(d => ({ ...d, effective_max_agents: maxAgentsOf(d) })),
    handoff, resume,
    'mail.send': ({ from, to, text }, who) => sendMail(who.role === 'agent' ? who.agent : from, to, text, { worker: who.role === 'agent' }),
    'mail.check': ({ identity }, who) => mail.take(db, who.role === 'agent' ? who.agent : identity),
    'mail.status': ({ identity, text }, who) => setStatus(who.role === 'agent' ? who.agent : identity, text),
    'mail.peers': ({ all }) => mail.peers(db, all),
    'mail.prune': ({ hours = 12, force = false }) => mail.prune(db, Number(hours), Date.now(), force),
    'repo.check': ({ repo, base, timeout }) => {
      if (!host.testRepoCheck) throw new Error('repo check needs the broker’s container runner');
      if (typeof repo !== 'string' || (!githubSlug(repo) && !isAbsolute(repo))) throw new Error('repo check needs a GitHub owner/name or an absolute local path');
      if (base != null && (typeof base !== 'string' || !base)) throw new Error('repo check --base needs a branch or tag');
      return tests.request({ requester: 'user', purpose: REPO_CHECK, repo, branch: base, sha: 'HEAD', timeout_s: repoCheckTimeout(timeout) });
    },
    'repo.check.status': ({ id, proceed }) => {
      const job = tests.get({ id });
      if (job.purpose !== REPO_CHECK) throw new Error(`Test ${id} is not a repo check`);
      const preflight = job.state !== 'queued' ? host.testRepoCheck?.(job, Boolean(proceed && job.state === 'running')) : null;
      return { preflight, report: job.report };
    },
    'test.request': async (a, who) => {
      if (who.role === 'agent') return agentTestRequest(who, a);
      if (a.host) throw new Error('--host is for workers (the merge gate runs host tests itself)');
      if (!a.gpu) return tests.request({ requester: 'user', ...a });
      await tests.checkGpu(null);
      return tests.gpuRequest({ requester: 'user', ...a }, null);
    },
    'test.wait': tests.wait, 'test.get': tests.get, 'test.run': tests.runNow, 'test.times': tests.times,
    'test.claim': tests.claim, 'test.report': tests.report, 'test.heartbeat': tests.heartbeat,
    'usage.report': (a, who) => usageReport(who, a),
    'flow.beat': (a, who) => flowBeat(who, a), 'flow.done': (a, who) => flowDone(who, a),
    'local.restart': ({ endpoint }) => restartLocalEndpoint(endpoint),
    'flow.decide': (a, who) => decide(local, a, { agent: flowWorker(who).id }),
    'decision.ask': (a, who) => brokerAsk(local, a, { agent: who.role === 'agent' ? agentRow(who.agent).id : null }),
    'review.submit': (a, who) => { if (who.role !== 'agent') throw new Error('review approve|changes is for reviewer workers'); return reviewSubmit(who, a); },
    'review.show': (a, who) => reviewShow(a, who),
    'review.facts': (a, who) => reviewFactsGet(who, a),
    'review.fixup': (a, who) => { if (who.role !== 'agent') throw new Error('review fixup is for reviewer workers'); return reviewFixup(who, a); },
    'flaky.list': flakyList, 'flaky.clear': flakyClear, allow: onItsHost('allow', allow),
    'local.stats': localStats,
    // Self-improvement loop, part A: metrics and lint hits of ended agents.
    'improve.stats': (a) => ({ ...improve.stats(db, { repo: a.repo, role: a.role, since: a.since }), triage: triage.quality(db, { repo: a.repo, role: a.role, since: a.since }) }),
    'improve.show': ({ agent }) => { let id = String(agent); if (!agentRow(id)) { try { id = mail.resolve(db, id) || id; } catch {} } const r = improve.show(db, id); if (!r) throw new Error(`Nothing measured for ${agent} (it hasn't ended, or ended before this was built: \`hauptling improve backfill\`)`); return { ...r, scores: judge.scoresOf(db, id), triage: triage.triageOf(db, id), decisions: triage.decisionsOf(db, id), queue: db.prepare('SELECT reason, outcome, judge FROM judge_queue WHERE agent = ?').get(id) || null }; },
    'improve.backfill': () => improveBackfill(),
    'improve.candidates': (a) => improveCandidates(a),
    'improve.trends': (a) => trends(db, { role: a.role, model: a.model, repo: a.repo, judge: a.judge, days: a.days, hauptlingRepo: judge.settings(db).repo }),
    // Part B: proposals, the judge's settings and its submissions.
    'improve.list': (a) => judge.listProposals(db, { state: a.state }),
    'improve.proposal': ({ proposal }) => judge.showProposal(db, String(proposal)),
    'improve.approve': improveApprove,
    'improve.models': improveModels,
    'improve.reject': (a) => improveReject(a),
    'improve.set': (a) => { const r = judge.setSettings(db, a); later('score batches', scoreKick); return r; },
    'improve.settings': () => judge.settings(db),
    'improve.submit': (a, who) => { if (who.role !== 'agent') throw new Error('improve submit is for Score workers'); return improveSubmit(who, a); },
    // Goals (PRD "Software Factory" part 4): the user's verbs, then the planner's and the final reviewer's.
    'goal.start': goalEngine.start, 'goal.list': goalEngine.list, 'goal.approve': goalEngine.approve, 'goal.revise': goalEngine.revise, 'goal.adopt': goalEngine.adopt,
    'goal.task': goalEngine.task, 'goal.again': goalEngine.again, 'goal.release': goalEngine.release, 'goal.kill': goalEngine.kill, 'goal.raise': goalEngine.raise, 'goal.ask': goalEngine.ask, 'goal.spec': goalEngine.spec, 'goal.pause': goalEngine.pause, 'goal.set': goalEngine.set,
    'goal.status': (a, who) => goalEngine.status(a, who),
    'goal.submit': (a, who) => { if (who.role !== 'agent') throw new Error('goal submit is for a goal\'s planner'); return goalEngine.submit(who, a); },
    'goal.mail': (a, who) => { if (who.role !== 'agent') throw new Error('goal mail is for a goal\'s planner (you: `hauptling goal ask`)'); return goalEngine.mail(who, a); },
    'goal.retry': (a, who) => { if (who.role !== 'agent') throw new Error('goal retry is for a goal\'s planner (you: `hauptling plan retry`)'); return goalEngine.retry(who, a); },
    'goal.detach': (a, who) => { if (who.role !== 'agent') throw new Error('goal detach is for a goal\'s planner (you: `hauptling plan detach`)'); return goalEngine.detach(who, a); },
    'goal.cancelTask': (a, who) => { if (who.role !== 'agent') throw new Error('goal cancel-task is for a goal\'s planner'); return goalEngine.cancelTask(who, a); },
    'goal.verdict': (a, who) => { if (who.role !== 'agent') throw new Error('goal verdict is for a goal\'s final reviewer'); return goalEngine.verdict(who, a); },
    'goal.mapScript': (a, who) => { if (who.role !== 'agent') throw new Error('goal map-script is for a goal\'s planner (you: `hauptling plan map-script`)'); return mapScript({ ...a, plan: goalEngine.plannerPlan(who, a.task) }); },
    'plan.submit': planSubmit, 'plan.show': planShow, 'plan.retry': planRetry, 'plan.detach': planDetach, 'plan.cancel': planCancel, 'plan.mapScript': mapScript,
    'usage.host': ({ vendor, payload, session }) => {
      if (!isFamily(vendor)) throw new Error(`Vendor must be claude, codex or agy, got "${vendor}"`);
      if (vendor === 'agy') { const p = detectAgyPlan(payload); if (p) kvSet(db, 'plan:agy', p); }
      const u = recordHostUsage(vendor, normalizeUsage(vendor, scrub(payload)));
      // agy has no trigger until its context size can be read (PRD "Leaner long sessions", part C).
      if (session && vendor !== 'agy') contextReading(session, u.context_pct);
      return { text: statusText(u) };
    },
    'usage.refresh': () => refreshAllUsage(),
    'usage.summary': () => usageSummary(),
    'usage.messages': () => messageSizeStats(db),
    'key.changed': async () => { await startAll({ rescore: true }); return { ok: true }; },
    // `hauptling login` runs in the user's terminal: it says so, so no refresh touches that sign-in meanwhile.
    'signin.begin': ({ slot, vendor }) => { const release = holdSignin(slot, vendor); kvSet(db, `signin:${signinOf(slot, vendor)}:${vendor}`, now()); release(); return { ok: true }; },
    'signin.out': signOut,
    'signin.count': signinCount,
    'signin.end': ({ slot, vendor }) => { kvDel(db, `signin:${signinOf(slot, vendor)}:${vendor}`); return { ok: true }; },
    'dashboard.token': ({ rotate = false }) => ({ token: dashToken(db, { rotate }), url: publicUrl }),
    'gpu.pause': tests.gpu.pause, 'gpu.resume': tests.gpu.resume, 'gpu.status': tests.gpu.status, 'test.scale': tests.scale,
    'models.prefer': ({ value, vendor, clear = false }) => {
      if (clear && (!vendor || value !== undefined)) throw new Error('Use models prefer --vendor V --clear without a value');
      if (!vendor) return value ? savePrefer(value) : preferOf(models());
      const cfg = models();
      if (vendor === 'local' || !Object.hasOwn(cfg.vendors, vendor)) throw new Error(`Unknown paid vendor "${vendor}"`);
      if (clear || value !== undefined) return saveVendorPreference(vendor, clear ? null : value);
      return vendorPreferOf(cfg, vendor);
    },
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
    'satellite.list': () => mustHub().list().map(h => ({ ...h, role: hostRole(h.name) })),
    'host.roles': () => ['hub', ...(hub ? hub.list().map(h => h.name) : [])].map(name => ({ name, role: hostRole(name) })),
    'satellite.role': (a) => setSatelliteRole(a),
    'satellite.pause': (a) => mustHub().pause(a),
    'satellite.resume': (a) => mustHub().resume(a),
    'satellite.revoke': (a) => {
      const result = mustHub().revoke(a);
      hostUsageChanged();
      return result;
    },
    'host.stats': ({ host: h = null, res = '5s', limit = null } = {}) => {
      if (!hostStats) return h ? { host: String(h).toLowerCase(), res, latest: null, history: [] } : { res, hosts: {} };
      return hostStats.query({ host: h, res, limit });
    },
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
    if (!['agent', 'runner', 'satellite'].includes(who.role)) noteTouch(name, args); // a delegator's command, for the wake labels
    if (who.role === 'agent' && !AGENT_CALLS.has(name)) throw new Error(`${name} is not allowed for workers`);
    if (who.role === 'runner' && !RUNNER_CALLS.has(name)) throw new Error(`${name} is not allowed for the test runner`);
    if (who.role === 'agent' && PROOF_CALLS.has(name)) await proofOfLife(who.agent);
    if (who.role === 'agent' && ['report', 'ask', 'test.request', 'review.fixup', 'review.submit', 'improve.submit'].includes(name)) {
      try {
        const r = await lifecycle(who.agent, a => {
          if (!A.atWork(a)) throw new Error(`Agent is ${A.shown(a)}`);
          return fn(args, who);
        });
        callOk(who.agent, name);
        return r;
      } catch (e) {
        const failure = e instanceof ReportGitError ? e.cause : e;
        callFailed(who.agent, name, String(failure.message).slice(0, 400));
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
    if (a && !A.ended(a)) return { role: 'agent', agent: a.id };
    return hub?.authenticate(tok, hostHeader) || null;
  }

  /** Delivers mail deferred for parked agents on a satellite while that host was paused. */
  function flushPausedHostMail(hostName) {
    const rows = db.prepare(`SELECT m.id, m.recipient, m.sender, m.text FROM mail m JOIN agents a ON a.id = m.recipient
      WHERE a.host = ? AND NOT ${A.sql.ended('a')} AND m.seen_at IS NULL ORDER BY m.id`).all(hostName);
    if (!rows.length) return;
    const at = now();
    const mark = db.prepare('UPDATE mail SET seen_at = ? WHERE id = ?');
    for (const m of rows) {
      mark.run(at, m.id);
      hub.command(hostName, 'mail', { agent: m.recipient, from: m.sender, text: m.text, worker: Boolean(agentRow(m.sender)) });
    }
  }
  function hostPauseChanged(hostName, paused) {
    bus.emit('agents');
    if (!paused) {
      flushPausedHostMail(hostName);
      placeSoon();
    }
  }
  function hostUsageChanged() {
    armUsageReset();
    placeSoon();
  }

  hub?.bind({ receive, onState: hostUsageChanged, onResult: commandDone, onPause: hostPauseChanged, ...(hostStats ? { onStats: (name, samples) => hostStats.ingest(name, samples) } : {}) });
  if (hostStats) {
    // Seed the roles at start, from the held endpoints and workers in the database, so they hold across a restart.
    try { observeRoles(); } catch (e) { log(`host roles: ${e.message}`); }
    const t = setInterval(() => { try { observeRoles(); } catch (e) { log(`host roles: ${e.message}`); } }, 5000); t.unref?.();
  }
  if (satellite) tests.sync();

  return { call, placements, tests, goals: goalEngine, authenticate, emit, clone, goalPanel: goalEngine.panel, planPanel, vendorOff, keyOut, reconcile, ceiling, command, startAll, freeSlots, headroomNote, resetWaitInfo, blockerNote, planWaits, mapPanel, spend, repoCosts, hostCounts, poll, watch, startQueued, startUsageRefreshTimer, bus, askForPage, answer, recover, refreshUsage, refreshAllUsage, usageSummary, lastRefresh, holdSignin, recordUsage, budgetState, billingFor, rotateDue, rotateWorker, localWatch, escalate, matchProposals, reportMergeLabels, calibrateNightly, dashboardSnapshot, publicUrl };
}
