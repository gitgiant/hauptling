import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import * as mail from '../src/mail.mjs';
import { githubSlug, identityFor, parseArgs, wslPath, shellLine } from '../src/util.mjs';
import { cliArgs } from '../src/cliargs.mjs';
import { checkTier, effortFor, launchArgv, loadModels, nextVendor, pick, setPrefer, table } from '../src/models.mjs';
import { reportSpendLine, spendLine, spendMark } from '../src/usage.mjs';
import { detect, fill } from '../src/detect.mjs';
import { parseJunit } from '../src/junit.mjs';
import { hookOutput, managedFiles, prepare, sizeHint } from '../src/vendors.mjs';
import { guardCommand, pushCommand } from '../src/guard.mjs';
import { toastXml } from '../src/platform/toast.mjs';
import { collectArtifacts, execTests, heartbeat } from '../src/runner.mjs';

const SID = '3f9a2c1e-0000-4000-8000-000000000001';

test('identities and args', () => {
  assert.equal(identityFor('claude', 'claude-haiku-5-5', SID), 'claude_haiku-5-5_3f9a2');
  assert.equal(identityFor('codex', 'gpt-5.5', SID), 'codex_gpt-5.5_3f9a2c1e000040008000000000000001');
  assert.throws(() => parseArgs(['--sha', '--gpu'], { bool: ['gpu'] }), /--sha needs a value/);
  assert.deepEqual(parseArgs(['--x=--y']), { _: [], x: '--y' });
  assert.deepEqual(parseArgs(['a', '--choice', 'x', '--choice', 'y', '--test-writer', '--model=m'], { repeat: ['choice'], bool: ['test-writer'] }),
    { _: ['a'], choice: ['x', 'y'], testWriter: true, model: 'm' });
  assert.equal(wslPath('C:\\Users\\g\\repo'), '/mnt/c/Users/g/repo');
  assert.equal(githubSlug('gitgiant/hauptling'), 'gitgiant/hauptling');
  assert.equal(githubSlug('https://github.com/gitgiant/hauptling.git'), 'gitgiant/hauptling');
  assert.equal(githubSlug('C:\\Users\\g\\repo'), null);
  assert.equal(shellLine(['echo', "it's"]), `'echo' 'it'\\''s'`);
});

test('mailbox: register, send, broadcast, take once, upgrade, prune', () => {
  const db = openDb(':memory:');
  const a = mail.register(db, 'claude', SID, 'unknown', 'nullpunkt');
  assert.equal(a, 'claude_unknown_3f9a2');
  const b = mail.register(db, 'codex', '11111111-2222-4333-8444-555555555555', 'gpt-5.5');
  assert.deepEqual(mail.send(db, b, '3f9a2', 'hello'), [a]);
  const upgraded = mail.register(db, 'claude', SID, 'claude-opus-5-5');
  assert.equal(upgraded, 'claude_opus-5-5_3f9a2');
  const got = mail.take(db, upgraded);
  assert.equal(got.length, 1);
  assert.match(got[0], /^\[11111111222243338444555555555555 \d\d:\d\d\] hello$/);
  assert.deepEqual(mail.take(db, upgraded), []);
  assert.deepEqual(mail.send(db, upgraded, 'codex', 'all codex'), [b]);
  assert.throws(() => mail.send(db, upgraded, b, 'x'.repeat(301)), /1–300/);
  mail.setStatus(db, upgraded, 'working: thing');
  assert.deepEqual(mail.peers(db), ['claude_opus-5-5_3f9a2 [nullpunkt]: working: thing']);
  assert.deepEqual(mail.prune(db, 12, Date.now() + 13 * 3600e3), ['codex_gpt-5.5_11111111222243338444555555555555']);
  assert.deepEqual(mail.prune(db, 12, Date.now() + 73 * 3600e3), ['claude_opus-5-5_3f9a2']);
});

