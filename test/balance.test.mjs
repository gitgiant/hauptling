import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { slotPlan } from '../src/docker.mjs';
import { cliArgs } from '../src/cliargs.mjs';
import {
  detectAgyPlan, detectClaudePlan, detectCodexPlan, formatScores, formatUsageSummary,
  hardAllowed, hardFamily, rankVendors, scorePool, scoreWindow, WINDOW_MS,
} from '../src/balance.mjs';
import { settle, tempClones } from './clone-fixture.mjs';

const cfg = loadModels(join(tmpdir(), 'none.json'));
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const isoAfter = (ms) => new Date(NOW + ms).toISOString();
const H = 3600e3;
const D = 24 * H;

// ---------- Pure scoring table (no broker) ----------

test('scoreWindow & scorePool: pace compares 5h and week fairly on the usable band above reserve', () => {
  // Claude default reserve 20% → cap 80%. At 40% used, half the usable band is left; at half time left → pace = 1.0.
  const onPace = scoreWindow({ window: '5h', used_pct: 40, resets_at: isoAfter(2.5 * H) }, { reserve: 20, now: NOW });
  assert.equal(onPace.cap, 80);
  assert.equal(onPace.inReserve, false);
  assert.ok(Math.abs(onPace.pace - 1) < 1e-9);

  // Under pace: 10% used with half the week left (agy reserve 30% → cap 70%: shareLeft = 60/70, timeLeft = 0.5 → pace ≈ 1.714).
  const agyWeek = scoreWindow({ window: 'week', used_pct: 10, resets_at: isoAfter(3.5 * D) }, { reserve: 30, now: NOW });
  assert.ok(agyWeek.pace > 1.7 && agyWeek.pace < 1.72);

  // PRD motivating case: claude week at 79% (cap 80 → shareLeft 1/80) vs agy week at 10%.
  const claudeWeek = scoreWindow({ window: 'week', used_pct: 79, resets_at: isoAfter(3.5 * D) }, { reserve: 20, now: NOW });
  assert.ok(claudeWeek.pace < 0.03);
  assert.ok(agyWeek.pace > claudeWeek.pace * 50);

  // At or above 100 - reserve → in reserve, pace 0.
  const inRes = scoreWindow({ window: '5h', used_pct: 70, resets_at: isoAfter(2 * H) }, { reserve: 30, now: NOW });
  assert.equal(inRes.inReserve, true);
  assert.equal(inRes.pace, 0);

  // Passed reset counts as free (pace 1, not in reserve).
  const expired = scoreWindow({ window: '5h', used_pct: 95, resets_at: isoAfter(-1000) }, { reserve: 20, now: NOW });
  assert.equal(expired.inReserve, false);
  assert.equal(expired.pace, 1);

  // Worst window determines pool score (week drags down a fresh 5h).
  const pool = scorePool([
    { vendor: 'claude', window: '5h', used_pct: 10, resets_at: isoAfter(2 * H) },
    { vendor: 'claude', window: 'week', used_pct: 60, resets_at: isoAfter(6 * D) },
  ], { vendor: 'claude', reserve: 20, now: NOW });
  assert.equal(pool.worst.window, 'week');
  assert.ok(pool.score < 0.35);
});

