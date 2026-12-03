/** Per-goal 'approve amendments' (PRD "Software Factory", part 4). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { cliArgs, onOff } from '../src/cliargs.mjs';
import { openDb } from '../src/db.mjs';
import { settle, setup, plan, planned } from './goal-fakes.mjs';

const extra = (over = {}) => ({ name: 'docs', goal: 'Document it', paths: ['docs/**'], covers: ['R1'], vendor: 'claude', model: 'haiku-5-5', ...over });
const grown = (over) => plan({ tasks: [...plan().tasks, extra(over)] });

/** Past tasks of `usd` each on the plan's model, so estimates are known. */
function history(t, usd) {
  t.db.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, created_at, updated_at, role, usage) VALUES ('past', 'x', 'claude', 'haiku-5-5', 'gitgiant/demo', '', 'hl/past', 'b', 't', 'merged', 'tok-past', ?, ?, 'impl', ?)")
    .run(new Date().toISOString(), new Date().toISOString(), JSON.stringify({ cost_usd: usd, tokens_in: 10, tokens_out: 10 }));
}

/** A started goal; its planner submits an amendment. */
async function amended(opts, { amendment = grown(), usd = null } = {}) {
  const t = await setup();
  const r = await planned(t, plan(), opts);
  if (usd != null) history(t, usd);
  const res = await t.core.call('goal.submit', { plan: amendment }, t.as(r.planner));
  await settle();
  return { t, r, res };
}
const blocks = (t, id) => JSON.parse(t.goal(id).blocks).map(b => b.kind);

test('CLI: --approve-amendments is a switch on goal start and takes on|off on goal set', () => {
  const start = cliArgs('goal', ['start', '--approve-amendments', '--spec', 's.md']);
  assert.equal(start.approveAmendments, true);
  assert.equal(start.spec, 's.md');
  assert.deepEqual(cliArgs('goal', ['start', '--approve-amendments', 'x'])._, ['start', 'x']);
  for (const [v, want] of [['on', true], ['off', false]]) {
    const a = cliArgs('goal', ['set', 'g_1', '--approve-amendments', v]);
    assert.deepEqual(a._, ['set', 'g_1']);
    assert.equal(onOff(a.approveAmendments), want);
  }
  assert.throws(() => onOff(cliArgs('goal', ['set', 'g_1', '--approve-amendments', 'yes']).approveAmendments), /takes on or off/);
  assert.throws(() => cliArgs('goal', ['set', 'g_1', '--approve-amendments']), /needs a value/);
});

test('on: an amendment waits and goal approve applies it', async () => {
  const { t, r, res } = await amended({ approveAmendments: true });
  assert.equal(res.status, 'approval');
  assert.equal(t.goal(r.goal).state, 'approval');
  assert.deepEqual(blocks(t, r.goal), ['approval']);
  assert.match(t.events('plan-ready')[0], /amended plan with 3 tasks waits for your approval/);
  assert.equal(JSON.parse(t.db.prepare("SELECT data FROM events WHERE kind = 'plan-ready'").get().data).amend, true);
  await t.core.call('goal.approve', { goal: r.goal }); await settle();
  assert.equal(t.goal(r.goal).state, 'running');
  assert.deepEqual(blocks(t, r.goal), []);
  assert.equal(t.goal(r.goal).amendments, 1);
});

test('on: a small amendment applies at once and says so; dropping a task or changing requirements is not small', async () => {
  const { t, r, res } = await amended({ approveAmendments: true }, { usd: 0.01 });
  assert.equal(res.status, 'amended');
  assert.match(res.note, /small amendment .*no approval needed/);
  assert.match(t.events('goal-amended')[0], /small amendment .*no approval needed/);
  assert.deepEqual(blocks(t, r.goal), []);
  const reqs = plan().requirements.map(x => ({ ...x, text: `${x.text} fast` }));
  const changed = await amended({ approveAmendments: true }, { usd: 0.01, amendment: { ...grown(), requirements: reqs } });
  assert.equal(changed.res.status, 'approval');
  const dropped = await amended({ approveAmendments: true }, { usd: 0.01, amendment: plan({ tasks: [plan().tasks[0], extra({ covers: ['R2'] })] }) });
  assert.equal(dropped.res.status, 'approval');
});

