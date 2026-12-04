import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { changeRange, createClone, hostAdapter } from '../src/clone.mjs';
import { git, tempClones } from './clone-fixture.mjs';

const agent = (id, extra = {}) => ({ id, slot: 'w1', dir: `/hl/work/${id}`, branch: `hl/${id}`, base: 'main', role: 'impl', ...extra });

async function started(c, a, ref = 'main') {
  const def = await c.clone.make(a);
  await c.clone.checkout(a, ref, { fetch: false });
  return def;
}

test('make and presence: a fresh clone of the default branch; missing and non-clone places told apart', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('w1');
  assert.equal(await c.clone.presence(a), 'missing');
  assert.equal(await started(c, a), 'main');
  assert.equal(await c.clone.presence(a), 'clone');
  assert.equal(await c.clone.defaultBranch(a), 'main');
  const b = agent('w2');
  mkdirSync(c.path(b), { recursive: true });
  assert.equal(await c.clone.presence(b), 'other');
});

test('commitAll, ahead, push: a dirty clone is committed and its branch lands on origin', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('w1');
  await started(c, a);
  assert.equal(await c.clone.commitAll(a, 'nothing'), false);
  assert.equal(await c.clone.ahead(a), 0);
  c.dirty(a, 'src/x.mjs', 'export const x = 1;\n');
  assert.equal(await c.clone.commitAll(a, 'leftovers'), true);
  assert.equal(await c.clone.ahead(a), 1);
  const sha = await c.clone.push(a);
  assert.equal(sha, c.head(a));
  assert.equal(c.tip('hl/w1'), sha);
  assert.equal(await c.clone.pushed(a), true);
  assert.deepEqual(await c.clone.files(a), ['src/x.mjs']);
  assert.equal(await c.clone.size(a), 1);
  assert.match(await c.clone.stat(a), /src\/x\.mjs/);
  assert.match(await c.clone.diff(a, changeRange(a), { context: 0 }), /^\+export const x = 1;$/m);
  assert.equal(await c.clone.forkPoint(a, sha), c.tip('main'));
  assert.equal(await c.clone.has(a, sha), true);
  assert.equal(await c.clone.has(a, 'f'.repeat(40)), false);
  assert.equal(await c.clone.remoteHead(a, 'hl/w1'), sha);
  assert.equal(await c.clone.remoteHead(a, 'nope'), null);
});

test('commitAll leaves the decisions handoff note in the checkout but out of the commit', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('decisions');
  await started(c, a);
  const note = join(c.path(a), '.hauptling', 'decisions.md');
  mkdirSync(join(c.path(a), '.hauptling'), { recursive: true });
  writeFileSync(note, '## Decisions and why\n- Keep the note for the PR body\n');
  c.dirty(a, 'src/kept.mjs', 'export const kept = true;\n');

  assert.equal(await c.clone.commitAll(a, 'report leftovers'), true);
  assert.equal(readFileSync(note, 'utf8'), '## Decisions and why\n- Keep the note for the PR body\n');
  assert.deepEqual(await c.clone.files(a), ['src/kept.mjs']);
});

test('commitAll excludes decisions.md when .hauptling is ignored', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('ignored-hauptling');
  await started(c, a);
  writeFileSync(join(c.path(a), '.gitignore'), '.hauptling\n');
  mkdirSync(join(c.path(a), '.hauptling'), { recursive: true });
  const note = join(c.path(a), '.hauptling', 'decisions.md');
  writeFileSync(note, 'keep out of commit\n');
  c.dirty(a, 'f', 'tracked by commit\n');

  assert.equal(await c.clone.commitAll(a, 'report leftovers'), true);
  assert.equal(readFileSync(note, 'utf8'), 'keep out of commit\n');
  assert.deepEqual(await c.clone.files(a), ['.gitignore', 'f']);
});

test('commitAll excludes decisions.md when only the note is ignored', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('ignored-note');
  await started(c, a);
  writeFileSync(join(c.path(a), '.gitignore'), '.hauptling/decisions.md\n');
  mkdirSync(join(c.path(a), '.hauptling'), { recursive: true });
  writeFileSync(join(c.path(a), '.hauptling', 'decisions.md'), 'keep out\n');
  c.dirty(a, 'f', 'tracked\n');

  assert.equal(await c.clone.commitAll(a, 'report leftovers'), true);
  assert.deepEqual(await c.clone.files(a), ['.gitignore', 'f']);
});

test('commitAll excludes decisions.md with no ignore rules', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('no-ignore');
  await started(c, a);
  mkdirSync(join(c.path(a), '.hauptling'), { recursive: true });
  writeFileSync(join(c.path(a), '.hauptling', 'decisions.md'), 'keep out\n');
  c.dirty(a, 'f', 'tracked\n');

  assert.equal(await c.clone.commitAll(a, 'report leftovers'), true);
  assert.deepEqual(await c.clone.files(a), ['f']);
});

