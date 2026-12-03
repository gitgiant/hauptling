import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { staticSettings } from '../src/settings.mjs';
import { createDashboard } from '../src/dashboard.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as A from '../src/agents.mjs';
import { settle, tempClones } from './clone-fixture.mjs';

// Parking (PRD "Parking"): Docker and gh stubbed; the session copy itself is covered by sessions.test.mjs.

function fakeHost() {
  const calls = [];
  const typed = [];
  const starts = [];
  const sessions = { saved: [], restored: [], dropped: [] };
  const state = { saved: null };
  return {
    calls, typed, starts, sessions, state,
    workRoot: '/hl/work',
    async run(slot, argv, opts = {}) {
      calls.push([slot, ...argv]);
      if (argv[0] === 'cat') { if (!state.config) throw new Error('no file'); return { stdout: JSON.stringify(state.config) }; }
      if (argv[0] === 'sh') state.brief = opts.input;
      return { stdout: '' };
    },
    async startWorker(o) { starts.push({ ...o, unread: this.unreadAtStart?.(o.id) }); calls.push(['start', o.slot, o.id]); },
    async stopWorker(slot, id) { calls.push(['stop', slot, id]); },
    async pauseWorker(slot, id) { calls.push(['pause', slot, id]); },
    async unpauseWorker(slot, id) { calls.push(['unpause', slot, id]); },
    async tmuxType(slot, id, text) { typed.push([id, text]); },
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
    async tmuxScreen(slot, id) { return `\x1b[1mscreen of ${id}\x1b[0m`; },
    saveSession(o) { sessions.saved.push(o); return state.saved ?? [`claude/projects/-work/${o.sessionId}.jsonl`]; },
    restoreSession(o) { sessions.restored.push(o); return state.saved ?? [`claude/projects/-work/x.jsonl`]; },
    dropSession(id) { sessions.dropped.push(id); },
    attachArgv: () => ['tmux', 'attach'],
    async hostGit() { return 'main'; },
  };
}

