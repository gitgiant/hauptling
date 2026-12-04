// Gate test selection (src/affected.mjs, PRD "Test audit and a leaner gate", picked 3): the import graph, the
// full-suite rules, and the [main-red] note. The runner's gateSelect reads a clone; checked on a temp tree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GATE_FULL_ON, buildGraph, listCode, mainRedNote, mainRunOutcome, resolveSpec, selectTests } from '../src/affected.mjs';
import { gateSelect } from '../src/runner.mjs';

/** A graph from a { file: source } map. */
const graphOf = (tree) => buildGraph(Object.keys(tree).sort(), (f) => tree[f]);

const TREE = {
  'src/a.mjs': "import { b } from './b.mjs';\nexport const a = b;",
  'src/b.mjs': "export const b = 1;",
  'src/c.mjs': "export { x } from './b.mjs';",
  'src/d.mjs': "import './b.mjs';",
  'src/lazy.mjs': "export const load = () => import('./b.mjs');",
  'src/old.mjs': "const b = require('./b.mjs');",
  'src/core.mjs': "import { a } from './a.mjs';",
  'src/leaf.mjs': "export const z = 0;",
  'bin/hauptling.mjs': "import { a } from '../src/a.mjs';",
  'test/a.test.mjs': "import { a } from '../src/a.mjs';",
  'test/b.test.mjs': "import { c } from '../src/c.mjs';",
  'test/helper.mjs': "export const h = 1;",
  'test/leaf.test.mjs': "import { z } from '../src/leaf.mjs';",
  'test/lazy.test.mjs': "import { load } from '../src/lazy.mjs';",
  'test/both.test.mjs': "import { h } from './helper.mjs';",
  'web/dashboard/app.js': "export const app = 1;",
};

test('import graph: static, re-export, side-effect, dynamic and require specifiers all count; packages do not', () => {
  const g = graphOf({ ...TREE, 'src/pkg.mjs': "import fs from 'node:fs';\nimport x from 'left-pad';" });
  for (const f of ['src/c.mjs', 'src/d.mjs', 'src/lazy.mjs', 'src/old.mjs']) assert.ok(g.importers.get('src/b.mjs').has(f), f);
  assert.equal(g.importers.get('src/pkg.mjs'), undefined);
  assert.deepEqual([...g.importers.get('src/a.mjs')].sort(), ['bin/hauptling.mjs', 'src/core.mjs', 'test/a.test.mjs']);
});

test('resolveSpec: extension, index and directory forms; a missing file is no edge', () => {
  const known = new Set(['src/pi/index.mjs', 'src/x.js', 'src/y.mjs']);
  assert.equal(resolveSpec('src/q.mjs', './x', known), 'src/x.js');
  assert.equal(resolveSpec('src/q.mjs', './pi', known), 'src/pi/index.mjs');
  assert.equal(resolveSpec('src/pi/k.mjs', '../y.mjs', known), 'src/y.mjs');
  assert.equal(resolveSpec('src/q.mjs', './nope.mjs', known), null);
});

test('a leaf change selects the test files that reach it, transitively, and no others', () => {
  const r = selectTests({ changed: ['src/b.mjs'], graph: graphOf(TREE) });
  assert.equal(r.full, false);
  // b is imported by c, d, lazy, old; a imports b (so test/a reaches it); c is re-exported to test/b; lazy is a dynamic import
  assert.deepEqual(r.tests, ['test/a.test.mjs', 'test/b.test.mjs', 'test/lazy.test.mjs']);
  assert.equal(r.selected, 'gate: 3 of 5 files');
});

test('a change to a file no test reaches runs the full suite, as does nothing changed', () => {
  const g = graphOf({ 'src/orphan.mjs': 'export const o = 1;', 'src/x.mjs': 'export const x = 1;', 'test/x.test.mjs': "import '../src/x.mjs';" });
  assert.deepEqual(selectTests({ changed: ['src/orphan.mjs'], graph: g }), { full: true, why: 'src/orphan.mjs is imported by nothing' });
  assert.equal(selectTests({ changed: [], graph: g }).full, true);
});

test('broad modules, bin/, test helpers, and files the graph does not cover run the full suite', () => {
  const g = graphOf(TREE);
  for (const f of ['src/core.mjs', 'src/db.mjs', 'src/server.mjs', 'package.json', 'bin/hauptling.mjs', 'test/helper.mjs', 'web/dashboard/app.js']) {
    const r = selectTests({ changed: [f], graph: g });
    assert.equal(r.full, true, f);
    assert.match(r.why, new RegExp(f.replace(/[.*]/g, '\\$&')));
  }
  assert.ok(GATE_FULL_ON.includes('src/core.mjs') && GATE_FULL_ON.includes('package.json'), 'the shipped default');
});

test('markdown: no test mentions the file → empty selection; a test that references it → that test', () => {
  const tree = { ...TREE, 'PRD.md': '# Project', 'README.md': '# README',
    'test/a.test.mjs': "import { a } from '../src/a.mjs';\n// checks PRD.md drift" };
  const g = graphOf(tree);
  // PRD.md alone: no test mentions it → empty selection (gate passes without run)
  const r = selectTests({ changed: ['PRD.md'], graph: g });
  assert.equal(r.full, false);
  assert.equal(r.tests.length, 0);
  assert.match(r.selected, /no test mentions the markdown file/);
  // README.md alone: same
  assert.equal(selectTests({ changed: ['README.md'], graph: g }).tests.length, 0);
  // test/a references 'PRD.md' by basename → PRD.md selects test/a
  assert.deepEqual(selectTests({ changed: ['PRD.md'], graph: g, read: (f) => tree[f] || '' }).tests, ['test/a.test.mjs']);
  // docs/x.md: no test mentions it → empty selection
  const g2 = graphOf({ ...TREE, 'docs/x.md': 'notes' });
  assert.equal(selectTests({ changed: ['docs/x.md'], graph: g2 }).tests.length, 0);
});

