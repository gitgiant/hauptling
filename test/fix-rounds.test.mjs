import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import * as A from '../src/agents.mjs';
import * as improve from '../src/improve.mjs';
import { DECISIONS_NOTE, chooseWakeMode, compactCommand, compactFocus, fixBrief, normalizeDecisions, prBody, wakeData, wakeText } from '../src/fixround.mjs';
import { settle, tempClones } from './clone-fixture.mjs';

// Lean fix rounds (PRD "Lean fix rounds"): threshold choice, /compact flow, fresh fallback with handoff note, wake line and metrics.

function fakeHost() {
  const calls = [];
  const typed = [];
  const starts = [];
  const restarts = [];
  const state = { saved: null, brief: null, decisionsFile: null, capture: '', alive: true, onType: null, reuseRestart: true, failStart: null };
  return {
    calls, typed, starts, restarts, state,
    workRoot: '/hl/work',
    async run(slot, argv, opts = {}) {
      calls.push([slot, ...argv]);
      if (argv[0] === 'cat' && argv[1].endsWith(DECISIONS_NOTE)) {
        if (state.decisionsFile == null) throw new Error('no file');
        return { stdout: state.decisionsFile };
      }
      if (argv[0] === 'cat') throw new Error('no file');
      if (argv[0] === 'sh') state.brief = opts.input;
      return { stdout: '' };
    },
    async startWorker(o) {
      if (state.failStart) {
        const err = typeof state.failStart === 'function' ? state.failStart(o) : state.failStart;
        if (err) { calls.push(['start-failed', o.slot, o.id]); throw err; }
      }
      starts.push({ ...o, brief: state.brief, unread: this.unreadAtStart?.(o.id) });
      calls.push(['start', o.slot, o.id]);
    },
    async restartWorker(o) {
      restarts.push({ ...o, brief: state.brief });
      calls.push(['restart', o.slot, o.id]);
      return state.reuseRestart;
    },
    async stopWorker(slot, id) { calls.push(['stop', slot, id]); },
    async pauseWorker(slot, id) { calls.push(['pause', slot, id]); },
    async unpauseWorker(slot, id) { calls.push(['unpause', slot, id]); },
    async tmuxType(slot, id, text) {
      typed.push([id, text]);
      if (state.onType) await state.onType(id, text);
    },
    async tmuxAlive() { return state.alive; },
    async tmuxCapture() { return state.capture; },
    async tmuxScreen(_slot, id) { return `screen of ${id}`; },
    saveSession(o) { return state.saved ?? (o.vendor === 'agy' ? [] : [`${o.vendor}/sessions/${o.sessionId}.jsonl`]); },
    restoreSession(o) { return state.saved ?? (o.vendor === 'agy' ? [] : [`${o.vendor}/sessions/x.jsonl`]); },
    dropSession(id) { calls.push(['dropSession', id]); },
    attachArgv: () => ['tmux', 'attach'],
    async hostGit() { return 'main'; },
  };
}

function fakeGithub() {
  const created = [];
  const edited = [];
  return {
    created, edited,
    gitAuthEnv: async () => ({}),
    prFind: async () => null,
    prCreate: async (slug, head, base, title, body) => { created.push({ slug, head, base, title, body }); return { url: `https://github.com/${slug}/pull/9`, number: 9 }; },
    prEdit: async (slug, n, body) => { edited.push({ slug, n, body }); },
    requiredChecks: async () => [],
    prAutoMerge: async () => {},
    prMerge: async () => {},
    prView: async () => ({ state: 'OPEN', statusCheckRollup: [] }),
  };
}

