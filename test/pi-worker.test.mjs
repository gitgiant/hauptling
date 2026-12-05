import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HOOK_EVENTS, canInject, hookInput, hookOutput, piFiles, piMcpConfig, prepare } from '../src/vendors.mjs';
import {
  BRIEF_GUARD_MAX, EARLY_TEST_EDIT_LIMIT, GUARD_MAX, HOOK_EVENT, PI_LAUNCH, PI_PROVIDER, PI_SESSIONS, READ_MANY_MAX, READ_MANY_SCHEMA,
  SERIAL_READ_NUDGE, conflictEditMismatchNudge, createReadTracker, createSerialReadTracker, createTurnBudgetTracker, createTurnCheckpoint,
  formatReadMany, guardContent, guardMaxFor, guardText, hasConflictMarkerText, hasConflictMarkersInEdit, hookRaw, isEditTextMismatch,
  isTruncatedRead, normalizePath, parseHookOutput, usagePayload, wrap, createEarlyTestTracker,
} from '../src/pi/worker.mjs';
import { detectCodegraph, fileHasConflictMarkers, hauptlingExtension, readFileRange } from '../src/pi/hauptling.mjs';
import contextGuard from '../src/pi/context-guard.mjs';
import {
  BRIEF_CONTEXT_MAX_CHARS, BRIEF_CONTEXT_MAX_LINES, RELEVANT_HEADING, boundLines, extractBriefTerms, isExploreMiss,
  localRelevantContext, relevantCharBudget,
} from '../src/pi/brief-context.mjs';
import { SERVER as CODEGRAPH_SERVER } from '../src/codegraph.mjs';
import { DEFAULT_WORKER_CTX, localVendor, withLocalVendor, workerLocalEnv } from '../src/local.mjs';
import { SESSION_ROOTS, restoreSession, saveSession, sessionFiles } from '../src/sessions.mjs';
import { VENDOR_DIRS } from '../src/docker.mjs';
import { normalizeUsage } from '../src/usage.mjs';
import { statusLine } from '../src/statusline.mjs';
import { isIdentity, isFamily, isWorkerVendor } from '../src/util.mjs';
import { getKey } from '../src/keys.mjs';
import { launchArgv } from '../src/models.mjs';

const ENV = {
  HAUPTLING_BROKER: 'http://hauptling-egress:47800/',
  HAUPTLING_LOCAL: JSON.stringify({ endpoint: 'desktop', models: [{ id: 'Qwen3.6-35B-A3B', ctx: 65536, reasoning: true }, { id: 'gemma4-12b', ctx: 49152, reasoning: false }] }),
};

test('piFiles: the broker proxy as the only provider, real context, early compaction, extensions, skill, mcp and rules', () => {
  const f = piFiles(ENV, undefined, { mcp: { mcpServers: { codegraph: CODEGRAPH_SERVER } } });
  assert.deepEqual(Object.keys(f).sort(), ['APPEND_SYSTEM.md', 'mcp.json', 'models.json', 'settings.json']);
  const m = JSON.parse(f['models.json']);
  assert.deepEqual(Object.keys(m.providers), [PI_PROVIDER]);
  const p = m.providers[PI_PROVIDER];
  assert.equal(p.baseUrl, 'http://hauptling-egress:47800/local/desktop/v1');
  assert.equal(p.api, 'openai-completions');
  assert.equal(p.apiKey, '$HAUPTLING_TOKEN', 'the token is read from the environment, never written to a file');
  assert.doesNotMatch(f['models.json'], /ANTHROPIC|OPENAI_API|GEMINI/);
  const [qwen, gemma] = p.models;
  assert.equal(qwen.contextWindow, 65536);
  assert.equal(qwen.reasoning, true);
  assert.equal(qwen.compat.thinkingFormat, 'qwen-chat-template');
  assert.equal(gemma.reasoning, false);
  assert.equal(gemma.compat, undefined);
  assert.deepEqual(qwen.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const s = JSON.parse(f['settings.json']);
  assert.equal(s.defaultProvider, PI_PROVIDER);
  assert.equal(s.defaultModel, 'Qwen3.6-35B-A3B');
  assert.equal(s.defaultProjectTrust, 'never');
  assert.deepEqual(s.defaultTools, ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'read_many', 'report', 'ask', 'mcp__*']);
  // Early: compaction starts with 40% of the context still free (pi's own default is 16k tokens).
  assert.equal(s.compaction.modelOverrides[`${PI_PROVIDER}/Qwen3.6-35B-A3B`].reserveTokens, Math.round(65536 * 0.4));
  assert.ok(s.httpIdleTimeoutMs >= 600e3, 'outlasts a wait in the broker queue');
  assert.match(s.extensions[0], /context-guard\.mjs$/, 'the guard runs before the extension that appends mail');
  assert.match(s.extensions[1], /hauptling\.mjs$/);
  for (const e of s.extensions) assert.ok(existsSync(e), e);
  assert.match(readFileSync(join(s.skills[0], 'SKILL.md'), 'utf8'), /^---\nname: hauptling-worker\ndescription: .+\n---/);
  const mcp = JSON.parse(f['mcp.json']);
  assert.equal(mcp.autoEnableCodemode, false);
  assert.deepEqual(mcp.mcpServers.codegraph, { exposure: 'direct', ...CODEGRAPH_SERVER });
  assert.match(f['APPEND_SYSTEM.md'], /Use `report`.*call `ask`.*`hauptling report --file`/);
  assert.match(f['APPEND_SYSTEM.md'], /codegraph_explore.*definitions.*callers/i);
  assert.match(f['APPEND_SYSTEM.md'], /Example exploration/i);
  const workerSkill = readFileSync(join(s.skills[0], 'SKILL.md'), 'utf8');
  assert.match(workerSkill, /one representative case with a shared fixture or smallest input/i);
  assert.match(workerSkill, /If the same probe fails repeatedly, isolate its smallest input and inspect the exact error/i);
  assert.match(f['APPEND_SYSTEM.md'], /one representative fixture case passing/);
  assert.match(f['APPEND_SYSTEM.md'], /isolate its smallest input and read the exact error/);
  assert.match(f['APPEND_SYSTEM.md'], /read_many/);
  assert.ok(Buffer.byteLength(f['APPEND_SYSTEM.md']) < 1500, 'lean: a small model reads it on every request');
});

test('the pi worker prompt gives focused first-failure commands for each runner', () => {
  const prompt = piFiles(ENV)['APPEND_SYSTEM.md'];
  for (const hint of ['node --test <file>', 'first `not ok` or ✖ block', '-x -q <selector>', 'cargo test <name>', 'ctest -R <name> --output-on-failure']) {
    assert.ok(prompt.includes(hint), hint);
  }
});

test('piFiles refuses a worker without its endpoint or broker', () => {
  assert.throws(() => piFiles({ HAUPTLING_BROKER: 'http://x' }), /HAUPTLING_LOCAL/);
  assert.throws(() => piFiles({ ...ENV, HAUPTLING_LOCAL: '{"endpoint":"d","models":[]}' }), /no endpoint or models/);
  assert.throws(() => piFiles({ HAUPTLING_LOCAL: ENV.HAUPTLING_LOCAL }), /HAUPTLING_BROKER/);
});

