/**
 * Gate test selection (PRD "Test audit and a leaner gate", picked 3): a PR's gate runs the test files reachable from
 * its changed files through the static import graph of the repo. The full suite runs instead when the change is
 * broad (`gateFullOn`), in `bin/`, a test helper, or a file nothing imports (templates, prompts, migrations, docs).
 * Pure over file contents, so the runner (inside the container) and the tests share it.
 */
import { readdirSync } from 'node:fs';
import { join, posix } from 'node:path';

/** The broad modules: a change to one of these runs the full suite. A trailing "/" matches a directory. */
export const GATE_FULL_ON = ['src/core.mjs', 'src/db.mjs', 'src/server.mjs', 'package.json'];

/** Directories the import graph covers. Anything else changed (docs, PRD.md) is "nothing imports it": the full suite. */
const ROOTS = ['src', 'bin', 'web', 'scripts', 'test'];
const CODE = /\.(mjs|js|cjs)$/;
const SKIP = new Set(['node_modules', '.git', '.codegraph', '.worktrees', 'coverage']);

/** A test file: `*.test.mjs` (any directory the graph covers). */
export const isTest = (f) => /(^|\/)[^/]+\.test\.(mjs|js|cjs)$/.test(f);
/** A test helper or fixture: anything under test/ that is not a test file. */
export const isHelper = (f) => f.startsWith('test/') && !isTest(f);

/** Whether any test file mentions `mdFile` by its repo-relative path or its basename. */
export function testsMention(mdFile, testFiles, read) {
  const base = mdFile.split('/').pop();
  for (const t of testFiles) {
    try {
      const txt = read(t);
      if (txt.includes(mdFile) || txt.includes(base)) return true;
    } catch { /* unreadable */ }
  }
  return false;
}

/**
 * Static module specifiers that name a relative file: `import … from`, `import '…'`, `export … from`,
 * `import('…')` and `require('…')`. Dynamic specifiers built at run time are not seen (the full suite does not
 * cover them either; see PRD).
 */
const SPEC = /(?:\bimport\s+(?:[^'"`;]*?\s+from\s+)?|\bexport\s+[^'"`;]*?\s+from\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\1/g;

/** Every code file the graph covers in `dir`, repo-relative and sorted. */
export function listCode(dir) {
  const out = [];
  const walk = (rel) => {
    let entries;
    try { entries = readdirSync(join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else if (CODE.test(e.name)) out.push(p);
    }
  };
  for (const r of ROOTS) walk(r);
  return out.sort();
}

/** The file a relative specifier names from `from`, among `known` (extension and index.* are tried), or null. */
export function resolveSpec(from, spec, known) {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  for (const c of [base, `${base}.mjs`, `${base}.js`, `${base}.cjs`, `${base}/index.mjs`, `${base}/index.js`]) {
    if (known.has(c)) return c;
  }
  return null;
}

/**
 * The import graph: `files` (repo-relative code files), and `importers`: file → the Set of files that import it.
 * `read(f)` returns a file's text.
 */
export function buildGraph(files, read) {
  const known = new Set(files);
  const importers = new Map();
  for (const f of files) {
    const text = read(f);
    for (const m of text.matchAll(SPEC)) {
      const to = resolveSpec(f, m[2], known);
      if (!to || to === f) continue;
      if (!importers.has(to)) importers.set(to, new Set());
      importers.get(to).add(f);
    }
  }
  return { files, importers };
}

const full = (why) => ({ full: true, why });

/**
 * What a gate runs for `changed` (repo-relative paths): `{ full: false, tests, selected }` with the test files that
 * reach a change, or `{ full: true, why }` for the full suite.
 * `read` is a function to read file contents for markdown-file grep (optional).
 */
export function selectTests({ changed, graph, gateFullOn = GATE_FULL_ON, read }) {
  if (!changed.length) return full('no changed files');
  const known = new Set(graph.files);
  const testFiles = graph.files.filter(isTest);
  // First pass: check conditions that short-circuit to full suite
  for (const f of changed) {
    const broad = gateFullOn.find(g => (g.endsWith('/') ? f.startsWith(g) : f === g));
    if (broad) return full(`${f} is broad`);
    if (f.startsWith('bin/')) return full(`${f} is in bin/`);
    if (f.endsWith('.md')) continue; // skip markdown for now
    if (isHelper(f)) return full(`${f} is a test helper`);
    if (!known.has(f)) return full(`${f} is not code the import graph covers`);
    if (!isTest(f) && !graph.importers.get(f)?.size) return full(`${f} is imported by nothing`);
  }
  const codeFiles = changed.filter(f => !f.endsWith('.md'));
  if (codeFiles.length) {
    // Code present: do normal graph traversal; markdown is ignored.
    const tests = new Set();
    for (const f of codeFiles) {
      if (isTest(f)) { tests.add(f); continue; }
      const seen = new Set([f]), queue = [f];
      while (queue.length) {
        for (const i of graph.importers.get(queue.shift()) || []) {
          if (seen.has(i)) continue;
          seen.add(i); queue.push(i);
          if (isTest(i)) tests.add(i);
        }
      }
    }
    if (tests.size) {
      const all = graph.files.filter(isTest).length;
      return { full: false, tests: [...tests].sort(), selected: `gate: ${tests.size} of ${all} files` };
    }
    return full('no test imports the change');
  }
  // Only markdown changed: grep test files for references to this markdown file.
  const matching = [];
  for (const f of changed) {
    if (!f.endsWith('.md')) continue;
    const base = f.split('/').pop();
    for (const t of testFiles) {
      try {
        const txt = read ? read(t) : '';
        if (txt.includes(f) || txt.includes(base)) matching.push(t);
      } catch { /* unreadable */ }
    }
  }
  if (matching.length) {
    return { full: false, tests: [...new Set(matching)].sort(), selected: `gate: ${matching.length} of ${testFiles.length} files` };
  }
  // No test mentions any markdown file — empty selection, gate passes without running.
  const all = graph.files.filter(isTest).length;
  return { full: false, tests: [], selected: `gate: 0 of ${all} files — no test mentions the markdown file` };
}

/**
 * What a full run on main came to: 'pass'; 'red' (tests ran and some failed); 'error' (it did not check out, or ran
 * no tests, so nothing was learned about main: logged, not raised as `[main-red]`).
 */
export function mainRunOutcome(report) {
  if (report.status === 'error' || (report.passed || 0) + (report.failed || 0) + (report.skipped || 0) === 0) return 'error';
  return report.status === 'pass' ? 'pass' : 'red';
}

/** The `[main-red]` note for a failed full run on main: what failed, and the job to read. */
export function mainRedNote({ repo, branch, sha, job, summary }) {
  return `[main-red] ${repo} ${branch || 'main'} at ${String(sha).slice(0, 8)}: full suite ${summary}; \`hauptling test get ${job}\``;
}