test('scoring table: pace across 5h/week, per-vendor reserve, hard list, local first, API fallback', () => {
  const cases = [
    {
      name: 'claude week 79% loses to agy week 10%',
      readings: [
        { vendor: 'claude', window: 'week', used_pct: 79, resets_at: isoAfter(3.5 * D) },
        { vendor: 'codex', window: '5h', used_pct: 50, resets_at: isoAfter(4 * H) },
        { vendor: 'agy', window: 'week', used_pct: 10, resets_at: isoAfter(3.5 * D) },
      ],
      want: 'agy',
    },
    {
      name: '5h resetting soon beats week with higher used%',
      readings: [
        { vendor: 'claude', window: '5h', used_pct: 40, resets_at: isoAfter(1 * H) }, // share 0.5 / time 0.2 = 2.5
        { vendor: 'codex', window: '5h', used_pct: 20, resets_at: isoAfter(4 * H) },  // share 50/70 / time 0.8 = 0.89
        { vendor: 'agy', window: 'week', used_pct: 35, resets_at: isoAfter(5 * D) },  // share 35/70 / time 5/7 = 0.7
      ],
      want: 'claude',
    },
    {
      name: 'per-vendor reserve: codex 70% is in 30% reserve while claude 75% is under 20% reserve',
      readings: [
        { vendor: 'claude', window: '5h', used_pct: 75, resets_at: isoAfter(2.5 * H) },
        { vendor: 'codex', window: '5h', used_pct: 70, resets_at: isoAfter(2.5 * H) },
        { vendor: 'agy', window: '5h', used_pct: 70, resets_at: isoAfter(2.5 * H) },
      ],
      want: 'claude',
    },
    {
      name: 'hard list excludes gemini when removed; Opus on agy still counts as claude',
      readings: [
        { vendor: 'claude', window: '5h', used_pct: 85, resets_at: isoAfter(2 * H) }, // in reserve
        { vendor: 'codex', window: '5h', used_pct: 75, resets_at: isoAfter(2 * H) },  // in reserve
        { vendor: 'agy', window: '5h', used_pct: 5, resets_at: isoAfter(2 * H) },     // Gemini free, but excluded
        { vendor: 'agy', window: '3p-5h', used_pct: 15, resets_at: isoAfter(2 * H) }, // Opus on agy: counts as claude!
      ],
      opts: { difficulty: 'hard', settings: { hard: ['claude', 'codex'] } },
      want: 'agy',
      wantModel: 'claude-opus-5-5-medium',
    },
    {
      name: 'default hard list allows gemini (agy Gemini) for hard tasks',
      readings: [
        { vendor: 'claude', window: '5h', used_pct: 60, resets_at: isoAfter(4 * H) },
        { vendor: 'codex', window: '5h', used_pct: 60, resets_at: isoAfter(4 * H) },
        { vendor: 'agy', window: '5h', used_pct: 10, resets_at: isoAfter(2 * H) },
      ],
      opts: { difficulty: 'hard' },
      want: 'agy',
      wantModel: 'gemini-4-neon-high',
    },
    {
      name: 'local first for tier <= 1 with free endpoint, ignoring paid scores',
      readings: [
        { vendor: 'claude', window: '5h', used_pct: 0, resets_at: isoAfter(1 * H) },
      ],
      opts: { difficulty: 'easy', local: { free: true, model: 'Qwen3.6-35B-A3B', endpoint: 'desk' } },
      want: 'local',
      wantModel: 'Qwen3.6-35B-A3B',
    },
    {
      name: 'tier 2 never uses local even when endpoint is free',
      readings: [
        { vendor: 'claude', window: '5h', used_pct: 50, resets_at: isoAfter(4 * H) },
        { vendor: 'codex', window: '5h', used_pct: 10, resets_at: isoAfter(2 * H) },
        { vendor: 'agy', window: '5h', used_pct: 50, resets_at: isoAfter(4 * H) },
      ],
      opts: { difficulty: 'normal', local: { free: true, model: 'Qwen3.6-35B-A3B', endpoint: 'desk' } },
      want: 'codex',
    },
    {
      name: 'API billing skipped while any allowed plan vendor has headroom',
      readings: [
        { vendor: 'claude', window: '5h', used_pct: 85, resets_at: isoAfter(2 * H) }, // API
        { vendor: 'codex', window: '5h', used_pct: 50, resets_at: isoAfter(4 * H) },  // plan, headroom
        { vendor: 'agy', window: '5h', used_pct: 75, resets_at: isoAfter(2 * H) },    // in reserve
      ],
      opts: { billing: (v) => (v === 'claude' ? 'api' : 'plan') },
      want: 'codex',
    },
    {
      name: 'API billing used as fallback once every allowed plan vendor is in reserve',
      readings: [
        { vendor: 'claude', window: '5h', used_pct: 100, resets_at: isoAfter(2 * H) }, // API
        { vendor: 'codex', window: '5h', used_pct: 75, resets_at: isoAfter(2 * H) },  // in 30% reserve
        { vendor: 'agy', window: '5h', used_pct: 75, resets_at: isoAfter(2 * H) },    // in 30% reserve
      ],
      opts: { billing: (v) => (v === 'claude' ? 'api' : 'plan') },
      want: 'claude',
    },
    {
      name: 'reviewer excludes implementer vendor and picks highest-scoring remaining vendor',
      readings: [
        { vendor: 'claude', window: '5h', used_pct: 0, resets_at: isoAfter(1 * H) },   // implementer (excluded)
        { vendor: 'codex', window: '5h', used_pct: 50, resets_at: isoAfter(4 * H) },
        { vendor: 'agy', window: '5h', used_pct: 10, resets_at: isoAfter(2 * H) },
      ],
      opts: { exclude: ['claude'], tier: 2, review: true },
      want: 'agy',
    },
  ];

  for (const c of cases) {
    const res = rankVendors({ cfg, readings: c.readings, now: NOW, mode: 'rule', difficulty: 'normal', ...c.opts });
    assert.equal(res.chosen?.vendor, c.want, c.name);
    if (c.wantModel) assert.equal(res.chosen?.model, c.wantModel, c.name);
    assert.ok(res.scoresText.length > 0, `${c.name}: scoresText populated`);
  }
});

