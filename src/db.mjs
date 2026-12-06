import { migrate as migrateAgents } from './agents.mjs';
import { migrate as migrateLanding } from './landing.mjs';
import { MESSAGE_SIZES_SCHEMA } from './message-sizes.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
-- Landing (src/landing.mjs): one row per agent on its way from report to merge.
CREATE TABLE IF NOT EXISTS landing (
  agent TEXT PRIMARY KEY, held TEXT, held_gate TEXT, held_land TEXT, cleared TEXT, allowed TEXT,
  protected_told TEXT, stack_wait TEXT, checks_told TEXT, rebased TEXT, gated TEXT, merging_since TEXT
);
-- Mailbox identities: spawned workers and hand-started sessions alike.
CREATE TABLE IF NOT EXISTS identities (
  identity TEXT PRIMARY KEY, family TEXT NOT NULL, model TEXT NOT NULL,
  session_id TEXT UNIQUE, repo TEXT, seen_at TEXT NOT NULL
);
-- Old ids of renamed agents (PRD "Token economy" stage 3): they resolve to the new one.
CREATE TABLE IF NOT EXISTS aliases (old TEXT PRIMARY KEY, new TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS status (identity TEXT PRIMARY KEY, text TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mail (
  id INTEGER PRIMARY KEY, recipient TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL,
  at TEXT NOT NULL, seen_at TEXT
);
CREATE INDEX IF NOT EXISTS mail_unseen ON mail (recipient, seen_at);
CREATE TABLE IF NOT EXISTS delegators (
  id TEXT PRIMARY KEY, cli TEXT, repo TEXT, max_agents INTEGER NOT NULL DEFAULT 3, auto_max_agents INTEGER NOT NULL DEFAULT 0,
  handoff TEXT, handoff_at TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL,
  gate INTEGER NOT NULL DEFAULT 1, automerge INTEGER NOT NULL DEFAULT 1
);
-- Tasks waiting for spare usage headroom or an idle local worker endpoint.
CREATE TABLE IF NOT EXISTS backlog (
  id INTEGER PRIMARY KEY, delegator TEXT NOT NULL, brief TEXT NOT NULL, options TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS backlog_oldest ON backlog (created_at, id);
-- A spawned worker. id is its mailbox identity.
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, delegator TEXT NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL,
  slot TEXT, repo TEXT NOT NULL, base TEXT NOT NULL, branch TEXT NOT NULL, dir TEXT,
  brief TEXT NOT NULL, title TEXT NOT NULL, test_writer INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL, idle INTEGER NOT NULL DEFAULT 0, token TEXT NOT NULL UNIQUE,
  session_id TEXT, report TEXT, sha TEXT, pr_url TEXT, pr_number INTEGER, gate TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ci_note TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, delegator TEXT NOT NULL, agent TEXT, kind TEXT NOT NULL,
  text TEXT NOT NULL, at TEXT NOT NULL, consumed_at TEXT
);
CREATE TABLE IF NOT EXISTS asks (
  id INTEGER PRIMARY KEY, agent TEXT NOT NULL, question TEXT NOT NULL, choices TEXT NOT NULL,
  answer TEXT, at TEXT NOT NULL, answered_at TEXT, nonce TEXT
);
CREATE TABLE IF NOT EXISTS tests (
  id TEXT PRIMARY KEY, agent TEXT, requester TEXT NOT NULL, repo TEXT NOT NULL, sha TEXT NOT NULL,
  branch TEXT, selector TEXT, gpu INTEGER NOT NULL DEFAULT 0, artifacts TEXT NOT NULL DEFAULT '[]',
  timeout_s INTEGER NOT NULL, round INTEGER NOT NULL, purpose TEXT NOT NULL DEFAULT 'agent',
  state TEXT NOT NULL, report TEXT, created_at TEXT NOT NULL, claimed_at TEXT, done_at TEXT
);
CREATE TABLE IF NOT EXISTS focused_test_runs (
  agent TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY (agent, sha)
);
-- Rate-limit windows per slot account and vendor (phase 4b); latest reading only.
CREATE TABLE IF NOT EXISTS slot_usage (
  slot TEXT NOT NULL, vendor TEXT NOT NULL, window TEXT NOT NULL, used_pct REAL NOT NULL,
  resets_at TEXT, at TEXT NOT NULL, PRIMARY KEY (slot, vendor, window)
);
-- The host CLI's own windows (a delegator's status line or ~/.codex log; token economy); latest reading only.
-- Kept apart from slot_usage: the host may be signed in to another account than the slots.
CREATE TABLE IF NOT EXISTS host_usage (
  vendor TEXT NOT NULL, window TEXT NOT NULL, used_pct REAL NOT NULL, resets_at TEXT, at TEXT NOT NULL,
  PRIMARY KEY (vendor, window)
);
-- Several hosts (PRD "Several hosts"): satellites joined to this hub. key_hash: SHA-256 of the satellite key.
-- last_seq: highest event id taken from it (replays at or below it are skipped). capabilities: JSON.
CREATE TABLE IF NOT EXISTS hosts (
  name TEXT PRIMARY KEY, key_hash TEXT UNIQUE, created_at TEXT NOT NULL, last_seen INTEGER,
  online INTEGER NOT NULL DEFAULT 0, offline_since INTEGER, lost_at INTEGER, capabilities TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS join_tokens (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER);
-- On a satellite: events the hub hasn't acknowledged yet. AUTOINCREMENT so an id is never reused.
CREATE TABLE IF NOT EXISTS outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, kind TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL
);
-- On the hub: commands for satellites (spawn, kill, …), kept until the satellite's cmd event acknowledges them.
CREATE TABLE IF NOT EXISTS commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL, type TEXT NOT NULL, body TEXT NOT NULL,
  created_at TEXT NOT NULL, acked_at TEXT, result TEXT
);
CREATE INDEX IF NOT EXISTS commands_pending ON commands (host, acked_at);
-- Adversarial review (PRD "Software Factory"): one row per verdict. agent: the implementer; findings: JSON
-- [{file, line, severity, text}].
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY, delegator TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', tasks TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL
);
-- Goals (PRD "Software Factory" part 4): an unattended spec → merged PRs, driven by the broker's goal engine. id = its
-- delegator's id (kind 'goal'). state: planning | approval | running | final | verifying | done | killed | adopted.
-- pending: a plan (JSON) waiting for "goal approve"; retries: JSON {task: n}; requirements: JSON [{id, text}];
-- blocks: JSON [{kind, text, agent?, at}] (open blocks: banner, toast); final: JSON, the end stage (gate, bisect, fix);
-- verdict: the final reviewer's JSON [{id, met, severity, reason}] (severity on gaps: blocking | minor; none = blocking).
CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', repo TEXT NOT NULL, base TEXT NOT NULL DEFAULT '', spec TEXT NOT NULL,
  issue INTEGER, state TEXT NOT NULL, prior_state TEXT, plan TEXT, pending TEXT, planner TEXT, planner_model TEXT,
  approve_plan INTEGER NOT NULL DEFAULT 0, budget_usd REAL, budget_tokens INTEGER, amendments INTEGER NOT NULL DEFAULT 0,
  amend_limit INTEGER NOT NULL DEFAULT 3, retries TEXT NOT NULL DEFAULT '{}', retry_limit INTEGER NOT NULL DEFAULT 2,
  requirements TEXT, blocks TEXT NOT NULL DEFAULT '[]', final TEXT, verdict TEXT, warned INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, done_at TEXT
);
-- Goal budgets in usage-window points (PRD "Software Factory" part 4, Budget): points charged to a goal per sign-in
-- window and period; expires_at: when that window period ends (its resets_at, else a window's length after it began).
CREATE TABLE IF NOT EXISTS goal_points (
  goal TEXT NOT NULL, vendor TEXT NOT NULL, window TEXT NOT NULL, signin TEXT NOT NULL, expires_at TEXT NOT NULL,
  points REAL NOT NULL DEFAULT 0, at TEXT NOT NULL, PRIMARY KEY (goal, vendor, window, signin, expires_at)
);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY, agent TEXT NOT NULL, reviewer TEXT NOT NULL, round INTEGER NOT NULL, sha TEXT NOT NULL,
  verdict TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', findings TEXT NOT NULL DEFAULT '[]', at TEXT NOT NULL, submitted_findings TEXT
);
CREATE INDEX IF NOT EXISTS reviews_agent ON reviews (agent, id);
-- Flaky tests (PRD "Software Factory" part 3): a gate test that failed, then passed when rerun. hits: latest 20
-- {pr, at} objects or legacy ISO timestamps; "known flaky" = 3 or more in the last 14 days.
CREATE TABLE IF NOT EXISTS flaky (
  repo TEXT NOT NULL, test_id TEXT NOT NULL, hits TEXT NOT NULL DEFAULT '[]', last_at TEXT NOT NULL,
  PRIMARY KEY (repo, test_id)
);
-- Self-improvement loop, part A (PRD "Self-improvement loop", src/improve.mjs). transcripts: an agent's (or delegator's)
-- vendor transcript kept under ~/.hauptling/transcripts/<agent>/; files = JSON paths there; pinned = 1 keeps it past
-- 30 days (an open proposal cites it); pruned_at: its files were deleted.
CREATE TABLE IF NOT EXISTS transcripts (
  agent TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'agent', vendor TEXT NOT NULL, session_ids TEXT NOT NULL DEFAULT '[]',
  files TEXT NOT NULL DEFAULT '[]', bytes INTEGER NOT NULL DEFAULT 0, saved_at TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
  pruned_at TEXT
);
-- Measured at an agent's end (improve.METRICS names the numeric columns). tools: JSON {kind: {calls, errors}} (rows before the errors were kept: {kind: calls}); outliers: JSON
-- [{metric, value, p90}] vs. its role × model history; flagged = a lint hit or an outlier (part B judges it).
CREATE TABLE IF NOT EXISTS agent_metrics (
  agent TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'agent', role TEXT, vendor TEXT, model TEXT, repo TEXT, delegator TEXT,
  state TEXT, ended_at TEXT NOT NULL, duration_s REAL, tokens_in INTEGER, tokens_out INTEGER, tokens_cached INTEGER,
  cost_usd REAL, points_5h REAL, points_week REAL, tool_calls INTEGER, tool_errors INTEGER, tools TEXT NOT NULL DEFAULT '{}',
  repeated_reads INTEGER, repeated_commands INTEGER, test_runs INTEGER, test_rounds INTEGER, gate_failures INTEGER,
  ci_failures INTEGER, review_rounds INTEGER, mail_in INTEGER, mail_out INTEGER, has_transcript INTEGER NOT NULL DEFAULT 0,
  outliers TEXT NOT NULL DEFAULT '[]', lint_hits INTEGER NOT NULL DEFAULT 0, flagged INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS agent_metrics_group ON agent_metrics (role, model, ended_at);
-- A transcript lint's finding (transcript-lints/<lint>.mjs) in an ended agent's transcript; at: where in it.
CREATE TABLE IF NOT EXISTS lint_hits (
  id INTEGER PRIMARY KEY, agent TEXT NOT NULL, lint TEXT NOT NULL, at TEXT, note TEXT NOT NULL, found_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lint_hits_agent ON lint_hits (agent);
-- Self-improvement loop, part B (src/judge.mjs). judge_queue: every measured agent once (outcome 'unpicked' when the
-- draw left it out); reason flagged|sample; judge = the Score worker holding it; done_at/outcome scored|dropped.
CREATE TABLE IF NOT EXISTS judge_queue (
  agent TEXT PRIMARY KEY, vendor TEXT, reason TEXT NOT NULL, queued_at TEXT NOT NULL, judge TEXT, assigned_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, done_at TEXT, outcome TEXT
);
CREATE INDEX IF NOT EXISTS judge_queue_judge ON judge_queue (judge);
-- A judge's label per agent × rubric (label NULL = insufficient_evidence), with the judge's model.
CREATE TABLE IF NOT EXISTS scores (
  agent TEXT NOT NULL, rubric TEXT NOT NULL, label REAL, reason TEXT NOT NULL, judge TEXT NOT NULL, judge_vendor TEXT,
  judge_model TEXT, at TEXT NOT NULL, PRIMARY KEY (agent, rubric, judge)
);
-- A fix proposal from failed scores: open → approved (worker) → watching (merged_at) → verified | reopened; or rejected.
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, rubric TEXT NOT NULL, failure_mode TEXT NOT NULL, cause TEXT NOT NULL,
  suggested TEXT NOT NULL, target TEXT NOT NULL, difficulty TEXT NOT NULL, role TEXT, repo TEXT, state TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1, judge TEXT, worker TEXT, merged_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS proposal_evidence (
  id INTEGER PRIMARY KEY, proposal TEXT NOT NULL, agent TEXT NOT NULL, rubric TEXT, excerpt TEXT NOT NULL, judge TEXT, at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS proposal_evidence_p ON proposal_evidence (proposal);
CREATE INDEX IF NOT EXISTS proposal_evidence_agent ON proposal_evidence (agent);
-- Local triage (src/triage.mjs): a local model's verdict per agent × rubric at its end (failed 1 = likely failed).
CREATE TABLE IF NOT EXISTS triage (
  agent TEXT NOT NULL, rubric TEXT NOT NULL, failed INTEGER NOT NULL, note TEXT NOT NULL, model TEXT, at TEXT NOT NULL,
  PRIMARY KEY (agent, rubric)
);
-- Decision model triage (src/triage.mjs): p(failed) per agent × rubric; active 1 = calibrated, so it decided;
-- flagged 1 = active and at or over the threshold; call: its decision_calls row, labelled from the paid judge's score.
CREATE TABLE IF NOT EXISTS triage_decisions (
  agent TEXT NOT NULL, rubric TEXT NOT NULL, p REAL NOT NULL, threshold REAL, active INTEGER NOT NULL, flagged INTEGER NOT NULL,
  call INTEGER, model TEXT, at TEXT NOT NULL, ended_at TEXT NOT NULL, PRIMARY KEY (agent, rubric)
);
-- Lint candidates (src/candidates.mjs): turns a decision model finds over a lint question's threshold. Never scores.
CREATE TABLE IF NOT EXISTS lint_candidates (
  agent TEXT NOT NULL, question TEXT NOT NULL, turn INTEGER NOT NULL, p REAL NOT NULL, advisory INTEGER NOT NULL,
  note TEXT NOT NULL, call INTEGER, model TEXT, at TEXT NOT NULL, PRIMARY KEY (agent, question, turn)
);
-- Local model requests (src/local.mjs, PRD "Local models"): broker jobs and the worker proxy alike; cost $0, no points.
-- outcome: ok, a fallback reason (down, paused, busy, …) or "error <status>"; gpu_ms from llama.cpp's timings, else wall time.
CREATE TABLE IF NOT EXISTS local_calls (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, endpoint TEXT, model TEXT, job TEXT NOT NULL, agent TEXT,
  tokens_in INTEGER, tokens_out INTEGER, gpu_ms INTEGER, ms INTEGER, outcome TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS local_calls_at ON local_calls (at);
-- Decision model answers (src/decisions.mjs, PRD "Decision models"): p is the probability of the given answer; truth is
-- the label a caller adds later (noul yes|no, choice the option, score the level index); thresholds fitted from them.
CREATE TABLE IF NOT EXISTS decision_calls (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, question TEXT NOT NULL, version INTEGER NOT NULL, type TEXT NOT NULL, model TEXT,
  p REAL NOT NULL, answer TEXT NOT NULL, subject TEXT, agent TEXT, truth TEXT, labelled_at TEXT, state TEXT
);
CREATE INDEX IF NOT EXISTS decision_calls_q ON decision_calls (question, version, model);
CREATE TABLE IF NOT EXISTS decision_thresholds (
  question TEXT NOT NULL, version INTEGER NOT NULL, model TEXT NOT NULL, threshold REAL, precision REAL, support INTEGER,
  labelled INTEGER NOT NULL, target REAL NOT NULL, at TEXT NOT NULL, PRIMARY KEY (question, version, model)
);
-- Host stats history (PRD "Host stats and satellite roles"): 1-min (24 h) and 5-min (7 d) aggregates per host.
-- 5 s samples for the last 1 h live in memory; older rows are pruned by src/hoststats.mjs.
CREATE TABLE IF NOT EXISTS host_stats (
  host TEXT NOT NULL,
  res TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  cpu REAL,
  mem REAL,
  swap_pct REAL,
  cpu_temp_c REAL,
  gpu_util REAL,
  vram_pct REAL,
  gpu_temp_c REAL,
  gpu_power_w REAL,
  gpu_power_limit_w REAL,
  gpu_clock_mhz REAL,
  gpu_mem_clock_mhz REAL,
  gpu_throttle TEXT,
  disk_docker_free_gb REAL,
  disk_models_free_gb REAL,
  llm_slots_busy REAL,
  llm_slots_total REAL,
  llm_prompt_tps REAL,
  llm_gen_tps REAL,
  ts_rtt_ms REAL,
  ts_mode TEXT,
  extra TEXT,
  PRIMARY KEY (host, res, bucket)
);
CREATE INDEX IF NOT EXISTS host_stats_res_bucket ON host_stats (res, bucket);
${MESSAGE_SIZES_SCHEMA}
`;

/**
 * Columns added after phase 1 shipped, per table, in the order they were added. A fresh store gets them from the
 * ALTERs below too (SCHEMA keeps the phase-1 tables); an existing one gets the ones it lacks.
 */
const ADDED_COLUMNS = [
  ['delegators', ['auto_max_agents INTEGER NOT NULL DEFAULT 0']],
  ['delegators', ['auto_max_agents INTEGER NOT NULL DEFAULT 0']],
  // usage: latest normalized usage JSON (src/usage.mjs); kept as the final total once the agent ends.
  // billing: 'api' (the vendor's API key) or 'plan' (the slot's sign-in), fixed when the agent starts.
  // usage_start: the vendor's window readings at launch (src/usage.mjs windowSnapshot), for per-task deltas.
  // auto: pick options (JSON) of a spawn whose vendor the rotation chose; while queued it may move to a vendor with headroom.
  // parked: paused, then its container removed to free the slot (PRD "Paused workers give way"). paused_at: when it was paused.
  ['agents', ["role TEXT NOT NULL DEFAULT 'impl'", 'depends_on TEXT', 'start_from TEXT', 'usage TEXT', 'billing TEXT', 'usage_start TEXT', 'effort TEXT', 'paused_state TEXT', 'unpark TEXT', 'auto TEXT', 'parked INTEGER NOT NULL DEFAULT 0', 'paused_at TEXT']],
  // Start progress (PRD "Start progress"): the step a starting agent is at, since when, and why a start failed there.
  ['agents', ['step TEXT', 'step_at TEXT', 'step_error TEXT']],
  // Standing checks (PRD "Starts never stay stuck" → "Standing checks"): the agent's open [stuck] causes, JSON [{cause, text, since}].
  ['agents', ['stuck TEXT']],
  ['asks', ['nonce TEXT']],
  // Decision calls: state stores the retained prompt/answer context for later labels and calibration.
  ['decision_calls', ['state TEXT']],
  // reason_only: a chat verdict asked only for the reason of a rubric the decision model flagged (not measured).
  ['triage', ['reason_only INTEGER NOT NULL DEFAULT 0']],
  // Test watchdog: attempt counts reruns after a lost runner; retry_note says why ("retrying (2/3): …").
  ['tests', ['attempt INTEGER NOT NULL DEFAULT 1', 'retry_note TEXT']],
  // Host jobs (PRD "Host tests in the gate"): on_host = 1 runs the repo's "host" command on the host, not in a container.
  ['tests', ['on_host INTEGER NOT NULL DEFAULT 0']],
  // Per-delegator merge settings: gate (hauptling test job before merging), automerge (broker merges rather than stopping at [ready]).
  ['delegators', ['gate INTEGER NOT NULL DEFAULT 1', 'automerge INTEGER NOT NULL DEFAULT 1']],
  // Delegators on the dashboard: the host tmux session its CLI runs in (src/delegators.mjs), when it runs under Hauptling.
  ['delegators', ['tmux TEXT']],
  // Several hosts: where an agent or test job runs ('hub' = this machine).
  ['agents', ["host TEXT NOT NULL DEFAULT 'hub'"]],
  ['tests', ["host TEXT NOT NULL DEFAULT 'hub'"]],
  // Queue order (lower starts first), per delegator; rows from before the column are numbered by creation (backfilled below).
  ['agents', ['priority INTEGER NOT NULL DEFAULT 0']],
  // Part 2: placement (delegators.host NULL = auto; agents.want_host = a `spawn --host` pin; agents.gpu = `spawn --gpu`),
  // and asks.remote_id = the satellite's own id for a question mirrored to the hub.
  ['delegators', ['host TEXT']],
  ['agents', ['want_host TEXT', 'gpu INTEGER NOT NULL DEFAULT 0']],
  ['asks', ['remote_id INTEGER']],
  // No stuck agents, part 2: the hook heartbeat and the idle nudge setting.
  ['agents', ['last_activity_at TEXT']],
  ['delegators', ['nudge INTEGER NOT NULL DEFAULT 1']],
  // Flows: the running flow's progress as JSON { id, done, total, failed, at } (PRD "Flows").
  ['agents', ['flow TEXT']],
  // Leaner long sessions: quiet = waits for the next waking event; woke = this event ended a delegator's `wait`.
  ['events', ['quiet INTEGER NOT NULL DEFAULT 0', 'woke INTEGER NOT NULL DEFAULT 0']],
  // Software Factory part 1, adversarial review (PRD "Software Factory"): per delegator, review on/off, when it runs
  // ('after-gate' | 'parallel' | 'before-gate') and how many fix rounds before the task blocks.
  ['delegators', ['review INTEGER NOT NULL DEFAULT 0', "review_order TEXT NOT NULL DEFAULT 'after-gate'", 'fix_rounds INTEGER NOT NULL DEFAULT 3']],
  // On an implementer: review = 1 when its spawn asked for one (else the delegator's setting); review_with = JSON
  // {vendor, model} for its reviewer; reviewer = its reviewer's id; review_state 'reviewing' | 'approved' | 'changes' |
  // 'stuck' | 'minor-settled' for review_sha; review_round numbers the rounds; review_fixes counts changes requested since the last block.
  ['agents', ['review INTEGER', 'review_with TEXT', 'reviewer TEXT', 'review_state TEXT', 'review_sha TEXT', 'review_round INTEGER NOT NULL DEFAULT 0', 'review_fixes INTEGER NOT NULL DEFAULT 0']],
  // Software Factory part 2, plans and stacking: plan = its plans.id, task = its task name there. stack = JSON
  // {task: sha}, the dependency heads it started from (still unmerged then); stack_base = the commit its own work starts
  // on (that head, or the broker's merge of several), null once restacked onto base.
  ['agents', ['plan TEXT', 'task TEXT', 'stack TEXT', 'stack_base TEXT', 'checks TEXT']],
  // Software Factory part 3, deterministic core: events.data = the event's typed fields (JSON) beside its prose, read by
  // the rules engine (src/rules.mjs); outbox.data carries them from a satellite; delegators.rules = the rules engine
  // acts on its routine events (on by default).
  ['events', ['data TEXT']],
  ['outbox', ['data TEXT']],
  ['delegators', ['rules INTEGER NOT NULL DEFAULT 1']],
  // Structured reports: report_status 'done' | 'partial' | 'question' (NULL before part 3: done); followups and
  // questions = JSON string arrays from the worker's report.
  ['agents', ['report_status TEXT', 'followups TEXT', 'questions TEXT']],
  // Protected paths: what in its reported change breaks the repo's `protect` globs or `maxDiffLines`, JSON
  // {sha, files, lines, max}, or NULL; its merge waits for `hauptling allow` (landing.allowed = that sha).
  ['agents', ['protected TEXT']],
  // "blocked hosts: a.example (3), …": what the egress proxy refused the worker up to its latest report (noise left out).
  ['agents', ['blocked TEXT']],
  // Software Factory part 4, goals: delegators.kind 'goal' (no CLI: the broker's goal engine takes its events);
  // agents.difficulty = the spawn's easy|normal|hard (cost estimates); plans.requirements = JSON [{id, text}].
  ['delegators', ['kind TEXT']],
  ['agents', ['difficulty TEXT']],
  ['plans', ['requirements TEXT']],
  // Software Factory part 5, map tasks: plans.maps = JSON {task: {agent, kind: 'items'|'script', state, items, batch,
  // batches: [{name, items, vendor?, model?, brief?}], error?}}, written when a map task starts (fans out).
  ['plans', ['maps TEXT']],
  ['plans', ['ended_at TEXT']],
  // Goal budgets in points: goals.budget_points = JSON [{vendor, per: '5h'|'week'|'total', pt}] (charges: goal_points).
  ['goals', ['budget_points TEXT']],
  // Faster goal endings: goals.review = JSON {sha, gaps, minor, small, followup} (PRD part 4, "Faster goal endings").
  ['goals', ['review TEXT']],
  // Estimates in points: the 5h and week window points charged to an agent (NULL: never measured); goals.estimate =
  // JSON, the last submitted plan's estimate (goals.estimatePlan + points) with `amend`.
  ['agents', ['points_5h REAL', 'points_week REAL']],
  ['goals', ['estimate TEXT']],
  // Approve amendments: amendments wait for the user's approval (approve_plan covers the first plan only).
  ['goals', ['approve_amend INTEGER NOT NULL DEFAULT 0']],
  // Planner notes: .hauptling/notes.md copied onto the goal before the planner parks or closes (capped at 16 KiB).
  ['goals', ['notes TEXT', 'notes_at TEXT', 'notes_by TEXT']],
  // Fewer, smaller turns: per-turn measures of an agent's transcript (src/improve.mjs TURN_METRICS).
  ['agent_metrics', ['turns INTEGER', 'ctx_avg INTEGER', 'ctx_max INTEGER', 'parallel_share REAL', 'big_outputs INTEGER']],
  ['agent_metrics', ['local_turn_stats TEXT']],
  // Local models phase 2: a local (pi) worker escalated to a paid vendor, JSON {why, to, at}; its metrics' state is 'escalated'.
  ['agents', ['escalated TEXT']],
  // Pause model (PRD "Deepen core"): running | frozen | none; agents.mjs `migrate` fills it from paused_state and parked.
  ['agents', ['container TEXT']],
  // Lean fix rounds (PRD "Lean fix rounds"): fix-round wakes recorded on ended agents, JSON [{at, mode, reason?, context_before?, context_after?}].
  ['agent_metrics', ["fix_wakes TEXT NOT NULL DEFAULT '[]'"]],
  // Paused host (PRD "Host stats and satellite roles" → "Paused host"): no new placements on a paused satellite.
  ['hosts', ['paused INTEGER NOT NULL DEFAULT 0', 'role_pin TEXT']],
  // Satellites update themselves: the commit each runs, and 'updating' or why it isn't.
  ['hosts', ['commit_sha TEXT', 'update_note TEXT']],
  ['message_sizes', ['flags TEXT']],
  // Original validated findings when decision matching changes what gets displayed.
  ['reviews', ['submitted_findings TEXT']],
  // error: the failed call's error text (≤300 chars, src/local.mjs `record`); null for ok calls.
  ['local_calls', ['error TEXT']],
  ['tests', ['gate_job TEXT']], // Base checks point to the gate job on the reported head.
  ['flaky', ["base_hits TEXT NOT NULL DEFAULT '[]'", 'notified_at TEXT']],
];

/** Adds the ADDED_COLUMNS a table lacks (checked with PRAGMA table_info, so a real ALTER failure is no longer swallowed). */
function ensureColumns(db) {
  for (const [table, defs] of ADDED_COLUMNS) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    for (const def of defs) {
      const name = def.split(' ')[0];
      if (have.has(name)) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`);
      // Goals from before the column keep what they did: approve_plan made amendments wait too.
      if (table === 'goals' && name === 'approve_amend') db.exec('UPDATE goals SET approve_amend = approve_plan');
      if (table === 'agents' && name === 'priority') {
        db.exec(`UPDATE agents SET priority = (SELECT COUNT(*) FROM agents b WHERE b.delegator = agents.delegator
          AND (b.created_at < agents.created_at OR (b.created_at = agents.created_at AND b.rowid <= agents.rowid)))`);
      }
    }
  }
}

