import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hookInput, hookOutput, parseBriefAllowedPaths, pathGuard } from '../src/vendors.mjs';
import { runHook } from '../bin/hauptling.mjs';

function makeClone(t, brief) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-pathguard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.hauptling'), { recursive: true });
  writeFileSync(join(dir, '.hauptling', 'brief.md'), brief);
  return dir;
}

test('Claude PreToolUse denies Edit/Write outside the brief allowed file list before writing', async (t) => {
  const dir = makeClone(t, '# Fix dashboard host stats\n\nAllowed files: `src/dashboard.mjs`, `test/dashboard.test.mjs`\n');
  const calls = [];
  const fakeCall = async (method, params) => { calls.push([method, params]); return {}; };

  // Representative failure (claude_haiku-5-5_b08ea): Edit src/core.mjs outside allowed list
  const out = await runHook('claude', 'PreToolUse', {
    session_id: 'sess-1',
    cwd: dir,
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: join(dir, 'src/core.mjs'), old_string: 'a', new_string: 'b' },
  }, fakeCall);

  assert.equal(out?.hookSpecificOutput?.hookEventName, 'PreToolUse');
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(out?.hookSpecificOutput?.permissionDecisionReason, /src\/core\.mjs/);
  assert.match(out?.hookSpecificOutput?.permissionDecisionReason, /src\/dashboard\.mjs/);
  assert.equal(calls.length, 1, 'main-agent heartbeat still reaches the broker');
  assert.equal(calls[0][1].tool, 'Edit');

  // Allowed file passes through without blocking
  const ok = await runHook('claude', 'PreToolUse', {
    session_id: 'sess-1',
    cwd: dir,
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: join(dir, 'src/dashboard.mjs'), old_string: 'a', new_string: 'b' },
  }, fakeCall);
  assert.equal(ok, null);
});

