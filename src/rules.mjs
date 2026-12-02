// Rules engine (PRD "Software Factory", part 3 "Deterministic core"): routine events get a fixed action from the
// broker instead of a delegator's turn. Pure decisions here; core.mjs runs the action and keeps the counts.
// A rule reads the event's typed `data`, never its prose; an event without the fields it needs gets no rule.

/**
 * `[failed]` causes by pattern (the failure text is a CLI's or Docker's, so these are the one place text is read:
 * classifying a foreign error message is exactly what a fixed table can do). First match wins.
 */
export const FAILURE_CLASSES = [
  { cls: 'disk', re: /no space left on device|disk (quota|full)|ENOSPC/i },
  { cls: 'oom', re: /out of memory|OOMKilled|exit(ed)? (code )?137\b|cannot allocate memory|ENOMEM/i },
  { cls: 'rate', re: /rate.?limit|too many requests|\b429\b|usage limit|quota exceeded|overloaded/i },
  { cls: 'network', re: /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network (is )?unreachable|TLS handshake|temporary failure in name resolution|\b50[234]\b/i },
];
/** The failure class of an error text, or null. */
export function classifyFailure(text) {
  const s = String(text ?? '');
  return FAILURE_CLASSES.find(c => c.re.test(s))?.cls ?? null;
}

/** Stuck causes (reconcile/watch) that `unstick` may clear. */
export const UNSTICK_CAUSES = ['prompt on screen', 'stalled', 'quiet', 'background work', 'idle without report'];

/**
 * Per rule: its action, how many times it may fire for one agent, and a delay before acting (ms).
 * `respawn` follows `start` once that is spent; `wake` means no action: the event wakes the delegator (and toasts).
 */
export const RULES = {
  exited: { action: 'restart', limit: 1 },
  start: { action: 'restart', limit: 1 },
  respawn: { action: 'respawn', limit: 1 },
  network: { action: 'restart', limit: 3, delayMs: 60e3 },
  rate: { action: 'restart', limit: 3, delayMs: 5 * 60e3 },
  oom: { action: 'restart', limit: 1 },
  disk: { action: 'wake', limit: Infinity },
  unstick: { action: 'unstick', limit: 1 },
  merge: { action: 'merge', limit: 3 },
  // A failed gate job the decision model calls flaky or infra (calibrated; PRD "Decision models") is rerun once.
  'gate-rerun': { action: 'rerun', limit: 1 },
  'test-rounds': { action: 'keep-going', limit: 1 },
  // Map tasks (part 5): a partial script map or batch hands its leftovers to one follow-up worker; a lost follow-up is
  // spawned again once (its counts go along), so its delegator or planner hears only when it is lost twice.
  leftovers: { action: 'followup', limit: 1 },
  'leftovers-lost': { action: 'followup', limit: 1 },
};

/** Words for the event line: "[exited] … → restarted (rules)". */
export const DONE_WORDS = { rerun: 'rerunning the gate job once', restart: 'restarting', respawn: 'respawning as a new agent', unstick: 'running unstick', merge: 'merging', 'keep-going': 'answered "Keep going"', followup: 'a follow-up takes the leftovers' };

/**
 * The rule for an event, or null. `count(rule)` is how often that rule already fired for this agent.
 * Returns { rule, action, delayMs, key } — `key` is the counter to bump (per agent; `unstick` per cause).
 */
export function ruleFor({ kind, data, count = () => 0 }) {
  if (!data || data.noRule) return null;
  const pick = (rule, key = rule) => {
    const r = RULES[rule];
    if (!r || count(key) >= r.limit) return null;
    return { rule, action: r.action, delayMs: r.delayMs || 0, key };
  };
  // A lost leftovers follow-up is spawned again once: the second one (`followupGen` 2) lost wakes. Its counts end
  // with it (a killed agent's kv is cleared), so the generation, not the count, is what stops a third.
  const followupLost = () => (data.leftovers && !(data.followupGen > 1) ? pick('leftovers-lost') : null);
  switch (kind) {
    case 'exited': return pick('exited');
    case 'failed': {
      if (data.cause === 'start-stuck' || data.cause === 'no-cli') return pick('start') || pick('respawn');
      const cls = data.class || classifyFailure(data.error);
      return (cls ? pick(cls) : null) || followupLost();
    }
    case 'killed': case 'closed': return followupLost();
    case 'report': return data.status === 'partial' && data.leftovers ? pick('leftovers') : null;
    case 'stuck': return UNSTICK_CAUSES.includes(data.cause) ? pick('unstick', `unstick:${data.cause}`) : null;
    case 'gate-passed': return data.local ? pick('merge') : null;
    case 'gate-failed': return data.classBy === 'decision' && ['flaky', 'infra'].includes(data.class) ? pick('gate-rerun') : null;
    case 'test-rounds': return pick('test-rounds');
    default: return null;
  }
}
