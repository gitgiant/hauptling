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
 * Map tasks' leftovers (PRD "Software Factory" part 5): a partial script map or batch hands what it left to one
 * follow-up worker (the rules engine), which is spawned again once when lost; dependents get the map's digest path.
 * Fakes as in test/map-script.test.mjs.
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
    prClose: async (s, n, comment) => { log.push(['close', n, comment]); },
  };
}

const settle = () => new Promise(r => setTimeout(r, 30));
const makeCore = (db, host, gh) => createCore({ db, host, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => false, models: () => loadModels(join(tmpdir(), 'none.json')), saveVendor: () => { throw new Error('tests never write models.json'); }, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });

async function setup({ rules = true } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub();
  const core = makeCore(db, host, gh);
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 20, automerge: false, rules });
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
  const as = (id) => core.authenticate(row(id).token, 'ADMIN');
  const report = async (id, extra = {}) => { await core.call('report', { text: `did ${row(id).task}`, ...extra }, as(id)); await settle(); };
  const current = (plan, name) => db.prepare("SELECT * FROM agents WHERE plan = ? AND task = ? AND role = 'impl' ORDER BY created_at DESC, rowid DESC").all(plan, name);
  const ev = (kind) => db.prepare('SELECT * FROM events WHERE kind = ? ORDER BY id').all(kind);
  return { db, host, gh, core, d, row, passAll, events, submit, ids, shown, finish, as, report, current, ev };
}

const SCRIPT = 'export default async function ({ map, sh, items }) { await map(items, async (f) => sh(["touch", f])); }';
const task = (name, extra = {}) => ({ name, brief: `# ${name}\nDo ${name}.`, paths: [`src/${name}/**`], vendor: 'claude', model: 'haiku-5-5', ...extra });
const scriptTask = (name, map = {}, extra = {}) => ({ name, paths: [`src/${name}/**`], vendor: 'claude', model: 'haiku-5-5', map: { script: SCRIPT, ...map }, ...extra });
const status = (db, id) => db.prepare('SELECT text FROM status WHERE identity = ?').get(id)?.text;

const mapTask = (name, map, extra = {}) => ({ name, paths: [`src/${name}/**`], vendor: 'claude', model: 'haiku-5-5', map, ...extra });
const unfinished = [['bad-0', 'look', 'unsure'], ['bad-1', 'failed', 'exit 1']];
/** A script map `m` (dependent `next`) whose full run leaves two items unfinished. */
async function partialScriptMap(t) {
  const r = await t.submit([scriptTask('m', { items: ['p', 'q', 'r', 'bad-0', 'bad-1'] }), task('next', { dependsOn: ['m'] })]);
  const { m, next } = t.ids(r);
  await t.finish(m, { ok: 3, failed: 1, look: 1, unfinished }); // the sample: not clean
  await t.core.call('plan.mapScript', { plan: r.plan, task: 'm', script: `${SCRIPT} //2` }); await settle();
  await t.finish(m, { ok: 5 }); // a clean sample
  await t.finish(m, { ok: 3, failed: 1, look: 1, unfinished, digest: 'Flow map finished in 2 s: 5 items: 3 ok, 1 failed, 1 need a look.\n  1× failed: exit 1 (e.g. bad-1)' });
  await settle();
  return { r, m, next };
}