test('hardFamily & hardAllowed: Opus on agy counts as claude', () => {
  assert.equal(hardFamily('agy', 'claude-opus-5-5-high'), 'claude');
  assert.equal(hardFamily('agy', 'gemini-4-neon-high'), 'gemini');
  assert.equal(hardAllowed(['claude', 'codex'], 'agy', 'claude-opus-5-5-high'), true);
  assert.equal(hardAllowed(['claude', 'codex'], 'agy', 'gemini-4-neon-high'), false);
  assert.equal(hardAllowed(['claude', 'codex', 'gemini'], 'agy', 'gemini-4-neon-high'), true);
});

test('pins in rankVendors: kept when under reserve, moved with reason when in reserve, forced kept', () => {
  const readings = [
    { vendor: 'claude', window: '5h', used_pct: 85, resets_at: isoAfter(2 * H) },
    { vendor: 'codex', window: '5h', used_pct: 10, resets_at: isoAfter(2 * H) },
    { vendor: 'agy', window: '5h', used_pct: 50, resets_at: isoAfter(4 * H) },
  ];
  const moved = rankVendors({ cfg, readings, now: NOW, pin: { vendor: 'claude', model: 'sonnet-5-5', tier: 2 } });
  assert.equal(moved.chosen.vendor, 'codex');
  assert.equal(moved.chosen.model, 'gpt-6.2-sol');
  assert.match(moved.moved.reason, /moved from claude.*85%.*20% reserve.*codex gpt-6\.2-sol.*--force-vendor/);

  const kept = rankVendors({ cfg, readings, now: NOW, pin: { vendor: 'claude', model: 'sonnet-5-5', tier: 2 }, forceVendor: true });
  assert.equal(kept.chosen.vendor, 'claude');
  assert.equal(kept.chosen.model, 'sonnet-5-5');
  assert.equal(kept.moved, null);

  // Under reserve: pin stays on agy even though codex has a higher pace.
  const stayed = rankVendors({ cfg, readings, now: NOW, pin: { vendor: 'agy', model: 'gemini-4-neon-medium', tier: 2 } });
  assert.equal(stayed.chosen.vendor, 'agy');
  assert.equal(stayed.moved, null);

  // Pinned API vendor stays immediately even when plan vendors are free.
  const pinnedApi = rankVendors({
    cfg, readings, now: NOW,
    pin: { vendor: 'claude', model: 'sonnet-5-5', tier: 2 },
    billing: (v) => (v === 'claude' ? 'api' : 'plan'),
  });
  assert.equal(pinnedApi.chosen.vendor, 'claude');
  assert.equal(pinnedApi.chosen.billing, 'api');
  assert.equal(pinnedApi.moved, null);
});

