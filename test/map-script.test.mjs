import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import * as A from '../src/agents.mjs';

/**
 * Script maps (PRD "Software Factory" part 5): the map task's own row runs its script as a Flow in a container of its
 * own. Fakes like test/map-tasks.test.mjs's; the host's map jobs end when a test says so (`finish`), leaving the
 * flow's files (state.json, digest.txt, ledger.jsonl) where the broker reads them.
 */
function fakeHost() {
  const calls = [];
  const inputs = [];
  const files = new Map();
  const waits = new Map();
  const state = { heads: new Map(), n: 0, ahead: 1, mapState: new Map() };
  const headOf = (dir) => { if (!state.heads.has(dir)) state.heads.set(dir, `${(++state.n).toString(16).padStart(4, '0')}aaaa`); return state.heads.get(dir); };
  const host = {
    calls, inputs, files, state, workRoot: '/hl/work', mapJobs: [],
    async run(user, argv, opts = {}) {
      calls.push([user, ...argv]);
      if (opts.input) inputs.push({ argv, input: opts.input });
      const dir = argv[0] === 'git' ? argv[2] : null;
      const g = dir ? argv.slice(3).filter((x, i, all) => x !== '-c' && all[i - 1] !== '-c') : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'rev-parse') return { stdout: `${headOf(dir)}\n` };
      if (g?.[0] === 'status') return { stdout: '' };
      if (g?.[0] === 'rev-list') return { stdout: `${state.ahead}\n` };
      if (g?.[0] === 'diff' && g[1] === '--name-only') return { stdout: '' };
      if (argv[0] === 'cat') { if (files.has(argv[1])) return { stdout: files.get(argv[1]) }; throw new Error('no file'); }
      if (argv[0] === 'rm' && argv[1] === '-rf') for (const k of [...files.keys()]) if (k.startsWith(`${argv[2]}/`)) files.delete(k);
      return { stdout: '' };
    },
    async startWorker({ slot, id, dir, argv, env }) { calls.push(['tmux', slot, id, dir, argv, env]); },
    async tmuxType() {},
    async stopWorker(slot, id) { calls.push(['kill', id]); },
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
    attachArgv: () => [],
    async hostGit() { return 'main'; },
    async runItemsJob() { return 'i1\ni2\n'; },
    async startMapJob(job) {
      host.mapJobs.push(job);
      let resolve, reject;
      const p = new Promise((y, n) => { resolve = y; reject = n; });
      waits.set(job.id, { p, resolve, reject });
      state.mapState.set(job.id, 'running');
    },
    /** The broker process before a restart is gone: what it waited on never ends for it. */
    forget() { for (const id of waits.keys()) { let resolve, reject; const p = new Promise((y, n) => { resolve = y; reject = n; }); waits.set(id, { p, resolve, reject }); } },
    async waitMapJob(id) { const w = waits.get(id); if (!w) throw new Error('No such container'); return w.p; },
    async mapJobState(id) { return state.mapState.get(id) || 'missing'; },
    /** The running map job of `id` ends: its flow leaves these counts, unfinished items and digest. */
    finish(id, { flow = 'finished', ok = 5, failed = 0, look = 0, pending = 0, unfinished = [], digest, code = 0 } = {}) {
      const job = host.mapJobs.findLast(j => j.id === id);
      const dir = `${job.dir}/.hauptling/flows/map`;
      const total = ok + failed + look + pending;
      files.set(`${dir}/state.json`, JSON.stringify({ id: 'map', state: flow, total, ok, failed, look, pending, done: total - pending }));
      files.set(`${dir}/digest.txt`, `${digest || `Flow map ${flow} in 3 s: ${total} items: ${ok} ok, ${failed} failed.`}\n`);
      files.set(`${dir}/ledger.jsonl`, [
        ...Array.from({ length: ok }, (_, i) => JSON.stringify({ key: `map1/ok-${i}`, status: 'ok', attempts: 1 })),
        ...unfinished.map(([item, status, error]) => JSON.stringify({ key: `map1/${item}`, status, attempts: 1, error })),
      ].join('\n'));
      state.mapState.set(id, 'exited');
      waits.get(id).resolve(code);
    },
  };
  return host;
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
const makeCore = (db, host, gh) => createCore({ db, host, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => false, models: () => loadModels(join(tmpdir(), 'none.json')), saveVendor: () => { throw new Error('tests never write models.json'); }, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });

async function setup() {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub();
  const core = makeCore(db, host, gh);
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 20, automerge: false });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const runner = core.authenticate('RUN', 'ADMIN');
  const passAll = async () => {
    for (let job; (job = (await core.call('test.claim', { wait: 0 }, runner)).job);) {
      await core.call('test.report', { id: job.id, report: { sha: job.sha, status: 'pass', passed: 1, failed: 0, skipped: 0, failures: [], duration_s: 1 } }, runner);
    }
    await settle();
  };
  const events = (kind) => db.prepare('SELECT text FROM events WHERE kind = ? ORDER BY id').all(kind).map(e => e.text);
  const submit = async (tasks) => { const r = await core.call('plan.submit', { delegator: d, plan: { tasks } }); await settle(); return r; };
  const ids = (r) => Object.fromEntries(r.tasks.map(t => [t.task, t.id]));
  const shown = async (plan, task) => (await core.call('plan.show', { plan })).tasks.find(x => x.task === task);
  const finish = async (id, result) => { host.finish(id, result); await settle(); };
  return { db, host, gh, core, d, row, passAll, events, submit, ids, shown, finish };
}

const SCRIPT = 'export default async function ({ map, sh, items }) { await map(items, async (f) => sh(["touch", f])); }';
const task = (name, extra = {}) => ({ name, brief: `# ${name}\nDo ${name}.`, paths: [`src/${name}/**`], vendor: 'claude', model: 'haiku-5-5', ...extra });
const scriptTask = (name, map = {}, extra = {}) => ({ name, paths: [`src/${name}/**`], vendor: 'claude', model: 'haiku-5-5', map: { script: SCRIPT, ...map }, ...extra });
const status = (db, id) => db.prepare('SELECT text FROM status WHERE identity = ?').get(id)?.text;
const argvOf = (job) => job.argv.join(' ');

test('a clean sample goes straight on to the full run; its changes are reported, gated and merged; dependents follow', async () => {
  const t = await setup();
  const { db, host, gh, core, row, events } = t;
  const items = ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js', 'g.js'];
  const r = await t.submit([scriptTask('m', { items }), task('next', { dependsOn: ['m'] })]);
  const { m, next } = t.ids(r);
  assert.equal(row(m).state, 'working', 'the map task\'s own row runs: it takes a slot like a worker');
  assert.ok(row(m).slot);
  assert.equal(host.calls.filter(c => c[0] === 'tmux').length, 0, 'no CLI');
  assert.equal(host.mapJobs.length, 1);
  const [sample] = host.mapJobs;
  assert.equal(sample.dir, `/hl/work/${m}`);
  assert.equal(argvOf(sample), 'hauptling flow exec map .hauptling/map/script.mjs --sample 5 --items .hauptling/map/items.json');
  assert.ok(host.calls.some(c => c[1] === 'git' && c[2] === 'clone'), 'a clone of its own');
  assert.ok(host.calls.some(c => c[1] === 'git' && c.includes('checkout') && c.includes(row(m).branch)), 'on a branch of its own');
  assert.equal(host.inputs.find(x => x.argv.join(' ').includes('script.mjs')).input, SCRIPT, 'the script is written into the clone');
  assert.match(host.inputs.find(x => x.argv.join(' ').includes('script.mjs')).argv.join(' '), /\.git\/info\/exclude/, '.hauptling/ kept out of git');
  assert.deepEqual(JSON.parse(host.inputs.find(x => x.argv.join(' ').includes('items.json')).input), items);
  assert.match(status(db, m), /a sample of 5 items/);
  assert.equal((await t.shown(r.plan, 'm')).map.state, 'sample');
  assert.match(events('map-started')[0], /a script map over 7 items.*sample of 5/);

  await t.finish(m, { ok: 5 });
  assert.equal(host.mapJobs.length, 2, 'clean sample: the full run starts at once');
  assert.equal(argvOf(host.mapJobs[1]), 'hauptling flow exec map .hauptling/map/script.mjs --items .hauptling/map/items.json');
  assert.equal(row(m).state, 'working');
  assert.equal(events('map-sample').length, 0);
  assert.match(status(db, m), /the full run over 7 items/);

  await t.finish(m, { ok: 7 });
  const a = row(m);
  assert.equal(a.report_status, 'done');
  assert.match(a.report, /^Script map m: Flow map finished in 3 s: 7 items: 7 ok, 0 failed\./);
  assert.equal(A.shown(a), 'parked', 'reported with its container gone: it holds no slot');
  assert.ok(host.calls.some(c => c[1] === 'git' && c.includes('push')), 'pushed the normal way');
  assert.match(events('report')[0], /Script map m/);
  assert.match(status(db, m), /done: script map \(7 ok, 0 failed\)/);
  const map = (await t.shown(r.plan, 'm')).map;
  assert.equal(map.state, 'reported');
  assert.deepEqual(map.counts, { total: 7, ok: 7, failed: 0, look: 0, pending: 0 });
  assert.match(map.digest, /7 ok/);
  assert.equal(map.ledger, `/hl/maps/${m}/ledger.jsonl`, 'the ledger is kept with the task');
  assert.ok(host.calls.some(c => c.includes('sh') && c.includes(`/hl/work/${m}/.hauptling/flows/map`) && c.includes(`/hl/maps/${m}`)));
  assert.equal(row(next).state, 'waiting');

  await t.passAll();
  await core.call('merge', { agent: m }); await settle();
  assert.ok(gh.log.some(x => x[0] === 'create'), 'a PR');
  assert.equal(row(m).state, 'merged');
  assert.equal(row(next).state, 'working', 'dependents start once it merged');
});