async function setup({ fixContextK = 100, slots = ['hl-w1'], compactTimeoutMs = 120, compactPollMs = 5 } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub();
  const settings = staticSettings({ flakyRerun: false, fixContextK });
  const clones = tempClones();
  const core = createCore({
    db, host, settings, clone: clones.clone, github: gh,
    keys: { ...keyStore, getKey: () => null, getBudget: () => null },
    models: () => loadModels(join(tmpdir(), 'none.json')),
    workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUNNER',
    parkDelayMs: 0, compactTimeoutMs, compactPollMs, compactReadyMs: 0,
  });
  host.unreadAtStart = (id) => db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(id).n;
  await core.call('slots.set', { slots });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = (id) => core.authenticate(row(id).token, 'ADMIN');
  const runner = core.authenticate('RUNNER', 'ADMIN');
  const claim = async () => { const j = (await core.call('test.claim', { wait: 0 }, runner)).job; return j && { ...j, agent: db.prepare('SELECT agent FROM tests WHERE id = ?').get(j.id).agent }; };
  const events = (id = null) => db.prepare(id ? 'SELECT kind, text, data FROM events WHERE agent = ? ORDER BY id' : 'SELECT kind, text, data FROM events ORDER BY id')
    .all(...(id ? [id] : [])).map(e => ({ ...e, data: e.data ? JSON.parse(e.data) : null }));
  const reportCtx = (id, pct, window = 200000, vendor = 'claude', sessionId = `sess-${id}`) =>
    core.call('usage.report', { vendor, payload: { session_id: sessionId, context_window: { used_percentage: pct, context_window_size: window, total_input_tokens: 50000, total_output_tokens: 4000 }, cost: { total_cost_usd: 1.25 } } }, who(id));

  async function spawnReported({ brief = 'implement widget', vendor = 'claude', ctxPct = null, decisions = null, park = true } = {}) {
    const { id } = await core.call('spawn', { brief, vendor, mode: 'cheapest' });
    await settle();
    await core.call('hook', { vendor, event: 'SessionStart', sessionId: `sess-${id}` }, who(id));
    if (ctxPct != null) {
      await reportCtx(id, ctxPct, 200000, vendor);
      await settle();
      // A real worker's next tool hook consumes any mid-task rotation mail before it reports.
      await core.call('hook', { vendor, event: 'PostToolUse', sessionId: `sess-${id}` }, who(id));
    }
    await core.call('report', { text: 'built widget', ...(decisions != null ? { decisions } : {}) }, who(id));
    await settle();
    if (park) {
      await core.call('hook', { vendor, event: 'Stop' }, who(id));
      await settle();
      assert.equal(A.shown(row(id)), 'parked');
    }
    return id;
  }

  return { db, host, gh, clones, core, row, who, runner, claim, events, reportCtx, spawnReported, settings };
}

test('pure helpers: normalizeDecisions caps at 15 lines and prBody adds Decisions and why section', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => `- choice ${i + 1}`).join('\n');
  const norm = normalizeDecisions(`## Decisions and why\n\n${twenty}\n`);
  assert.equal(norm.split('\n').length, 15);
  assert.equal(norm.split('\n')[0], '- choice 1');
  assert.equal(norm.split('\n').at(-1), '- choice 15');

  const body = prBody({ id: 'claude_s_12345', report: 'implemented it' }, { decisions: norm });
  assert.match(body, /^implemented it\n\n## Decisions and why\n\n- choice 1/);
  assert.match(body, /Worker: claude_s_12345 \(hauptling\)$/);

  const empty = prBody({ id: 'claude_s_12345', report: 'done' }, { decisions: '   ' });
  assert.doesNotMatch(empty, /Decisions and why/);
});