// ---------- Plan detection (reads only plan fields; never returns tokens) ----------

test('plan detection: claude, codex JWT claim, agy usage, and slotPlan on disk without leaking tokens', (t) => {
  const SECRET = 'sk-secret-refresh-token-do-not-leak';
  assert.equal(detectClaudePlan({ claudeAiOauth: { subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x', accessToken: SECRET, refreshToken: SECRET } }), 'max 5x');
  assert.equal(detectClaudePlan({ claudeAiOauth: { subscriptionType: 'pro', rateLimitTier: 'default_claude_pro', accessToken: SECRET } }), 'pro');
  assert.equal(detectClaudePlan({ claudeAiOauth: { accessToken: SECRET } }), null);

  const jwt = (payload) => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig-${SECRET}`;
  const codexAuth = {
    tokens: {
      id_token: jwt({ email: 'user@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }),
      access_token: SECRET,
      refresh_token: SECRET,
    },
  };
  const codexPlan = detectCodexPlan(codexAuth);
  assert.equal(codexPlan, 'plus');
  assert.ok(!String(codexPlan).includes(SECRET) && !String(codexPlan).includes('user@example.com'));
  assert.equal(detectCodexPlan({ tokens: { id_token: 'not-a-jwt' } }), null);

  assert.equal(detectAgyPlan({ plan_type: 'ultra', email: 'me@example.com' }), 'ultra');
  assert.equal(detectAgyPlan({ command: { data: { tier: 'pro' } } }), 'pro');
  assert.equal(detectAgyPlan({ plan: 'me@example.com' }), null, 'emails are rejected');
  assert.equal(detectAgyPlan({ tier: 'sk-ant-api03-123456' }), null, 'tokens are rejected');

  const dir = mkdtempSync(join(tmpdir(), 'hl-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'claude'), { recursive: true });
  mkdirSync(join(dir, 'codex'), { recursive: true });
  writeFileSync(join(dir, 'claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', refreshToken: SECRET } }));
  writeFileSync(join(dir, 'codex', 'auth.json'), JSON.stringify(codexAuth));
  assert.equal(slotPlan('hl-w1', 'claude', dir), 'max 20x');
  assert.equal(slotPlan('hl-w1', 'codex', dir), 'plus');
  assert.equal(slotPlan('hl-w1', 'agy', dir), null);
});

// ---------- Core integration: spawn scores, pin move, re-score at start, reviewer, usage.summary ----------

async function setupCore({ settings: extraSettings = {}, plans = { claude: 'max 5x', codex: 'plus' }, usageProbe, getKey = () => null } = {}) {
  const db = openDb(':memory:');
  const clones = tempClones();
  const host = {
    workRoot: '/hl/work', alive: true,
    async run() { return { stdout: '' }; },
    async startWorker() {}, async stopWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    attachArgv: () => [], async hostGit() { return 'main'; },
    slotPlan: (_slots, v) => plans[v] || null,
    signedIn: async (slots) => slots,
    usageProbe,
  };
  const gh = {
    gitAuthEnv: async () => ({}), prFind: async () => null, requiredChecks: async () => [],
    prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/1`, number: 1 }),
    prAutoMerge: async () => {}, prMerge: async () => {}, prComment: async () => {},
    prView: async () => ({ state: 'OPEN', headRefOid: 'abc', statusCheckRollup: [] }),
  };
  const models = loadModels(join(tmpdir(), 'none.json'));
  const core = createCore({
    db, host, clone: clones.clone, github: gh, settings: staticSettings(extraSettings),
    keys: { ...keyStore, getKey, getBudget: () => null, getUpTo: () => null, getExhausted: () => null },
    models: () => models,
    saveVendor: (v, enabled) => { models.vendors[v].enabled = enabled; },
    workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN',
  });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 6, review: true });
  let seq = 0;
  const reading = (vendor, used, { window = '5h', resets = 2 * H, slot = 'hl-w1' } = {}) => db.prepare(
    'INSERT OR REPLACE INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(slot, vendor, window, used, resets == null ? null : new Date(Date.now() + resets).toISOString(), new Date(Date.UTC(2026, 0, 1) + ++seq * 1000).toISOString());
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const as = (id) => core.authenticate(row(id).token, 'ADMIN');
  const runner = core.authenticate('RUN', 'ADMIN');
  return { db, core, d, reading, row, as, runner };
}

test('core: spawn returns scores, moves pin in reserve with reason, --force-vendor keeps pin', async () => {
  const { core, d, reading } = await setupCore();
  reading('claude', 85);
  reading('codex', 40, { resets: 4 * H });
  reading('agy', 10, { resets: 2 * H });

  const auto = await core.call('spawn', { delegator: d, brief: 'task', mode: 'rule', difficulty: 'normal' });
  await settle();
  assert.equal(auto.vendor, 'agy');
  assert.match(auto.scores, /agy .*codex .*claude 0 \(res\)/);

  const pinned = await core.call('spawn', { delegator: d, brief: 'task', vendor: 'claude', model: 'sonnet-5-5' });
  await settle();
  assert.equal(pinned.vendor, 'agy');
  assert.equal(pinned.model, 'gemini-4-neon-medium');
  assert.match(pinned.moved, /moved from claude.*85%.*--force-vendor/);

  const forced = await core.call('spawn', { delegator: d, brief: 'task', vendor: 'claude', model: 'sonnet-5-5', forceVendor: true });
  await settle();
  assert.equal(forced.vendor, 'claude');
  assert.equal(forced.model, 'sonnet-5-5');
  assert.equal(forced.moved, undefined);
  assert.match(forced.warning, /--force-vendor/);
});

test('core: queued spawn and released plan task re-score at start time and rename', async () => {
  const { db, core, d, reading, row, as, runner } = await setupCore();
  await core.call('delegator.set', { delegator: d, review: false, gate: false });
  // Hold queue with max_agents = 0 while claude wins initially.
  db.prepare('UPDATE delegators SET max_agents = 0 WHERE id = ?').run(d);
  reading('claude', 10, { resets: 2 * H });
  reading('codex', 55, { resets: 4 * H });
  reading('agy', 55, { resets: 4 * H });
  const q = await core.call('spawn', { delegator: d, brief: 'queued task', mode: 'rule', difficulty: 'normal' });
  assert.equal(q.vendor, 'claude');
  assert.equal(q.state, 'queued');

  // Before it starts, claude burns down and codex has the best pace.
  reading('claude', 65, { resets: 4 * H, slot: 'hl-w2' });
  reading('codex', 5, { resets: 2 * H, slot: 'hl-w2' });
  db.prepare('UPDATE delegators SET max_agents = 6 WHERE id = ?').run(d);
  await core.startQueued(d);
  await settle();
  const resolved = (await core.call('agent.resolve', { agent: q.id })).id;
  const started = row(resolved);
  assert.equal(started.vendor, 'codex');
  assert.equal(started.state, 'working');
  assert.notEqual(started.id, q.id);
  const ev = db.prepare("SELECT text FROM events WHERE kind = 'renamed'").all();
  assert.equal(ev.length, 1);
  assert.match(ev[0].text, /codex/);

  // Plan task held on dependsOn re-scores when released after its dependency finishes.
  reading('claude', 5, { resets: 2 * H, slot: 'hl-w3' });
  reading('codex', 60, { resets: 4 * H, slot: 'hl-w3' });
  reading('agy', 60, { resets: 4 * H, slot: 'hl-w3' });
  const plan = await core.call('plan.submit', {
    delegator: d,
    plan: {
      tasks: [
        { name: 'first', brief: '# First\nDo first', difficulty: 'normal', paths: ['a/**'] },
        { name: 'second', brief: '# Second\nDo second', difficulty: 'normal', dependsOn: ['first'], paths: ['b/**'] },
      ],
    },
  });
  await settle();
  const firstId = plan.tasks.find(t => t.task === 'first').id;
  const secondOrig = plan.tasks.find(t => t.task === 'second').id;
  assert.equal(row(secondOrig).vendor, 'claude');
  assert.equal(row(secondOrig).state, 'waiting');

  // By the time `first` finishes, agy has the best pace; `second` re-scores to agy on start.
  reading('claude', 65, { resets: 4 * H, slot: 'hl-w1' });
  reading('agy', 5, { resets: 2 * H, slot: 'hl-w1' });
  await core.call('report', { text: 'first done' }, as(firstId));
  await settle(); await settle();
  const secondNow = (await core.call('agent.resolve', { agent: secondOrig })).id;
  assert.equal(row(secondNow).vendor, 'agy');
  assert.equal(row(secondNow).state, 'working');
  assert.notEqual(secondNow, secondOrig);
  assert.ok(runner);
});

test('core: a reset refresh moves queued spawns and plan tasks even at the worker limit', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const probed = [];
  const { db, core, d, reading, row } = await setupCore({
    usageProbe: async (_slot, vendor) => {
      probed.push(vendor);
      return { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: (Date.now() + 2 * H) / 1000 } } };
    },
  });
  db.prepare('UPDATE delegators SET max_agents = 1 WHERE id = ?').run(d);
  reading('claude', 55, { resets: 4 * H });
  reading('codex', 90, { resets: H });
  reading('agy', 65, { resets: 4 * H });
  await core.recover();
  const running = await core.call('spawn', { delegator: d, brief: 'existing worker', mode: 'rule', vendor: 'claude' });
  await settle();
  const q = await core.call('spawn', { delegator: d, brief: 'queued spawn', mode: 'rule' });
  const plan = await core.call('plan.submit', {
    delegator: d, plan: { tasks: [{ name: 'queued', brief: 'queued plan task', difficulty: 'normal', paths: ['a/**'] }] },
  });
  const ids = [q.id, plan.tasks[0].id];
  for (const id of ids) assert.equal(row(id).vendor, 'claude');
  t.mock.timers.tick(H);
  await settle();
  assert.deepEqual(probed, ['codex']);
  assert.equal(core.lastRefresh('codex').status, 'ok');
  for (const old of ids) {
    const { id } = await core.call('agent.resolve', { agent: old });
    assert.notEqual(id, old);
    assert.equal(row(id).vendor, 'codex');
    assert.equal(row(id).state, 'queued');
  }
  assert.equal(core.usageSummary().nextResets[0].resets_at, isoAfter(3 * H));
  assert.equal(row(running.id).state, 'working');
  assert.equal(row(running.id).vendor, 'claude');
});