test('on: a small amendment supersedes a waiting one and clears its block', async () => {
  const { t, r } = await amended({ approveAmendments: true });
  history(t, 0.01);
  const res = await t.core.call('goal.submit', { plan: grown() }, t.as(r.planner)); await settle();
  assert.equal(res.status, 'amended');
  assert.equal(t.goal(r.goal).state, 'running');
  assert.equal(t.goal(r.goal).pending, null);
  assert.deepEqual(blocks(t, r.goal), []);
});

test('goal.set off releases a waiting amendment, not a waiting first plan', async () => {
  const { t, r } = await amended({ approveAmendments: true });
  const out = await t.core.call('goal.set', { goal: r.goal, approveAmendments: false }); await settle();
  assert.equal(out.released, true);
  assert.equal(t.goal(r.goal).state, 'running');
  assert.equal(t.goal(r.goal).approve_amend, 0);
  assert.deepEqual(blocks(t, r.goal), []);
  assert.match(t.events('goal-amended')[0], /released: approve-amendments off/);
  assert.match(t.events('goal-set')[0], /approve amendments off/);

  const u = await setup();
  const first = await planned(u, plan(), { approvePlan: true, approveAmendments: true });
  const kept = await u.core.call('goal.set', { goal: first.goal, approveAmendments: false }); await settle();
  assert.equal(kept.released, false);
  assert.equal(u.goal(first.goal).state, 'approval');
  assert.deepEqual(blocks(u, first.goal), ['approval']);
});

test('approve_plan alone: the first plan waits, amendments do not; goal.set turns them on', async () => {
  const t = await setup();
  const r = await planned(t, plan(), { approvePlan: true });
  assert.equal(r.res.status, 'approval');
  await t.core.call('goal.approve', { goal: r.goal }); await settle();
  assert.equal((await t.core.call('goal.submit', { plan: grown() }, t.as(r.planner))).status, 'amended');
  await settle();
  await t.core.call('goal.set', { goal: r.goal, approveAmendments: true });
  assert.equal((await t.core.call('goal.list'))[0].approveAmendments, true);
  assert.equal((await t.core.call('goal.status', { goal: r.goal })).approve_amend, 1);
  assert.equal((await t.core.call('goal.submit', { plan: plan({ tasks: [...grown().tasks, extra({ name: 'more', paths: ['more/**'] })] }) }, t.as(r.planner))).status, 'approval');
});

test('goal.set refuses unknown values, workers and ended goals; Run again keeps the setting', async () => {
  const t = await setup();
  const r = await planned(t, plan(), { approveAmendments: true });
  assert.equal(r.res.status, 'started', 'the first plan does not wait on approve-amendments');
  for (const v of ['on', 1, undefined]) await assert.rejects(t.core.call('goal.set', { goal: r.goal, approveAmendments: v }), /on or off/);
  await assert.rejects(async () => t.core.call('goal.set', { goal: r.goal, approveAmendments: false }, t.as(r.planner)), /not allowed for workers/);
  await t.core.call('goal.kill', { goal: r.goal }); await settle();
  await assert.rejects(t.core.call('goal.set', { goal: r.goal, approveAmendments: false }), /is killed/);
  const again = await t.core.call('goal.again', { goal: r.goal }); await settle();
  assert.equal(t.goal(again.goal).approve_amend, 1);
});

test('migration: an existing goal gets approve_amend = approve_plan, once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-amend-'));
  const path = join(dir, 'db.sqlite');
  try {
    openDb(path).close();
    const old = new DatabaseSync(path);
    old.exec('ALTER TABLE goals DROP COLUMN approve_amend');
    for (const [id, p] of [['g_a', 1], ['g_b', 0]]) old.prepare("INSERT INTO goals (id, title, repo, spec, state, approve_plan, created_at, updated_at) VALUES (?, 't', 'r', 's', 'running', ?, 'now', 'now')").run(id, p);
    old.close();
    const read = (db) => db.prepare('SELECT approve_amend a FROM goals ORDER BY id').all().map(x => x.a);
    const db = openDb(path);
    assert.deepEqual(read(db), [1, 0]);
    db.exec('UPDATE goals SET approve_amend = 0');
    db.close();
    const next = openDb(path);
    assert.deepEqual(read(next), [0, 0]);
    next.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the dashboard allows goal.set', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/dashboard.mjs', import.meta.url), 'utf8');
  const match = src.match(/const ACTIONS = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(match, 'ACTIONS should be defined');
  assert.match(match[1], /'goal\.set'/);
});
