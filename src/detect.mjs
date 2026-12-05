import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/*
 * Test commands for a checkout. hauptling.json (optional) overrides any field:
 *   { "install": [argv], "test": [argv], "junit": "path", "gpu": [argv], "gpuMemMB": 6144, "gateGpu": false, "pushToMain": false,
 *     "testConcurrency": 1, "host": [argv], "shard": [argv], "related": [argv], "cacheDirs": ["path"], "depCache": true,
 *     "regenerate": { "<glob>": [argv] }, "unionGlobs": ["<glob>"] }
 * "gpu" is the command for `test request --gpu` (never auto-detected); "gpuMemMB" the free VRAM a GPU job
 * waits for; "gateGpu" makes the merge gate run "gpu" after "test". "testConcurrency" is how many of the repo's
 * CPU test jobs may run at once at most (read from the base branch; unset: as many as the host has room for).
 * "host" is a suite that must run on the host, not in a container (PRD "Host tests in the gate"): the gate and
 * `test request --host` run it there, for repos the host's config.json allows ("hostTests").
 * "shard" runs one part of the full suite ({index} of {total}, from 1; PRD "Faster test loop", stage 3); "related"
 * prints the tests for changed files ({files}), one selector per line. "cacheDirs" names the installed trees of a
 * custom "install" for the dependency cache; "depCache": false turns that cache off (stage 2).
 * "unionGlobs" lists append-only files (globs) whose add-only rebase conflict hunks are resolved by keeping both sides' lines.
 * Placeholders in argv: {selector} (dropped when empty), {junit} (absolute report path), {index}, {total}, {files}.
 * In a ctest command, -R {selector} passes one regex, or drops both arguments for the full suite.
 * Without junit the result comes from the exit code alone.
 */

const read = (p) => JSON.parse(readFileSync(p, 'utf8'));

export function detect(dir) {
  const cfgPath = join(dir, 'hauptling.json');
  const own = existsSync(cfgPath) ? read(cfgPath) : {};
  return { ...auto(dir), ...own, source: existsSync(cfgPath) ? 'hauptling.json' : 'auto' };
}

function auto(dir) {
  const has = (f) => existsSync(join(dir, f));
  if (has('package.json')) {
    const pkg = read(join(dir, 'package.json'));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm';
    const install = pm === 'pnpm' ? ['pnpm', 'install', '--frozen-lockfile'] : pm === 'yarn' ? ['yarn', 'install', '--frozen-lockfile']
      : has('package-lock.json') ? ['npm', 'ci', '--no-audit', '--no-fund'] : ['npm', 'install', '--no-audit', '--no-fund'];
    const exec = pm === 'npm' ? ['npx', '--no-install'] : [pm, 'exec'];
    const script = pkg.scripts?.test || '';
    if (deps.vitest) return { deps: 'node', install, test: [...exec, 'vitest', 'run', '--reporter=junit', '--outputFile={junit}', '{selector}'], junit: '{junit}' };
    if (/node\s+--test/.test(script)) {
      return { deps: 'node', install, test: ['node', '--test', '--test-reporter=junit', '--test-reporter-destination={junit}', '--test-reporter=spec', '--test-reporter-destination=stdout', '{selector}'], junit: '{junit}' };
    }
    if (deps.jest) return { deps: 'node', install, test: [...exec, 'jest', '--ci', '{selector}'] };
    return { deps: 'node', install, test: [pm, 'test'] };
  }
  const pytest = (install, command) => ({
    deps: 'python', install, test: [...command, 'pytest', '--junitxml={junit}', '{selector}'], junit: '{junit}',
  });
  if (has('uv.lock')) return pytest(['uv', 'sync', '--frozen'], ['uv', 'run']);
  if (has('poetry.lock')) {
    const poetry = ['env', 'POETRY_VIRTUALENVS_IN_PROJECT=true', 'POETRY_VIRTUALENVS_CREATE=true', 'poetry'];
    return pytest([...poetry, 'install', '--no-interaction'], [...poetry, 'run']);
  }
  if (has('requirements.txt') || has('pyproject.toml') || has('setup.py') || has('pytest.ini')) {
    const packages = has('requirements.txt') ? '-r requirements.txt' : has('pyproject.toml') || has('setup.py') ? '-e .' : 'pytest';
    return pytest(['sh', '-c', `uv venv && uv pip install --python .venv/bin/python ${packages}`], ['.venv/bin/python', '-m']);
  }
  if (has('Cargo.toml')) return { install: null, test: ['cargo', 'test', '{selector}'] };
  if (has('go.mod')) return { install: null, test: ['go', 'test', '{selector}'], defaultSelector: './...' };
  if (has('CMakeLists.txt')) return {
    install: ['sh', '-c', 'cmake -B build -G Ninja && cmake --build build'],
    test: ['ctest', '--test-dir', 'build', '--output-junit', '{junit}', '-R', '{selector}'],
    junit: '{junit}',
  };
  if (has('Makefile')) {
    const makefile = readFileSync(join(dir, 'Makefile'), 'utf8');
    const rules = makefile.matchAll(/^[ ]*([^#\s:=]+(?:[ \t]+[^#\s:=]+)*)[ \t]*:(?!:?=)/gm);
    const targets = new Set([...rules].flatMap(([, names]) => names.split(/[ \t]+/)));
    const target = ['test', 'check'].find(name => targets.has(name));
    if (target) return { install: null, test: ['make', target] };
  }
  return { install: null, test: null };
}

/** Fills placeholders; an empty selector removes its argument. Selector may hold several space-separated items. */
export function fill(argv, { selector = '', junit = '', index = '', total = '', files = [] }) {
  if (!argv) return null;
  const selection = String(selector || '').trim();
  const sel = selection.split(/\s+/).filter(Boolean);
  return argv.flatMap((a, i) => {
    if (argv[0] === 'ctest' && a === '-R' && argv[i + 1] === '{selector}') return [];
    if (a === '{selector}') return argv[0] === 'ctest' && argv[i - 1] === '-R' ? (selection ? ['-R', selection] : []) : sel;
    if (a === '{files}') return files;
    return [a.replaceAll('{junit}', junit).replaceAll('{selector}', sel.join(' ')).replaceAll('{index}', String(index)).replaceAll('{total}', String(total)).replaceAll('{files}', files.join(' '))];
  });
}