test('core: a winning near reset keeps a task queued, names the window, and wakes it', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const { core, d, reading, row } = await setupCore({
    usageProbe: async () => JSON.stringify({ bucket: { id: 'gemini-5h', window: '5h', remaining_fraction: 1, reset_time: isoAfter(5 * H) } }),
  });
  reading('claude', 60, { resets: 4 * H });
  reading('codex', 60, { resets: 4 * H });
  reading('agy', 90, { resets: 15 * 60e3 });
  await core.recover();
  const q = await core.call('spawn', { delegator: d, brief: 'wait for Gemini', mode: 'rule' });
  assert.equal(q.vendor, 'agy');
  assert.equal(q.state, 'queued');
  assert.match(q.waiting, /^waits for agy Gemini 5h reset at /);
  assert.equal(core.headroomNote(row(q.id)), q.waiting);
  const summary = core.usageSummary();
  assert.deepEqual(summary.resetWaits, [{ id: q.id, vendor: 'agy', window: '5h', resets_at: isoAfter(15 * 60e3) }]);
  const usage = formatUsageSummary(summary);
  assert.ok(usage.includes(`${q.id} ${q.waiting}`));
  assert.match(usage, /Next resets\n  agy Gemini 5h at /);
  t.mock.timers.tick(15 * 60e3);
  await settle();
  assert.equal(core.lastRefresh('agy').status, 'ok');
  assert.equal(row(q.id).state, 'working');
  assert.deepEqual(core.usageSummary().resetWaits, []);
});