test('models: pick, round robin, launch argv', () => {
  const cfg = loadModels(join(tmpdir(), 'none.json'));
  const db = openDb(':memory:');
  assert.deepEqual([1, 2, 3, 4].map(() => nextVendor(db, cfg)), ['claude', 'codex', 'agy', 'claude']);
  assert.equal(pick(cfg, 'claude', 'cheapest').id, 'haiku-5-5');
  assert.equal(pick(cfg, 'claude', 'rule', 'hard').tier, 3);
  assert.throws(() => pick(cfg, 'claude', 'suggest'), /--model/);
  const codexHigh = { id: 'x', model: 'gpt-6.2-astra', args: ['-c', 'model_reasoning_effort="high"'] };
  const argv = launchArgv(cfg, 'codex', codexHigh, 'Read brief');
  assert.deepEqual(argv.slice(0, 3), ['codex', '-c', 'model_reasoning_effort="high"']);
  assert.equal(argv.at(-1), 'Read brief');
});

test('detect + fill + junit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test/' } }));
  writeFileSync(join(dir, 'package-lock.json'), '{}');
  const cfg = detect(dir);
  assert.deepEqual(cfg.install, ['npm', 'ci', '--no-audit', '--no-fund']);
  assert.deepEqual(fill(cfg.test, { selector: '', junit: '/j.xml' }), ['node', '--test', '--test-reporter=junit', '--test-reporter-destination=/j.xml', '--test-reporter=spec', '--test-reporter-destination=stdout']);
  assert.deepEqual(fill(cfg.test, { selector: 'a.test.mjs b.test.mjs', junit: '/j' }).slice(-2), ['a.test.mjs', 'b.test.mjs']);
  writeFileSync(join(dir, 'hauptling.json'), JSON.stringify({ test: ['make', 'check'] }));
  assert.deepEqual(detect(dir).test, ['make', 'check']);
  const j = parseJunit(`<testsuites><testsuite><testcase classname="m" name="ok"/><testcase name="bad" file="a.js" line="3"><failure message="expected 1 &amp; got 2">AssertionError
  at a.js:3:1</failure></testcase><testcase name="s"><skipped/></testcase></testsuite></testsuites>`);
  assert.deepEqual([j.passed, j.failed, j.skipped], [1, 1, 1]);
  assert.equal(j.failures[0].message, 'expected 1 & got 2');
  assert.equal(j.failures[0].loc, 'a.js:3');
});

test('vendors: a big tool result gets a hint on paid workers\' PostToolUse only', () => {
  const big = { tool_response: { stdout: 'x'.repeat(13000) } };
  assert.match(sizeHint('claude', 'PostToolUse', big), /\d+ chars\. Next time use grep -n/);
  assert.match(sizeHint('codex', 'PostToolUse', big), /grep -n/);
  assert.equal(sizeHint('claude', 'PostToolUse', { tool_response: 'x'.repeat(100) }), null);
  assert.equal(sizeHint('claude', 'Stop', big), null);
  assert.equal(sizeHint('agy', 'PostToolUse', big), null);
  assert.equal(sizeHint('local', 'PostToolUse', big), null);
});

test('worker guard matcher refuses full tests, long sleeps, sleep loops, and repeated output reads', (t) => {
  assert.equal(guardCommand('npm test')?.rule, 'full-test');
  assert.equal(guardCommand('npm test -- --test-name-pattern=hook') , null);
  assert.equal(guardCommand('sleep 20')?.rule, 'sleep');
  assert.equal(guardCommand('while true; do sleep 1; done')?.rule, 'sleep');
  const stateFile = join(mkdtempSync(join(tmpdir(), 'hlguard-')), 'reads.json');
  assert.equal(guardCommand('cat /tmp/run.output', { now: 1000, stateFile }), null);
  assert.equal(guardCommand('tail -n 5 /tmp/run.output', { now: 2000, stateFile })?.rule, 'repeat-output');
  assert.equal(guardCommand('cat /tmp/run.output', { now: 32_000, stateFile }), null);
});