test('a partial script map hands its leftovers to exactly one follow-up on its branch; the delegator isn\'t woken', async () => {
  const t = await setup();
  const { db, gh, row } = t;
  const { r, m, next } = await partialScriptMap(t);
  const agents = t.current(r.plan, 'm');
  assert.equal(agents.length, 2, 'exactly one follow-up');
  const f = agents[0];
  assert.notEqual(f.id, m);
  assert.equal(f.start_from, row(m).branch, 'it goes on from the map\'s branch');
  assert.equal(row(m).state, 'handed-off');
  assert.match(f.title, /m: leftovers/);
  assert.match(f.brief, /# Leftovers of script map m/);
  assert.match(f.brief, /3 ok, 1 failed, 1 need a look/);
  assert.match(f.brief, /1× failed: exit 1 \(e\.g\. bad-1\)/, 'the digest');
  assert.match(f.brief, /- needs a look: bad-0 \(unsure\)\n- failed: bad-1 \(exit 1\)/, 'the items listed');
  assert.match(f.brief, /\.hauptling\/maps\/m\/ \(script\.mjs, items\.json, ledger\.jsonl, digest\.txt/);
  const [rep] = t.ev('report').filter(e => e.agent === m);
  assert.equal(rep.quiet, 1, 'the partial report wakes nobody');
  assert.match(rep.text, /→ a follow-up takes the leftovers \(rules\)$/);
  const [left] = t.ev('map-leftovers');
  assert.equal(left.agent, f.id);
  assert.equal(left.quiet, 1);
  assert.ok(gh.log.some(x => x[0] === 'close' && /leftovers went to/.test(x[2])), 'the partial PR is closed');
  assert.equal(row(next).state, 'waiting');
  // plan show keeps the map's digest and counts while the follow-up works.
  const shown = await t.shown(r.plan, 'm');
  assert.equal(shown.agent, f.id);
  assert.equal(shown.map.state, 'reported');
  assert.deepEqual(shown.map.counts, { total: 5, ok: 3, failed: 1, look: 1, pending: 0 });
  // The follow-up's clone gets the map's files.
  await settle();
  const put = (path) => t.host.inputs.filter(x => x.argv.join(' ').includes(path)).at(-1)?.input;
  assert.match(put(`/hl/work/${f.id}/.hauptling/maps/m/digest.txt`) || '', /1× failed: exit 1/);
  assert.match(put(`/hl/work/${f.id}/.hauptling/maps/m/script.mjs`) || '', /\/\/2$/);
  assert.deepEqual(JSON.parse(put(`/hl/work/${f.id}/.hauptling/maps/m/items.json`)), ['p', 'q', 'r', 'bad-0', 'bad-1']);
  assert.ok(t.host.calls.some(c => c[1] === 'cp' && c[2] === `/hl/maps/${m}/ledger.jsonl` && c[3] === `/hl/work/${f.id}/.hauptling/maps/m/ledger.jsonl`));

  // It reports done: gated and merged like any task, and the dependent starts, with the map's digest path in its brief.
  await t.report(f.id);
  assert.equal(t.current(r.plan, 'm').length, 2, 'a done follow-up spawns nothing');
  await t.passAll();
  await t.core.call('merge', { agent: f.id }); await settle();
  assert.equal(row(f.id).state, 'merged');
  assert.equal(row(next).state, 'working');
  const brief = put(`/hl/work/${next}/.hauptling/brief.md`);
  assert.match(brief, /- m \([\w-]+, [^)]+\): did m\n  A map task: its digest is \.hauptling\/maps\/m\/digest\.txt \(its ledger: \.hauptling\/maps\/m\/ledger\.jsonl\)\./);
  assert.match(put(`/hl/work/${next}/.hauptling/maps/m/digest.txt`) || '', /1× failed: exit 1/);
  assert.equal(put(`/hl/work/${next}/.hauptling/maps/m/script.mjs`), undefined, 'a dependent gets the digest, not the script');
});

test('with the rules off, a partial script map wakes its delegator and spawns nothing', async () => {
  const t = await setup({ rules: false });
  const { r, m } = await partialScriptMap(t);
  assert.equal(t.current(r.plan, 'm').length, 1);
  assert.equal(A.shown(t.row(m)), 'parked');
  assert.equal(t.ev('report').find(e => e.agent === m).quiet, 0);
});

test('a batch that reports partial hands its items to one follow-up; the map merges once it lands', async () => {
  const t = await setup();
  const { core, row } = t;
  const r = await t.submit([mapTask('m', { brief: 'Fix each.', items: ['x', 'y', 'z'], batch: 2 }), task('next', { dependsOn: ['m'] })]);
  const { m, next } = t.ids(r);
  const [b1, b2] = (await core.call('plan.show', { plan: r.plan })).tasks[0].map.batches.map(b => b.agent);
  await t.report(b1, { status: 'partial', text: 'did x, y is beyond me', followups: ['y: the parser rejects it'] });
  const agents = t.current(r.plan, 'm.1');
  assert.equal(agents.length, 2, 'exactly one follow-up');
  const f = agents[0];
  assert.equal(f.start_from, row(b1).branch);
  assert.equal(row(b1).state, 'handed-off');
  assert.match(f.brief, /# Leftovers of m\.1 \(map task m, plan p_\w+\)/);
  assert.match(f.brief, /reported partial work: did x, y is beyond me/);
  assert.match(f.brief, /- y: the parser rejects it/);
  assert.match(f.brief, /## The batch's brief\n\nFix each\.\n\n## Items \(batch 1 of 2\)[\s\S]*- x\n- y/);
  // A follow-up that reports partial again is its delegator's to handle.
  await t.report(f.id, { status: 'partial', text: 'still stuck on y' });
  assert.equal(t.current(r.plan, 'm.1').length, 2);
  assert.equal(t.ev('report').at(-1).quiet, 0);
  // Both land: the map merges and its dependent starts, with the map's digest in its clone.
  for (const id of [f.id, b2]) {
    if (row(id).report_status !== 'done') { db_set(t, id); await t.report(id); }
    await t.passAll();
    await core.call('merge', { agent: id }); await settle();
  }
  assert.equal(row(m).state, 'merged');
  assert.equal(row(next).state, 'working');
  const digest = t.host.inputs.filter(x => x.argv.join(' ').includes(`/hl/work/${next}/.hauptling/maps/m/digest.txt`)).at(-1).input;
  assert.match(digest, /^Map task m \(plan p_\w+\): 3 items in 2 batches of up to 2\.\n- m\.1 \(2 items; [\w-]+, merged\): did m\.1\n- m\.2 \(1 items; [\w-]+, merged\): did m\.2/);
});
/** Puts a reported agent back to work so it can report again (as a reply would). */
function db_set(t, id) { t.db.prepare("UPDATE agents SET state = 'working' WHERE id = ?").run(id); }

test('a lost follow-up is spawned again once; lost twice, the delegator hears; plan retry spawns it again', async () => {
  const t = await setup();
  const { core, row } = t;
  const { r, m } = await partialScriptMap(t);
  const f1 = t.current(r.plan, 'm')[0];
  await core.call('kill', { agent: f1.id }); await settle();
  const f2 = t.current(r.plan, 'm')[0];
  assert.notEqual(f2.id, f1.id, 'spawned again');
  assert.equal(f2.brief, f1.brief);
  assert.equal(f2.start_from, row(m).branch);
  assert.equal(t.ev('dep-lost').length, 0, 'no [dep-lost] for a follow-up');
  const k1 = t.ev('killed').find(e => e.agent === f1.id);
  assert.equal(k1.quiet, 1);
  assert.match(k1.text, /→ a follow-up takes the leftovers \(rules\)$/);
  assert.equal(t.ev('map-leftovers').length, 2);

  await core.call('kill', { agent: f2.id }); await settle();
  assert.equal(t.current(r.plan, 'm')[0].id, f2.id, 'no third one');
  const k2 = t.ev('killed').find(e => e.agent === f2.id);
  assert.equal(k2.quiet, 0, 'lost twice: it wakes the delegator');
  assert.match(k2.text, new RegExp(`the follow-up for the leftovers of m, lost twice: \`hauptling plan retry ${r.plan} m\` spawns it again`));

  const again = await core.call('plan.retry', { plan: r.plan, task: 'm', model: 'sonnet-5-5' }); await settle();
  assert.equal(again.replaces, f2.id);
  const f3 = row(again.id);
  assert.equal(f3.brief, f1.brief);
  assert.equal(f3.start_from, row(m).branch);
  assert.equal(f3.model, 'sonnet-5-5');
  assert.equal(row(m).state, 'handed-off', 'the map row stays handed off: retry doesn\'t rerun the script');
});

test('dashboard: a map task\'s progress in one line and the detail block (digest, counts, ledger, batches)', async () => {
  const { mapLine, mapShort, mapBlock, countsText } = await import('../web/dashboard/maps.js');
  assert.equal(countsText({ ok: 9, failed: 1, look: 0, pending: 2 }), '9 ok, 1 failed, 2 not attempted');
  const items = { kind: 'items', items: 5, batch: 2, batches: [{ task: 'm.1', agent: 'a1', state: 'merged', items: 2 }, { task: 'm.2', agent: 'a2', state: 'killed', items: 2 }, { task: 'm.3', agent: 'a3', state: 'working', items: 1, followup: true }] };
  assert.equal(mapLine(items), 'item map · 1/3 batches merged · 1 lost · 1 on leftovers · 5 items');
  assert.equal(mapShort(items), '1/3 batches');
  assert.equal(mapLine({ kind: 'items', items: null, itemsFrom: ['git', 'ls-files'], batches: [] }), 'item map · items from `git ls-files` · not fanned out');
  const script = { kind: 'script', state: 'reported', counts: { total: 12, ok: 9, failed: 2, look: 1, pending: 0 }, digest: 'Flow map finished', ledger: '/hl/maps/x/ledger.jsonl', batches: [], followup: { agent: 'f', state: 'working' } };
  assert.equal(mapLine(script), 'script map · reported · 9 ok, 2 failed, 1 need a look · leftovers: working');
  assert.equal(mapShort(script), '9/12 ok');
  assert.equal(mapLine(null), '');
  // A minimal `h`: { tag, attrs, kids } trees.
  const h = (tag, attrs = {}, ...kids) => ({ tag, attrs, kids: kids.flat().filter(k => k != null) });
  const text = (n) => (typeof n === 'string' ? n : [n.attrs?.text || '', ...(n.kids || []).map(text)].join(''));
  const picked = [];
  const box = mapBlock(h, { task: 'm', batchTask: 'm.3', isFollowup: true, ...items }, { select: (id) => picked.push(id) });
  assert.match(text(box), /Map task m: item map · 1\/3 batches merged.*this agent finishes m\.3's leftovers/);
  const buttons = box.kids.find(k => k.attrs?.class === 'mapbatches').kids;
  assert.deepEqual(buttons.map(b => b.kids[0]), ['m.1 merged', 'm.2 killed', 'm.3+ working']);
  buttons[1].attrs.onclick();
  assert.deepEqual(picked, ['a2']);
  const sbox = mapBlock(h, { task: 's', ...script });
  assert.match(text(sbox), /Digest.*Flow map finished.*Ledger: \/hl\/maps\/x\/ledger\.jsonl/);
  assert.equal(mapBlock(h, null), null);
});

test('the board\'s map field: a map task\'s agents carry its progress; others none', async () => {
  const t = await setup();
  const r = await t.submit([mapTask('m', { brief: 'Each.', items: ['x', 'y', 'z'], batch: 2 }), task('solo')]);
  const { m, solo } = t.ids(r);
  const [b1] = (await t.core.call('plan.show', { plan: r.plan })).tasks[0].map.batches.map(b => b.agent);
  const own = t.core.mapPanel(t.row(m));
  assert.equal(own.task, 'm');
  assert.equal(own.kind, 'items');
  assert.equal(own.batches.length, 2);
  const batch = t.core.mapPanel(t.row(b1));
  assert.equal(batch.batchTask, 'm.1');
  await t.report(b1, { status: 'partial', text: 'half' });
  const f = t.current(r.plan, 'm.1')[0];
  const fp = t.core.mapPanel(f);
  assert.equal(fp.isFollowup, true);
  assert.equal(fp.batches.find(b => b.task === 'm.1').followup, true);
  assert.equal(t.core.mapPanel(t.row(solo)), null);
});

/** A batch's partial report whose follow-up never came: the broker stopped before the rule's action ran. */
async function lostAction(t) {
  const r = await t.submit([mapTask('m', { brief: 'Fix each.', items: ['x', 'y'], batch: 2 })]);
  const [b1] = (await t.core.call('plan.show', { plan: r.plan })).tasks[0].map.batches.map(b => b.agent);
  await t.core.call('report', { text: 'did x', status: 'partial' }, t.as(b1)); // no settle: the rule's timer hasn't fired
  const before = t.current(r.plan, 'm.1').length;
  return { r, b1, before };
}

test('broker start: a partial report whose follow-up was lost in a restart gets one, once', async () => {
  const t = await setup();
  const realTimeout = globalThis.setTimeout;
  let lost;
  // The rule's timer dies with the old broker.
  globalThis.setTimeout = (fn, ms, ...a) => (ms === 0 ? { unref() {} } : realTimeout(fn, ms, ...a));
  try { lost = await lostAction(t); } finally { globalThis.setTimeout = realTimeout; }
  const { r, b1, before } = lost;
  await settle();
  assert.equal(before, 1);
  assert.equal(t.current(r.plan, 'm.1').length, 1, 'nothing spawned: the counter is spent');
  const core = makeCore(t.db, t.host, t.gh);
  assert.deepEqual((await core.recover()).followups, [b1]);
  await settle();
  assert.equal(t.current(r.plan, 'm.1').length, 2);
  assert.equal(t.row(b1).state, 'handed-off');
  assert.equal((await core.recover()).followups, undefined);
  assert.equal(t.current(r.plan, 'm.1').length, 2);
});

test('broker start: rules off, or a follow-up whose action failed, spawns nothing', async () => {
  const off = await setup({ rules: false });
  const a = await lostAction(off);
  assert.equal((await off.core.recover()).followups, undefined);
  assert.equal(off.current(a.r.plan, 'm.1').length, 1);
  const t = await setup();
  const realTimeout = globalThis.setTimeout;
  let b;
  globalThis.setTimeout = (fn, ms, ...x) => (ms === 0 ? { unref() {} } : realTimeout(fn, ms, ...x));
  try { b = await lostAction(t); } finally { globalThis.setTimeout = realTimeout; }
  t.db.prepare("INSERT INTO events (delegator, agent, kind, text, at, quiet) VALUES (?, ?, 'report', 'x (rules: a follow-up takes the leftovers failed: boom)', ?, 0)").run(t.d, b.b1, new Date().toISOString());
  assert.equal((await t.core.recover()).followups, undefined);
  assert.equal(t.current(b.r.plan, 'm.1').length, 1);
});