test('core: a reset outside the configured horizon allows another vendor to start', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { core, d, reading } = await setupCore({ settings: { resetSoonMin: 5 } });
  reading('claude', 60, { resets: 4 * H });
  reading('codex', 60, { resets: 4 * H });
  reading('agy', 90, { resets: 6 * 60e3 });
  const q = await core.call('spawn', { delegator: d, brief: 'start now', mode: 'rule' });
  assert.equal(q.vendor, 'claude');
  assert.notEqual(q.state, 'queued');
  assert.equal(q.waiting, undefined);
  await settle();
});

test('core: a reset preserves a queued forced pin', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const { db, core, d, reading, row } = await setupCore({
    usageProbe: async () => ({ rateLimits: { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: (Date.now() + H) / 1000 } } }),
  });
  const limit = db.prepare('UPDATE delegators SET max_agents = ? WHERE id = ?');
  limit.run(0, d);
  reading('claude', 90, { resets: 4 * H });
  reading('codex', 90, { resets: 10 * 60e3 });
  await core.recover();
  const q = await core.call('spawn', { delegator: d, brief: 'keep Claude', mode: 'rule', vendor: 'claude', forceVendor: true });
  limit.run(6, d);
  t.mock.timers.tick(10 * 60e3);
  await settle();
  assert.equal((await core.call('agent.resolve', { agent: q.id })).id, q.id);
  assert.equal(row(q.id).vendor, 'claude');
  assert.equal(row(q.id).state, 'working');
});