test('Claude Bash hook resolves the repo test command in the tool working directory', async (t) => {
  const cwd = makeClone(t, '# Test Python changes\n');
  writeFileSync(join(cwd, 'pytest.ini'), '[pytest]\n');
  const events = [];
  const invoke = (command) => runHook('claude', 'PreToolUse', {
    cwd,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
  }, async (_method, event) => { events.push(event); return {}; });

  const full = await invoke('pytest');
  assert.equal(full?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(full.hookSpecificOutput.permissionDecisionReason, /\.venv\/bin\/python -m pytest/);
  assert.equal(events[0].guardRule, 'full-test');
  assert.equal(await invoke('pytest tests/test_api.py'), null);
  assert.equal(events[1].guardRule, undefined);
});

test('Bash hook denies a worker git push and points it at hauptling report', async (t) => {
  const dir = makeClone(t, '# Ship a fix\n');
  const events = [];
  const invoke = (command) => runHook('claude', 'PreToolUse', {
    cwd: dir,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command },
  }, async (_method, event) => { events.push(event); return {}; });

  const push = await invoke('git push origin hl/w1');
  assert.equal(push?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(push.hookSpecificOutput.permissionDecisionReason, /hauptling report/);
  assert.equal(events[0].guardRule, 'push');

  assert.equal(await invoke("echo 'never git push'"), null);
  assert.equal(events[1].guardRule, undefined);
});

test('parseBriefAllowedPaths extracts explicit restrictions and ignores prose / informational lists', () => {
  // Plan task scope line with "(and tests for them)"
  assert.deepEqual(
    parseBriefAllowedPaths('Task body.\n\nPlan p_1, task ui. Other tasks of the plan run at the same time: change only src/dashboard.mjs, web/dashboard/** (and tests for them). If the task needs more, say so in your report.\n\n---\nHauptling worker notes: ...'),
    { paths: ['src/dashboard.mjs', 'web/dashboard/**'], allowTests: true },
  );

  // YAML front matter: raw and wrapped after WORKER_RULES separator
  assert.deepEqual(
    parseBriefAllowedPaths('---\ndifficulty: easy\nfiles:\n  - src/dashboard.mjs\n  - test/dashboard.test.mjs\n---\n\n# Title\n'),
    { paths: ['src/dashboard.mjs', 'test/dashboard.test.mjs'], allowTests: false },
  );
  assert.deepEqual(
    parseBriefAllowedPaths('Token budget:\n- Keep short.\n\n---\n\n---\npaths: [src/a.mjs, web/ui/**]\n---\n\n# Title\n'),
    { paths: ['src/a.mjs', 'web/ui/**'], allowTests: false },
  );

  // Explicit heading with descriptions and negative mentions (must NOT capture src/core.mjs)
  assert.deepEqual(
    parseBriefAllowedPaths('# Task\n\n## Allowed files\n- `src/dashboard.mjs` — render host stats (do not edit `src/core.mjs`)\n- `src/not/helper.mjs`: helper whose path contains "not"\n- `test/dashboard.test.mjs` (new)\n\n## Notes\nMention `src/hoststats.mjs` for context.\n'),
    { paths: ['src/dashboard.mjs', 'src/not/helper.mjs', 'test/dashboard.test.mjs'], allowTests: false },
  );

  // Inline imperative directive with negative clause and tests note
  assert.deepEqual(
    parseBriefAllowedPaths('# Task\n- Only edit `src/dashboard.mjs` (and tests for it); do not touch `src/core.mjs`.\n'),
    { paths: ['src/dashboard.mjs'], allowTests: true },
  );

  // Informational sections, fenced code examples, vague prose, and Improve briefs must NOT restrict edits
  assert.equal(parseBriefAllowedPaths('# Fix bug\n\n## Relevant files\n- `src/dashboard.mjs`\n- `src/core.mjs`\n'), null);
  assert.equal(parseBriefAllowedPaths('# Doc example\n\n```md\nAllowed files: src/foo.mjs\n```\n'), null);
  assert.equal(parseBriefAllowedPaths('# Cleanup\n- Only change what is needed.\n'), null);
  assert.equal(parseBriefAllowedPaths([
    '# Improve: Workers edit files outside the brief\'s allowed paths and rework late',
    '- Cause: Claude worker hooks do not check Edit/Write target paths against the brief\'s allowed file list before writing.',
    '- claude_haiku-5-5_b08ea: Edited src/core.mjs and src/hoststats.mjs outside the brief\'s file list, then reworked src/dashboard.mjs',
  ].join('\n')), null);
});

test('pathGuard checks Claude edit tools, globs, tests allowance, .hauptling/**, subdirs and vendor scoping', (t) => {
  const planDir = makeClone(t, '# UI task\n\nPlan p_1, task dash. Other tasks of the plan run at the same time: change only src/dashboard.mjs, web/dashboard/** (and tests for them). If the task needs more, say so in your report.\n');
  const subDir = join(planDir, 'src');
  mkdirSync(subDir, { recursive: true });

  // Blocks Edit, Write, MultiEdit, NotebookEdit outside allowed paths
  for (const [tool, input] of [
    ['Edit', { file_path: join(planDir, 'src/core.mjs') }],
    ['Write', { file_path: join(planDir, 'src/hoststats.mjs') }],
    ['MultiEdit', { file_path: join(planDir, 'src/core.mjs') }],
    ['NotebookEdit', { notebook_path: join(planDir, 'notebooks/other.ipynb') }],
  ]) {
    const reason = pathGuard('claude', 'PreToolUse', { cwd: planDir, tool_name: tool, tool_input: input });
    assert.match(reason, /^Blocked:/, `${tool} outside allowed paths is blocked`);
  }

  // Relative path resolved from a subdirectory cwd walks up to repo root
  assert.match(
    pathGuard('claude', 'PreToolUse', { cwd: subDir, tool_name: 'Edit', tool_input: { file_path: 'core.mjs' } }),
    /src\/core\.mjs/,
  );
  assert.equal(
    pathGuard('claude', 'PreToolUse', { cwd: subDir, tool_name: 'Edit', tool_input: { file_path: 'dashboard.mjs' } }),
    null,
  );

  // Glob, test files (because of "(and tests for them)"), .hauptling/**, non-edit tools, and /tmp files are allowed
  assert.equal(pathGuard('claude', 'PreToolUse', { cwd: planDir, tool_name: 'Write', tool_input: { file_path: join(planDir, 'web/dashboard/sub/view.js') } }), null);
  assert.equal(pathGuard('claude', 'PreToolUse', { cwd: planDir, tool_name: 'Edit', tool_input: { file_path: join(planDir, 'test/dashboard.test.mjs') } }), null);
  assert.equal(pathGuard('claude', 'PreToolUse', { cwd: planDir, tool_name: 'Write', tool_input: { file_path: join(planDir, '.hauptling/decisions.md') } }), null);
  assert.equal(pathGuard('claude', 'PreToolUse', { cwd: planDir, tool_name: 'Read', tool_input: { file_path: join(planDir, 'src/core.mjs') } }), null);
  assert.equal(pathGuard('claude', 'PreToolUse', { cwd: planDir, tool_name: 'Write', tool_input: { file_path: '/tmp/scratch.txt' } }), null);

  // Without "(and tests for them)", unlisted test files are blocked too
  const strictDir = makeClone(t, 'Allowed files: src/dashboard.mjs\n');
  assert.match(
    pathGuard('claude', 'PreToolUse', { cwd: strictDir, tool_name: 'Edit', tool_input: { file_path: join(strictDir, 'test/other.test.mjs') } }),
    /test\/other\.test\.mjs/,
  );

  // Other vendors, non-PreToolUse events, and dirs without .hauptling/brief.md are untouched
  const rawOut = { cwd: planDir, tool_name: 'Edit', tool_input: { file_path: join(planDir, 'src/core.mjs') } };
  assert.equal(pathGuard('codex', 'PreToolUse', rawOut), null);
  assert.equal(pathGuard('agy', 'PreToolUse', rawOut), null);
  assert.equal(pathGuard('local', 'PreToolUse', rawOut), null);
  assert.equal(pathGuard('claude', 'PostToolUse', rawOut), null);
  const noBriefDir = mkdtempSync(join(tmpdir(), 'hl-nobrief-'));
  t.after(() => rmSync(noBriefDir, { recursive: true, force: true }));
  assert.equal(pathGuard('claude', 'PreToolUse', { cwd: noBriefDir, tool_name: 'Edit', tool_input: { file_path: join(noBriefDir, 'src/core.mjs') } }), null);
});

test('hookInput, hookOutput, and runHook handle subagents and broker failures safely', async (t) => {
  assert.equal(hookInput('claude', { session_id: 's', tool_name: 'Write' }).tool, 'Write');
  assert.equal(hookInput('claude', { session_id: 's', tool: 'Read' }).tool, 'Read');
  assert.deepEqual(
    hookOutput('claude', 'PreToolUse', { block: 'outside scope' }),
    { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'outside scope' } },
  );

  const dir = makeClone(t, '## Files to edit\n- `src/dashboard.mjs`\n');

  // Subagent out-of-scope edit is denied without calling broker; in-scope subagent returns null
  let called = 0;
  const subDeny = await runHook('claude', 'PreToolUse', {
    session_id: 'sess-1',
    agent_id: 'sub-1',
    cwd: dir,
    tool_name: 'Write',
    tool_input: { file_path: join(dir, 'src/hoststats.mjs') },
  }, async () => { called++; return {}; });
  assert.equal(subDeny?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(called, 0, 'subagent guard does not call the broker');

  const subAllow = await runHook('claude', 'PreToolUse', {
    session_id: 'sess-1',
    agent_id: 'sub-1',
    cwd: dir,
    tool_name: 'Edit',
    tool_input: { file_path: join(dir, 'src/dashboard.mjs') },
  }, async () => { called++; return {}; });
  assert.equal(subAllow, null);
  assert.equal(called, 0);

  // Broker failure during a blocked PreToolUse still returns the denial payload
  const errs = [];
  const brokerDown = await runHook('claude', 'PreToolUse', {
    session_id: 'sess-1',
    cwd: dir,
    tool_name: 'Edit',
    tool_input: { file_path: join(dir, 'src/core.mjs') },
  }, async () => { throw new Error('broker offline'); }, { onError: (m) => errs.push(m) });
  assert.equal(brokerDown?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(errs[0], /broker offline/);
});

test('guard-shell bypasses hook checks outside worker containers and guards commands inside them', async (t) => {
  const { chmodSync, copyFileSync, existsSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'hl-guardshell-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const guardShell = fileURLToPath(new URL('../scripts/guard-shell', import.meta.url));
  const shLink = join(dir, 'sh');
  copyFileSync(guardShell, shLink);
  chmodSync(shLink, 0o755);

  const marker = join(dir, 'called');
  const fakeBin = join(dir, 'bin');
  mkdirSync(fakeBin);
  const fakeHauptling = join(fakeBin, 'hauptling');
  writeFileSync(fakeHauptling, `#!/bin/sh\necho "$*" > "${marker}"\nprintf '%s' "$FAKE_GUARD_REPLY"\n`);
  chmodSync(fakeHauptling, 0o755);

  const baseEnv = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };
  delete baseEnv.HAUPTLING_AGENT;
  delete baseEnv.HAUPTLING_TOKEN;
  delete baseEnv.HAUPTLING_BROKER;

  // Outside a worker (e.g. gate test container): execs /bin/sh directly without calling hauptling, preserving stdin.
  const outside = spawnSync(shLink, ['-c', 'cat'], { input: 'hello', encoding: 'utf8', env: baseEnv, timeout: 2000 });
  assert.equal(outside.status, 0);
  assert.equal(outside.stdout, 'hello');
  assert.equal(existsSync(marker), false, 'guard-shell does not invoke hauptling outside worker containers');

  // Inside a worker container: invokes hauptling hook guard GuardCommand and blocks or allows accordingly.
  const workerEnv = { ...baseEnv, HAUPTLING_AGENT: 'codex_test_12345', HAUPTLING_TOKEN: 'tok', HAUPTLING_BROKER: 'http://127.0.0.1:1' };
  const blocked = spawnSync(shLink, ['-c', 'cat'], {
    input: 'hello',
    encoding: 'utf8',
    env: { ...workerEnv, FAKE_GUARD_REPLY: '{"block":"refused by test"}' },
    timeout: 2000,
  });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /refused by test/);
  assert.equal(existsSync(marker), true, 'guard-shell invokes hauptling inside worker containers');

  const allowed = spawnSync(shLink, ['-c', 'cat'], {
    input: 'hello',
    encoding: 'utf8',
    env: { ...workerEnv, FAKE_GUARD_REPLY: '{}' },
    timeout: 2000,
  });
  assert.equal(allowed.status, 0);
  assert.equal(allowed.stdout, 'hello');
});
