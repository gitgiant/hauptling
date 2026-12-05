import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { dockerHost } from '../src/docker.mjs';
import { detect } from '../src/detect.mjs';
import { execTests } from '../src/runner.mjs';
import { blockedHosts, repoCheck, repoCheckFailure, repoCheckPreflight } from '../src/repo-check.mjs';

test('repo check shows the image inventory before install and suggests only needed missing templates', async () => {
  const cfg = { source: 'hauptling.json', install: ['uv', 'sync', '--frozen'], test: ['uv', 'run', 'pytest', '{selector}'] };
  const fakeProbe = (tool) => {
    if (tool === 'git') return { status: 0, stdout: 'tests/fixtures/test_data.py\0tests/test_first.py\0tests/test_second.py\0' };
    if (['cargo', 'cmake', 'ctest', 'uv'].includes(tool)) return { error: { code: 'ENOENT' } };
    return { status: 0, stdout: `${tool} 1.2.3\nother text` };
  };
  const preflight = repoCheckPreflight('/checkout', cfg, fakeProbe);
  const output = [];
  const calls = [];
  const status = await repoCheck({ repo: 'owner/project', base: 'stable' }, {
    out: line => output.push(line),
    call: async (name, args) => {
      calls.push([name, args]);
      if (name === 'repo.check') return { id: 't_check' };
      if (!args.proceed) return { preflight };
      assert.ok(output.includes('  uv: missing'));
      assert.ok(output.includes('  node: node 1.2.3'));
      assert.ok(output.includes('Test selection: ./tests/test_first.py'));
      return { report: { status: 'error', checkFailure: 'Install: spawn uv ENOENT', missingTools: ['uv'], blockedHosts: [] } };
    },
  });
  assert.equal(status, 1);
  assert.deepEqual(calls[0], ['repo.check', { repo: 'owner/project', base: 'stable', timeout: 600 }]);
  assert.match(output[0], /^Detected config \(hauptling.json\)/);
  assert.ok(output.includes('Install: spawn uv ENOENT'));
  assert.ok(output.some(line => line.startsWith('Suggested hauptling.json')));
  assert.deepEqual(output.filter(line => line.includes('Dockerfile')), ['Toolchain template: docs/templates/hauptling.Dockerfile.uv']);
  assert.deepEqual(repoCheckFailure(['sh'], { code: 127, out: 'installing\nsh: 1: cmake: not found\ncleanup' }),
    { failure: 'sh: 1: cmake: not found', missing: ['cmake'] });
  await assert.rejects(repoCheck({ repo: 'owner/project', timeout: 0 }, { call: assert.fail, out: assert.fail }), /--timeout/);
});

test('repo check egress window tolerates source fields and excludes other timestamps and error lines', async () => {
  const since = '2026-12-05T10:00:00.000Z';
  const until = '2026-12-05T10:00:05.000Z';
  const lines = [
    '2026-12-05T09:59:59.999Z BLOCK earlier.example',
    `${since} BLOCK install.example t_check`,
    `${since} BLOCK install.example t_other`,
    `${since} ERROR error.example ECONNRESET t_check`,
    `${until} BLOCK test.example`,
    '2026-12-05T10:00:05.001Z BLOCK later.example t_check',
  ];
  assert.deepEqual(await blockedHosts(lines, Date.parse(since), Date.parse(until)), ['install.example', 'test.example']);
});

test('repo check uses the scratch test job, selected image and real test runner', { timeout: 5000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hl-repo-check-'));
  const oldHome = process.env.HAUPTLING_HOME;
  process.env.HAUPTLING_HOME = join(root, 'broker');
  t.after(() => {
    if (oldHome === undefined) delete process.env.HAUPTLING_HOME;
    else process.env.HAUPTLING_HOME = oldHome;
    rmSync(root, { recursive: true, force: true });
  });
  const source = join(root, 'original');
  mkdirSync(source);
  const git = (...args) => execFileSync('git', ['-C', source, ...args], { stdio: 'pipe' });
  git('init', '--quiet');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  writeFileSync(join(source, 'README'), 'default branch\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'default');
  git('checkout', '--quiet', '-b', 'check-me');
  const cfg = {
    install: ['node', '-e', 'require("node:fs").writeFileSync("install-ran", "")'],
    test: ['node', '--test', '{selector}'],
  };
  writeFileSync(join(source, 'hauptling.json'), JSON.stringify(cfg));
  writeFileSync(join(source, 'hauptling.Dockerfile'), 'ARG BASE\nFROM ${BASE}\n');
  writeFileSync(join(source, 'alpha.test.mjs'), 'import assert from "node:assert/strict"; assert.ok(await import("node:fs").then(fs => fs.existsSync("install-ran")));');
  writeFileSync(join(source, 'zebra.test.mjs'), 'throw new Error("full suite ran");');
  git('add', '.');
  git('commit', '--quiet', '-m', 'configured');
  git('checkout', '--quiet', 'main');

  const egress = join(process.env.HAUPTLING_HOME, 'egress', 'egress.log');
  mkdirSync(join(egress, '..'), { recursive: true });
  writeFileSync(egress, '2020-01-01T00:00:00.000Z BLOCK old.example\n');
  let dir, art, removed = false;
  const host = dockerHost({
    testNetwork: async () => {},
    testImage: async (checkout) => {
      assert.equal(detect(checkout).source, 'hauptling.json');
      assert.match(readFileSync(join(checkout, 'hauptling.Dockerfile'), 'utf8'), /FROM/);
      return 'custom-image';
    },
    docker: async (args) => {
      if (args[0] === 'rm') {
        if (args.at(-1) === 'container-id') removed = true;
        return {};
      }
      if (args[0] === 'create' && !args.includes('test-exec')) return { stdout: 'network-id\n' };
      if (args[0] === 'start') return { stdout: '' };
      if (args[0] === 'inspect') return { stdout: '172.19.0.20\n' };
      if (args[0] === 'create') {
        assert.deepEqual(args.slice(args.indexOf('custom-image'), args.indexOf('custom-image') + 3), ['custom-image', 'hauptling', 'test-exec']);
        assert.ok(args.includes('--repo-check'));
        assert.equal(args[args.indexOf('--timeout') + 1], '12');
        dir = args.find(arg => arg.endsWith(':/work')).slice(0, -6);
        art = args.find(arg => arg.endsWith(':/artifacts')).slice(0, -11);
        return { stdout: 'container-id\n' };
      }
      assert.deepEqual(args, ['wait', 'container-id']);
      const pending = execTests(dir, { repoCheck: true, timeout_s: 12 }, art);
      let preflight;
      while (!(preflight = host.testRepoCheck({ id: 't_check' }, false))) await delay(5);
      assert.equal(preflight.selector, './alpha.test.mjs');
      assert.equal(existsSync(join(dir, 'install-ran')), false);
      host.testRepoCheck({ id: 't_check' }, true);
      appendFileSync(egress, `${new Date().toISOString()} BLOCK install.example t_check\n`);
      writeFileSync(join(art, 'report.json'), JSON.stringify(await pending));
      return { stdout: '0\n' };
    },
  });

  const report = await host.runTestJob({ id: 't_check', url: source, sha: 'HEAD', base: 'check-me', timeout_s: 12, repoCheck: true });
  assert.equal(report.status, 'pass', report.notes);
  assert.deepEqual(report.blockedHosts, ['install.example']);
  assert.ok(removed);
  assert.ok(dir);
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(join(source, 'install-ran')), false);
  assert.equal(git('status', '--porcelain').toString(), '');
  assert.equal(git('branch', '--show-current').toString().trim(), 'main');
});
