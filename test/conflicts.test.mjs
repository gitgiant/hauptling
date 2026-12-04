// Mechanical conflicts & cheap rebases (PRD "Software Factory" part 3, PRD "Cheap rebases"):
// 1) PRD.md additions, lockfiles/regenerate, JS/TS import blocks, repo unionGlobs.
// 2) Real conflict → fresh cheap rebaser (tier 1, local preferred), implementer woken only if rebaser
//    can't resolve or gate fails twice after its resolution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { settle, tempClones } from './clone-fixture.mjs';

/** Finishes a rebase in a test clone (GIT_EDITOR beats core.editor). */
const rebaseContinue = (cwd) => execFileSync('git', ['-C', cwd, 'rebase', '--continue'], { env: { ...process.env, GIT_EDITOR: 'true' }, stdio: 'ignore' });

/** The host: the repo's hauptling.json (`state.config`) and the worker's container exec; git runs in real clones. */
function fakeHost(state) {
  const calls = [];
  const briefs = {};
  return {
    calls, briefs, state, workRoot: '/hl/work',
    async run(user, argv, opts) {
      calls.push(argv.join(' '));
      if (argv[0] === 'cat' && argv[1].endsWith('hauptling.json')) { if (!state.config) throw new Error('no file'); return { stdout: JSON.stringify(state.config) }; }
      if (argv[0] === 'cat') throw new Error('no file');
      if (argv[0] === 'sh' && argv[2]?.endsWith('.hauptling/brief.md') && opts?.input) {
        const id = argv[2].split('/').slice(-3, -2)[0];
        briefs[id] = opts.input;
      }
      return { stdout: '' };
    },
    async workerExec(id, argv) { calls.push(`exec ${argv.slice(5).join(' ')} in ${argv[4]}`); }, // sh -c 'cd "$1" …' sh DIR CMD…
    async startWorker() {}, async stopWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    attachArgv: () => [], async hostGit() { return 'main'; },
  };
}

/**
 * A worker whose PR won't merge the first time (base moved under it). `seed` lands on main before the worker starts;
 * `mine` and `theirs` are the files the worker's commit and base's new commit write.
 */