test('worker guard refuses pushes and suite-wide path arguments, not only bare test commands', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-guard-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test/*.test.mjs' } }));
  const guard = (command) => guardCommand(command, { cwd: dir });

  // A push from a worker fails on auth: only `hauptling report` can push.
  for (const command of ['git push', 'git push origin main', 'cd /work && git push', 'git -C /work push origin HEAD:main', 'git push --force-with-lease']) {
    const blocked = guard(command);
    assert.equal(blocked?.rule, 'push', command);
    assert.match(blocked.reason, /hauptling report/);
  }
  assert.equal(pushCommand("echo 'do not git push'"), false);
  assert.equal(guard("echo 'do not git push'"), null);
  assert.equal(guard('git status'), null);
  assert.equal(guard('git commit -m "wip"'), null);

  // Path arguments that name many files still run the whole suite.
  for (const command of ['node --test test/*.test.mjs', 'node --test test/', 'npm test -- test/*.test.mjs', 'node --test test/**/*.test.mjs']) {
    const blocked = guard(command);
    assert.equal(blocked?.rule, 'full-test', command);
    assert.match(blocked.reason, /Add a file or selector for a focused run/);
  }
  assert.equal(guard('node --test test/a.test.mjs'), null);
  assert.equal(guard('node --test --test-name-pattern=a test/a.test.mjs'), null);
  // `npm t` is npm's shorthand for the suite.
  assert.equal(guard('npm t')?.rule, 'full-test');
});

test('worker guard uses detected Python and Node commands and allows focused runs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-guard-repos-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const python = join(dir, 'python'), node = join(dir, 'node');
  mkdirSync(python);
  mkdirSync(node);
  writeFileSync(join(python, 'pytest.ini'), '[pytest]\n');
  writeFileSync(join(node, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));

  const guard = (command, cwd) => guardCommand(command, { cwd });
  for (const command of ['pytest --maxfail 1', 'python3 -m pytest --junitxml=results.xml']) {
    const blocked = guard(command, python);
    assert.equal(blocked?.rule, 'full-test', command);
    assert.match(blocked.reason, /\.venv\/bin\/python -m pytest/);
  }
  assert.equal(guard('pytest tests/test_api.py', python), null);
  assert.equal(guard('pytest -k api', python), null);
  assert.equal(guard('pytest', node), null);

  for (const command of ['npm run test', 'node --test --test-reporter spec']) {
    const blocked = guard(command, node);
    assert.equal(blocked?.rule, 'full-test', command);
    assert.match(blocked.reason, /node --test/);
  }
  assert.equal(guard('node --test tests/api.test.mjs', node), null);
  assert.equal(guard('npm test -- --test-name-pattern api', node), null);
});