test('markdown plus code: code takes priority, markdown is ignored', () => {
  const tree = { ...TREE, 'PRD.md': '# Project',
    'test/a.test.mjs': "import { a } from '../src/a.mjs';\n// PRD.md" };
  const g = graphOf(tree);
  // PRD.md + src/leaf.mjs: only leaf's test (code), test/a (markdown) is ignored
  const r = selectTests({ changed: ['PRD.md', 'src/leaf.mjs'], graph: g, read: (f) => tree[f] || '' });
  assert.equal(r.full, false);
  assert.ok(r.tests.includes('test/leaf.test.mjs'), 'code test included');
  assert.ok(!r.tests.includes('test/a.test.mjs'), 'markdown-matched test excluded when code present');
});

test('a changed test file runs itself; a mix of test and source adds up; a broad file in the mix wins', () => {
  const g = graphOf(TREE);
  assert.deepEqual(selectTests({ changed: ['test/leaf.test.mjs'], graph: g }).tests, ['test/leaf.test.mjs']);
  const mix = selectTests({ changed: ['test/leaf.test.mjs', 'src/leaf.mjs'], graph: g });
  assert.deepEqual(mix.tests, ['test/leaf.test.mjs']);
  assert.equal(selectTests({ changed: ['test/leaf.test.mjs', 'src/core.mjs'], graph: g }).full, true);
});

test('no test reaches the change: the full suite (a fallback, not an empty run)', () => {
  const g = graphOf({ 'src/only.mjs': 'export const o = 1;', 'src/user.mjs': "import './only.mjs';", 'test/none.test.mjs': 'test("x", () => {});' });
  assert.equal(selectTests({ changed: ['src/only.mjs'], graph: g }).why, 'no test imports the change');
});

test('gateFullOn: a configured file or directory (trailing /) runs the full suite; the defaults are replaced by it', () => {
  const g = graphOf(TREE);
  assert.equal(selectTests({ changed: ['src/leaf.mjs'], graph: g, gateFullOn: ['src/leaf.mjs'] }).full, true);
  assert.equal(selectTests({ changed: ['src/leaf.mjs'], graph: g, gateFullOn: ['src/a'] }).full, false, 'a path prefix without / is not a directory');
  assert.equal(selectTests({ changed: ['src/leaf.mjs'], graph: g, gateFullOn: ['src/'] }).full, true);
  assert.equal(selectTests({ changed: ['src/a.mjs'], graph: g, gateFullOn: [] }).full, false, 'an empty list leaves a to the import graph');
  assert.equal(selectTests({ changed: ['src/a.mjs'], graph: g }).full, false, 'the default list does not name a');
});

test('a full run on main: red only when tests ran and some failed; a checkout error or no tests is an error to log', () => {
  assert.equal(mainRunOutcome({ status: 'pass', passed: 3, failed: 0, skipped: 0 }), 'pass');
  assert.equal(mainRunOutcome({ status: 'fail', passed: 2, failed: 1, skipped: 0 }), 'red');
  assert.equal(mainRunOutcome({ status: 'error', passed: 0, failed: 0, skipped: 0, notes: 'checkout failed: reference is not a tree' }), 'error');
  assert.equal(mainRunOutcome({ status: 'fail', passed: 0, failed: 0, skipped: 0 }), 'error', 'a run with no tests is not red');
  assert.equal(mainRunOutcome({ status: 'pass', passed: 0, failed: 0, skipped: 0 }), 'error');
});

test('[main-red] note: the repo, branch, commit, what ran and the job to read', () => {
  assert.equal(mainRedNote({ repo: 'o/r', branch: 'main', sha: 'abcdef1234567', job: 't_1', summary: 'fail: 2 passed, 1 failed' }),
    '[main-red] o/r main at abcdef12: full suite fail: 2 passed, 1 failed; `hauptling test get t_1`');
});

test('gateSelect on a tree: the picked files, the selection line, and the full-suite reason', () => {
  const dir = mkdtempSync(join(tmpdir(), 'affected-'));
  try {
    for (const [f, text] of Object.entries(TREE)) { mkdirSync(join(dir, dirname(f)), { recursive: true }); writeFileSync(join(dir, f), text); }
    const list = join(dir, 'changed.txt');
    const run = (files) => { writeFileSync(list, files.join('\n')); return gateSelect(dir, list, GATE_FULL_ON); };
    const picked = run(['src/leaf.mjs']);
    assert.equal(picked.selector, 'test/leaf.test.mjs');
    assert.equal(picked.selected, `gate: 1 of ${listCode(dir).filter(f => /\.test\.mjs$/.test(f)).length} files`);
    assert.equal(run(['src/core.mjs']).selector, undefined);
    assert.match(run(['src/core.mjs']).selected, /^full suite: src\/core\.mjs is broad$/);
    assert.match(run(['docs/notes.md']).selected, /no test mentions the markdown file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('smoke: a change to the selection module itself selects this file in the real repo', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const list = join(mkdtempSync(join(tmpdir(), 'affected-')), 'changed.txt');
  writeFileSync(list, 'src/affected.mjs\n');
  try {
    const picked = gateSelect(root, list, GATE_FULL_ON);
    assert.ok(picked.selector.split(' ').includes('test/affected.test.mjs'), picked.selected);
  } finally { rmSync(dirname(list), { recursive: true, force: true }); }
});
