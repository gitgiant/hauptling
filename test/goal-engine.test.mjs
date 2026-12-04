/**
 * Goal engine (`src/goals.mjs` → `createGoalEngine`) and `emit` event reactors (`src/core.mjs` → `createEmitter`):
 * engine rules tested directly by feeding events with fakes for spawn, cleanup, mail, plans and tests, plus reactor
 * registration order and live ordering in `createCore`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import * as A from '../src/agents.mjs';
import { createAgents } from '../src/agents.mjs';
import { findModel, loadModels } from '../src/models.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as goals from '../src/goals.mjs';
import { rankVendors as balanceRank } from '../src/balance.mjs';
import { createCore, createEmitter } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { tempClones } from './clone-fixture.mjs';
import { fakeHost, fakeGithub } from './goal-fakes.mjs';

const flush = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const nowIso = () => new Date().toISOString();
const noAgy = () => { const m = loadModels(join(tmpdir(), 'none.json')); m.vendors.agy.enabled = false; return m; };

const samplePlan = (extra = {}) => ({
  title: 'Thing',
  requirements: [{ id: 'R1', text: 'The API answers' }, { id: 'R2', text: 'The UI shows it' }],
  tasks: [
    { name: 'api', goal: 'Add the endpoint', acceptance: 'GET /x answers 200', paths: ['src/api/**'], covers: ['R1'], difficulty: 'easy', checks: [['npm', 'test', '--', 'test/api.test.mjs']], vendor: 'claude', model: 'haiku-5-5' },
    { name: 'ui', goal: 'Show it', paths: ['src/ui/**'], covers: ['R2'], dependsOn: ['api'], vendor: 'claude', model: 'haiku-5-5' },
  ],
  ...extra,
});

/**
 * Goal engine alone, with in-memory SQLite and fakes for spawn, respawn, cleanup, rework, mail, plans, tests and GitHub.
 */