test('prepare local writes the agent dir and mcp.json; launch argv and sessions sit in the slot', () => {
  const home = mkdtempSync(join(tmpdir(), 'hl-pi-'));
  const mcpPath = join(home, 'managed-mcp.json');
  writeFileSync(mcpPath, JSON.stringify({ mcpServers: { codegraph: CODEGRAPH_SERVER, old: { type: 'sse', url: 'http://x' } } }));
  prepare('local', '/work', home, { env: ENV, mcpPath });
  const dir = join(home, '.pi', 'agent');
  assert.equal(JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8')).providers[PI_PROVIDER].models.length, 2);
  assert.ok(existsSync(join(dir, 'settings.json')) && existsSync(join(dir, 'APPEND_SYSTEM.md')) && existsSync(join(dir, 'mcp.json')));
  const mcp = JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf8'));
  assert.deepEqual(Object.keys(mcp.mcpServers), ['codegraph'], 'sse entries skipped, codegraph kept');
  assert.equal(mcp.mcpServers.codegraph.exposure, 'direct');
  assert.deepEqual(piMcpConfig(null), { autoEnableCodemode: false, mcpServers: {} });
  const other = mkdtempSync(join(tmpdir(), 'hl-pi-'));
  prepare('local', '/work', home, { env: { ...ENV, PI_CODING_AGENT_DIR: other }, mcpPath: join(home, 'missing.json') });
  assert.ok(existsSync(join(other, 'models.json')));
  assert.deepEqual(JSON.parse(readFileSync(join(other, 'mcp.json'), 'utf8')).mcpServers, {});

  const argv = launchArgv({ vendors: { local: { launch: PI_LAUNCH } } }, 'local', { id: 'Qwen3.6-35B-A3B' }, 'Read your brief');
  assert.deepEqual(argv.slice(0, 5), ['pi', '--provider', PI_PROVIDER, '--model', 'Qwen3.6-35B-A3B']);
  assert.equal(argv.at(-1), 'Read your brief');
  assert.equal(argv[argv.indexOf('--session-dir') + 1], PI_SESSIONS);
  assert.ok(argv.includes('--no-approve'), 'no project-trust prompt; the repo\'s .pi config stays out');
  assert.equal(argv.includes('--no-mcp'), false, 'MCP enabled so ~/.pi/agent/mcp.json loads');
  assert.equal(argv[argv.indexOf('--tools') + 1], 'read,bash,edit,write,grep,find,ls,read_many,report,ask,mcp__*');
  assert.ok(PI_SESSIONS.startsWith(`/home/worker/.vendor/${VENDOR_DIRS.local[0]}/`), 'sessions live in the mounted slot dir');
  assert.deepEqual(VENDOR_DIRS.local, ['pi'], 'a pi worker mounts no other vendor\'s credentials');
});

test('hooks: pi input reads like Claude\'s; context and blocks come back for the extension', () => {
  assert.deepEqual(HOOK_EVENTS.local, Object.values(HOOK_EVENT));
  const raw = hookRaw({ event: 'SessionStart', sessionId: 'sess-1', sessionFile: '/s/x.jsonl', model: 'Qwen', cwd: '/work' });
  assert.deepEqual(hookInput('local', raw), { sessionId: 'sess-1', model: 'Qwen', cwd: '/work', tool: undefined, subagent: false });
  assert.deepEqual(hookOutput('local', 'SessionStart', { context: 'id' }), { context: 'id' });
  assert.deepEqual(hookOutput('local', 'PostToolUse', { context: 'mail' }), { context: 'mail' });
  assert.equal(hookOutput('local', 'Stop', { context: 'x' }), null);
  assert.deepEqual(hookOutput('local', 'Stop', { block: 'Mail arrived: hi' }), { block: 'Mail arrived: hi' });
  assert.deepEqual(hookOutput('local', 'PreToolUse', { block: 'no' }), { block: 'no' });
  assert.deepEqual(hookOutput('local', 'UserPromptSubmit', { block: 'late' }), { context: 'late' });
  assert.equal(hookOutput('local', 'PostToolUse', {}), null);
  assert.equal(canInject('local', 'PreToolUse'), false);
  assert.equal(canInject('local', 'PostToolUse'), true);
  assert.deepEqual(parseHookOutput('noise\n{"context":"a"}\n'), { context: 'a' });
  assert.equal(parseHookOutput(''), null);
  assert.equal(parseHookOutput('not json'), null);
});

test('context guard: head and tail of a long result, with what was cut; short ones and images untouched', () => {
  assert.equal(guardText('short'), 'short');
  const long = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n');
  const g = guardText(long);
  assert.ok(g.length <= GUARD_MAX + 200);
  assert.ok(g.startsWith('line 0\n'));
  assert.ok(g.endsWith('line 2999'));
  assert.match(g, new RegExp(`\\[… ${long.length - GUARD_MAX} chars cut; read a range`));
  assert.equal(guardContent([{ type: 'text', text: 'ok' }]), null);
  const img = { type: 'image', data: 'x', mimeType: 'image/png' };
  const c = guardContent([{ type: 'text', text: long.slice(0, 3000) }, img, { type: 'text', text: long.slice(3000) }]);
  assert.deepEqual(c[0], img);
  assert.equal(c.length, 2);
  assert.match(c[1].text, /chars cut/);
});

/** A stand-in for pi's ExtensionAPI and context. */
function fakePi() {
  const handlers = {}, sent = [], tools = {};
  const entries = [
    { type: 'message', message: { role: 'user', content: 'go' } },
    { type: 'message', message: { role: 'assistant', usage: { input: 800, output: 40, cacheRead: 200, cacheWrite: 0 } } },
    { type: 'message', message: { role: 'assistant', usage: { input: 900, output: 60, cacheRead: 1000, cacheWrite: 100 } } },
  ];
  const status = [];
  const ctx = {
    cwd: '/work', model: { id: 'Qwen3.6-35B-A3B' }, hasUI: true,
    ui: { setStatus: (k, v) => status.push([k, v]) },
    sessionManager: { getSessionId: () => 'sess-1', getSessionFile: () => '/s/x_sess-1.jsonl', getEntries: () => entries },
    getContextUsage: () => ({ tokens: 2000, contextWindow: 65536, percent: 3.05 }),
  };
  const pi = {
    on: (e, h) => { (handlers[e] ||= []).push(h); },
    registerTool: (def) => { tools[def.name] = def; },
    sendUserMessage: (m) => sent.push(m),
  };
  const fire = async (e, ev = {}) => { let r; for (const h of handlers[e] || []) { const x = await h(ev, ctx); if (x !== undefined) { r = x; if (x.content) ev = { ...ev, content: x.content }; } } return r; };
  return { pi, ctx, fire, sent, status, handlers, tools };
}

test('the pi extension maps events to hooks: mail at the prompt and after tools, blocks, Stop mail starts a run', async () => {
  const { pi, fire, sent, status } = fakePi();
  const calls = [];
  const answers = { SessionStart: { context: 'Hauptling mailbox identity: local_q_abcde.' }, UserPromptSubmit: { context: 'Mail: hi' }, PostToolUse: { context: 'Mail: fix X' }, PreToolUse: { block: 'not now' }, Stop: { block: 'Mail arrived: more' } };
  const run = async (args, input) => {
    calls.push([args, JSON.parse(input)]);
    if (args[0] === 'usage') return 'ctx 3% local\n';
    return JSON.stringify(answers[args[2]] || {});
  };
  contextGuard(pi);
  hauptlingExtension(pi, { run, now: () => 1e12 });
  await fire('session_start', { reason: 'startup' });
  const [hookArgs, raw] = calls[0];
  assert.deepEqual(hookArgs, ['hook', 'local', 'SessionStart']);
  assert.deepEqual(hookInput('local', raw), { sessionId: 'sess-1', model: 'Qwen3.6-35B-A3B', cwd: '/work', tool: undefined, subagent: false });

  const r = await fire('before_agent_start', { messageType: 'user', prompt: 'go' });
  assert.equal(r.message.customType, 'hauptling');
  assert.equal(r.message.content, wrap('Hauptling mailbox identity: local_q_abcde.\nMail: hi'), 'SessionStart context comes with the first prompt');
  assert.equal(await fire('before_agent_start', {}).then(x => x.message.content), wrap('Mail: hi'), 'and only once');

  assert.deepEqual(await fire('tool_call', { toolName: 'bash', input: { command: 'ls' } }), { block: true, reason: 'not now' });
  assert.equal(calls.at(-1)[1].tool_name, 'bash');

  const long = 'x'.repeat(10000);
  const res = await fire('tool_result', { toolName: 'bash', content: [{ type: 'text', text: long }] });
  assert.match(res.content[0].text, /chars cut/, 'the guard cut it first');
  assert.equal(res.content.at(-1).text, `\n${wrap('Mail: fix X')}`, 'mail appended after the guard, never cut');

  calls.length = 0;
  await fire('agent_settled', {});
  assert.deepEqual(calls.map(c => c[0].slice(0, 3).join(' ')), ['usage local', 'hook local Stop']);
  const usage = calls[0][1];
  assert.deepEqual(usage, { session_id: 'sess-1', model: 'Qwen3.6-35B-A3B', tokens_in: 3000, tokens_out: 100, cache_read: 1200, context_tokens: 2000, context_window: 65536, context_pct: 3.05 });
  assert.deepEqual(sent, [wrap('Mail arrived: more')]);
  assert.deepEqual(status.at(-1), ['hauptling', 'ctx 3% local']);
});

test('local early-test tracker nudges after three distinct source edits and resets on a test command', () => {
  const tracker = createEarlyTestTracker();
  assert.equal(EARLY_TEST_EDIT_LIMIT, 3);
  assert.equal(tracker.onToolResult({ toolName: 'edit', input: { path: 'src/a.mjs' } }), null);
  assert.equal(tracker.onToolResult({ toolName: 'write', input: { path: 'src/b.js' } }), null);
  assert.match(tracker.onToolResult({ toolName: 'edit', input: { path: 'src/c.ts' } }), /focused test with the repo's test command/);
  assert.equal(tracker.onToolCall({ toolName: 'bash', input: { command: 'node --test test/a.test.mjs' } }), null);
  assert.equal(tracker.onToolResult({ toolName: 'edit', input: { path: 'src/d.mjs' } }), null);
  assert.equal(tracker.onToolResult({ toolName: 'edit', input: { path: 'src/e.mjs' } }), null);
  assert.match(tracker.onToolResult({ toolName: 'edit', input: { path: 'src/f.mjs' } }), /focused test with the repo's test command/);
});

test('pi extension appends an early-test reminder after the third source file edit', async () => {
  const { pi, fire } = fakePi();
  hauptlingExtension(pi, { run: async () => '' });
  for (const path of ['src/a.mjs', 'src/b.mjs']) assert.equal(await fire('tool_result', { toolName: 'edit', input: { path }, content: [{ type: 'text', text: 'ok' }] }), undefined);
  const result = await fire('tool_result', { toolName: 'write', input: { path: 'src/c.mjs' }, content: [{ type: 'text', text: 'ok' }] });
  assert.match(result.content.at(-1).text, /3 source files.*focused test with the repo's test command/);
});

test('the extension never breaks pi when the CLI fails', async () => {
  const { pi, fire, sent } = fakePi();
  hauptlingExtension(pi, { run: async () => '' });
  await fire('session_start');
  assert.equal(await fire('before_agent_start', {}), undefined);
  assert.equal(await fire('tool_call', { toolName: 'read' }), undefined);
  assert.equal(await fire('tool_result', { content: [] }), undefined);
  await fire('agent_settled', {});
  assert.deepEqual(sent, []);
});

test('pi bash guard blocks pushes and unscoped full-suite tests, while allowing scoped tests and ordinary commands', async () => {
  const { pi, fire } = fakePi();
  const calls = [];
  hauptlingExtension(pi, { run: async (args) => { calls.push(args); return '{}'; } });
  const invoke = (command) => fire('tool_call', { toolName: 'bash', input: { command } });

  const push = await invoke('cd /work && git push origin main');
  assert.equal(push.block, true);
  assert.match(push.reason, /hauptling report/);
  assert.equal((await invoke('git -C /work push origin main')).block, true);

  for (const command of ['npm test', 'npm test 2>&1 | tail -10', 'node --test', 'node --test 2>&1 | grep foo']) {
    const blocked = await invoke(command);
    assert.equal(blocked.block, true, command);
    assert.match(blocked.reason, /Add a file or selector for a focused run/);
  }
  assert.equal(await invoke('npm test -- test/pi-worker.test.mjs'), undefined);
  assert.equal(await invoke('node --test test/pi-worker.test.mjs'), undefined);
  assert.equal(await invoke("echo 'git push'"), undefined);
  assert.equal(calls.length, 3, 'only allowed commands reach the hook');
});

test('pi bash guard refuses suite-wide path arguments and npm shorthand, not only bare test commands', async () => {
  const { pi, fire } = fakePi();
  hauptlingExtension(pi, { run: async () => '{}' });
  const invoke = (command) => fire('tool_call', { toolName: 'bash', input: { command } });

  for (const command of ['node --test test/*.test.mjs', 'node --test test/', 'npm test -- test/*.test.mjs', 'npm t', 'npm test 2>&1 | grep -m1 not ok']) {
    const blocked = await invoke(command);
    assert.equal(blocked?.block, true, command);
    assert.match(blocked.reason, /full test suite|hauptling report/, command);
  }
  assert.equal(await invoke('node --test test/pi-worker.test.mjs'), undefined);
  assert.equal(await invoke('node --test test/pi-worker.test.mjs 2>&1 | grep -m1 -A 15 "^not ok"'), undefined);
});

test('pi forwards the focused Bash call and its matching result to the test recorder', async () => {
  const { pi, fire } = fakePi();
  const hooks = [];
  hauptlingExtension(pi, { run: async (args, stdin) => { hooks.push([args[2], JSON.parse(stdin)]); return '{}'; } });
  const tool = { toolName: 'bash', toolCallId: 'test-call', input: { command: 'node --test test/util.test.mjs' } };
  await fire('tool_call', tool);
  await fire('tool_result', { ...tool, content: [] });
  assert.deepEqual(hooks.map(([event, raw]) => [event, raw.tool_use_id, raw.tool_input.command]), [
    ['PreToolUse', 'test-call', tool.input.command],
    ['PostToolUse', 'test-call', tool.input.command],
  ]);
});

test('pi bash guard reads the test argv from the worker checkout and allows pytest selectors', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'hl-pi-pytest-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'hauptling.json'), JSON.stringify({ test: ['pytest', '-q', '{selector}'] }));
  const { pi, fire, ctx } = fakePi();
  ctx.cwd = cwd;
  const calls = [];
  hauptlingExtension(pi, { run: async (args) => { calls.push(args); return '{}'; } });
  const invoke = (command) => fire('tool_call', { toolName: 'bash', input: { command } });

  for (const command of ['pytest -q', 'CI=1 pytest -q 2>&1 | tail -10', 'echo ready && pytest -q >run.log']) {
    const blocked = await invoke(command);
    assert.equal(blocked?.block, true, command);
    assert.match(blocked.reason, /pytest -q/);
  }
  for (const command of ["pytest -q -k 'api or routes'", 'pytest -q tests/test_api.py::test_get', "echo 'ready; pytest -q'"]) {
    assert.equal(await invoke(command), undefined, command);
  }
  assert.equal(calls.length, 3);
});

test('usage: a pi worker\'s payload normalises to tokens and context, costs nothing, has no windows', () => {
  const p = usagePayload([{ type: 'message', message: { role: 'assistant', usage: { input: 10, output: 5, cacheRead: 90, cacheWrite: 0 } } }, { type: 'compaction', usage: { input: 100, output: 20 } }],
    { sessionId: 's', model: 'm', context: { tokens: 6553.6, contextWindow: 65536, percent: null } });
  assert.deepEqual(p, { session_id: 's', model: 'm', tokens_in: 200, tokens_out: 25, cache_read: 90, context_tokens: 6553.6, context_window: 65536, context_pct: 10 });
  assert.deepEqual(usagePayload([]).tokens_in, null);
  const u = normalizeUsage('local', p, { usd_in: 0, usd_out: 0 });
  assert.deepEqual(u, { model: 'm', tokens_in: 200, tokens_out: 25, cache_read_tokens: 90, context_pct: 10, context_tokens: 6553.6, limits: [], cost_usd: 0, cost_estimated: true });
  assert.equal(normalizeUsage('local', {}).context_pct, null);
  assert.match(statusLine('local', p), /\S/);
});

test('session roots: a pi session is parked and restored like the others', () => {
  assert.deepEqual(SESSION_ROOTS.local, ['pi/sessions']);
  const slot = mkdtempSync(join(tmpdir(), 'hl-slot-'));
  const id = '01a236c4-8ef8-7322-a50e-07f9274ed3b2';
  mkdirSync(join(slot, 'pi', 'sessions'), { recursive: true });
  writeFileSync(join(slot, 'pi', 'sessions', `2026-12-02T12-39-41-049Z_${id}.jsonl`), '{"type":"session"}\n');
  writeFileSync(join(slot, 'pi', 'sessions', '2026-12-02T12-00-00-000Z_other-session-0000.jsonl'), '{}\n');
  writeFileSync(join(slot, 'pi', 'auth.json'), '{"secret":1}');
  assert.deepEqual(sessionFiles(slot, 'local', id), [`pi/sessions/2026-12-02T12-39-41-049Z_${id}.jsonl`]);
  const store = mkdtempSync(join(tmpdir(), 'hl-store-'));
  saveSession({ slotRoot: slot, store, vendor: 'local', sessionId: id });
  const other = mkdtempSync(join(tmpdir(), 'hl-slot-'));
  assert.deepEqual(restoreSession({ slotRoot: other, store, vendor: 'local' }), [`pi/sessions/2026-12-02T12-39-41-049Z_${id}.jsonl`]);
  assert.equal(existsSync(join(other, 'pi', 'auth.json')), false);
});

test('the local vendor: endpoint models as a vendor entry, Qwen tier 1 / others tier 0 and free; its env for prepare', () => {
  const cfg = {
    vendors: { claude: { models: [] } }, order: ['claude'],
    local: { endpoints: [
      { name: 'desktop', url: 'http://desktop:9931', models: { 'Qwen3.6-35B-A3B': { ctx: 65536 }, small: { tier: 1, reasoning: true } }, jobs: { worker: ['Qwen3.6-35B-A3B', 'gemma4-12b', 'small'] } },
      { name: 'laptop', url: 'http://laptop:9931', models: { 'Qwen3.6-35B-A3B': {}, tiny: {} } },
    ] },
  };
  const found = { endpoints: [{ name: 'desktop', models: [{ id: 'gemma4-12b', loaded: true, ctx: 32768 }, { id: 'embed', loaded: true, ctx: 512 }] }] };
  const v = localVendor(cfg, found);
  assert.deepEqual(v.launch, PI_LAUNCH);
  assert.deepEqual(v.models.map(m => [m.id, m.endpoint, m.tier, m.ctx, m.reasoning]), [
    ['gemma4-12b', 'desktop', 0, 32768, false], ['Qwen3.6-35B-A3B', 'desktop', 1, 65536, true], ['small', 'desktop', 1, null, true], ['Qwen3.6-35B-A3B', 'laptop', 1, null, true], ['tiny', 'laptop', 0, null, false],
  ], 'jobs.worker limits the desktop\'s; a shared model has an entry for each endpoint');
  assert.equal(v.models[0].usd_in, 0);
  const all = withLocalVendor(cfg, found);
  assert.deepEqual(all.order, ['claude'], 'not in the rotation');
  assert.ok(all.vendors.claude && all.vendors.local);
  assert.equal(withLocalVendor({ vendors: {} }).vendors.local.models.length, 0);
  const env = JSON.parse(workerLocalEnv(v, 'small'));
  assert.equal(env.endpoint, 'desktop');
  assert.deepEqual(env.models.find(m => m.id === 'small'), { id: 'small', ctx: DEFAULT_WORKER_CTX, reasoning: true });
  assert.equal(env.models.length, 3);
  assert.throws(() => workerLocalEnv(v, 'nope'), /No local model/);
});

test('local is a worker vendor, not a paid one: identities, no keys', () => {
  assert.ok(isWorkerVendor('local'));
  assert.equal(isFamily('local'), false);
  assert.ok(isIdentity('local_qwen3.6-35b-a3b_abcde'));
  assert.equal(getKey('local'), null);
});

test('context guard budget: brief.md gets BRIEF_GUARD_MAX, read_many/codegraph get READ_MANY_MAX, other tools keep GUARD_MAX', async () => {
  assert.equal(guardMaxFor('bash'), GUARD_MAX);
  assert.equal(guardMaxFor('read'), GUARD_MAX);
  assert.equal(guardMaxFor('read', { path: 'src/a.mjs' }, '/work'), GUARD_MAX);
  assert.equal(guardMaxFor('read', { path: 'sub/.hauptling/brief.md' }, '/work'), GUARD_MAX);
  assert.equal(guardMaxFor('read', { path: '.hauptling/brief.md' }, '/work'), BRIEF_GUARD_MAX);
  assert.equal(guardMaxFor('read', { path: '@./.hauptling/brief.md' }, '/work'), BRIEF_GUARD_MAX);
  assert.equal(guardMaxFor('read', { path: '/work/.hauptling/brief.md' }, '/work'), BRIEF_GUARD_MAX);
  assert.equal(guardMaxFor('read_many'), READ_MANY_MAX);
  assert.equal(guardMaxFor('mcp__codegraph__codegraph_explore'), READ_MANY_MAX);
  const { pi, fire } = fakePi();
  contextGuard(pi);
  const mid = 'a'.repeat(GUARD_MAX + 500);
  assert.match((await fire('tool_result', { toolName: 'bash', content: [{ type: 'text', text: mid }] })).content[0].text, /chars cut/);
  assert.equal(await fire('tool_result', { toolName: 'read_many', content: [{ type: 'text', text: mid }] }), undefined);
  assert.equal(await fire('tool_result', { toolName: 'mcp__codegraph__codegraph_explore', content: [{ type: 'text', text: mid }] }), undefined);

  // Realistic first-read path: a brief with a 20k+ char CodeGraph lookup bounded by localRelevantContext
  // plus end-of-brief requirements passes through contextGuard intact.
  const hugeExplore = [
    '**Exploration: src/pi/worker.mjs normalizeRange**',
    '**`src/pi/worker.mjs`**',
    '```javascript',
    ...Array.from({ length: 260 }, (_, i) => `${i + 1}\texport const line_${i + 1} = "${'x'.repeat(70)}";`),
    '```',
  ].join('\n');
  assert.ok(hugeExplore.length > 20000);
  const relevant = await localRelevantContext('Update `normalizeRange` in src/pi/worker.mjs.', async () => hugeExplore);
  assert.ok(relevant.length <= BRIEF_CONTEXT_MAX_CHARS, `relevant (${relevant.length}) <= ${BRIEF_CONTEXT_MAX_CHARS}`);
  assert.ok(relevant.split('\n').length <= BRIEF_CONTEXT_MAX_LINES);
  const briefDoc = `# Task\nUpdate normalizeRange.\n\nRequirement at end: MUST keep zero imports.\n\n## Likely relevant\n\n${relevant}\n\n---\nHauptling worker notes: commit on branch.`;
  assert.ok(briefDoc.length > GUARD_MAX && briefDoc.length <= BRIEF_GUARD_MAX);
  const guardedBrief = await fire('tool_result', {
    toolName: 'read',
    input: { path: '.hauptling/brief.md' },
    content: [{ type: 'text', text: briefDoc }],
  });
  assert.equal(guardedBrief, undefined, 'first read of .hauptling/brief.md passes through contextGuard uncut');
});

test('re-read de-duplication: repeat path+range returns unchanged notice; edit/write, stat change and compaction invalidate', async () => {
  const { pi, fire } = fakePi();
  const sigs = { '/work/src/a.mjs': '100:50', '/work/src/b.mjs': '100:50' };
  let mail = null;
  const run = async (args) => (args[2] === 'PostToolUse' && mail ? JSON.stringify({ context: mail }) : '');
  hauptlingExtension(pi, { run, stat: (f) => sigs[f] ?? null });

  assert.equal(normalizePath('@./src/../src/a.mjs', '/work'), '/work/src/a.mjs');

  // Turn 1: initial read of src/a.mjs lines 1-20 passes through unchanged.
  await fire('turn_start');
  const first = await fire('tool_result', { toolName: 'read', input: { path: 'src/a.mjs', offset: 1, limit: 20 }, content: [{ type: 'text', text: 'content A' }] });
  assert.equal(first, undefined);

  // Turn 2: repeat of same path+range (via normalized ./src/a.mjs) returns unchanged notice.
  await fire('turn_start');
  const dup = await fire('tool_result', { toolName: 'read', input: { path: './src/a.mjs', offset: 1, limit: 20 }, content: [{ type: 'text', text: 'content A' }] });
  assert.equal(dup.content[0].text, './src/a.mjs:1-20: unchanged since your read at turn 1.');

  // Different range on same file is NOT deduped.
  const otherRange = await fire('tool_result', { toolName: 'read', input: { path: 'src/a.mjs', offset: 21, limit: 20 }, content: [{ type: 'text', text: 'lines 21-40' }] });
  assert.equal(otherRange, undefined);

  // Errored read is neither cached nor deduped.
  const errRead = await fire('tool_result', { toolName: 'read', isError: true, input: { path: 'src/missing.mjs' }, content: [{ type: 'text', text: 'ENOENT' }] });
  assert.equal(errRead, undefined);
  const okAfterErr = await fire('tool_result', { toolName: 'read', input: { path: 'src/missing.mjs' }, content: [{ type: 'text', text: 'now exists' }] });
  assert.equal(okAfterErr, undefined);

  // Mail appended even on a deduped read.
  mail = 'Mail: check edge case';
  const dupWithMail = await fire('tool_result', { toolName: 'read', input: { path: '@src/a.mjs', offset: 1, limit: 20 }, content: [{ type: 'text', text: 'content A' }] });
  assert.match(dupWithMail.content[0].text, /unchanged since your read at turn 1/);
  assert.equal(dupWithMail.content[1].text, `\n${wrap('Mail: check edge case')}`);
  mail = null;

  // Read src/b.mjs too, then edit src/a.mjs: only src/a.mjs is invalidated.
  await fire('tool_result', { toolName: 'read', input: { path: 'src/b.mjs' }, content: [{ type: 'text', text: 'B' }] });
  await fire('tool_result', { toolName: 'edit', input: { path: 'src/a.mjs' }, content: [{ type: 'text', text: 'edited' }] });
  await fire('turn_start');
  assert.equal(await fire('tool_result', { toolName: 'read', input: { path: 'src/a.mjs', offset: 1, limit: 20 }, content: [{ type: 'text', text: 'edited A' }] }), undefined);
  assert.match((await fire('tool_result', { toolName: 'read', input: { path: 'src/b.mjs' }, content: [{ type: 'text', text: 'B' }] })).content[0].text, /unchanged since your read at turn 2/);

  // Write invalidates too.
  await fire('tool_result', { toolName: 'write', input: { path: 'src/b.mjs' }, content: [{ type: 'text', text: 'written' }] });
  assert.equal(await fire('tool_result', { toolName: 'read', input: { path: 'src/b.mjs' }, content: [{ type: 'text', text: 'B2' }] }), undefined);

  // On-disk stat change (e.g. bash modified file) invalidates automatically.
  sigs['/work/src/b.mjs'] = '200:60';
  assert.equal(await fire('tool_result', { toolName: 'read', input: { path: 'src/b.mjs' }, content: [{ type: 'text', text: 'B3' }] }), undefined);

  // Compaction clears the read tracker.
  await fire('session_compact');
  assert.equal(await fire('tool_result', { toolName: 'read', input: { path: 'src/b.mjs' }, content: [{ type: 'text', text: 'B3' }] }), undefined);
});

test('read_many tool: batches ranges with line numbers, dedupes with read, handles errors and enforces maxChars bound', async () => {
  const files = {
    '/work/src/a.mjs': 'alpha1\nalpha2\nalpha3\nalpha4\n',
    '/work/src/b.mjs': 'beta1\nbeta2\n',
    '/work/src/big.mjs': Array.from({ length: 200 }, (_, i) => `big-line-${i + 1}: ${'x'.repeat(40)}`).join('\n') + '\n',
  };
  const readFile = (p) => { if (!(p in files)) throw new Error(`ENOENT: ${p}`); return files[p]; };
  const { pi, ctx, fire, tools } = fakePi();
  hauptlingExtension(pi, { run: async () => '', readFile, stat: () => '1:1', readManyMax: 600 });
  assert.ok(tools.read_many, 'read_many custom tool registered');
  assert.deepEqual(tools.read_many.parameters, READ_MANY_SCHEMA);

  await fire('turn_start'); // turn 1
  const r1 = await tools.read_many.execute('id1', {
    reads: [{ path: 'src/a.mjs', offset: 2, limit: 2 }, { path: 'src/nope.mjs' }, { path: 'src/b.mjs' }],
  }, undefined, undefined, ctx);
  const t1 = r1.content[0].text;
  assert.match(t1, /=== src\/a\.mjs:2-3 ===\n2\talpha2\n3\talpha3/);
  assert.match(t1, /=== src\/nope\.mjs ===\n\[error: ENOENT/);
  assert.match(t1, /=== src\/b\.mjs ===\n1\tbeta1\n2\tbeta2/);

  // Cross-tool dedupe: turn 2 built-in `read` on src/b.mjs sees turn 1's read_many.
  await fire('turn_start'); // turn 2
  const dupRead = await fire('tool_result', { toolName: 'read', input: { path: 'src/b.mjs' }, content: [{ type: 'text', text: 'beta1\nbeta2\n' }] });
  assert.equal(dupRead.content[0].text, 'src/b.mjs: unchanged since your read at turn 1.');

  // Repeat inside read_many also dedupes.
  const r2 = await tools.read_many.execute('id2', { reads: [{ path: 'src/a.mjs', offset: 2, limit: 2 }] }, undefined, undefined, ctx);
  assert.match(r2.content[0].text, /unchanged since your read at turn 1/);

  // Hard output bound + fair sharing: a huge first file never exceeds maxChars and never starves the second file.
  const bounded = await formatReadMany([{ path: 'src/big.mjs' }, { path: 'src/b.mjs' }], { cwd: '/work', maxChars: 600, readFile });
  assert.ok(bounded.length <= 600, `bounded (${bounded.length}) <= 600`);
  assert.match(bounded, /=== src\/big\.mjs ===/);
  assert.match(bounded, /truncated at line/);
  assert.match(bounded, /=== src\/b\.mjs ===\n1\tbeta1/, 'second file still gets its fair share');

  // Exhausted budget omits trailing entries cleanly within maxChars.
  const many = Array.from({ length: 15 }, (_, i) => ({ path: 'src/big.mjs', offset: i + 1, limit: 5 }));
  const tight = await formatReadMany(many, { cwd: '/work', maxChars: 350, readFile });
  assert.ok(tight.length <= 350, `tight (${tight.length}) <= 350`);
  assert.equal(createReadTracker().check('/x', '1:*'), null);
});

test('read_many truncation & stat regressions: truncated ranges are never cached; deleted files surface ENOENT', async () => {
  const longLine = 'L'.repeat(5500);
  const files = {
    '/work/src/wide.mjs': `${longLine}\nsecond\n`,
    '/work/src/short.mjs': 'short\n',
  };
  const readFile = (p) => { if (!(p in files)) throw new Error(`ENOENT: ${p}`); return files[p]; };
  const { pi, ctx, fire, tools } = fakePi();
  contextGuard(pi);
  hauptlingExtension(pi, { run: async () => '', readFile, stat: (p) => (p in files ? `1:${files[p].length}` : null), readManyMax: READ_MANY_MAX });

  await fire('turn_start'); // turn 1: two-file batch gives wide.mjs ~4000 chars, so its 5500-char line 1 truncates.
  const batch = await tools.read_many.execute('id1', {
    reads: [{ path: 'src/wide.mjs', offset: 1, limit: 1 }, { path: 'src/short.mjs' }],
  }, undefined, undefined, ctx);
  assert.match(batch.content[0].text, /=== src\/wide\.mjs:1-1 ===\n\[… truncated at line 1/);
  assert.match(batch.content[0].text, /=== src\/short\.mjs ===\n1\tshort/);

  // Built-in read after truncated read_many is NOT suppressed as unchanged.
  await fire('turn_start'); // turn 2
  const builtinAfterTrunc = await fire('tool_result', {
    toolName: 'read', input: { path: 'src/wide.mjs', offset: 1, limit: 1 }, content: [{ type: 'text', text: longLine }],
  });
  assert.doesNotMatch(builtinAfterTrunc.content[0].text, /unchanged since your read/, 'truncated read_many did not suppress built-in read');
  assert.match(builtinAfterTrunc.content[0].text, /chars cut/, 'built-in read itself hit context guard');

  // Retrying that exact range alone in read_many fits the 8000-char budget and returns the full line (not "unchanged").
  await fire('turn_start'); // turn 3
  const retry = await tools.read_many.execute('id2', {
    reads: [{ path: 'src/wide.mjs', offset: 1, limit: 1 }],
  }, undefined, undefined, ctx);
  assert.doesNotMatch(retry.content[0].text, /unchanged since your read/);
  assert.ok(retry.content[0].text.includes(longLine), 'retry delivers full 5500-char line');

  // Now that the full range reached the model, repeating it DOES dedupe.
  await fire('turn_start'); // turn 4
  const afterFull = await tools.read_many.execute('id3', {
    reads: [{ path: 'src/wide.mjs', offset: 1, limit: 1 }],
  }, undefined, undefined, ctx);
  assert.match(afterFull.content[0].text, /unchanged since your read at turn 3/);

  // Failed stat never counts as a cache hit: deleting a previously read file via bash surfaces ENOENT.
  const tracker = createReadTracker();
  tracker.record('/work/x.mjs', '1:*', 1, 'sig1');
  assert.equal(tracker.check('/work/x.mjs', '1:*', null), null, 'null stat cannot hit cache');
  tracker.record('/work/y.mjs', '1:*', 1, null);
  assert.equal(tracker.check('/work/y.mjs', '1:*', null), null, 'null stat is never cached');

  const dir = mkdtempSync(join(tmpdir(), 'hl-del-'));
  const f = join(dir, 'ephemeral.mjs');
  writeFileSync(f, 'export const a = 1;\n');
  const { pi: pi2, ctx: ctx2, fire: fire2, tools: tools2 } = fakePi();
  ctx2.cwd = dir;
  hauptlingExtension(pi2, { run: async () => '' });
  await fire2('turn_start');
  const firstReal = await tools2.read_many.execute('r1', { reads: [{ path: 'ephemeral.mjs' }] }, undefined, undefined, ctx2);
  assert.match(firstReal.content[0].text, /1\texport const a = 1;/);
  unlinkSync(f);
  await fire2('turn_start');
  const afterDel = await tools2.read_many.execute('r2', { reads: [{ path: 'ephemeral.mjs' }] }, undefined, undefined, ctx2);
  assert.doesNotMatch(afterDel.content[0].text, /unchanged since your read/);
  assert.match(afterDel.content[0].text, /\[error: ENOENT/);
});

test('read_many async streaming: bounded on large files, rejects FIFO/dir without blocking, honors AbortSignal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-stream-'));
  const bigPath = join(dir, 'big.txt');
  const line = `${'x'.repeat(1023)}\n`;
  writeFileSync(bigPath, `first-line-ok\n${line.repeat(2500)}`); // ~2.5 MiB

  // Streaming ranged read reads offset 1, limit 1 without loading the entire file.
  const one = await readFileRange(bigPath, { start: 1, limit: 1, maxChars: 4000, chunkBytes: 4096 });
  assert.deepEqual(one.lines, ['first-line-ok']);
  assert.equal(one.hasMore, false);
  assert.equal(one.totalLines, null, 'stopped early without scanning to EOF');

  // Scan ceiling protects against huge offsets into multi-MB files.
  const limited = await readFileRange(bigPath, { start: 2000, limit: 1, maxChars: 4000, maxScanBytes: 16384, chunkBytes: 4096 });
  assert.equal(limited.scanLimited, true);
  assert.deepEqual(limited.lines, []);

  // Real FIFO and directory are rejected immediately without blocking the event loop.
  const fifoPath = join(dir, 'pipe.fifo');
  execFileSync('mkfifo', [fifoPath]);
  const subDir = join(dir, 'subdir');
  mkdirSync(subDir);
  const { pi, ctx, tools } = fakePi();
  ctx.cwd = dir;
  hauptlingExtension(pi, { run: async () => '' });
  const nonReg = await tools.read_many.execute('nr1', {
    reads: [{ path: 'pipe.fifo' }, { path: 'subdir' }, { path: 'big.txt', offset: 1, limit: 1 }],
  }, undefined, undefined, ctx);
  assert.match(nonReg.content[0].text, /=== pipe\.fifo ===\n\[error: not a regular file \(FIFO\)\]/);
  assert.match(nonReg.content[0].text, /=== subdir ===\n\[error: not a regular file \(directory\)\]/);
  assert.match(nonReg.content[0].text, /=== big\.txt:1-1 ===\n1\tfirst-line-ok/);

  // AbortSignal cancellation: pre-aborted signal rejects execute immediately.
  const ac = new AbortController();
  ac.abort(new Error('cancelled by user'));
  await assert.rejects(
    tools.read_many.execute('ab1', { reads: [{ path: 'big.txt', offset: 1, limit: 1 }] }, ac.signal, undefined, ctx),
    /cancelled by user/,
  );

  // Mid-read AbortSignal cancellation stops an ongoing multi-item batch.
  const ac2 = new AbortController();
  let calls = 0;
  await assert.rejects(
    formatReadMany([{ path: 'a.mjs' }, { path: 'b.mjs' }], {
      cwd: dir,
      signal: ac2.signal,
      readRange: async () => {
        calls += 1;
        ac2.abort();
        return { lines: ['ok'], hasMore: false, totalLines: 1, sig: '1:1' };
      },
    }),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(calls, 1, 'second file never read after abort');
});

test('serial single-read nudge: injects after 4 consecutive single read-only turns, respects codegraph availability, and resets', async () => {
  const { pi, fire } = fakePi();
  hauptlingExtension(pi, { run: async () => '', hasCodegraph: true });
  const stepTurn = async (calls) => {
    await fire('turn_start');
    for (const c of calls) await fire('tool_call', c);
    return fire('turn_end', { entries: [] });
  };

  assert.equal(SERIAL_READ_NUDGE, 4);
  // 3 single read-only turns -> no nudge yet.
  assert.equal(await stepTurn([{ toolName: 'read', input: { path: 'a.mjs' } }]), undefined);
  assert.equal(await stepTurn([{ toolName: 'grep', input: { pattern: 'foo' } }]), undefined);
  assert.equal(await stepTurn([{ toolName: 'find', input: { pattern: '*.mjs' } }]), undefined);
  // 4th consecutive single read-only turn -> nudge injected via turn_end custom_message!
  const nudged = await stepTurn([{ toolName: 'ls', input: {} }]);
  assert.equal(nudged.entries.length, 1);
  assert.equal(nudged.entries[0].type, 'custom_message');
  assert.equal(nudged.entries[0].customType, 'hauptling');
  assert.match(nudged.entries[0].content, /<hauptling>[\s\S]*4 consecutive turns[\s\S]*read_many[\s\S]*codegraph_explore[\s\S]*<\/hauptling>/);

  // When codegraph is disabled (mcp.json omits codegraph), APPEND_SYSTEM.md and the nudge omit codegraph_explore.
  const noCgFiles = piFiles(ENV, undefined, { mcp: { mcpServers: {} } });
  assert.doesNotMatch(noCgFiles['APPEND_SYSTEM.md'], /codegraph_explore/);
  assert.match(noCgFiles['APPEND_SYSTEM.md'], /grep.*find/i);
  const rawAppend = readFileSync(join(process.cwd(), 'src', 'pi', 'APPEND_SYSTEM.md'), 'utf8');
  assert.match(rawAppend, /when.*codegraph_explore.*available.*otherwise.*grep/is);

  const agentDir = mkdtempSync(join(tmpdir(), 'hl-nocg-'));
  writeFileSync(join(agentDir, 'mcp.json'), JSON.stringify({ autoEnableCodemode: false, mcpServers: {} }));
  assert.equal(detectCodegraph({ PI_CODING_AGENT_DIR: agentDir }), false);
  const { pi: piNoCg, fire: fireNoCg } = fakePi();
  hauptlingExtension(piNoCg, { run: async () => '', hasCodegraph: detectCodegraph({ PI_CODING_AGENT_DIR: agentDir }) });
  let noCgNudge;
  for (let i = 0; i < 4; i++) {
    await fireNoCg('turn_start');
    await fireNoCg('tool_call', { toolName: 'read', input: { path: `f${i}.mjs` } });
    noCgNudge = await fireNoCg('turn_end', { entries: [] });
  }
  assert.doesNotMatch(noCgNudge.entries[0].content, /codegraph_explore/);
  assert.match(noCgNudge.entries[0].content, /grep\/find/);

  writeFileSync(join(agentDir, 'mcp.json'), JSON.stringify({ autoEnableCodemode: false, mcpServers: { codegraph: CODEGRAPH_SERVER } }));
  assert.equal(detectCodegraph({ PI_CODING_AGENT_DIR: agentDir }), true);

  // Resets after nudging, on 2+ calls in one turn, on multi-file read_many, and on edit/bash.
  const st = createSerialReadTracker();
  assert.equal(st.onTurnEnd([{ toolName: 'read' }]), null);
  assert.equal(st.onTurnEnd([{ toolName: 'read_many', input: { reads: [{ path: 'a' }] } }]), null); // 1-item read_many counts
  assert.equal(st.streak, 2);
  assert.equal(st.onTurnEnd([{ toolName: 'read_many', input: { reads: [{ path: 'a' }, { path: 'b' }] } }]), null); // 2+ resets
  assert.equal(st.streak, 0);
  assert.equal(st.onTurnEnd([{ toolName: 'read' }]), null);
  assert.equal(st.onTurnEnd([{ toolName: 'read' }, { toolName: 'grep' }]), null); // parallel calls reset
  assert.equal(st.streak, 0);
  assert.equal(st.onTurnEnd([{ toolName: 'read' }]), null);
  assert.equal(st.onTurnEnd([{ toolName: 'edit' }]), null); // edit resets
  assert.equal(st.streak, 0);
});

test('local turn budget nudges at 75% and 90%, and starts a fresh count after report', () => {
  const tracker = createTurnBudgetTracker({ budget: 10 });
  for (let i = 0; i < 7; i++) assert.equal(tracker.onTurnEnd([]), null);
  assert.match(tracker.onTurnEnd([]), /8 of 10 turns used[\s\S]*2 remain[\s\S]*commit[\s\S]*hauptling report/);
  assert.match(tracker.onTurnEnd([]), /9 of 10 turns used[\s\S]*1 remain/);
  assert.equal(tracker.onTurnEnd([{ toolName: 'report' }]), null);
  for (let i = 0; i < 7; i++) assert.equal(tracker.onTurnEnd([]), null);
  assert.match(tracker.onTurnEnd([]), /8 of 10 turns used/);
  assert.match(tracker.onTurnEnd([]), /9 of 10 turns used/);
});

test('pi turn checkpoint injects a one-shot brief verification and partial report reminder at 80 percent', async () => {
  const { pi, fire } = fakePi();
  hauptlingExtension(pi, { run: async () => '', turnBudget: 5 });
  for (let i = 0; i < 3; i++) {
    await fire('turn_start');
    assert.equal(await fire('turn_end', { entries: [] }), undefined);
  }
  await fire('turn_start');
  const checkpoint = await fire('turn_end', { entries: [] });
  assert.match(checkpoint.entries[0].content, /1 turns remain.*Verify every brief requirement.*targeted tests.*commit\/report partial/i);
  await fire('turn_start');
  assert.equal(await fire('turn_end', { entries: [] }), undefined, 'the checkpoint is sent once');
  const tracker = createTurnCheckpoint(10);
  for (let i = 0; i < 7; i++) assert.equal(tracker.onTurnEnd(), null);
  assert.match(tracker.onTurnEnd(), /2 turns remain/);
});

test('brief context: extracts paths/symbols, bounds lines+chars closing fences, rejects all-term misses and keeps partial-match notes', async () => {
  const brief = [
    '# Fix `piFiles` and `localBrief`',
    'Touch `src/pi/worker.mjs`, src/vendors.mjs, and `test/pi-worker.test.mjs`.',
    'Ignore https://example.com/foo/bar.mjs and .hauptling/brief.md and `hauptling report --status partial`.',
    'Also check `PI_LAUNCH` and guardContent.',
  ].join('\n');
  const terms = extractBriefTerms(brief);
  assert.deepEqual(terms.paths, ['src/pi/worker.mjs', 'src/vendors.mjs', 'test/pi-worker.test.mjs']);
  assert.ok(terms.symbols.includes('piFiles') && terms.symbols.includes('localBrief') && terms.symbols.includes('PI_LAUNCH') && terms.symbols.includes('guardContent'));
  assert.ok(!terms.paths.some(p => p.includes('example.com') || p.includes('.hauptling')));

  // Fallback to title words when brief names no files or code symbols.
  assert.equal(extractBriefTerms('# Fix login timeout\nMake it faster.').query, 'Fix login timeout');

  // boundLines strictly caps <= maxLines and <= maxChars, closing open code fences.
  const huge = ['**`src/a.mjs`**', '```javascript', ...Array.from({ length: 500 }, (_, i) => `${i + 1}\tline ${i + 1}`), '```'].join('\n');
  const capped = boundLines(huge, BRIEF_CONTEXT_MAX_LINES);
  const cappedLines = capped.split('\n');
  assert.ok(cappedLines.length <= BRIEF_CONTEXT_MAX_LINES, `lines (${cappedLines.length}) <= ${BRIEF_CONTEXT_MAX_LINES}`);
  assert.equal(cappedLines.filter(l => l.startsWith('```')).length % 2, 0, 'fences balanced');
  assert.match(cappedLines.at(-1), /truncated at 400 lines/);

  const wide = ['**`src/w.mjs`**', '```javascript', ...Array.from({ length: 200 }, (_, i) => `${i + 1}\t${'z'.repeat(120)}`), '```'].join('\n');
  const charCapped = boundLines(wide, BRIEF_CONTEXT_MAX_LINES, 3000);
  assert.ok(charCapped.length <= 3000, `chars (${charCapped.length}) <= 3000`);
  assert.equal(charCapped.split('\n').filter(l => l.startsWith('```')).length % 2, 0, 'fences balanced on char cap');
  assert.match(charCapped.split('\n').at(-1), /truncated at 3000 chars/);

  // Real CodeGraph all-term miss: unknown symbol returns Exploration + "Not in the index" + unrelated files -> treated as miss ('').
  const realAllMiss = [
    '**Exploration: UnindexedNovelThing**',
    '',
    'Found 101 symbols across 4 files.',
    '',
    '> **Not in the index:** `UnindexedNovelThing`. No indexed symbol, file, signature or comment uses this name, so the code below matches the query\'s other words, not it. If it is defined in this project, the file defining it is not indexed: `codegraph status` shows what is.',
    '',
    '**Blast radius — what depends on these (update/verify before editing)**',
    '- `isWsl` (src/platform/linux.mjs:7) — 2 callers',
    '',
    '**Source Code**',
    '> The code below is the **verbatim, current on-disk source** of these files.',
    '**`web/dashboard/app.js`**',
    '```javascript\n1\tconst unrelated = 1;\n```',
  ].join('\n');
  assert.equal(isExploreMiss(realAllMiss, ['UnindexedNovelThing']), true);
  assert.equal(await localRelevantContext('Implement `UnindexedNovelThing`.', async () => realAllMiss), '');

  // Real CodeGraph partial match: preserves concise Not-in-the-index warning while stripping verbatim boilerplate.
  const calls = [];
  const partialHit = await localRelevantContext('Update `piFiles` and `UnindexedNovelThing`.', async (argv) => {
    calls.push(argv);
    return [
      '**Exploration: piFiles UnindexedNovelThing**',
      '',
      'Found 84 symbols across 4 files.',
      '',
      '> **Not in the index:** `UnindexedNovelThing`. No indexed symbol, file, signature or comment uses this name, so the code below matches the query\'s other words, not it.',
      '',
      '> The code below is the **verbatim, current on-disk source** of these files.',
      '**`src/vendors.mjs`**',
      '```js\n1\texport function piFiles() {}\n```',
    ].join('\n');
  });
  assert.equal(calls[0][1], 'explore');
  assert.match(partialHit, /Not in the index:\*\* `UnindexedNovelThing`/, 'preserves partial-match warning');
  assert.doesNotMatch(partialHit, /verbatim, current on-disk source/, 'strips verbose boilerplate');
  assert.match(partialHit, /export function piFiles/);

  // Real CodeGraph output shape for combined all-term miss -> paths-only explore -> codegraph node fallback.
  const missCalls = [];
  const fallback = await localRelevantContext('Edit src/pi/worker.mjs for `UnindexedNovelThing`.', async (argv) => {
    missCalls.push(argv);
    if (argv[1] === 'explore' && argv[2].includes('UnindexedNovelThing')) {
      return [
        '**Exploration: src/pi/worker.mjs UnindexedNovelThing**',
        'Found 101 symbols across 4 files. No indexed file uniquely matches `src/pi/worker.mjs`.',
        '> **Not in the index:** `UnindexedNovelThing`. No indexed symbol, file, signature or comment uses this name.',
        '**`web/dashboard/app.js`**\n```js\n1\tconst unrelated = 1;\n```',
      ].join('\n');
    }
    if (argv[1] === 'explore') {
      return 'No relevant code found for "src/pi/worker.mjs" (no indexed file uniquely matches `src/pi/worker.mjs`)';
    }
    return '**src/pi/worker.mjs**\n1\texport const PI_LAUNCH = [];';
  });
  assert.deepEqual(missCalls.map(c => c[1]), ['explore', 'explore', 'node']);
  assert.match(fallback, /PI_LAUNCH/);

  // When codegraph node also reports "No indexed file matches ...", returns ''.
  const allMissing = await localRelevantContext('Edit src/no/such/file.mjs for `UnindexedNovelThing`.', async (argv) => {
    if (argv[1] === 'explore' && argv[2].includes('UnindexedNovelThing')) {
      return [
        '**Exploration: src/no/such/file.mjs UnindexedNovelThing**',
        'Found 101 symbols across 4 files. No indexed file uniquely matches `src/no/such/file.mjs`.',
        '> **Not in the index:** `UnindexedNovelThing`. No indexed symbol.',
      ].join('\n');
    }
    if (argv[1] === 'explore') return 'No relevant code found for "src/no/such/file.mjs"';
    return 'No indexed file matches "src/no/such/file.mjs". Codegraph indexes source files; configs/docs it doesn\'t parse won\'t appear — Read those directly.';
  });
  assert.equal(allMissing, '');

  assert.equal(await localRelevantContext('', async () => 'x'), '');
});

test('pi-native read truncation is never cached and aborted read_many batches discard staged cache entries', async () => {
  // 1. Pi-native truncation metadata (2,100 blank lines + LAST: pi returns lines 1-2000, ~2,061 chars < GUARD_MAX,
  //    with details.truncation.truncated = true). Must NOT be recorded, so subsequent read_many/read are not suppressed.
  const blankPlusLast = `${'\n'.repeat(2100)}LAST\n`;
  const piTruncatedOutput = `${'\n'.repeat(1999)}\n\n[Showing lines 1-2000 of 2101. Use offset=2001 to continue.]`;
  assert.ok(piTruncatedOutput.length < GUARD_MAX, 'passes contextGuard untouched');
  assert.equal(isTruncatedRead([{ type: 'text', text: piTruncatedOutput }], { truncation: { truncated: true, truncatedBy: 'lines', totalLines: 2101, outputLines: 2000, firstLineExceedsLimit: false } }), true);
  assert.equal(isTruncatedRead([{ type: 'text', text: '[Line 1 exceeds 50KB]' }], { truncation: { truncated: true, firstLineExceedsLimit: true } }), true);
  assert.equal(isTruncatedRead([{ type: 'text', text: 'full content' }], { truncation: { truncated: false, firstLineExceedsLimit: false } }), false);

  const files = {
    '/work/src/blanks.txt': blankPlusLast,
    '/work/src/first.mjs': 'export const first = 1;\n',
    '/work/src/second.mjs': 'export const second = 2;\n',
  };
  const { pi, ctx, fire, tools } = fakePi();
  contextGuard(pi);
  hauptlingExtension(pi, {
    run: async () => '',
    readFile: (p) => files[p],
    stat: (p) => (p in files ? `1:${files[p].length}` : null),
  });

  await fire('turn_start'); // turn 1
  const nativeTrunc = await fire('tool_result', {
    toolName: 'read',
    input: { path: 'src/blanks.txt' },
    content: [{ type: 'text', text: piTruncatedOutput }],
    details: { truncation: { truncated: true, truncatedBy: 'lines', totalLines: 2101, outputLines: 2000, firstLineExceedsLimit: false } },
  });
  assert.equal(nativeTrunc, undefined, 'passes through contextGuard and hauptling without error');

  // Retrying the same range via read_many (or built-in read) must NOT return "unchanged since your read at turn 1".
  await fire('turn_start'); // turn 2
  const retryMany = await tools.read_many.execute('rm1', { reads: [{ path: 'src/blanks.txt' }] }, undefined, undefined, ctx);
  assert.doesNotMatch(retryMany.content[0].text, /unchanged since your read/, 'pi-native truncation did not suppress read_many');
  const retryRead = await fire('tool_result', {
    toolName: 'read',
    input: { path: 'src/blanks.txt' },
    content: [{ type: 'text', text: piTruncatedOutput }],
    details: { truncation: { truncated: true, truncatedBy: 'lines', totalLines: 2101, outputLines: 2000, firstLineExceedsLimit: false } },
  });
  assert.equal(retryRead, undefined, 'pi-native truncation did not suppress subsequent built-in read');

  // firstLineExceedsLimit also never caches.
  await fire('tool_result', {
    toolName: 'read',
    input: { path: 'src/first.mjs', offset: 1, limit: 1 },
    content: [{ type: 'text', text: '[Line 1 exceeds 50KB]' }],
    details: { truncation: { truncated: true, firstLineExceedsLimit: true } },
  });
  const afterFirstLine = await tools.read_many.execute('rm2', { reads: [{ path: 'src/first.mjs', offset: 1, limit: 1 }] }, undefined, undefined, ctx);
  assert.doesNotMatch(afterFirstLine.content[0].text, /unchanged since your read/);
  assert.match(afterFirstLine.content[0].text, /1\texport const first = 1;/);

  // 2. Aborting read_many while reading the second of two files must discard the staged record for the first file.
  const ac = new AbortController();
  let readCount = 0;
  const { pi: pi2, ctx: ctx2, fire: fire2, tools: tools2 } = fakePi();
  hauptlingExtension(pi2, {
    run: async () => '',
    stat: (p) => (p in files ? `1:${files[p].length}` : null),
    readRange: async (p, { signal }) => {
      readCount += 1;
      if (p.endsWith('second.mjs')) {
        ac.abort();
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      if (signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      return { lines: files[p].trimEnd().split('\n'), hasMore: false, totalLines: 1, sig: `1:${files[p].length}` };
    },
  });

  await fire2('turn_start'); // turn 1: first.mjs finishes, second.mjs aborts -> batch rejects without returning either file.
  await assert.rejects(
    tools2.read_many.execute('ab-batch', { reads: [{ path: 'src/first.mjs' }, { path: 'src/second.mjs' }] }, ac.signal, undefined, ctx2),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(readCount, 2);

  // Turn 2: retrying first.mjs alone must return its actual content, NOT "unchanged since your read at turn 1".
  await fire2('turn_start'); // turn 2
  const afterAbort = await tools2.read_many.execute('retry-first', { reads: [{ path: 'src/first.mjs' }] }, undefined, undefined, ctx2);
  assert.doesNotMatch(afterAbort.content[0].text, /unchanged since your read/, 'aborted batch did not cache first item');
  assert.match(afterAbort.content[0].text, /1\texport const first = 1;/);

  // Turn 3: now that turn 2 delivered first.mjs, repeating it DOES dedupe at turn 2.
  await fire2('turn_start'); // turn 3
  const afterSuccess = await tools2.read_many.execute('dedupe-first', { reads: [{ path: 'src/first.mjs' }] }, undefined, undefined, ctx2);
  assert.match(afterSuccess.content[0].text, /unchanged since your read at turn 2/);
});

test('relevantCharBudget: budgets snippets against assembled brief length and omits when room is exhausted', async () => {
  assert.equal(relevantCharBudget('short brief'), BRIEF_CONTEXT_MAX_CHARS);
  const longBase = 'a'.repeat(15600);
  const budget = relevantCharBudget(longBase);
  assert.equal(budget, BRIEF_GUARD_MAX - longBase.length - RELEVANT_HEADING.length);
  assert.ok(longBase.length + RELEVANT_HEADING.length + budget === BRIEF_GUARD_MAX);

  // Near-full brief leaves < 256 chars: returns 0 and skips codegraph invocation entirely.
  const almostFull = 'a'.repeat(BRIEF_GUARD_MAX - 100);
  assert.equal(relevantCharBudget(almostFull), 0);
  let called = 0;
  const skipped = await localRelevantContext('Edit src/pi/worker.mjs', async () => { called += 1; return 'hit'; }, { baseBrief: almostFull });
  assert.equal(skipped, '');
  assert.equal(called, 0, 'skips codegraph when assembled brief has no room for snippets');
});

test('conflictEditMismatchNudge: matches pi edit exact-text failures on conflict hunks and ignores unrelated edits', () => {
  const singleErr = [{ type: 'text', text: 'Could not find the exact text in src/core.mjs. The old text must match exactly including all whitespace and newlines.' }];
  const multiErr = [{ type: 'text', text: 'Could not find edits[1] in src/core.mjs. The oldText must match exactly including all whitespace and newlines.' }];
  const dupErr = [{ type: 'text', text: 'Found 2 occurrences of the text in src/core.mjs. The text must be unique.' }];

  assert.equal(hasConflictMarkerText('<<<<<<< HEAD\na\n=======\nb\n>>>>>>> work'), true);
  assert.equal(hasConflictMarkerText('||||||| base\norig'), true);
  assert.equal(hasConflictMarkerText('Heading\n=======\nbody'), false, 'Markdown Setext underline alone is not a conflict marker');
  assert.equal(isEditTextMismatch(singleErr), true);
  assert.equal(isEditTextMismatch(multiErr), true);
  assert.equal(isEditTextMismatch(dupErr), false);

  assert.equal(hasConflictMarkersInEdit({ path: 'src/core.mjs', oldText: '<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> b' }), true);
  assert.equal(hasConflictMarkersInEdit({ path: 'src/core.mjs', edits: [{ oldText: 'ok' }, { oldText: '>>>>>>> work' }] }), true);
  assert.equal(hasConflictMarkersInEdit({ path: 'src/core.mjs', edits: [{ oldText: 'const x = 1;' }] }), false);

  // Single-edit pi mismatch with conflict markers in oldText.
  const nudge1 = conflictEditMismatchNudge({
    toolName: 'edit',
    isError: true,
    input: { path: 'src/core.mjs', oldText: '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> work', newText: 'ab' },
    content: singleErr,
  });
  assert.match(nudge1, /Exact-text `edit` failed on conflicted file `src\/core\.mjs`/);
  assert.match(nudge1, /`xxd` is not installed/);
  assert.match(nudge1, /actual conflict marker line numbers/);
  assert.match(nudge1, /line-range patch anchored to those marker lines/);
  assert.match(nudge1, /remaining conflict markers before continuing/);

  // Multi-edit pi mismatch where markers are on disk (omitted from oldText).
  const nudge2 = conflictEditMismatchNudge({
    toolName: 'edit',
    isError: true,
    input: { path: 'src/core.mjs', edits: [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }] },
    content: multiErr,
    fileHasMarkers: true,
  });
  assert.match(nudge2, /Exact-text `edit` failed on conflicted file `src\/core\.mjs`/);

  // Negative cases: non-error, other tools, non-mismatch errors, and non-conflicted files.
  assert.equal(conflictEditMismatchNudge({ toolName: 'edit', isError: false, input: { path: 'src/core.mjs', oldText: '<<<<<<< HEAD' }, content: singleErr }), null);
  assert.equal(conflictEditMismatchNudge({ toolName: 'bash', isError: true, input: { command: 'edit' }, content: singleErr, fileHasMarkers: true }), null);
  assert.equal(conflictEditMismatchNudge({ toolName: 'edit', isError: true, input: { path: 'src/core.mjs', oldText: '<<<<<<< HEAD' }, content: dupErr }), null);
  assert.equal(conflictEditMismatchNudge({ toolName: 'edit', isError: true, input: { path: 'src/core.mjs', oldText: 'const x = 1;' }, content: singleErr, fileHasMarkers: false }), null);
});

test('pi extension appends conflict-edit recovery nudge on first exact-text mismatch (payload or on-disk markers)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-pi-conflict-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conflicted = join(dir, 'conflicted.mjs');
  const clean = join(dir, 'clean.mjs');
  const markdown = join(dir, 'README.md');
  const boundary = join(dir, 'boundary.mjs');
  const subDir = join(dir, 'subdir');
  const fifoPath = join(dir, 'pipe.fifo');
  mkdirSync(subDir);
  execFileSync('mkfifo', [fifoPath]);
  writeFileSync(conflicted, 'const a = 1;\n<<<<<<< HEAD\nconst b = 2;\n=======\nconst b = 3;\n>>>>>>> work\n');
  writeFileSync(clean, 'const a = 1;\nconst b = 2;\n');
  writeFileSync(markdown, 'Title\n=======\nNormal markdown.\n');
  writeFileSync(boundary, `${'x'.repeat(28)}\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> work\n`);

  // fileHasConflictMarkers handles chunk boundaries, clean/markdown files, missing files, and non-regular files.
  assert.equal(await fileHasConflictMarkers(conflicted), true);
  assert.equal(await fileHasConflictMarkers(boundary, { chunkBytes: 32 }), true);
  assert.equal(await fileHasConflictMarkers(clean), false);
  assert.equal(await fileHasConflictMarkers(markdown), false);
  assert.equal(await fileHasConflictMarkers(join(dir, 'missing.mjs')), false);
  assert.equal(await fileHasConflictMarkers(subDir), false);
  assert.equal(await fileHasConflictMarkers(fifoPath), false);

  let mail = null;
  const { pi, ctx, fire } = fakePi();
  ctx.cwd = dir;
  hauptlingExtension(pi, {
    run: async (args) => (args[2] === 'PostToolUse' && mail ? JSON.stringify({ context: mail }) : ''),
  });

  // 1. On-disk conflict markers trigger the recovery nudge even when edits[].oldText omits the markers, alongside hook mail.
  mail = 'Mail: check tests';
  const diskHit = await fire('tool_result', {
    toolName: 'edit',
    isError: true,
    input: { path: 'conflicted.mjs', edits: [{ oldText: 'const b = 2;', newText: 'const b = 4;' }] },
    content: [{ type: 'text', text: 'Could not find edits[0] in conflicted.mjs. The oldText must match exactly including all whitespace and newlines.' }],
  });
  assert.match(diskHit.content.at(-1).text, /<hauptling>[\s\S]*Mail: check tests[\s\S]*Exact-text `edit` failed on conflicted file `conflicted\.mjs`[\s\S]*<\/hauptling>/);
  mail = null;

  // 2. Clean file exact-text mismatch produces no conflict nudge.
  const cleanMiss = await fire('tool_result', {
    toolName: 'edit',
    isError: true,
    input: { path: 'clean.mjs', oldText: 'const z = 9;', newText: 'const z = 10;' },
    content: [{ type: 'text', text: 'Could not find the exact text in clean.mjs. The old text must match exactly including all whitespace and newlines.' }],
  });
  assert.equal(cleanMiss, undefined);

  // 3. Conflict markers inside oldText trigger immediately without scanning disk.
  let scanned = 0;
  const { pi: pi2, ctx: ctx2, fire: fire2 } = fakePi();
  ctx2.cwd = dir;
  hauptlingExtension(pi2, {
    run: async () => '',
    hasConflictMarkers: async () => { scanned += 1; return false; },
  });
  const payloadHit = await fire2('tool_result', {
    toolName: 'edit',
    isError: true,
    input: { path: 'clean.mjs', oldText: '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> work', newText: 'ab' },
    content: [{ type: 'text', text: 'Could not find the exact text in clean.mjs. The old text must match exactly including all whitespace and newlines.' }],
  });
  assert.equal(scanned, 0, 'skips disk scan when edit payload already contains conflict markers');
  assert.match(payloadHit.content.at(-1).text, /<hauptling>[\s\S]*Exact-text `edit` failed on conflicted file `clean\.mjs`[\s\S]*<\/hauptling>/);
});
