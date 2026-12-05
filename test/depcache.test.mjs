import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cacheMode, depKey, manifestFiles, prepare, promote, safeRel, treeDirs } from '../src/depcache.mjs';
import { detect, fill } from '../src/detect.mjs';
import { execTests } from '../src/runner.mjs';

// Faster test loop, stages 2 and 3 (PRD): the dependency cache, shards and selection, with real commands.

const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const put = (dir, files) => { for (const [f, c] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), typeof c === 'string' ? c : JSON.stringify(c)); } };
const copy = async (src, dst) => { execFileSync('cp', ['-a', `${src}/.`, dst]); };

test('manifests, key and trees', () => {
  const dir = tmp('hl-dc-');
  put(dir, { 'package.json': { name: 'x', devDependencies: { vitest: '1' } }, 'package-lock.json': '{}', 'packages/a/package.json': '{}', 'node_modules/y/package.json': '{}', 'src/a.js': '', 'requirements-dev.txt': 'x' });
  mkdirSync(join(dir, 'packages/a/node_modules'), { recursive: true });
  assert.deepEqual(manifestFiles(dir), ['package-lock.json', 'package.json', 'packages/a/package.json', 'requirements-dev.txt'], 'node_modules skipped');
  const cfg = detect(dir);
  assert.equal(cfg.deps, 'node');
  const key = depKey(dir, { image: 'img:1', cfg });
  assert.equal(depKey(dir, { image: 'img:1', cfg }), key, 'stable');
  assert.notEqual(depKey(dir, { image: 'img:2', cfg }), key, 'the image is in it');
  writeFileSync(join(dir, 'src/a.js'), 'changed');
  assert.equal(depKey(dir, { image: 'img:1', cfg }), key, 'source files are not');
  writeFileSync(join(dir, 'package-lock.json'), '{"v":2}');
  assert.notEqual(depKey(dir, { image: 'img:1', cfg }), key, 'the lockfile is');
  assert.deepEqual(treeDirs(dir, cfg), ['node_modules', 'packages/a/node_modules']);
  assert.deepEqual(treeDirs(dir, { cacheDirs: ['packages/a/node_modules', '../etc', '/abs', 'missing'] }), ['packages/a/node_modules'], 'only safe paths that exist');
  assert.equal(safeRel('a/../../b'), null);
  assert.equal(cacheMode({ ...cfg, depCache: false }), null);
  assert.equal(cacheMode({ install: ['make'] }), 'dl', 'a custom install without cacheDirs: download caches only');
  assert.equal(cacheMode({ install: null, deps: 'node' }), null);
  assert.deepEqual(fill(['rel', '{files}', 's={index}/{total}'], { files: ['a', 'b'], index: 2, total: 3 }), ['rel', 'a', 'b', 's=2/3']);
});

test('cargo fetch uses the per-repo download mount without saving an installed tree', async () => {
  const root = tmp('hl-dc-root-');
  const dir = tmp('hl-dc-cargo-');
  put(dir, { 'Cargo.toml': '', 'hauptling.json': { install: ['cargo', 'fetch'] } });
  const cfg = detect(dir);
  assert.deepEqual(cfg.test, ['cargo', 'test', '{selector}']);
  const { cache, docker, exec, save } = await prepare({ root, repo: 'gitgiant/demo', dir, cfg });
  assert.equal(cache, 'dl');
  assert.deepEqual(docker.slice(0, 2), ['-v', `${join(root, 'gitgiant_demo', 'dl')}:/deps`]);
  assert.ok(docker.includes('CARGO_HOME=/deps/cargo'));
  assert.deepEqual(exec, []);
  assert.equal(save, null);
});

test('Python caches the project venv and invalidates it when its lockfile changes', () => {
  const dir = tmp('hl-dc-python-');
  put(dir, { 'uv.lock': 'lock', '.venv/lib/pyproject.toml': 'ignored', '.hauptling-py/pyproject.toml': 'ignored' });
  const cfg = detect(dir);
  assert.equal(cacheMode(cfg), 'tree');
  assert.deepEqual(treeDirs(dir, cfg), ['.venv']);
  assert.deepEqual(manifestFiles(dir), ['uv.lock']);
  const key = depKey(dir, { image: 'img', cfg });
  writeFileSync(join(dir, 'uv.lock'), 'updated lock');
  assert.notEqual(depKey(dir, { image: 'img', cfg }), key);
});

