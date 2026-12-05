import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { detect, fill } from './detect.mjs';

const TEST_FALLBACKS = [['npm', 'test'], ['npm', 't'], ['npm', 'run', 'test'], ['node', '--test'], ['hauptling', 'test', 'run']];
const STANDALONE_RUNNERS = [
  ['ctest'], ['make', 'test'], ['make', 'check'], ['uv', 'run', 'pytest'], ['poetry', 'run', 'pytest'],
];
const SELECTOR = /^(?:-k|-m|-t|--test-name-pattern|--test-skip-pattern|--testNamePattern|--testPathPattern|--testPathPatterns|--runTestsByPath|--selector|-run|-bench|--filter)(?:=|$)/;
const OUTPUT_OPTION = /^(?:--junitxml|--output-junit|--outputFile|--reporter|--test-reporter|--test-reporter-destination)(?:=|$)/;
const VALUE_OPTION = /^(?:-c|-n|-o|-p|--maxfail|--tb|--color|--rootdir|--test-concurrency|--test-timeout)$/;
const CTEST_FILTER = /^(?:-R|-E|-L|-LE|-I|--tests-regex|--exclude-regex|--label-regex|--label-exclude|--tests-information|--tests-from-file|--exclude-from-file)$/;
const CTEST_NO_RUN = /^(?:-N|--show-only|--help|--version)(?:=|$)/;

/** Extract argv for simple commands, skipping leading assignments and trailing redirections. */
function* shellCommands(command) {
  let argv = [], redirect = false;
  const tokens = /(?<boundary>[;&|()\n])|(?<redirect>\d*(?:>&\d+|>>?|<))|(?<word>(?:'[^']*'|"[^"]*"|\\[^\n]|[^\s;&|()'"<>\\])+)/g;
  for (const { groups } of command.matchAll(tokens)) {
    if (groups.boundary) {
      yield argv;
      argv = [];
      redirect = false;
    } else if (groups.redirect) {
      redirect = !groups.redirect.includes('&');
    } else if (redirect) {
      redirect = false;
    } else if (argv.length || !/^\w+=/.test(groups.word)) {
      argv.push(groups.word.replace(/'([^']*)'|"([^"]*)"|\\(.)/g, (_, single, double, escaped) => single ?? double ?? escaped));
    }
  }
  yield argv;
}

function withoutOutputOptions(argv) {
  const result = [];
  for (let i = 0; i < argv.length; i++) {
    if (!OUTPUT_OPTION.test(argv[i])) result.push(argv[i]);
    else if (!argv[i].includes('=') && argv[i + 1] && !argv[i + 1].startsWith('-')) i++;
  }
  return result;
}

function hasSelector(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (SELECTOR.test(arg) || !arg.startsWith('-')) return true;
    if (VALUE_OPTION.test(arg) && args[i + 1] && !args[i + 1].startsWith('-')) i++;
  }
  return false;
}

/**
 * True when an argument names many files instead of one: a glob (`test/*.test.mjs`, `./...`) or a directory
 * (`test/`). Such a run covers the whole suite for every runner, so it is not a focused run even though it
 * carries a path.
 */
function isBroadPath(arg) {
  return /[*?\[\]]/.test(arg) || arg.endsWith('/') || /\/\.\.\.?$/.test(arg);
}

function hasCTestSelector(args) {
  return args.some((arg, i) => {
    if (arg === '--rerun-failed') return true;
    const [option, ...value] = arg.split('=');
    return CTEST_FILTER.test(option) && (value.length ? Boolean(value.join('=').trim()) : Boolean(args[i + 1]?.trim() && !args[i + 1].startsWith('-')));
  });
}

function withoutEnv(argv) {
  if (argv[0] !== 'env') return argv;
  let i = 1;
  while (/^\w+=/.test(argv[i] ?? '')) i++;
  return argv.slice(i);
}