function setupEngine({ models = () => loadModels(join(tmpdir(), 'none.json')), settings: raw = {}, baseSha = 'b'.repeat(40), notes = {}, github: ghExtra = {}, rankVendors } = {}) {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const settings = staticSettings(raw);
  const agents = createAgents({ db });
  const spawns = [], respawns = [], cleanups = [], reworks = [], mails = [], emitted = [], toasts = [], starts = [], issues = [], testJobs = [], cancelledJobs = [], detached = [];
  let seq = 1, jobSeq = 1, planSeq = 1;
  let currentBase = baseSha;
  const liveNotes = { ...notes };

  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const goal = (id) => db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
  const as = (id) => ({ role: 'agent', agent: id });

  const makeAgent = (fields, { state = 'working', waiting = false } = {}) => {
    const id = fields.id || `${fields.vendor || 'claude'}_${fields.model || 'haiku-5-5'}_${String(seq++).padStart(4, '0')}`;
    agents.create({ vendor: 'claude', model: 'haiku-5-5', repo: 'gitgiant/demo', base: 'main', brief: 'b', title: 't', role: 'impl', ...fields, id }, { waiting });
    if (!waiting && state !== 'queued') {
      if (state === 'working') agents.work(id, { slot: 'hl-w1', dir: `/work/${id}`, base: fields.base || 'main' });
      else if (state === 'merged') agents.merge(id, { sha: fields.sha || `${seq}`.padStart(40, 'a') });
      else if (state === 'done') agents.report(id, { slot: 'hl-w1', dir: `/work/${id}` });
    }
    return id;
  };

  /** Minimal plan validator matching core's checkPlan for goal requirements & task fields. */
  const checkPlan = (input, { requireRequirements = false } = {}) => {
    const errors = [];
    const reqs = goals.checkRequirements(input?.requirements, errors);
    if (requireRequirements && !reqs.length && !errors.length) errors.push('a goal\'s plan needs "requirements"');
    const reqIds = reqs.length ? new Set(reqs.map(r => r.id)) : null;
    const tasks = Array.isArray(input?.tasks) ? input.tasks : [];
    if (!tasks.length) errors.push('tasks is empty');
    for (const t of tasks) goals.checkTaskGoalFields(t, `task ${t.name}`, reqIds, errors);
    if (reqs.length) {
      const left = goals.uncovered(reqs, tasks);
      if (left.length) errors.push(`no task covers ${left.join(', ')}`);
    }
    if (errors.length) throw new Error(errors.join('; '));
    const order = tasks.map(t => ({ dependsOn: [], paths: [], ...t }));
    order.requirements = reqs;
    return order;
  };

  const plans = {
    check: checkPlan,
    async submit({ delegator, plan, requireRequirements }) {
      const order = checkPlan(plan, { requireRequirements });
      const id = `p_${String(planSeq++).padStart(3, '0')}`;
      db.prepare('INSERT INTO plans (id, delegator, title, tasks, created_at, requirements) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, delegator, plan.title || 'Plan', JSON.stringify(order), nowIso(), JSON.stringify(order.requirements));
      const g = goal(delegator);
      const made = order.map(t => ({
        name: t.name,
        id: makeAgent({ delegator, plan: id, task: t.name, vendor: t.vendor || 'claude', model: t.model || 'haiku-5-5', repo: g.repo, base: g.base || 'main', brief: goals.renderBrief(t, order.requirements), title: t.name, difficulty: t.difficulty || null }, { waiting: t.dependsOn.length > 0 }),
      }));
      return { plan: id, tasks: made };
    },
    async amend(planId, input, opts) {
      const p = db.prepare('SELECT * FROM plans WHERE id = ?').get(planId);
      const old = JSON.parse(p.tasks);
      const order = checkPlan(input, opts);
      const added = [], replaced = [], dropped = [];
      const g = goal(p.delegator);
      db.prepare("UPDATE plans SET tasks = ?, requirements = ?, state = 'active', ended_at = NULL WHERE id = ?")
        .run(JSON.stringify(order), JSON.stringify(order.requirements), planId);
      for (const t of order) {
        const prev = old.find(o => o.name === t.name);
        const cur = db.prepare("SELECT * FROM agents WHERE plan = ? AND task = ? AND role = 'impl' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(planId, t.name);
        if (cur && !A.lost(cur) && !A.unstarted(cur)) continue;
        if (prev && cur && !A.lost(cur) && JSON.stringify(prev) === JSON.stringify(t)) continue;
        makeAgent({ delegator: p.delegator, plan: planId, task: t.name, vendor: t.vendor || 'claude', model: t.model || 'haiku-5-5', repo: g.repo, base: g.base || 'main', brief: goals.renderBrief(t, order.requirements), title: t.name, difficulty: t.difficulty || null }, { waiting: t.dependsOn.length > 0 });
        (prev ? replaced : added).push(t.name);
        if (cur && !A.lost(cur)) agents.kill(cur.id);
      }
      for (const t of old) if (!order.some(n => n.name === t.name)) dropped.push(t.name);
      const allMerged = order.every(t => A.merged(db.prepare("SELECT * FROM agents WHERE plan = ? AND task = ? AND role = 'impl' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(planId, t.name)));
      return { added, replaced, dropped, requirements: order.requirements, allMerged };
    },
    async retry({ plan: planId, task, model, brief }) {
      const p = db.prepare('SELECT * FROM plans WHERE id = ?').get(planId);
      const t = JSON.parse(p.tasks).find(x => x.name === task);
      if (!t) throw new Error(`No task ${task}`);
      const g = goal(p.delegator);
      const id = makeAgent({ delegator: p.delegator, plan: planId, task, vendor: t.vendor || 'claude', model: model || t.model || 'haiku-5-5', repo: g.repo, base: g.base || 'main', brief: brief || goals.renderBrief(t), title: task });
      return { id, task };
    },
    async detach({ plan: planId, task }) { detached.push([planId, task]); return { detached: task }; },
  };

  const tests = {
    request(opts) {
      const id = `t_${String(jobSeq++).padStart(4, '0')}`;
      const job = { id, ...opts, state: 'queued' };
      testJobs.push(job);
      return { id, round: 1 };
    },
    passedOn: () => null,
    open: ({ purposes } = {}) => testJobs.filter(j => j.state !== 'done' && (!purposes || purposes.includes(j.purpose))),
    cancel(rows, why) {
      for (const r of rows) { r.state = 'done'; cancelledJobs.push([r.id, why]); }
    },
  };

  const github = {
    issueView: async (s, n) => ({ title: `Issue ${n}`, body: 'Make it work.', state: 'OPEN' }),
    issueComment: async (s, n, body) => issues.push(['comment', n, body]),
    issueClose: async (s, n) => issues.push(['close', n]),
    prView: async (s, n) => ({ state: 'MERGED', mergeCommit: { oid: String(n).padStart(40, 'c') } }),
    ...ghExtra,
  };

  const emit = (delegator, agent, kind, text, at = nowIso(), data = null) => {
    const ins = db.prepare('INSERT INTO events (delegator, agent, kind, text, at, quiet, data) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .run(delegator, agent, kind, String(text), at, data == null ? null : JSON.stringify(data));
    const id = Number(ins.lastInsertRowid);
    emitted.push({ id, delegator, agent, kind, text: String(text), data });
    return null;
  };

  const engine = goals.createGoalEngine({
    db, bus, cfg: () => settings.get(), models, agents,
    ...(rankVendors ? { rankVendors } : {}),
    spawn: async (opts) => { const id = makeAgent(opts); spawns.push({ id, ...opts }); return { id }; },
    respawn: async (a) => { const id = makeAgent({ delegator: a.delegator, repo: a.repo, base: a.base, brief: a.brief, title: a.title }); respawns.push({ from: a.id, id }); return { id }; },
    cleanup: async (a, state) => { cleanups.push([a.id, state]); if (!A.ended(row(a.id))) agents.end(a.id, state); },
    rework: (id, why) => { reworks.push([id, why]); agents.work(id); },
    startQueued: async (d) => { starts.push(d); },
    mail: async (from, to, text) => { mails.push({ from, to, text }); return true; },
    answerAsk: async ({ ask, text }) => { db.prepare('UPDATE asks SET answer = ?, answered_at = ? WHERE id = ?').run(text, nowIso(), ask); return { answered: ask }; },
    emit,
    toast: (agent, n) => { toasts.push({ agent, ...n }); return true; },
    readNotes: async (p) => liveNotes[p.id] || '',
    github,
    tests,
    baseHead: async () => currentBase,
    plans,
  });

  /** Inserts an event row and feeds it into `engine.onEvent`, then flushes async reactions. */
  const feed = async (delegator, agent, kind, text, data = null, { handled = false } = {}) => {
    const ins = db.prepare('INSERT INTO events (delegator, agent, kind, text, at, quiet, data) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .run(delegator, agent, kind, String(text), nowIso(), data == null ? null : JSON.stringify(data));
    const id = Number(ins.lastInsertRowid);
    engine.onEvent({ delegator, id, agent, kind, text: String(text), data, handled });
    await flush();
    return id;
  };

  /** Starts a goal, marks its planner working (with slot/dir), and optionally submits a plan. */
  const startGoal = async (opts = {}, plan = samplePlan()) => {
    const r = await engine.start({ spec: '# Thing\n\nThe API answers; the UI shows it.', repo: 'gitgiant/demo', base: 'main', ...opts });
    agents.work(r.planner, { slot: 'hl-w1', dir: `/work/${r.planner}`, base: 'main' });
    let res = null;
    if (plan) {
      res = await engine.submit(as(r.planner), { plan });
      agents.park(r.planner, { last_activity_at: nowIso() });
    }
    return { ...r, res };
  };

  const taskOf = (gId, name) => db.prepare("SELECT * FROM agents WHERE plan = ? AND task = ? AND role = 'impl' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(goal(gId).plan, name);
  const eventsOf = (kind) => emitted.filter(e => e.kind === kind).map(e => e.text);
  const mailTo = (id) => mails.filter(m => m.to === id).map(m => m.text);
  const setBase = (sha) => { currentBase = sha; };

  return {
    db, bus, settings, agents, engine, row, goal, as, makeAgent, feed, startGoal, taskOf, eventsOf, mailTo, setBase, liveNotes,
    spawns, respawns, cleanups, reworks, mails, emitted, toasts, starts, issues, testJobs, cancelledJobs, detached,
  };
}

test('engine approval: plan waits behind approval block; revise wakes planner; approve starts it', async () => {
  const s = setupEngine();
  const r = await s.startGoal({ approvePlan: true });
  assert.equal(r.res.status, 'approval');
  assert.equal(s.goal(r.goal).state, 'approval');
  assert.equal(JSON.parse(s.goal(r.goal).blocks)[0].kind, 'approval');
  assert.match(s.eventsOf('plan-ready')[0], /2 tasks waits for your approval/);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM agents WHERE plan IS NOT NULL').get().n, 0);

  await s.engine.revise({ goal: r.goal, text: 'split the API task' });
  await flush();
  assert.equal(s.goal(r.goal).state, 'planning');
  assert.match(s.mailTo(r.planner).at(-1), /revise the plan: split the API task/);
  assert.deepEqual(s.reworks.at(-1), [r.planner, 'the goal needs judgment']);

  await s.engine.submit(s.as(r.planner), { plan: samplePlan() });
  await s.engine.approve({ goal: r.goal });
  assert.equal(s.goal(r.goal).state, 'running');
  assert.deepEqual(JSON.parse(s.goal(r.goal).blocks), []);
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM agents WHERE plan IS NOT NULL AND role = 'impl'").get().n, 2);
});

test('engine lost task: retries once by itself, wakes planner the second time, blocks the third; test-writer loss counts', async () => {
  const s = setupEngine();
  const r = await s.startGoal();
  const api1 = s.taskOf(r.goal, 'api').id;
  s.agents.kill(api1);
  await s.feed(r.goal, api1, 'killed', `${api1} killed`);

  const api2 = s.taskOf(r.goal, 'api').id;
  assert.notEqual(api2, api1, 'engine retried once');
  assert.equal(JSON.parse(s.goal(r.goal).retries).api, 1);
  assert.match(s.eventsOf('goal-retry')[0], /task api killed .* retried as/);
  assert.equal(s.mailTo(r.planner).length, 0, 'planner not woken on first retry');

  s.agents.kill(api2);
  await s.feed(r.goal, api2, 'killed', `${api2} killed`);
  assert.equal(s.taskOf(r.goal, 'api').id, api2, 'not retried again automatically');
  assert.match(s.mailTo(r.planner).at(-1), /Task api was lost twice/);

  await s.engine.retry(s.as(r.planner), { task: 'api', model: 'sonnet-5-5' });
  const api3 = s.taskOf(r.goal, 'api');
  assert.equal(api3.model, 'sonnet-5-5');
  assert.equal(JSON.parse(s.goal(r.goal).retries).api, 2);

  s.agents.kill(api3.id);
  await s.feed(r.goal, api3.id, 'killed', `${api3.id} killed`);
  assert.equal(JSON.parse(s.goal(r.goal).blocks)[0].kind, 'retries');
  await assert.rejects(s.engine.retry(s.as(r.planner), { task: 'api' }), /retried 2 times, the limit/);

  await s.engine.raise({ goal: r.goal, retries: 3 });
  assert.deepEqual(JSON.parse(s.goal(r.goal).blocks), []);
  assert.match(s.mailTo(r.planner).at(-1), /raised retries to 3/);
  await s.engine.retry(s.as(r.planner), { task: 'api' });
  assert.equal(s.taskOf(r.goal, 'api').state, 'working');

  // Test-writer loss kills the waiting impl and flows through goalTaskLost.
  const tw = s.makeAgent({ delegator: r.goal, plan: s.goal(r.goal).plan, task: 'ui', role: 'tests' });
  const ui = s.taskOf(r.goal, 'ui');
  s.agents.update(ui.id, { depends_on: tw });
  s.agents.kill(tw);
  await s.feed(r.goal, tw, 'killed', `${tw} killed`);
  assert.equal(s.row(ui.id).state, 'killed');
  assert.equal(JSON.parse(s.goal(r.goal).retries).ui, 1);
});

test('engine event reactions: judgment events wake planner, handled events are skipped, blocks open on protected/disk/planner', async () => {
  const s = setupEngine();
  const r = await s.startGoal();
  const api = s.taskOf(r.goal, 'api').id;

  // Handled by rules or local escalation: consumed, does not wake planner.
  const evId = await s.feed(r.goal, api, 'stuck', 'handled elsewhere', null, { handled: true });
  assert.ok(s.db.prepare('SELECT consumed_at FROM events WHERE id = ?').get(evId).consumed_at, 'event consumed');
  assert.equal(s.mailTo(r.planner).length, 0);

  // Judgment events wake planner.
  await s.feed(r.goal, api, 'question', 'which port?', { questions: ['Which port should it listen on?'] });
  assert.match(s.mailTo(r.planner).at(-1), /asks: Which port should it listen on\?/);

  await s.engine.mail(s.as(r.planner), { task: 'api', text: 'Port 8080.' });
  assert.match(s.mailTo(api).at(-1), /Port 8080/);

  await s.feed(r.goal, api, 'review-stuck', 'stuck in review');
  assert.match(s.mailTo(r.planner).at(-1), /review still requests changes/);

  await s.feed(r.goal, api, 'report', 'halfway', { status: 'partial' });
  assert.match(s.mailTo(r.planner).at(-1), /reported partial work/);

  const beforeDoneReport = s.mailTo(r.planner).length;
  await s.feed(r.goal, api, 'report', 'all good', { status: 'done' });
  assert.equal(s.mailTo(r.planner).length, beforeDoneReport, 'non-partial report does not wake planner');

  await s.feed(r.goal, api, 'checks-weak', `${api}: passes on start`);
  assert.match(s.mailTo(r.planner).at(-1), /passes on start.*stronger tests/);

  await s.feed(r.goal, api, 'map-sample', 'sample bad', { counts: { ok: 1, failed: 1, look: 0, pending: 0 } });
  assert.match(s.mailTo(r.planner).at(-1), /1 ok, 1 failed.*goal map-script/);

  // Protected and disk failure open blocks rather than waking the planner.
  await s.feed(r.goal, api, 'protected', `${api} passed but its change touches secrets`);
  await s.feed(r.goal, api, 'failed', 'no space left on device', { class: 'disk' });
  assert.deepEqual(JSON.parse(s.goal(r.goal).blocks).map(b => b.kind), ['protected', 'disk']);
  assert.equal(s.toasts.length, 2);

  // Planner verbs stay inside its goal and check roles.
  await assert.rejects(s.engine.mail(s.as(r.planner), { task: 'nope', text: 'x' }), /no task nope/);
  await assert.rejects(s.engine.cancelTask(s.as(r.planner), { task: 'api' }), /has started|depend on api/);
  await assert.rejects(s.engine.submit(s.as(api), { plan: samplePlan() }), /Only a goal's planner/);
  assert.equal(s.engine.status({}, s.as(r.planner)).tasks.length, 2);

  // Planner stuck opens a planner block.
  await s.feed(r.goal, r.planner, 'stuck', 'planner hung');
  assert.ok(JSON.parse(s.goal(r.goal).blocks).some(b => b.kind === 'planner'));
});

test('engine cold planner: replaced by fresh planner with digest and saved notes', async () => {
  const s = setupEngine();
  const r = await s.startGoal();
  s.liveNotes[r.planner] = 'Decided: api first.';
  const coldAt = new Date(Date.now() - 2 * 3600e3).toISOString();
  s.db.prepare('UPDATE identities SET seen_at = ? WHERE identity = ?').run(coldAt, r.planner);
  s.db.prepare('UPDATE agents SET last_activity_at = ? WHERE id = ?').run(coldAt, r.planner);

  await s.engine.ask({ goal: r.goal, text: 'How is it going?' });
  const g = s.goal(r.goal);
  assert.notEqual(g.planner, r.planner);
  assert.equal(s.row(r.planner).state, 'closed');
  assert.equal(g.notes, 'Decided: api first.');
  const brief = s.engine.plannerBrief(s.row(g.planner));
  assert.match(brief, /state of play \(written by Hauptling\)[\s\S]*- api: working[\s\S]*Decided: api first\.[\s\S]*From the user: How is it going\?/);
});

test('engine budget & tick: dollar budget refuses unpriced vendor; token budget warns at 80%, blocks at 100%, raise unblocks and refuses <= used', async () => {
  const unpriced = () => { const m = loadModels(join(tmpdir(), 'none.json')); m.vendors.codex.models[0].usd_out = null; return m; };
  const u = setupEngine({ models: unpriced });
  await assert.rejects(u.engine.start({ spec: 'x', repo: 'gitgiant/demo', budget: '$5' }), /can't count codex/);

  const s = setupEngine();
  const r = await s.startGoal({ budget: '1M', max: 1 });
  const api = s.taskOf(r.goal, 'api').id;
  assert.equal(s.goal(r.goal).budget_tokens, 1e6);

  s.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 850e3, tokens_out: 10e3, cost_usd: 3 }), api);
  s.engine.tick();
  assert.match(s.eventsOf('goal-budget')[0], /86% of its budget/);
  assert.equal(s.engine.holds(r.goal), false);

  s.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 990e3, tokens_out: 20e3, cost_usd: 40 }), api);
  s.engine.tick();
  assert.equal(JSON.parse(s.goal(r.goal).blocks)[0].kind, 'budget');
  assert.equal(s.engine.holds(r.goal), true);
  assert.match(s.engine.blockerNote(s.row(api)), /goal .* is blocked \(budget\)/);

  // Raise refuses caps at or under what is used and changes nothing.
  await assert.rejects(s.engine.raise({ goal: r.goal, budget: '30' }), /--budget is dollars/);
  await assert.rejects(s.engine.raise({ goal: r.goal, budget: '500k' }), /already used \(1\.0M tokens are used\)/);
  await assert.rejects(s.engine.raise({ goal: r.goal, budget: '$30' }), /already used \(\$40\.00 is used\)/);
  assert.equal(s.goal(r.goal).budget_tokens, 1e6);

  const startsBefore = s.starts.length;
  await s.engine.raise({ goal: r.goal, budget: '3M' });
  await flush();
  assert.deepEqual(JSON.parse(s.goal(r.goal).blocks), []);
  assert.equal(s.engine.holds(r.goal), false);
  assert.ok(s.starts.length > startsBefore, 'startQueued called after unblocking');
});

test('engine points budget: rate caps pause and resume on tick; total caps block; submit enforces total caps and smallFixPoints', async () => {
  // Rate caps: warning at 80%, all-rate-capped pauses with no toast, expiry resumes on tick.
  const sr = setupEngine({ models: noAgy });
  const rr = await sr.startGoal({ budget: 'claude:10pt/5h,codex:10pt/5h' });
  const future = new Date(Date.now() + 3600e3).toISOString();
  sr.engine.recordPoint(rr.goal, { vendor: 'claude', window: '5h', signin: 'hl-w1', period: future, points: 8.5 });
  sr.engine.tick();
  assert.match(sr.eventsOf('goal-budget')[0], /85% of its claude \/5h points/);
  sr.engine.recordPoint(rr.goal, { vendor: 'claude', window: '5h', signin: 'hl-w1', period: future, points: 2 });
  sr.engine.recordPoint(rr.goal, { vendor: 'codex', window: '5h', signin: 'hl-w1', period: future, points: 10 });
  sr.engine.tick();
  assert.equal(JSON.parse(sr.goal(rr.goal).blocks)[0].kind, 'points');
  assert.equal(JSON.parse(sr.goal(rr.goal).blocks)[0].pause, true);
  assert.equal(sr.toasts.length, 0, 'rate-cap pause does not toast');
  assert.equal(sr.eventsOf('goal-paused').length, 1);
  sr.db.prepare("UPDATE goal_points SET expires_at = ? WHERE goal = ? AND vendor = 'claude'").run(new Date(Date.now() - 1000).toISOString(), rr.goal);
  sr.engine.tick();
  assert.deepEqual(JSON.parse(sr.goal(rr.goal).blocks), []);
  assert.equal(sr.eventsOf('goal-resumed').length, 1);

  const s = setupEngine({ models: noAgy });
  const r = await s.startGoal({ budget: 'claude:5pt/total,codex:5pt/total' });
  const past = new Date(Date.now() - 3600e3).toISOString();
  for (const v of ['claude', 'codex']) s.engine.recordPoint(r.goal, { vendor: v, window: '5h', signin: 'hl-w1', period: past, points: 5 });
  s.engine.tick();
  const blocks = JSON.parse(s.goal(r.goal).blocks);
  assert.equal(blocks[0].kind, 'budget', 'past periods still count toward a total');
  assert.match(blocks[0].text, /point budget is spent on every vendor/);
  await assert.rejects(s.engine.raise({ goal: r.goal, budget: '$5,claude:9pt/total' }), /can't be mixed/);
  const raised = await s.engine.raise({ goal: r.goal, budget: 'claude:20pt/total' });
  assert.deepEqual(raised.blocks, []);
  assert.deepEqual(JSON.parse(s.goal(r.goal).budget_points), [{ vendor: 'codex', per: 'total', pt: 5 }, { vendor: 'claude', per: 'total', pt: 20 }]);

  // Submit: total cap refuses over-budget plan; rate cap only informs; smallFixPoints decides small fixes.
  const p = setupEngine({ models: noAgy });
  const only = samplePlan({ tasks: [{ ...samplePlan().tasks[0], covers: ['R1', 'R2'], vendor: 'claude', model: 'haiku-5-5' }] });
  const g2 = await p.startGoal({ budget: 'claude:30pt/total' }, null);
  p.db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, test_writer, state, token, created_at, updated_at, role, difficulty, usage, points_5h, points_week)
    VALUES ('h1', ?, 'claude', 'haiku-5-5', 'gitgiant/demo', 'main', 'hl/h1', 'b', 't', 0, 'merged', 'tok-h1', ?, ?, 'impl', 'easy', ?, 40, 4)`)
    .run(g2.goal, nowIso(), nowIso(), JSON.stringify({ cost_usd: 1, tokens_in: 100, tokens_out: 10 }));

  await assert.rejects(p.engine.submit(p.as(g2.planner), { plan: only }), /≈ 40 claude points, over the 30 left of its 30pt total/);
  assert.equal(p.goal(g2.goal).plan, null);
  await p.engine.raise({ goal: g2.goal, budget: 'claude:100pt/total,claude:30pt/5h' });
  await p.engine.submit(p.as(g2.planner), { plan: only });
  assert.match(p.eventsOf('goal-planned').at(-1), /estimate ≈ 40 claude 5h points \(100pt total, ~2 windows at 30pt\/5h\)/);

  const checkSmall = async (max) => {
    p.settings.set({ smallFixPoints: max });
    p.db.prepare('UPDATE goals SET review = ? WHERE id = ?').run(JSON.stringify({ sha: 'a'.repeat(40), gaps: [{ id: 'R1', reason: 'x' }], minor: [], small: null }), g2.goal);
    const next = structuredClone(only);
    next.tasks.push({ name: `fix${max}`, goal: 'Fix', paths: [`src/f${max}/**`], covers: ['R1'], difficulty: 'easy', vendor: 'claude', model: 'haiku-5-5' });
    only.tasks = next.tasks;
    await p.engine.submit(p.as(g2.planner), { plan: next });
    return JSON.parse(p.goal(g2.goal).review).small;
  };
  assert.equal(await checkSmall(50), true);
  assert.match(p.eventsOf('goal-amended').at(-1), /small fix \(estimate 40 5h points, under 50\)/);
  assert.equal(await checkSmall(10), false);
});

test('engine final gate, bisect, fix task losses, and verifier respawn', async () => {
  const s = setupEngine();
  const r = await s.startGoal();
  const api = s.taskOf(r.goal, 'api');
  const ui = s.taskOf(r.goal, 'ui');
  const sha1 = '1'.repeat(40), sha2 = '2'.repeat(40);
  s.agents.merge(api.id, { sha: sha1, pr_number: 11 });
  s.agents.merge(ui.id, { sha: sha2, pr_number: 12 });
  const oid1 = String(11).padStart(40, 'c'), oid2 = String(12).padStart(40, 'c');

  await s.feed(r.goal, null, 'plan-done', 'all tasks merged');
  assert.equal(s.goal(r.goal).state, 'final');
  const gateJob = s.testJobs.at(-1);
  assert.equal(gateJob.purpose, 'goal');

  // Gate fails → bisects oid1 (pass) and oid2 (fail) → spawns fix task naming oid2 (ui).
  await s.engine.jobResult(gateJob.id, { sha: gateJob.sha, status: 'fail', passed: 2, failed: 1, failures: [{ test_id: 'test/x.test.mjs > it breaks' }] });
  for (let i = 0; i < 4 && JSON.parse(s.goal(r.goal).final).stage === 'bisect'; i++) {
    const j = s.testJobs.at(-1);
    await s.engine.jobResult(j.id, { sha: j.sha, status: j.sha === oid1 ? 'pass' : 'fail', passed: 1, failed: j.sha === oid1 ? 0 : 1, failures: [] });
  }
  const fin = JSON.parse(s.goal(r.goal).final);
  assert.equal(fin.stage, 'fix');
  assert.equal(fin.culprit, oid2);
  assert.match(s.spawns.at(-1).brief, new RegExp(`names ${oid2.slice(0, 12)} \\(task ui`));
  assert.match(s.spawns.at(-1).brief, /Failing: test\/x\.test\.mjs > it breaks/);

  // Fix task lost once → respawned; lost a second time → wakes planner.
  const fix1 = fin.fix;
  s.agents.kill(fix1);
  await s.feed(r.goal, fix1, 'killed', `${fix1} killed`);
  const fix2 = JSON.parse(s.goal(r.goal).final).fix;
  assert.notEqual(fix2, fix1);
  assert.equal(s.respawns.length, 1);

  // If fix2 merges, final gate reruns and passing starts the verifier on a non-claude vendor.
  s.agents.merge(fix2, { sha: '3'.repeat(40) });
  await s.feed(r.goal, fix2, 'merged', `${fix2} merged`);
  const rerunJob = s.testJobs.at(-1);
  await s.engine.jobResult(rerunJob.id, { sha: rerunJob.sha, status: 'pass', passed: 3, failed: 0, failures: [] });
  assert.equal(s.goal(r.goal).state, 'verifying');
  const v1 = JSON.parse(s.goal(r.goal).final).verifier;
  assert.notEqual(s.row(v1).vendor, 'claude');

  // Verifier lost once → replaced; lost twice → verifier block.
  s.agents.kill(v1);
  await s.feed(r.goal, v1, 'killed', `${v1} killed`);
  const v2 = JSON.parse(s.goal(r.goal).final).verifier;
  assert.notEqual(v2, v1);
  s.agents.kill(v2);
  await s.feed(r.goal, v2, 'killed', `${v2} killed`);
  assert.ok(JSON.parse(s.goal(r.goal).blocks).some(b => b.kind === 'verifier'));

  // Plain raise clears verifier block and starts a new verifier.
  await s.engine.raise({ goal: r.goal });
  assert.deepEqual(JSON.parse(s.goal(r.goal).blocks), []);
  assert.notEqual(JSON.parse(s.goal(r.goal).final).verifier, v2);

  // Fix task lost twice returns to running and wakes the planner to amend.
  const s2 = setupEngine();
  const r2 = await s2.startGoal({}, samplePlan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [samplePlan().tasks[0]] }));
  s2.agents.merge(s2.taskOf(r2.goal, 'api').id, { sha: 'a'.repeat(40), pr_number: 21 });
  await s2.feed(r2.goal, null, 'plan-done', 'done');
  await s2.engine.jobResult(s2.testJobs.at(-1).id, { sha: 'b'.repeat(40), status: 'fail', passed: 0, failed: 1, failures: [{ test_id: 'x' }] });
  await s2.engine.jobResult(s2.testJobs.at(-1).id, { sha: String(21).padStart(40, 'c'), status: 'fail', passed: 0, failed: 1, failures: [] });
  const fx1 = JSON.parse(s2.goal(r2.goal).final).fix;
  s2.agents.kill(fx1); await s2.feed(r2.goal, fx1, 'killed', 'lost 1');
  const fx2 = JSON.parse(s2.goal(r2.goal).final).fix;
  s2.agents.kill(fx2); await s2.feed(r2.goal, fx2, 'killed', 'lost 2');
  assert.equal(s2.goal(r2.goal).state, 'running');
  assert.match(s2.mailTo(r2.planner).at(-1), /fix task was lost twice/);

  // Bisect where every goal commit passes → final-gate block; plain raise reruns the final gate.
  const s3 = setupEngine();
  const r3 = await s3.startGoal({}, samplePlan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [samplePlan().tasks[0]] }));
  s3.agents.merge(s3.taskOf(r3.goal, 'api').id, { sha: 'a'.repeat(40), pr_number: 22 });
  await s3.feed(r3.goal, null, 'plan-done', 'done');
  await s3.engine.jobResult(s3.testJobs.at(-1).id, { sha: 'b'.repeat(40), status: 'fail', passed: 0, failed: 1, failures: [{ test_id: 'external' }] });
  await s3.engine.jobResult(s3.testJobs.at(-1).id, { sha: String(22).padStart(40, 'c'), status: 'pass', passed: 1, failed: 0, failures: [] });
  assert.equal(JSON.parse(s3.goal(r3.goal).blocks)[0].kind, 'final-gate');
  const jobsBefore = s3.testJobs.length;
  await s3.engine.raise({ goal: r3.goal });
  assert.deepEqual(JSON.parse(s3.goal(r3.goal).blocks), []);
  assert.equal(s3.testJobs.length, jobsBefore + 1, 'plain raise reran the final gate');
});

test('engine verdict blocking gaps, adopt/release, and kill preserving merged work', async () => {
  const s = setupEngine();
  const r = await s.startGoal({ issue: 7 }, samplePlan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [samplePlan().tasks[0]] }));
  assert.equal(s.goal(r.goal).issue, 7);
  const api = s.taskOf(r.goal, 'api').id;
  s.agents.merge(api, { sha: 'a'.repeat(40), pr_number: 5 });
  await s.feed(r.goal, null, 'plan-done', 'done');
  await s.engine.jobResult(s.testJobs.at(-1).id, { sha: 'b'.repeat(40), status: 'pass', passed: 1, failed: 0, failures: [] });

  const v = JSON.parse(s.goal(r.goal).final).verifier;
  await s.engine.verdict(s.as(v), { verdict: [{ id: 'R1', met: false, severity: 'blocking', reason: 'answers 500 on empty input' }] });
  await flush();
  assert.equal(s.goal(r.goal).state, 'running');
  assert.equal(s.row(v).state, 'closed');
  assert.match(s.mailTo(r.planner).at(-1), /gaps: R1: answers 500 on empty input/);

  // Adopt: events stay unconsumed and engine stays idle.
  const a = s.engine.adopt({ goal: r.goal });
  assert.match(a.note, /resume --delegator/);
  const evId = await s.feed(r.goal, null, 'note', 'for the session');
  assert.equal(s.db.prepare('SELECT consumed_at FROM events WHERE id = ?').get(evId).consumed_at, null);

  // Release: counters reset and planner wakes (or final gate runs when all tasks are merged).
  await s.engine.release({ goal: r.goal });
  assert.equal(s.goal(r.goal).state, 'final');

  // Kill stops planner and open goal test jobs; merged work is untouched.
  const k = await s.engine.kill({ goal: r.goal });
  assert.equal(s.goal(r.goal).state, 'killed');
  assert.equal(s.row(api).state, 'merged');
  assert.ok(k.killed.includes(r.planner));
  assert.ok(s.cancelledJobs.length >= 1);
});

test('engine faster endings: minor gaps spawn follow-up (or list only when budget spent); small fix skips review and runs incremental verify; large fix runs full', async () => {
  const { followupLine } = await import('../web/dashboard/goals.js');

  // 1. All gaps minor, budget room → done + follow-up task spawned, issue commented & closed.
  const s1 = setupEngine();
  const r1 = await s1.startGoal({ issue: 7 }, samplePlan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [samplePlan().tasks[0]] }));
  const api1 = s1.taskOf(r1.goal, 'api').id;
  s1.agents.merge(api1, { sha: 'a'.repeat(40), pr_number: 5 });
  await s1.feed(r1.goal, null, 'plan-done', 'done');
  await s1.engine.jobResult(s1.testJobs.at(-1).id, { sha: 'b'.repeat(40), status: 'pass', passed: 1, failed: 0, failures: [] });
  const v1 = JSON.parse(s1.goal(r1.goal).final).verifier;
  const out = await s1.engine.verdict(s1.as(v1), { verdict: [{ id: 'R1', met: false, severity: 'minor', reason: 'a record from v1 has no id' }] });
  assert.match(out.note, /No blocking gap: the goal is done/);
  assert.equal(s1.goal(r1.goal).state, 'done');
  const f1 = JSON.parse(s1.goal(r1.goal).review).followup;
  assert.ok(f1.agent);
  assert.equal(s1.engine.holds(r1.goal), false, 'done goal lets its follow-up start');
  assert.match(s1.spawns.at(-1).brief, /R1: a record from v1 has no id/);
  assert.ok(s1.issues.some(([k, n, body]) => k === 'comment' && n === 7 && /R1: a record from v1 has no id/.test(body)));
  assert.ok(s1.issues.some(([k, n]) => k === 'close' && n === 7));
  assert.equal(followupLine(s1.engine.status({ goal: r1.goal })), '1 minor gap(s) (R1), follow-up task working:');
  s1.agents.kill(f1.agent);
  await s1.feed(r1.goal, f1.agent, 'killed', 'follow-up killed');
  assert.equal(s1.goal(r1.goal).state, 'done', 'follow-up outcome never reopens the goal');

  // 2. All gaps minor, budget spent → done, listed only, nothing spawns.
  const s2 = setupEngine();
  const r2 = await s2.startGoal({ budget: '$1' }, samplePlan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [samplePlan().tasks[0]] }));
  const api2 = s2.taskOf(r2.goal, 'api').id;
  s2.agents.merge(api2, { sha: 'a'.repeat(40), usage: JSON.stringify({ cost_usd: 1.5 }) });
  await s2.feed(r2.goal, null, 'plan-done', 'done');
  await s2.engine.jobResult(s2.testJobs.at(-1).id, { sha: 'b'.repeat(40), status: 'pass', passed: 1, failed: 0, failures: [] });
  await s2.engine.verdict(s2.as(JSON.parse(s2.goal(r2.goal).final).verifier), { verdict: [{ id: 'R1', met: false, severity: 'minor', reason: 'polish' }] });
  assert.equal(s2.goal(r2.goal).state, 'done');
  assert.equal(s2.spawns.length, 0);
  assert.equal(followupLine(s2.engine.status({ goal: r2.goal })), '1 minor gap(s) (R1), listed only: no budget left for a follow-up');

  // 3. Blocking + minor → small amendment skips review + incremental final review carries minor gap.
  const s3 = setupEngine();
  const r3 = await s3.startGoal();
  for (const name of ['api', 'ui']) s3.agents.merge(s3.taskOf(r3.goal, name).id, { sha: 'a'.repeat(40), usage: JSON.stringify({ cost_usd: 0.05, tokens_in: 1000, tokens_out: 100 }) });
  await s3.feed(r3.goal, null, 'plan-done', 'done');
  await s3.engine.jobResult(s3.testJobs.at(-1).id, { sha: 'b'.repeat(40), status: 'pass', passed: 1, failed: 0, failures: [] });
  const gateSha = JSON.parse(s3.goal(r3.goal).final).sha;
  await s3.engine.verdict(s3.as(JSON.parse(s3.goal(r3.goal).final).verifier), { verdict: [{ id: 'R1', met: false, severity: 'blocking', reason: 'answers 500 on empty input' }, { id: 'R2', met: false, severity: 'minor', reason: 'label cut' }] });
  const pSmall = samplePlan();
  pSmall.tasks.push({ name: 'empty', goal: 'Answer 400', paths: ['src/api/**'], dependsOn: ['api'], covers: ['R1'], difficulty: 'easy', vendor: 'claude', model: 'haiku-5-5' });
  await s3.engine.submit(s3.as(r3.planner), { plan: pSmall });
  assert.equal(JSON.parse(s3.goal(r3.goal).review).small, true);
  assert.equal(s3.taskOf(r3.goal, 'empty').review, 0, 'small fix skips task review');
  const moved = 'd'.repeat(40);
  s3.setBase(moved);
  s3.agents.merge(s3.taskOf(r3.goal, 'empty').id, { sha: moved });
  await s3.feed(r3.goal, null, 'plan-done', 'done');
  await s3.engine.jobResult(s3.testJobs.at(-1).id, { sha: moved, status: 'pass', passed: 1, failed: 0, failures: [] });
  const finInc = JSON.parse(s3.goal(r3.goal).final);
  assert.deepEqual(finInc.incremental, { from: gateSha, to: moved, gaps: [{ id: 'R1', reason: 'answers 500 on empty input' }] });
  const incBrief = s3.engine.verifierBrief(s3.row(finInc.verifier));
  assert.match(incBrief, /\(incremental\)/);
  assert.doesNotMatch(incBrief, /## Spec/);
  await assert.rejects(s3.engine.verdict(s3.as(finInc.verifier), { verdict: [{ id: 'R2', met: true }] }), /misses R1: give one for each gap/);
  await s3.engine.verdict(s3.as(finInc.verifier), { verdict: [{ id: 'R1', met: true, reason: 'fixed' }] });
  assert.equal(s3.goal(r3.goal).state, 'done');
  assert.deepEqual(JSON.parse(s3.goal(r3.goal).verdict).map(x => [x.id, x.met, x.severity ?? null]), [['R1', true, null], ['R2', false, 'minor']]);
  assert.deepEqual(JSON.parse(s3.goal(r3.goal).review).followup.gaps.map(x => x.id), ['R2']);

  // 4. Large amendment → keeps review and runs a full (non-incremental) final review.
  const s4 = setupEngine();
  const r4 = await s4.startGoal({}, samplePlan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [samplePlan().tasks[0]] }));
  s4.agents.merge(s4.taskOf(r4.goal, 'api').id, { sha: 'a'.repeat(40), usage: JSON.stringify({ cost_usd: 0.9 }) });
  await s4.feed(r4.goal, null, 'plan-done', 'done');
  await s4.engine.jobResult(s4.testJobs.at(-1).id, { sha: 'b'.repeat(40), status: 'pass', passed: 1, failed: 0, failures: [] });
  await s4.engine.verdict(s4.as(JSON.parse(s4.goal(r4.goal).final).verifier), { verdict: [{ id: 'R1', met: false, severity: 'blocking', reason: 'broken' }] });
  const pLarge = samplePlan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [samplePlan().tasks[0]] });
  pLarge.tasks.push({ name: 'empty', goal: 'Fix', paths: ['src/api/**'], dependsOn: ['api'], covers: ['R1'], difficulty: 'easy', vendor: 'claude', model: 'haiku-5-5' });
  await s4.engine.submit(s4.as(r4.planner), { plan: pLarge });
  assert.equal(JSON.parse(s4.goal(r4.goal).review).small, false);
  assert.notEqual(s4.taskOf(r4.goal, 'empty').review, 0);
  s4.agents.merge(s4.taskOf(r4.goal, 'empty').id, { sha: 'e'.repeat(40) });
  await s4.feed(r4.goal, null, 'plan-done', 'done');
  await s4.engine.jobResult(s4.testJobs.at(-1).id, { sha: 'b'.repeat(40), status: 'pass', passed: 1, failed: 0, failures: [] });
  assert.equal(JSON.parse(s4.goal(r4.goal).final).incremental, null);
  assert.doesNotMatch(s4.engine.verifierBrief(s4.row(JSON.parse(s4.goal(r4.goal).final).verifier)), /\(incremental\)/);
});

test('engine user task verbs pass retry limit, byRole spend, again and panel history', async () => {
  const s = setupEngine();
  const r = await s.startGoal();
  s.db.prepare('UPDATE goals SET retry_limit = 0 WHERE id = ?').run(r.goal);
  await assert.rejects(s.engine.retry(s.as(r.planner), { task: 'api' }), /the limit/);
  const api = s.taskOf(r.goal, 'api').id;
  s.agents.kill(api);
  await s.feed(r.goal, api, 'killed', `${api} killed`);
  assert.equal(JSON.parse(s.goal(r.goal).blocks)[0].kind, 'retries');

  const res = await s.engine.task({ goal: r.goal, task: 'api', action: 'retry' });
  assert.equal(res.action, 'retry');
  assert.notEqual(s.taskOf(r.goal, 'api').id, api);
  assert.deepEqual(JSON.parse(s.goal(r.goal).blocks), []);
  await assert.rejects(s.engine.task({ goal: r.goal, task: 'nope', action: 'retry' }), /no task nope/);

  s.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 1000, tokens_out: 0, cost_usd: 0.5 }), r.planner);
  const st = s.engine.status({ goal: r.goal });
  assert.deepEqual(st.byRole.plan, { usd: 0.5, tokens: 1000, n: 1 });
  assert.ok(st.byRole.impl.n >= 2);
  await assert.rejects(s.engine.again({ goal: r.goal }), /still running/);

  await s.engine.kill({ goal: r.goal });
  const again = await s.engine.again({ goal: r.goal });
  assert.notEqual(again.goal, r.goal);
  assert.equal(s.goal(again.goal).spec, s.goal(r.goal).spec);
  assert.ok(s.engine.panel().some(x => x.id === r.goal && x.state === 'killed'));
});

// ---------- event reactors (PRD "Deepen core, part 2" → "Goal engine and event reactors") ----------

test('createEmitter: runs registered reactors in order, threads mutations, stops on ev.stop, returns ev.ruled', () => {
  const pipe = createEmitter();
  const order = [];
  pipe.react('first', (ev) => { order.push('first'); ev.line += ' [1]'; if (ev.kind === 'halt') ev.stop = true; });
  pipe.react('second', (ev) => { order.push('second'); ev.line += ' [2]'; ev.ruled = { rule: 'r1' }; });
  pipe.react('third', (ev) => { order.push('third'); });
  assert.deepEqual(pipe.reactors(), ['first', 'second', 'third']);

  const ev1 = { kind: 'ok', line: 'x', stop: false, ruled: null };
  assert.deepEqual(pipe(ev1), { rule: 'r1' });
  assert.deepEqual(order, ['first', 'second', 'third']);
  assert.equal(ev1.line, 'x [1] [2]');

  order.length = 0;
  const ev2 = { kind: 'halt', line: 'y', stop: false, ruled: null };
  assert.equal(pipe(ev2), null);
  assert.deepEqual(order, ['first']);
});

test('core emit reactor order: exact registration order and live behavioral ordering', async () => {
  const db = openDb(':memory:');
  const satQueue = [];
  const toasts = [];
  const makeCore = (extra = {}) => createCore({
    db: extra.db || openDb(':memory:'), host: fakeHost(), settings: staticSettings(), clone: tempClones().clone,
    github: fakeGithub(), keys: { ...keyStore, getKey: () => null, getBudget: () => null },
    notify: (n) => { toasts.push(n); return true; },
    models: () => loadModels(join(tmpdir(), 'none.json')), saveVendor: () => {},
    workerUrl: 'http://127.0.0.1:47800', runnerToken: 'RUN', ...extra,
  });

  // 1. Exact registered reactor order.
  const core = makeCore({ db });
  assert.deepEqual(core.emit.reactors(), ['satellite', 'failure-fallback', 'quiet-reports-merges', 'local', 'map-leftovers', 'rules', 'toast', 'wake', 'insert', 'wake-log', 'bus', 'goal']);

  // 2. Satellite short-circuits before rules, insert, bus and goal.
  const satDb = openDb(':memory:');
  const satCore = makeCore({ db: satDb, satellite: { queue: (...a) => satQueue.push(a) } });
  let satBusFired = false;
  satCore.bus.on('ev:d1', () => { satBusFired = true; });
  assert.equal(satCore.emit('d1', 'a1', 'failed', 'boom'), null);
  assert.equal(satQueue.length, 1);
  assert.equal(satDb.prepare('SELECT COUNT(*) n FROM events').get().n, 0, 'satellite never inserts locally');
  assert.equal(satBusFired, false);

  // 3. Insert runs before bus, and goal runs after insert (consuming the inserted row).
  const g = await core.call('goal.start', { spec: '# S\n\nDo it.', repo: 'gitgiant/demo' });
  let rowSeenInBus = null;
  core.bus.once(`ev:${g.goal}`, () => {
    rowSeenInBus = db.prepare("SELECT id, consumed_at FROM events WHERE delegator = ? AND kind = 'stuck' ORDER BY id DESC LIMIT 1").get(g.goal);
  });
  core.emit(g.goal, null, 'stuck', 'something stuck');
  assert.ok(rowSeenInBus?.id, 'insert ran before bus');
  assert.equal(rowSeenInBus.consumed_at, null, 'goal ran after bus');
  const after = db.prepare('SELECT consumed_at FROM events WHERE id = ?').get(rowSeenInBus.id);
  assert.ok(after.consumed_at, 'goal reactor marked the inserted event consumed');

  // 4. Rules runs before toast/insert/bus: a wake rule fires toast, a non-wake rule suppresses bus.
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo' });
  db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, created_at, updated_at)
    VALUES ('a1', ?, 'claude', 'haiku-5-5', 'gitgiant/demo', 'main', 'hl/a1', 'b', 't', 'failed', 'tok-a1', ?, ?)`).run(d, nowIso(), nowIso());
  toasts.length = 0;
  let busCount = 0;
  core.bus.on(`ev:${d}`, () => { busCount++; });
  // Disk failure rule has action 'wake' → fires toast and bus.
  const wakeRule = core.emit(d, 'a1', 'failed', 'a1 failed: no space left on device', nowIso(), { cause: 'failed', error: 'no space left on device' });
  assert.equal(wakeRule, null, 'wake rule returns null');
  assert.equal(toasts.length, 1, 'toast reactor fired for wake rule');
  assert.equal(busCount, 1, 'wake rule is not quiet');
  // Network failure rule has action 'restart' → quiet, suppresses bus, returns the rule.
  const actRule = core.emit(d, 'a1', 'failed', 'a1 failed: ECONNRESET', nowIso(), { cause: 'failed', error: 'ECONNRESET' });
  assert.equal(actRule?.action, 'restart');
  assert.equal(busCount, 1, 'non-wake rule made the event quiet before bus');

  // 5. Local escalation runs before rules (sets noRule: true so rules does not fire).
  db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, host, role, token, created_at, updated_at)
    VALUES ('loc1', ?, 'local', 'qwen', 'gitgiant/demo', 'main', 'hl/loc1', 'b', 't', 'working', 'hub', 'impl', 'tok-loc1', ?, ?)`).run(d, nowIso(), nowIso());
  const localRule = core.emit(d, 'loc1', 'failed', 'loc1 failed: ECONNRESET', nowIso(), { cause: 'failed', error: 'ECONNRESET' });
  assert.equal(localRule, null, 'local escalation blocked the rules reactor');
  const locRow = db.prepare("SELECT text, data, quiet FROM events WHERE agent = 'loc1' ORDER BY id DESC LIMIT 1").get();
  assert.match(locRow.text, /escalating local worker/);
  assert.equal(JSON.parse(locRow.data).noRule, true);
  assert.equal(locRow.quiet, 1);
});

test('vendor ranking: taskTargets estimates and final reviewer selection follow headroom rank', async () => {
  const resets = new Date(Date.now() + 2 * 3600e3).toISOString();
  const makeRank = (readings, settings) => (opts) => balanceRank({ settings, readings, now: Date.now(), ...opts });
  const seedHistory = (db, plannerId) => {
    for (const [id, vendor, model] of [['h_c', 'claude', 'haiku-5-5'], ['h_x', 'codex', 'gpt-6.2-astra-low']]) {
      db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, test_writer, state, token, created_at, updated_at, role, difficulty, usage, points_5h, points_week)
        SELECT ?, delegator, ?, ?, repo, base, branch, brief, title, 0, 'merged', ?, created_at, updated_at, 'impl', 'easy', ?, 40, 4 FROM agents WHERE id = ?`)
        .run(id, vendor, model, `tok-${id}`, JSON.stringify({ cost_usd: 1, tokens_in: 100, tokens_out: 10 }), plannerId);
    }
  };
  const unpinnedPlan = samplePlan({
    requirements: [{ id: 'R1', text: 'The API answers' }],
    tasks: [{ name: 'api', goal: 'Add it', paths: ['src/api/**'], covers: ['R1'], difficulty: 'easy' }],
  });

  // 1. taskTargets: claude is at 60% used (lower headroom pace) while codex is at 10% (higher pace).
  // Even with rr_vendor = 'codex' (old round-robin would pick claude first), ranking picks codex.
  const readings1 = [
    { vendor: 'claude', window: '5h', used_pct: 60, resets_at: resets },
    { vendor: 'codex', window: '5h', used_pct: 10, resets_at: resets },
  ];
  const s1 = setupEngine({ models: noAgy, rankVendors: makeRank(readings1, {}) });
  const r1 = await s1.startGoal({ budget: 'claude:30pt/total,codex:100pt/total' }, null);
  s1.db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('rr_vendor', 'codex')").run();
  seedHistory(s1.db, r1.planner);
  const admitted = await s1.engine.submit(s1.as(r1.planner), { plan: unpinnedPlan });
  assert.equal(admitted.status, 'started', 'charged against codex (100pt), not claude (30pt)');
  assert.match(s1.engine.status({ goal: r1.goal }).estimate, /40 codex 5h points/);

  // Flip the caps: codex is capped at 30pt (still in room because 0 spent so far), so charging codex refuses.
  const s2 = setupEngine({ models: noAgy, rankVendors: makeRank(readings1, {}) });
  const r2 = await s2.startGoal({ budget: 'codex:30pt/total,claude:100pt/total' }, null);
  s2.db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('rr_vendor', 'codex')").run();
  seedHistory(s2.db, r2.planner);
  await assert.rejects(s2.engine.submit(s2.as(r2.planner), { plan: unpinnedPlan }), /≈ 40 codex points, over the 30 left/);

  // 2. goalVerify: codex is at 70% while agy is at 10% (and gemini is allowed for hard tasks).
  // Old vendorsAfter(m, 'claude') picked codex first; headroom ranking picks agy.
  const readings2 = [
    { vendor: 'codex', window: '5h', used_pct: 70, resets_at: resets },
    { vendor: 'agy', window: '5h', used_pct: 10, resets_at: resets },
  ];
  const hardSettings = { hard: ['claude', 'codex', 'gemini'] };
  const s3 = setupEngine({ settings: hardSettings, rankVendors: makeRank(readings2, hardSettings) });
  const r3 = await s3.startGoal({}, samplePlan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [samplePlan().tasks[0]] }));
  s3.agents.merge(s3.taskOf(r3.goal, 'api').id, { sha: 'a'.repeat(40) });
  await s3.feed(r3.goal, null, 'plan-done', 'done');
  await s3.engine.jobResult(s3.testJobs.at(-1).id, { sha: 'b'.repeat(40), status: 'pass', passed: 1, failed: 0, failures: [] });
  const verifier3 = s3.row(JSON.parse(s3.goal(r3.goal).final).verifier);
  assert.equal(verifier3.vendor, 'agy', 'final reviewer picks higher-headroom agy over codex');

  // When every non-claude vendor is in reserve, goalVerify falls back to claude's planner model.
  const readingsReserve = [
    { vendor: 'codex', window: '5h', used_pct: 90, resets_at: resets },
    { vendor: 'agy', window: '5h', used_pct: 90, resets_at: resets },
    { vendor: 'agy', window: '3p-5h', used_pct: 90, resets_at: resets },
  ];
  const s4 = setupEngine({ settings: hardSettings, rankVendors: makeRank(readingsReserve, hardSettings) });
  const r4 = await s4.startGoal({}, samplePlan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [samplePlan().tasks[0]] }));
  s4.agents.merge(s4.taskOf(r4.goal, 'api').id, { sha: 'a'.repeat(40) });
  await s4.feed(r4.goal, null, 'plan-done', 'done');
  await s4.engine.jobResult(s4.testJobs.at(-1).id, { sha: 'b'.repeat(40), status: 'pass', passed: 1, failed: 0, failures: [] });
  const verifier4 = s4.row(JSON.parse(s4.goal(r4.goal).final).verifier);
  assert.equal(verifier4.vendor, 'claude');

  // 3. Broker wiring: createCore passes live balanceOpts/rankVendors into createGoalEngine.
  const coreDb = openDb(':memory:');
  const core = createCore({
    db: coreDb, host: fakeHost(), settings: staticSettings({ hard: ['claude', 'codex', 'gemini'] }), clone: tempClones().clone,
    github: fakeGithub(), keys: { ...keyStore, getKey: () => null, getBudget: () => null },
    models: noAgy, saveVendor: () => {}, workerUrl: 'http://127.0.0.1:47800', runnerToken: 'RUN',
  });
  coreDb.prepare("INSERT INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES ('hl-w1', 'claude', '5h', 60, ?, ?), ('hl-w1', 'codex', '5h', 10, ?, ?)")
    .run(resets, nowIso(), resets, nowIso());
  coreDb.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('rr_vendor', 'codex')").run();
  const gCore = await core.call('goal.start', { spec: '# Thing\n\nBuild it', repo: 'gitgiant/demo', budget: 'claude:30pt/total,codex:100pt/total' });
  await flush(10);
  seedHistory(coreDb, gCore.planner);
  const coreSub = await core.call('goal.submit', { plan: unpinnedPlan }, { role: 'agent', agent: gCore.planner });
  assert.equal(coreSub.status, 'started', 'broker estimate uses live headroom rank (codex), admitting the plan');
  assert.match((await core.call('goal.status', { goal: gCore.goal })).estimate, /40 codex 5h points/);
});

test('goalVerify: the final reviewer stays tier 3 whatever prefer says', async () => {
  const resets = new Date(Date.now() + 2 * 3600e3).toISOString();
  const readings = [
    { vendor: 'codex', window: '5h', used_pct: 70, resets_at: resets },
    { vendor: 'agy', window: '5h', used_pct: 10, resets_at: resets },
  ];
  const settings = { hard: ['claude', 'codex', 'gemini'] };
  for (const prefer of ['best', 'balanced', 'cheap']) {
    const models = () => ({ ...loadModels(join(tmpdir(), 'none.json')), prefer });
    const s = setupEngine({ models, settings, rankVendors: (opts) => balanceRank({ settings, readings, now: Date.now(), ...opts }) });
    const r = await s.startGoal({}, samplePlan({ requirements: [{ id: 'R1', text: 'The API answers' }], tasks: [samplePlan().tasks[0]] }));
    s.agents.merge(s.taskOf(r.goal, 'api').id, { sha: 'a'.repeat(40) });
    await s.feed(r.goal, null, 'plan-done', 'done');
    await s.engine.jobResult(s.testJobs.at(-1).id, { sha: 'b'.repeat(40), status: 'pass', passed: 1, failed: 0, failures: [] });
    const verifier = s.row(JSON.parse(s.goal(r.goal).final).verifier);
    assert.equal(findModel(models(), verifier.vendor, verifier.model).tier, 3, `prefer=${prefer}: ${verifier.vendor} ${verifier.model}`);
  }
});