async function setup({ config = null, seed = null, mine = {}, theirs = { 'other.txt': 'base moved\n' }, theirsMessage = 'landed (#10)', gate = false, local = null, prBody = null } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost({ config });
  const clones = tempClones();
  if (seed) clones.land(seed, { message: 'seed' });
  let tries = 0;
  let prMerged = false;
  const merged = [];
  const row = (x = id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(x);
  const gh = {
    gitAuthEnv: async () => ({}), prFind: async () => null,
    prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/5`, number: 5 }),
    prDetails: async (slug, n) => (n === 5 ? { title: 'Task PR', body: prBody || 'Task body.\n\n## Decisions and why\nKeep it simple.' }
      : { title: `Base PR #${n}`, body: 'Base change.\n\n## Decisions and why\nPreserve backwards compat.' }),
    requiredChecks: async () => [], prAutoMerge: async () => {},
    prMerge: async (s, n, sha) => {
      if (tries++ === 0) throw new Error('gh: Pull request #5 is not mergeable: the merge commit cannot be cleanly created');
      merged.push(sha);
    },
    prView: async () => ({ state: prMerged ? 'MERGED' : 'OPEN', headRefOid: row().sha, statusCheckRollup: [] }),
  };
  const core = createCore({ db, host, clone: clones.clone, github: gh, local, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'gitgiant/demo', gate });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  clones.started(id);
  if (Object.keys(mine).length) clones.commit(id, mine);
  const before = clones.head(id);
  clones.land(theirs, { message: theirsMessage });
  const who = (x = id) => core.authenticate(row(x).token, 'ADMIN');
  const events = () => db.prepare('SELECT kind, agent, text, data FROM events ORDER BY id').all();
  const rebasers = () => db.prepare("SELECT * FROM agents WHERE role = 'rebaser' AND depends_on = ? ORDER BY created_at, rowid").all(id);
  /** Whether the clone is in the middle of a rebase. */
  const rebasing = () => ['rebase-merge', 'rebase-apply'].some(d => existsSync(join(clones.path(id), '.git', d)));
  const markMerged = () => { prMerged = true; };
  return { db, host, clones, core, id, row, who: who(), whoOf: who, merged, events, rebasers, before, rebasing, markMerged };
}

test('a PR that conflicts with base is rebased by the broker (clean), pushed and merged; the worker is not sent back', async () => {
  const s = await setup();
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(6);
  const rebased = s.clones.head(s.id);
  assert.notEqual(rebased, s.before, 'rebased onto the moved base');
  assert.equal(s.clones.git(s.id, 'merge-base', 'HEAD', 'origin/main'), s.clones.tip('main'));
  assert.deepEqual(s.merged, [rebased], 'merged at the rebased head');
  assert.equal(s.clones.tip(s.row().branch), rebased, 'the rebased head pushed');
  assert.ok(s.events().some(e => e.kind === 'rebased' && /union/.test(e.text)));
  assert.notEqual(s.row().state, 'working');
  s.markMerged();
  await s.core.poll();
  assert.ok(s.events().some(e => e.kind === 'merged' && /conflict resolved by union/.test(e.text)));
});

test('PRD.md additions are kept in rebase order, including Markdown code fences', async () => {
  const base = '# PRD\n\n## Intro\nBase text.\n';
  const main = '\n## Feature B\n\n```\nAdded by main.\n```\n';
  const worker = '\n## Feature A\n\n```\nAdded by branch.\n```\n';
  const s = await setup({
    seed: { 'PRD.md': base },
    mine: { 'PRD.md': base + worker },
    theirs: { 'PRD.md': base + main },
  });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(6);
  const content = s.clones.git(s.id, 'show', 'HEAD:PRD.md');
  assert.equal(content, (base + main + worker).trimEnd());
  assert.deepEqual(s.merged, [s.clones.head(s.id)]);
  assert.equal(s.rebasers().length, 0, 'no rebaser needed');
  assert.notEqual(s.row().state, 'working');
  assert.ok(s.events().some(e => e.kind === 'rebased' && /union/.test(e.text)));
});

test('PRD.md overlapping edits reach the rebaser even when another hunk has only additions', async () => {
  const base = '# PRD\n\n## Intro\nBase text.\n\n## Status\n\nReady.\n';
  const edit = (who) => base.replace('Base text.', `Edited by ${who}.`) + `\nAdded by ${who}.\n`;
  const attributes = readFileSync(new URL('../.gitattributes', import.meta.url), 'utf8');
  const s = await setup({
    seed: { '.gitattributes': attributes, 'PRD.md': base },
    mine: { 'PRD.md': edit('branch') },
    theirs: { 'PRD.md': edit('main') },
  });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(6);
  const [rb] = s.rebasers();
  assert.ok(rb, 'overlapping edits are handed to a rebaser');
  assert.match(rb.brief, /PRD\.md/);
  assert.match(rb.brief, /Edited by main/);
  assert.match(rb.brief, /Edited by branch/);
  assert.equal(s.clones.head(s.id), s.before, 'the failed rebase was aborted');
  assert.deepEqual(s.merged, []);

  await s.core.call('report', { text: 'conflicting edits', status: 'partial' }, s.whoOf(rb.id));
  await settle(4);
  assert.equal(s.row().state, 'working', 'the implementer receives the unresolved conflict');
});

test('JS/TS import lists both-added → both kept (ours then theirs, deduplicated), implementer not woken', async () => {
  const base = "// mod\nimport { a } from './a.mjs';\n\nexport const run = () => a();\n";
  const mine = "// mod\nimport { a } from './a.mjs';\nimport { shared } from './shared.mjs';\nimport { c } from './c.mjs';\n\nexport const run = () => a();\n";
  const theirs = "// mod\nimport { a } from './a.mjs';\nimport { b } from './b.mjs';\nimport { shared } from './shared.mjs';\n\nexport const run = () => a();\n";
  const s = await setup({ seed: { 'src/app.mjs': base }, mine: { 'src/app.mjs': mine }, theirs: { 'src/app.mjs': theirs } });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(6);
  const content = s.clones.git(s.id, 'show', 'HEAD:src/app.mjs');
  assert.equal(content, "// mod\nimport { a } from './a.mjs';\nimport { b } from './b.mjs';\nimport { shared } from './shared.mjs';\nimport { c } from './c.mjs';\n\nexport const run = () => a();");
  assert.deepEqual(s.merged, [s.clones.head(s.id)]);
  assert.equal(s.rebasers().length, 0);
  assert.notEqual(s.row().state, 'working');
});

test('unionGlobs in hauptling.json: both-added → union; overlapping edit → rebaser spawned', async () => {
  const s = await setup({
    config: { unionGlobs: ['CHANGELOG.md'] },
    seed: { 'CHANGELOG.md': '# Changes\n- v1\n' },
    mine: { 'CHANGELOG.md': '# Changes\n- v1\n- feat mine\n' },
    theirs: { 'CHANGELOG.md': '# Changes\n- v1\n- feat theirs\n' },
  });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(6);
  const content = s.clones.git(s.id, 'show', 'HEAD:CHANGELOG.md');
  assert.equal(content, '# Changes\n- v1\n- feat theirs\n- feat mine');
  assert.deepEqual(s.merged, [s.clones.head(s.id)]);
  assert.equal(s.rebasers().length, 0);

  // Overlapping edit to existing line in a unionGlobs file is still a real conflict → rebaser spawned.
  const t = await setup({
    config: { unionGlobs: ['CHANGELOG.md'] },
    seed: { 'CHANGELOG.md': '# Changes\n- v1\n' },
    mine: { 'CHANGELOG.md': '# Changes\n- v1 edited by mine\n' },
    theirs: { 'CHANGELOG.md': '# Changes\n- v1 edited by theirs\n' },
  });
  await t.core.call('report', { text: 'done' }, t.who);
  await settle(6);
  assert.equal(t.rebasers().length, 1, 'rebaser spawned for overlapping edit');
  assert.equal(t.row().state, 'done', 'implementer not woken');
});

test('conflicts only in a lockfile: taken from base, regenerated in the container, rebase continued', async () => {
  const s = await setup({ mine: { 'web/package-lock.json': '{"mine":1}\n' }, theirs: { 'web/package-lock.json': '{"theirs":1}\n' } });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(6);
  assert.equal(s.clones.git(s.id, 'show', 'HEAD:web/package-lock.json'), '{"theirs":1}', 'taken from base');
  assert.ok(s.host.calls.some(c => c === 'exec npm install --package-lock-only --ignore-scripts --no-audit --no-fund in web'), s.host.calls.filter(c => c.startsWith('exec')).join('\n'));
  assert.ok(!s.rebasing(), 'rebase continued to the end');
  assert.deepEqual(s.merged, [s.clones.head(s.id)]);
  assert.notEqual(s.merged[0], s.before);
});

test('real overlapping edit → fresh rebaser spawned (not implementer); rebaser resolves, merges with rebaser id, spend counted', async () => {
  const s = await setup({
    config: { regenerate: { 'src/gen/**': ['npm', 'run', 'gen'] }, test: ['node', '--test', '{selector}'] },
    seed: { 'src/app.mjs': 'export const v = 0;\n' },
    mine: { 'src/app.mjs': 'export const v = 1;\n' },
    theirs: { 'src/app.mjs': 'export const v = 2;\n' },
  });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(6);
  assert.ok(!s.rebasing(), 'the broker rebase aborted');
  assert.equal(s.clones.head(s.id), s.before, 'implementer clone back where worker left it');
  assert.equal(s.row().state, 'done', 'implementer NOT woken');
  assert.equal(s.rebasers().length, 1, 'one fresh rebaser spawned');
  const rb = s.rebasers()[0];
  assert.equal(rb.branch, s.row().branch, 'rebaser works on task branch');
  assert.equal(rb.depends_on, s.id);
  const brief = s.host.briefs[rb.id] || rb.brief;
  assert.match(brief, /src\/app\.mjs/, 'brief has conflicted file');
  assert.match(brief, /Decisions and why/, 'brief includes Decisions and why from PRs');
  assert.match(brief, /node --test \{selector\}/, 'brief includes repo test instructions');

  // Rebaser resolves the conflict on its clone, records usage, and reports.
  s.clones.git(rb.id, 'fetch', 'origin', 'main');
  try { s.clones.git(rb.id, 'rebase', 'origin/main'); } catch {
    writeFileSync(join(s.clones.path(rb.id), 'src/app.mjs'), 'export const v = 3;\n');
    s.clones.git(rb.id, 'add', 'src/app.mjs');
    rebaseContinue(s.clones.path(rb.id));
  }
  s.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 1000, tokens_out: 200, cost_usd: 0.02 }), s.id);
  s.db.prepare('UPDATE agents SET usage = ? WHERE id = ?').run(JSON.stringify({ tokens_in: 500, tokens_out: 100, cost_usd: 0.03 }), rb.id);
  const rebasedHead = s.clones.head(rb.id);
  await s.core.call('report', { text: 'resolved conflict in src/app.mjs' }, s.whoOf(rb.id));
  await settle(6);

  assert.equal(s.row(rb.id).state, 'handed-off', 'rebaser closed after hand-off');
  assert.deepEqual(s.merged, [rebasedHead], 'merged at rebaser head');
  assert.ok(s.events().some(e => e.kind === 'rebased' && e.text.includes(`rebaser ${rb.id}`)), 'rebased event names rebaser');
  // Rebaser spend counted to task.
  const spendText = s.core.spend(s.row());
  assert.match(spendText, /2k in\/300 out tok|1\.5k|1500|2k in/, `expected combined tokens in "${spendText}"`);
  assert.match(spendText, /\$0\.05/, `expected combined cost ($0.02 + $0.03 = $0.05) in "${spendText}"`);
  // Poll emits merged event naming rebaser.
  s.markMerged();
  await s.core.poll();
  assert.ok(s.events().some(e => e.kind === 'merged' && e.text.includes(`conflict resolved by rebaser ${rb.id}`)));
});