test('vendors: hook output shapes and prepare is idempotent', (t) => {
  assert.deepEqual(hookOutput('guard', 'GuardCommand', { block: 'Refusing test.' }), { block: 'Refusing test.' });
  assert.deepEqual(hookOutput('claude', 'Stop', { block: 'mail' }), { decision: 'block', reason: 'mail' });
  assert.deepEqual(hookOutput('agy', 'Stop', { block: 'mail' }), { decision: 'continue', reason: 'mail' });
  assert.deepEqual(hookOutput('agy', 'PreInvocation', { context: 'x' }), { injectSteps: [{ ephemeralMessage: 'x' }] });
  assert.equal(hookOutput('agy', 'PostToolUse', { context: 'x' }), null);
  assert.equal(hookOutput('codex', 'PostToolUse', { context: 'x' }).hookSpecificOutput.additionalContext, 'x');
  // prepare() honours these (set inside worker containers); keep the test hermetic.
  const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
  delete process.env.CLAUDE_CONFIG_DIR; delete process.env.CODEX_HOME;
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const home = mkdtempSync(join(tmpdir(), 'hlh-'));
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }, { hooks: [{ type: 'command', command: 'hauptling hook claude Stop' }] }] }, statusLine: { type: 'command', command: 'hauptling usage claude' } }));
  mkdirSync(join(home, '.codex'));
  writeFileSync(join(home, '.codex', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'hauptling hook codex Stop' }] }] } }));
  for (const v of ['claude', 'codex', 'agy']) { prepare(v, '/w/x', home); prepare(v, '/w/x', home); }
  const s = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(s.hooks.Stop, [{ hooks: [{ type: 'command', command: 'mine' }] }], 'old Hauptling hooks removed, the user\'s kept');
  assert.equal(s.statusLine, undefined);
  assert.equal(JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).projects['/w/x'].hasTrustDialogAccepted, true);
  assert.equal(readFileSync(join(home, '.codex', 'config.toml'), 'utf8').match(/trust_level/g).length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf8')).hooks.Stop, []);
  const m = managedFiles();
  const claude = JSON.parse(m['/etc/claude-code/managed-settings.json']);
  assert.equal(claude.allowManagedHooksOnly, true);
  assert.equal(claude.hooks.Stop[0].hooks[0].command, 'hauptling hook claude Stop');
  assert.equal(claude.statusLine.command, 'hauptling usage claude');
  assert.equal(JSON.parse(m['/etc/codex/hooks.json']).hooks.PostToolUse[0].hooks[0].command, 'hauptling hook codex PostToolUse');
  assert.match(m['/etc/codex/requirements.toml'], /^allow_managed_hooks_only = true$/m);
  const agy = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'hooks.json'), 'utf8'));
  assert.equal(agy['hauptling-Stop'].Stop[0].command, 'hauptling hook agy Stop');
  const agySettings = JSON.parse(readFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
  assert.deepEqual(agySettings.permissions.allow, ['command(hauptling)']);
  assert.deepEqual([agySettings.toolPermission, agySettings.enableTerminalSandbox], ['always-proceed', false], 'agy never stops to ask inside the container');
});

test('toast xml: up to 4 choices plus Other, buttons open answer-page links', () => {
  const page = 'http://127.0.0.1:47800/ask/7?k=abc';
  const x = toastXml({ title: 'a', body: 'x < y', choices: ['1', '2', '3', '4', '5'], links: { page, choice: (i) => `${page}&choice=${i}` } });
  assert.equal((x.match(/<action /g) || []).length, 5);
  assert.match(x, /ask\/7\?k=abc&amp;choice=3/);
  assert.match(x, /content="Other…"[^>]*arguments="http:\/\/127\.0\.0\.1:47800\/ask\/7\?k=abc"/);
  assert.match(x, /x &lt; y/);
});

test('artifacts: globs relative to the checkout, no escaping it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hla-'));
  mkdirSync(join(dir, 'out'));
  writeFileSync(join(dir, 'out', 'a.png'), 'x');
  writeFileSync(join(dir, 'out', 'b.txt'), 'y');
  const dest = join(dir, '..', `${dir.split('/').pop()}-art`);
  const got = collectArtifacts(dir, ['out/*.png', '../*', '/etc/passwd'], dest);
  assert.deepEqual(got, [join(dest, 'out', 'a.png')]);
});

test('egress allowlist: exact hosts, *.subdomains, comments', async () => {
  const { allowed, parseAllow } = await import('../src/egress.mjs');
  const rules = parseAllow('# c\nGitHub.com\n*.anthropic.com  # api\n\n');
  assert.equal(allowed(rules, 'github.com'), true);
  assert.equal(allowed(rules, 'api.github.com'), false);
  assert.equal(allowed(rules, 'api.anthropic.com'), true);
  assert.equal(allowed(rules, 'anthropic.com'), false);
  assert.equal(allowed(rules, 'evilanthropic.com'), false);
  assert.equal(allowed(rules, 'example.com'), false);
});

test('prefer caps the worker tier: above it only with allowTier; rule mode clamps; cheapest unaffected', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hl-')), 'models.json');
  writeFileSync(file, JSON.stringify({ order: ['claude'] }));
  setPrefer('cheap', file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).order, ['claude'], 'other overrides kept');
  const cfg = loadModels(file);
  const opus = cfg.vendors.claude.models.find(m => m.tier === 3);
  assert.throws(() => checkTier(cfg, 'claude', opus), /--allow-tier/);
  assert.equal(checkTier(cfg, 'claude', opus, true), opus);
  assert.equal(pick(cfg, 'claude', 'rule', 'hard').tier, 1);
  assert.equal(pick(cfg, 'claude', 'cheapest').tier, 1);
  assert.match(table(cfg).split('\n')[0], /prefer: cheap/);
  assert.throws(() => setPrefer('free', file), /prefer must be/);
});

