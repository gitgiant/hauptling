// Local (pi) workers in the rotation (PRD "Local models" phase 2, scheduling): tier 0, easy work first while an
// endpoint can take it, configured slots per endpoint, no paid slot or usage window, and escalation to a paid vendor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { isQuietEvent } from '../src/core.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import { defaults, staticSettings } from '../src/settings.mjs';
import { createLocal, listText } from '../src/local.mjs';
import * as keyStore from '../src/keys.mjs';
import { localFits, loadModels, setVendorEnabled, shownEffort } from '../src/models.mjs';
import { BRIEF_GUARD_MAX, guardContent, guardMaxFor, guardText } from '../src/pi/worker.mjs';
import { agentWorking, git, settle, tempClones, waitFor } from './clone-fixture.mjs';
import * as A from '../src/agents.mjs';


function fakeHost() {
  const calls = [];
  const briefs = new Map();
  return {
    calls, briefs, slotList: ['hl-w1', 'hl-w2', 'hl-w3'],
    async run(user, argv, { input } = {}) {
      calls.push([user, ...argv]);
      const path = argv.find(arg => arg.endsWith('/.hauptling/brief.md'));
      if (path && input) briefs.set(path, input);
      return { stdout: '' };
    },
    workRoot: '/hl/work',
    async startWorker({ slot, id, argv, env }) { calls.push(['tmux', slot, id, argv, env.HAUPTLING_LOCAL]); },
    async tmuxType() {},
    async stopWorker(slot, id) { calls.push(['kill', id]); },
    async pauseWorker(slot, id) { calls.push(['pause', id]); },
    async unpauseWorker(slot, id) { calls.push(['unpause', id]); },
    async restartWorker({ id }) { calls.push(['restart', id]); return true; },
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
    async hostGit() { return 'main'; },
  };
}

function fakeGithub() {
  const log = [];
  const merged = new Set();
  let next = 5;
  return {
    log, gitAuthEnv: async () => ({}), prFind: async () => null, requiredChecks: async () => [],
    prCreate: async (slug, head) => {
      log.push(['create', head]);
      const number = next++;
      return { url: `https://github.com/${slug}/pull/${number}`, number };
    },
    prAutoMerge: async () => {}, prMerge: async (slug, n) => { log.push(['merge', n]); merged.add(n); },
    prClose: async (slug, n, text) => { log.push(['close', n, text]); },
    prView: async (slug, n) => ({ state: merged.has(n) ? 'MERGED' : 'OPEN', headRefOid: 'abc1234def', statusCheckRollup: [] }),
  };
}