function* testCommands(command, cwd, firstOnly = false) {
  let config;
  try { config = detect(cwd); } catch {}
  const test = config?.test;
  const primary = Array.isArray(test) && test.every(arg => typeof arg === 'string') ? withoutOutputOptions(withoutEnv(fill(test, {}))) : [];
  const candidates = [...STANDALONE_RUNNERS, ...TEST_FALLBACKS];
  if (primary.length) {
    candidates.unshift(primary);
    if (/^(?:\.venv\/bin\/)?python3?$/.test(primary[0]) && primary[1] === '-m' && primary[2] === 'pytest') {
      candidates.unshift(primary.slice(2));
      if (primary[0] === '.venv/bin/python') candidates.unshift(['.venv/bin/pytest'], ['python3', '-m', 'pytest'], ['python', '-m', 'pytest']);
    }
    if (/^(uv|poetry)$/.test(primary[0]) && primary[1] === 'run' && primary[2] === 'pytest') {
      candidates.unshift(['pytest'], ['.venv/bin/pytest'], ['.venv/bin/python', '-m', 'pytest']);
    }
    if (typeof config.defaultSelector === 'string' && config.defaultSelector.trim()) {
      candidates.unshift([...primary, ...config.defaultSelector.trim().split(/\s+/)]);
    }
  }

  for (const words of shellCommands(String(command ?? ''))) {
    const argv = withoutOutputOptions(withoutEnv(words));
    for (const candidate of candidates) {
      if (!candidate.every((arg, i) => argv[i] === arg)) continue;
      const args = argv.slice(candidate.length);
      if (argv[0] === 'ctest' && argv.slice(1).some(arg => CTEST_NO_RUN.test(arg))) break;
      const makeSuite = argv[0] === 'make' && /^(test|check)$/.test(argv[1]) && !(primary[0] === 'make' && test.some(arg => arg.includes('{selector}')));
      const focused = argv[0] === 'ctest' ? hasCTestSelector(argv.slice(1)) : !makeSuite && hasSelector(args) && !args.some(isBroadPath);
      const ownRunner = STANDALONE_RUNNERS.includes(candidate) && candidate[0] !== primary[0];
      yield { focused, label: (primary.length && !ownRunner ? primary : candidate).join(' ') };
      break;
    }
    if (firstOnly) return;
  }
  return null;
}

/** Shared full-suite guard for pi and CLI hooks. Return the command label if refused. */
export function fullTestCommand(command, cwd = process.cwd()) {
  for (const test of testCommands(command, cwd)) if (!test.focused) return test.label;
  return null;
}

/** Only record a test that starts the shell invocation, so its starting HEAD applies. */
export function focusedTestCommand(command, cwd = process.cwd()) {
  return testCommands(command, cwd, true).next().value?.focused === true;
}

/**
 * True when a shell command pushes to a remote: the leading words are `git push` (shell operators split it into
 * separate commands, so prose such as `echo 'git push'` never matches). Workers never push: the broker pushes
 * the branch on `hauptling report`.
 */
export function pushCommand(command) {
  const parts = String(command ?? '').split(/(?:&&|\|\||[;\n]|\|(?!=))/);
  return parts.some((part) => {
    const s = part.trim().replace(/^(?:\([^)]*\)|\{[^}]*\})\s*/, '');
    return /^(?:\w+=\S*\s+)*git\s+(?:-C\s+\S+\s+)?(?:-[^\s]+\s+)*push(?:\s|$)/.test(s);
  });
}

/** Why a worker's `git push` is refused. */
export const PUSH_REASON = 'Do not push from a worker; use `hauptling report` so the broker can commit and push.';

/** Explain how to scope the refused command. */
export function fullTestReason(label) {
  return `Refusing to run the repo's full test suite (${label}). Add a file or selector for a focused run, or use \`hauptling test request\`.`;
}

/** Return the first worker shell guard to refuse, or null. */
export function guardCommand(command, { cwd, now = Date.now(), stateFile = join(homedir(), '.hauptling', 'guard-reads.json') } = {}) {
  const s = String(command || '');
  const sleep = /\bsleep\s+(\d+(?:\.\d+)?)/g;
  for (const m of s.matchAll(sleep)) if (+m[1] >= 20) return { rule: 'sleep', reason: `Refusing sleep ${m[1]}s; use a predicate wait or end the turn.` };
  if (/\b(?:while|until)\b[\s\S]{0,300}\bsleep\b|\bsleep\b[\s\S]{0,300}\b(?:while|until)\b/.test(s)) return { rule: 'sleep', reason: 'Refusing a sleep loop; use a predicate wait or end the turn.' };
  if (pushCommand(s)) return { rule: 'push', reason: PUSH_REASON };
  const test = fullTestCommand(s, cwd);
  if (test) return { rule: 'full-test', reason: fullTestReason(test) };
  const paths = [];
  for (const m of s.matchAll(/\b(cat|tail|head|less|sed)\b([^;&|]*)/g)) {
    const args = m[2].trim().split(/\s+/).filter(Boolean);
    let path = null;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-n' || args[i] === '-c') { i++; continue; }
      if (args[i].startsWith('-')) continue;
      if (/^\d+$/.test(args[i])) continue;
      path = args[i];
    }
    if (path) paths.push(path.replace(/^['"]|['"]$/g, ''));
  }
  if (paths.length) {
    let old = {};
    try { old = JSON.parse(readFileSync(stateFile, 'utf8')); } catch {}
    for (const path of paths) if (old[path] != null && now - old[path] < 30_000)
      return { rule: 'repeat-output', reason: `Refusing to re-read ${path} within 30s; use the existing output or wait for new output.` };
    for (const path of paths) old[path] = now;
    try { mkdirSync(join(stateFile, '..'), { recursive: true }); writeFileSync(stateFile, JSON.stringify(old)); } catch {}
  }
  return null;
}