test('pure helpers: chooseWakeMode threshold, vendor compaction support, and wakeText/wakeData', () => {
  assert.deepEqual(chooseWakeMode({ vendor: 'claude', hasSession: true, contextTokens: 80000, limitK: 100, parked: true }), { mode: 'resumed' });
  assert.deepEqual(chooseWakeMode({ vendor: 'claude', hasSession: true, contextTokens: 100000, limitK: 100, parked: true }), { mode: 'resumed' });
  assert.deepEqual(chooseWakeMode({ vendor: 'claude', hasSession: true, contextTokens: null, limitK: 100, parked: true }), { mode: 'resumed' });
  assert.deepEqual(chooseWakeMode({ vendor: 'claude', hasSession: true, contextTokens: 186000, limitK: 100, parked: true, focus: 'fix gate' }), { mode: 'compact', command: '/compact fix gate' });
  assert.deepEqual(chooseWakeMode({ vendor: 'codex', hasSession: true, contextTokens: 150000, limitK: 100, parked: true, focus: 'fix review' }), { mode: 'compact', command: '/compact fix review' });
  assert.deepEqual(chooseWakeMode({ vendor: 'agy', hasSession: false, contextTokens: 150000, limitK: 100, parked: true }), { mode: 'fresh', reason: 'no-session' });
  assert.deepEqual(chooseWakeMode({ vendor: 'agy', hasSession: true, contextTokens: 150000, limitK: 100, parked: false, focus: 'fix gate' }), { mode: 'compact', command: '/compact' });
  assert.equal(compactCommand('other', 'fix'), null);
  assert.deepEqual(chooseWakeMode({ vendor: 'other', hasSession: true, contextTokens: 150000, limitK: 100, parked: false }), { mode: 'fresh', reason: 'no-compaction' });

  assert.match(wakeText({ id: 'a1', slot: 'hl-w1', unpark: true, mode: 'compacted', before: 186000, after: 32000, why: 'review requested changes' }), /compacted from 186k → 32k/);
  assert.match(wakeText({ id: 'a1', slot: 'hl-w1', unpark: true, mode: 'fresh', reason: 'compact-failed', error: 'timed out', why: 'gate failed' }), /fresh launch: compaction failed: timed out/);
  assert.deepEqual(wakeData({ mode: 'compacted', before: 186400, after: 31800 }), { mode: 'compacted', context_before: 186400, context_after: 31800 });

  const b = fixBrief({
    preamble: 'Preamble', baseBrief: 'Do the thing', why: 'review requested changes', decisions: '- kept API small',
    review: { round: 1, summary: 'fix null', findings: [{ file: 'src/x.mjs', line: 7, severity: 'blocking', text: 'null deref' }] },
    mailLines: ['[hauptling] Review round 1 requested changes (1 finding(s)): fix null', '[user] also check empty array'],
    diffStat: ' src/x.mjs | 5 +++--', base: 'main',
  });
  assert.match(b, /### Decisions and why\n\n- kept API small/);
  assert.match(b, /\[blocking\] `src\/x\.mjs:7`: null deref/);
  assert.doesNotMatch(b, /\[hauptling\] Review round 1 requested changes/);
  assert.match(b, /\[user\] also check empty array/);
  assert.match(b, /git diff origin\/main\.\.HEAD --stat/);
  assert.match(b, /src\/x\.mjs \| 5 \+\+\+--/);
  assert.match(compactFocus({ why: 'merge failed', base: 'main' }), /rebase onto main/);
});

test('handoff note at report time: --decisions or .hauptling/decisions.md goes into the PR description and updates on re-report', async () => {
  const s = await setup();
  const id = await s.spawnReported({ decisions: '- Chose sqlite kv over new table\n- Tested park/unpark edge cases' });
  assert.equal(s.gh.created.length, 1);
  assert.match(s.gh.created[0].body, /## Decisions and why\n\n- Chose sqlite kv over new table\n- Tested park\/unpark edge cases/);

  // Auto-read from .hauptling/decisions.md when report() has no explicit decisions arg.
  const s2 = await setup();
  s2.host.state.decisionsFile = '## Decisions and why\n- Read from file automatically\n';
  const id2 = await s2.spawnReported({ decisions: null });
  assert.match(s2.gh.created[0].body, /## Decisions and why\n\n- Read from file automatically/);

  // Re-report with updated decisions calls prEdit.
  s.clones.commit(id);
  await s.core.call('reply', { agent: id, text: 'tweak it' });
  await settle();
  s.clones.commit(id);
  await s.core.call('report', { text: 'tweaked', decisions: '- Updated decision after review' }, s.who(id));
  await settle();
  assert.equal(s.gh.edited.length, 1);
  assert.match(s.gh.edited[0].body, /## Decisions and why\n\n- Updated decision after review/);
  assert.ok(id2);
});

test('under fixContextK: parked worker resumes as today, no /compact, wake line says resumed', async () => {
  const s = await setup({ fixContextK: 100 });
  const id = await s.spawnReported({ ctxPct: 40 }); // 80k < 100k
  const job = await s.claim();
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 1, failed: 1, skipped: 0, failures: [], duration_s: 1 } }, s.runner);
  await settle();

  assert.equal(s.row(id).state, 'working');
  assert.equal(s.host.typed.length, 0, 'no /compact typed');
  const start = s.host.starts.at(-1);
  assert.ok(start.resumeArgv, 'session resumed');
  assert.match(start.resumeArgv.at(-1), /parked.*new mail/);
  const ev = s.events(id).filter(e => e.kind === 'unparked').at(-1);
  assert.match(ev.text, /session resumed\): gate failed/);
  assert.deepEqual(ev.data, { mode: 'resumed', context_before: 80000, context_after: 80000 });
});

