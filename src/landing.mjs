/**
 * Landing: everything from a report to a merge (PRD "Deepen core": Landing; terms in CONTEXT.md). One entry point,
 * `advance(id, trigger)`, moves an agent toward its merge: it gathers the facts, `decide` (pure) picks the next step,
 * the step runs, and the facts are gathered again until a step waits (a gate job, a review, a hold) or ends it
 * (ready, merged). Merges go to one of three merge targets behind one seam: push to base, the GitHub PR, or the
 * local branch. Its state is one `landing` row per agent.
 *
 * Follows the reconcile.mjs ctx pattern: core injects what Landing needs; Landing never reaches into core.
 */

export function baseFailureNote(round) {
  const ids = [...new Set(round.flatMap(job => job.report?.base_failures || []))];
  return ids.length ? `; fails on base too: ${ids.join('; ')}` : '';
}

/** Landing row columns and the kv key family each was migrated from (`<family>:<agent id>`). */
export const KV_FAMILIES = {
  held: 'held-merge', // brought back after its report: {sha, why} JSON; nothing merges until it reports again
  held_gate: 'held-gate', // a gate job's result waiting for the unpause (test id)
  held_land: 'held-land', // a landing step waiting for the unpause (the reported sha)
  cleared: 'cleared', // the head that passed gate and review (plan tasks: dependents may start from it)
  allowed: 'allowed', // the head `hauptling allow` let through its protect hold
  protected_told: 'protected-told', // the head `[protected]` was emitted for
  stack_wait: 'stack-wait', // its dependency heads conflicted: it starts from base once they merged (since)
  checks_told: 'checks-told', // the head `[checks-weak]` was emitted for
  rebased: 'rebased', // the head the broker's own rebase pushed (a second conflict goes to the worker)
};
/** Besides those: `gated`, the head this report's gate jobs were asked for (a report clears it); `merging_since`. */
const COLUMNS = [...Object.keys(KV_FAMILIES), 'gated', 'merging_since'];

/**
 * Moves the kv key families into landing rows (once: the keys are deleted). Returns how many keys moved.
 * `created`: the table was just made: agents whose gate already ran on their reported head don't gate it again.
 */
export function migrate(db, { created = false } = {}) {
  let n = 0;
  for (const [col, family] of Object.entries(KV_FAMILIES)) {
    for (const { key, value } of db.prepare('SELECT key, value FROM kv WHERE key LIKE ?').all(`${family}:%`)) {
      const agent = key.slice(family.length + 1);
      db.prepare(`INSERT INTO landing (agent, ${col}) VALUES (?, ?) ON CONFLICT (agent) DO UPDATE SET ${col} = excluded.${col}`).run(agent, value);
      db.prepare('DELETE FROM kv WHERE key = ?').run(key);
      n++;
    }
  }
  if (created) {
    db.prepare(`INSERT INTO landing (agent, gated) SELECT DISTINCT t.agent, t.sha FROM tests t JOIN agents a ON a.id = t.agent AND a.sha = t.sha WHERE t.purpose = 'gate'
      ON CONFLICT (agent) DO UPDATE SET gated = excluded.gated`).run();
  }
  return n;
}

/** The landing rows: one per agent, created on first write. */
export function landingStore(db) {
  return {
    /** The agent's row (every column null when it has none). */
    get(id) {
      return db.prepare('SELECT * FROM landing WHERE agent = ?').get(id) || Object.fromEntries([['agent', id], ...COLUMNS.map(c => [c, null])]);
    },
    /** Sets some columns (null clears one). */
    set(id, fields) {
      const cols = Object.keys(fields);
      if (cols.some(c => !COLUMNS.includes(c))) throw new Error(`landing: unknown column in ${cols.join(', ')}`);
      if (!cols.length) return;
      db.prepare(`INSERT INTO landing (agent, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')}) ON CONFLICT (agent) DO UPDATE SET ${cols.map(c => `${c} = excluded.${c}`).join(', ')}`)
        .run(id, ...cols.map(c => (fields[c] == null ? null : String(fields[c]))));
    },
    /** A merge is under way (set by `merge`, cleared when it ends and when the broker starts). */
    merging: (id) => Boolean(db.prepare('SELECT merging_since FROM landing WHERE agent = ?').get(id)?.merging_since),
    /** Something waits for the unpause. */
    deferred: (id) => Boolean(db.prepare('SELECT 1 FROM landing WHERE agent = ? AND (held_gate IS NOT NULL OR held_land IS NOT NULL)').get(id)),
  };
}

