import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRebaseBrief, extractConflictHunks, resolveConflictText } from '../src/rebasebrief.mjs';

test('resolveConflictText: JS/TS import block add-only hunk keeps ours then theirs, deduplicated', () => {
  const text = [
    '// header comment',
    "import { a } from './a.mjs';",
    '<<<<<<< HEAD',
    "import { b } from './b.mjs';",
    "import { shared } from './shared.mjs';",
    '||||||| base',
    '=======',
    "import { shared } from './shared.mjs';",
    "import { c } from './c.mjs';",
    '>>>>>>> work',
    '',
    'export const x = 1;',
  ].join('\n');
  const resolved = resolveConflictText('src/core.mjs', text);
  assert.equal(resolved, [
    '// header comment',
    "import { a } from './a.mjs';",
    "import { b } from './b.mjs';",
    "import { shared } from './shared.mjs';",
    "import { c } from './c.mjs';",
    '',
    'export const x = 1;',
  ].join('\n'));
});

test('resolveConflictText: rejects edits to existing imports, code outside preamble, or non-JS files without union', () => {
  // Edited base import line: not add-only.
  const edited = [
    '<<<<<<< HEAD',
    "import { a, b } from './a.mjs';",
    '||||||| base',
    "import { a } from './a.mjs';",
    '=======',
    "import { a, c } from './a.mjs';",
    '>>>>>>> work',
  ].join('\n');
  assert.equal(resolveConflictText('src/app.mjs', edited), null);

  // Import-like line after code statement: not top-of-module import block.
  const afterCode = [
    'const x = 1;',
    '<<<<<<< HEAD',
    "import { b } from './b.mjs';",
    '||||||| base',
    '=======',
    "import { c } from './c.mjs';",
    '>>>>>>> work',
  ].join('\n');
  assert.equal(resolveConflictText('src/app.mjs', afterCode), null);

  // Non-JS file without union: rejected.
  const md = [
    '# Log',
    '<<<<<<< HEAD',
    '- item A',
    '||||||| base',
    '=======',
    '- item B',
    '>>>>>>> work',
  ].join('\n');
  assert.equal(resolveConflictText('CHANGELOG.md', md, { union: false }), null);
});

test('resolveConflictText: unionGlobs (union: true) resolves add-only hunks and rejects overlapping edits', () => {
  const appended = [
    '# Changelog',
    '<<<<<<< HEAD',
    '- feat A',
    '',
    'details A',
    '||||||| base',
    '=======',
    '- feat B',
    '',
    'details B',
    '>>>>>>> work',
  ].join('\n');
  assert.equal(resolveConflictText('CHANGELOG.md', appended, { union: true }), [
    '# Changelog',
    '- feat A',
    '',
    'details A',
    '- feat B',
    '',
    'details B',
  ].join('\n'));

  const edited = [
    '<<<<<<< HEAD',
    'line edited by base',
    '||||||| base',
    'original line',
    '=======',
    'line edited by branch',
    '>>>>>>> work',
  ].join('\n');
  assert.equal(resolveConflictText('CHANGELOG.md', edited, { union: true }), null);
});

test('extractConflictHunks and buildRebaseBrief include hunks, both PR descriptions, Decisions and why, and test instructions', () => {
  const text = ['a', 'b', 'c', 'd', '<<<<<<< HEAD', 'base edit', '||||||| base', 'orig', '=======', 'branch edit', '>>>>>>> work', 'e', 'f'].join('\n');
  const hunks = extractConflictHunks(text, { context: 1 });
  assert.match(hunks, /@@ lines 4-12 @@/);
  assert.match(hunks, /base edit/);
  assert.match(hunks, /branch edit/);

  const brief = buildRebaseBrief({
    impl: { id: 'claude_sonnet_abc12', title: 'Add foo', branch: 'hl/claude_sonnet_abc12', base: 'main', pr_number: 42 },
    conflicts: [{ file: 'src/app.mjs', hunks }],
    ownPr: { title: 'Add foo', body: 'Implements foo.\n\n## Decisions and why\nUsed Map for O(1) lookup.' },
    basePrs: [{ number: 41, title: 'Refactor app', body: 'Cleaned up app.\n\n## Decisions and why\nKept sync API.' }],
    testCfg: { test: ['node', '--test', '{selector}'] },
    gateFailure: 'container tests 1 failed',
  });
  assert.match(brief, /# Rebase: Add foo/);
  assert.match(brief, /If `\.hauptling\/decisions\.md` conflicts, merge the independent notes from both sides/);
  assert.match(brief, /Do not run `git checkout --ours` or `--theirs` on it/);
  assert.match(brief, /Do not choose one whole side or discard either side's intent/);
  assert.match(brief, /Used Map for O\(1\) lookup/);
  assert.match(brief, /PR #41: Refactor app/);
  assert.match(brief, /Kept sync API/);
  assert.match(brief, /node --test \{selector\}/);
  assert.match(brief, /Then run the affected tests on the resulting HEAD; earlier test results do not count after a conflict resolution/);
  assert.match(brief, /Include the tested HEAD SHA in your report/);
  assert.match(brief, /### `src\/app\.mjs`/);
  assert.match(brief, /container tests 1 failed/);
});

test('buildRebaseBrief directs rebasers to inspect marker ranges and use a range patch after exact-text mismatch', () => {
  const brief = buildRebaseBrief({
    impl: { id: 'local_qwen_abc12', title: 'Fix widget', branch: 'hl/local_qwen_abc12', base: 'main' },
    conflicts: [{ file: 'src/app.mjs', hunks: '@@ lines 1-5 @@\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> work' }],
  });
  assert.match(brief, /After the first exact-text edit mismatch on a conflict hunk, stop retrying whitespace-sensitive replacements/);
  assert.match(brief, /inspect the actual conflict marker line numbers/);
  assert.match(brief, /apply a line-range patch anchored to those marker lines/);
  assert.match(brief, /check the resolved hunk and any remaining markers before continuing/);
});

test('buildRebaseBrief makes rebasers pick test suites from the final base-to-HEAD changed paths, including changed test files', () => {
  const brief = buildRebaseBrief({
    impl: { id: 'local_qwen_abc12', title: 'Fix widget', branch: 'hl/local_qwen_abc12', base: 'main' },
    conflicts: [{ file: 'src/app.mjs', hunks: '@@ lines 1-5 @@\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> work' }],
  });
  assert.match(brief, /git diff --name-only origin\/main\.\.\.HEAD/);
  assert.match(brief, /not just the files that conflicted or the tests you saw first/);
  assert.match(brief, /Before choosing tests, list every path the branch changes/);
  assert.match(brief, /include every changed test file in the run/);
  assert.match(brief, /`report` pushes the branch, so do not push separately/);
});