/** Opens (and migrates) the store. Only the broker process calls this. */
export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  const landingNew = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'landing'").get();
  db.exec(SCHEMA);
  ensureColumns(db);
  migrateAgents(db);
  migrateLanding(db, { created: landingNew });
  // Recover end times even on stores that already had the nullable column, and repair rows where
  // the earlier backfill (66db53a) stored a mismatched event's timestamp (e.g. a later plan-done
  // on a cancelled plan). Completion events usually carry a plan ID in data; legacy and
  // cancellation events fall back to the message prefix.
  const planEventMatch = `
    e.delegator = plans.delegator
    AND COALESCE(
      (CASE WHEN json_valid(e.data) THEN json_extract(e.data, '$.plan') END) = plans.id,
      substr(e.text, 1, length(plans.id) + 6) IN ('plan ' || plans.id || ' ', 'plan ' || plans.id || ':')
    )
  `;
  const matchingKind = "((plans.state = 'done' AND e.kind = 'plan-done') OR (plans.state = 'cancelled' AND e.kind = 'plan-cancelled'))";
  const wrongKind = "((plans.state = 'done' AND e.kind = 'plan-cancelled') OR (plans.state = 'cancelled' AND e.kind = 'plan-done'))";
  db.exec(`
    UPDATE plans SET ended_at = (
      SELECT MAX(e.at) FROM events e
      WHERE ${planEventMatch} AND ${matchingKind}
    )
    WHERE state IN ('done', 'cancelled')
      AND (
        ended_at IS NULL
        OR (
          EXISTS (SELECT 1 FROM events e WHERE ${planEventMatch} AND ${wrongKind} AND e.at = plans.ended_at)
          AND NOT EXISTS (SELECT 1 FROM events e WHERE ${planEventMatch} AND ${matchingKind} AND e.at = plans.ended_at)
        )
      )
  `);
  return db;
}