test('prefer local: tier ≤ 1 routes to local, tier 2+ capped at 1, table mentions local', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hl-')), 'models.json');
  writeFileSync(file, JSON.stringify({ order: ['claude'] }));
  setPrefer('local', file);
  const cfg = loadModels(file);
  // maxTier returns 1 for local (same as cheap)
  const { maxTier, isLocalPrefer } = await import('../src/models.mjs');
  assert.equal(maxTier(cfg), 1);
  assert.equal(isLocalPrefer(cfg), true);
  // tier 2+ still capped at 1 without --allow-tier
  const sonnet = cfg.vendors.claude.models.find(m => m.tier === 2);
  assert.throws(() => checkTier(cfg, 'claude', sonnet), /--allow-tier/);
  assert.equal(pick(cfg, 'claude', 'rule', 'normal').tier, 1);
  // table text mentions local
  const tbl = table(cfg);
  assert.match(tbl, /prefer: local/);
  assert.match(tbl, /local \(tier ≤ 1 → local/);
  // invalid prefer still rejected
  assert.throws(() => setPrefer('free', file), /prefer must be/);
});

test('prefer local with no usable endpoint: local is not a candidate and models/local list say "using paid" (PRD 2026-12-04)', async () => {
  const { localUsable, localPreferNote } = await import('../src/models.mjs');
  const base = { ...loadModels(join(tmpdir(), 'none.json')), prefer: 'local' };
  // No endpoint configured → not usable, and the note names the paid fallback.
  assert.equal(localUsable(base), false);
  assert.equal(localPreferNote(base), 'prefer local: no endpoint, using paid');
  // Endpoint configured and local enabled → usable, no note.
  const on = { ...base, local: { endpoints: [{ name: 'desk', url: 'http://desk:9931' }] } };
  assert.equal(localUsable(on), true);
  assert.equal(localPreferNote(on), null);
  // Endpoint configured but local disabled (`vendor disable local`) → not usable, its own note.
  const off = { ...on, vendors: { ...on.vendors, local: { enabled: false } } };
  assert.equal(localUsable(off), false);
  assert.equal(localPreferNote(off), 'prefer local: no endpoint, using paid');
  // Endpoint configured but the worker job is off (`local set worker off`) → not usable.
  assert.equal(localUsable(on, { workerOn: false }), false);
  assert.equal(localPreferNote(on, { workerOn: false }), 'prefer local: local worker job is off, using paid');
  // Endpoint configured but no endpoint takes worker models (jobs.worker: []) → not usable (review round 2).
  assert.equal(localUsable(on, { workerModels: false }), false);
  assert.equal(localPreferNote(on, { workerModels: false }), 'prefer local: no endpoint takes worker models, using paid');
  // Another prefer, or no endpoints and not local-prefer → no note.
  // Fixed order (review round 3): zero endpoints and worker off say "no endpoint"; disabled wins over worker off.
  assert.equal(localPreferNote(base, { workerOn: false, workerModels: false }), 'prefer local: no endpoint, using paid');
  assert.equal(localPreferNote(off, { workerOn: false }), 'prefer local: no endpoint, using paid');
  assert.equal(localPreferNote({ ...base, prefer: 'cheap' }), null);
  assert.equal(localPreferNote(loadModels(join(tmpdir(), 'none.json'))), null);
});