test('commitAll drops a tracked decisions.md from the index and leaves the checkout copy', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('tracked-note');
  await started(c, a);
  const note = join(c.path(a), '.hauptling', 'decisions.md');
  mkdirSync(join(c.path(a), '.hauptling'), { recursive: true });
  writeFileSync(note, 'tracked handoff note\n');
  c.git(a, 'add', '-A');
  c.git(a, 'commit', '--quiet', '-m', 'track decisions note');
  c.dirty(a, 'f', 'tracked by report\n');

  assert.equal(await c.clone.commitAll(a, 'report leftovers'), true);
  assert.equal(readFileSync(note, 'utf8'), 'tracked handoff note\n');
  assert.deepEqual(await c.clone.files(a), ['f']);
});

test('commitAll works when decisions.md is absent', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('no-note');
  await started(c, a);
  c.dirty(a, 'f', 'tracked\n');

  assert.equal(await c.clone.commitAll(a, 'report leftovers'), true);
  assert.deepEqual(await c.clone.files(a), ['f']);
});

test('the fixture: a new impl branch carries one commit of work; checkout of the agent\'s own branch adds none', async () => {
  const c = tempClones();
  const a = agent('w1');
  await started(c, a);
  assert.equal(await c.clone.ahead(a), 1);
  await c.clone.push(a);
  await c.clone.make(a);
  await c.clone.checkout(a, a.branch, { fetch: false });
  assert.equal(await c.clone.ahead(a), 1);
});

test('pushToBase: rebased onto a moved base, pushed to it, its branch deleted', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('w1');
  await started(c, a);
  c.commit(a, { 'a.txt': 'a\n' });
  await c.clone.push(a);
  const other = c.land({ 'b.txt': 'b\n' });
  await c.clone.pushToBase(a);
  assert.equal(c.tip('hl/w1'), null);
  assert.equal(git(c.origin, 'rev-parse', 'main~1'), other);
  assert.deepEqual(git(c.origin, 'ls-tree', '--name-only', 'main').split('\n').sort(), ['README.md', 'a.txt', 'b.txt']);
});

test('pushToBase: a conflict rejects and leaves no rebase in progress', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('w1');
  await started(c, a);
  const mine = c.commit(a, { 'README.md': 'mine\n' });
  c.land({ 'README.md': 'theirs\n' });
  await assert.rejects(c.clone.pushToBase(a));
  assert.equal(c.head(a), mine);
  assert.equal(c.git(a, 'status', '--porcelain'), '');
});

test('rebase: clean onto base; a conflict is aborted; only commits after `from`', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('w1');
  await started(c, a);
  c.commit(a, { 'a.txt': 'a\n' });
  c.land({ 'b.txt': 'b\n' });
  await c.clone.fetch(a, 'main');
  assert.equal(await c.clone.rebase(a), 'clean');
  assert.equal(c.git(a, 'rev-parse', 'HEAD~1'), c.tip('main'));
  const before = c.commit(a, { 'README.md': 'mine\n' });
  c.land({ 'README.md': 'theirs\n' });
  await c.clone.fetch(a, 'main');
  assert.equal(await c.clone.rebase(a), 'conflict');
  assert.equal(c.head(a), before);
  // --onto: commits up to `from` (a dependency squashed into base) are dropped.
  const b = agent('w2');
  await started(c, b);
  const dep = c.commit(b, { 'dep.txt': 'dep\n' });
  c.commit(b, { 'own.txt': 'own\n' });
  c.land({ 'dep.txt': 'dep\n' }, { message: 'dep squashed' });
  await c.clone.fetch(b, 'main');
  assert.equal(await c.clone.rebase(b, { from: dep }), 'clean');
  assert.equal(c.git(b, 'rev-parse', 'HEAD~1'), c.tip('main'));
  assert.deepEqual(await c.clone.files({ ...b, stack_base: null }), ['own.txt']);
});