/**
 * The facts `decide` reads, gathered by `createLanding` from the agent, its delegator, its gate jobs and its row.
 * @typedef {{
 *   trigger: string,
 *   awaiting: boolean,
 *   stands: boolean,
 *   brought: boolean,
 *   paused: boolean,
 *   mode: null|'push'|'ci'|'tests'|'off'|'partial'|'none',
 *   acceptPartial: boolean,
 *   github: boolean,
 *   pushToMain: boolean,
 *   pr: boolean,
 *   gate: boolean,
 *   automerge: boolean,
 *   review: null|{ order: 'before-gate'|'parallel'|'after-gate', approved: boolean, settled: boolean, requested: boolean, stuck: boolean },
 *   round: 'none'|'running'|'failed'|'passed',
 *   clear: boolean,
 *   deps: string[],
 *   protect: boolean,
 * }} Facts
 * `trigger`: what called (report, gate, review, allow, unpause, restack, rebased, gate-off, review-off; merge: the
 * user's `hauptling merge`; rule: the rules' merge). `awaiting`: reported (or paused from it), gate and merge still
 * to come. `stands`: its report stands and it isn't paused (manual merges). `brought`: given more work after its
 * report. `paused`: paused or restarting. `mode`: the agent's `gate` column. `pushToMain`: the repo's opt-in (read
 * only before a mode is chosen). `gate`, `automerge`: the delegator's. `review`: null when off. `round`: the gate jobs
 * on the reported head. `clear`: a plan task not yet marked cleared at its head. `deps`: plan tasks it waits on.
 * `protect`: its change breaks a protect rule nobody allowed.
 */

/** How the agent is gated: GitHub's checks, Hauptling's tests, nothing, or null (not chosen yet). */
export function gateKind(f) {
  if (f.acceptPartial) return 'tests';
  if (f.mode === 'push') return f.gate ? 'tests' : 'off';
  return ['ci', 'tests', 'off'].includes(f.mode) ? f.mode : null;
}

function gateRoundStatus(round) {
  if (!round.length) return 'none';
  if (round.some(x => x.report && x.report.status !== 'pass')) return 'failed';
  return round.every(x => x.report) ? 'passed' : 'running';
}

/**
 * The next step toward the merge, from the facts alone. `{ step, ... }`:
 * stop (`why`, maybe `status`), refuse (`why`: a manual merge can't go on), defer (paused: on at the unpause),
 * mode-push, open-pr, request-review, choose-mode, request-gate, clear, wait-deps, wait-protect, ready (`suffix`),
 * announce (a local repo's passed gate: the rules' merge merges it), merge (`auto`: report checks first; one that
 * holds it ends `advance` with step `held`).
 * @param {Facts} f
 */
