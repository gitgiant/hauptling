import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { tempClones, waitFor } from './clone-fixture.mjs';

/** Map tasks (PRD "Software Factory" part 5) on test/plans.test.mjs's fakes; git runs in real clones. */
function fakeHost() {
  const calls = [];
  const inputs = [];
  return {
    calls, inputs, workRoot: '/hl/work',
    async run(user, argv, opts = {}) {
      calls.push([user, ...argv]);
      if (opts.input) inputs.push(opts.input);
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker({ slot, id, dir, argv, env }) { calls.push(['tmux', slot, id, dir, argv, env]); },
    async tmuxType() {},
    async stopWorker(user, session) { calls.push(['kill', session]); },
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
    attachArgv: () => [],
    async hostGit() { return 'main'; },
    items: [],
    itemsOut: 'a\nb\n',
    async runItemsJob(job, opts) { this.items.push([job, opts]); if (this.itemsOut instanceof Error) throw this.itemsOut; return this.itemsOut; },
  };
}

function fakeGithub(shaOf) {
  const log = [];
  const merged = new Set();
  let next = 5;
  return {
    log,
    gitAuthEnv: async () => ({}),
    prFind: async () => null,
    prCreate: async (slug, branch, base, title, body) => { const n = next++; log.push(['create', n, branch, body]); return { url: `https://github.com/${slug}/pull/${n}`, number: n }; },
    requiredChecks: async () => [],
    prAutoMerge: async (s, n) => log.push(['auto', n]),
    prMerge: async (s, n) => { log.push(['merge', n]); merged.add(n); },
    prView: async (s, n) => ({ state: merged.has(n) ? 'MERGED' : 'OPEN', headRefOid: shaOf(n), statusCheckRollup: [] }),
    prComment: async () => {},
  };
}

async function setup(settings = { automerge: false }) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub((n) => db.prepare('SELECT sha FROM agents WHERE pr_number = ?').get(n)?.sha);
  const clones = tempClones();
  const core = createCore({ db, host, clone: clones.clone, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => false, models: () => loadModels(join(tmpdir(), 'none.json')), saveVendor: () => { throw new Error('tests never write models.json'); }, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 20, ...settings });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const as = (id) => core.authenticate(row(id).token, 'ADMIN');
  const runner = core.authenticate('RUN', 'ADMIN');
  const passGate = async (id) => {
    const job = await waitFor(async () => {
      const j = (await core.call('test.claim', { wait: 0 }, runner)).job;
      // An earlier merge's full run on main, queued before this gate: passed off here.
      if (j && j.sha !== row(id).sha) {
        await core.call('test.report', { id: j.id, report: { sha: j.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
        return null;
      }
      return j;
    }, `gate for ${id}`);
    assert.equal(job.sha, row(id).sha);
    await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
  };
  const events = (kind) => db.prepare('SELECT text FROM events WHERE kind = ? ORDER BY id').all(kind).map(e => e.text);
  const waitState = (id, state) => waitFor(() => row(id)?.state === state, `${id} to be ${state}`);
  const waitEvent = (kind, id) => waitFor(() => db.prepare('SELECT 1 FROM events WHERE kind = ? AND agent = ?').get(kind, id), `${kind} for ${id}`);
  const submit = (tasks, extra = {}) => core.call('plan.submit', { delegator: d, plan: { tasks, ...extra } });
  const ids = (r) => Object.fromEntries(r.tasks.map(t => [t.task, t.id]));
  const report = async (id) => {
    await waitState(id, 'working');
    await core.call('report', { text: `done ${row(id).task}` }, as(id));
  };
  return { db, host, gh, clones, core, d, row, as, passGate, events, waitState, waitEvent, submit, ids, report };
}

const task = (name, extra = {}) => ({ name, brief: `# ${name}\nDo ${name}.`, paths: [`src/${name}/**`], vendor: 'claude', model: 'haiku-5-5', ...extra });
const mapTask = (name, map, extra = {}) => ({ name, paths: [`src/${name}/**`], vendor: 'claude', model: 'haiku-5-5', map, ...extra });
const letters = (n) => Array.from({ length: n }, (_, i) => `item-${i + 1}`);
const status = (db, id) => db.prepare('SELECT text FROM status WHERE identity = ?').get(id)?.text;
/** Reports, gates and merges a task's current agent. */
async function land(t, id) {
  await t.report(id);
  await t.passGate(id);
  await t.core.call('merge', { agent: id });
}

test('plan submit refuses bad map tasks, every problem at once, and creates nothing', async () => {
  const { db, core, d } = await setup();
  const refuse = async (tasks, ...res) => {
    const e = await core.call('plan.submit', { delegator: d, plan: { tasks } }).then(() => null, x => x);
    assert.ok(e, 'refused');
    for (const re of res) assert.match(e.message, re);
  };
  await refuse([mapTask('a', [])], /task a: "map" must be an object/);
  await refuse([mapTask('a', { script: 'x', brief: 'y' })], /"script" and "brief" exclude each other/);
  await refuse([mapTask('a', { batch: 3 })], /map needs "brief" .* or "script"/);
  await refuse([mapTask('a', { brief: 'Do it', items: ['x'], itemsFrom: ['ls'] })], /give "items" or "itemsFrom", not both/);
  await refuse([mapTask('a', { brief: 'Do it' })], /an item map needs "items" .* or "itemsFrom"/);
  await refuse([mapTask('a', { brief: 'Do it', items: [] })], /"items" must be a non-empty list/);
  await refuse([mapTask('a', { brief: 'Do it', items: ['x', 3] })], /"items" must be a list of non-empty strings/);
  await refuse([mapTask('a', { brief: 'Do it', itemsFrom: 'ls src' })], /"itemsFrom" must be a command as a list of strings/);
  await refuse([mapTask('a', { brief: 'Do it', items: ['x'], batch: 0 })], /"batch" must be a whole number from 1 to 100/);
  await refuse([mapTask('a', { script: 'x'.repeat(64 * 1024 + 1) })], /"script" is 65 KiB; at most 64 KiB/);
  await refuse([mapTask('a', { brief: 'Do it', items: ['x'], each: 1 })], /map: unknown field each/);
  await refuse([mapTask('a', { brief: 'Do it', items: ['x'] }, { testWriter: true })], /a map task can't have a "testWriter"/);
  await refuse([mapTask('a', { brief: 'Do it', items: letters(510) })], /510 items in batches of 10 make 51 batches; at most 50/);
  await refuse([mapTask('a', { brief: 'Do it', items: letters(2001), batch: 100 })], /at most 2000/);
  // Several problems in one plan come back together, beside the usual ones.
  await refuse([mapTask('a', { script: 'x', brief: 'y' }), mapTask('b', { brief: 'Do it', itemsFrom: [] }), task('c', { brief: '' })],
    /task a: map: "script" and "brief"/, /task b: map: "itemsFrom"/, /task c: "brief" is empty/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM agents').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM plans').get().n, 0);
});

test('batch size follows difficulty (easy 20, normal 10, hard 5); "batch" overrides', async () => {
  const t = await setup();
  const r = await t.submit([
    mapTask('e', { brief: 'Do it', items: letters(25) }, { difficulty: 'easy' }),
    mapTask('n', { brief: 'Do it', items: letters(25) }),
    mapTask('h', { brief: 'Do it', items: letters(12) }, { difficulty: 'hard' }),
    mapTask('b', { brief: 'Do it', items: letters(15), batch: 7 }, { difficulty: 'hard' }),
  ]);
  await Promise.all(r.tasks.map(({ id }) => t.waitEvent('map-started', id)));
  const shown = Object.fromEntries((await t.core.call('plan.show', { plan: r.plan })).tasks.map(x => [x.task, x.map]));
  assert.deepEqual(shown.e.batches.map(b => b.items), [20, 5]);
  assert.deepEqual(shown.n.batches.map(b => b.items), [10, 10, 5]);
  assert.deepEqual(shown.h.batches.map(b => b.items), [5, 5, 2]);
  assert.deepEqual(shown.b.batches.map(b => b.items), [7, 7, 1]);
  assert.deepEqual([shown.e.batch, shown.n.batch, shown.h.batch, shown.b.batch], [20, 10, 5, 7]);
  assert.deepEqual(shown.n.batches.map(b => b.task), ['n.1', 'n.2', 'n.3']);
});

test('an item map fans out into batch tasks with the map brief and their items; dependents wait for every batch to merge', async () => {
  const t = await setup();
  const { db, host, core, row, events } = t;
  const r = await t.submit([
    mapTask('mig', { brief: 'Port this file to ESM.', items: ['a.js', 'b.js', 'c.js'], batch: 2 }, { checks: [['npm', 'test']] }),
    task('after', { dependsOn: ['mig'] }),
  ], { title: 'Port' });
  const { mig, after } = t.ids(r);
  await t.waitEvent('map-started', mig);
  assert.equal(row(mig).state, 'waiting', 'the map task\'s own row never runs');
  assert.equal(row(after).state, 'waiting');
  const shown = (await core.call('plan.show', { plan: r.plan })).tasks.find(x => x.task === 'mig');
  assert.equal(shown.map.kind, 'items');
  assert.equal(shown.map.items, 3);
  const [b1, b2] = shown.map.batches.map(b => b.agent);
  await Promise.all([b1, b2].map(id => t.waitState(id, 'working')));
  assert.equal(row(b1).task, 'mig.1');
  assert.equal(row(b1).plan, r.plan);
  assert.equal(row(b1).state, 'working');
  assert.equal(row(b2).state, 'working');
  assert.equal(row(b1).title, 'mig: batch 1/2');
  const brief = host.inputs.find(x => x.includes('- a.js'));
  assert.match(brief, /Port this file to ESM\./);
  assert.match(brief, /## Items \(batch 1 of 2\)[\s\S]*- a\.js\n- b\.js/);
  assert.doesNotMatch(brief, /c\.js/);
  assert.match(brief, /change only src\/mig\/\*\*/, 'the map\'s paths');
  assert.match(brief, /npm test/, 'the map\'s checks');
  assert.match(events('map-started')[0], /3 items in 2 batches of up to 2/);
  assert.match(status(db, mig), /map: 0\/2 batches merged/);
  await land(t, b1);
  await waitFor(() => status(db, mig)?.startsWith('map: 1/2 batches merged'), 'map progress after the first merge');
  assert.equal(row(b1).state, 'merged');
  assert.equal(row(mig).state, 'waiting');
  assert.equal(row(after).state, 'waiting', 'one batch merged is not enough');
  assert.match(status(db, mig), /map: 1\/2 batches merged/);
  assert.equal(events('plan-done').length, 0);
  await land(t, b2);
  await t.waitState(after, 'working');
  assert.equal(row(mig).state, 'merged', 'every batch merged: the map task is done');
  assert.equal(row(after).state, 'working');
  assert.equal(row(after).start_from, null, 'from base');
  await land(t, after);
  await waitFor(() => events('plan-done')[0], 'plan completion');
  assert.match(events('plan-done')[0], /Port.*every task merged/);
});

test('a map task starts only after its dependencies merged; itemsFrom then lists its items on the start point', async () => {
  const t = await setup();
  const { db, host, core, row } = t;
  host.itemsOut = 'src/x.mjs\n\n  src/y.mjs  \n';
  const r = await t.submit([task('api'), mapTask('m', { brief: 'Touch it.', itemsFrom: ['git', 'ls-files', 'src/*.mjs'] }, { dependsOn: ['api'] })]);
  const { api, m } = t.ids(r);
  await t.report(api); await t.passGate(api);
  assert.equal(row(api).state, 'done', 'passed, not merged (auto-merge off)');
  assert.equal(row(m).state, 'waiting', 'a map task doesn\'t start from a cleared head');
  assert.equal(host.items.length, 0, 'itemsFrom runs when the task starts, not at submit');
  await core.call('merge', { agent: api });
  await t.waitEvent('map-started', m);
  assert.equal(host.items.length, 1);
  const [job] = host.items[0];
  assert.deepEqual(job.argv, ['git', 'ls-files', 'src/*.mjs']);
  assert.equal(job.url, 'https://github.com/gitgiant/demo.git');
  const shown = (await core.call('plan.show', { plan: r.plan })).tasks.find(x => x.task === 'm');
  assert.equal(shown.map.items, 2);
  assert.deepEqual(shown.map.itemsFrom, ['git', 'ls-files', 'src/*.mjs']);
  const [b] = shown.map.batches;
  assert.match(row(b.agent).brief, /- src\/x\.mjs\n- src\/y\.mjs/);
  assert.equal(shown.map.batches.length, 1);
  assert.match(status(db, m), /map: 0\/1/);
});

test('itemsFrom: a JSON array is taken as the items; no items completes the map at once', async () => {
  const t = await setup();
  const { host, core, row } = t;
  host.itemsOut = '["one", "two", {"id": 3}]';
  const r = await t.submit([mapTask('m', { brief: 'Each.', itemsFrom: ['./list'] })]);
  await t.waitEvent('map-started', t.ids(r).m);
  const shown = (await core.call('plan.show', { plan: r.plan })).tasks[0];
  assert.match(row(shown.map.batches[0].agent).brief, /- one\n- two\n- \{"id":3\}/);
  host.itemsOut = '\n';
  const r2 = await t.submit([mapTask('e', { brief: 'Each.', itemsFrom: ['./list'] }), task('next', { dependsOn: ['e'] })]);
  const { e, next } = t.ids(r2);
  await t.waitState(next, 'working');
  assert.equal(row(e).state, 'merged', 'nothing to do');
  assert.equal(row(next).state, 'working');
});

test('itemsFrom failing fails the map task: dependents are held; plan retry lists the items again', async () => {
  const t = await setup();
  const { host, core, row, events } = t;
  host.itemsOut = new Error('ls: no such file');
  const r = await t.submit([mapTask('m', { brief: 'Each.', itemsFrom: ['ls', 'nope'] }), task('next', { dependsOn: ['m'] })]);
  const { m, next } = t.ids(r);
  await t.waitEvent('dep-lost', m);
  assert.equal(row(m).state, 'failed');
  assert.match(events('failed').at(-1), /map task m\) failed: "itemsFrom" \(ls nope\) failed: ls: no such file/);
  assert.match(events('dep-lost')[0], /held until it is redone: next/);
  assert.equal(row(next).state, 'waiting');
  assert.match((await core.call('plan.show', { plan: r.plan })).tasks[0].map.error, /no such file/);
  host.itemsOut = 'a\n';
  const again = await core.call('plan.retry', { plan: r.plan, task: 'm' });
  await t.waitEvent('map-started', again.id);
  assert.equal(again.replaces, m);
  assert.equal(host.items.length, 2);
  const shown = (await core.call('plan.show', { plan: r.plan })).tasks[0];
  assert.equal(shown.agent, again.id);
  assert.equal(shown.map.batches.length, 1);
  assert.equal(shown.map.error, undefined);
});

test('a lost batch holds the map and its dependents; plan retry redoes that batch, and the map completes', async () => {
  const t = await setup();
  const { core, row, events } = t;
  const r = await t.submit([mapTask('m', { brief: 'Each.', items: ['x', 'y'], batch: 1 }), task('next', { dependsOn: ['m'] })]);
  const { m, next } = t.ids(r);
  await t.waitEvent('map-started', m);
  const [b1, b2] = (await core.call('plan.show', { plan: r.plan })).tasks[0].map.batches.map(b => b.agent);
  await t.waitState(b2, 'working');
  await core.call('kill', { agent: b2 });
  await t.waitEvent('dep-lost', b2);
  assert.match(events('dep-lost')[0], /batch m\.2 of map task m\) killed; the map waits for it, and so do next .*`hauptling plan retry p_\w+ m\.2`/);
  await land(t, b1);
  assert.equal(row(m).state, 'waiting');
  const again = await core.call('plan.retry', { plan: r.plan, task: 'm.2', model: 'sonnet-5-5' });
  assert.equal(again.replaces, b2);
  assert.equal(row(again.id).task, 'm.2');
  assert.equal(row(again.id).model, 'sonnet-5-5');
  assert.match(row(again.id).brief, /- y/);
  await land(t, again.id);
  await t.waitState(next, 'working');
  assert.equal(row(m).state, 'merged');
  assert.equal(row(next).state, 'working');
});