test('miss → the runner saves the tree before tests → promoted; the next job copies it and skips the install', async () => {
  const root = tmp('hl-dc-root-');
  const repo = tmp('hl-dc-repo-');
  // The install writes a tree; the test writes into it too (that must not reach the cache).
  put(repo, { 'hauptling.json': { install: ['node', '-e', "require('fs').mkdirSync('node_modules/dep',{recursive:true});require('fs').writeFileSync('node_modules/dep/i.txt','installed')"], test: ['node', '-e', "require('fs').writeFileSync('node_modules/.cache','test wrote this')"], cacheDirs: ['node_modules'] } });
  const cfg = detect(repo);
  const d1 = await prepare({ root, repo: 'gitgiant/demo', jobId: 't1', dir: repo, image: 'img', cfg, copy });
  assert.equal(d1.cache, 'miss');
  assert.ok(d1.docker.includes('npm_config_cache=/deps/npm'));
  assert.ok(d1.docker.includes('UV_CACHE_DIR=/deps/uv'));
  const out = tmp('hl-dc-art-');
  const r1 = await execTests(repo, { treeOut: d1.save.staging }, out);
  assert.equal(r1.status, 'pass');
  assert.equal(r1.deps, 'saved');
  assert.equal(promote(d1.save), true);
  const tree = join(d1.save.final, 'tree');
  assert.equal(readFileSync(join(tree, 'node_modules/dep/i.txt'), 'utf8'), 'installed');
  assert.equal(existsSync(join(tree, 'node_modules/.cache')), false, 'saved before the tests ran');

  const repo2 = tmp('hl-dc-repo2-');
  put(repo2, { 'hauptling.json': JSON.parse(readFileSync(join(repo, 'hauptling.json'), 'utf8')) });
  const d2 = await prepare({ root, repo: 'gitgiant/demo', jobId: 't2', dir: repo2, image: 'img', cfg: detect(repo2), copy });
  assert.equal(d2.cache, 'hit');
  assert.deepEqual(d2.exec, ['--deps-ready']);
  assert.equal(readFileSync(join(repo2, 'node_modules/dep/i.txt'), 'utf8'), 'installed', 'copied into the checkout');
  const r2 = await execTests(repo2, { depsReady: true }, tmp('hl-dc-art2-'));
  assert.equal(r2.status, 'pass');
  assert.equal(r2.install_s, 0);
  assert.equal(r2.deps, 'cached');
  assert.equal(readFileSync(join(tree, 'node_modules/dep/i.txt'), 'utf8'), 'installed', 'the cache copy is untouched');
  assert.equal(existsSync(join(tree, 'node_modules/.cache')), false);
});

test('an incomplete staging dir is dropped; only three trees are kept', async () => {
  const root = tmp('hl-dc-keep-');
  const repo = tmp('hl-dc-r-');
  const finals = [];
  for (let i = 0; i < 5; i++) {
    put(repo, { 'package.json': { name: 'x', version: String(i) }, 'hauptling.json': { install: ['true'], test: ['true'], cacheDirs: ['node_modules'] } });
    const d = await prepare({ root, repo: 'r', jobId: `j${i}`, dir: repo, image: 'img', cfg: detect(repo), copy });
    if (i === 0) { assert.equal(promote(d.save), false, 'never marked complete'); assert.equal(existsSync(d.save.staging), false); continue; }
    writeFileSync(join(d.save.staging, 'complete.json'), '{}');
    promote(d.save);
    finals.push(d.save.final);
    await new Promise(r => setTimeout(r, 15));
  }
  assert.deepEqual(finals.map(f => existsSync(f)), [false, true, true, true]);
});

test('shards: N processes at once, one merged report', async () => {
  const repo = tmp('hl-shard-');
  const junit = (i, fail) => `<testsuite><testcase name="t${i}a"/><testcase name="t${i}b">${fail ? '<failure message="boom">x</failure>' : ''}</testcase></testsuite>`;
  const script = `const [i, n, out] = process.argv.slice(1); require('fs').writeFileSync(out, ${JSON.stringify(junit('X', false))}.replaceAll('X', i)${''}); if (i === '2') { require('fs').writeFileSync(out, ${JSON.stringify(junit('2', true))}); process.exit(1); }`;
  put(repo, { 'hauptling.json': { test: ['true'], shard: ['node', '-e', script, '{index}', '{total}', '{junit}'], junit: '{junit}' } });
  const r = await execTests(repo, { shards: 3 }, tmp('hl-shard-art-'));
  assert.equal(r.shards, 3);
  assert.equal(r.passed, 5);
  assert.equal(r.failed, 1);
  assert.equal(r.status, 'fail');
  const one = await execTests(repo, { shards: 3, selector: 'only-this' }, tmp('hl-shard-art2-'));
  assert.equal(one.shards, undefined, 'a selected run is not sharded');
});

test('selection: the repo\'s "related" command picks the tests for the changed files; nothing picked runs the full suite', async () => {
  const repo = tmp('hl-sel-');
  put(repo, { 'hauptling.json': { test: ['node', '-e', "require('fs').writeFileSync('ran.txt', process.argv.slice(1).join(','))", '{selector}'], related: ['node', '-e', "for (const f of process.argv.slice(1)) if (f.startsWith('src/')) console.log('test/' + f.slice(4)); console.error('a warning, not a test')", '{files}'] } });
  const art = tmp('hl-sel-art-');
  writeFileSync(join(art, 'changed.txt'), 'src/a.js\nREADME.md\n');
  const r = await execTests(repo, { changedFile: join(art, 'changed.txt') }, art);
  assert.equal(r.status, 'pass');
  assert.equal(r.selected, 'related: 1');
  assert.equal(readFileSync(join(repo, 'ran.txt'), 'utf8'), 'test/a.js');
  writeFileSync(join(art, 'changed.txt'), 'README.md\n');
  const full = await execTests(repo, { changedFile: join(art, 'changed.txt') }, art);
  assert.equal(full.selected, 'full suite');
  assert.equal(readFileSync(join(repo, 'ran.txt'), 'utf8'), '');
});