test('over fixContextK: parked worker compacts via /compact <focus>, waits for context drop, delivers mail, records metrics', async () => {
  const s = await setup({ fixContextK: 100 });
  const id = await s.spawnReported({ ctxPct: 93, decisions: '- Kept parser stateless' }); // 186k > 100k
  let sawCompact = false;
  s.host.state.onType = async (agentId, text) => {
    if (text.startsWith('/compact')) {
      sawCompact = true;
      // Mail must still be unread while compaction runs.
      assert.equal(s.db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(agentId).n, 1);
      // Simulate CLI compaction dropping context from 186k (93%) to 32k (16%).
      setTimeout(() => { s.reportCtx(agentId, 16, 200000, 'claude').catch(() => {}); }, 10);
    }
  };
  const job = await s.claim();
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 2, failed: 1, skipped: 0, failures: [{ test_id: 't1' }], duration_s: 1 } }, s.runner);
  await settle(6);

  assert.equal(sawCompact, true);
  assert.equal(s.row(id).state, 'working');
  const start = s.host.starts.at(-1);
  // Interactive resume: ends with session id (no prompt before /compact).
  assert.deepEqual(start.resumeArgv.slice(-2), ['--resume', `sess-${id}`]);
  assert.equal(s.host.typed.length, 2, 'first /compact, then mail');
  assert.match(s.host.typed[0][1], /^\/compact .*gate failure/);
  assert.match(s.host.typed[1][1], /Gate test job .* fail/);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(id).n, 0);

  const ev = s.events(id).filter(e => e.kind === 'unparked').at(-1);
  assert.match(ev.text, /compacted from 186k → 32k\): gate failed/);
  assert.deepEqual(ev.data, { mode: 'compacted', context_before: 186000, context_after: 32000 });

  // Measures on ended agent record context before and after.
  await s.core.call('kill', { agent: id });
  await settle();
  const shown = improve.show(s.db, id);
  assert.equal(shown.metrics.fix_wakes.length, 1);
  assert.equal(shown.metrics.fix_wakes[0].mode, 'compacted');
  assert.equal(shown.metrics.fix_wakes[0].context_before, 186000);
  assert.equal(shown.metrics.fix_wakes[0].context_after, 32000);
});

test('over fixContextK: compaction failure falls back to fresh session with Decisions note, review findings, and diff stat', async () => {
  const s = await setup({ fixContextK: 100 });
  const id = await s.spawnReported({ brief: 'build parser', ctxPct: 90, decisions: '- Chose recursive descent\n- Avoided regex backtracking' }); // 180k
  // Add an active round-1 review verdict requesting changes on the current sha.
  const sha = s.row(id).sha;
  s.db.prepare("UPDATE agents SET review_state = 'changes', review_round = 1, review_sha = ? WHERE id = ?").run(sha, id);
  s.db.prepare("INSERT INTO reviews (agent, reviewer, round, sha, verdict, summary, findings, at) VALUES (?, 'rev_1', 1, ?, 'changes', 'Edge case on empty input', ?, ?)")
    .run(id, sha, JSON.stringify([{ file: 'src/parser.mjs', line: 42, severity: 'blocking', text: 'throws on empty string' }]), new Date().toISOString());
  // Compaction fails: CLI reports error on screen.
  s.host.state.onType = async (_agentId, text) => {
    if (text.startsWith('/compact')) s.host.state.capture = 'Error: failed to compact conversation';
  };
  await s.core.call('mail.send', { from: 'hauptling', to: id, text: 'Review round 1 requested changes: Edge case on empty input' });
  await settle(6);

  assert.equal(s.row(id).state, 'working');
  assert.equal(s.row(id).session_id, null, 'fresh session cleared old session_id');
  assert.equal(s.host.restarts.length, 1, 'restarted fresh after compaction failed');
  const fresh = s.host.restarts[0];
  assert.equal(fresh.resumeArgv, undefined);
  assert.match(fresh.brief, /build parser/);
  assert.match(fresh.brief, /### Decisions and why\n\n- Chose recursive descent\n- Avoided regex backtracking/);
  assert.match(fresh.brief, /throws on empty string/);
  assert.doesNotMatch(fresh.brief, /\[hauptling\] Review round 1 requested changes/, 'review mail line not duplicated alongside formatted review');
  assert.match(fresh.brief, /git diff origin\/main\.\.HEAD --stat/);
  assert.match(fresh.brief, /work\/.*txt/); // real diff stat from tempClones
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(id).n, 0, 'mail marked seen once written into fresh brief');
  const ev = s.events(id).filter(e => e.kind === 'unparked').at(-1);
  assert.match(ev.text, /fresh launch: compaction failed/);
  assert.equal(ev.data.mode, 'fresh');
  assert.equal(ev.data.reason, 'compact-failed');
  assert.equal(ev.data.context_before, 180000);
  assert.equal(ev.data.context_after, 0);
});

