import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detect, fill } from '../src/detect.mjs';
import { focusedTestCommand, guardCommand } from '../src/guard.mjs';

function checkout(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-detect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}

test('detects CMake and expands an optional CTest regex as one argument', (t) => {
  const dir = checkout(t, { 'CMakeLists.txt': '', Makefile: 'test:\n' });
  const cfg = detect(dir);
  assert.deepEqual(cfg.install, ['sh', '-c', 'cmake -B build -G Ninja && cmake --build build']);
  assert.equal(cfg.junit, '{junit}');
  const full = ['ctest', '--test-dir', 'build', '--output-junit', '/out.xml'];
  assert.deepEqual(fill(cfg.test, { junit: '/out.xml', selector: '  ' }), full);
  assert.deepEqual(fill(cfg.test, { junit: '/out.xml', selector: '^api (list|get)$' }), [...full, '-R', '^api (list|get)$']);
});

test('detects the Makefile test target before check and skips assignments and comments', (t) => {
  const dir = checkout(t, { Makefile: 'check:\n\t@true\ntest : check\n' });
  assert.deepEqual(detect(dir), { install: null, test: ['make', 'test'], source: 'auto' });
  writeFileSync(join(dir, 'Makefile'), 'test := value\n# test:\n  verify check::\n\t@true\n');
  assert.deepEqual(detect(dir), { install: null, test: ['make', 'check'], source: 'auto' });
  writeFileSync(join(dir, 'Makefile'), 'all:\n\t@echo test:\n');
  assert.deepEqual(detect(dir), { install: null, test: null, source: 'auto' });
});

test('detection orders Node, uv, Poetry, plain Python, Cargo, Go, CMake, and Make', (t) => {
  const dir = checkout(t, {
    'package.json': '{}', 'uv.lock': '', 'poetry.lock': '', 'requirements.txt': '',
    'Cargo.toml': '', 'go.mod': '', 'CMakeLists.txt': '', Makefile: 'test:\n',
  });
  const commands = [
    ['package.json', 'npm'], ['uv.lock', 'uv'], ['poetry.lock', 'env'], ['requirements.txt', '.venv/bin/python'],
    ['Cargo.toml', 'cargo'], ['go.mod', 'go'], ['CMakeLists.txt', 'ctest'], ['Makefile', 'make'],
  ];
  for (const [marker, command] of commands) {
    assert.equal(detect(dir).test[0], command, marker);
    rmSync(join(dir, marker));
  }
});

test('detects uv and Poetry installs with JUnit-capable pytest commands', (t) => {
  const dir = checkout(t, { 'uv.lock': '', 'poetry.lock': '', 'pyproject.toml': '' });
  const opts = { junit: '/out.xml', selector: 'tests/test_api.py::test_get' };
  const args = ['pytest', '--junitxml=/out.xml', 'tests/test_api.py::test_get'];
  const uv = detect(dir);
  assert.equal(uv.deps, 'python');
  assert.equal(uv.junit, '{junit}');
  assert.deepEqual(uv.install, ['uv', 'sync', '--frozen']);
  assert.deepEqual(fill(uv.test, opts), ['uv', 'run', ...args]);

  rmSync(join(dir, 'uv.lock'));
  const poetry = detect(dir);
  const launcher = ['env', 'POETRY_VIRTUALENVS_IN_PROJECT=true', 'POETRY_VIRTUALENVS_CREATE=true', 'poetry'];
  assert.equal(poetry.deps, 'python');
  assert.equal(poetry.junit, '{junit}');
  assert.deepEqual(poetry.install, [...launcher, 'install', '--no-interaction']);
  assert.deepEqual(fill(poetry.test, opts), [...launcher, 'run', ...args]);
});

test('plain Python installs into .venv from requirements, project metadata or pytest alone', (t) => {
  const dir = checkout(t, { 'requirements.txt': '', 'pyproject.toml': '', 'setup.py': '', 'pytest.ini': '' });
  const install = 'uv venv && uv pip install --python .venv/bin/python';
  for (const [marker, packages] of [
    ['requirements.txt', '-r requirements.txt'], ['pyproject.toml', '-e .'], ['setup.py', '-e .'], ['pytest.ini', 'pytest'],
  ]) {
    const cfg = detect(dir);
    assert.equal(cfg.deps, 'python', marker);
    assert.equal(cfg.junit, '{junit}', marker);
    assert.deepEqual(cfg.install, ['sh', '-c', `${install} ${packages}`], marker);
    assert.deepEqual(fill(cfg.test, { junit: '/out.xml' }), ['.venv/bin/python', '-m', 'pytest', '--junitxml=/out.xml'], marker);
    rmSync(join(dir, marker));
  }
});

test('the shared guard rejects CTest, Make and uv full runs and records focused tests', (t) => {
  const dir = checkout(t, { 'CMakeLists.txt': '' });
  for (const command of [
    'ctest', 'ctest --test-dir build -C Release --output-junit out.xml', "ctest -R ''",
    'make test -j 2', 'make check BUILD=debug', 'uv run pytest -x -q --junitxml out.xml', 'uv run pytest tests/',
  ]) {
    assert.equal(guardCommand(command, { cwd: dir })?.rule, 'full-test', command);
    assert.equal(focusedTestCommand(command, dir), false, command);
  }
  for (const command of [
    "ctest -R '^api[12]$' --test-dir build --output-on-failure", 'ctest --tests-regex=api',
    'uv run pytest -x -q tests/test_api.py', "uv run pytest -k 'api or routes'",
  ]) {
    assert.equal(guardCommand(command, { cwd: dir }), null, command);
    assert.equal(focusedTestCommand(command, dir), true, command);
  }
  for (const command of ['ctest -N --test-dir build', 'make build']) {
    assert.equal(guardCommand(command, { cwd: dir }), null, command);
    assert.equal(focusedTestCommand(command, dir), false, command);
  }
});

test('the shared guard recognises the Poetry and plain Python venv commands', (t) => {
  const dir = checkout(t, { 'poetry.lock': '', 'pytest.ini': '' });
  const full = (command) => guardCommand(command, { cwd: dir })?.rule;
  assert.equal(full('poetry run pytest -q'), 'full-test');
  assert.equal(full('env POETRY_VIRTUALENVS_IN_PROJECT=true poetry run pytest'), 'full-test');
  assert.equal(full('pytest -x -q'), 'full-test');
  assert.equal(focusedTestCommand('poetry run pytest tests/test_api.py', dir), true);
  rmSync(join(dir, 'poetry.lock'));
  assert.equal(full('.venv/bin/python -m pytest -q'), 'full-test');
  assert.equal(full('.venv/bin/pytest -q'), 'full-test');
  assert.equal(focusedTestCommand('.venv/bin/python -m pytest tests/test_api.py', dir), true);
});