test('rebase: conflicts only in generated files are written again and the rebase continues (even with GIT_EDITOR=false)', async (t) => {
  const was = process.env.GIT_EDITOR;
  process.env.GIT_EDITOR = 'false'; // as in non-interactive shells: \`rebase --continue\` must not open an editor
  t.after(() => { if (was === undefined) delete process.env.GIT_EDITOR; else process.env.GIT_EDITOR = was; });
  const c = tempClones({ work: () => false });
  const a = agent('w1');
  await started(c, a);
  c.commit(a, { 'lock.json': '{"v":1}\n', 'src.txt': 'mine\n' });
  c.land({ 'lock.json': '{"v":2}\n' });
  await c.clone.fetch(a, 'main');
  const asked = [];
  const regenerate = (f) => { asked.push(f); return f === 'lock.json' ? async () => writeFileSync(join(c.path(a), f), '{"v":3}\n') : null; };
  assert.equal(await c.clone.rebase(a, { regenerate }), 'clean');
  assert.deepEqual(asked, ['lock.json']);
  assert.equal(c.git(a, 'show', 'HEAD:lock.json'), '{"v":3}');
  // A conflict outside them: aborted.
  const head = c.commit(a, { 'src.txt': 'again\n' });
  c.land({ 'src.txt': 'other\n' });
  await c.clone.fetch(a, 'main');
  assert.equal(await c.clone.rebase(a, { regenerate }), 'conflict');
  assert.equal(c.head(a), head);
});

test('stack: dependency heads merged in; a conflicting one aborts and names it', async () => {
  const c = tempClones({ work: () => false });
  const d1 = agent('d1'), d2 = agent('d2'), d3 = agent('d3');
  for (const [d, f] of [[d1, { 'one.txt': '1\n' }], [d2, { 'two.txt': '2\n' }], [d3, { 'one.txt': 'clash\n' }]]) {
    await started(c, d);
    c.commit(d, f);
    await c.clone.push(d);
  }
  const a = agent('w1');
  await c.clone.make(a);
  await c.clone.checkout(a, d1.branch, { fetch: false });
  const { shas, start } = await c.clone.stack(a, [['api', d1.branch], ['ui', d2.branch]]);
  assert.deepEqual(shas, { api: c.tip(d1.branch), ui: c.tip(d2.branch) });
  assert.equal(start, c.head(a));
  assert.deepEqual(await c.clone.files({ ...a, stack_base: null }), ['one.txt', 'two.txt']);
  const b = agent('w2');
  await c.clone.make(b);
  await c.clone.checkout(b, d1.branch, { fetch: false });
  await assert.rejects(c.clone.stack(b, [['api', d1.branch], ['db', d3.branch]]), e => e.conflict === 'db');
  assert.equal(c.head(b), c.tip(d1.branch));
});

test('checkout with fetch: a clone moves to another branch\'s latest head; commits lists a range', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('w1'), r = agent('r1', { role: 'review' });
  await started(c, a);
  await started(c, r);
  c.commit(a, { 'x.txt': 'x\n' });
  const sha = await c.clone.push(a);
  await c.clone.checkout(r, a.branch);
  assert.equal(c.head(r), sha);
  assert.equal(c.git(r, 'rev-parse', '--abbrev-ref', 'HEAD'), 'hl/r1');
  assert.deepEqual(await c.clone.commits(r, 'origin/main..HEAD'), [sha]);
});

test('lsFiles lists tracked files and diff defaults to changeRange', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('w1');
  await started(c, a);
  c.commit(a, { 'src/a.mjs': 'export const a = 1;\n', 'test/a.test.mjs': 'test("a", () => {});\n' });
  const tracked = await c.clone.lsFiles(a);
  assert.deepEqual(tracked, ['README.md', 'src/a.mjs', 'test/a.test.mjs']);
  const patch = await c.clone.diff(a, undefined, { context: 0 });
  assert.match(patch, /\+export const a = 1;/);
  assert.match(patch, /\+test\("a"/);
});

test('dirtyFiles preserves an unstaged path, both rename paths and individual untracked files', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('dirty-paths');
  await started(c, a);
  c.commit(a, { 'src/first.mjs': 'old value', 'src/old → name.mjs': 'renamed file' });
  c.dirty(a, 'src/first.mjs', 'new value');
  git(c.path(a), 'mv', 'src/old → name.mjs', 'test renamed.mjs');
  c.dirty(a, 'test/nested/new\nfile.test.mjs', 'test content');
  assert.deepEqual((await c.clone.dirtyFiles(a)).sort(), [
    'src/first.mjs', 'src/old → name.mjs', 'test renamed.mjs', 'test/nested/new\nfile.test.mjs',
  ]);
});

