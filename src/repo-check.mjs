import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export const REPO_CHECK = 'repo-check';
export const REPO_CHECK_USAGE = 'repo check R [--base B] [--timeout S]';
const TOOLS = ['cargo', 'rustc', 'cmake', 'ctest', 'uv', 'python3', 'gcc', 'node'];
const TEMPLATES = new Map([
  ['cargo', 'rust'], ['rustc', 'rust'], ['cmake', 'c'], ['ctest', 'c'], ['uv', 'uv'],
]);

export function repoCheckTimeout(value = 600) {
  const seconds = Number(value);
  // The Docker hard cap includes up to 1200 more seconds for setup and install.
  if (!Number.isInteger(seconds) || seconds < 1 || seconds * 1000 + 1200e3 > 2 ** 31 - 1) {
    throw new Error('repo check --timeout needs a positive whole number of seconds within the timer limit');
  }
  return seconds;
}

/** Prefer a tracked file that the selected runner knows how to take on its command line. */
function focus(dir, { test, defaultSelector }, probe) {
  if (!Array.isArray(test) || !test.includes('{selector}') || defaultSelector) return '';
  let pattern;
  if (test.includes('pytest')) pattern = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/;
  else if (test[0] === 'node' && test.includes('--test')) {
    pattern = /(?:^|\/)(?:test\/[^/]+|test-[^/]+|[^/]+[._-]test)\.[cm]?js$/;
  } else if (test.includes('vitest') || test.includes('jest')) {
    pattern = /(?:^|\/)(?:__tests__\/[^/]+|[^/]+\.(?:test|spec))\.[cm]?[jt]sx?$/;
  } else if (test[0] === 'cargo' && test[1] === 'test') pattern = /^tests\/([\w-]+)\.rs$/;
  else return '';
  const result = probe('git', ['ls-files', '-z'], { cwd: dir, encoding: 'utf8', timeout: 5000 });
  if (result.status !== 0) return '';
  for (const file of result.stdout.split('\0')) {
    if (/\s|[\x00-\x1f]/.test(file) || /(?:^|\/)(?:fixtures?|helpers?|vendor|node_modules)\//.test(file)) continue;
    const match = pattern.exec(file);
    if (match) return match[1] ? `--test ${match[1]}` : `./${file}`;
  }
  return '';
}

export function repoCheckPreflight(dir, cfg, probe = spawnSync) {
  const tools = Object.fromEntries(TOOLS.map(tool => {
    const result = probe(tool, ['--version'], { encoding: 'utf8', timeout: 5000 });
    const version = (result.stdout || result.stderr || '').trim().split(/\r?\n/, 1)[0].slice(0, 200);
    const state = result.error?.code === 'ENOENT' ? 'missing' : result.status === 0 ? 'available' : 'unavailable';
    return [tool, { state, version }];
  }));
  const config = Object.fromEntries(['deps', 'install', 'test', 'junit', 'defaultSelector']
    .filter(key => cfg[key] !== undefined).map(key => [key, cfg[key]]));
  const commands = [...(config.install || []), ...(config.test || [])].join(' ');
  const required = TOOLS.filter(tool => new RegExp(`(?:^|[\\s/])${tool}(?=$|[\\s;&|])`).test(commands));
  if (required.includes('cargo') && !required.includes('rustc')) required.push('rustc');
  return { source: cfg.source, config, tools, required, selector: focus(dir, cfg, probe) };
}

const MISSING = /(?:\bspawn\s+(?:\S+\/)?(cargo|rustc|cmake|ctest|uv)\s+ENOENT\b|\b(cargo|rustc|cmake|ctest|uv)[\x60'"]?(?::\s*(?:command\s+)?not found|\s+command not found)|command not found:\s*(cargo|rustc|cmake|ctest|uv)\b)/gi;

export function repoCheckFailure(argv, result) {
  if (result.timedOut) return { failure: `${argv[0]} timed out`, missing: [] };
  const lines = result.out.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const missing = [...new Set([...result.out.matchAll(MISSING)].map(match => (match[1] || match[2] || match[3]).toLowerCase()))];
  if (result.code === 127 && TEMPLATES.has(argv[0])) missing.push(argv[0]);
  const failure = lines.find(line => /\b(?:error|failed|failure|ENOENT|not ok|not found)\b|^[✖✗]/i.test(line));
  return { failure: (failure || lines[0] || `${argv[0]} exited with code ${result.code}`).slice(0, 300), missing: [...new Set(missing)] };
}

function showPreflight(preflight, out) {
  if (preflight.error) out(`Config detection failed: ${preflight.error}`);
  else out(`Detected config (${preflight.source})\n${JSON.stringify(preflight.config, null, 2)}`);
  out('Image tools');
  for (const [tool, { state, version }] of Object.entries(preflight.tools)) {
    out(`  ${tool}: ${state === 'available' ? version || 'available' : [state, version].filter(Boolean).join(' — ')}`);
  }
  out(`Test selection: ${preflight.selector || (preflight.config.defaultSelector ? `configured default (${preflight.config.defaultSelector})` : 'full test command')}`);
}

/** CLI workflow. The runner waits for the acknowledgement before starting install. */
export async function repoCheck({ repo, base, timeout }, { call, out, pause = delay }) {
  const { id } = await call('repo.check', { repo, base, timeout: repoCheckTimeout(timeout) });
  let preflight, report;
  while (!report && !preflight) {
    ({ preflight, report } = await call('repo.check.status', { id }));
    if (!report && !preflight) await pause(500);
  }
  if (preflight) showPreflight(preflight, out);
  if (!report) {
    ({ report } = await call('repo.check.status', { id, proceed: true }));
    while (!report) ({ report } = await call('test.wait', { id, timeout: 60 }));
  }
  out(report.status === 'pass' ? 'PASS' : `FAIL (${report.status})`);
  if (report.status !== 'pass') {
    const failure = report.failures?.[0];
    out(report.checkFailure || (failure ? [failure.test_id, failure.message].filter(Boolean).join(' — ') : report.notes) || 'No failure details');
  }
  out(`Blocked egress hosts: ${report.blockedHosts?.join(', ') || (report.blockedHosts ? 'none recorded' : 'unavailable')}`);
  if (preflight?.config) {
    out(`Suggested hauptling.json\n${JSON.stringify(preflight.config, null, 2)}`);
    const missing = [...preflight.required.filter(tool => preflight.tools[tool].state === 'missing'),
      ...(report.missingTools || []).filter(tool => preflight.tools[tool]?.state !== 'available')];
    const templates = new Set(missing.map(tool => TEMPLATES.get(tool)).filter(Boolean));
    for (const template of templates) out(`Toolchain template: docs/templates/hauptling.Dockerfile.${template}`);
  }
  return report.status === 'pass' ? 0 : 1;
}

/** The egress proxy may add attributes after the hostname. */
export async function blockedHosts(lines, startedAt, endedAt) {
  const blocked = new Set();
  for await (const line of lines) {
    const [time, verdict, host] = line.split(/\s+/);
    const at = Date.parse(time);
    if (host && verdict === 'BLOCK' && at >= startedAt && at <= endedAt) blocked.add(host);
  }
  return [...blocked];
}