test('a sample that isn\'t clean sends the digest and waits without a slot; a resubmitted script runs a fresh sample', async () => {
  const t = await setup();
  const { db, host, core, row, events } = t;
  const r = await t.submit([scriptTask('m', { itemsFrom: ['git', 'ls-files'] }), task('next', { dependsOn: ['m'] })]);
  const { m, next } = t.ids(r);
  assert.equal(argvOf(host.mapJobs[0]), 'hauptling flow exec map .hauptling/map/script.mjs --sample 5 --items .hauptling/map/items.json');
  assert.deepEqual(JSON.parse(host.inputs.find(x => x.argv.join(' ').includes('items.json')).input), ['i1', 'i2'], 'itemsFrom listed the items');
  await assert.rejects(core.call('plan.mapScript', { plan: r.plan, task: 'm', script: SCRIPT }), /in its sample run: a script is replaced only/);

  await t.finish(m, { ok: 3, failed: 1, look: 1, unfinished: [['x.js', 'failed', 'touch: x.js: denied'], ['y.js', 'look', 'unsure']], digest: 'Flow map finished in 2 s: 5 items: 3 ok, 1 failed, 1 need a look.\n  1× failed: touch: <item>: denied (e.g. x.js)' });
  assert.equal(host.mapJobs.length, 1, 'no full run');
  assert.equal(row(m).state, 'waiting', 'it gives up its slot');
  assert.ok(host.calls.some(c => c[0] === 'kill' && c[1] === m), 'its container goes');
  const [ev] = events('map-sample');
  assert.match(ev, /its sample run on 5 items didn't come out clean, so the full run waits/);
  assert.match(ev, new RegExp(`hauptling plan map-script ${r.plan} m FILE`));
  assert.match(ev, /1× failed: touch: <item>: denied/, 'the digest');
  assert.match(status(db, m), /sample didn't come out clean \(3 ok, 1 failed, 1 need a look\)/);
  const map = (await t.shown(r.plan, 'm')).map;
  assert.equal(map.state, 'sample-failed');
  assert.match(map.digest, /3 ok, 1 failed/);
  assert.equal(row(next).state, 'waiting');

  await assert.rejects(core.call('plan.mapScript', { plan: r.plan, task: 'm', script: '' }), /"script" must be JS source/);
  await assert.rejects(core.call('plan.mapScript', { plan: r.plan, task: 'next', script: SCRIPT }), /next is not a script map/);
  const fixed = `${SCRIPT} // fixed`;
  const res = await core.call('plan.mapScript', { plan: r.plan, task: 'm', script: fixed }); await settle();
  assert.equal(res.version, 2);
  assert.equal(JSON.parse(db.prepare('SELECT tasks FROM plans').get().tasks)[0].map.script, fixed, 'the plan keeps the new script');
  assert.equal(row(m).state, 'working', 'the same task runs again');
  assert.equal(host.mapJobs.length, 2);
  assert.match(argvOf(host.mapJobs[1]), /--sample 5/, 'a fresh sample');
  assert.equal(host.inputs.filter(x => x.argv.join(' ').includes('script.mjs')).at(-1).input, fixed);
  assert.equal(host.calls.filter(c => c[1] === 'rm' && c[3] === `/hl/work/${m}`).length, 2, 'a fresh clone each time');
  assert.equal((await t.shown(r.plan, 'm')).map.version, 2);

  await t.finish(m, { ok: 2 });
  assert.equal(host.mapJobs.length, 3, 'clean now: the full run');
  await t.finish(m, { ok: 2 });
  assert.equal(row(m).report_status, 'done');
});

test('no commits: the script map just completes, which counts as merged for its dependents', async () => {
  const t = await setup();
  const { db, host, row, events } = t;
  host.state.ahead = 0;
  const r = await t.submit([scriptTask('m'), task('next', { dependsOn: ['m'] })]);
  const { m, next } = t.ids(r);
  assert.equal(argvOf(host.mapJobs[0]), 'hauptling flow exec map .hauptling/map/script.mjs --sample 5', 'no items: the script lists its own');
  await t.finish(m, { ok: 1 });
  await t.finish(m, { ok: 1 });
  assert.equal(row(m).state, 'merged');
  assert.equal(row(m).gate, 'none');
  assert.match(status(db, m), /merged: script map, no changes/);
  assert.ok(host.calls.some(c => c[1] === 'rm' && c[3] === `/hl/work/${m}`), 'its clone goes');
  assert.equal(row(next).state, 'working');
  assert.equal(events('report').length, 1);
});

test('a full run with leftovers reports partial with them as followups; nothing merges', async () => {
  const t = await setup();
  const { host, gh, row } = t;
  const r = await t.submit([scriptTask('m', { items: ['p', 'q', 'r'] }), task('next', { dependsOn: ['m'] })]);
  const { m, next } = t.ids(r);
  await t.finish(m, { ok: 3 });
  const unfinished = Array.from({ length: 12 }, (_, i) => [`bad-${i}`, i ? 'failed' : 'look', i ? 'exit 1' : 'unsure']);
  await t.finish(m, { ok: 20, failed: 11, look: 1, unfinished });
  const a = row(m);
  assert.equal(a.report_status, 'partial');
  const followups = JSON.parse(a.followups);
  assert.equal(followups.length, 10);
  assert.equal(followups[0], 'needs a look: bad-0 (unsure)');
  assert.equal(followups[1], 'failed: bad-1 (exit 1)');
  assert.equal(followups.at(-1), `… and 3 more unfinished items: /hl/maps/${m}/ledger.jsonl`);
  assert.equal(a.state, 'handed-off', 'its leftovers went to a follow-up (test/map-leftovers.test.mjs)');
  await settle();
  assert.ok(gh.log.some(x => x[0] === 'create'), 'partial: a PR is opened');
  assert.equal(row(next).state, 'waiting');

  // A script that threw: partial, and the first followup says why.
  host.state.ahead = 1;
  const r2 = await t.submit([scriptTask('c')]);
  const { c } = t.ids(r2);
  await t.finish(c, { ok: 5 });
  await t.finish(c, { flow: 'crashed', ok: 5, pending: 2, digest: 'Flow map crashed in 1 s (the script threw: boom): 7 items: 5 ok, 0 failed, 2 not attempted.' });
  assert.equal(row(c).report_status, 'partial');
  assert.deepEqual(JSON.parse(row(c).followups), ['Flow map crashed in 1 s (the script threw: boom): 7 items: 5 ok, 0 failed, 2 not attempted.', '2 items not attempted']);
});

test('a broker restart waits again for a running script map, or starts its run again when the container is gone', async () => {
  const t = await setup();
  const { db, host, gh, row } = t;
  const r = await t.submit([scriptTask('m'), scriptTask('n')]);
  const { m, n } = t.ids(r);
  await t.finish(n, { ok: 5 }); // n is in its full run
  // A new broker process: m's sample container still runs; n's full-run container is gone.
  host.state.mapState.set(n, 'missing');
  host.forget();
  const core2 = makeCore(db, host, gh);
  const out = await core2.recover();
  assert.deepEqual(out.maps.sort(), [m, n].sort());
  assert.equal(host.mapJobs.length, 4, 'n\'s full run started again (its ledger in the clone is kept)');
  assert.doesNotMatch(argvOf(host.mapJobs[3]), /--sample/);
  assert.equal(host.mapJobs[3].id, n);
  host.finish(m, { ok: 5 }); await settle();
  assert.equal(host.mapJobs.length, 5, 'm\'s sample, adopted, went on to its full run');
  assert.equal(host.mapJobs[4].id, m);
  host.finish(n, { ok: 9 }); await settle();
  assert.equal(row(n).report_status, 'done');
});

test('a script map\'s row refuses pause and restart; kill ends its run; the watcher leaves it alone', async () => {
  const t = await setup();
  const { host, core, row } = t;
  const r = await t.submit([scriptTask('m')]);
  const { m } = t.ids(r);
  await assert.rejects(core.call('pause', { agent: m }), /script map m \(no CLI\): it can't be paused/);
  await assert.rejects(core.call('restart', { agent: m }), /can't be restarted.*plan retry/);
  host.tmuxAlive = async () => false;
  await core.watch(Date.now() + 3600e3);
  assert.equal(row(m).state, 'working', 'no CLI to watch: not exited or failed');
  await core.call('kill', { agent: m }); await settle();
  assert.equal(row(m).state, 'killed');
  host.finish(m, { ok: 5, code: 137 }); await settle();
  assert.equal(host.mapJobs.length, 1, 'a killed map doesn\'t go on');
  const again = await core.call('plan.retry', { plan: r.plan, task: 'm' }); await settle();
  assert.equal(row(again.id).state, 'working');
  assert.equal(host.mapJobs.length, 2);
  assert.match(argvOf(host.mapJobs[1]), /--sample 5/);
});