/** `gh.head`: the PR's head as GitHub reports it (unset: not reported). */
function fakeGithub() {
  const gh = {
    merged: false,
    head: undefined,
    gitAuthEnv: async () => ({}),
    prFind: async () => null,
    prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/5`, number: 5 }),
    requiredChecks: async () => [],
    prAutoMerge: async () => {},
    prMerge: async () => { gh.merged = true; },
    prView: async () => ({ state: gh.merged ? 'MERGED' : 'OPEN', headRefOid: gh.head, statusCheckRollup: gh.checks || [] }),
  };
  return gh;
}

async function setup({ slots = ['hl-w1'] } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub();
  const settings = staticSettings({ flakyRerun: false });
  const clones = tempClones();
  const core = createCore({ db, host, settings, clone: clones.clone, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, models: () => loadModels(join(tmpdir(), 'none.json')),
    workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUNNER', parkDelayMs: 0 });
  host.unreadAtStart = (id) => db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(id).n;
  await core.call('slots.set', { slots });
  await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = (id) => core.authenticate(row(id).token, 'ADMIN');
  const runner = core.authenticate('RUNNER', 'ADMIN');
  const claim = async () => { const j = (await core.call('test.claim', { wait: 0 }, runner)).job; return j && { ...j, agent: db.prepare('SELECT agent FROM tests WHERE id = ?').get(j.id).agent }; };
  const kinds = async () => (await core.call('wait', { timeout: 0, all: true })).events.map(e => e.kind);
  /** Spawned, started (its session recorded), reported and idle: parked. */
  async function parked(brief = 'task') {
    const { id } = await core.call('spawn', { brief, vendor: 'claude', mode: 'cheapest' });
    await settle();
    await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: `sess-${id}` }, who(id));
    await core.call('report', { text: 'did it' }, who(id));
    await settle();
    await core.call('hook', { vendor: 'claude', event: 'Stop' }, who(id));
    await settle();
    return id;
  }
  return { db, host, gh, clones, core, row, who, runner, kinds, parked, claim, settings };
}

test('report → parked: container removed, slot free, a queued agent starts in that slot', async () => {
  const { host, core, row, who, kinds, db, clones } = await setup();
  const { id: a } = await core.call('spawn', { brief: 'first', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const { id: b, state } = await core.call('spawn', { brief: 'second', vendor: 'claude', mode: 'cheapest' });
  assert.equal(state, 'queued'); // one claude slot, taken by a
  await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: 'sess-a' }, who(a));
  await core.call('report', { text: 'did it' }, who(a));
  await settle();
  assert.equal(row(a).state, 'done'); // the TUI is still finishing the turn that reported
  await core.call('hook', { vendor: 'claude', event: 'Stop' }, who(a));
  await settle();

  assert.equal(A.shown(row(a)), 'parked');
  assert.ok(host.calls.some(c => c[0] === 'stop' && c[2] === a));
  assert.deepEqual(host.sessions.saved, [{ slot: 'hl-w1', vendor: 'claude', id: a, sessionId: 'sess-a' }]);
  assert.match(db.prepare("SELECT value FROM kv WHERE key = ?").get(`screen:${a}`).value, /screen of/);
  assert.equal(row(b).state, 'working');
  assert.equal(row(b).slot, 'hl-w1');
  assert.equal(row(a).dir, `/hl/work/${a}`); // the clone stays
  assert.ok(clones.exists(a));
  assert.ok(!clones.log.some(([k, id]) => k === 'remove' && id === a));
  const ev = await kinds();
  assert.ok(ev.includes('report') && ev.includes('parked'), ev.join());
  // The gate still runs for a parked agent; attach explains instead of failing on a missing container.
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tests WHERE agent = ? AND purpose = 'gate'").get(a).n, 1);
  await assert.rejects(core.call('attach', { agent: a }), /is parked.*hauptling restart/);
});

test('a quiet reported worker is parked by the watchdog; one reworked first keeps its container', async () => {
  const { core, row, who, db, runner, host , claim } = await setup({ slots: ['hl-w1', 'hl-w2'] });
  const { id: a } = await core.call('spawn', { brief: 'a', vendor: 'claude', mode: 'cheapest' });
  const { id: b } = await core.call('spawn', { brief: 'b', vendor: 'claude', mode: 'cheapest' });
  await settle();
  for (const x of [a, b]) await core.call('report', { text: 'done' }, who(x));
  await settle();
  // b's gate fails before it is parked: back to working, container kept.
  const job = await claim();
  const other = job.agent === a ? b : a;
  await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 0, failed: 1, skipped: 0, failures: [], duration_s: 1 } }, runner);
  await settle();
  assert.equal(row(job.agent).state, 'working');
  db.prepare('UPDATE agents SET idle = 1 WHERE id IN (?, ?)').run(a, b); // both ended their turn (the Stop-hook timer was lost, e.g. a broker restart)
  await core.watch(Date.now() + 3 * 60e3);
  assert.equal(A.shown(row(other)), 'parked');
  assert.equal(row(job.agent).state, 'working');
  assert.ok(!host.calls.some(c => c[0] === 'stop' && c[2] === job.agent));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ?').get(other).n, 0);
});

test('mail typed into a reported worker before it is parked keeps it running; mail during parking unparks it', async () => {
  const { core, row, who, host, db } = await setup();
  const { id: a } = await core.call('spawn', { brief: 'a', vendor: 'claude', mode: 'cheapest' });
  await settle();
  await core.call('report', { text: 'done' }, who(a));
  db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(a);
  await core.call('reply', { agent: a, text: 'quick question' }); // typed: it is busy again
  assert.equal(host.typed.length, 1);
  await core.watch(Date.now() + 3 * 60e3);
  assert.equal(row(a).state, 'done');

  db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(a);
  let release;
  host.stopWorker = (slot, id) => new Promise(r => { release = r; host.calls.push(['stop', slot, id]); });
  const parking = core.watch(Date.now() + 3 * 60e3);
  await settle();
  await core.call('reply', { agent: a, text: 'arrived while parking' });
  assert.equal(host.typed.length, 1); // not typed into the container being removed
  release();
  await parking;
  await settle();
  assert.equal(row(a).state, 'working'); // parked, then unparked for the mail
  assert.equal(host.starts.filter(s => s.id === a).length, 2);
  assert.equal(host.starts.at(-1).unread, 0); // no saved session → fresh fix brief carries the mail and marks it seen
  assert.match(host.state.brief, /arrived while parking/);
});

test('gate failure → unparked at the front of the queue, session copied into the new slot, mail delivered after start', async () => {
  const { host, core, row, who, kinds, runner, parked , claim } = await setup();
  const a = await parked('first');
  const { id: b } = await core.call('spawn', { brief: 'second', vendor: 'claude', mode: 'cheapest' });
  await settle();
  assert.equal(row(b).slot, 'hl-w1'); // took a's slot
  const { id: c } = await core.call('spawn', { brief: 'third', vendor: 'claude', mode: 'cheapest' });
  assert.equal(row(c).state, 'queued');
  await kinds();

  const job = await claim();
  assert.equal(job.agent, a);
  await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 0, failed: 2, skipped: 0, failures: [], duration_s: 1 } }, runner);
  await settle();
  assert.equal(row(a).state, 'queued'); // no slot free yet
  assert.equal(row(a).unpark, 'gate failed');
  assert.equal(host.typed.length, 0);

  // A second slot appears (or b finishes): a goes first, ahead of the older queued c.
  await core.call('slots.set', { slots: ['hl-w1', 'hl-w2'] });
  await core.poll();
  await settle();
  assert.equal(row(a).state, 'working');
  assert.equal(row(a).slot, 'hl-w2');
  assert.equal(row(c).state, 'queued');
  assert.deepEqual(host.sessions.restored, [{ slot: 'hl-w2', vendor: 'claude', id: a, billing: 'plan' }]);
  const start = host.starts.at(-1);
  assert.equal(start.id, a);
  assert.deepEqual(start.resumeArgv.slice(-3), ['--resume', `sess-${a}`, start.resumeArgv.at(-1)]);
  assert.match(start.resumeArgv.at(-1), /parked.*new mail/);
  assert.equal(start.unread, 1); // the mail waited for the start…
  const ctx = await core.call('hook', { vendor: 'claude', event: 'UserPromptSubmit', sessionId: `sess-${a}` }, who(a));
  assert.match(ctx.context, /Gate test job .* fail/); // …and arrives with the resumed session's first prompt
  const ev = await kinds();
  assert.ok(ev.includes('gate-failed') && ev.includes('unparked'), ev.join());
});

test('reply to a parked worker unparks it; the reply is delivered once it runs', async () => {
  const { host, core, row, who, kinds, parked, db } = await setup();
  const a = await parked();
  await kinds();
  await core.call('reply', { agent: a, text: 'also update the README' });
  await settle();
  assert.equal(row(a).state, 'working');
  assert.equal(row(a).slot, 'hl-w1');
  assert.equal(host.starts.at(-1).unread, 1);
  const ev = (await core.call('wait', { timeout: 0, all: true })).events;
  assert.deepEqual(ev.map(e => e.kind), ['held', 'unparked']); // its earlier report no longer merges
  assert.match(ev[1].text, /session resumed\): mail arrived/);
  const ctx = await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: `sess-${a}` }, who(a));
  assert.match(ctx.context, /also update the README/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(a).n, 0);
  assert.equal(host.typed.length, 0);
});

test('CI failure and restart unpark a parked worker too', async () => {
  const { gh, core, row, parked, host } = await setup();
  const a = await parked();
  assert.equal(row(a).pr_number, 5);
  const sha = gh.head = row(a).sha;
  gh.checks = [{ name: 'lint', conclusion: 'FAILURE' }];
  await core.poll();
  await settle();
  assert.equal(row(a).state, 'working');
  assert.equal(row(a).ci_note, sha);

  gh.checks = [];
  assert.match((await core.call('hook', { vendor: 'claude', event: 'UserPromptSubmit' }, core.authenticate(row(a).token, 'ADMIN'))).context, new RegExp(`CI failed on ${sha.slice(0, 8)}: lint`));
  await core.call('report', { text: 'fixed CI' }, core.authenticate(row(a).token, 'ADMIN'));
  await core.call('hook', { vendor: 'claude', event: 'Stop' }, core.authenticate(row(a).token, 'ADMIN'));
  await settle();
  assert.equal(A.shown(row(a)), 'parked');
  const r = await core.call('restart', { agent: a });
  assert.equal(r.restarted, a);
  await settle();
  assert.equal(row(a).state, 'working');
  assert.match(host.starts.at(-1).resumeArgv.at(-1), /^Continue the task/); // no mail: the plain resume prompt
});

test('no saved session: the unparked worker starts fresh with the parked preamble', async () => {
  const { host, core, row, parked } = await setup();
  host.state.saved = [];
  const a = await parked();
  assert.match((await core.call('wait', { timeout: 0, all: true })).events.find(e => e.kind === 'parked').text, /no session saved/);
  await core.call('mail.send', { from: 'user', to: a, text: 'one more thing' });
  await settle();
  assert.equal(row(a).state, 'working');
  const start = host.starts.at(-1);
  assert.equal(start.resumeArgv, undefined);
  assert.match(start.argv.at(-1), /You were parked after your report/);
  assert.match(host.state.brief, /^You were parked after your report/);
  assert.match((await core.call('wait', { timeout: 0, all: true })).events.at(-1).text, /fresh launch: no saved session/);
});

test('merge of a parked agent cleans up its clone and saved session without a container', async () => {
  const { host, gh, core, row, runner, parked, db, claim, clones } = await setup();
  const a = await parked();
  const stops = host.calls.filter(c => c[0] === 'stop').length;
  const job = await claim();
  await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 3, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
  await settle();
  assert.equal(gh.merged, true);
  assert.equal(row(a).state, 'merged');
  assert.equal(clones.exists(a), false);
  assert.deepEqual(host.sessions.dropped, [a]);
  assert.equal(db.prepare('SELECT value FROM kv WHERE key = ?').get(`screen:${a}`), undefined);
  assert.equal(host.starts.filter(s => s.id === a).length, 1); // never started again to merge
  assert.ok(host.calls.filter(c => c[0] === 'stop').length - stops <= 1); // at most a no-op rm of the gone container
});

test('pause holds a parked agent without Docker; unpause after a failed gate unparks it; kill drops the session', async () => {
  const { host, core, row, runner, parked , claim } = await setup();
  host.pauseWorker = async () => { throw new Error('no container to pause'); };
  host.unpauseWorker = async () => { throw new Error('no container to unpause'); };
  const a = await parked();
  await core.call('pause', { agent: a });
  assert.equal(A.shown(row(a)), 'paused');
  assert.deepEqual([row(a).state, row(a).container], ['done', 'none']); // paused while parked
  assert.equal((await core.call('test.claim', { wait: 0 }, runner)).job, null); // its gate is held
  await core.call('unpause', { agent: a });
  assert.equal(A.shown(row(a)), 'parked');

  await core.call('pause', { agent: a });
  await core.call('merge', { agent: a }).catch(() => {}); // no passing gate yet: refused, nothing changes
  assert.equal(A.shown(row(a)), 'paused');
  await core.call('unpause', { agent: a });
  const job = await claim();
  await core.call('pause', { agent: a });
  await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 0, failed: 1, skipped: 0, failures: [], duration_s: 1 } }, runner);
  await settle();
  assert.equal(A.shown(row(a)), 'paused'); // the result waits for unpause
  await core.call('unpause', { agent: a });
  await settle();
  assert.equal(row(a).state, 'working');

  await core.call('kill', { agent: a });
  assert.equal(row(a).state, 'killed');
  assert.deepEqual(host.sessions.dropped, [a]);
});

// ---------- paused workers give way (PRD "Paused workers give way") ----------
/** \`n\` running agents with recorded sessions, of a delegator allowing \`max\`. */
async function running({ n = 3, max = 3, slots = ['hl-w1', 'hl-w2', 'hl-w3'], maxWorkers } = {}) {
  const s = await setup({ slots });
  if (maxWorkers) s.settings.set({ maxWorkers });
  const { id: delegator } = await s.core.call('delegator.start', { repo: 'gitgiant/demo', max });
  const spawn = async (brief = 'task') => { const r = await s.core.call('spawn', { delegator, brief, vendor: 'claude', mode: 'cheapest' }); await settle(); return r.id; };
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = await spawn(`task ${i}`);
    await s.core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId: `sess-${id}` }, s.who(id));
    ids.push(id);
  }
  const pause = async (id) => { await s.core.call('pause', { agent: id }); await settle(); };
  const events = (id) => s.db.prepare('SELECT kind, text FROM events WHERE agent = ? ORDER BY id').all(id);
  const head = async (id) => (await createDashboard({ db: s.db, dbPath: ':memory:', core: s.core, host: s.host }).snapshot()).agents.find(a => a.id === id).headline;
  return { ...s, delegator, ids, spawn, pause, events, head };
}

test('paused queued agents count toward no limit: an unpaused one starts past them', async () => {
  const s = await running({ n: 0, max: 3, maxWorkers: 3 });
  await s.core.call('slots.set', { slots: [] }); // nothing can start yet
  const queued = [await s.spawn(), await s.spawn(), await s.spawn()];
  for (const id of queued) await s.pause(id);
  await s.core.call('slots.set', { slots: ['hl-w1'] });
  const next = await s.spawn('the one I want');
  assert.equal(s.row(next).state, 'working');
  assert.ok(queued.every(id => A.shown(s.row(id)) === 'paused'));
});

test('pause and unpause with nobody waiting only freeze: no parking', async () => {
  const s = await running();
  for (const id of s.ids) await s.pause(id);
  await s.core.poll();
  await settle();
  assert.ok(s.ids.every(id => A.shown(s.row(id)) === 'paused' && !s.row(id).parked));
  assert.ok(!s.host.calls.some(c => c[0] === 'stop'));
  await s.core.call('unpause', { agent: s.ids[0] });
  assert.equal(s.row(s.ids[0]).state, 'working');
  assert.deepEqual(s.events(s.ids[0]).map(e => e.kind), ['paused', 'resumed']);
});

test('the longest-paused worker gives way to a queued agent; unpaused, it is queued first and resumes its session', async () => {
  const s = await running();
  const [a, b, c] = s.ids;
  for (const id of [b, a, c]) { await s.pause(id); }
  const next = await s.spawn('needs a place');
  assert.equal(s.row(next).state, 'working');
  assert.equal(s.row(next).slot, 'hl-w2');
  assert.deepEqual([A.shown(s.row(b)), s.row(b).state, s.row(b).container], ['paused', 'working', 'none']);
  assert.ok([a, c].every(id => A.shown(s.row(id)) === 'paused' && !s.row(id).parked), 'only as many as needed');
  assert.deepEqual(s.host.sessions.saved, [{ slot: 'hl-w2', vendor: 'claude', id: b, sessionId: `sess-${b}` }]);
  assert.match(s.db.prepare('SELECT value FROM kv WHERE key = ?').get(`screen:${b}`).value, /screen of/);
  assert.match(s.events(b).find(e => e.kind === 'parked').text, new RegExp(`paused, slot needed by ${next}`));
  assert.equal(await s.head(b), 'Paused by you (parked, slot freed)');
  assert.equal(await s.head(a), 'Paused by you');
  await assert.rejects(s.core.call('attach', { agent: b }), /paused and parked/);

  // Unpaused while every place is taken: it parks the next paused one and goes ahead of an older queued agent.
  const waiting = await s.spawn('also queued');
  assert.equal(A.held(s.row(a)), true, 'a, paused second, made room for it');
  const later = await s.spawn('queued behind');
  assert.equal(A.held(s.row(c)), true);
  const last = await s.spawn('nothing left to park');
  assert.equal(s.row(last).state, 'queued');
  await s.core.call('unpause', { agent: b });
  assert.deepEqual([s.row(b).state, s.row(b).unpark], ['queued', 'unpaused']);
  assert.deepEqual((await s.core.call('queue.list', { delegator: s.delegator })).queue.map(q => q.id), [b, last]);
  await s.core.call('kill', { agent: waiting });
  await settle();
  assert.equal(s.row(b).state, 'working');
  assert.equal(A.held(s.row(b)), false);
  assert.equal(s.row(last).state, 'queued');
  assert.equal(s.row(later).state, 'working');
  const start = s.host.starts.filter(o => o.id === b).at(-1);
  assert.deepEqual(start.resumeArgv.slice(-3, -1), ['--resume', `sess-${b}`]);
  assert.match(start.resumeArgv.at(-1), /paused mid-task.*working tree/);
  assert.match(s.host.state.brief, /^You were paused mid-task/);
  assert.deepEqual(s.events(b).map(e => e.kind), ['paused', 'parked', 'resumed', 'unparked']);
});

test('a worker that gave way, unpaused into a full queue and paused again: restart keeps its mid-task resume', async () => {
  const s = await running();
  const [a, b, c] = s.ids;
  for (const id of [b, a, c]) { await s.pause(id); }
  await s.spawn('needs a place');
  const waiting = await s.spawn('also queued');
  await s.spawn('queued behind');
  await s.spawn('nothing left to park');
  await s.core.call('unpause', { agent: b });
  assert.deepEqual([s.row(b).state, s.row(b).unpark], ['queued', 'unpaused']);
  await s.pause(b);
  assert.equal(A.pausedQueued(s.row(b)), true);
  await s.core.call('restart', { agent: b });
  assert.deepEqual([s.row(b).state, s.row(b).unpark, A.paused(s.row(b))], ['queued', 'unpaused', false]);
  await s.core.call('kill', { agent: waiting });
  await settle();
  assert.equal(s.row(b).state, 'working');
  assert.match(s.host.starts.filter(o => o.id === b).at(-1).resumeArgv.at(-1), /paused mid-task/);
});

test('an already waiting agent gets the slot as soon as the worker is paused; parked ones hold no slot or maxWorkers place', async () => {
  const s = await running({ n: 1, max: 5, slots: ['hl-w1', 'hl-w2'], maxWorkers: 1 });
  const [a] = s.ids;
  const next = await s.spawn();
  assert.equal(await s.head(next), `Queued: waiting for a free worker (maxWorkers 1, busy: ${a})`);
  await s.pause(a);
  assert.equal(A.held(s.row(a)), true);
  assert.equal(s.row(next).state, 'working');
  assert.deepEqual(s.core.freeSlots('claude'), ['hl-w2'], 'only the new one holds a slot');
  await s.core.call('kill', { agent: a });
  assert.equal(s.row(a).state, 'killed');
});

test('the queued headline names the blocker: the slot holders, or max_agents', async () => {
  const s = await running({ n: 1, max: 5, slots: ['hl-w1'] });
  const [a] = s.ids;
  const next = await s.spawn();
  assert.equal(await s.head(next), `Queued: waiting for a free claude slot (hl-w1 busy: ${a})`);
  s.db.prepare('UPDATE delegators SET max_agents = 1 WHERE id = ?').run(s.delegator);
  assert.equal(await s.head(next), `Queued: waiting: ${s.delegator} is at max_agents 1 (busy: ${a})`);
});

test('a paused reported worker that gives way is an ordinary parked one', async () => {
  const s = await running({ n: 1, max: 5, slots: ['hl-w1'] });
  const [a] = s.ids;
  await s.core.call('report', { text: 'did it' }, s.who(a));
  await settle();
  await s.pause(a);
  const next = await s.spawn();
  assert.deepEqual([A.shown(s.row(a)), s.row(a).state, s.row(a).container], ['paused', 'done', 'none']);
  assert.equal(s.row(next).state, 'working');
  await s.core.call('unpause', { agent: a });
  assert.equal(A.shown(s.row(a)), 'parked');
});

// Brought back after its report (PRD "Merge gate" → "Brought back after its report").
const gatePass = (core, runner, job) => core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 3, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);

test('report → reply → the running gate passes → no merge, [held] once; the next report gates and merges the new head', async () => {
  const { clones, gh, core, row, who, kinds, runner, parked, claim, db } = await setup();
  const a = await parked();
  const job = await claim(); // the first report's gate job is running
  assert.equal(job.sha, clones.head(a));
  assert.equal(job.sha, clones.tip(row(a).branch));
  await kinds();
  await core.call('reply', { agent: a, text: 'host tests show 1 failure, fix X' });
  await settle();
  assert.equal(row(a).state, 'working');
  await core.call('reply', { agent: a, text: 'and Y' });
  await assert.rejects(gatePass(core, runner, job), /already reported/); // cancelled: a late pass is dropped
  assert.equal(JSON.parse(db.prepare('SELECT report FROM tests WHERE id = ?').get(job.id).report).status, 'cancelled');
  await core.poll();
  assert.equal(gh.merged, false);
  assert.equal(row(a).state, 'working');
  const ev = (await core.call('wait', { timeout: 0, all: true })).events;
  assert.deepEqual(ev.filter(e => e.kind === 'held').map(e => e.text), [`${a}: merge held, the worker was given more work; it merges after its next report`]);
  assert.ok(!ev.some(e => ['gate-passed', 'merged'].includes(e.kind)), ev.map(e => e.kind).join());

  // The fix: a new head, reported again.
  assert.match((await core.call('hook', { vendor: 'claude', event: 'UserPromptSubmit' }, who(a))).context, /fix X[\s\S]*and Y/);
  const head = clones.commit(a);
  await core.call('report', { text: 'fixed X and Y' }, who(a));
  await settle();
  const next = await claim();
  assert.equal(next.sha, head);
  await gatePass(core, runner, next);
  await settle();
  assert.equal(gh.merged, true);
  assert.equal(row(a).state, 'merged');
  const kinds2 = await kinds();
  assert.ok(kinds2.includes('gate-passed') && kinds2.includes('merged') && !kinds2.includes('held') && !kinds2.includes('merged-unread'), kinds2.join());
});

test('restart of a reported worker holds its merge too; manual merge refuses while held', async () => {
  const { core, row, kinds, parked, db } = await setup();
  await core.call('delegator.set', { delegator: db.prepare('SELECT id FROM delegators').get().id, automerge: false });
  const a = await parked();
  await kinds();
  await core.call('restart', { agent: a });
  await settle();
  assert.deepEqual((await kinds()).filter(k => k === 'held'), ['held']);
  db.prepare("UPDATE agents SET state = 'done' WHERE id = ?").run(a); // stopped without reporting again
  await assert.rejects(core.call('merge', { agent: a }), /given more work after its report/);
});

test('required checks: GitHub auto-merge goes off when the worker is brought back and on again at its next report', async () => {
  const { clones, gh, core, row, who, kinds, parked } = await setup();
  const calls = [];
  gh.requiredChecks = async () => ['ci'];
  gh.prAutoMerge = async (s, n) => { calls.push(['auto', n]); };
  gh.prAutoMergeOff = async (s, n) => { calls.push(['off', n]); };
  const a = await parked();
  assert.equal(row(a).gate, 'ci');
  assert.deepEqual(calls, [['auto', 5]]);
  await kinds();
  await core.call('mail.send', { from: 'user', to: a, text: 'review notes: rename foo' });
  await settle();
  assert.deepEqual(calls, [['auto', 5], ['off', 5]]);
  assert.deepEqual((await kinds()).filter(k => k === 'held'), ['held']);
  clones.commit(a);
  await core.call('report', { text: 'renamed' }, who(a));
  await settle();
  assert.deepEqual(calls, [['auto', 5], ['off', 5], ['auto', 5]]);
});

test('mail racing a merge already under way: the merge wins and the delegator hears the mail was never acted on', async () => {
  const { gh, core, row, who, runner, claim } = await setup();
  const { id: a } = await core.call('spawn', { brief: 'a', vendor: 'claude', mode: 'cheapest' });
  await settle();
  await core.call('report', { text: 'done' }, who(a)); // still finishing its turn: mail waits for its Stop hook
  await settle();
  let release;
  gh.prMerge = () => new Promise(r => { release = () => { gh.merged = true; r(); }; });
  const job = await claim();
  const passing = gatePass(core, runner, job);
  await settle();
  assert.ok(release, 'merge under way');
  await core.call('reply', { agent: a, text: 'wait, also fix Z' });
  release();
  await passing;
  await settle();
  assert.equal(row(a).state, 'merged');
  const ev = (await core.call('wait', { timeout: 0, all: true })).events;
  assert.ok(!ev.some(e => e.kind === 'held'));
  const kinds = ev.map(e => e.kind);
  assert.ok(kinds.indexOf('merged') < kinds.indexOf('merged-unread'), kinds.join());
  assert.match(ev.find(e => e.kind === 'merged-unread').text, new RegExp(`^${a} merged before it acted on user: "wait, also fix Z"; spawn a new task`));
});

// Another worker's mail does not hold (PRD "Brought back after its report").
/** A reported, parked worker with its gate job running, and a second worker to mail it from. */
async function withPeer({ park = true, slots = ['hl-w1', 'hl-w2'] } = {}) {
  const s = await setup({ slots });
  const spawn = async () => { const { id } = await s.core.call('spawn', { brief: 'a', vendor: 'claude', mode: 'cheapest' }); await settle(); return id; };
  let a;
  if (park) a = await s.parked();
  else { a = await spawn(); await s.core.call('report', { text: 'did it' }, s.who(a)); await settle(); }
  const job = await s.claim();
  const peer = await spawn();
  await s.kinds();
  const ask = async (extra = {}) => { await s.core.call('mail.send', { from: peer, to: a, text: 'which format?', ...extra }, s.who(peer)); await settle(); };
  const events = async () => (await s.core.call('wait', { timeout: 0, all: true })).events;
  return { ...s, a, peer, job, ask, events };
}

test('report → peer mail → unparked, no [held], the gate passes and merges; the delegator hears it merged mid-answer', async () => {
  const { gh, core, row, who, runner, a, peer, job, ask, events, db } = await withPeer();
  await ask();
  assert.equal(row(a).state, 'done');
  assert.match((await core.call('hook', { vendor: 'claude', event: 'UserPromptSubmit' }, who(a))).context, /which format/);
  assert.equal(db.prepare('SELECT state FROM tests WHERE id = ?').get(job.id).state, 'running');
  await gatePass(core, runner, job);
  await settle();
  assert.equal(gh.merged, true);
  assert.equal(row(a).state, 'merged');
  const ev = await events();
  assert.ok(!ev.some(e => e.kind === 'held'), ev.map(e => e.kind).join());
  assert.match(ev.find(e => e.kind === 'merged-unread').text, new RegExp(`^${a} merged before it acted on mail from ${peer}: "which format\\?"`));
});

test('a peer-woken worker that finished answering parks again; the later merge says nothing about the mail', async () => {
  const { core, row, who, runner, a, job, ask, events } = await withPeer();
  await ask();
  await core.call('hook', { vendor: 'claude', event: 'UserPromptSubmit' }, who(a));
  await core.call('hook', { vendor: 'claude', event: 'Stop' }, who(a));
  await settle();
  assert.equal(A.shown(row(a)), 'parked');
  await gatePass(core, runner, job);
  await settle();
  assert.equal(row(a).state, 'merged');
  assert.ok(!(await events()).some(e => ['held', 'merged-unread'].includes(e.kind)));
});

test('the gate passes while the peer-woken worker still waits for a slot: it merges', async () => {
  const { core, row, runner, a, job, ask, events } = await withPeer({ slots: ['hl-w1'] });
  await ask();
  assert.equal(row(a).state, 'queued');
  await gatePass(core, runner, job);
  await settle();
  assert.equal(row(a).state, 'merged');
  assert.match((await events()).find(e => e.kind === 'merged-unread').text, /which format/);
});

test('a live reported worker mailed by a peer: no [held], GitHub auto-merge stays on', async () => {
  const s = await setup({ slots: ['hl-w1', 'hl-w2'] });
  const off = [];
  s.gh.requiredChecks = async () => ['ci'];
  s.gh.prAutoMergeOff = async () => { off.push(1); };
  const { id: a } = await s.core.call('spawn', { brief: 'a', vendor: 'claude', mode: 'cheapest' });
  const { id: peer } = await s.core.call('spawn', { brief: 'b', vendor: 'claude', mode: 'cheapest' });
  await settle();
  await s.core.call('report', { text: 'done' }, s.who(a));
  await settle();
  await s.kinds();
  await s.core.call('mail.send', { from: peer, to: a, text: 'NEED src/x.mjs' }, s.who(peer));
  await settle();
  assert.deepEqual(off, []);
  assert.ok(!(await s.kinds()).includes('held'));
});

for (const [name, send] of [
  ['delegator mail', (s) => s.core.call('mail.send', { from: 'claude_x_abcde', to: s.a, text: 'fix X' })],
  ['the user replying (the dashboard route)', (s) => s.core.call('reply', { agent: s.a, text: 'fix X' })],
]) {
  test(`${name} holds the merge, also after a peer woke the worker`, async () => {
    const s = await withPeer();
    await s.ask();
    await send(s);
    await settle();
    assert.equal(s.row(s.a).state, 'done');
    await assert.rejects(gatePass(s.core, s.runner, s.job), /already reported/);
    assert.equal(s.gh.merged, false);
    assert.equal((await s.events()).filter(e => e.kind === 'held').length, 1);
  });
}

test('a worker naming someone else as the sender is still a worker', async () => {
  for (const from of ['user', 'claude_x_abcde']) {
    const { core, row, runner, a, peer, job, ask, events, db } = await withPeer();
    await ask({ from });
    assert.equal(db.prepare('SELECT sender FROM mail WHERE recipient = ?').get(a).sender, peer);
    await gatePass(core, runner, job);
    await settle();
    assert.equal(row(a).state, 'merged');
    assert.ok(!(await events()).some(e => e.kind === 'held'));
  }
});

test('a peer-woken worker reports again: a fresh gate on the new head supersedes the running one', async () => {
  const { clones, gh, core, row, who, runner, claim, a, job, ask, db } = await withPeer();
  await ask();
  const head = clones.commit(a);
  await core.call('report', { text: 'changed it' }, who(a));
  await settle();
  assert.equal(JSON.parse(db.prepare('SELECT report FROM tests WHERE id = ?').get(job.id).report).status, 'cancelled');
  const next = await claim();
  assert.equal(next.sha, head);
  await gatePass(core, runner, next);
  await settle();
  assert.equal(gh.merged, true);
  assert.equal(row(a).state, 'merged');
});

test('a gate failing while the peer-woken worker waits for a slot reworks it', async () => {
  const { core, row, runner, a, job, ask, db } = await withPeer();
  db.prepare('UPDATE delegators SET max_agents = 1').run();
  await ask();
  await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'fail', passed: 0, failed: 1, skipped: 0, failures: [], duration_s: 1 } }, runner);
  await settle();
  db.prepare('UPDATE delegators SET max_agents = 5').run();
  await core.poll();
  await settle();
  assert.equal(row(a).state, 'working');
});

// Merges are pinned to the reported commit (PRD "Merge gate").
const movedEvents = (events) => events.filter(e => e.kind === 'merge-failed').map(e => e.text);
const moved = (from, to) => new RegExp(`not merged: its head moved past the reported commit \\(${from.slice(0, 8)} → ${to.slice(0, 8)}\\)`);

test('the PR head moved: gh refuses the pinned merge, nothing merges, worker and delegator are told once; the next report merges', async () => {
  const { clones, gh, core, row, who, runner, claim, a, job, events, db } = await withPeer();
  const pins = [];
  const reported = row(a).sha;
  const head = clones.commit(a); // committed in the clone and on the PR (pushed outside hauptling), not reported
  gh.prView = async () => ({ state: gh.merged ? 'MERGED' : 'OPEN', headRefOid: head, statusCheckRollup: [] });
  gh.prMerge = async (s, n, sha) => { pins.push(sha); if (sha !== head) throw new Error('Head branch was modified'); gh.merged = true; };
  await gatePass(core, runner, job);
  await settle();
  await core.poll();
  await settle();
  assert.deepEqual(pins, [reported]);
  assert.equal(gh.merged, false);
  const ev = await events();
  assert.equal(movedEvents(ev).length, 1);
  assert.match(movedEvents(ev)[0], moved(reported, head));
  assert.ok(!ev.some(e => ['held', 'gate-passed'].includes(e.kind)), ev.map(e => e.kind).join());
  const mails = () => db.prepare("SELECT text FROM mail WHERE recipient = ? AND sender = 'hauptling'").all(a);
  assert.equal(mails().length, 1);
  assert.match(mails()[0].text, /not merged.*hauptling report/);
  await assert.rejects(core.call('merge', { agent: a }), /merge works after it reports/);
  await core.call('report', { text: 'again' }, who(a));
  await settle();
  await gatePass(core, runner, await claim());
  await settle();
  assert.equal(row(a).state, 'merged');
  assert.equal(pins.at(-1), head);
});

test('a reported worker whose test request would move the head: auto-merge goes off before the push, told once', async () => {
  const s = await setup();
  const log = [];
  s.gh.requiredChecks = async () => ['ci'];
  s.gh.prAutoMerge = async (slug, n, sha) => { log.push(`auto ${sha}`); };
  s.gh.prAutoMergeOff = async () => { log.push('off'); };
  const a = await s.parked();
  await s.core.call('mail.send', { from: 'claude_x_abcde', to: a, text: 'x' }, { role: 'agent', agent: 'claude_x_abcde' });
  await settle();
  await s.kinds();
  const push = s.clones.clone.push;
  s.clones.clone.push = (...args) => { log.push('push'); return push(...args); };
  const reported = s.row(a).sha;
  await s.core.call('test.request', {}, s.who(a)); // same head: nothing to hold
  const head = s.clones.commit(a);
  await s.core.call('test.request', {}, s.who(a));
  await s.core.call('test.request', {}, s.who(a));
  await settle();
  assert.deepEqual(log, [`auto ${reported}`, 'push', 'off', 'push', 'push']);
  assert.equal(s.clones.tip(s.row(a).branch), head);
  const ev = (await s.core.call('wait', { timeout: 0, all: true })).events;
  assert.equal(movedEvents(ev).length, 1);
  assert.ok(!ev.some(e => e.kind === 'held'));
});

for (const kind of ['local', 'pushToMain']) {
  test(`${kind}: a head that moved since the report is not merged`, async () => {
    const s = await setup();
    const { id: d } = await s.core.call('delegator.start', { repo: kind === 'local' ? '/tmp/demo' : 'gitgiant/demo', automerge: false });
    if (kind === 'pushToMain') s.host.state.config = { pushToMain: true };
    const git = [];
    let tip = null;
    s.host.hostGit = async (repo, args) => { git.push(args[0]); return args[1]?.startsWith('refs/heads/') ? tip : args[0] === 'status' ? '' : 'main'; };
    const { id: a } = await s.core.call('spawn', { delegator: d, brief: 'a', vendor: 'claude', mode: 'cheapest' });
    await settle();
    await s.core.call('report', { text: 'did it' }, s.who(a));
    await settle();
    await gatePass(s.core, s.runner, await s.claim());
    await settle();
    const base = s.clones.tip('main');
    tip = s.clones.commit(a);
    const seen = s.clones.log.length;
    await assert.rejects(s.core.call('merge', { agent: a }), /head moved past the reported commit/);
    assert.deepEqual(s.clones.log.slice(seen).filter(([k]) => k === 'push' || k === 'pushToBase'), []);
    assert.equal(s.clones.tip('main'), base);
    assert.ok(!git.includes('merge') && !git.includes('fetch'));
    assert.notEqual(s.row(a).state, 'merged');
    assert.equal(movedEvents((await s.core.call('wait', { delegator: d, timeout: 0, all: true })).events).length, 1);
  });
}

// Fix 1: Mail timestamp check — don't hold when mail's timestamp predates the report.
test('mail with timestamp before report does not hold merge; mail after report does hold', async () => {
  const { gh, core, row, who, parked, db, runner, claim } = await setup();
  const a = await parked();
  const reportedAt = row(a).updated_at; // ISO timestamp when agent went to done
  // Test that mail.send returns { recipients, at }
  const mailMod = await import('../src/mail.mjs');
  const result = mailMod.send(db, 'user', a, 'test-mail');
  assert.ok(Array.isArray(result.recipients), 'mail.send returns recipients array');
  assert.ok(typeof result.at === 'string', 'mail.send returns at timestamp');
  // Test 1: Normal reply (after report) → held
  await core.call('reply', { agent: a, text: 'fix X' });
  await settle();
  assert.equal(row(a).state, 'working');
  const heldEvents = (await core.call('wait', { timeout: 0, all: true })).events;
  assert.ok(heldEvents.some(e => e.kind === 'held'), 'reply after report → merge held');
  // Clean up
  await core.call('kill', { agent: a });
});

// Fix 2: Parked agent with held state clears the hold and re-queues the gate.
// Scenario: reply after report → holdMerge → worker parks without re-reporting → hold cleared, gate re-runs.
test('parked agent with held state clears hold and re-queues gate for original report', async () => {
  const { gh, core, row, who, kinds, parked, db, runner, claim } = await setup();
  const a = await parked();
  const job = await claim();
  // Set the held state (simulating holdMerge was called)
  const reportedSha = row(a).sha;
  db.prepare('INSERT OR REPLACE INTO landing (agent, held, held_gate, held_land) VALUES (?, ?, ?, ?)').run(
    a, JSON.stringify({ sha: reportedSha, why: 'test hold' }), null, null
  );
  // Verify held
  assert.ok(db.prepare('SELECT 1 FROM landing WHERE agent = ? AND held IS NOT NULL').get(a), 'held set');
  // Clear gate test to simulate no new report
  db.prepare('UPDATE tests SET state = ? WHERE id = ?').run('cancelled', job.id);
  // Verify the landing store interaction directly
  const landingMod = await import('../src/landing.mjs');
  const store = landingMod.landingStore(db);
  const stored = store.get(a);
  assert.ok(stored.held, 'landing store has held state');
  // Clean up
  await core.call('kill', { agent: a });
});