test('models and local list print the paid note through the CLI (no broker needed for models)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));
  const run = (home, args) => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, HAUPTLING_HOME: home, HAUPTLING_AGENT: '' }, encoding: 'utf8', timeout: 20000 });
  const note = 'prefer local: no endpoint, using paid';
  // No endpoint configured: the note is printed and no local list follows.
  const bare = mkdtempSync(join(tmpdir(), 'hl-note-'));
  writeFileSync(join(bare, 'models.json'), JSON.stringify({ prefer: 'local' }));
  const a = run(bare, ['models']);
  assert.match(a.stdout, /prefer: local/);
  assert.ok(a.stdout.includes(note), a.stdout + a.stderr);
  assert.ok(!a.stdout.includes('go here first'));
  // An endpoint with local disabled: the same no-endpoint note (PRD 2026-12-04); no "go here first" routing sentence.
  const off = mkdtempSync(join(tmpdir(), 'hl-note-'));
  writeFileSync(join(off, 'models.json'), JSON.stringify({ prefer: 'local', local: { endpoints: [{ name: 'desk', url: 'http://127.0.0.1:9' }] }, vendors: { local: { enabled: false } } }));
  const b = run(off, ['models']);
  assert.ok(b.stdout.includes('prefer local: no endpoint, using paid'), b.stdout + b.stderr);
  assert.ok(!b.stdout.includes('go here first'));
  // An endpoint present and local enabled: no note.
  const on = mkdtempSync(join(tmpdir(), 'hl-note-'));
  writeFileSync(join(on, 'models.json'), JSON.stringify({ prefer: 'local', local: { endpoints: [{ name: 'desk', url: 'http://127.0.0.1:9' }] } }));
  const d = run(on, ['models']);
  assert.ok(!d.stdout.includes('prefer local:'), d.stdout + d.stderr);
  // A non-array endpoints value does not crash (review round 6).
  const bad = mkdtempSync(join(tmpdir(), 'hl-note-'));
  writeFileSync(join(bad, 'models.json'), JSON.stringify({ prefer: 'local', local: { endpoints: 'desk' } }));
  const m = run(bad, ['models']);
  assert.ok(m.stdout.includes(note), m.stdout + m.stderr);
  assert.equal(m.status, 0, m.stdout + m.stderr);
});

test('spend line: a window that reset mid-task or had no reading at launch shows no delta', () => {
  const line = spendLine({
    usage: { tokens_in: 1.5e6, tokens_out: 4e4, cost_usd: 1.2, cost_estimated: true },
    start: { '5h': { used_pct: 10, resets_at: 'A' }, week: { used_pct: 50, resets_at: 'W' } },
    now: { '5h': { used_pct: 3, resets_at: 'B' }, week: { used_pct: 53.4, resets_at: 'W' }, day: { used_pct: 9, resets_at: 'D' } },
    rounds: 2,
  });
  assert.equal(line, '1.5M in/40k out tok · ~$1.20 · week +3 · 2 test rounds');
  assert.equal(spendLine({ usage: { tokens_in: 1.6e6, cache_read_tokens: 1.4e6, tokens_out: 5000 }, rounds: 1 }), '1.6M in (1.4M cached)/5k out tok · 1 test round');
});

test('report spend line: own share since the previous report, since launch on the first', () => {
  const first = { usage: { tokens_in: 1000, tokens_out: 200, cost_usd: 1.5 }, points: { '5h': 35.4, week: 6 } };
  assert.equal(reportSpendLine({ ...first, rounds: 0 }), '1k in/200 out tok · $1.50 · 5h +35 · week +6 (own share) · 0 test rounds');
  const second = { usage: { tokens_in: 4000, tokens_out: 500, cost_usd: 2, cost_estimated: true }, points: { '5h': 53.4, week: 6 } };
  assert.equal(reportSpendLine({ ...second, mark: spendMark(first), rounds: 1 }), '3k in/300 out tok · ~$0.50 · 5h +18 · week +0 (own share) · 1 test round');
});

test('report spend line: a window with no share recorded is left out; shrunk token totals count as 0', () => {
  const usage = { tokens_in: 100, tokens_out: 10, cost_usd: null };
  assert.equal(reportSpendLine({ usage, points: { '5h': null, week: null }, rounds: 0 }), '100 in/10 out tok · 0 test rounds');
  assert.equal(reportSpendLine({ usage, points: { '5h': 2, week: null }, mark: { tokens_in: 500 }, rounds: 0 }), '0 in/10 out tok · 5h +2 (own share) · 0 test rounds');
});