export function decide(f) {
  if (f.trigger === 'merge' || f.trigger === 'rule') return decideManual(f);
  if (!f.awaiting) return { step: 'stop', why: 'not awaiting a merge' };
  if (f.brought) return { step: 'stop', why: 'brought back: it merges after its next report' };
  if (f.paused) return { step: 'defer' };
  const kind = gateKind(f);
  const review = f.review && !f.review.approved && !f.review.settled && !f.acceptPartial ? f.review : null;
  if (f.acceptPartial && f.github && !f.pr) return { step: 'open-pr' };
  // Before the gate: pushToMain, the PR, a review that runs first or beside it, then the gate mode.
  if (f.mode == null || (f.mode === 'push' && f.round === 'none')) {
    if (f.mode == null && f.github && f.pushToMain) return { step: 'mode-push' };
    if (f.mode == null && f.github && !f.pr) return { step: 'open-pr' };
    if (review && review.order !== 'after-gate') {
      if (review.stuck) return { step: 'stop', why: 'review stuck' }; // its status says so: left as it is
      if (!review.requested) return { step: 'request-review' };
      if (review.order === 'before-gate') return { step: 'stop', why: 'review first', status: 'review: waiting for it before the gate' };
    }
    if (f.mode == null) return { step: 'choose-mode' };
  }
  if (kind === 'tests') {
    if (f.round === 'none') return { step: 'request-gate' };
    if (f.round === 'running') return { step: 'stop', why: 'gate running' };
    if (f.round === 'failed') return { step: 'stop', why: 'gate failed' };
  }
  // The gate passed, is off, or is GitHub's: the review, then the holds.
  if (review) {
    if (review.stuck) return { step: 'stop', why: 'review stuck' };
    if (!review.requested) return { step: 'request-review' };
    return { step: 'stop', why: 'waiting for the review', ...(kind === 'tests' ? { status: 'gate passed: waiting for the review' } : {}) };
  }
  if (f.clear && kind !== 'ci') return { step: 'clear' };
  if (f.deps.length) return { step: 'wait-deps' };
  if (f.protect) return { step: 'wait-protect' };
  if (!f.automerge) return { step: 'ready', suffix: kind === 'tests' ? ' (gate tests passed)' : kind === 'ci' && f.trigger === 'review' && !f.review?.settled ? ' (review approved)' : '' };
  if (!f.github && kind === 'tests') return { step: 'announce' };
  return { step: 'merge', auto: true };
}

/** `hauptling merge` (holds and review skipped) and the rules' merge (report checks too). */
function decideManual(f) {
  if (!f.stands) return { step: 'refuse', why: 'not-reported' };
  if (f.brought) return { step: 'refuse', why: 'brought' };
  if (f.mode === 'partial' && !f.acceptPartial) return { step: 'refuse', why: 'partial' };
  if (f.deps.length) return { step: 'refuse', why: 'stacked' };
  if (f.github && !f.pr && f.mode !== 'push') return { step: 'refuse', why: 'no-pr' };
  if (f.gate && f.mode !== 'ci' && f.round !== 'passed') return { step: 'refuse', why: 'no-gate-pass' };
  return { step: 'merge', auto: f.trigger === 'rule' };
}

/** Which merge target an agent's merge goes to. */
export const targetOf = (a, github) => (a.gate === 'push' ? 'push' : github ? 'github' : 'local');

/**
 * The merge targets, each `merge(a)` pinned to the reported commit `a.sha`. A result is one of:
 * `{ merged: text }` (done here: Landing ends the agent), `{ handed: true }` (GitHub merges; poll sees it),
 * `{ moved: head }` (the branch moved past the reported commit), `{ failed: message, rework, conflict, push }`.
 * @param {{ clone: object, repoClone: object, github: object, slug: (a: object) => string|null }} deps
 *   clone: the worker's Clone; repoClone: a Clone of the host's own repo (`a.repo`); github: src/github.mjs.
 */
