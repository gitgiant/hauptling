import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HOOK_EVENTS, canInject, hookInput, hookOutput, piFiles, piMcpConfig, prepare } from '../src/vendors.mjs';
import {
  GUARD_MAX, HOOK_EVENT, PI_LAUNCH, PI_PROVIDER, PI_SESSIONS, READ_MANY_MAX, READ_MANY_SCHEMA, SERIAL_READ_NUDGE,
  createReadTracker, createSerialReadTracker, formatReadMany, guardContent, guardMaxFor, guardText, hookRaw,
  normalizePath, parseHookOutput, usagePayload, wrap,
} from '../src/pi/worker.mjs';
import { hauptlingExtension } from '../src/pi/hauptling.mjs';
import contextGuard from '../src/pi/context-guard.mjs';
import { BRIEF_CONTEXT_MAX_LINES, boundLines, extractBriefTerms, localRelevantContext } from '../src/pi/brief-context.mjs';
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
  assert.deepEqual(s.defaultTools, ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'read_many', 'mcp__*']);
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
  assert.match(f['APPEND_SYSTEM.md'], /hauptling report/);
  assert.match(f['APPEND_SYSTEM.md'], /codegraph_explore.*definitions.*callers/i);
  assert.match(f['APPEND_SYSTEM.md'], /Example exploration/i);
  assert.match(f['APPEND_SYSTEM.md'], /read_many/);
  assert.ok(f['APPEND_SYSTEM.md'].length < 1500, 'lean: a small model reads it on every request');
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
  assert.equal(argv[argv.indexOf('--tools') + 1], 'read,bash,edit,write,grep,find,ls,read_many,mcp__*');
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
    ['gemma4-12b', 'desktop', 0, 32768, false], ['Qwen3.6-35B-A3B', 'desktop', 1, 65536, true], ['small', 'desktop', 1, null, true], ['tiny', 'laptop', 0, null, false],
  ], 'jobs.worker limits the desktop\'s; a model on two endpoints is the first one\'s');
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

test('context guard budget: read_many and codegraph get READ_MANY_MAX, other tools keep GUARD_MAX', async () => {
  assert.equal(guardMaxFor('bash'), GUARD_MAX);
  assert.equal(guardMaxFor('read'), GUARD_MAX);
  assert.equal(guardMaxFor('read_many'), READ_MANY_MAX);
  assert.equal(guardMaxFor('mcp__codegraph__codegraph_explore'), READ_MANY_MAX);
  const { pi, fire } = fakePi();
  contextGuard(pi);
  const mid = 'a'.repeat(GUARD_MAX + 500);
  assert.match((await fire('tool_result', { toolName: 'bash', content: [{ type: 'text', text: mid }] })).content[0].text, /chars cut/);
  assert.equal(await fire('tool_result', { toolName: 'read_many', content: [{ type: 'text', text: mid }] }), undefined);
  assert.equal(await fire('tool_result', { toolName: 'mcp__codegraph__codegraph_explore', content: [{ type: 'text', text: mid }] }), undefined);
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
  const bounded = formatReadMany([{ path: 'src/big.mjs' }, { path: 'src/b.mjs' }], { cwd: '/work', maxChars: 600, readFile });
  assert.ok(bounded.length <= 600, `bounded (${bounded.length}) <= 600`);
  assert.match(bounded, /=== src\/big\.mjs ===/);
  assert.match(bounded, /truncated at line/);
  assert.match(bounded, /=== src\/b\.mjs ===\n1\tbeta1/, 'second file still gets its fair share');

  // Exhausted budget omits trailing entries cleanly within maxChars.
  const many = Array.from({ length: 15 }, (_, i) => ({ path: 'src/big.mjs', offset: i + 1, limit: 5 }));
  const tight = formatReadMany(many, { cwd: '/work', maxChars: 350, readFile });
  assert.ok(tight.length <= 350, `tight (${tight.length}) <= 350`);
  assert.equal(createReadTracker().check('/x', '1:*'), null);
});

test('serial single-read nudge: injects after 4 consecutive single read-only turns and resets on batching or edits', async () => {
  const { pi, fire } = fakePi();
  hauptlingExtension(pi, { run: async () => '' });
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
  assert.match(nudged.entries[0].content, /<hauptling>[\s\S]*4 consecutive turns[\s\S]*read_many[\s\S]*<\/hauptling>/);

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

test('brief context: extracts paths and symbols, bounds to <= 400 lines closing code fences, and falls back on miss', async () => {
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

  // boundLines strictly caps <= maxLines and closes open code fences.
  const huge = ['**`src/a.mjs`**', '```javascript', ...Array.from({ length: 500 }, (_, i) => `${i + 1}\tline ${i + 1}`), '```'].join('\n');
  const capped = boundLines(huge, BRIEF_CONTEXT_MAX_LINES);
  const cappedLines = capped.split('\n');
  assert.ok(cappedLines.length <= BRIEF_CONTEXT_MAX_LINES, `lines (${cappedLines.length}) <= ${BRIEF_CONTEXT_MAX_LINES}`);
  assert.equal(cappedLines.filter(l => l.startsWith('```')).length % 2, 0, 'fences balanced');
  assert.match(cappedLines.at(-1), /truncated at 400 lines/);

  // localRelevantContext: strips Not-in-the-index noise, falls back to paths-only then node on miss.
  const calls = [];
  const hit = await localRelevantContext(brief, async (argv) => {
    calls.push(argv);
    return '> **Not in the index:** `foo`\n\n**`src/vendors.mjs`**\n```js\n1\texport function piFiles() {}\n```';
  });
  assert.equal(calls[0][1], 'explore');
  assert.doesNotMatch(hit, /Not in the index/);
  assert.match(hit, /export function piFiles/);

  const missCalls = [];
  const fallback = await localRelevantContext('Edit src/pi/worker.mjs for `newThing`.', async (argv) => {
    missCalls.push(argv);
    if (argv[1] === 'explore') return 'No relevant code found for query';
    return '**src/pi/worker.mjs**\n1\texport const PI_LAUNCH = [];';
  });
  assert.deepEqual(missCalls.map(c => c[1]), ['explore', 'explore', 'node']);
  assert.match(fallback, /PI_LAUNCH/);

  assert.equal(await localRelevantContext('', async () => 'x'), '');
});