test('rebaser reports cannot resolve (partial) → implementer woken and merge line names implementer', async () => {
  const s = await setup({
    seed: { 'src/app.mjs': 'export const v = 0;\n' },
    mine: { 'src/app.mjs': 'export const v = 1;\n' },
    theirs: { 'src/app.mjs': 'export const v = 2;\n' },
  });
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(6);
  const [rb] = s.rebasers();
  assert.ok(rb, 'rebaser spawned');
  assert.equal(s.row().state, 'done', 'implementer still not woken');

  await s.core.call('report', { text: 'contradictory semantics', status: 'partial' }, s.whoOf(rb.id));
  await settle(4);
  assert.equal(s.row(rb.id).state, 'handed-off');
  assert.equal(s.row().state, 'working', 'implementer woken after rebaser cannot resolve');

  // Implementer resolves and reports again → merges with resolvedBy implementer.
  s.clones.git(s.id, 'fetch', 'origin', 'main');
  try { s.clones.git(s.id, 'rebase', 'origin/main'); } catch {
    writeFileSync(join(s.clones.path(s.id), 'src/app.mjs'), 'export const v = 4;\n');
    s.clones.git(s.id, 'add', 'src/app.mjs');
    rebaseContinue(s.clones.path(s.id));
  }
  await s.core.call('report', { text: 'rebased myself' }, s.who);
  await settle(6);
  s.markMerged();
  await s.core.poll();
  assert.ok(s.events().some(e => e.kind === 'merged' && e.text.includes('conflict resolved by implementer')));
});

