import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

/** Plans and stacking (PRD "Software Factory", part 2) on fakes like test/review.test.mjs's, with a head per clone. */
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
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo', max: 6, ...settings });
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

test('plan submit refuses a bad plan with every problem listed, and creates nothing', async () => {
  const { db, core, d } = await setup();
  const refuse = (tasks, re) => assert.rejects(core.call('plan.submit', { delegator: d, plan: { tasks } }), re);
  await refuse([], /non-empty/);
  await refuse([task('a', { dependsOn: ['b'] }), task('b', { dependsOn: ['a'] })], /cycle: a → b → a|cycle: b → a → b/);
  await refuse([task('a', { dependsOn: ['zz'] })], /unknown task zz/);
  await refuse([task('a'), task('a')], /used twice/);
  await refuse([task('a', { paths: [] }), task('b', { brief: ' ' })], /task a: "paths".*\n- task b: "brief" is empty/s);
  await refuse([task('a', { host: 'laptop' })], /run on the hub/);
  await refuse([task('a', { colour: 'red' })], /unknown field colour/);
  await refuse([task('a', { paths: ['src/**'] }), task('b', { paths: ['src/ui/x.mjs'] })], /tasks a and b may run at the same time but both change src\/\*\* \/ src\/ui\/x.mjs/);
  await refuse([task('a'), task('b', { vendor: 'nope' })], /task b: Vendor must be/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM agents').get().n, 0, 'nothing was created');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM plans').get().n, 0);
  // Overlapping paths are fine when one task depends on the other (even indirectly).
  const ok = await core.call('plan.submit', { delegator: d, plan: { tasks: [task('a', { paths: ['src/**'] }), task('m', { dependsOn: ['a'] }), task('b', { paths: ['src/ui/x.mjs'], dependsOn: ['m'] })] } });
  assert.equal(ok.tasks.length, 3);
});