export function mergeTargets({ clone, repoClone, github, slug }) {
  return {
    push: {
      async merge(a) {
        const head = await clone.head(a);
        if (head !== a.sha) return { moved: head };
        let sha;
        try { sha = await clone.pushToBase(a); }
        catch (e) { return { failed: `pushing to ${a.base} failed: ${e.message}`, error: e.message, push: true }; }
        return { merged: `${a.id} pushed to ${a.base} (pushToMain)`, sha };
      },
    },
    github: {
      async merge(a) {
        const s = slug(a);
        try {
          if (a.gate === 'ci') await github.prAutoMerge(s, a.pr_number, a.sha); // GitHub's required checks still apply
          else await github.prMerge(s, a.pr_number, a.sha); // poll emits [merged]
        } catch (e) {
          // gh can fail after the merge went through (e.g. deleting the branch).
          const pr = await github.prView(s, a.pr_number).catch(() => null);
          if (pr?.state !== 'MERGED') {
            if (pr?.headRefOid && pr.headRefOid !== a.sha) return { moved: pr.headRefOid };
            return { failed: e.message, rework: true, conflict: /conflict|not mergeable|dirty/i.test(e.message) || pr?.mergeable === 'CONFLICTING' };
          }
        }
        return { handed: true };
      },
    },
    local: {
      async merge(a) {
        let checkedOut, head, sha;
        try {
          checkedOut = await repoClone.branch(a) === a.base;
          if (checkedOut && await repoClone.dirty(a)) throw new Error(`${a.base} is checked out with uncommitted changes in ${a.repo}`);
          head = await repoClone.tip(a, a.branch);
        } catch (e) { return { failed: e.message, rework: false }; }
        if (head !== a.sha) return { moved: head };
        try {
          // The commit, not the branch: it may move while this runs.
          if (checkedOut) await repoClone.mergeCommit(a, a.sha, `Merge ${a.branch}: ${a.title}`);
          else await repoClone.fastForward(a, a.sha, a.base);
          sha = await repoClone.tip(a, a.base);
        } catch (e) { return { failed: e.message, rework: true }; }
        return { merged: `${a.id} merged into ${a.base}`, sha };
      },
    },
  };
}

const MAX_STEPS = 12;

/**
 * Landing over core's state.
 * ctx: db, log, now(), emit(delegator, agent, kind, text, at?, data?), toast(id, opts), setStatus(id, text),
 * sendMail(from, to, text), update(id, fields), agentRow(id), delegatorRow(id), A (agent checks),
 * awaitingMerge(a), reportStands(a), slug(a) (GitHub owner/name or null), github, repoConfig(a), stackedNote(a),
 * reviewOf(a), approved(a), minorReviewSettled(a), requestReview(a), partialReviewClear(a), noteReviewStuckMerged(a),
 * gateRound(id, sha), requestGate(a), openDeps(a), protectOf(a),
 * protectWhy(p), releasePlan(plan), reportHeld(a), headMoved(a, head), unreadNote(a), emitUnread(a, note),
 * cleanup(a, state), reworkAgent(id, why), rebaseReported(a), gateResult(a, t, report), testGet({id}), poll(),
 * targets (mergeTargets), mailMax, statusMax, publicUrl.
 */