test('parked agy (no saved session) wakes fresh with handoff note and diff stat, marking brief mail seen', async () => {
  const s = await setup({ fixContextK: 100 });
  const id = await s.spawnReported({ brief: 'agy feature', vendor: 'agy', ctxPct: 75, decisions: '- Used streaming reader' });
  await s.core.call('reply', { agent: id, text: 'handle EOF cleanly' });
  await settle();

  const start = s.host.starts.at(-1);
  assert.equal(start.resumeArgv, undefined);
  assert.equal(start.unread, 0, 'mail already marked seen before fresh session starts');
  assert.match(start.brief, /agy feature/);
  assert.match(start.brief, /### Decisions and why\n\n- Used streaming reader/);
  assert.match(start.brief, /handle EOF cleanly/);
  assert.match(start.brief, /git diff origin\/main\.\.HEAD --stat/);
  // SessionStart and Stop hooks must not redeliver the mail that was already put in the fresh brief.
  const startHook = await s.core.call('hook', { vendor: 'agy', event: 'SessionStart', sessionId: `sess-fresh-${id}` }, s.who(id));
  assert.doesNotMatch(startHook.context || '', /handle EOF cleanly/);
  const stopHook = await s.core.call('hook', { vendor: 'agy', event: 'Stop' }, s.who(id));
  assert.deepEqual(stopHook, {});
  const ev = s.events(id).filter(e => e.kind === 'unparked').at(-1);
  assert.match(ev.text, /fresh launch: no saved session/);
  assert.equal(ev.data.mode, 'fresh');
});

test('still-running reported implementer woken over fixContextK compacts in place before mail delivery (also when deferred at Stop)', async () => {
  const s = await setup({ fixContextK: 50 }); // 50k threshold
  const id = await s.spawnReported({ brief: 'in-place fix', ctxPct: 60, decisions: '- Kept queue FIFO', park: false }); // 120k > 50k, idle=0 (turn finishing)
  s.host.state.onType = async (agentId, text) => {
    if (text.startsWith('/compact')) {
      setTimeout(() => { s.reportCtx(agentId, 15, 200000, 'claude').catch(() => {}); }, 10); // drops to 30k
    }
  };
  // Gate fails while worker is still finishing its reporting turn (idle = 0).
  const job = await s.claim();
  await s.core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 0, failed: 1, skipped: 0, failures: [], duration_s: 1 } }, s.runner);
  await settle();
  // Stop hook arrives: instead of blocking with mail at 120k context, it defers to wake() which compacts first.
  const stopRes = await s.core.call('hook', { vendor: 'claude', event: 'Stop' }, s.who(id));
  assert.deepEqual(stopRes, {});
  await settle(6);

  assert.equal(s.host.typed.length, 2);
  assert.match(s.host.typed[0][1], /^\/compact .*gate failure/);
  assert.match(s.host.typed[1][1], /Gate test job .* fail/);
  const ev = s.events(id).filter(e => e.kind === 'woken').at(-1);
  assert.match(ev.text, /woken \(compacted from 120k → 30k\): gate failed/);
  assert.deepEqual(ev.data, { mode: 'compacted', context_before: 120000, context_after: 30000 });
});