test('hostAdapter: git in the slot\'s container with the repo\'s auth env; fresh clones the repo\'s URL; remove and ls-remote', async () => {
  const calls = [];
  const host = { workRoot: '/hl/work', async run(slot, argv, opts = {}) { calls.push([slot, argv.join(' '), opts.env?.TOKEN, ...(opts.env?.GIT_EDITOR ? [opts.env.GIT_EDITOR, opts.timeout] : [])]); if (argv[0] === 'test') throw new Error('absent'); return { stdout: argv[1] === 'ls-remote' ? `${'a'.repeat(40)}\trefs/heads/main\n` : ' out \n' }; } };
  const io = hostAdapter({ host, url: (a) => `https://github.com/${a.repo}.git`, env: async () => ({ TOKEN: 't' }) });
  const a = agent('w1', { repo: 'gitgiant/demo' });
  assert.equal(await io.git(a, ['rev-parse', 'HEAD']), 'out');
  await io.git(a, ['status'], { env: { GIT_EDITOR: 'true' }, timeout: 5 });
  await io.fresh(a);
  assert.equal(await io.exists(a), false);
  await io.remove(a);
  assert.equal(await createClone(io).remoteHead(a, 'main'), 'a'.repeat(40));
  // fresh clones beside the place, renames it in and removes what is left of the temp dir
  const tidy = calls.map(c => c.map(x => (typeof x === 'string' ? x.replace(/\/hl\/work\/w1\.cloning-\w+/g, 'TMP') : x)));
  assert.deepEqual(tidy, [
    ['w1', 'git -C /hl/work/w1 rev-parse HEAD', 't'],
    ['w1', 'git -C /hl/work/w1 status', 't', 'true', 5],
    ['w1', 'mkdir -p /hl/work', undefined],
    ['w1', 'git clone --quiet https://github.com/gitgiant/demo.git TMP', 't'],
    ['w1', 'rm -rf /hl/work/w1', undefined],
    ['w1', 'mv TMP /hl/work/w1', undefined],
    ['w1', 'rm -rf TMP', undefined],
    ['w1', 'test -e /hl/work/w1', undefined],
    ['w1', 'rm -rf /hl/work/w1', undefined],
    ['w1', 'git ls-remote https://github.com/gitgiant/demo.git refs/heads/main', 't'],
  ]);
});

test('rebase: resolve callback finishes union hunks; onConflict captures hunks before abort; logRange lists commits', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('w1');
  c.land({ 'src/x.mjs': "import { a } from './a.mjs';\n\nexport const v = 0;\n" }, { message: 'seed' });
  await started(c, a);
  c.commit(a, { 'src/x.mjs': "import { a } from './a.mjs';\nimport { mine } from './mine.mjs';\n\nexport const v = 0;\n" }, 'mine');
  c.land({ 'src/x.mjs': "import { a } from './a.mjs';\nimport { base } from './base.mjs';\n\nexport const v = 0;\n" }, { message: 'add base (#9)\n\nDetails.' });
  await c.clone.fetch(a, 'main');
  const { resolveConflictText } = await import('../src/rebasebrief.mjs');
  assert.equal(await c.clone.rebase(a, { resolve: (f, text) => resolveConflictText(f, text) }), 'clean');
  assert.equal(c.git(a, 'show', 'HEAD:src/x.mjs'), "import { a } from './a.mjs';\nimport { base } from './base.mjs';\nimport { mine } from './mine.mjs';\n\nexport const v = 0;");

  // Real conflict captures hunks via onConflict and aborts.
  const b = agent('w2');
  await started(c, b);
  const before = c.commit(b, { 'src/x.mjs': "import { a } from './a.mjs';\nimport { base } from './base.mjs';\n\nexport const v = 1;\n" }, 'edit v=1');
  c.land({ 'src/x.mjs': "import { a } from './a.mjs';\nimport { base } from './base.mjs';\n\nexport const v = 2;\n" }, { message: 'edit v=2 (#10)\n\nWhy: needed 2.' });
  await c.clone.fetch(b, 'main');
  let captured = [];
  assert.equal(await c.clone.rebase(b, { resolve: (f, text) => resolveConflictText(f, text), onConflict: (list) => { captured = list; } }), 'conflict');
  assert.equal(c.head(b), before);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].file, 'src/x.mjs');
  assert.match(captured[0].hunks, /export const v = 1/);
  assert.match(captured[0].hunks, /export const v = 2/);

  const mb = await c.clone.forkPoint(b, before);
  const commits = await c.clone.logRange(b, `${mb}..origin/main`, ['src/x.mjs']);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].subject, 'edit v=2 (#10)');
  assert.equal(commits[0].body, 'Why: needed 2.');
});

test('fresh over a half-made clone: the place becomes a whole clone, no temp dir is left beside it', async () => {
  const c = tempClones({ work: () => false });
  const a = agent('w3');
  mkdirSync(join(c.path(a), '.git'), { recursive: true }); // what a clone cut short leaves: no config
  await c.clone.make(a);
  assert.equal(await c.clone.presence(a), 'clone');
  assert.equal(await c.clone.defaultBranch(a), 'main');
  const parent = join(c.path(a), '..');
  assert.deepEqual(readdirSync(parent).filter(n => n.includes('.cloning-')), []);
});