export function createLanding(ctx) {
  const { db, log, now, emit, update, agentRow, A } = ctx;
  const store = landingStore(db);
  db.prepare('UPDATE landing SET merging_since = NULL WHERE merging_since IS NOT NULL').run(); // died with the last process
  const status = (id, text) => ctx.setStatus(id, String(text).slice(0, ctx.statusMax));
  const canLandPartial = (a, roundStatus = gateRoundStatus(ctx.gateRound(a.id, a.sha))) => roundStatus === 'passed' && ctx.partialReviewClear(a);

  /** @returns {Facts} `memo.pushToMain`: the repo's opt-in, read by `advance` before a mode is chosen. */
  function facts(a, trigger, memo) {
    const d = ctx.delegatorRow(a.delegator);
    if (!d) throw new Error(`${a.id}: no delegator ${a.delegator}`);
    const row = store.get(a.id);
    const github = Boolean(ctx.slug(a));
    const rv = ctx.reviewOf(a);
    const atHead = a.review_sha === a.sha;
    const round = ctx.gateRound(a.id, a.sha);
    const partial = a.gate === 'partial';
    // A partial report can reuse a completed gate for the same commit. Other reports start a fresh round.
    const asked = partial || row.gated === a.sha || trigger === 'merge' || trigger === 'rule';
    const roundStatus = asked ? gateRoundStatus(round) : 'none';
    const acceptPartial = partial && canLandPartial(a, roundStatus);
    const p = ctx.protectOf(a);
    return {
      trigger,
      awaiting: !A.ended(a) && ctx.awaitingMerge(a, acceptPartial),
      stands: ctx.reportStands(a) && !A.paused(a),
      brought: Boolean(row.held),
      paused: A.paused(a) || A.restarting(a),
      mode: a.gate ?? null,
      acceptPartial,
      github,
      pushToMain: Boolean(memo.pushToMain),
      pr: Boolean(a.pr_number),
      gate: Boolean(d.gate),
      automerge: Boolean(d.automerge),
      baseNote: baseFailureNote(round),
      review: rv ? { order: rv.order, approved: ctx.approved(a), settled: ctx.minorReviewSettled(a), requested: atHead && ['reviewing', 'stuck'].includes(a.review_state), stuck: atHead && a.review_state === 'stuck' } : null,
      round: roundStatus,
      clear: Boolean(a.plan && a.role === 'impl' && a.sha && row.cleared !== a.sha),
      deps: a.plan ? ctx.openDeps(a) : [],
      protect: Boolean(p && p.sha === a.sha && row.allowed !== a.sha),
    };
  }

  const REFUSALS = {
    'not-reported': (a) => `${a.id} is ${A.shown(a)}; merge works after it reports`,
    brought: (a) => `${a.id} was given more work after its report; it merges after its next report`,
    partial: (a) => `${a.id} reported partial work; reply with what to finish (it reports again), or kill it`,
    stacked: (a, f) => `${a.id} is stacked on ${f.deps.join(', ')}: it merges after them (\`hauptling plan detach ${a.plan} ${a.task}\` drops them)`,
    'no-pr': (a) => `${a.id} has no PR yet`,
    'no-gate-pass': () => 'No passing gate test job for the reported sha (every gate job of the report, host tests included, must pass)',
  };

  const emitReady = (a, why = '') => emit(a.delegator, a.id, 'ready', `${a.id} ready to merge${why}${a.pr_url ? ` (${a.pr_url})` : ''}: run \`hauptling merge ${a.id}\` (or the dashboard's Merge button)`, now(), { sha: a.sha, pr: a.pr_number || null });

  /** Runs one step. Returns true to gather the facts again, else the result `advance` returns. */
  async function run(a, s, f) {
    switch (s.step) {
      case 'stop': if (s.status) status(a.id, s.status); return { step: 'stop', why: s.why };
      case 'refuse': throw new Error(REFUSALS[s.why](a, f));
      case 'defer': store.set(a.id, { held_land: a.sha }); return { step: 'defer' };
      case 'mode-push': update(a.id, { gate: 'push' }); return true; // Per-repo opt-in: no PR; the gate pushes to base.
      case 'open-pr': {
        const slug = ctx.slug(a);
        const body = ctx.prBody ? ctx.prBody(a) : `${a.report}${ctx.stackedNote(a)}\n\nWorker: ${a.id} (hauptling)`;
        const pr = await ctx.github.prFind(slug, a.branch) || await ctx.github.prCreate(slug, a.branch, a.base, a.title, body);
        update(a.id, { pr_url: pr.url, pr_number: pr.number });
        return true;
      }
      case 'request-review': await ctx.requestReview(a); return true;
      case 'choose-mode': {
        const checks = f.github ? await ctx.github.requiredChecks(ctx.slug(a), a.base) : [];
        // GitHub runs the checks; a review runs beside them and arms the auto-merge once it approves.
        update(a.id, { gate: checks.length ? 'ci' : f.gate ? 'tests' : 'off' });
        return true;
      }
      case 'request-gate': store.set(a.id, { gated: a.sha }); await ctx.requestGate(a, f.trigger); return { step: 'request-gate' };
      case 'clear': store.set(a.id, { cleared: a.sha }); ctx.releasePlan(a.plan); return true;
      case 'wait-deps': status(a.id, `stacked: merges after ${f.deps.join(', ')}`); return { step: 'wait-deps' };
      case 'wait-protect': {
        const p = ctx.protectOf(a);
        const why = ctx.protectWhy(p);
        status(a.id, `held: ${why}`);
        if (store.get(a.id).protected_told !== a.sha) {
          store.set(a.id, { protected_told: a.sha });
          emit(a.delegator, a.id, 'protected', `${a.id} passed, but its change ${why}: not merging. \`hauptling allow ${a.id}\` (or the dashboard's Allow) merges it; or reply to it with what to change.`, now(), { sha: a.sha, files: p.files, lines: p.lines, max: p.max });
          ctx.toast(a.id, { title: `${a.id} needs your OK to merge`, body: why, choices: [], links: null, dashboard: `${ctx.publicUrl}/` });
        }
        return { step: 'wait-protect' };
      }
      case 'ready':
        if (f.acceptPartial) status(a.id, 'ready: gate passed and review has no blocking findings');
        emitReady(a, `${s.suffix}${f.baseNote}`);
        return { step: 'ready' };
      case 'announce':
        emit(a.delegator, a.id, 'gate-passed', `${a.id} tests passed${f.baseNote}; run \`hauptling merge ${a.id}\` to merge ${a.branch} into ${a.base}`, now(), { sha: a.sha, local: true });
        return { step: 'announce' };
      case 'merge': {
        if (s.auto && await ctx.reportHeld(a)) return { step: 'held' }; // a report check holds it (it said so)
        const { failed = null, prConflict } = await merge(a) ?? {};
        const manual = f.trigger === 'merge' || f.trigger === 'rule';
        if (!failed && f.github) {
          // Hauptling's own gate passed on a PR: say so; poll then ends the agent (a manual merge always polls).
          if (!manual && a.gate === 'tests' && f.round === 'passed') emit(a.delegator, a.id, 'gate-passed', `${a.id} gate tests passed${f.baseNote}; PR ${a.pr_url} merged`, now(), { sha: a.sha, pr: a.pr_number, merged: true });
          if (manual || (a.gate !== 'ci' && a.gate !== 'push')) await ctx.poll();
        }
        return { step: 'merge', failed, ...(prConflict ? { prConflict } : {}) };
      }
      default: throw new Error(`landing: unknown step ${s.step}`);
    }
  }

  /**
   * The one entry point: moves the agent toward its merge from whatever it waits on. `trigger` says what happened
   * (see Facts). Throws only for `merge`/`rule` refusals. Returns the last step: `{ step, why?, failed? }`.
   */
  async function advance(id, trigger) {
    const memo = {};
    for (let i = 0; i < MAX_STEPS; i++) {
      const a = agentRow(id);
      if (!a) return { step: 'stop', why: 'gone' };
      if (a.gate == null && memo.pushToMain === undefined && ctx.slug(a)) memo.pushToMain = Boolean((await ctx.repoConfig(a)).pushToMain);
      const f = facts(a, trigger, memo);
      const s = decide(f);
      const r = await run(a, s, f);
      if (r !== true) return r;
    }
    log(`landing ${id}: no settled step after ${MAX_STEPS}`);
    return { step: 'stop', why: 'loop' };
  }

  /** Unpaused (or its restart is back): a gate result or a landing step that waited goes on. */
  async function resume(id) {
    const row = store.get(id);
    let gated = false; // the gate result on the current head advanced it already
    if (row.held_gate) {
      store.set(id, { held_gate: null });
      const t = ctx.testGet({ id: row.held_gate });
      gated = t.sha === agentRow(id)?.sha;
      await ctx.gateResult(agentRow(id), t, t.report).catch(e => log(`held gate ${id}: ${e.message}`));
    }
    if (row.held_land) {
      store.set(id, { held_land: null });
      const a = agentRow(id);
      if (!gated && a?.sha === row.held_land && !A.ended(a)) await advance(id, 'unpause').catch(e => log(`held merge ${id}: ${e.message}`));
    }
  }

  /**
   * Merges a reported agent's work, pinned to the reported commit, at its merge target. Emits `merged` (PRs: poll
   * does). Returns null, or the failure details (the delegator is told).
   */
  async function merge(a) {
    const current = agentRow(a.id) || a;
    if (a.gate === 'partial' && (current.gate !== a.gate || current.sha !== a.sha)) return { failed: 'the partial report changed before merge' };
    a = current;
    if (store.merging(a.id)) throw new Error(`${a.id} already has a merge in progress`);
    store.set(a.id, { merging_since: now() });
    try { return await mergeAt(a); }
    finally { store.set(a.id, { merging_since: null }); }
  }

  async function mergeAt(a) {
    const target = targetOf(a, Boolean(ctx.slug(a)));
    const r = await ctx.targets[target].merge(a);
    if (r.moved) return { failed: await ctx.headMoved(a, r.moved) };
    if (r.push) {
      ctx.reworkAgent(a.id, 'push to base failed');
      emit(a.delegator, a.id, 'gate-failed', `${a.id} tests passed but pushing to ${a.base} failed: ${r.error.slice(0, 200)}`);
      await ctx.sendMail('hauptling', a.id, `Tests passed, but your branch no longer applies on ${a.base}. Rebase onto origin/${a.base}, fix conflicts, commit, report again.`);
      return { failed: r.failed };
    }
    if (r.failed) {
      await failed(a, r.failed, r);
      return { failed: r.failed, prConflict: target === 'github' && r.conflict };
    }
    if (a.gate === 'partial') {
      update(a.id, { gate: 'tests', report_status: 'done' });
      emit(a.delegator, a.id, 'partial-merged', `${a.id} merged: the partial report was treated as done after the gate passed with no blocking review findings.`, now(), { sha: a.sha });
    }
    if (r.merged) {
      const note = ctx.unreadNote(a);
      const resolvedBy = ctx.conflictResolvedBy?.(a.id) || null;
      await ctx.cleanup(a, 'merged');
      const mergedText = r.merged + (resolvedBy ? ` (conflict resolved by ${resolvedBy})` : '')
        + (a.gate === 'push' ? baseFailureNote(ctx.gateRound(a.id, a.sha)) : '');
      emit(a.delegator, a.id, 'merged', mergedText, now(), { sha: a.sha, base: a.base, ...(resolvedBy ? { resolvedBy } : {}), ...(a.plan ? { plan: a.plan, task: a.task } : {}) });
      ctx.noteReviewStuckMerged(a);
      ctx.mainRun?.(a, r.sha);
      ctx.emitUnread(a, note);
    }
    return null;
  }

  /** A refused merge: the delegator is told, and with `rework` the worker gets it back to rebase and report again. */
  async function failed(a, message, { rework = true, conflict = false } = {}) {
    emit(a.delegator, a.id, 'merge-failed', `${a.id} merging into ${a.base} failed: ${message.slice(0, 400)}`, now(), { sha: a.sha, error: message.slice(0, 400) });
    if (rework && conflict && await ctx.rebaseReported(agentRow(a.id)).catch(e => { log(`rebase ${a.id}: ${e.message}`); return null; })) return;
    const current = agentRow(a.id);
    if (rework && !A.ended(current)) {
      if (conflict) ctx.conflictBy?.(a.id, 'implementer');
      ctx.reworkAgent(a.id, 'merge failed');
      await ctx.sendMail('hauptling', a.id, `Merge failed: ${message.slice(0, 120)}. Rebase onto origin/${a.base}, resolve conflicts, test, then report again.`.slice(0, ctx.mailMax));
    }
  }

  return { advance, resume, canLandPartial, store, merging: store.merging, held: (id) => store.get(id).held, cleared: (id) => store.get(id).cleared };
}
