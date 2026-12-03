/**
 * Pure server-side derivation of a plan or goal task's current activity (PRD "Plan panel" → "Task graph activity").
 * Produces one structured activity record per task so the dashboard renders icons, subtitles and tooltips without
 * string-matching status prose.
 */
import * as A from './agents.mjs';

/**
 * All activity kinds rendered by the task graph's single icon slot.
 * @typedef {'building'|'tests'|'gate'|'review'|'quota'|'dep'|'blocked'|'merging'|'merged'|'failed'} ActivityKind
 */

const FLOW_FRESH_MS = 60e3;

const clean = (s, max = 140) => {
  if (!s) return null;
  const t = String(s).replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** Parses `a.stuck` JSON into an array of open `{ cause, text, since }` entries. */
function stuckList(stuck) {
  if (!stuck) return [];
  try {
    const v = typeof stuck === 'string' ? JSON.parse(stuck) : stuck;
    return Array.isArray(v) ? v.filter(x => x && x.text) : [];
  } catch { return []; }
}

/** Parses a live flow heartbeat (< 60 s old) into `{ done, total }`, else null. */
function liveFlow(flow, nowMs) {
  if (!flow) return null;
  let f = flow;
  if (typeof f === 'string') { try { f = JSON.parse(f); } catch { return null; } }
  if (!f || !f.total || !(nowMs - Date.parse(f.at) < FLOW_FRESH_MS)) return null;
  return { done: Number(f.done) || 0, total: Number(f.total) };
}

/** Builds `{ done, total, step }` for an open test/gate job, or null when no counts/step exist yet. */
function jobProgress(job, progress, expectedTests, roundJobs = []) {
  if (job?.state === 'running' && progress) {
    if (progress.results > 0) {
      const total = expectedTests && expectedTests >= progress.results ? expectedTests : null;
      return { done: progress.results, total, ...(progress.step ? { step: progress.step } : {}) };
    }
    if (roundJobs.length > 1) {
      return {
        done: roundJobs.filter(j => j.report?.status === 'pass').length,
        total: roundJobs.length,
        ...(progress.step ? { step: progress.step } : {}),
      };
    }
    if (progress.step) return { done: null, total: null, step: progress.step };
  }
  if (roundJobs.length > 1) {
    return {
      done: roundJobs.filter(j => j.report?.status === 'pass').length,
      total: roundJobs.length,
      ...(job?.state === 'queued' ? { step: 'queued' } : {}),
    };
  }
  return null;
}

/** Progress for an item or script map task, else null. */
function mapProgress(map) {
  if (!map) return null;
  if (map.kind === 'items' && map.batches?.length) {
    const done = map.batches.filter(b => b.state === 'merged' || b.is?.merged).length;
    return { done, total: map.batches.length };
  }
  if (map.kind === 'script' && map.counts && map.items > 0) {
    return { done: Number(map.counts.ok) || 0, total: map.items };
  }
  return null;
}

/**
 * Derives one activity object for a plan or goal task from structured server facts.
 *
 * @param {{
 *   agent: object|null,
 *   dependsOn?: string[],
 *   openDeps?: string[],
 *   review?: { reviewer: string, round: number, state: string, verdict: 'approve'|'changes'|null, summary?: string }|null,
 *   reviewerSince?: string|null,
 *   reviewerResetsAt?: string|null,
 *   gateJobs?: object[],
 *   openGateJob?: object|null,
 *   openAgentJob?: object|null,
 *   testProgress?: { step?: string, line?: string, results?: number }|null,
 *   expectedTests?: number|null,
 *   testWriter?: object|null,
 *   landing?: { merging_since?: string|null, cleared?: string|null }|null,
 *   quotaWait?: { resets_at?: string|null, vendor?: string|null, detail?: string|null }|null,
 *   ask?: { question?: string, at?: string }|null,
 *   hostDown?: 'offline'|'lost'|null,
 *   status?: string|null,
 *   blocker?: string|null,
 *   map?: object|null,
 *   nowMs?: number,
 * }} facts
 */
export function deriveTaskActivity(facts) {
  const {
    agent: a,
    dependsOn = [],
    openDeps = [],
    review = null,
    reviewerSince = null,
    reviewerResetsAt = null,
    gateJobs = [],
    openGateJob = null,
    openAgentJob = null,
    testProgress = null,
    expectedTests = null,
    testWriter = null,
    landing = null,
    quotaWait = null,
    ask = null,
    hostDown = null,
    status = null,
    blocker = null,
    map = null,
    nowMs = Date.now(),
  } = facts || {};

  // Uncreated task row (synthetic or before agent creation).
  if (!a) {
    if (openDeps.length || dependsOn.length) {
      const deps = openDeps.length ? openDeps : dependsOn;
      return { kind: 'dep', detail: `waiting on ${deps.join(', ')}` };
    }
    return { kind: 'building', label: 'pending' };
  }

  // 1. Terminal states.
  if (A.merged(a)) return { kind: 'merged', since: a.updated_at || null };
  if (A.handedOff(a)) return { kind: 'merged', label: 'handed off', since: a.updated_at || null };
  if (A.lostOrExited(a)) {
    return {
      kind: 'failed',
      label: a.state,
      since: a.updated_at || null,
      ...(a.step_error ? { detail: clean(a.step_error) } : {}),
    };
  }

  // 2. Item map tasks keep their own row in `waiting` while their batches run.
  if (map?.kind === 'items' && map.batches?.length) {
    const mp = mapProgress(map);
    const lost = map.batches.find(b => ['killed', 'failed', 'closed', 'exited'].includes(b.state));
    if (lost) return { kind: 'failed', label: lost.state, progress: mp, since: a.updated_at || null, detail: `batch ${lost.task} ${lost.state}` };
    if (mp && mp.done === mp.total) return { kind: 'merged', progress: mp, since: a.updated_at || null };
    if (map.batches.some(b => b.state && b.state !== 'waiting')) {
      return { kind: 'building', progress: mp, since: a.updated_at || null };
    }
  }

  // 3. Blocked / stuck / paused / offline host / protected / partial.
  if (hostDown) {
    return { kind: 'blocked', label: `host ${hostDown}`, since: a.updated_at || null, detail: `host ${a.host} is ${hostDown}` };
  }
  if (A.paused(a)) {
    return { kind: 'blocked', label: 'paused', since: a.paused_at || a.updated_at || null, detail: 'paused by you' };
  }
  if (A.blocked(a)) {
    const label = ask ? 'needs answer' : a.report_status === 'question' ? 'question' : 'blocked';
    const detail = clean(ask?.question || status || null);
    return { kind: 'blocked', label, since: ask?.at || a.updated_at || null, ...(detail ? { detail } : {}) };
  }
  const stuck = stuckList(a.stuck);
  if (stuck.length) {
    return { kind: 'blocked', label: 'stuck', since: stuck[0].since || a.updated_at || null, detail: clean(stuck[0].text) };
  }
  if (a.review_state === 'stuck' && a.review_sha === a.sha) {
    return { kind: 'blocked', label: 'review stuck', since: a.updated_at || null, detail: clean(review?.summary || 'review stuck after max rounds') };
  }
  if (A.reported(a) && a.protected) {
    return { kind: 'blocked', label: 'protected', since: a.updated_at || null, detail: clean(status || 'protected paths need approval') };
  }
  if (A.reported(a) && a.gate === 'partial') {
    return { kind: 'blocked', label: 'partial', since: a.updated_at || null, detail: 'partial report; delegator decides' };
  }

  // 4. Waiting on quota (queued due to reset wait, headroom/plan reserve, exhausted window, API credit, or quota park).
  if (A.queued(a) && quotaWait) {
    return {
      kind: 'quota',
      ...(quotaWait.resets_at ? { resets_at: quotaWait.resets_at } : {}),
      since: a.updated_at || null,
      ...(quotaWait.detail ? { detail: clean(quotaWait.detail) } : {}),
    };
  }

  // 5. Waiting on spec test writer vs waiting on plan dependencies.
  if (A.waiting(a)) {
    if (testWriter) {
      return { kind: 'tests', label: 'spec tests', since: testWriter.updated_at || a.updated_at || null, detail: `waiting for spec tests (${testWriter.id})` };
    }
    const deps = openDeps.length ? openDeps : dependsOn;
    return { kind: 'dep', since: a.updated_at || null, detail: deps.length ? `waiting on ${deps.join(', ')}` : 'waiting on dependencies' };
  }

  // 6. Actively merging (landing has a merge in flight).
  if (landing?.merging_since) {
    return { kind: 'merging', since: landing.merging_since };
  }

  // 7. Merge gate running or queued (container, GPU, host, or rerun).
  if (openGateJob) {
    const progress = jobProgress(openGateJob, testProgress, expectedTests, gateJobs);
    const kindNote = openGateJob.on_host ? 'host gate' : openGateJob.gpu ? 'GPU gate' : 'gate';
    const detail = openGateJob.state === 'running'
      ? clean(testProgress?.line || `${kindNote} running`)
      : `${kindNote} queued`;
    return {
      kind: 'gate',
      ...(progress ? { progress } : {}),
      since: openGateJob.claimed_at || openGateJob.created_at || a.updated_at || null,
      ...(detail ? { detail } : {}),
    };
  }
  if (A.reported(a) && status === 'gate: waiting for GPU') {
    return { kind: 'gate', since: a.updated_at || null, detail: 'waiting for GPU' };
  }

  // 8. Review in progress (🔍).
  if (review && !review.verdict) {
    return {
      kind: 'review',
      round: review.round || 1,
      verdict: null,
      since: reviewerSince || a.updated_at || null,
      ...(reviewerResetsAt ? { resets_at: reviewerResetsAt } : {}),
      ...(review.state ? { detail: clean(review.state) } : {}),
    };
  }

  // 9. Worker-requested test job running or queued.
  if (openAgentJob) {
    const progress = jobProgress(openAgentJob, testProgress, expectedTests);
    const kindNote = openAgentJob.on_host ? 'host tests' : openAgentJob.gpu ? 'GPU tests' : 'tests';
    const detail = openAgentJob.state === 'running'
      ? clean(testProgress?.line || `${kindNote} running`)
      : `${kindNote} queued`;
    return {
      kind: 'tests',
      ...(progress ? { progress } : {}),
      since: openAgentJob.claimed_at || openAgentJob.created_at || a.updated_at || null,
      ...(detail ? { detail } : {}),
    };
  }

  // 10. Reported (post-work states: CI, stacked on unmerged deps, failed gate, review verdict, ready to merge).
  if (A.reported(a)) {
    if (a.gate === 'ci') {
      return { kind: 'merging', label: 'CI', since: a.updated_at || null, detail: 'waiting for CI to merge' };
    }
    if (openDeps.length) {
      return { kind: 'dep', since: a.updated_at || null, detail: `stacked on ${openDeps.join(', ')}` };
    }
    if (gateJobs.some(j => j.report && j.report.status !== 'pass')) {
      return { kind: 'blocked', label: 'gate failed', since: a.updated_at || null, detail: 'merge gate failed' };
    }
    if (review?.verdict === 'changes') {
      return { kind: 'review', round: review.round || 1, verdict: 'changes', since: a.updated_at || null, ...(review.summary ? { detail: clean(review.summary) } : {}) };
    }
    if (review?.verdict === 'approve') {
      return { kind: 'review', round: review.round || 1, verdict: 'approve', since: a.updated_at || null, ...(review.summary ? { detail: clean(review.summary) } : {}) };
    }
    const gatePassed = gateJobs.length > 0 && gateJobs.every(j => j.report?.status === 'pass');
    if (a.gate === 'off' || gatePassed) {
      return { kind: 'merging', since: a.updated_at || null, detail: 'ready to merge' };
    }
    if (a.gate === 'tests' || a.gate === 'push') {
      return { kind: 'gate', since: a.updated_at || null };
    }
    return { kind: 'merging', label: 'done', since: a.updated_at || null };
  }

  // 11. Working while fixing requested review changes on the reviewed head (keeps 👎).
  if (A.working(a) && review?.verdict === 'changes') {
    return {
      kind: 'review',
      round: review.round || 1,
      verdict: 'changes',
      since: a.updated_at || null,
      ...(review.summary ? { detail: clean(review.summary) } : {}),
    };
  }

  // 12. Building (working, starting/spawning/restarting, or queued for a worker slot).
  const label = A.starting(a) ? 'starting' : A.queued(a) ? 'queued' : null;
  const progress = liveFlow(a.flow, nowMs) || mapProgress(map);
  const since = A.starting(a) ? (a.step_at || a.updated_at || null) : (a.updated_at || null);
  const detail = A.queued(a) ? clean(blocker) : A.starting(a) ? clean(a.step) : null;
  return {
    kind: 'building',
    ...(label ? { label } : {}),
    ...(progress ? { progress } : {}),
    since,
    ...(detail ? { detail } : {}),
  };
}