test('still-running reported implementer: compaction timeout falls back to fresh restart with handoff note', async () => {
  const s = await setup({ fixContextK: 50 });
  const id = await s.spawnReported({ brief: 'timeout fallback task', ctxPct: 70, decisions: '- Preserved wire format', park: false }); // 140k
  s.db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(id);
  // No usage drop → compaction times out → fresh restart in place.
  await s.core.call('reply', { agent: id, text: 'fix header alignment' });
  await settle(8);

  assert.equal(s.host.restarts.length, 1);
  assert.equal(s.host.restarts[0].resumeArgv, undefined);
  assert.match(s.host.restarts[0].brief, /### Decisions and why\n\n- Preserved wire format/);
  assert.match(s.host.restarts[0].brief, /fix header alignment/);
  const ev = s.events(id).filter(e => e.kind === 'woken').at(-1);
  assert.match(ev.text, /woken \(fresh: compaction failed: compaction timed out\)/);
  assert.equal(ev.data.mode, 'fresh');
  assert.equal(ev.data.context_before, 140000);
  assert.equal(ev.data.context_after, 0);
});

test('codex over fixContextK: polls codexUsage for context_tokens drop during compaction', async () => {
  const s = await setup({ fixContextK: 100 });
  let codexTokens = 160000;
  s.host.codexUsage = async () => ({ info: { model_context_window: 200000, total_token_usage: { input_tokens: 160000, output_tokens: 5000 }, last_token_usage: { total_tokens: codexTokens } } });
  const { id } = await s.core.call('spawn', { brief: 'codex task', vendor: 'codex', mode: 'cheapest' });
  await settle();
  await s.core.call('hook', { vendor: 'codex', event: 'SessionStart', sessionId: `sess-${id}` }, s.who(id));
  await s.core.poll();
  await settle();
  await s.core.call('hook', { vendor: 'codex', event: 'PostToolUse', sessionId: `sess-${id}` }, s.who(id));
  await s.core.call('report', { text: 'codex done', decisions: '- Used codex layout' }, s.who(id));
  await settle();
  await s.core.call('hook', { vendor: 'codex', event: 'Stop' }, s.who(id));
  await settle();
  assert.equal(A.shown(s.row(id)), 'parked');

  s.host.state.onType = async (_agentId, text) => {
    if (text.startsWith('/compact')) setTimeout(() => { codexTokens = 28000; }, 10);
  };
  await s.core.call('reply', { agent: id, text: 'also check null case' });
  await settle(6);

  assert.equal(s.host.typed.length, 2);
  assert.match(s.host.typed[0][1], /^\/compact /);
  assert.match(s.host.typed[1][1], /also check null case/);
  const ev = s.events(id).filter(e => e.kind === 'unparked').at(-1);
  assert.match(ev.text, /compacted from 160k → 28k/);
  assert.deepEqual(ev.data, { mode: 'compacted', context_before: 160000, context_after: 28000 });
});

test('sendMail/reply returns before over-threshold compaction finishes (detached fix wake), and unpause does not block', async () => {
  const s = await setup({ fixContextK: 50, compactTimeoutMs: 5000, compactPollMs: 10 });
  const id = await s.spawnReported({ brief: 'async compact task', ctxPct: 75, decisions: '- Kept wake async', park: false }); // 150k > 50k
  s.db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(id);

  let compactStarted = false;
  let compactDelivered = false;
  s.host.state.onType = async (_agentId, text) => {
    if (text.startsWith('/compact')) compactStarted = true;
    else if (text.includes('fix the race')) compactDelivered = true;
  };

  const t0 = Date.now();
  await s.core.call('reply', { agent: id, text: 'fix the race' });
  const elapsed = Date.now() - t0;

  assert.ok(elapsed < 1000, `reply must return before compaction finishes (took ${elapsed} ms)`);
  assert.equal(compactDelivered, false, 'mail not delivered yet while compaction is still running');

  // Let detached compaction send /compact, then drop context so it finishes.
  await settle(2);
  assert.equal(compactStarted, true, 'detached wake sent /compact');
  assert.equal(compactDelivered, false, 'still waiting for context drop');
  await s.reportCtx(id, 14, 200000, 'claude'); // 28k
  await settle(3);

  assert.equal(compactDelivered, true, 'mail delivered once detached compaction finished');
  const ev = s.events(id).filter(e => e.kind === 'woken').at(-1);
  assert.match(ev.text, /compacted from 150k → 28k/);

  // Frozen (paused running) reported implementer woken on unpause also runs compaction detached without blocking unpause.
  const s2 = await setup({ fixContextK: 50, compactTimeoutMs: 5000, compactPollMs: 10 });
  const id2 = await s2.spawnReported({ brief: 'paused fix task', ctxPct: 75, park: false });
  s2.db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(id2);
  const job2 = await s2.claim();
  await s2.core.call('pause', { agent: id2 });
  await s2.core.call('test.report', { id: job2.id, report: { sha: job2.sha, status: 'fail', passed: 0, failed: 1, skipped: 0, failures: [], duration_s: 1 } }, s2.runner);
  await settle();

  const t1 = Date.now();
  await s2.core.call('unpause', { agent: id2 });
  assert.ok(Date.now() - t1 < 1000, 'unpause returns before compaction finishes');
  await settle(2);
  assert.equal(s2.host.typed.length, 1);
  assert.match(s2.host.typed[0][1], /^\/compact .*gate failure/);
  await s2.reportCtx(id2, 12, 200000, 'claude'); // 24k
  await settle(3);
  assert.equal(s2.host.typed.length, 2);
  assert.match(s2.host.typed[1][1], /Gate test job .* fail/);
});

test('fresh fix brief excludes stale review findings after approval or after a newer reported commit', async () => {
  // Case 1: round 1 changes, then round 2 approved → fresh wake for reply must NOT show round 1 findings.
  const s1 = await setup({ fixContextK: 100 });
  const id1 = await s1.spawnReported({ brief: 'approved feature', vendor: 'agy', ctxPct: 80, decisions: '- Kept schema flat' });
  const sha1 = s1.row(id1).sha;
  s1.db.prepare("INSERT INTO reviews (agent, reviewer, round, sha, verdict, summary, findings, at) VALUES (?, 'rev_1', 1, ?, 'changes', 'Old issue', ?, ?)")
    .run(id1, sha1, JSON.stringify([{ file: 'src/old.mjs', line: 9, severity: 'blocking', text: 'stale finding from round 1' }]), new Date().toISOString());
  s1.db.prepare("INSERT INTO reviews (agent, reviewer, round, sha, verdict, summary, findings, at) VALUES (?, 'rev_2', 2, ?, 'approve', 'Looks good', '[]', ?)")
    .run(id1, sha1, new Date().toISOString());
  s1.db.prepare("UPDATE agents SET review_state = 'approved', review_round = 2, review_sha = ? WHERE id = ?").run(sha1, id1);

  await s1.core.call('reply', { agent: id1, text: 'rebase onto latest main' });
  await settle();
  const brief1 = s1.host.starts.at(-1).brief;
  assert.doesNotMatch(brief1, /stale finding from round 1/);
  assert.doesNotMatch(brief1, /Old issue/);
  assert.match(brief1, /rebase onto latest main/);

  // Case 2: round 1 changes on shaA, worker fixes and re-reports shaB, then gate fails on shaB before round 2 review.
  const s2 = await setup({ fixContextK: 100 });
  const id2 = await s2.spawnReported({ brief: 're-reported feature', vendor: 'agy', ctxPct: 80, decisions: '- Fixed round 1' });
  const shaA = s2.row(id2).sha;
  s2.db.prepare("INSERT INTO reviews (agent, reviewer, round, sha, verdict, summary, findings, at) VALUES (?, 'rev_1', 1, ?, 'changes', 'Round 1 bug', ?, ?)")
    .run(id2, shaA, JSON.stringify([{ file: 'src/a.mjs', line: 3, severity: 'blocking', text: 'already fixed in shaB' }]), new Date().toISOString());
  s2.db.prepare("UPDATE agents SET review_state = 'changes', review_round = 1, review_sha = ? WHERE id = ?").run(shaA, id2);
  // Simulate worker re-reporting a newer commit shaB (review_sha still points to shaA).
  s2.clones.commit(id2);
  const shaB = s2.clones.head(id2);
  s2.db.prepare('UPDATE agents SET sha = ? WHERE id = ?').run(shaB, id2);
  await s2.core.call('reply', { agent: id2, text: 'gate failed on shaB' });
  await settle();
  const brief2 = s2.host.starts.at(-1).brief;
  assert.doesNotMatch(brief2, /already fixed in shaB/);
  assert.doesNotMatch(brief2, /Round 1 bug/);
  assert.match(brief2, /gate failed on shaB/);
});

test('pausing during detached compaction preserves a retryable wake on unpause without another CLI hook', async () => {
  const s = await setup({ fixContextK: 50, compactTimeoutMs: 5000, compactPollMs: 10 });
  const id = await s.spawnReported({ brief: 'pause mid compact', ctxPct: 75, park: false }); // 150k > 50k
  s.db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(id);

  let compactCount = 0;
  s.host.state.onType = async (_agentId, text) => {
    if (text.startsWith('/compact')) compactCount += 1;
  };

  await s.core.call('reply', { agent: id, text: 'fix after pause' });
  await settle(2);
  assert.equal(compactCount, 1, 'initial /compact was typed');
  assert.equal(s.host.typed.length, 1);

  // Pause after /compact was typed and let the compaction poll observe the pause.
  await s.core.call('pause', { agent: id });
  await settle(3);
  assert.equal(s.row(id).idle, 1, 'idle restored so unpause can retry wake');
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(id).n, 1, 'mail still unread while paused');
  assert.equal(s.host.typed.length, 1, 'mail not delivered while paused');

  // Unpause: no CLI hook arrives; wake() must retry compaction and deliver the unread mail.
  await s.core.call('unpause', { agent: id });
  await settle(2);
  assert.equal(compactCount, 2, 'unpause retried /compact');
  await s.reportCtx(id, 14, 200000, 'claude'); // 28k <= 50k
  await settle(3);

  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(id).n, 0, 'mail delivered after unpause');
  assert.match(s.host.typed.at(-1)[1], /fix after pause/);
  const ev = s.events(id).filter(e => e.kind === 'woken').at(-1);
  assert.match(ev.text, /compacted from 150k → 28k/);

  // If context already dropped under threshold before unpause, unpause delivers directly without compacting again.
  const s2 = await setup({ fixContextK: 50, compactTimeoutMs: 5000, compactPollMs: 10 });
  const id2 = await s2.spawnReported({ brief: 'pause after drop', ctxPct: 75, park: false });
  s2.db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(id2);
  await s2.core.call('reply', { agent: id2, text: 'deliver directly on unpause' });
  await settle(2);
  await s2.core.call('pause', { agent: id2 });
  await settle(3);
  assert.equal(s2.row(id2).idle, 1);
  // Context dropped to 20k before unpause.
  await s2.reportCtx(id2, 10, 200000, 'claude');
  await s2.core.call('unpause', { agent: id2 });
  await settle(2);
  assert.equal(s2.db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(id2).n, 0);
  assert.match(s2.host.typed.at(-1)[1], /deliver directly on unpause/);
  const ev2 = s2.events(id2).filter(e => e.kind === 'woken').at(-1);
  assert.match(ev2.text, /woken \(resumed\)/);
});