export const kvGet = (db, key) => db.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value ?? null;
export const kvDel = (db, key) => db.prepare('DELETE FROM kv WHERE key = ?').run(key);
export const kvSet = (db, key, value) => db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, String(value));

/** Per-agent kv keys (`<prefix>:<agent id>`): moved when the agent is renamed, and all but `stuck` removed when it ends (its landing row too). */
export const AGENT_KV_PREFIXES = [
  'api-out',
  'callfail',
  'decisions',
  'dep-lost',
  'fix-wake',
  'local-worker',
  'nudged',
  'parked-block',
  'peer-woken',
  'planner-digest',
  'question',
  'question-told',
  'quota-session',
  'rebase',
  'reset-override',
  'report-check',
  'report-holds',
  'report-stat',
  'rerun-of',
  'review-facts',
  'review-handover',
  'rotate-worker',
  'rules',
  'screen',
  'screen-ask',
  'signin:lost',
  'stall',
  'stuck',
  'stuck-rule',
  'typed',
  'watch',
];
export function kvCleanAgent(db, id) {
  const del = db.prepare('DELETE FROM kv WHERE key = ?');
  // stuck:<id> stays: reconcile's settle() walks those keys to clear the ended agent's open causes (agents.stuck), then drops it.
  for (const k of AGENT_KV_PREFIXES) if (k !== 'stuck') del.run(`${k}:${id}`);
  db.prepare('DELETE FROM landing WHERE agent = ?').run(id);
}
export function kvRenameAgent(db, oldId, newId) {
  const up = db.prepare('UPDATE kv SET key = ? WHERE key = ?');
  for (const k of AGENT_KV_PREFIXES) up.run(`${k}:${newId}`, `${k}:${oldId}`);
  db.prepare('UPDATE landing SET agent = ? WHERE agent = ?').run(newId, oldId);
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