test('gate fails twice after rebaser resolution → first failure spawns another rebaser, second wakes implementer', async () => {
  const s = await setup({
    gate: true,
    seed: { 'src/app.mjs': 'export const v = 0;\n' },
    mine: { 'src/app.mjs': 'export const v = 1;\n' },
    theirs: { 'src/app.mjs': 'export const v = 2;\n' },
  });
  // First report passes gate, then merge fails with conflict → rebaser #1 spawned.
  await s.core.call('report', { text: 'done' }, s.who);
  await settle(4);
  const passGate = async (sha) => {
    const job = s.db.prepare("SELECT * FROM tests WHERE agent = ? AND sha = ? AND purpose = 'gate' ORDER BY created_at DESC LIMIT 1").get(s.id, sha);
    assert.ok(job, `gate job queued for ${sha}`);
    await s.core.call('test.report', { id: job.id, report: { sha, status: 'pass', passed: 1, failed: 0, failures: [] } }, { role: 'runner' });
    await settle(6);
  };
  const failGate = async (sha) => {
    const job = s.db.prepare("SELECT * FROM tests WHERE agent = ? AND sha = ? AND purpose = 'gate' ORDER BY created_at DESC LIMIT 1").get(s.id, sha);
    assert.ok(job, `gate job queued for ${sha}`);
    await s.core.call('test.report', { id: job.id, report: { sha, status: 'fail', passed: 0, failed: 1, failures: [{ test_id: 'app.test', message: 'boom' }] } }, { role: 'runner' });
    await settle(4);
    // Genuine failure: fail the automatic flaky rerun too so gateResult concludes the gate failed.
    const rerun = s.db.prepare("SELECT * FROM tests WHERE agent = ? AND sha = ? AND purpose = 'rerun' ORDER BY created_at DESC LIMIT 1").get(s.id, sha);
    if (rerun && !rerun.report) {
      await s.core.call('test.report', { id: rerun.id, report: { sha, status: 'fail', passed: 0, failed: 1, failures: [{ test_id: 'app.test', message: 'boom' }] } }, { role: 'runner' });
      await settle(6);
    }
  };

  await passGate(s.before);
  assert.equal(s.rebasers().length, 1, 'rebaser #1 spawned on merge conflict');
  assert.equal(s.row().state, 'done', 'implementer not woken');

  // Rebaser #1 resolves and reports → gate fails (1st time) → rebaser #2 spawned, implementer still not woken!
  const rb1 = s.rebasers()[0];
  s.clones.git(rb1.id, 'fetch', 'origin', 'main');
  try { s.clones.git(rb1.id, 'rebase', 'origin/main'); } catch {
    writeFileSync(join(s.clones.path(rb1.id), 'src/app.mjs'), 'export const v = 10;\n');
    s.clones.git(rb1.id, 'add', 'src/app.mjs');
    rebaseContinue(s.clones.path(rb1.id));
  }
  await s.core.call('report', { text: 'resolved attempt 1' }, s.whoOf(rb1.id));
  await settle(6);
  await failGate(s.row().sha);
  assert.equal(s.rebasers().length, 2, 'rebaser #2 spawned after 1st gate failure');
  assert.equal(s.row().state, 'done', 'implementer still NOT woken after 1st gate failure');

  // Rebaser #2 tries again and reports → gate fails (2nd time) → implementer woken!
  const rb2 = s.rebasers()[1];
  s.clones.commit(rb2.id, { 'src/app.mjs': 'export const v = 11;\n' }, 'attempt 2');
  await s.core.call('report', { text: 'resolved attempt 2' }, s.whoOf(rb2.id));
  await settle(6);
  await failGate(s.row().sha);
  assert.equal(s.row().state, 'working', 'implementer woken after 2nd gate failure');
});

test('fresh rebaser skips delegator max_agents when at cap', async () => {
  const s = await setup({
    seed: { 'src/app.mjs': 'export const v = 0;\n' },
    mine: { 'src/app.mjs': 'export const v = 1;\n' },
    theirs: { 'src/app.mjs': 'export const v = 2;\n' },
  });
  const { delegator } = s.row();
  const { id: busy } = await s.core.call('spawn', { brief: 'other task', vendor: 'codex', mode: 'cheapest' });
  await settle(6);
  assert.equal(s.row(busy).state, 'working', 'other worker is active');
  s.db.prepare('UPDATE delegators SET max_agents = 1 WHERE id = ?').run(delegator);

  await s.core.call('report', { text: 'done' }, s.who);
  await settle(8);
  const rbs = s.rebasers();
  assert.equal(rbs.length, 1, 'rebaser spawned despite max_agents = 1');
  assert.equal(rbs[0].state, 'working', 'rebaser started immediately (skipped max_agents)');
});


