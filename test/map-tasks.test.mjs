import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

/** Map tasks (PRD "Software Factory" part 5) on test/plans.test.mjs's fakes. Plans and stacking (PRD "Software Factory", part 2) on fakes like test/review.test.mjs's, with a head per clone. */
function fakeHost() {
  const calls = [];
  const inputs = [];
  const state = { heads: new Map(), n: 0, conflict: { rebase: false, merge: false }, diff: '' };
  const headOf = (dir) => { if (!state.heads.has(dir)) state.heads.set(dir, `${(++state.n).toString(16).padStart(4, '0')}aaaa`); return state.heads.get(dir); };
  return {
    calls, inputs, state, headOf, workRoot: '/hl/work',
    async run(user, argv, opts = {}) {
      calls.push([user, ...argv]);
      if (opts.input) inputs.push(opts.input);
      const dir = argv[0] === 'git' ? argv[2] : null;
      const g = dir ? argv.slice(3).filter((x, i, all) => x !== '-c' && all[i - 1] !== '-c') : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'rev-parse' && g[1]?.startsWith('origin/hl/')) return { stdout: `${headOf(`/hl/work/${g[1].slice('origin/hl/'.length)}`)}\n` };
      if (g?.[0] === 'rev-parse') return { stdout: `${headOf(dir)}\n` };
      if (g?.[0] === 'status') return { stdout: '' };
      if (g?.[0] === 'rev-list') return { stdout: '1\n' };
      if (g?.[0] === 'diff' && g[1] === '--name-only') return { stdout: state.diff };
      if (g?.[0] === 'rebase' && g[1] !== '--abort') {
        if (state.conflict.rebase) throw new Error('CONFLICT (content): src/x.mjs');
        state.heads.set(dir, `${(++state.n).toString(16).padStart(4, '0')}bbbb`);
      }
      if (g?.[0] === 'merge' && g[1] !== '--abort' && state.conflict.merge) throw new Error('CONFLICT (content): package.json');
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

function fakeGithub() {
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
    prView: async (s, n) => ({ state: merged.has(n) ? 'MERGED' : 'OPEN', headRefOid: 'x', statusCheckRollup: [] }),
    prComment: async () => {},
  };
}

const settle = () => new Promise(r => setTimeout(r, 30));

async function setup(settings = { automerge: false }) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub();
  const core = createCore({ db, host, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => false, models: () => loadModels(join(tmpdir(), 'none.json')), saveVendor: () => { throw new Error('tests never write models.json'); }, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 20, ...settings });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const as = (id) => core.authenticate(row(id).token, 'ADMIN');
  const runner = core.authenticate('RUN', 'ADMIN');
  const passAll = async () => {
    for (let job; (job = (await core.call('test.claim', { wait: 0 }, runner)).job);) {
      await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
    }
    await settle();
  };
  const events = (kind) => db.prepare('SELECT text FROM events WHERE kind = ? ORDER BY id').all(kind).map(e => e.text);
  const submit = async (tasks, extra = {}) => { const r = await core.call('plan.submit', { delegator: d, plan: { tasks, ...extra } }); await settle(); return r; };
  const ids = (r) => Object.fromEntries(r.tasks.map(t => [t.task, t.id]));
  const report = async (id) => { await core.call('report', { text: `done ${row(id).task}` }, as(id)); await settle(); };
  return { db, host, gh, core, d, row, as, passAll, events, submit, ids, report };
}

const task = (name, extra = {}) => ({ name, brief: `# ${name}\nDo ${name}.`, paths: [`src/${name}/**`], vendor: 'claude', model: 'haiku-5-5', ...extra });
const mapTask = (name, map, extra = {}) => ({ name, paths: [`src/${name}/**`], vendor: 'claude', model: 'haiku-5-5', map, ...extra });
const letters = (n) => Array.from({ length: n }, (_, i) => `item-${i + 1}`);
const status = (db, id) => db.prepare('SELECT text FROM status WHERE identity = ?').get(id)?.text;
/** Reports, gates and merges a task's current agent. */
async function land(t, id) { await t.report(id); await t.passAll(); await t.core.call('merge', { agent: id }); await settle(); }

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
  await settle();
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
  await settle();
  assert.equal(row(mig).state, 'waiting', 'the map task\'s own row never runs');
  assert.equal(row(after).state, 'waiting');
  const shown = (await core.call('plan.show', { plan: r.plan })).tasks.find(x => x.task === 'mig');
  assert.equal(shown.map.kind, 'items');
  assert.equal(shown.map.items, 3);
  const [b1, b2] = shown.map.batches.map(b => b.agent);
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
  assert.equal(row(b1).state, 'merged');
  assert.equal(row(mig).state, 'waiting');
  assert.equal(row(after).state, 'waiting', 'one batch merged is not enough');
  assert.match(status(db, mig), /map: 1\/2 batches merged/);
  assert.equal(events('plan-done').length, 0);
  await land(t, b2);
  assert.equal(row(mig).state, 'merged', 'every batch merged: the map task is done');
  assert.equal(row(after).state, 'working');
  assert.equal(row(after).start_from, null, 'from base');
  await land(t, after);
  assert.match(events('plan-done')[0], /Port.*every task merged/);
});