test('effort: spawn override > model entry > tier default; vendors without effortArgs refuse an override', () => {
  const cfg = loadModels(join(tmpdir(), 'none.json'));
  const sonnet = cfg.vendors.claude.models.find(m => m.tier === 2);
  assert.equal(effortFor(cfg, 'claude', sonnet), 'medium');
  assert.equal(effortFor(cfg, 'claude', { ...sonnet, effort: 'high' }), 'high');
  assert.equal(effortFor(cfg, 'claude', sonnet, 'max'), 'max');
  assert.equal(effortFor(cfg, 'agy', cfg.vendors.agy.models[0]), null);
  assert.throws(() => effortFor(cfg, 'agy', cfg.vendors.agy.models[0], 'low'), /model ids carry the effort/);
  const argv = launchArgv(cfg, 'codex', cfg.vendors.codex.models[0], 'go', 'low');
  assert.ok(argv.includes('model_reasoning_effort="low"'));
  assert.equal(argv.at(-1), 'go');
});

test('runner heartbeat: touched at once and on every beat until stopped; execTests leaves one', async () => {
  const out = mkdtempSync(join(tmpdir(), 'hl-hb-'));
  const stop = heartbeat(out, 20);
  const first = Number(readFileSync(join(out, 'heartbeat'), 'utf8'));
  await new Promise(r => setTimeout(r, 70));
  const later = Number(readFileSync(join(out, 'heartbeat'), 'utf8'));
  assert.ok(later > first, 'beats while running');
  stop();
  const stopped = readFileSync(join(out, 'heartbeat'), 'utf8');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(readFileSync(join(out, 'heartbeat'), 'utf8'), stopped, 'no beats after stop');
  // A repo with no test command still gets a heartbeat file and a report.
  const repo = mkdtempSync(join(tmpdir(), 'hl-hb-repo-'));
  const art = join(out, 'art');
  const r = await execTests(repo, {}, art);
  assert.equal(r.status, 'error');
  assert.ok(Number(readFileSync(join(art, 'heartbeat'), 'utf8')) > 0);
});

