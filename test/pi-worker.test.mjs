import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HOOK_EVENTS, canInject, hookInput, hookOutput, piFiles, prepare } from '../src/vendors.mjs';
import { GUARD_MAX, HOOK_EVENT, PI_LAUNCH, PI_PROVIDER, PI_SESSIONS, guardContent, guardText, hookRaw, parseHookOutput, usagePayload, wrap } from '../src/pi/worker.mjs';
import { hauptlingExtension } from '../src/pi/hauptling.mjs';
import contextGuard from '../src/pi/context-guard.mjs';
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

test('piFiles: the broker proxy as the only provider, real context, early compaction, extensions, skill and rules', () => {
  const f = piFiles(ENV);
  assert.deepEqual(Object.keys(f).sort(), ['APPEND_SYSTEM.md', 'models.json', 'settings.json']);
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
  assert.deepEqual(s.defaultTools, ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']);
  // Early: compaction starts with 40% of the context still free (pi's own default is 16k tokens).
  assert.equal(s.compaction.modelOverrides[`${PI_PROVIDER}/Qwen3.6-35B-A3B`].reserveTokens, Math.round(65536 * 0.4));
  assert.ok(s.httpIdleTimeoutMs >= 600e3, 'outlasts a wait in the broker queue');
  assert.match(s.extensions[0], /context-guard\.mjs$/, 'the guard runs before the extension that appends mail');
  assert.match(s.extensions[1], /hauptling\.mjs$/);
  for (const e of s.extensions) assert.ok(existsSync(e), e);
  assert.match(readFileSync(join(s.skills[0], 'SKILL.md'), 'utf8'), /^---\nname: hauptling-worker\ndescription: .+\n---/);
  assert.match(f['APPEND_SYSTEM.md'], /hauptling report/);
  assert.ok(f['APPEND_SYSTEM.md'].length < 1500, 'lean: a small model reads it on every request');
});

test('piFiles refuses a worker without its endpoint or broker', () => {
  assert.throws(() => piFiles({ HAUPTLING_BROKER: 'http://x' }), /HAUPTLING_LOCAL/);
  assert.throws(() => piFiles({ ...ENV, HAUPTLING_LOCAL: '{"endpoint":"d","models":[]}' }), /no endpoint or models/);
  assert.throws(() => piFiles({ HAUPTLING_LOCAL: ENV.HAUPTLING_LOCAL }), /HAUPTLING_BROKER/);
});

test('prepare local writes the agent dir; launch argv and sessions sit in the slot', () => {
  const home = mkdtempSync(join(tmpdir(), 'hl-pi-'));
  prepare('local', '/work', home, { env: ENV });
  const dir = join(home, '.pi', 'agent');
  assert.equal(JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8')).providers[PI_PROVIDER].models.length, 2);
  assert.ok(existsSync(join(dir, 'settings.json')) && existsSync(join(dir, 'APPEND_SYSTEM.md')));
  const other = mkdtempSync(join(tmpdir(), 'hl-pi-'));
  prepare('local', '/work', home, { env: { ...ENV, PI_CODING_AGENT_DIR: other } });
  assert.ok(existsSync(join(other, 'models.json')));

  const argv = launchArgv({ vendors: { local: { launch: PI_LAUNCH } } }, 'local', { id: 'Qwen3.6-35B-A3B' }, 'Read your brief');
  assert.deepEqual(argv.slice(0, 5), ['pi', '--provider', PI_PROVIDER, '--model', 'Qwen3.6-35B-A3B']);
  assert.equal(argv.at(-1), 'Read your brief');
  assert.equal(argv[argv.indexOf('--session-dir') + 1], PI_SESSIONS);
  assert.ok(argv.includes('--no-approve'), 'no project-trust prompt; the repo\'s .pi config stays out');
  assert.equal(argv[argv.indexOf('--tools') + 1], 'read,bash,edit,write,grep,find,ls');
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
  const handlers = {}, sent = [];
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
  const pi = { on: (e, h) => { (handlers[e] ||= []).push(h); }, sendUserMessage: (m) => sent.push(m) };
  const fire = async (e, ev = {}) => { let r; for (const h of handlers[e] || []) { const x = await h(ev, ctx); if (x !== undefined) { r = x; if (x.content) ev = { ...ev, content: x.content }; } } return r; };
  return { pi, fire, sent, status, handlers };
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