test('a map task starts only after its dependencies merged; itemsFrom then lists its items on the start point', async () => {
  const t = await setup();
  const { db, host, core, row } = t;
  host.itemsOut = 'src/x.mjs\n\n  src/y.mjs  \n';
  const r = await t.submit([task('api'), mapTask('m', { brief: 'Touch it.', itemsFrom: ['git', 'ls-files', 'src/*.mjs'] }, { dependsOn: ['api'] })]);
  const { api, m } = t.ids(r);
  await t.report(api); await t.passAll();
  assert.equal(row(api).state, 'done', 'passed, not merged (auto-merge off)');
  assert.equal(row(m).state, 'waiting', 'a map task doesn\'t start from a cleared head');
  assert.equal(host.items.length, 0, 'itemsFrom runs when the task starts, not at submit');
  await core.call('merge', { agent: api }); await settle();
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
  await settle();
  const shown = (await core.call('plan.show', { plan: r.plan })).tasks[0];
  assert.match(row(shown.map.batches[0].agent).brief, /- one\n- two\n- \{"id":3\}/);
  host.itemsOut = '\n';
  const r2 = await t.submit([mapTask('e', { brief: 'Each.', itemsFrom: ['./list'] }), task('next', { dependsOn: ['e'] })]);
  const { e, next } = t.ids(r2);
  await settle();
  assert.equal(row(e).state, 'merged', 'nothing to do');
  assert.equal(row(next).state, 'working');
});

test('itemsFrom failing fails the map task: dependents are held; plan retry lists the items again', async () => {
  const t = await setup();
  const { host, core, row, events } = t;
  host.itemsOut = new Error('ls: no such file');
  const r = await t.submit([mapTask('m', { brief: 'Each.', itemsFrom: ['ls', 'nope'] }), task('next', { dependsOn: ['m'] })]);
  const { m, next } = t.ids(r);
  await settle();
  assert.equal(row(m).state, 'failed');
  assert.match(events('failed').at(-1), /map task m\) failed: "itemsFrom" \(ls nope\) failed: ls: no such file/);
  assert.match(events('dep-lost')[0], /held until it is redone: next/);
  assert.equal(row(next).state, 'waiting');
  assert.match((await core.call('plan.show', { plan: r.plan })).tasks[0].map.error, /no such file/);
  host.itemsOut = 'a\n';
  const again = await core.call('plan.retry', { plan: r.plan, task: 'm' }); await settle();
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
  await settle();
  const [b1, b2] = (await core.call('plan.show', { plan: r.plan })).tasks[0].map.batches.map(b => b.agent);
  await core.call('kill', { agent: b2 }); await settle();
  assert.match(events('dep-lost')[0], /batch m\.2 of map task m\) killed; the map waits for it, and so do next .*`hauptling plan retry p_\w+ m\.2`/);
  await land(t, b1);
  assert.equal(row(m).state, 'waiting');
  const again = await core.call('plan.retry', { plan: r.plan, task: 'm.2', model: 'sonnet-5-5' }); await settle();
  assert.equal(again.replaces, b2);
  assert.equal(row(again.id).task, 'm.2');
  assert.equal(row(again.id).model, 'sonnet-5-5');
  assert.match(row(again.id).brief, /- y/);
  await land(t, again.id);
  assert.equal(row(m).state, 'merged');
  assert.equal(row(next).state, 'working');
});

test('a script map is stored and waits with a clear message; it never crashes the plan', async () => {
  const t = await setup();
  const { db, core, row, events } = t;
  const script = 'export default async function (flow) { return flow; }';
  const r = await t.submit([mapTask('s', { script }), task('next', { dependsOn: ['s'] }), task('free')]);
  const { s, next, free } = t.ids(r);
  await settle();
  assert.equal(row(s).state, 'waiting');
  assert.match(status(db, s), /script map; script maps are stored but not run yet/);
  assert.match(events('map-waiting')[0], /is a script map/);
  assert.equal(row(next).state, 'waiting');
  assert.equal(row(free).state, 'working');
  const shown = (await core.call('plan.show', { plan: r.plan })).tasks.find(x => x.task === 's');
  assert.deepEqual(shown.map, { kind: 'script', batches: [] });
  assert.equal(JSON.parse(db.prepare('SELECT tasks FROM plans').get().tasks)[0].map.script, script, 'stored with the plan');
});