test('failed fresh fix launch restores its brief mail to unread (direct startWorker and restartWorker=false fallback)', async () => {
  // Case 1: parked agy fresh launch where startWorker throws.
  const s1 = await setup({ fixContextK: 100 });
  const { id: id1 } = await s1.core.call('spawn', { brief: 'fresh failure task', vendor: 'agy', mode: 'cheapest' });
  await settle();
  await s1.core.call('hook', { vendor: 'agy', event: 'SessionStart', sessionId: `sess-${id1}` }, s1.who(id1));
  await s1.core.call('mail.send', { from: 'user', to: id1, text: 'earlier already-seen note' });
  const consumed = await s1.core.call('hook', { vendor: 'agy', event: 'Stop', sessionId: `sess-${id1}` }, s1.who(id1));
  assert.match(consumed.block || '', /earlier already-seen note/);
  await s1.reportCtx(id1, 75, 200000, 'agy');
  await s1.core.call('report', { text: 'done', decisions: '- Kept state simple' }, s1.who(id1));
  await settle();
  await s1.core.call('hook', { vendor: 'agy', event: 'Stop' }, s1.who(id1));
  await settle();
  assert.equal(A.shown(s1.row(id1)), 'parked');

  s1.host.state.failStart = new Error('docker start failed');
  await s1.core.call('reply', { agent: id1, text: 'must remain unread after launch error' });
  await settle(4);

  assert.equal(A.shown(s1.row(id1)), 'failed');
  const mail1 = s1.db.prepare('SELECT text, seen_at FROM mail WHERE recipient = ? ORDER BY id').all(id1);
  const oldRow1 = mail1.find(m => m.text === 'earlier already-seen note');
  const newRow1 = mail1.find(m => m.text === 'must remain unread after launch error');
  assert.ok(oldRow1.seen_at, 'previously seen mail stays seen');
  assert.equal(newRow1.seen_at, null, 'fresh brief mail restored to unread after startWorker threw');

  // Retrying fresh unpark rebuilds the brief with the restored request and marks it seen on success.
  s1.host.state.failStart = null;
  s1.db.prepare("UPDATE agents SET state = 'done', container = 'none' WHERE id = ?").run(id1);
  await s1.core.call('mail.send', { from: 'user', to: id1, text: 'second ping' });
  await settle(4);
  const retryStart = s1.host.starts.at(-1);
  assert.match(retryStart.brief, /must remain unread after launch error/);
  assert.match(retryStart.brief, /second ping/);
  assert.equal(s1.db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(id1).n, 0);

  // Case 2: in-place fresh launch after compaction failure where restartWorker returns false and startWorker throws.
  const s2 = await setup({ fixContextK: 50 });
  const id2 = await s2.spawnReported({ brief: 'in-place launch failure', ctxPct: 70, decisions: '- Kept retries safe', park: false });
  s2.db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(id2);
  s2.host.state.reuseRestart = false;
  s2.host.state.onType = async (_agentId, text) => {
    if (text.startsWith('/compact')) s2.host.state.capture = 'Error: failed to compact conversation';
  };
  s2.host.state.failStart = new Error('replacement startWorker boom');

  await s2.core.call('reply', { agent: id2, text: 'preserve me on in-place failure' });
  await settle(6);

  assert.equal(s2.host.restarts.length, 1, 'restartWorker was tried and returned false');
  assert.ok(s2.host.calls.some(c => c[0] === 'start-failed' && c[2] === id2), 'startWorker fallback was tried and threw');
  const unread2 = s2.db.prepare('SELECT text FROM mail WHERE recipient = ? AND seen_at IS NULL').all(id2);
  assert.deepEqual(unread2.map(m => m.text), ['preserve me on in-place failure']);
  assert.equal(s2.events(id2).filter(e => e.kind === 'woken').length, 0, 'no woken event emitted when launch failed');
});