test('core: toggling a vendor re-arms reset wakeups and enabling it re-scores queued work', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const probed = [];
  const { db, core, d, reading, row } = await setupCore({
    usageProbe: async (_slot, vendor) => {
      probed.push(vendor);
      return JSON.stringify({ bucket: { id: 'gemini-5h', window: '5h', remaining_fraction: 1, reset_time: isoAfter(5 * H) } });
    },
  });
  db.prepare('UPDATE delegators SET max_agents = 0 WHERE id = ?').run(d);
  reading('claude', 55, { resets: 4 * H });
  reading('codex', 60, { resets: 4 * H });
  reading('agy', 10, { resets: H });
  await core.recover();
  await core.call('vendor.enable', { vendor: 'agy', enabled: false });
  t.mock.timers.tick(H);
  await settle();
  assert.deepEqual(probed, []);
  const q = await core.call('spawn', { delegator: d, brief: 'rebalance on enable', mode: 'rule' });
  assert.equal(q.vendor, 'claude');
  reading('agy', 10, { resets: H });
  await core.call('vendor.enable', { vendor: 'agy', enabled: true });
  await settle();
  const { id } = await core.call('agent.resolve', { agent: q.id });
  assert.notEqual(id, q.id);
  assert.equal(row(id).vendor, 'agy');
  t.mock.timers.tick(H);
  await settle();
  assert.deepEqual(probed, ['agy']);
});

test('core: setting a key re-scores queued tasks using the new billing mode', async () => {
  let key = null;
  const { core, d, reading, row } = await setupCore({ getKey: (v) => v === 'codex' ? key : null });
  reading('claude', 85);
  reading('codex', 95);
  reading('agy', 90);
  const q = await core.call('spawn', { delegator: d, brief: 'wait for API fallback', mode: 'rule' });
  assert.equal(q.vendor, 'claude');
  assert.equal(q.state, 'queued');
  key = 'test-key';
  await core.call('key.changed');
  await settle();
  const { id } = await core.call('agent.resolve', { agent: q.id });
  assert.equal(row(id).vendor, 'codex');
  assert.equal(row(id).billing, 'api');
  assert.equal(row(id).state, 'working');
});