test('stacking: a dependent starts from its cleared dependency, merges after it, and is moved onto base with its approval kept', async () => {
  const { db, host, gh, core, row, passAll, events, submit, ids, report } = await setup({ automerge: false, review: true });
  const r = await submit([task('api'), task('ui', { dependsOn: ['api'] })], { title: 'Feature' });
  const { api, ui } = ids(r);
  assert.equal(row(api).state, 'working');
  assert.equal(row(ui).state, 'waiting');
  assert.equal(row(ui).want_host, 'hub');
  assert.match(events('plan-started')[0], /2 tasks; 1 start now/);
  await report(api); await passAll();
  // api's gate passed; its reviewer approves: then api is cleared (auto-merge is off, so it stops at [ready]).
  await core.call('review.submit', { verdict: 'approve' }, core.authenticate(row(row(api).reviewer).token, 'ADMIN')); await settle();
  assert.equal(row(api).state, 'done');
  assert.equal(row(ui).state, 'working', 'released onto api\'s head');
  assert.equal(row(ui).start_from, `hl/${api}`);
  assert.deepEqual(JSON.parse(row(ui).stack), { api: row(api).sha });
  assert.ok(row(ui).stack_base);
  const brief = host.inputs.find(t => t.includes('Do ui.'));
  assert.match(brief, /change only src\/ui\/\*\*/);
  assert.match(brief, /## Builds on\n\n- api \(.*its head .* is in your branch\): done api/);
  // ui reports before api has merged: its PR says it is stacked; the review sees only its own change; it waits.
  host.state.diff = 'src/ui/a.mjs\nsrc/api/leak.mjs\n';
  await report(ui);
  assert.match(events('report').at(-1), /touched outside its plan paths: src\/api\/leak.mjs/);
  assert.match(gh.log.find(l => l[0] === 'create' && l[2] === `hl/${ui}`)[3], /Stacked on #5 \(api\): merges after it/);
  await passAll();
  const rv = row(row(ui).reviewer);
  assert.match(host.inputs.find(t => t.includes(`# Review: `) && t.includes('Do ui.')), new RegExp(`git diff ${row(ui).stack_base.slice(0, 12)}\\.\\.HEAD`));
  await core.call('review.submit', { verdict: 'approve' }, core.authenticate(rv.token, 'ADMIN')); await settle();
  assert.match(db.prepare("SELECT text FROM status WHERE identity = ?").get(ui).text, /stacked: merges after api/);
  assert.equal(events('ready').filter(t => t.startsWith(ui)).length, 0, 'not ready before api merged');
  await assert.rejects(core.call('merge', { agent: ui }), /stacked on api: it merges after them/);
  // api merges: ui is moved onto main (keeping only its commits), pushed, gated again, and keeps its approval.
  const before = row(ui).sha;
  const from = row(ui).stack_base;
  await core.call('merge', { agent: api }); await settle();
  assert.equal(row(api).state, 'merged');
  assert.ok(host.calls.some(c => c.includes('rebase') && c.includes('--onto') && c.includes('origin/main') && c.includes(from)), 'rebase --onto origin/main <stack base>');
  assert.notEqual(row(ui).sha, before);
  assert.equal(row(ui).stack_base, null);
  assert.equal(row(ui).review_sha, row(ui).sha, 'approval kept');
  assert.match(events('restacked')[0], /review approval kept/);
  await passAll();
  assert.match(events('ready').at(-1), new RegExp(`^${ui} ready to merge`));
  await core.call('merge', { agent: ui }); await settle();
  assert.equal(row(ui).state, 'merged');
  assert.match(events('plan-done')[0], /Feature.*every task merged/);
  assert.equal(db.prepare('SELECT state FROM plans').get().state, 'done');
});

test('a restack conflict sends the dependent back to rebase itself; at its next report it is moved onto base before the gate', async () => {
  const { db, host, core, row, passAll, events, submit, ids, report } = await setup();
  const { api, ui } = ids(await submit([task('api'), task('ui', { dependsOn: ['api'] })]));
  await report(api); await passAll();
  assert.equal(row(ui).state, 'working');
  await report(ui); await passAll();
  host.state.conflict.rebase = true;
  await core.call('merge', { agent: api }); await settle();
  assert.equal(row(ui).state, 'working', 'reworked');
  assert.ok(events('restack-conflict')[0]);
  assert.match(db.prepare('SELECT text FROM mail WHERE recipient = ? ORDER BY id DESC').get(ui).text, /git rebase --onto origin\/main/);
  assert.equal(row(ui).stack_base, null, 'its own rebase is final');
  host.state.conflict.rebase = false;
  // A second plan: the dependent still works when its dependency merges, and is moved at its report.
  const { db2, c, b } = await (async () => {
    const r2 = ids(await submit([task('core2', { paths: ['lib/core/**'] }), task('cli2', { paths: ['lib/cli/**'], dependsOn: ['core2'] })]));
    return { db2: db, c: r2.core2, b: r2.cli2 };
  })();
  await report(c); await passAll();
  assert.equal(row(b).state, 'working');
  const from = row(b).stack_base;
  await core.call('merge', { agent: c }); await settle();
  assert.match(db2.prepare('SELECT text FROM mail WHERE recipient = ? ORDER BY id DESC').get(b).text, /merged into main\. Keep working/);
  await report(b);
  assert.ok(host.calls.some(x => x.includes('rebase') && x.includes(from)), 'moved at its report');
  assert.equal(row(b).stack_base, null);
});

test('a lost dependency holds its dependents with [dep-lost]; plan retry replaces it and they follow the task name', async () => {
  const { core, row, passAll, events, submit, ids, report } = await setup();
  const r = await submit([task('api'), task('ui', { dependsOn: ['api'] }), task('docs', { dependsOn: ['api'] })]);
  const { api, ui } = ids(r);
  await assert.rejects(core.call('plan.retry', { plan: r.plan, task: 'api' }), /api is working/);
  await core.call('kill', { agent: api }); await settle();
  const lost = events('dep-lost');
  assert.equal(lost.length, 1);
  assert.match(lost[0], /task api\) killed; held until it is redone: ui \(.*\), docs \(.*\)\. `hauptling plan retry p_\w+ api`/);
  assert.equal(row(ui).state, 'waiting');
  const again = await core.call('plan.retry', { plan: r.plan, task: 'api', model: 'sonnet-5-5' });
  assert.equal(again.replaces, api);
  assert.equal(row(again.id).task, 'api');
  assert.equal(row(again.id).model, 'sonnet-5-5');
  await report(again.id); await passAll();
  assert.equal(row(ui).state, 'working');
  assert.equal(row(ui).start_from, `hl/${again.id}`);
  const shown = await core.call('plan.show', { plan: r.plan });
  assert.deepEqual(shown.tasks.map(t => [t.task, t.agent === again.id || t.agent === ui ? 'x' : t.state]), [['api', 'x'], ['ui', 'x'], ['docs', 'working']]);
});

test('plan detach lets a held task start from base; plan cancel kills the unstarted tasks only', async () => {
  const { core, row, events, submit, ids } = await setup();
  const r = await submit([task('api'), task('ui', { dependsOn: ['api'] }), task('docs', { dependsOn: ['ui'] })]);
  const { api, ui, docs } = ids(r);
  await assert.rejects(core.call('plan.detach', { plan: r.plan, task: 'api' }), /depends on nothing/);
  const det = await core.call('plan.detach', { plan: r.plan, task: 'ui' }); await settle();
  assert.deepEqual(det.dropped, ['api']);
  assert.equal(row(ui).state, 'working');
  assert.equal(row(ui).start_from, null, 'from base');
  assert.equal(row(docs).state, 'waiting');
  const c = await core.call('plan.cancel', { plan: r.plan }); await settle();
  assert.deepEqual(c.killed, [docs]);
  assert.deepEqual(c.running.sort(), [api, ui].sort());
  assert.equal(row(docs).state, 'killed');
  assert.equal(events('dep-lost').length, 0, 'a cancelled plan reports no lost dependencies');
  await assert.rejects(core.call('plan.cancel', { plan: r.plan }), /is cancelled/);
});

test('several cleared dependencies are merged in the clone; a conflict sends the task back to wait for them to land', async () => {
  const { host, core, row, passAll, submit, ids, report } = await setup();
  const { a, b, c } = ids(await submit([task('a'), task('b'), task('c', { dependsOn: ['a', 'b'] })]));
  host.state.conflict.merge = true;
  await report(a); await report(b); await passAll();
  assert.equal(row(c).state, 'waiting', 'their heads conflicted');
  assert.equal(row(c).stack, null);
  host.state.conflict.merge = false;
  await core.call('merge', { agent: a }); await settle();
  assert.equal(row(c).state, 'waiting', 'still waits for b to land');
  await core.call('merge', { agent: b }); await settle();
  assert.equal(row(c).state, 'working');
  assert.equal(row(c).start_from, null, 'from base, both merged');
  // Without a conflict: the first head is checked out, the second merged in. (c gives its claude slot back first.)
  await core.call('kill', { agent: c }); await settle();
  const p2 = ids(await submit([task('x'), task('y'), task('z', { dependsOn: ['x', 'y'] })]));
  await report(p2.x); await report(p2.y); await passAll();
  assert.equal(row(p2.z).state, 'working');
  assert.deepEqual(Object.keys(JSON.parse(row(p2.z).stack)).sort(), ['x', 'y']);
  assert.ok(host.calls.some(x => x.includes('merge') && x.includes(`origin/hl/${p2.y}`)));
});

test('a chain: a dependency already in another dependency\'s head is not merged twice', async () => {
  const { core, row, passAll, submit, ids, report } = await setup();
  const { a, b, c } = ids(await submit([task('a'), task('b', { dependsOn: ['a'] }), task('c', { dependsOn: ['a', 'b'] })]));
  await report(a); await passAll();
  await report(b); await passAll();
  assert.equal(row(c).state, 'working');
  assert.deepEqual(Object.keys(JSON.parse(row(c).stack)), ['b']);
  assert.equal(row(c).start_from, `hl/${b}`);
  void core;
});

test('a plan task with a test writer: the test writer waits for the dependencies; the implementer inherits the stack', async () => {
  const { core, row, passAll, submit, ids, report, as } = await setup();
  const r = await submit([task('api'), task('ui', { dependsOn: ['api'], testWriter: true })]);
  const { api, ui } = ids(r);
  const tw = r.tasks.find(t => t.task === 'ui').testWriter;
  assert.equal(row(tw).state, 'waiting');
  assert.equal(row(ui).state, 'waiting');
  await report(api); await passAll();
  assert.equal(row(tw).state, 'working');
  assert.ok(row(tw).stack_base);
  await core.call('report', { text: 'spec tests' }, as(tw)); await settle();
  assert.equal(row(ui).state, 'working');
  assert.equal(row(ui).stack_base, row(tw).stack_base, 'the stack carries over');
});

test('the dashboard shows what a plan task waits on', async () => {
  const { core, row, submit, ids } = await setup();
  const { headline } = await import('../src/dashboard.mjs');
  const { ui } = ids(await submit([task('api'), task('ui', { dependsOn: ['api'] })]));
  const a = { ...row(ui), waits_on: core.planWaits(row(ui)) };
  assert.deepEqual(a.waits_on, ['api']);
  assert.equal(headline(a), 'Waiting for api to pass gate and review');
});