/** A fake llama.cpp router behind `fetch`: `ep.models` [{id, loaded, ctx}], `ep.down`. */
function fakeFetch(ep) {
  return async (url) => {
    if (ep.down) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const u = new URL(url);
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (u.pathname === '/v1/models') return ok({ data: ep.models.map(m => ({ id: m.id, status: { value: m.loaded ? 'loaded' : 'unloaded' } })) });
    if (u.pathname === '/props') return ok({ default_generation_settings: { n_ctx: ep.models.find(m => m.id === u.searchParams.get('model'))?.ctx } });
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

async function setup({ models: found = [{ id: 'Qwen3.6-35B-A3B', loaded: true, ctx: 65536 }], endpoint = {}, extraEndpoints = [], rules, withLocal = true, parkDelayMs, mutateModels, withoutEndpoints = false } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub();
  const ep = { models: found, down: false };
  const cfg = { local: { endpoints: withoutEndpoints ? [] : [{ name: 'desk', url: 'http://desk:9931', ...endpoint }, ...extraEndpoints] } };
  const local = withLocal ? createLocal({ db, config: () => cfg, fetch: fakeFetch(ep) }) : null;
  await local?.refresh();
  const flags = { localOff: false };
  const models = () => {
    const m = { ...loadModels(join(tmpdir(), 'none.json')), ...cfg };
    if (rules) m.rules = rules;
    if (flags.localOff) m.vendors = { ...m.vendors, local: { enabled: false } };
    if (flags.noEndpoints) m.local = { endpoints: [] }; // the last endpoint removed from models.json
    // The local instance reads `cfg` (the same models.json), so the flag edits it in place too.
    if (flags.noWorkerJobs) for (const e of cfg.local.endpoints) e.jobs = { ...e.jobs, worker: [] };
    if (mutateModels) mutateModels(m);
    return m;
  };
  const settings = staticSettings({ flakyRerun: false });
  const clones = tempClones();
  const core = createCore({ db, host, settings, clone: clones.clone, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, models, local, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN', parkDelayMs });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 6 });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const events = (kind) => db.prepare('SELECT * FROM events WHERE kind = ? ORDER BY id').all(kind);
  const easy = (brief = '# Small\nDo it.') => core.call('spawn', { delegator: d, brief, mode: 'rule', difficulty: 'easy' });
  const reading = (vendor, used, minutes) => db.prepare(
    "INSERT OR REPLACE INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES ('hl-w1', ?, '5h', ?, ?, ?)",
  ).run(vendor, used, new Date(Date.now() + minutes * 60e3).toISOString(), new Date().toISOString());
  return { db, host, gh, clones, cfg, ep, local, core, d, row, events, easy, flags, settings, reading };
}

test('rotation: easy work goes to a local worker first while its endpoint can take one; other work never', async () => {
  const { core, d, row, easy, local } = await setup();
  const a = await easy();
  assert.equal(a.vendor, 'local');
  assert.equal(a.model, 'Qwen3.6-35B-A3B');
  await settle();
  assert.equal(row(a.id).state, 'working');
  // Normal and hard, cheapest, and a chosen model stay on the paid rotation.
  for (const o of [{ mode: 'rule', difficulty: 'normal' }, { mode: 'rule', difficulty: 'hard' }, { mode: 'cheapest' }, { vendor: 'claude', model: 'haiku-5-5' }]) {
    assert.notEqual((await core.call('spawn', { delegator: d, brief: 'x', ...o })).vendor, 'local', JSON.stringify(o));
  }
  // `local list` and `models` name the worker on its endpoint; local Qwen counts as tier 1.
  const l = local.list();
  assert.equal(l.endpoints[0].worker, a.id);
  assert.equal(l.endpoints[0].models[0].tier, 1);
  assert.match(listText(l), new RegExp(`up\\s+worker: ${a.id}[\\s\\S]*tier 1`));
});

test('the local implementation brief asks for acceptance tests as each changed path lands', async () => {
  const { host, row, easy } = await setup();
  const a = await easy('# Review handling\nUpdate the fix-up and hand-off paths.');
  const brief = await waitFor(() => host.briefs.get(`${row(a.id).dir}/.hauptling/brief.md`), 'local implementation brief');
  assert.match(brief, /Add and run a new acceptance test as each changed behaviour path lands/);
});

test('the Codex implementation brief asks for a new test as each path lands', async () => {
  const { core, d, host, row } = await setup();
  const brief = '# Review handling\nUpdate the fix-up and hand-off paths.';
  const a = await core.call('spawn', { delegator: d, vendor: 'codex', mode: 'cheapest', brief });
  assert.equal(a.vendor, 'codex');
  const rendered = await waitFor(() => host.briefs.get(`${row(a.id).dir}/.hauptling/brief.md`), 'Codex implementation brief');
  assert.ok(rendered.includes(brief));
  assert.match(rendered, /Add and run a new acceptance test as each changed behaviour path lands/);
  assert.match(rendered, /Assertion edits alone do not count/);
});

test('one local worker per endpoint: a second easy task goes to the paid rotation; an explicit one queues', async () => {
  const { core, d, row, easy, db } = await setup();
  const a = await easy();
  await settle();
  const b = await easy();
  assert.notEqual(b.vendor, 'local', 'the endpoint is taken: the paid rotation');
  const c = await core.call('spawn', { delegator: d, brief: 'mine', vendor: 'local' });
  assert.equal(c.vendor, 'local');
  assert.equal(c.model, 'Qwen3.6-35B-A3B', '--vendor local alone picks the worker model');
  await settle();
  assert.equal(row(c.id).state, 'queued');
  assert.match(core.blockerNote(row(c.id)), /waiting for local: desk runs local_/);
  // A local worker takes no paid vendor's slot: claude workers still find all three.
  assert.equal(core.freeSlots('claude').length, 3 - db.prepare("SELECT COUNT(*) n FROM agents WHERE vendor = 'claude' AND slot IS NOT NULL").get().n);
  assert.equal(row(a.id).billing, 'plan');
  await core.call('kill', { agent: a.id });
  await settle();
  assert.equal(row(c.id).state, 'working', 'the endpoint is free: the queued one starts');
});

test('prefer local: an easy task with the worker busy queues for local (no paid spawn), then starts when it frees', async () => {
  const { core, d, row, easy } = await setup({ mutateModels: m => { m.prefer = 'local'; } });
  const a = await easy();
  await settle();
  const b = await easy();
  assert.equal(b.vendor, 'local', 'tier 1 under local preference waits for local, not paid');
  assert.equal(b.model, 'Qwen3.6-35B-A3B');
  await settle();
  assert.equal(row(b.id).state, 'queued');
  await core.call('kill', { agent: a.id });
  await settle();
  assert.equal(row(b.id).state, 'working', 'the endpoint is free: the queued one starts');
});

test('prefer local with no endpoint configured: tier ≤ 1 tasks go paid at once, not queued (PRD 2026-12-04)', async () => {
  const { row, easy } = await setup({ withoutEndpoints: true, mutateModels: m => { m.prefer = 'local'; } });
  const a = await easy();
  assert.notEqual(a.vendor, 'local', 'no endpoint: local is not a candidate, the paid rotation is');
  await settle();
  assert.equal(row(a.id).state, 'working', 'the task starts paid at once instead of queueing for local forever');
});

test('prefer local with every endpoint disabled: tier ≤ 1 tasks go paid at once, not queued (PRD 2026-12-04)', async () => {
  const s = await setup({ mutateModels: m => { m.prefer = 'local'; } });
  s.flags.localOff = true; // `hauptling vendor disable local`: endpoints configured but all disabled
  const a = await s.easy();
  assert.notEqual(a.vendor, 'local', 'local disabled: local is not a candidate, the paid rotation is');
  await settle();
  assert.equal(s.row(a.id).state, 'working', 'the task starts paid at once instead of queueing for local forever');
});

test('prefer local: a task queued for local re-ranks to paid at its start check when local is disabled (PRD 2026-12-04)', async () => {
  const s = await setup({ mutateModels: m => { m.prefer = 'local'; } });
  const a = await s.easy();
  await settle();
  const b = await s.easy();
  assert.equal(b.vendor, 'local');
  assert.equal(s.row(b.id).state, 'queued', 'the endpoint is busy: b queues for local');
  s.flags.localOff = true; // local goes away while b waits
  await s.core.call('kill', { agent: a.id });
  await settle();
  const moved = s.row((await s.core.call('agent.resolve', { agent: b.id })).id);
  assert.notEqual(moved.vendor, 'local', 'b re-ranks at its start check: no endpoint candidate left');
  assert.equal(moved.state, 'working', 'b starts paid instead of waiting for local');
});

test('prefer local: a task queued for local starts paid when the last endpoint is removed (review round 1)', async () => {
  const s = await setup({ mutateModels: m => { m.prefer = 'local'; } });
  const a = await s.easy();
  await settle();
  const b = await s.easy();
  assert.equal(s.row(b.id).state, 'queued', 'the endpoint is busy: b queues for local');
  s.flags.noEndpoints = true; // the last endpoint is removed while b waits
  await s.core.call('kill', { agent: a.id });
  await settle();
  const moved = s.row((await s.core.call('agent.resolve', { agent: b.id })).id);
  assert.notEqual(moved.vendor, 'local', 'no usable endpoint: b re-ranks to a paid vendor');
  assert.equal(moved.state, 'working', 'b starts paid instead of waiting for local');
});

test('prefer local: no endpoint takes worker models (jobs.worker: []) → queued local tasks start paid (review round 2)', async () => {
  const s = await setup({ mutateModels: m => { m.prefer = 'local'; } });
  const a = await s.easy();
  await settle();
  const b = await s.easy();
  assert.equal(s.row(b.id).state, 'queued', 'the endpoint is busy: b queues for local');
  s.flags.noWorkerJobs = true; // every healthy endpoint now has jobs.worker: []
  await s.core.call('kill', { agent: a.id });
  await settle();
  const moved = s.row((await s.core.call('agent.resolve', { agent: b.id })).id);
  assert.notEqual(moved.vendor, 'local', 'no worker model: b re-ranks to a paid vendor instead of queueing local');
  assert.equal(moved.state, 'working', 'b starts paid');
});

test('prefer local: a task queued for local starts paid when the worker job is off (review round 1)', async () => {
  const s = await setup({ mutateModels: m => { m.prefer = 'local'; } });
  const a = await s.easy();
  await settle();
  const b = await s.easy();
  assert.equal(s.row(b.id).state, 'queued', 'the endpoint is busy: b queues for local');
  s.local.setJob('worker', false); // `hauptling local set worker off`: endpoints stay up
  await s.core.call('kill', { agent: a.id });
  await settle();
  const moved = s.row((await s.core.call('agent.resolve', { agent: b.id })).id);
  assert.notEqual(moved.vendor, 'local', 'worker job off: b re-ranks to a paid vendor');
  assert.equal(moved.state, 'working', 'b starts paid instead of waiting for local');
});

test('a shared model can use a second endpoint when the first has reserved all slots', async () => {
  const db = openDb(':memory:');
  const endpoints = [{ name: 'desk', url: 'http://desk:9931' }, { name: 'spare', url: 'http://spare:9931' }];
  const shared = { id: 'shared', loaded: true, ctx: 65536 };
  const unique = { id: 'unique', loaded: true, ctx: 65536 };
  const desk = fakeFetch({ models: [shared] });
  const spare = fakeFetch({ models: [shared, unique] });
  const local = createLocal({
    db,
    config: () => ({ local: { endpoints } }),
    fetch: (url) => (new URL(url).hostname === 'desk' ? desk(url) : spare(url)),
  });
  await local.refresh();
  const busy = new Map([['desk', ['worker waiting for rework']]]);
  assert.deepEqual(local.workerReady({ model: shared.id, busy }), { endpoint: 'spare', model: shared.id });
  assert.deepEqual(local.workerReady({ busy }), { endpoint: 'spare', model: shared.id });
});

test('placement fills shared model slots by available capacity and launches each worker on the selected endpoint', async () => {
  const s = await setup({ extraEndpoints: [{ name: 'spare', url: 'http://spare', workers: 2 }] });
  const agents = await Promise.all([s.easy(), s.easy(), s.easy()]);
  await settle();
  assert.deepEqual(agents.map(a => a.vendor), ['local', 'local', 'local']);
  const launched = id => JSON.parse(s.host.calls.find(call => call[0] === 'tmux' && call[2] === id)[4]).endpoint;
  assert.deepEqual(agents.map(a => launched(a.id)), ['spare', 'desk', 'spare']);
  assert.deepEqual(s.local.chips().map(e => [e.name, e.workers_used, e.workers]), [['desk', 1, 1], ['spare', 2, 2]]);
  assert.match(listText(s.local.list()), /workers: 2\/2/);
  assert.notEqual((await s.easy()).vendor, 'local');
});

test('a queued model pin starts on the endpoint that frees a slot', async () => {
  const s = await setup({ extraEndpoints: [{ name: 'spare', url: 'http://spare' }] });
  await s.easy();
  const second = await s.easy();
  const pinned = await s.core.call('spawn', { delegator: s.d, brief: 'pin', vendor: 'local', model: second.model });
  assert.equal(s.row(pinned.id).state, 'queued');
  await s.core.call('kill', { agent: second.id });
  await settle();
  assert.equal(s.row(pinned.id).state, 'working');
  assert.deepEqual(s.local.list().endpoints[1].worker_ids, [pinned.id]);
});

test('a pinned paid vendor moving to a shared local model records and launches on the free endpoint', async () => {
  const s = await setup({ extraEndpoints: [{ name: 'spare', url: 'http://spare' }] });
  const first = await s.easy();
  await settle();
  assert.deepEqual(s.local.list().endpoints[0].worker_ids, [first.id]);
  // Put claude in reserve and pause starts so the queued move must reserve spare (not busy desk).
  s.reading('claude', 95, 60);
  s.db.prepare('UPDATE delegators SET max_agents = 0 WHERE id = ?').run(s.d);
  const moved = await s.core.call('spawn', { delegator: s.d, brief: 'moved from claude', vendor: 'claude', mode: 'rule', difficulty: 'easy' });
  assert.equal(moved.vendor, 'local');
  assert.notEqual((await s.easy('overflow')).vendor, 'local', 'moved worker reserved spare, leaving no free local slot');
  s.db.prepare('UPDATE delegators SET max_agents = 6 WHERE id = ?').run(s.d);
  await s.core.startQueued(s.d);
  await settle();
  assert.equal(s.row(moved.id).state, 'working');
  const launchedEp = JSON.parse(s.host.calls.find(call => call[0] === 'tmux' && call[2] === moved.id)[4]).endpoint;
  assert.equal(launchedEp, 'spare');
  assert.deepEqual(s.local.list().endpoints.map(e => e.worker_ids), [[first.id], [moved.id]]);
});

test('easy placements rank eligible models by tier before spare capacity; normal work is never local', async () => {
  const found = ['small', 'strong', 'too-short', 'disabled'].map(id => ({ id, loaded: true, ctx: id === 'too-short' ? 4096 : 65536 }));
  const s = await setup({ models: found, rules: { easy: 1, normal: 1 }, endpoint: { workers: 2, models: {
    strong: { tier: 2 }, small: { tier: 1 }, 'too-short': { tier: 0 }, disabled: { tier: 3, jobs: ['digest'] },
  } } });
  assert.equal((await s.easy()).model, 'small');
  const normal = await s.core.call('spawn', { delegator: s.d, brief: 'normal task', mode: 'rule', difficulty: 'normal' });
  assert.notEqual(normal.vendor, 'local', 'normal work is paid (fit before spawning)');
});

test('tier takes precedence over spare slots, with configured model order breaking the final tie', async () => {
  const models = ['b', 'a', 'tiny'].map(id => ({ id, loaded: true, ctx: 65536 }));
  const { local } = await setup({ models, endpoint: { jobs: { worker: ['tiny'] } }, extraEndpoints: [
    { name: 'wide', url: 'http://wide', workers: 3, models: { a: { tier: 2 }, b: { tier: 2 }, tiny: { jobs: [] } } },
  ] });
  assert.deepEqual(local.workerReady({ difficulty: 'easy' }), { endpoint: 'desk', model: 'tiny' });
  assert.deepEqual(local.workerReady({ difficulty: 'normal' }), { endpoint: 'wide', model: 'a' });
  assert.deepEqual(local.workerReady({ difficulty: 'normal', maxTier: 1 }), { endpoint: 'desk', model: 'tiny' });
});

test('a rotation-chosen local worker still queued moves to a paid vendor once its endpoint is taken', async () => {
  const { core, d, row, db } = await setup();
  db.prepare('UPDATE delegators SET max_agents = 0 WHERE id = ?').run(d);
  const a = await core.call('spawn', { delegator: d, brief: 'one', mode: 'rule', difficulty: 'easy' });
  assert.equal(a.vendor, 'local');
  const b = await core.call('spawn', { delegator: d, brief: 'two', vendor: 'local' });
  assert.equal(row(b.id).state, 'queued');
  db.prepare("UPDATE agents SET priority = -1 WHERE id = ?").run(b.id); // b goes first
  db.prepare('UPDATE delegators SET max_agents = 6 WHERE id = ?').run(d);
  await core.startQueued(d);
  await settle();
  assert.equal(row(b.id).state, 'working');
  const moved = db.prepare("SELECT * FROM agents WHERE brief = 'one'").get();
  assert.notEqual(moved.vendor, 'local', 'renamed onto the paid rotation');
  assert.notEqual(moved.state, 'queued');
});

test('no local worker when the endpoint is down, paused, the worker job off, or no model has 48k loaded', async () => {
  for (const [why, prep, re] of [
    ['down', async (s) => { s.ep.down = true; await s.local.refresh(); }, /desk is down/],
    ['paused', async (s) => { s.local.setPaused('desk', true); }, /desk is paused/],
    ['job off', async (s) => { s.local.setJob('worker', false); }, /job worker is off/],
    ['small context', async (s) => { s.ep.models = [{ id: 'gemma4-12b', loaded: true, ctx: 32768 }]; await s.local.refresh(); }, /no worker model/],
    ['not loaded', async (s) => { s.ep.models = [{ id: 'Qwen3.6-35B-A3B', loaded: false }]; await s.local.refresh(); }, /no worker model/],
  ]) {
    const s = await setup();
    await prep(s);
    assert.notEqual((await s.easy()).vendor, 'local', why);
    await assert.rejects(s.core.call('spawn', { delegator: s.d, brief: 'x', vendor: 'local' }), re, why);
  }
  // `load: true` makes an unloaded model count (with its configured context).
  const s = await setup({ models: [{ id: 'Qwen3.6-35B-A3B', loaded: false }], endpoint: { models: { 'Qwen3.6-35B-A3B': { load: true, ctx: 65536 } } } });
  assert.equal((await s.easy()).vendor, 'local');
  // Disabled (`hauptling vendor disable local`): no rotation pick, an explicit spawn is refused.
  const t = await setup();
  t.flags.localOff = true;
  assert.notEqual((await t.easy()).vendor, 'local');
  await assert.rejects(t.core.call('spawn', { delegator: t.d, brief: 'x', vendor: 'local' }), /local is disabled/);
  const dir = mkdtempSync(join(tmpdir(), 'hl-vendor-'));
  setVendorEnabled('local', false, join(dir, 'models.json'));
  assert.equal(loadModels(join(dir, 'models.json')).vendors.local.enabled, false);
  setVendorEnabled('local', true, join(dir, 'models.json'));
  assert.equal(loadModels(join(dir, 'models.json')).vendors.local, undefined);
  // Without endpoint state (no local here): never picked by the rotation.
  const n = await setup({ withLocal: false });
  assert.notEqual((await n.easy()).vendor, 'local');
});

test('a plan task with difficulty easy runs locally; usage costs nothing and charges no window', async () => {
  const { core, d, row, db } = await setup();
  const r = await core.call('plan.submit', { delegator: d, plan: { tasks: [{ name: 'tidy', brief: '# Tidy\nTidy up.', difficulty: 'easy', paths: ['src/tidy.mjs'] }] } });
  const id = r.tasks[0].id;
  assert.equal(row(id).vendor, 'local');
  await settle();
  const who = core.authenticate(row(id).token, 'ADMIN');
  await core.call('usage.report', { vendor: 'local', payload: { session_id: 's1', tokens_in: 5000, tokens_out: 300, context_pct: 20 } }, who);
  assert.equal(JSON.parse(row(id).usage).cost_usd, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM slot_usage WHERE vendor = 'local'").get().n, 0, 'no usage window');
});

/** Starts an easy local worker and gives it a pushed report-free clone. */
async function running(s) {
  const a = await s.easy();
  await agentWorking(s.db, a.id);
  assert.equal(s.row(a.id).state, 'working');
  return a.id;
}
const escalatedTo = (s, id) => JSON.parse(s.row(id).escalated || 'null')?.to;

test('unstick restarts a local pi worker when its last turn ended on a model error', async () => {
  const s = await setup();
  const id = await running(s);
  const sessionId = 'pi-session-dead-turn';
  const dir = mkdtempSync(join(tmpdir(), 'hl-pi-dead-'));
  mkdirSync(join(dir, 'pi', 'sessions'), { recursive: true });
  writeFileSync(join(dir, 'pi', 'sessions', `2026-12-04_${sessionId}.jsonl`), `${JSON.stringify({ type: 'session', id: sessionId })}\n${JSON.stringify({ type: 'message', message: { role: 'assistant', stopReason: 'error', error: { message: 'Retry failed after 3 attempts: model is not loaded' }, content: [] } })}\n`);
  s.host.transcriptSources = () => [{ dir }];
  s.db.prepare('UPDATE agents SET session_id = ? WHERE id = ?').run(sessionId, id);
  const r = await s.core.call('unstick', { agent: id });
  assert.match(r.found.join(), /pi turn ended on a model error/);
  assert.match(r.did.join(), /restarted with its session/);
  assert.equal(s.row(id).session_id, sessionId, 'the pi session is preserved for restart');
  assert.equal(s.row(id).state, 'working');
});

for (const capacity of [1, 2]) test(`queued rework reserves one of ${capacity} local slots ahead of another delegator`, async () => {
  const s = await setup({ parkDelayMs: 0 });
  const id = await running(s);
  const { id: other } = await s.core.call('delegator.start', { repo: 'gitgiant/demo', max: 6, label: 'other' });
  const fresh = await s.core.call('spawn', { delegator: other, brief: 'new work', vendor: 'local' });
  assert.equal(s.row(fresh.id).state, 'queued');
  const next = await s.core.call('spawn', { delegator: other, brief: 'another pinned worker', vendor: 'local' });
  s.clones.started(id);
  s.clones.commit(id);
  const who = s.core.authenticate(s.row(id).token, 'ADMIN');
  await s.core.call('report', { text: 'done' }, who);
  // Mail arrives after parking has begun. Both delegators have queued work when the endpoint is freed.
  s.local.setPaused('desk', true);
  const stop = s.host.stopWorker;
  s.host.stopWorker = async (slot, parkedId, options) => {
    if (parkedId === id) await s.core.call('reply', { agent: id, text: 'Please fix the edge case' });
    return stop(slot, parkedId, options);
  };
  await s.core.call('hook', { vendor: 'local', event: 'Stop' }, who);
  await settle();
  assert.ok(s.events('parked').some(e => e.agent === id));
  assert.equal(s.row(id).state, 'queued');
  s.cfg.local.endpoints[0].workers = capacity;
  s.local.setPaused('desk', false);
  await s.core.startQueued(other);
  await settle();
  assert.equal(s.row(fresh.id).state, capacity === 2 ? 'working' : 'queued');
  assert.equal(s.row(next.id).state, 'queued', 'new work cannot take the slot reserved for rework');
  await s.core.startQueued(s.d);
  await settle();
  assert.equal(s.row(id).state, 'working', 'the mailed worker is back');
  assert.equal(s.row(next.id).state, 'queued');
});

test('escalation retries local once with its branch, then waits for a paid fit and never bounces back', async () => {
  const s = await setup();
  const id = await running(s);
  s.clones.started(id);
  s.clones.dirty(id, 'a.txt');
  // Codex is above reserve but the task's predicted burn won't fit. The other vendors are in reserve.
  s.db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, container,
    token, created_at, updated_at, role, difficulty, billing, points_5h)
    VALUES ('history', ?, 'codex', 'gpt-6-luna', 'gitgiant/demo', 'main', 'hl/history', 'b', 't', 'merged', 'none',
    'history-token', ?, ?, 'impl', 'easy', 'plan', 18)`).run(s.d, new Date(Date.now() - 36 * 60e3).toISOString(), new Date().toISOString());
  s.reading('codex', 65, 96);
  s.reading('claude', 89, 120);
  s.reading('agy', 89, 150);
  s.local.setPaused('desk', true);

  const retry = await s.core.escalate(id, 'passed its turn budget');
  assert.equal(retry.vendor, 'local');
  assert.equal(s.row(retry.to).state, 'queued', 'the retry can queue while its endpoint is paused');
  s.local.setPaused('desk', false);
  await s.core.startQueued(s.d);
  await settle();
  assert.equal(s.row(retry.to).state, 'working');
  assert.equal(s.row(retry.to).start_from, s.row(id).branch);
  const brief = s.host.briefs.get(`${s.row(retry.to).dir}/.hauptling/brief.md`);
  assert.match(brief, /Handoff from the previous local worker[\s\S]*passed its turn budget/);
  assert.ok(brief.includes(s.row(id).branch));
  assert.equal(git(s.clones.origin, 'show', `${s.row(id).branch}:a.txt`), 'dirty');

  const waiting = await s.core.escalate(retry.to, 'passed its turn budget again');
  await settle();
  assert.equal(waiting.vendor, 'local');
  const queued = s.row(waiting.to);
  assert.equal(queued.state, 'queued');
  assert.equal(s.core.resetWaitInfo(queued).vendor, 'codex');
  assert.equal(s.host.calls.filter(([kind, , worker]) => kind === 'tmux' && worker?.startsWith('local_')).length, 2);

  // Paid headroom becomes available, but another limit still holds the queue.
  s.db.prepare('UPDATE delegators SET max_agents = 0 WHERE id = ?').run(s.d);
  s.reading('agy', 0, 150);
  await s.core.startQueued(s.d, { rescore: true });
  assert.equal(s.row(queued.id).state, 'queued');
  s.db.prepare('UPDATE delegators SET max_agents = 6 WHERE id = ?').run(s.d);
  await s.core.startQueued(s.d);
  await settle();
  const paid = s.db.prepare('SELECT new FROM aliases WHERE old = ?').get(id).new;
  assert.equal(s.row(paid).vendor, 'agy', 'starts on a fitting vendor even though the local endpoint is free');
  assert.equal(s.row(paid).state, 'working');
  assert.equal(s.db.prepare('SELECT new FROM aliases WHERE old = ?').get(retry.to).new, paid);
});

test('start-now names and starts a free local endpoint for an eligible task held for reset', async () => {
  const s = await setup({ endpoint: { workers: 2 } });
  await running(s);
  s.local.setPaused('desk', true);
  s.reading('claude', 30, 90);
  s.db.prepare('UPDATE delegators SET max_agents = 0 WHERE id = ?').run(s.d);
  const q = await s.core.call('spawn', { delegator: s.d, brief: 'small pinned task', vendor: 'claude', model: 'haiku-5-5', difficulty: 'easy' });
  assert.equal(q.vendor, 'claude');
  await s.core.call('wait.reset', { agent: q.id });
  s.local.setPaused('desk', false);
  assert.equal(s.core.resetWaitInfo(s.row(q.id)).start_now.vendor, 'local');
  for (const vendor of ['claude', 'codex', 'agy']) s.reading(vendor, 90, 90);
  s.db.prepare('UPDATE delegators SET max_agents = 6 WHERE id = ?').run(s.d);
  const started = await s.core.call('start.now', { agent: q.id });
  await settle();
  assert.equal(started.target, 'local');
  assert.equal(s.row(started.id).vendor, 'local');
  assert.equal(s.row(started.id).state, 'working');
});

async function reportAndGate({ core, row }, id, text = 'done') {
  const runner = core.authenticate('RUN', 'ADMIN');
  const round = row(id).review_round;
  await core.call('report', { text }, core.authenticate(row(id).token, 'ADMIN'));
  const job = await waitFor(async () => {
    const j = (await core.call('test.claim', { wait: 0 }, runner)).job;
    // An earlier merge's full run on main (queued behind nothing yet) is passed off here; the gate is the next job.
    if (j && j.sha !== row(id).sha) {
      await core.call('test.report', { id: j.id, report: { sha: j.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
      return null;
    }
    return j;
  }, 'report gate');
  assert.equal(job.sha, row(id).sha);
  assert.equal(row(id).review_round, round, 'default order runs the gate before the next review round');
  await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
}

test('local reports require paid review when review is off, but paid reports merge directly', async () => {
  const s = await setup();
  const { core, d, row, gh, events } = s;
  const id = await running(s);
  await reportAndGate(s, id);
  const reviewer = await waitFor(() => {
    const r = row(row(id).reviewer);
    return r?.state === 'working' && r;
  }, 'paid reviewer to start');
  const entry = loadModels(join(tmpdir(), 'none.json')).vendors[reviewer.vendor].models.find(m => m.id === reviewer.model);
  assert.equal(entry.tier, 1);
  assert.equal(reviewer.effort, 'low');
  assert.equal(events('review-requested').length, 1);
  await core.call('delegator.set', { delegator: d, review: false });
  assert.equal(row(id).reviewer, reviewer.id);
  assert.equal(row(id).review_state, 'reviewing');
  assert.equal(gh.log.filter(([kind]) => kind === 'merge').length, 0);
  await core.call('review.submit', { verdict: 'approve' }, core.authenticate(reviewer.token, 'ADMIN'));
  await waitFor(() => row(id).state === 'merged', 'local report to merge after approval');

  const paid = await core.call('spawn', { delegator: d, brief: 'Paid work', vendor: 'claude', model: 'haiku-5-5' });
  await waitFor(() => row(paid.id).state === 'working', 'paid implementer to start');
  await reportAndGate(s, paid.id);
  await waitFor(() => row(paid.id).state === 'merged', 'paid report to merge');
  assert.equal(row(paid.id).reviewer, null);
  assert.equal(events('review-requested').length, 1);
});

test('a local reviewer waits for paid headroom and starts when a vendor becomes available', async () => {
  const s = await setup();
  const { core, db, d, row, events } = s;
  const id = await running(s);
  const early = new Date(Date.now() + 3_600_000).toISOString();
  const later = new Date(Date.now() + 7_200_000).toISOString();
  const at = new Date().toISOString();
  const reading = db.prepare('INSERT INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES (?, ?, ?, ?, ?, ?)');
  reading.run('hl-w1', 'claude', '5h', 95, later, at);
  reading.run('hl-w1', 'codex', '5h', 99, early, at);
  reading.run('hl-w1', 'agy', '5h', 95, later, at);
  await reportAndGate(s, id);
  await waitFor(() => events('review-requested').length, 'review to be requested');
  await core.startQueued(d);
  const reviewer = row(row(id).reviewer);
  assert.equal(reviewer.state, 'queued');
  assert.equal(reviewer.vendor, 'codex');
  assert.match(core.headroomNote(reviewer), /codex/);
  assert.equal(row(id).review_state, 'reviewing');
  db.prepare("UPDATE slot_usage SET used_pct = 10 WHERE vendor = 'claude'").run();
  await core.startQueued(d);
  const started = await waitFor(() => {
    const r = row(row(id).reviewer);
    return r?.state === 'working' && r;
  }, 'reviewer on the vendor with headroom');
  assert.equal(started.vendor, 'claude');
  assert.equal(started.effort, 'low');
});

for (const [scenario, minutes, alternateUsed, handsOver] of [
  ['hands over when the wait exceeds 30 minutes', 60, 10, true],
  ['keeps the reviewer when the wait is within 30 minutes', 30, 10, false],
  ['keeps the reviewer when every alternate is in reserve', 60, 95, false],
]) {
  test(`returning reviewer ${scenario}`, async () => {
    const s = await setup();
    const { core, d, row, reading, clones, host, events } = s;
    const impl = await running(s);
    await reportAndGate(s, impl);
    const old = await waitFor(() => {
      const r = row(row(impl).reviewer);
      return r?.state === 'working' && r;
    }, 'first reviewer');
    const alternate = old.vendor === 'claude' ? 'codex' : 'claude';
    const asOld = core.authenticate(old.token, 'ADMIN');
    for (const round of handsOver ? [1, 2] : [1]) {
      await core.call('review.submit', { verdict: 'changes', summary: `summary ${round}`, findings: [{ severity: 'blocking', text: `finding ${round}` }] }, asOld);
      await waitFor(() => row(impl).state === 'working', 'implementer to address findings');
      clones.commit(impl, { [`reply-${round}.txt`]: `fix for round ${round}` });
      if (!handsOver || round === 2) {
        reading(old.vendor, 95, minutes);
        reading(alternate, alternateUsed, 90);
        reading('agy', 95, 90);
      }
      await reportAndGate(s, impl, `reply to round ${round}`);
      await waitFor(() => row(impl).review_round === round + 1, 'follow-up review requested');
      if (handsOver && round === 1) await waitFor(() => row(old.id).state === 'working', 'incumbent to review round two');
    }
    await core.startQueued(d, { rescore: true });
    if (!handsOver) {
      assert.equal(row(impl).reviewer, old.id);
      assert.equal(row(old.id).state, 'queued');
      assert.equal(events('review-handover').length, 0);
      reading(old.vendor, 10, minutes);
      await core.startQueued(d);
      await waitFor(() => row(old.id).state === 'working', 'incumbent to start once it fits');
      assert.equal(row(impl).reviewer, old.id);
      return;
    }
    const next = await waitFor(() => {
      const r = row(row(impl).reviewer);
      return r.id !== old.id && r.state === 'working' && r;
    }, 'alternate reviewer');
    assert.equal(next.vendor, alternate);
    assert.equal(next.effort, 'low');
    assert.equal(row(impl).review_round, 3);
    assert.equal(row(old.id).state, 'handed-off');
    const brief = host.briefs.get(`${next.dir}/.hauptling/brief.md`);
    assert.match(brief, /Verify that the earlier findings below were addressed.*then review the new head/);
    assert.match(brief, /## Round 1 verdict[\s\S]*summary 1[\s\S]*finding 1[\s\S]*reply to round 1[\s\S]*## Round 2 verdict[\s\S]*summary 2[\s\S]*finding 2[\s\S]*reply to round 2/);
    assert.match(brief, /## The change \(`git diff origin\/main\.\.\.HEAD`\)/);
    assert.equal(events('review-handover').length, 1);
    const event = events('review-handover')[0];
    assert.equal(event.quiet, 0);
    assert.ok(event.text.includes(`${old.id} → ${next.id}`));
    assert.match(event.text, /avoided 1h of waiting/);
    await assert.rejects(core.call('review.submit', { verdict: 'approve' }, asOld), /Agent is handed-off/);
  });
}

test('returning reviewer hands over to agy flash-medium when only agy has Gemini headroom (never reserve)', async () => {
  const s = await setup();
  const { core, db, d, row, reading, clones, host, events } = s;
  const impl = await running(s);
  reading('claude', 95, 90);
  reading('agy', 95, 90);
  reading('codex', 10, 90);
  await reportAndGate(s, impl);
  const old = await waitFor(() => {
    const r = row(row(impl).reviewer);
    return r?.state === 'working' && r;
  }, 'codex first reviewer');
  assert.equal(old.vendor, 'codex');
  assert.equal(old.effort, 'low');
  const codexLaunch = host.calls.find(([kind, , worker]) => kind === 'tmux' && worker === old.id);
  assert.ok(codexLaunch[3].includes('model_reasoning_effort="low"'), 'vendor with effortArgs still runs at low effort');

  const asOld = core.authenticate(old.token, 'ADMIN');
  await core.call('review.submit', { verdict: 'changes', summary: 'fix it', findings: [{ severity: 'blocking', text: 'bug' }] }, asOld);
  await waitFor(() => row(impl).state === 'working', 'implementer to address findings');
  clones.commit(impl, { 'reply-1.txt': 'fixed' });
  // Codex out of quota (>30m), claude in reserve, agy Gemini in reserve (even if agy 3p has headroom): no handover.
  reading('codex', 100, 60);
  reading('claude', 95, 90);
  reading('agy', 95, 90);
  db.prepare("INSERT OR REPLACE INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES ('hl-w1', 'agy', '5h:3p', 10, ?, ?)")
    .run(new Date(Date.now() + 90 * 60e3).toISOString(), new Date().toISOString());
  await reportAndGate(s, impl, 'reply 1');
  await waitFor(() => row(impl).review_round === 2, 'round 2 requested');
  await core.startQueued(d, { rescore: true });
  assert.equal(row(impl).reviewer, old.id);
  assert.equal(row(old.id).state, 'queued');
  assert.equal(events('review-handover').length, 0);

  // Now agy has Gemini headroom while codex is out of quota and claude stays in reserve: handover goes to agy flash-medium.
  reading('agy', 10, 90);
  await core.startQueued(d, { rescore: true });
  const next = await waitFor(() => {
    const r = row(row(impl).reviewer);
    return r.id !== old.id && r.state === 'working' && r;
  }, 'agy handover reviewer');
  assert.equal(next.vendor, 'agy');
  assert.equal(next.model, 'gemini-3.8-flash-medium');
  assert.equal(next.effort, null);
  assert.equal(shownEffort(next.model, next.effort), 'medium');
  assert.equal(row(old.id).state, 'handed-off');
  assert.equal(events('review-handover').length, 1);
  const agyLaunch = host.calls.find(([kind, , worker]) => kind === 'tmux' && worker === next.id);
  assert.ok(agyLaunch[3].includes('gemini-3.8-flash-medium'));
  assert.ok(!agyLaunch[3].includes('--effort'), 'agy takes no --effort flag');
});

test('local-work review placement uses agy flash-medium when only agy has headroom, and effortArgs vendors still use low', async () => {
  const s = await setup();
  const { core, d, row, reading, host } = s;
  const impl = await running(s);
  reading('claude', 95, 90);
  reading('codex', 95, 90);
  reading('agy', 10, 90);
  await reportAndGate(s, impl);
  const r1 = await waitFor(() => {
    const r = row(row(impl).reviewer);
    return r?.state === 'working' && r;
  }, 'agy local-work reviewer');
  assert.equal(r1.vendor, 'agy');
  assert.equal(r1.model, 'gemini-3.8-flash-medium');
  assert.equal(r1.effort, null);
  await core.call('review.submit', { verdict: 'approve' }, core.authenticate(r1.token, 'ADMIN'));
  await waitFor(() => row(impl).state === 'merged', 'first local PR merged');

  // With claude available (has effortArgs), placement still runs at low effort.
  reading('claude', 10, 90);
  reading('agy', 95, 90);
  const impl2 = await running(s);
  await reportAndGate(s, impl2);
  const r2 = await waitFor(() => {
    const r = row(row(impl2).reviewer);
    return r?.state === 'working' && r;
  }, 'claude local-work reviewer');
  assert.equal(r2.vendor, 'claude');
  assert.equal(r2.effort, 'low');
  const claudeLaunch = host.calls.find(([kind, , worker]) => kind === 'tmux' && worker === r2.id);
  const effIdx = claudeLaunch[3].indexOf('--effort');
  assert.ok(effIdx >= 0 && claudeLaunch[3][effIdx + 1] === 'low');
});

test('fixed-effort vendor admits low when available, otherwise its lowest shownEffort tier 1 model', async () => {
  // When a -low tier 1 model exists, -medium is not admitted even if cheaper and listed first.
  const withLow = await setup({
    mutateModels: (m) => {
      m.vendors.agy.models = [
        { id: 'gemini-3.8-flash-medium', model: 'gemini-3.8-flash-medium', tier: 1, usd_in: 0.1, usd_out: 0.2 },
        { id: 'gemini-3.8-flash-low', model: 'gemini-3.8-flash-low', tier: 1, usd_in: 1, usd_out: 2 },
      ];
    },
  });
  const implLow = await running(withLow);
  withLow.reading('claude', 95, 90);
  withLow.reading('codex', 95, 90);
  withLow.reading('agy', 10, 90);
  await reportAndGate(withLow, implLow);
  const lowReviewer = await waitFor(() => {
    const r = withLow.row(withLow.row(implLow).reviewer);
    return r?.state === 'working' && r;
  }, 'agy low-effort reviewer');
  assert.equal(lowReviewer.vendor, 'agy');
  assert.equal(lowReviewer.model, 'gemini-3.8-flash-low');
  assert.equal(lowReviewer.effort, null);

  // When no -low tier 1 model exists, picks lowest fixed shownEffort (-medium over cheaper -high).
  const noLow = await setup({
    mutateModels: (m) => {
      m.vendors.agy.models = [
        { id: 'gemini-3.8-flash-high', model: 'gemini-3.8-flash-high', tier: 1, usd_in: 0.1, usd_out: 0.2 },
        { id: 'gemini-3.8-flash-medium', model: 'gemini-3.8-flash-medium', tier: 1, usd_in: 1, usd_out: 2 },
      ];
    },
  });
  const implMed = await running(noLow);
  noLow.reading('claude', 95, 90);
  noLow.reading('codex', 95, 90);
  noLow.reading('agy', 10, 90);
  await reportAndGate(noLow, implMed);
  const medReviewer = await waitFor(() => {
    const r = noLow.row(noLow.row(implMed).reviewer);
    return r?.state === 'working' && r;
  }, 'agy lowest fixed effort reviewer');
  assert.equal(medReviewer.vendor, 'agy');
  assert.equal(medReviewer.model, 'gemini-3.8-flash-medium');
  assert.equal(medReviewer.effort, null);
});

function piTranscript(host, sessionId) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-pi-'));
  host.transcriptSources = () => [{ dir }];
  const file = join(dir, `2026-12-02_${sessionId}.jsonl`);
  const timestamp = '2026-12-02T10:00:00Z';
  return (n, timestampFor = () => timestamp) => {
    const session = { type: 'session', version: 3, id: sessionId, timestamp, cwd: '/w' };
    const messages = Array.from({ length: n }, (_, i) => ({
      type: 'message', id: `m${i}`, timestamp: timestampFor(i),
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 1, output: 1 } },
    }));
    writeFileSync(file, [session, ...messages].map(entry => JSON.stringify(entry)).join('\n') + '\n');
  };
}

test('escalation: a failed local worker is killed and respawned on the next paid vendor at tier 1, from its branch', async () => {
  const s = await setup();
  const id = await running(s);
  s.clones.started(id);
  s.clones.dirty(id, 'a.txt');
  s.db.prepare('UPDATE delegators SET max_agents = 0 WHERE id = ?').run(s.d);
  s.core.emit(s.d, id, 'failed', `${id} failed: pi crashed`, undefined, { error: 'pi crashed' });
  await settle(); await settle();
  const to = escalatedTo(s, id);
  assert.ok(to, 'escalated');
  assert.equal(s.row(id).state, 'handed-off');
  const n = s.row(to);
  assert.notEqual(n.vendor, 'local');
  assert.equal(n.state, 'queued');
  const cfg = loadModels(join(tmpdir(), 'none.json'));
  assert.equal(cfg.vendors[n.vendor].models.find(m => m.id === n.model).tier, 1);
  assert.equal(n.start_from, s.row(id).branch, 'goes on from the local branch');
  const branch = s.row(id).branch;
  assert.match(git(s.clones.origin, 'log', '-1', '--format=%s', branch), /escalated/, 'its work committed and pushed');
  assert.equal(git(s.clones.origin, 'show', `${branch}:a.txt`), 'dirty', 'with the uncommitted change');
  assert.equal(s.clones.exists(id), false, 'the killed clone is removed');
  const ev = s.events('escalated').at(-1);
  assert.match(ev.text, /escalated: failed: pi crashed/);
  assert.equal(ev.quiet, 1, 'quiet: it only wakes when the respawn fails');
  assert.match(s.events('failed').at(-1).text, /escalating local worker/);
  assert.equal(s.db.prepare('SELECT new FROM aliases WHERE old = ?').get(id).new, to, 'mail to the old id reaches the new one');
  s.db.prepare('UPDATE delegators SET max_agents = 6 WHERE id = ?').run(s.d);
  await s.core.startQueued(s.d);
  await settle();
  assert.equal(s.row(to).state, 'working', 'the fresh local endpoint cannot take an escalated paid row');
  assert.equal(s.db.prepare('SELECT state FROM agent_metrics WHERE agent = ?').get(id)?.state, 'escalated', 'a local failure for the loop');
  // Respawned once: the paid one is never escalated.
  s.core.emit(s.d, to, 'failed', `${to} failed: x`, undefined, { error: 'x' });
  await settle();
  assert.equal(s.row(to).escalated, null);
});

test('escalation triggers: lost twice, its gate failed 3 rounds, past localTurns turns', async () => {
  const lost = await setup();
  const a = await running(lost);
  lost.core.emit(lost.d, a, 'exited', `${a} TUI exited`, undefined, { cause: 'exited' });
  await settle();
  assert.equal(escalatedTo(lost, a), undefined, 'once: the rules restart it');
  lost.core.emit(lost.d, a, 'exited', `${a} TUI exited`, undefined, { cause: 'exited' });
  await settle(); await settle();
  assert.match(JSON.parse(lost.row(a).escalated).why, /lost 2 times/);
  // A restart the rules couldn't do is the same loss: escalated at once.
  const dead = await setup();
  const e = await running(dead);
  dead.core.emit(dead.d, e, 'exited', `${e} TUI exited (rules: restarting failed: x)`, undefined, { cause: 'exited', noRule: true, ruleFailed: 'exited' });
  await settle(); await settle();
  assert.match(JSON.parse(dead.row(e).escalated).why, /restarting it failed/);

  const gate = await setup();
  const b = await running(gate);
  for (const sha of ['s1', 's1', 's2']) gate.core.emit(gate.d, b, 'gate-failed', `${b} cpu tests failed`, undefined, { sha, job: 1 });
  await settle();
  assert.equal(escalatedTo(gate, b), undefined, 'two rounds (one head counted once)');
  gate.core.emit(gate.d, b, 'gate-failed', `${b} tests passed but pushing failed`); // no job: not a round
  gate.core.emit(gate.d, b, 'gate-failed', `${b} cpu tests failed`, undefined, { sha: 's3', job: 3 });
  await settle(); await settle();
  assert.match(JSON.parse(gate.row(b).escalated).why, /gate 3 rounds/);

  const turns = await setup();
  const write = piTranscript(turns.host, 'sess-9');
  turns.settings.set({ localTurns: 3 });
  const c = await running(turns);
  turns.db.prepare('UPDATE agents SET session_id = ? WHERE id = ?').run('sess-9', c);
  write(3);
  await turns.core.localWatch();
  assert.equal(escalatedTo(turns, c), undefined, '3 turns: not past the budget');
  write(4);
  await turns.core.localWatch();
  await settle();
  assert.match(JSON.parse(turns.row(c).escalated).why, /passed 3 turns this round \(4\)/);
});

test('a resumed local fix round has its own 80-turn budget after reporting', async () => {
  const s = await setup({ parkDelayMs: 0 });
  s.settings.set({ localTurns: 80 });
  const id = await running(s);
  const who = s.core.authenticate(s.row(id).token);
  const sessionId = 'sess-fix';
  const write = piTranscript(s.host, sessionId);
  s.host.saveSession = s.host.restoreSession = async () => ['saved.jsonl'];
  await s.core.call('hook', { vendor: 'local', event: 'SessionStart', sessionId }, who);
  write(75);
  await s.core.call('report', { text: 'first round done' }, who);
  await s.core.call('hook', { vendor: 'local', event: 'Stop' }, who);
  await settle();
  assert.equal(A.shown(s.row(id)), 'parked');
  await s.core.call('reply', { agent: id, text: 'one more fix' });
  await settle();
  assert.equal(s.row(id).state, 'working');
  assert.equal(s.row(id).session_id, sessionId);
  assert.match(s.events('unparked').at(-1).text, /resumed/);

  write(81);
  await s.core.localWatch();
  assert.equal(escalatedTo(s, id), undefined);
  write(155);
  await s.core.localWatch();
  assert.equal(escalatedTo(s, id), undefined, 'exactly 80 turns since reporting');
  write(156);
  await s.core.localWatch();
  assert.match(JSON.parse(s.row(id).escalated).why, /passed 80 turns this round \(81\)/);
});

test('a local report with no transcript yet marks the round by time for that session', async () => {
  const s = await setup();
  s.settings.set({ localTurns: 3 });
  const id = await running(s);
  const who = s.core.authenticate(s.row(id).token);
  const sessionId = 'sess-question';
  const write = piTranscript(s.host, sessionId);
  await s.core.call('hook', { vendor: 'local', event: 'SessionStart', sessionId }, who);
  await s.core.call('report', { text: 'waiting', status: 'question', questions: ['Which case?'] }, who);
  await s.core.call('reply', { agent: id, text: 'The first case' });
  assert.equal(s.row(id).state, 'working');
  const afterReport = new Date().toISOString();
  write(7, i => i < 4 ? '2026-12-02T10:00:00Z' : afterReport);
  await s.core.localWatch();
  assert.equal(escalatedTo(s, id), undefined, 'only three turns came after the report');

  const freshId = 'sess-fresh';
  piTranscript(s.host, freshId)(4);
  await s.core.call('hook', { vendor: 'local', event: 'SessionStart', sessionId: freshId }, who);
  await s.core.localWatch();
  assert.match(JSON.parse(s.row(id).escalated).why, /passed 3 turns this round \(4\)/);
});

test('escalation keeps a plan task its task: the new worker is the task\'s agent', async () => {
  const s = await setup();
  const r = await s.core.call('plan.submit', { delegator: s.d, plan: { tasks: [{ name: 'tidy', brief: '# Tidy\nTidy up.', difficulty: 'easy', paths: ['src/tidy.mjs'] }, { name: 'next', brief: '# Next', difficulty: 'normal', dependsOn: ['tidy'], paths: ['lib/**'] }] } });
  const id = r.tasks.find(t => t.task === 'tidy').id;
  await settle();
  s.core.emit(s.d, id, 'failed', `${id} failed: boom`, undefined, { error: 'boom' });
  await settle(); await settle();
  const to = escalatedTo(s, id);
  assert.ok(to);
  const n = s.row(to);
  assert.equal(n.plan, s.row(id).plan);
  assert.equal(n.task, 'tidy');
  const st = await s.core.call('plan.show', { plan: n.plan });
  assert.equal(st.tasks.find(t => t.task === 'tidy').agent, to);
  assert.equal(s.row(r.tasks.find(t => t.task === 'next').id).state, 'waiting', 'its dependent still waits for it, not lost');
});

test('a failed respawn wakes the delegator and leaves the local worker as it is', async () => {
  // The respawn is refused (here: an empty brief).
  const s2 = await setup();
  const id2 = await running(s2);
  s2.db.prepare("UPDATE agents SET brief = '  ' WHERE id = ?").run(id2);
  await s2.core.escalate(id2, 'test');
  const ev = s2.events('escalated').at(-1);
  assert.match(ev.text, /could not be escalated \(test\): Brief is empty/);
  assert.equal(ev.quiet, 0, 'wakes');
  assert.equal(isQuietEvent('escalated', ev.text), false);
  assert.equal(s2.row(id2).state, 'working');
  assert.equal(s2.row(id2).escalated, null);
});

test('endpoint away: a running local worker waits, is parked past the proxy wait, resumes when back, escalated after 30 min', async () => {
  const s = await setup();
  const id = await running(s);
  const now = Date.parse('2026-12-04T12:00:00Z');
  s.local.setPaused('desk', true);
  await s.core.localWatch(now);
  assert.equal(s.row(id).state, 'working', 'waits: its requests queue');
  const since = Date.parse(s.db.prepare("SELECT value FROM kv WHERE key = 'local:unavail:desk'").get().value);
  await s.core.localWatch(since + 11 * 60e3);
  assert.equal(A.shown(s.row(id)), 'paused');
  assert.equal(A.held(s.row(id)), true);
  assert.match(s.events('parked').at(-1).text, /local endpoint desk paused; it resumes when the endpoint is back/);
  s.local.setPaused('desk', false);
  await s.core.localWatch(since + 12 * 60e3);
  await agentWorking(s.db, id);
  assert.equal(s.row(id).state, 'working', 'unparked once the endpoint is back');
  assert.equal(s.db.prepare("SELECT 1 FROM kv WHERE key = 'local:unavail:desk'").get(), undefined);
  // Down for 30 minutes: escalated (parked or not).
  s.ep.down = true;
  await s.local.refresh();
  const downAt = since + 13 * 60e3;
  await s.core.localWatch(downAt);
  await s.core.localWatch(downAt + 11 * 60e3);
  assert.equal(A.shown(s.row(id)), 'paused');
  await s.core.localWatch(downAt + 31 * 60e3);
  assert.match(JSON.parse(s.row(id).escalated).why, /desk down for 31 min/);
  assert.equal(s.row(id).state, 'handed-off');
});

test('local restart parks workers immediately and only unparks when the worker model is loaded', async () => {
  const s = await setup();
  const id = await running(s);
  s.ep.models[0].loaded = false;
  const r = await s.core.call('local.restart', { endpoint: 'desk' });
  assert.equal(r.parked, 1);
  assert.equal(A.held(s.row(id)), true);
  assert.equal(s.local.paused('desk'), true);
  s.local.setPaused('desk', false);
  await s.local.refresh();
  await s.core.localWatch(Date.now());
  assert.equal(A.held(s.row(id)), true, 'unloaded model keeps worker parked');
  s.ep.models[0].loaded = true;
  await s.local.refresh();
  await s.core.localWatch(Date.now());
  await settle();
  assert.equal(s.row(id).state, 'working');
});

test('a goal task with difficulty easy runs locally; escalated, it stays the goal\'s task and the planner isn\'t woken', async () => {
  const gf = await import('./goal-fakes.mjs');
  const db0 = openDb(':memory:');
  const ep = { models: [{ id: 'Qwen3.6-35B-A3B', loaded: true, ctx: 65536 }], down: false };
  const cfg = { local: { endpoints: [{ name: 'desk', url: 'http://desk:9931' }] } };
  const local = createLocal({ db: db0, config: () => cfg, fetch: fakeFetch(ep) });
  await local.refresh();
  const t = await gf.setup({ local, models: () => ({ ...loadModels(join(tmpdir(), 'none.json')), ...cfg }) });
  const p = gf.plan();
  const { vendor: _v, model: _m, ...api } = p.tasks[0];
  api.paths = ['src/api/endpoint.mjs']; // two plain files at most: a local fit
  const r = await gf.planned(t, { ...p, tasks: [api, p.tasks[1]] }, { budget: 'claude:30pt/total' }); // local charges no points
  const g = t.goal(r.goal);
  const id = t.db.prepare("SELECT id FROM agents WHERE plan = ? AND task = 'api'").get(g.plan).id;
  assert.equal(t.row(id).vendor, 'local');
  assert.equal(t.row(id).state, 'working');
  const woken = t.mailTo(r.planner).length;
  t.core.emit(g.id, id, 'failed', `${id} failed: boom`, undefined, { error: 'boom' });
  await gf.settle(6);
  const to = JSON.parse(t.row(id).escalated).to;
  assert.equal(t.row(to).task, 'api');
  assert.equal(t.row(to).plan, g.plan);
  assert.equal(t.row(to).state, 'working');
  assert.equal(JSON.parse(t.goal(r.goal).retries || '{}').api, undefined, 'not a lost task: no retry spent');
  assert.equal(t.mailTo(r.planner).length, woken, 'the planner hears nothing');
});

test('local worker spawn: beforeLaunch computes codegraph "Likely relevant" context (<= 400 lines) and appends it to brief.md', async () => {
  const db = openDb(':memory:');
  const briefs = [];
  const execs = [];
  let beforeLaunchFn = null;
  const host = {
    slotList: ['hl-w1', 'hl-w2', 'hl-w3'],
    workRoot: '/hl/work',
    async run(_user, argv, opts) {
      if (opts?.input && argv.some(x => String(x).endsWith('brief.md'))) briefs.push(opts.input);
      return { stdout: '' };
    },
    async workerExec(id, argv) {
      execs.push([id, argv]);
      const lines = Array.from({ length: 450 }, (_, i) => `${i + 1}\tconst line${i + 1} = true;`).join('\n');
      return { stdout: `**\`src/pi/worker.mjs\`**\n\`\`\`js\n${lines}\n\`\`\`` };
    },
    async startWorker({ beforeLaunch }) { beforeLaunchFn = beforeLaunch; if (beforeLaunch) await beforeLaunch(); },
    async tmuxType() {},
    async stopWorker() {},
    async pauseWorker() {},
    async unpauseWorker() {},
    async restartWorker() { return true; },
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
    async hostGit() { return 'main'; },
  };
  const ep = { models: [{ id: 'Qwen3.6-35B-A3B', loaded: true, ctx: 65536 }], down: false };
  const cfg = { local: { endpoints: [{ name: 'desk', url: 'http://desk:9931' }] } };
  const local = createLocal({ db, config: () => cfg, fetch: fakeFetch(ep) });
  await local.refresh();
  const models = () => ({ ...loadModels(join(tmpdir(), 'none.json')), ...cfg });
  const clones = tempClones();
  const core = createCore({ db, host, settings: staticSettings({ flakyRerun: false }), clone: clones.clone, github: fakeGithub(), keys: { ...keyStore, getKey: () => null, getBudget: () => null }, models, local, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 4 });
  const a = await core.call('spawn', { delegator: d, brief: '# Fix `piFiles`\nUpdate `src/pi/worker.mjs`.', mode: 'rule', difficulty: 'easy' });
  assert.equal(a.vendor, 'local');
  await settle();
  assert.equal(typeof beforeLaunchFn, 'function', 'local spawn supplies beforeLaunch for codegraph context');
  assert.equal(execs.length, 1);
  assert.equal(execs[0][1][0], 'codegraph');
  assert.equal(execs[0][1][1], 'explore');
  const finalBrief = briefs.at(-1);
  assert.match(finalBrief, /## Likely relevant/);
  assert.match(finalBrief, /mcp__codegraph__codegraph_explore/);
  assert.match(finalBrief, /parallel helper or branch, compare it with sibling functions in this file for auth, cleanup\/finally, error handling, and recording/);
  const section = finalBrief.split('## Likely relevant\n\n')[1].split('\n\n---\n')[0];
  assert.ok(section.split('\n').length <= 400, `Likely relevant bounded to <= 400 lines (got ${section.split('\n').length})`);
  assert.match(section, /truncated at 400 lines/);
  assert.equal(
    guardContent([{ type: 'text', text: finalBrief }], guardMaxFor('read', { path: '.hauptling/brief.md' }, '/work')),
    null,
    'final brief with Likely relevant passes context guard uncut on first read',
  );
});

test('local worker spawn: long task brief keeps its ending requirement intact on first read after adding snippets', async () => {
  const db = openDb(':memory:');
  const briefs = [];
  let execCalls = 0;
  const host = {
    slotList: ['hl-w1', 'hl-w2', 'hl-w3'],
    workRoot: '/hl/work',
    async run(_user, argv, opts) {
      if (opts?.input && argv.some(x => String(x).endsWith('brief.md'))) briefs.push(opts.input);
      return { stdout: '' };
    },
    async workerExec() {
      execCalls += 1;
      const lines = Array.from({ length: 260 }, (_, i) => `${i + 1}\texport const snippet_${i + 1} = "${'x'.repeat(70)}";`).join('\n');
      return { stdout: `**\`src/pi/worker.mjs\`**\n\`\`\`js\n${lines}\n\`\`\`` };
    },
    async startWorker({ beforeLaunch }) { if (beforeLaunch) await beforeLaunch(); },
    async tmuxType() {},
    async stopWorker() {},
    async pauseWorker() {},
    async unpauseWorker() {},
    async restartWorker() { return true; },
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
    async hostGit() { return 'main'; },
  };
  const ep = { models: [{ id: 'Qwen3.6-35B-A3B', loaded: true, ctx: 65536 }], down: false };
  const cfg = { local: { endpoints: [{ name: 'desk', url: 'http://desk:9931' }] } };
  const local = createLocal({ db, config: () => cfg, fetch: fakeFetch(ep) });
  await local.refresh();
  const models = () => ({ ...loadModels(join(tmpdir(), 'none.json')), ...cfg });
  const clones = tempClones();
  const core = createCore({ db, host, settings: staticSettings({ flakyRerun: false }), clone: clones.clone, github: fakeGithub(), keys: { ...keyStore, getKey: () => null, getBudget: () => null }, models, local, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 4 });

  // 15,000-character task brief ending with a critical requirement: alone it fits BRIEF_GUARD_MAX,
  // and adding 20,000+ chars of CodeGraph output must budget snippets so the assembled brief stays <= BRIEF_GUARD_MAX.
  const endReq = 'CRITICAL_END_REQUIREMENT: preserve backward compatibility for localBrief.';
  const longTask = `# Update \`normalizeRange\` in \`src/pi/worker.mjs\`\n${'Background detail. '.repeat(785)}\n\n${endReq}`;
  assert.ok(longTask.length >= 15000 && longTask.length < 16000, `longTask length (${longTask.length}) ~15k`);

  const a = await core.call('spawn', { delegator: d, brief: longTask, mode: 'rule', difficulty: 'easy' });
  assert.equal(a.vendor, 'local');
  await settle();

  assert.equal(execCalls, 1);
  const finalBrief = briefs.at(-1);
  assert.ok(finalBrief.length <= BRIEF_GUARD_MAX, `assembled brief (${finalBrief.length}) <= ${BRIEF_GUARD_MAX}`);
  assert.match(finalBrief, /## Likely relevant/, 'still includes budgeted relevant snippets');
  assert.match(finalBrief, /Run focused tests, then report: the merge gate runs the full suite after it\. Don't run the full suite yourself\./, 'the local brief sends the worker to report, not to run the full suite');
  assert.equal(
    guardContent([{ type: 'text', text: finalBrief }], guardMaxFor('read', { path: '.hauptling/brief.md' }, '/work')),
    null,
    'assembled brief passes contextGuard uncut on first read',
  );
  const seenByModel = guardText(finalBrief, guardMaxFor('read', { path: '.hauptling/brief.md' }, '/work'));
  assert.ok(seenByModel.includes(endReq), 'requirement at the end of a 15k-char task survives first read');

  // Near-full task brief (~22,700 chars + worker notes): snippets are omitted so the task stays uncut and the assembled brief stays <= BRIEF_GUARD_MAX.
  await core.call('kill', { agent: a.id });
  await settle();
  briefs.length = 0;
  execCalls = 0;
  const veryLongReq = 'VERY_LONG_END_REQUIREMENT: never cut this.';
  const veryLongTask = `# Fix \`src/pi/worker.mjs\`\n${'Detail. '.repeat(2830)}\n${veryLongReq}`;
  const b = await core.call('spawn', { delegator: d, brief: veryLongTask, mode: 'rule', difficulty: 'easy' });
  assert.equal(b.vendor, 'local');
  await settle();
  assert.equal(execCalls, 0, 'skips codegraph when base brief leaves no snippet budget');
  const fullBrief = briefs.at(-1);
  assert.ok(fullBrief.length <= BRIEF_GUARD_MAX, `near-full brief (${fullBrief.length}) <= ${BRIEF_GUARD_MAX}`);
  assert.match(fullBrief, /"Unverified live" steps in `\.hauptling\/decisions\.md` or your report\. Leave `PRD\.md` to the delegator/);
  assert.doesNotMatch(fullBrief, /## Likely relevant/);
  assert.equal(guardContent([{ type: 'text', text: fullBrief }], guardMaxFor('read', { path: '.hauptling/brief.md' }, '/work')), null);
  assert.ok(guardText(fullBrief, guardMaxFor('read', { path: '.hauptling/brief.md' }, '/work')).includes(veryLongReq));
});

test('local worker fresh fix wake: skips beforeLaunch so fix-round context in brief.md is preserved', async () => {
  const db = openDb(':memory:');
  const briefs = [];
  let execCalls = 0;
  let lastBeforeLaunch = null;
  const host = {
    slotList: ['hl-w1', 'hl-w2', 'hl-w3'],
    workRoot: '/hl/work',
    async run(_user, argv, opts) {
      if (argv[0] === 'cat') throw new Error('no file');
      if (opts?.input && argv.some(x => String(x).endsWith('brief.md'))) briefs.push(opts.input);
      return { stdout: '' };
    },
    async workerExec() {
      execCalls += 1;
      return { stdout: '**`src/pi/worker.mjs`**\n```js\n1\texport const x = 1;\n```' };
    },
    async startWorker({ beforeLaunch }) { lastBeforeLaunch = beforeLaunch; if (beforeLaunch) await beforeLaunch(); },
    async tmuxType() {},
    async stopWorker() {},
    async parkWorker() {},
    async pauseWorker() {},
    async unpauseWorker() {},
    async restartWorker() { return true; },
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
    async hostGit() { return 'main'; },
    async dropSession() {},
    async restoreSession() { return []; },
  };
  const ep = { models: [{ id: 'Qwen3.6-35B-A3B', loaded: true, ctx: 65536 }], down: false };
  const cfg = { local: { endpoints: [{ name: 'desk', url: 'http://desk:9931' }] } };
  const local = createLocal({ db, config: () => cfg, fetch: fakeFetch(ep) });
  await local.refresh();
  const models = () => ({ ...loadModels(join(tmpdir(), 'none.json')), ...cfg });
  const clones = tempClones();
  const core = createCore({ db, host, settings: staticSettings({ flakyRerun: false, fixContextK: 100 }), clone: clones.clone, github: fakeGithub(), keys: { ...keyStore, getKey: () => null, getBudget: () => null }, models, local, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN', parkDelayMs: 0 });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 4 });
  const a = await core.call('spawn', { delegator: d, brief: '# Fix `src/pi/worker.mjs`', mode: 'rule', difficulty: 'easy' });
  await settle();
  assert.equal(execCalls, 1, 'initial spawn runs codegraph beforeLaunch');

  // Report and park the local worker, then wake it fresh with a fix round (no saved session -> fresh fixBrief).
  clones.started(a.id);
  clones.commit(a.id);
  const who = core.authenticate(db.prepare('SELECT token FROM agents WHERE id = ?').get(a.id).token, 'ADMIN');
  await core.call('report', { text: 'done', decisions: '- Preserved existing API' }, who);
  await settle();
  await core.call('hook', { vendor: 'local', event: 'Stop' }, who);
  await settle();
  assert.equal(A.shown(db.prepare('SELECT * FROM agents WHERE id = ?').get(a.id)), 'parked');

  execCalls = 0;
  briefs.length = 0;
  await core.call('reply', { agent: a.id, text: 'fix the edge case' });
  await settle();

  assert.equal(lastBeforeLaunch, undefined, 'fresh fix wake skips local beforeLaunch');
  assert.equal(execCalls, 0, 'fresh fix wake does not re-run codegraph over fixBrief');
  const wakeBrief = briefs.at(-1);
  assert.match(wakeBrief, /## Fix round context/);
  assert.match(wakeBrief, /Preserved existing API/);
  assert.match(wakeBrief, /fix the edge case/);
});

test('local implementer stuck after its fix rounds: killed, its PR closed, a paid worker takes its branch with the open findings', async () => {
  const s = await setup();
  const { core, d, row, events, gh, clones } = s;
  await core.call('delegator.set', { delegator: d, fixRounds: 1 });
  s.settings.set({ localFixRounds: 1 });
  const impl = await running(s);
  await reportAndGate(s, impl);
  const first = await waitFor(() => { const r = row(row(impl).reviewer); return r?.state === 'working' && r; }, 'first reviewer');
  await core.call('review.submit', { verdict: 'changes', summary: 'one', findings: [{ severity: 'blocking', text: 'finding one' }] }, core.authenticate(first.token, 'ADMIN'));
  await waitFor(() => row(impl).state === 'working', 'implementer to fix round one');
  clones.commit(impl, { 'reply-1.txt': 'fix one' });
  await reportAndGate(s, impl, 'reply one');
  await waitFor(() => row(impl).review_round === 2, 'second review round');
  const second = await waitFor(() => { const r = row(row(impl).reviewer); return r.state === 'working' && r; }, 'second round reviewer');
  await core.call('review.submit', { verdict: 'changes', summary: 'still off', findings: [{ severity: 'blocking', text: 'finding two' }] }, core.authenticate(second.token, 'ADMIN'));
  const handoff = await waitFor(() => events('review-handoff')[0], 'hand-off');
  assert.equal(row(impl).state, 'handed-off', 'the local implementer is killed');
  assert.match(handoff.text, new RegExp(`^${impl} handed off to \\S+ \\(\\w+ .*\\): its review still requests changes; 1 finding\\(s\\) to fix$`));
  const newId = handoff.text.match(/handed off to (\S+) /)[1];
  const next = row(newId);
  assert.equal(next.role, 'impl');
  assert.notEqual(next.vendor, 'local', 'a paid worker');
  assert.equal(next.start_from, `hl/${impl}`, 'its clone starts from the old branch');
  assert.match(next.brief, /## Open findings\n\n- \*\*blocking\*\*.*finding two/);
  assert.match(next.brief, /## Task brief/);
  const closed = gh.log.filter(l => l[0] === 'close');
  assert.equal(closed.length, 1);
  assert.match(closed[0][2], /Closed for a hand-off/);
  // A stuck event is handled once: the old worker is ended, so a repeat finds nothing to hand over.
  assert.equal(events('review-handoff').length, 1);
});

test('localFits: easy, and at most two source files named by the brief or listed as plan paths (a glob is not a fit)', () => {
  assert.equal(localFits({ difficulty: 'easy', brief: 'Edit src/a.mjs and README.md.' }), true);
  assert.equal(localFits({ difficulty: 'easy', brief: 'Fix the README typo.' }), true);
  assert.equal(localFits({ difficulty: 'easy', brief: 'Touch ./src/a.mjs, src/b.mjs, src/c.mjs' }), false);
  assert.equal(localFits({ difficulty: 'normal', brief: 'Edit src/a.mjs.' }), false);
  assert.equal(localFits({ difficulty: 'easy', paths: ['src/a.mjs', 'test/a.test.mjs'] }), true);
  assert.equal(localFits({ difficulty: 'easy', paths: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'] }), false);
  assert.equal(localFits({ difficulty: 'easy', paths: ['src/**'] }), false);
  assert.equal(localFits({ difficulty: 'easy', paths: ['src/a.mjs'], brief: 'Also src/b.mjs and src/c.mjs.' }), true, 'the plan paths decide when given');
});

test('fit before spawning: an easy task naming at most two source files goes local; more, or not easy, goes paid; force still pins local', async () => {
  const { core, d } = await setup();
  const task = (brief, o = {}) => core.call('spawn', { delegator: d, brief, mode: 'rule', difficulty: 'easy', ...o });
  assert.equal((await task('# Two\nEdit src/a.mjs and test/a.test.mjs.')).vendor, 'local');
  assert.notEqual((await task('# Three\nEdit src/a.mjs, src/b.mjs and src/c.mjs.')).vendor, 'local');
  assert.notEqual((await task('# Normal\nEdit src/a.mjs.', { difficulty: 'normal' })).vendor, 'local');
  assert.equal((await task('# Three\nEdit src/a.mjs, src/b.mjs and src/c.mjs.', { vendor: 'local', forceVendor: true })).vendor, 'local');
});

test('fit before spawning: a plan task runs locally with at most two plain paths', async () => {
  const { core, d, row } = await setup();
  const plan = async (name, paths) => {
    const r = await core.call('plan.submit', { delegator: d, plan: { tasks: [{ name, brief: '# T\nTidy.', difficulty: 'easy', paths }] } });
    return row(r.tasks[0].id);
  };
  assert.equal((await plan('two', ['src/a.mjs', 'test/a.test.mjs'])).vendor, 'local');
  assert.notEqual((await plan('three', ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'])).vendor, 'local');
  assert.notEqual((await plan('glob', ['src/**'])).vendor, 'local');
});

test('defaults: localTurns 120, localFixRounds 2', () => {
  assert.equal(defaults().localTurns, 120);
  assert.equal(defaults().localFixRounds, 2);
});

test('local implementer handed off after localFixRounds (2) whatever the delegator fix-rounds (5): on the third changes verdict', async () => {
  const s = await setup();
  const { core, d, row, events, clones } = s;
  await core.call('delegator.set', { delegator: d, fixRounds: 5 });
  const impl = await running(s);
  await reportAndGate(s, impl);
  for (const round of [1, 2]) {
    const rev = await waitFor(() => { const r = row(row(impl).reviewer); return r?.state === 'working' && r; }, `reviewer round ${round}`);
    await core.call('review.submit', { verdict: 'changes', summary: `round ${round}`, findings: [{ severity: 'blocking', text: `finding ${round}` }] }, core.authenticate(rev.token, 'ADMIN'));
    await waitFor(() => row(impl).state === 'working', `implementer to fix round ${round}`);
    assert.equal(events('review-stuck').length, 0, `after fix round ${round} it is still with its implementer`);
    clones.commit(impl, { [`reply-${round}.txt`]: `fix ${round}` });
    await reportAndGate(s, impl, `reply ${round}`);
    await waitFor(() => row(impl).review_round === round + 1, `review round ${round + 1}`);
  }
  const last = await waitFor(() => { const r = row(row(impl).reviewer); return r?.state === 'working' && r; }, 'third reviewer');
  await core.call('review.submit', { verdict: 'changes', summary: 'still off', findings: [{ severity: 'blocking', text: 'finding three' }] }, core.authenticate(last.token, 'ADMIN'));
  await waitFor(() => events('review-handoff')[0], 'hand-off');
  assert.equal(row(impl).state, 'handed-off');
  assert.equal(events('review-stuck').length, 1);
});

test('a repeated blocking finding hands off a local implementer on the second changes verdict', async () => {
  const s = await setup();
  const { core, d, row, events, clones } = s;
  await core.call('delegator.set', { delegator: d, fixRounds: 5 });
  const impl = await running(s);
  const reviewer = () => waitFor(() => {
    const r = row(row(impl).reviewer);
    return r?.state === 'working' && r;
  }, 'reviewer to start');
  const changes = async findings => core.call('review.submit', { verdict: 'changes', findings }, core.authenticate((await reviewer()).token, 'ADMIN'));
  await reportAndGate(s, impl);
  await changes([{ file: 'src/core.mjs', severity: 'blocking', text: 'Apply the tier cap on every fallback' }]);
  await waitFor(() => row(impl).state === 'working', 'implementer to fix the first finding');
  assert.equal(events('review-stuck').length, 0);

  clones.commit(impl, { 'reply.txt': 'cap the main path' });
  await reportAndGate(s, impl, 'Applied the cap');
  await waitFor(() => row(impl).review_round === 2, 'second review round');
  await changes([{ still: 1, text: 'The last-resort fallback still leaks' }]);

  assert.match(events('review-stuck')[0]?.text ?? '', /blocking finding remains open/);
  const handoff = await waitFor(() => events('review-handoff')[0], 'paid hand-off');
  assert.equal(row(impl).state, 'handed-off');
  assert.equal(events('review-changes').length, 1, 'the local implementer only gets one fix request');
  const next = row(JSON.parse(handoff.data).newAgent);
  assert.notEqual(next.vendor, 'local');
  assert.equal(next.start_from, row(impl).branch);
  assert.match(next.brief, /Apply the tier cap on every fallback/);
  assert.match(next.brief, /The last-resort fallback still leaks/);
  await settle();
});
