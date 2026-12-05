// No stuck agents, part 2 (PRD): heartbeat, screen checks, launch record, unstick, the idle nudge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { agentWorking, settle, tempClones } from './clone-fixture.mjs';
import { readScreen, SCREENS, QUIET_BUDGETS } from '../src/screens.mjs';
import { HOOK_EVENTS, canInject } from '../src/vendors.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/screens/${name}.txt`, import.meta.url), 'utf8');
const ago = (m) => new Date(Date.now() - m * 60e3).toISOString();

function fakeHost() {
  const calls = [];
  const typed = [];
  return {
    calls, typed, screen: '', cli: 'up',
    workRoot: '/hl/work',
    async run(user, argv) {
      calls.push(argv.join(' '));
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker({ id }) { calls.push(`start ${id}`); if (this.startHangs) await new Promise(() => {}); },
    async restartWorker({ id }) { calls.push(`restartWorker ${id}`); return false; },
    async stopWorker(slot, id) { calls.push(`stop ${id}`); },
    async tmuxType(user, session, text) { typed.push([session, text]); },
    async tmuxAlive() { return this.cli === 'up'; },
    async cliState() { return this.cli; },
    async tmuxCapture() { return this.screen; },
    attachArgv: () => [],
    async hostGit() { return 'main'; },
  };
}

async function setup({ vendor = 'claude', model, rules = false, onlyVendor = false, work } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const toasts = [];
  const logs = [];
  const clones = tempClones({ work });
  const models = loadModels(join(tmpdir(), 'none.json'));
  if (onlyVendor) {
    for (const [name, spec] of Object.entries(models.vendors)) if (name !== vendor) spec.enabled = false;
    if (model) models.vendors[vendor].models = models.vendors[vendor].models.filter(m => m.id === model);
  }
  const makeCore = () => createCore({ db, host, clone: clones.clone, github: { gitAuthEnv: async () => ({}) }, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: t => toasts.push(t), log: line => logs.push(line), models: () => models, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  const core = makeCore();
  await core.call('delegator.start', { repo: 'x/y', rules });
  const { id } = await core.call('spawn', { brief: 'task', vendor, model, mode: 'cheapest', allowTier: true });
  await agentWorking(db, id);
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  /** Last sign of life `m` minutes ago (hook heartbeat and identity). */
  const quiet = (m) => {
    db.prepare('UPDATE identities SET seen_at = ? WHERE identity = ?').run(ago(m), id);
    db.prepare('UPDATE agents SET last_activity_at = ? WHERE id = ?').run(ago(m), id);
  };
  /** The reconciler's pass after the watcher's: it reports the watcher's verdicts as [stuck]. */
  const events = async () => { await core.reconcile(); return (await core.call('wait', { timeout: 0 })).events; };
  const stuck = async () => { await core.reconcile(); return JSON.parse(row().stuck || '[]').map(x => x.cause); };
  return { db, host, clones, core, makeCore, toasts, logs, id, row, who, quiet, events, stuck };
}

// ---------- screen table ----------

test('screen table: every fixture names its prompt per vendor; a busy screen names none', () => {
  const cases = [
    ['claude', 'claude-permission', 'permission', false],
    ['claude', 'claude-trust', 'trust', false],
    ['claude', 'claude-login', 'login', false],
    ['claude', 'claude-limit', 'limit', false],
    ['claude', 'claude-resize', 'resize', false],
    ['claude', 'claude-shells', null, true],
    ['claude', 'claude-working', null, false],
    ['codex', 'codex-permission', 'permission', false],
    ['codex', 'codex-login', 'login', false],
    ['codex', 'codex-limit', 'limit', false],
    ['codex', 'codex-background', null, true],
    ['agy', 'agy-permission', 'permission', false],
    ['agy', 'agy-trust', 'trust', false],
  ];
  for (const [vendor, name, prompt, background] of cases) {
    const v = readScreen(vendor, fixture(name));
    assert.equal(v.prompt, prompt, `${name}: prompt`);
    assert.equal(v.background, background, `${name}: background`);
  }
  assert.equal(readScreen('claude', fixture('claude-permission')).what, 'permission prompt');
  // Only the bottom counts: a prompt scrolled far up the screen is old.
  const old = `${fixture('claude-permission')}\n${Array.from({ length: 20 }, (_, i) => `⏺ step ${i} done`).join('\n')}`;
  assert.equal(readScreen('claude', old).prompt, null);
  // The older generic words stay a permission fallback (agy's own prompt wording is only partly known).
  assert.equal(readScreen('agy', 'Requesting permission for:\n  git push\nRun this command?').prompt, 'permission');
  for (const v of Object.keys(SCREENS)) for (const k of ['permission', 'trust', 'login', 'limit', 'resize', 'background', 'apiError']) assert.ok(Array.isArray(SCREENS[v][k]), `${v}.${k}`);
});

test('agy API error (e.g. NOT_FOUND 404) is detected as an API error and mailed once per occurrence, not blocked as a prompt', async () => {
  const screen = fixture('agy-api-error');
  const view = readScreen('agy', screen);
  assert.equal(view.prompt, null);
  assert.equal(view.apiError, true);

  const { host, core, row, quiet, events, who } = await setup({ vendor: 'agy' });
  host.screen = screen;
  quiet(3);
  await core.watch();
  assert.equal(host.typed.length, 0, 'one capture is not enough');
  assert.equal(row().state, 'working');

  await core.watch();
  assert.equal(row().state, 'working', 'not blocked on a prompt');
  assert.equal(host.typed.length, 1);
  assert.match(host.typed[0][1], /your last model call failed; continue where you left off/);
  assert.equal((await events()).filter(e => e.kind === 'stuck').length, 0);

  // Repeated watches for the same occurrence do not mail again.
  await core.watch();
  assert.equal(host.typed.length, 1, 'mailed once per occurrence');
  assert.equal(row().state, 'working');

  // After the worker makes progress (new hook heartbeat), a subsequent API error is mailed once too.
  await core.call('hook', { vendor: 'agy', event: 'PostToolUse' }, who);
  host.screen = 'working again';
  await core.watch();
  host.screen = screen;
  quiet(3);
  await core.watch();
  await core.watch();
  assert.equal(host.typed.length, 2, 'mailed once for the new occurrence');
  assert.equal(row().state, 'working');
});

test('quota notices take precedence over permission text and parse the reset in each CLI', () => {
  const at = Date.parse('2026-12-03T14:00:00Z');
  for (const [vendor, name, reset] of [
    ['claude', 'claude-limit', '2026-12-03T16:00:00.000Z'],
    ['codex', 'codex-limit', '2026-12-03T16:05:00.000Z'],
    ['agy', 'agy-third-party-limit', '2026-12-05T12:51:21.000Z'],
    ['agy', 'agy-gemini-limit', '2026-12-03T16:04:09.000Z'],
  ]) {
    const screen = `${fixture(`${vendor}-permission`)}\n${fixture(name)}`;
    const view = readScreen(vendor, screen, at);
    assert.equal(view.prompt, 'limit', name);
    assert.equal(view.resetsAt, reset, name);
  }
});

test('quota parks the implementer until its pool resets, then resumes from the kept clone', async (t) => {
  const { core, row, id, db, host, quiet } = await setup({ vendor: 'agy', model: 'claude-opus-5-5-medium', onlyVendor: true });
  const before = row();
  const at = Date.now();
  host.screen = fixture('agy-third-party-limit');
  quiet(3);
  await core.watch(at);
  const reset = new Date(at + (46 * 3600 + 51 * 60 + 21) * 1000).toISOString();
  assert.equal(row().state, 'queued');
  assert.ok(core.freeSlots(before.vendor).includes(before.slot));
  assert.equal(row().dir, before.dir);
  assert.equal(row().branch, before.branch);
  assert.match(row().unpark, new RegExp(reset));
  assert.ok(host.calls.includes(`stop ${id}`));
  const pools = core.usageSummary().vendors.find(v => v.vendor === 'agy').pools;
  assert.equal(pools.find(p => p.pool === '3p').exhausted, true);
  assert.equal(pools.find(p => p.pool === '').inReserve, false);
  assert.equal(pools.find(p => p.pool === '3p').worst.resets_at, reset);
  assert.match(db.prepare("SELECT text FROM events WHERE kind = 'parked' AND agent = ?").get(id).text, new RegExp(reset));
  assert.equal(db.prepare("SELECT count(*) n FROM events WHERE kind = 'stuck'").get().n, 0);
  t.mock.method(Date, 'now', () => Date.parse(reset) + 1);
  host.screen = fixture('claude-working');
  await core.startQueued(before.delegator);
  await settle();
  assert.equal(row().state, 'working');
  assert.equal(row().dir, before.dir);
  assert.equal(core.usageSummary().vendors.find(v => v.vendor === 'agy').pools.find(p => p.pool === '3p').inReserve, false);
});

test('quota re-queues a clean pinned implementer on another vendor with its existing checkout', async (t) => {
  // The limit screen says "resets 4pm (UTC)": read against a late-afternoon clock the reset is minutes away and the balancer waits
  // instead of re-queuing. Pin the clock well before the reset so the test does not depend on the time of day.
  t.mock.method(Date, 'now', () => Date.parse('2026-12-03T08:00:00Z'));
  const { core, row, id, db, host, quiet, clones } = await setup({ vendor: 'claude', work: () => false });
  const before = row();
  const head = clones.head(before);
  host.screen = fixture('claude-limit');
  quiet(3);
  await core.watch();
  const alias = db.prepare('SELECT new FROM aliases WHERE old = ?').get(id);
  assert.ok(alias);
  await agentWorking(db, alias.new);
  const moved = db.prepare('SELECT * FROM agents WHERE id = ?').get(alias.new);
  assert.notEqual(moved.vendor, before.vendor);
  assert.equal(moved.state, 'working');
  assert.equal(moved.branch, before.branch);
  assert.equal(moved.dir, before.dir);
  assert.equal(clones.head(moved), head);
  assert.ok(host.calls.includes(`start ${moved.id}`));
});

test('quota keeps an implementer with edits or commits on its original vendor until reset', async () => {
  for (const commit of [false, true]) {
    const { core, row, id, db, host, quiet, clones } = await setup({ work: () => false });
    const before = row();
    const path = join(clones.path(before), 'unfinished.txt');
    if (commit) clones.commit(before, { 'unfinished.txt': 'committed work' });
    else writeFileSync(path, 'uncommitted work');
    const head = clones.head(before);
    host.screen = fixture('claude-limit');
    quiet(3);
    await core.watch();
    assert.equal(row().state, 'queued');
    assert.equal(row().vendor, before.vendor);
    assert.equal(row().dir, before.dir);
    assert.equal(clones.head(row()), head);
    assert.equal(readFileSync(path, 'utf8'), commit ? 'committed work' : 'uncommitted work');
    assert.equal(db.prepare('SELECT new FROM aliases WHERE old = ?').get(id), undefined);
  }
});

test('an unanswered prompt wakes the delegator once after rules ran unstick', async () => {
  const { db, core, host, row, quiet } = await setup({ rules: true });
  host.screen = fixture('claude-permission');
  quiet(3);
  await core.watch();
  await core.watch();
  await core.reconcile();
  const events = () => db.prepare("SELECT text, quiet FROM events WHERE kind = 'stuck' ORDER BY id").all();
  assert.deepEqual(events().map(e => e.quiet), [1]);
  await settle();
  await core.watch();
  await core.reconcile();
  await core.reconcile();
  assert.deepEqual(events().map(e => e.quiet), [1, 0]);
  assert.match(events()[1].text, /rules: unstick did not clear it/);
  assert.match(JSON.parse(row().stuck)[0].text, /rules: unstick did not clear it/);
});

test('a prompt cleared after unstick does not wake the delegator on the next check', async () => {
  const { db, core, host, row, quiet } = await setup({ rules: true });
  host.screen = fixture('claude-permission');
  quiet(3);
  await core.watch();
  await core.watch();
  await core.reconcile();
  await settle();
  host.screen = fixture('claude-working');
  await core.watch();
  await core.reconcile();
  assert.equal(row().state, 'working');
  assert.equal(row().stuck, null);
  assert.deepEqual(db.prepare("SELECT quiet FROM events WHERE kind = 'stuck'").all().map(e => e.quiet), [1]);
});

test('hooks: Claude sends PreToolUse as a heartbeat; it carries no mail', () => {
  assert.ok(HOOK_EVENTS.claude.includes('PreToolUse'));
  assert.equal(canInject('claude', 'PreToolUse'), false);
  assert.equal(canInject('claude', 'PostToolUse'), true);
});

// ---------- heartbeat ----------

test('heartbeat: one write per agent per 10 s; mail still arrives in between; blocked or idle always written', async () => {
  const { db, core, row, who } = await setup();
  await core.call('hook', { vendor: 'claude', event: 'PostToolUse' }, who);
  const first = row();
  assert.ok(first.last_activity_at);
  await core.call('hook', { vendor: 'claude', event: 'PreToolUse' }, who);
  await core.call('hook', { vendor: 'claude', event: 'PostToolUse' }, who);
  assert.equal(row().updated_at, first.updated_at, 'no write within 10 s');
  assert.equal(row().last_activity_at, first.last_activity_at);
  await core.call('mail.send', { from: 'user', to: row().id, text: 'look at X' });
  const r = await core.call('hook', { vendor: 'claude', event: 'PostToolUse' }, who);
  assert.match(r.context, /look at X/);
  assert.deepEqual(await core.call('hook', { vendor: 'claude', event: 'PreToolUse' }, who), {}, 'PreToolUse delivers no mail');
  // 10 s later: written again.
  db.prepare('UPDATE agents SET last_activity_at = ? WHERE id = ?').run(new Date(Date.now() - 11e3).toISOString(), row().id);
  await core.call('hook', { vendor: 'claude', event: 'PostToolUse' }, who);
  assert.ok(Date.now() - Date.parse(row().last_activity_at) < 5e3);
  // A blocked agent's next tool call is always written: it is back to working.
  db.prepare("UPDATE agents SET state = 'blocked' WHERE id = ?").run(row().id);
  await core.call('hook', { vendor: 'claude', event: 'PreToolUse' }, who);
  assert.equal(row().state, 'working');
});

test('broker startup gives a surviving worker a fresh no-activity budget', async () => {
  const { host, makeCore, row, quiet } = await setup();
  host.screen = fixture('claude-working');
  quiet(150);
  const restarted = makeCore();
  const at = Date.now();
  await restarted.recover(at);

  await restarted.watch(at);
  await restarted.watch(at + 9 * 60e3);
  assert.equal(row().state, 'working');
  await restarted.watch(at + 10 * 60e3);
  assert.equal(row().state, 'blocked');
  await restarted.reconcile(at + 10 * 60e3);
  assert.match(JSON.parse(row().stuck)[0].text, /no activity, screen unchanged for 10 min/);
});

test('watch wakes idle Codex with a limit warning before declaring it stalled', async () => {
  const { core, host, id, row, quiet, logs } = await setup({ vendor: 'codex' });
  host.screen = fixture('codex-idle-warning');
  quiet(11);
  const at = Date.now();
  await core.watch(at - 11 * 60e3);
  await core.call('mail.send', { from: 'hauptling', to: id, text: 'Your test passed' });
  assert.equal(row().idle, 0, 'the Stop hook did not mark this worker idle');
  await core.watch(at);

  assert.equal(row().state, 'working');
  assert.equal(host.typed.length, 1);
  assert.match(host.typed[0][1], /Your test passed/);
  assert.ok(logs.some(line => line.includes(id) && /wake/i.test(line)));
});

test('the first watchdog pass after a broker restart wakes Codex for previously queued mail', async () => {
  const { core, makeCore, host, id, db } = await setup({ vendor: 'codex' });
  await core.call('mail.send', { from: 'hauptling', to: id, text: 'Your test passed' });
  await core.call('mail.send', { from: 'user', to: id, text: 'Please carry on' });
  const mail = () => db.prepare('SELECT seen_at FROM mail WHERE recipient = ? ORDER BY id').all(id);
  assert.deepEqual(mail().map(m => m.seen_at), [null, null]);

  host.screen = fixture('codex-idle-warning');
  const restarted = makeCore();
  const at = Date.now();
  await restarted.recover(at);
  await restarted.watch(at + 60e3);
  await restarted.watch(at + 120e3);

  assert.equal(host.typed.length, 1);
  assert.match(host.typed[0][1], /Your test passed.*Please carry on/);
  assert.ok(mail().every(m => m.seen_at));
});

test('unstick wakes blocked Codex with pending mail', async () => {
  const { core, host, db, id } = await setup({ vendor: 'codex' });
  await core.call('mail.send', { from: 'user', to: id, text: 'Please carry on' });
  db.prepare("UPDATE agents SET state = 'blocked' WHERE id = ?").run(id);
  host.screen = fixture('codex-idle-warning');

  const result = await core.call('unstick', { agent: id });
  assert.equal(result.state, 'working');
  assert.deepEqual(result.did, ['woke the worker with pending mail']);
  assert.equal(host.typed.length, 1);
  assert.match(host.typed[0][1], /Please carry on/);
});

test('watch leaves mail queued during a Codex turn and retries a failed tmux wake', async () => {
  const { core, host, db, id } = await setup({ vendor: 'codex' });
  await core.call('mail.send', { from: 'hauptling', to: id, text: 'Your test passed' });
  host.screen = '• Working (esc to interrupt)\n' + fixture('codex-idle-warning');
  const type = host.tmuxType;
  let attempts = 0;
  host.tmuxType = async (...args) => {
    if (++attempts === 1) throw new Error('tmux unavailable');
    await type(...args);
  };
  const seen = () => db.prepare('SELECT seen_at FROM mail WHERE recipient = ?').get(id).seen_at;
  await core.watch();
  assert.equal(attempts, 0);
  assert.equal(seen(), null);

  host.screen = fixture('codex-idle-warning');
  await core.watch();
  assert.equal(attempts, 1);
  assert.equal(seen(), null);
  await core.watch();
  assert.equal(attempts, 2);
  assert.equal(host.typed.length, 1);
  assert.ok(seen());
});

test('watch wakes reported Codex with pending mail before it can park', async () => {
  const { core, host, db, id, quiet } = await setup({ vendor: 'codex' });
  db.prepare("UPDATE agents SET state = 'done' WHERE id = ?").run(id);
  await core.call('mail.send', { from: 'hauptling', to: id, text: 'Please make a follow-up change' });
  host.screen = fixture('codex-idle-warning');
  quiet(3);
  await core.watch();
  assert.equal(host.typed.length, 1);
  assert.match(host.typed[0][1], /Please make a follow-up change/);
  assert.ok(!host.calls.includes(`stop ${id}`));
});

test('no activity: unchanged screen past the stall budget → blocked + [stuck]; a changing screen waits for the busy budget', async () => {
  const { host, core, row, quiet, events, toasts, stuck, who } = await setup();
  host.screen = fixture('claude-working');
  quiet(11);
  const t0 = Date.now();
  await core.watch(t0 - 11 * 60e3); // first capture: the screen has looked like this since then
  await core.watch(t0);
  assert.equal(row().state, 'blocked');
  assert.match(row().stuck || '', /^$/, 'the reconciler reports it');
  const ev = (await events()).filter(e => e.kind === 'stuck');
  assert.equal(ev.length, 1);
  assert.match(ev[0].text, /stuck: no activity, screen unchanged for 1[01] min; `hauptling unstick/);
  assert.deepEqual(await stuck(), ['stalled']);
  assert.equal(toasts.length, 1);
  await core.watch(t0 + 60e3);
  assert.equal(toasts.length, 1, 'once per quiet period');
  assert.equal((await events()).filter(e => e.kind === 'stuck').length, 0, '[stuck] once per cause');
  // Activity: working again, and the cause clears.
  await core.call('hook', { vendor: 'claude', event: 'PostToolUse' }, who);
  assert.equal(row().state, 'working');
  assert.deepEqual(await stuck(), []);

  // A screen that keeps changing (a long foreground command) is left alone until the busy budget.
  const b = await setup();
  b.quiet(20);
  for (let i = 0; i < 3; i++) { b.host.screen = `${fixture('claude-working')}\n${i}`; await b.core.watch(Date.now() + i * 60e3); }
  assert.equal(b.row().state, 'working');
  b.quiet(QUIET_BUDGETS.busy + 1);
  b.host.screen = 'changed again';
  await b.core.watch();
  assert.equal(b.row().state, 'blocked');
  assert.deepEqual(await b.stuck(), ['quiet']);
});

test('screen checks: a known prompt on an unchanged, quiet screen → blocked: <what> and [stuck] naming it, never answered', async () => {
  for (const [vendor, name, what] of [['claude', 'claude-trust', 'trust-this-folder dialog'], ['claude', 'claude-login', 'login prompt'], ['claude', 'claude-resize', 'terminal too small'], ['codex', 'codex-permission', 'permission prompt'], ['agy', 'agy-trust', 'trust-this-folder dialog']]) {
    const { host, core, row, quiet, events } = await setup({ vendor });
    host.screen = fixture(name);
    quiet(3);
    await core.watch();
    assert.equal(row().state, 'working', `${name}: one capture is not enough`);
    await core.watch();
    assert.equal(row().state, 'blocked', name);
    const ev = (await events()).filter(e => e.kind === 'stuck');
    assert.equal(ev.length, 1, name);
    assert.match(ev[0].text, new RegExp(what));
    assert.deepEqual(host.typed, [], `${name}: nothing typed`);
  }
  // Recent activity: a prompt in the transcript of a busy worker is not a stop.
  const { host, core, row, quiet } = await setup();
  host.screen = fixture('claude-permission');
  quiet(1);
  await core.watch();
  await core.watch();
  assert.equal(row().state, 'working');
});

test('background-shell marker: no idle block or nudge; the longer budget still applies', async () => {
  const { db, host, core, row, quiet, toasts, stuck } = await setup();
  db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(row().id);
  host.screen = fixture('claude-shells');
  quiet(30);
  await core.watch();
  await core.watch();
  assert.equal(row().state, 'working');
  assert.deepEqual(host.typed, [], 'no nudge');
  assert.equal(toasts.length, 0);
  quiet(QUIET_BUDGETS.background + 1);
  await core.watch();
  assert.equal(row().state, 'blocked');
  assert.deepEqual(await stuck(), ['background work']);
  // Busy (not idle) with background work: also the longer budget, not the stall one.
  const b = await setup({ vendor: 'codex' });
  b.host.screen = fixture('codex-background');
  b.quiet(20);
  await b.core.watch(Date.now() - 20 * 60e3);
  await b.core.watch();
  assert.equal(b.row().state, 'working');
});

// ---------- the nudge ----------

test('nudge: one canned mail before the block, once per idle episode; off goes straight to the block', async () => {
  const { db, host, core, row, quiet, toasts, events } = await setup();
  const idle = () => db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(row().id);
  idle();
  host.screen = 'I think I am done.\n> ';
  quiet(16);
  await core.watch();
  assert.equal(row().state, 'working');
  assert.equal(host.typed.length, 1);
  assert.match(host.typed[0][1], /You went idle without reporting\. Run `hauptling report/);
  await core.watch();
  assert.equal(host.typed.length, 1, 'sent once');
  // It answers the nudge (a new turn) and goes idle again without reporting: blocked after the idle budget, no second nudge.
  await core.call('hook', { vendor: 'claude', event: 'UserPromptSubmit' }, (await setupWho(core, row)));
  await core.call('hook', { vendor: 'claude', event: 'Stop' }, (await setupWho(core, row)));
  assert.equal(row().idle, 1);
  db.prepare('UPDATE kv SET value = ? WHERE key = ?').run(ago(16), `nudged:${row().id}`);
  quiet(16);
  await core.watch();
  assert.equal(row().state, 'blocked');
  assert.equal(host.typed.length, 1, 'no second nudge');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].title, /idle without reporting/);
  assert.ok((await events()).some(e => e.kind === 'stuck' && /stuck: idle without report \(reminded once\) for 16 min/.test(e.text)));

  // An open question: no nudge (it waits for you).
  const q = await setup();
  await q.core.call('ask', { question: 'Which one?', choices: ['A', 'B'] }, q.who);
  q.db.prepare("UPDATE agents SET idle = 1, state = 'working' WHERE id = ?").run(q.row().id);
  q.quiet(16);
  await q.core.watch();
  assert.deepEqual(q.host.typed, []);

  // The setting.
  const off = await setup();
  assert.equal((await off.core.call('delegator.set', { nudge: false })).nudge, false);
  off.db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(off.row().id);
  off.quiet(16);
  await off.core.watch();
  assert.equal(off.row().state, 'blocked');
  assert.deepEqual(off.host.typed, []);
  assert.equal((await off.core.call('delegator.set', { nudge: true })).nudge, true);
});
const setupWho = async (core, row) => core.authenticate(row().token, 'ADMIN');

// ---------- launch record ----------

test('launch: interrupted after the clone, the row already has base (and usage_start); state stays spawning', async () => {
  const db = openDb(':memory:');
  const host = fakeHost();
  host.startHangs = true;
  const clones = tempClones();
  const core = createCore({ db, host, clone: clones.clone, github: { gitAuthEnv: async () => ({}) }, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'x/y' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const a = db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  assert.ok(host.calls.includes(`start ${id}`), 'the container start began');
  assert.equal(a.state, 'spawning');
  assert.equal(a.base, 'main');
  assert.ok(clones.exists(id), 'the clone is there');
  assert.ok(a.branch && a.dir && a.slot);
  assert.ok(a.usage_start);
});

// ---------- unstick ----------

test('unstick: adopted, relaunched, fields repaired, still blocked on a prompt, nothing wrong', async () => {
  // A spawning agent whose CLI is up (the broker that started it went away): adopted.
  const s = await setup();
  s.db.prepare("UPDATE agents SET state = 'spawning', step = 'launching claude CLI', step_at = ? WHERE id = ?").run(ago(1), s.id);
  let r = await s.core.call('unstick', { agent: s.id });
  assert.equal(r.state, 'working');
  assert.match(r.did.join(), /adopted/);

  // Working with no CLI at all: relaunched on its clone and branch; an empty base is repaired first.
  const w = await setup();
  w.db.prepare("UPDATE agents SET base = '', step_error = 'old' WHERE id = ?").run(w.id);
  w.host.cli = 'none';
  r = await w.core.call('unstick', { agent: w.id });
  assert.match(r.found.join(), /no claude CLI \(no tmux session\)/);
  assert.match(r.did.join(), /fields repaired: base, step, step_at, step_error/);
  assert.match(r.did.join(), /relaunched/);
  assert.equal(w.row().base, 'main');
  assert.ok(w.host.calls.includes(`start ${w.id}`) || w.host.calls.includes(`restartWorker ${w.id}`));

  // Blocked on a prompt that is still there: named, left blocked.
  const p = await setup();
  p.db.prepare("UPDATE agents SET state = 'blocked' WHERE id = ?").run(p.id);
  p.host.screen = fixture('claude-permission');
  r = await p.core.call('unstick', { agent: p.id });
  assert.equal(r.state, 'blocked');
  assert.match(r.did.join(), /still blocked on permission prompt/);

  // Blocked, but nothing on screen and no open question: back to working.
  p.host.screen = fixture('claude-working');
  r = await p.core.call('unstick', { agent: p.id });
  assert.equal(r.state, 'working');
  assert.match(r.did.join(), /back to working/);

  // Nothing wrong.
  const n = await setup();
  n.host.screen = fixture('claude-working');
  r = await n.core.call('unstick', { agent: n.id });
  assert.deepEqual(r.did, ['nothing wrong']);
  assert.deepEqual(r.found, []);
  assert.equal(r.state, 'working');
});

test('stuck.list: agents with open stuck causes, for doctor', async () => {
  const { host, core, id, quiet } = await setup();
  assert.deepEqual(await core.call('stuck.list'), []);
  host.screen = fixture('claude-trust');
  quiet(5);
  await core.watch();
  await core.watch();
  await core.reconcile();
  const rows = await core.call('stuck.list');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, id);
  assert.equal(rows[0].stuck[0].cause, 'prompt on screen');
  assert.match(rows[0].stuck[0].text, /stuck: trust-this-folder dialog on screen for 5 min; `hauptling attach .*` to answer it/);
});

// ---------- flows (PRD "Flows") ----------

test('flow: the runner\'s heartbeat keeps an idle worker from being nudged, and its end arrives as mail', async () => {
  const { db, host, core, row, who, quiet } = await setup();
  db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(row().id);
  host.screen = 'Started the flow.\n> ';
  quiet(16);
  await core.call('flow.beat', { id: 'scan', done: 40.9, total: 1000, failed: -3 }, who);
  assert.deepEqual({ ...JSON.parse(row().flow), at: null }, { id: 'scan', done: 40, total: 1000, failed: 0, at: null });
  await core.watch();
  assert.equal(row().state, 'working');
  assert.equal(host.typed.length, 0, 'no nudge while the flow runs');

  const r = await core.call('flow.done', { id: 'scan', text: 'Flow scan finished in 2 min: 1000 items: 990 ok, 10 failed. Read .hauptling/flows/scan/digest.txt' }, who);
  assert.deepEqual(r.sent, [row().id]);
  assert.equal(row().flow, null);
  assert.equal(host.typed.length, 1, 'the idle worker is woken');
  assert.match(host.typed[0][1], /Flow scan finished in 2 min: 1000 items: 990 ok, 10 failed/);

  await assert.rejects(core.call('flow.done', { id: 'scan', text: 'x'.repeat(301) }, who), /1–300 characters/);
  await assert.rejects(core.call('flow.beat', { id: 'scan' }), /flow runner/); // not for the admin token
  host.pauseWorker = async () => {};
  await core.call('pause', { agent: row().id });
  await core.call('flow.beat', { id: 'scan', done: 1, total: 2 }, who);
  assert.equal(row().flow, null, 'a paused worker records nothing');
});