test('core: reviewer excludes implementer and picks highest-scoring vendor', async () => {
  const { core, d, reading, row, as, runner } = await setupCore();
  reading('claude', 5, { resets: 2 * H });
  reading('codex', 60, { resets: 4 * H });
  reading('agy', 10, { resets: 2 * H });

  const impl = await core.call('spawn', { delegator: d, brief: '# Impl\nWork', vendor: 'claude', model: 'sonnet-5-5' });
  await settle();
  await core.call('report', { text: 'done' }, as(impl.id));
  await settle();
  const job = (await core.call('test.claim', { wait: 0 }, runner)).job;
  await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
  await settle();
  const rev = row(row(impl.id).reviewer);
  assert.equal(rev.vendor, 'agy', 'agy beats codex by headroom pace while claude is excluded');
});

test('core: usage.summary and formatUsageSummary show plan type, reserve, and pace; --force-vendor CLI arg', async () => {
  const { core, reading } = await setupCore();
  reading('claude', 20, { window: '5h', resets: 2 * H });
  reading('claude', 40, { window: 'week', resets: 3 * D });
  reading('codex', 75, { window: '5h', resets: 2 * H });

  const summary = await core.call('usage.summary');
  const claude = summary.vendors.find(v => v.vendor === 'claude');
  const codex = summary.vendors.find(v => v.vendor === 'codex');
  assert.equal(claude.plan, 'max 5x');
  assert.equal(claude.reserve, 20);
  assert.equal(codex.plan, 'plus');
  assert.equal(codex.reserve, 30);
  assert.equal(codex.pools[0].inReserve, true);

  const text = formatUsageSummary(summary);
  assert.match(text, /claude.*max 5x.*reserve 20%/);
  assert.match(text, /codex.*plus.*reserve 30%.*in reserve/);
  assert.match(text, /pace /);
  assert.match(text, /hard tasks: claude, codex, gemini/);

  assert.equal(cliArgs('spawn', ['--brief', 'b.md', '--vendor', 'claude', '--force-vendor']).forceVendor, true);
  assert.equal(WINDOW_MS['5h'], 5 * H);
  assert.equal(WINDOW_MS.week, 7 * D);
  assert.equal(typeof formatScores, 'function');
});

test('agy tiers: normal and no-difficulty work runs neon-medium, easy flash, hard neon-high, explicit kept', async () => {
  const { core, d, reading } = await setupCore();
  // Claude and Codex in their reserve, so every spawn lands on agy (Gemini pool).
  reading('claude', 85);
  reading('codex', 90);
  reading('agy', 10, { resets: 2 * H });
  const spawnAgy = async (o) => { const r = await core.call('spawn', { delegator: d, brief: 'task', ...o }); await settle(); return r; };

  assert.equal((await spawnAgy({ mode: 'rule', difficulty: 'normal' })).model, 'gemini-4-neon-medium');
  assert.equal((await spawnAgy({ mode: 'rule', difficulty: 'easy' })).model, 'gemini-3.8-flash-medium');
  assert.equal((await spawnAgy({ mode: 'rule', difficulty: 'hard' })).model, 'gemini-4-neon-high');
  assert.equal((await spawnAgy({ mode: 'rule' })).model, 'gemini-4-neon-medium', 'no difficulty counts as normal');
  assert.equal((await spawnAgy({ vendor: 'agy', model: 'gemini-4-neon-high', difficulty: 'normal' })).model, 'gemini-4-neon-high', 'an explicit model is kept');
});

test('agy tiers: a pinned tier-3 model moved to agy gets the tier its difficulty needs', async () => {
  const { core, d, reading } = await setupCore();
  reading('claude', 85);
  reading('codex', 90);
  reading('agy', 10, { resets: 2 * H });
  const moved = await core.call('spawn', { delegator: d, brief: 'task', vendor: 'claude', model: 'opus-5-5', mode: 'rule', difficulty: 'normal' });
  await settle();
  assert.equal(moved.vendor, 'agy');
  assert.equal(moved.model, 'gemini-4-neon-medium');
  assert.match(moved.moved, /moved from claude/);

  const hard = await core.call('spawn', { delegator: d, brief: 'task', vendor: 'claude', model: 'opus-5-5', mode: 'rule', difficulty: 'hard' });
  await settle();
  assert.equal(hard.vendor, 'agy');
  assert.equal(hard.model, 'gemini-4-neon-high');
});