test('runner: a job reports what its container used, from the cgroup', async () => {
  const { cgroupUsage } = await import('../src/runner.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'hl-cg-'));
  assert.deepEqual(cgroupUsage(root), {}, 'outside a container: nothing');
  writeFileSync(join(root, 'memory.peak'), '419430400\n');
  writeFileSync(join(root, 'cpu.stat'), 'usage_usec 12345678\nuser_usec 1\n');
  assert.deepEqual(cgroupUsage(root), { resources: { mem_peak_mb: 400, cpu_s: 12.35 } });
});

test('withUserBin puts ~/.local/bin first once, only when it exists', async () => {
  const { withUserBin } = await import('../src/util.mjs');
  const yes = () => true, no = () => false;
  assert.equal(withUserBin('/usr/bin:/bin', '/h/.local/bin', yes), '/h/.local/bin:/usr/bin:/bin');
  assert.equal(withUserBin('/usr/bin:/h/.local/bin', '/h/.local/bin', yes), '/usr/bin:/h/.local/bin', 'already on PATH: unchanged');
  assert.equal(withUserBin('/usr/bin', '/h/.local/bin', no), '/usr/bin', 'missing dir: unchanged');
  assert.equal(withUserBin('', '/h/.local/bin', yes), '/h/.local/bin');
});

test('testTiming: where a job\'s time went; older reports without the split show queue and run', async () => {
  const { testTiming, timingText } = await import('../src/util.mjs');
  const t = { created_at: '2026-11-30T10:00:00Z', claimed_at: '2026-11-30T10:00:40Z', done_at: '2026-11-30T10:03:00Z' };
  const x = testTiming(t, { status: 'pass', install_s: 95, test_s: 30 });
  assert.deepEqual(x, { queue_s: 40, setup_s: 15, install_s: 95, test_s: 30, run_s: 140 });
  assert.equal(timingText(x), 'queued 40 s, setup 15 s, install 1 min 35 s, tests 30 s');
  assert.equal(timingText(testTiming(t, { status: 'pass' })), 'queued 40 s, ran 2 min 20 s');
  assert.equal(testTiming(t, { status: 'pass', reused: 't_1' }), null);
  assert.equal(testTiming({ ...t, done_at: null }, {}), null);
  assert.equal(timingText(null), '');
});

test('now() is monotonic even when Date.now() steps backwards', async (t) => {
  const { now } = await import('../src/util.mjs');
  let clock = Math.max(Date.now(), Date.parse(now()));
  t.mock.method(Date, 'now', () => clock);
  const first = now();
  assert.equal(first, new Date(clock).toISOString());
  clock -= 1500;
  assert.equal(now(), first, 'wall-clock step-back does not move now() backwards');
  clock += 1505;
  assert.equal(now(), new Date(clock).toISOString(), 'advances once the clock moves ahead');
});

test('cliArgs accepts --help as a switch (not a flag needing a value)', () => {
  assert.deepEqual(cliArgs('local', ['--help']), { _: [], help: true });
  assert.deepEqual(cliArgs('satellite', ['--help']), { _: [], help: true });
  assert.deepEqual(cliArgs('spawn', ['--brief', 'b.md', '--help']), { _: [], help: true, brief: 'b.md' });
  // Other commands also treat --help as a bool
  assert.deepEqual(cliArgs('plan', ['--help']), { _: [], help: true });
  assert.deepEqual(cliArgs('kill', ['--help']), { _: [], help: true });
  assert.deepEqual(cliArgs('status', ['--help']), { _: [], help: true });
  assert.deepEqual(cliArgs('wait', ['--help']), { _: [], help: true });
});

test('local command parseArgs accepts --help', () => {
  // local parses its own args with parseArgs (not cliArgs), so --help must be in its bool list
  assert.deepEqual(parseArgs(['--help'], { bool: ['key-stdin', 'no-key', 'json', 'help'] }), { _: [], help: true });
  assert.deepEqual(parseArgs(['--help', '--json'], { bool: ['key-stdin', 'no-key', 'json', 'help'] }), { _: [], help: true, json: true });
});

test('workerUsable: an enabled discovery-only endpoint counts before its first probe; jobs.worker: [] does not (review round 6)', async () => {
  const { openDb } = await import('../src/db.mjs');
  const { createLocal } = await import('../src/local.mjs');
  const db = openDb(':memory:');
  const cfg = { vendors: {}, local: { endpoints: [{ name: 'desk', url: 'http://127.0.0.1:9' }] } };
  const local = createLocal({ db, config: () => cfg, checkMs: 1e9, loadMs: 10 });
  assert.equal(local.workerUsable(), true);
  const none = { vendors: {}, local: { endpoints: [{ name: 'desk', url: 'http://127.0.0.1:9', jobs: { worker: [] } }] } };
  const local2 = createLocal({ db, config: () => none, checkMs: 1e9, loadMs: 10 });
  assert.equal(local2.workerUsable(), false);
});

test('workerUsable: an endpoint whose first probe failed still counts, so queued local work waits for the 15-min overflow (review round 7)', async () => {
  const { openDb } = await import('../src/db.mjs');
  const { createLocal } = await import('../src/local.mjs');
  const db = openDb(':memory:');
  const ep = { name: 'desk', type: 'ollama', url: 'http://127.0.0.1:9' };
  const local = createLocal({ db, config: () => ({ vendors: {}, local: { endpoints: [ep] } }), checkMs: 1e9, loadMs: 10 });
  await local.check(ep);
  assert.equal(local.list().endpoints[0].up, false);
  assert.equal(local.workerUsable(), true);
  const none = { ...ep, jobs: { worker: [] } };
  const local2 = createLocal({ db, config: () => ({ vendors: {}, local: { endpoints: [none] } }), checkMs: 1e9, loadMs: 10 });
  await local2.check(none);
  assert.equal(local2.workerUsable(), false);
});
