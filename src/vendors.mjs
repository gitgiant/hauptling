import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { detect } from './detect.mjs';
import { PI_LAUNCH, PI_PROVIDER } from './pi/worker.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/*
 * Worker-side vendor setup, run inside the task container right before its TUI starts
 * (`hauptling prepare <vendor> /work`). User-level only: target repos are never touched.
 * Claude and Codex hooks are managed files in the image instead (managedFiles()).
 * Hook formats: Claude $CLAUDE_CONFIG_DIR/settings.json, Codex $CODEX_HOME/hooks.json,
 * agy ~/.gemini/config/hooks.json (agy has no UserPromptSubmit; PreInvocation runs before each model call).
 * local (pi): the Hauptling pi extension (src/pi/hauptling.mjs) maps pi's events to these and calls `hauptling hook local`.
 */

/** Events each vendor's hooks call `hauptling hook` on; every call is the worker's activity heartbeat. */
export const HOOK_EVENTS = {
  claude: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
  codex: ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop'],
  agy: ['SessionStart', 'PreInvocation', 'PostToolUse', 'Stop'],
  local: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
};

/** Early compaction: pi compacts once less than this share of a model's context is free (its default: 16k tokens). */
export const PI_COMPACT_FREE = 0.4;
/** Path where docker.mjs mounts the worker's allowlisted MCP servers (CodeGraph + hauptling.json "mcp"). */
export const PI_MANAGED_MCP = '/etc/claude-code/managed-mcp.json';

/**
 * Converts Hauptling's managed-mcp.json (`{ mcpServers }`) to pi's `~/.pi/agent/mcp.json`:
 * direct tool exposure (no codemode) and skips legacy `sse` entries (pi rejects SSE).
 */
export function piMcpConfig(mcp) {
  const mcpServers = {};
  for (const [name, def] of Object.entries(mcp?.mcpServers || {})) {
    if (!def || typeof def !== 'object' || def.type === 'sse') continue;
    mcpServers[name] = { exposure: 'direct', ...def };
  }
  return { autoEnableCodemode: false, mcpServers };
}

/**
 * A pi worker's agent dir (~/.pi/agent, container-local), from env HAUPTLING_LOCAL ({endpoint, models: [{id, ctx,
 * reasoning}]}, set by the broker) and HAUPTLING_BROKER: the broker proxy as its only provider (the worker token as
 * the key, read from the environment at request time), early compaction, the Hauptling extensions, skill, MCP servers
 * and rules.
 * @returns {Record<string, string>} agent-dir-relative path → content
 */
export function piFiles(env = process.env, root = ROOT, { mcp = null } = {}) {
  let local;
  try { local = JSON.parse(env.HAUPTLING_LOCAL || ''); } catch { throw new Error('HAUPTLING_LOCAL is missing or not JSON: a local worker needs its endpoint and models'); }
  if (!local?.endpoint || !Array.isArray(local.models) || !local.models.length) throw new Error('HAUPTLING_LOCAL names no endpoint or models');
  if (!env.HAUPTLING_BROKER) throw new Error('HAUPTLING_BROKER is not set');
  const json = (v) => JSON.stringify(v, null, 2) + '\n';
  const models = local.models.map(m => {
    const ctx = Math.max(4096, Number(m.ctx) || 0);
    return {
      id: m.id, name: m.id, reasoning: Boolean(m.reasoning), input: ['text'], contextWindow: ctx, maxTokens: Math.min(16384, Math.floor(ctx / 4)),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // Qwen on llama.cpp: thinking on and off through the chat template (`enable_thinking`).
      ...(m.reasoning ? { compat: { thinkingFormat: 'qwen-chat-template' } } : {}),
    };
  });
  const compaction = Object.fromEntries(models.map(m => [`${PI_PROVIDER}/${m.id}`, {
    reserveTokens: Math.max(16384, Math.round(m.contextWindow * PI_COMPACT_FREE)), keepRecentTokens: Math.min(20000, Math.round(m.contextWindow * 0.15)),
  }]));
  const mcpCfg = piMcpConfig(mcp);
  let appendSystem = readFileSync(join(root, 'src', 'pi', 'APPEND_SYSTEM.md'), 'utf8');
  if (!mcpCfg.mcpServers.codegraph) {
    appendSystem = appendSystem
      .replace(/^- When `mcp__codegraph__codegraph_explore`[^\n]*\n/m, '- Use `grep` or `find` to locate definitions and callers before reading whole files.\n')
      .replace(/`mcp__codegraph__codegraph_explore` \(when available\) or one `grep`/g, 'one `grep` or `find`');
  }
  return {
    'models.json': json({
      providers: {
        [PI_PROVIDER]: {
          name: `Hauptling local (${local.endpoint})`,
          baseUrl: `${env.HAUPTLING_BROKER.replace(/\/+$/, '')}/local/${encodeURIComponent(local.endpoint)}/v1`,
          api: 'openai-completions',
          apiKey: '$HAUPTLING_TOKEN',
          compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, supportsStore: false, maxTokensField: 'max_tokens' },
          models,
        },
      },
    }),
    'settings.json': json({
      defaultProvider: PI_PROVIDER,
      defaultModel: models[0].id,
      defaultThinkingLevel: 'medium',
      defaultProjectTrust: 'never',
      defaultTools: PI_LAUNCH[PI_LAUNCH.indexOf('--tools') + 1].split(','),
      quietStartup: true,
      cacheWarming: 'off',
      // A request may wait in the broker's queue for the endpoint up to 10 min (src/local.mjs).
      httpIdleTimeoutMs: 900e3,
      compaction: { enabled: true, modelOverrides: compaction },
      // The guard first, so mail the Hauptling extension appends to a tool result is never cut.
      extensions: [join(root, 'src', 'pi', 'context-guard.mjs'), join(root, 'src', 'pi', 'hauptling.mjs')],
      skills: [join(root, 'skills', 'hauptling-worker')],
    }),
    'mcp.json': json(mcpCfg),
    'APPEND_SYSTEM.md': appendSystem,
  };
}


const readJson = (p, d = {}) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8') || '{}') : d);
const writeJson = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); };
const cmd = (vendor, event) => `hauptling hook ${vendor} ${event}`;
const ours = (h) => JSON.stringify(h).includes('hauptling hook');

/**
 * Files baked into the worker image (as root) so workers run only Hauptling's hooks: the repo's own
 * `.claude/settings.json` and `.codex/hooks.json` hooks are ignored (they'd run the repo's own tooling,
 * often with host paths). Claude: managed settings with allowManagedHooksOnly; Codex: system-layer
 * hooks (managed, so no trust review) plus allow_managed_hooks_only in requirements.toml.
 * @returns {Record<string, string>} absolute path → content
 */
export function managedFiles() {
  const hooks = (vendor) => Object.fromEntries(HOOK_EVENTS[vendor].map(e => [e, [{ hooks: [{ type: 'command', command: cmd(vendor, e), timeout: 10 }] }]]));
  const json = (v) => JSON.stringify(v, null, 2) + '\n';
  return {
    // Usage (context %, cost, 5h/weekly limits) reaches the broker through the status line; no model tokens.
    '/etc/claude-code/managed-settings.json': json({ allowManagedHooksOnly: true, hooks: hooks('claude'), statusLine: { type: 'command', command: 'hauptling usage claude', refreshInterval: 60 } }),
    '/etc/codex/hooks.json': json({ hooks: hooks('codex') }),
    '/etc/codex/requirements.toml': 'allow_managed_hooks_only = true\n',
  };
}

export function writeManagedFiles() {
  for (const [p, c] of Object.entries(managedFiles())) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, c); }
}

export function prepare(vendor, dir, home = homedir(), { env = process.env, run = spawnSync, mcpPath = PI_MANAGED_MCP } = {}) {
  if (vendor === 'claude') {
    // Containers set CLAUDE_CONFIG_DIR (the slot's credentials dir); .claude.json then lives inside it.
    const configDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
    const settingsPath = join(configDir, 'settings.json');
    const s = readJson(settingsPath);
    // Hooks and the status line are managed (baked into the image by managedFiles()); drop copies older versions wrote here.
    for (const e of Object.keys(s.hooks || {})) s.hooks[e] = s.hooks[e].filter(h => !ours(h));
    if (JSON.stringify(s.statusLine || '').includes('hauptling usage')) delete s.statusLine;
    // Bare worker (token economy): plugins the slot picked up stay installed but off. MCP: managed-mcp.json (src/codegraph.mjs).
    if (s.enabledPlugins) s.enabledPlugins = Object.fromEntries(Object.keys(s.enabledPlugins).map(k => [k, false]));
    writeJson(settingsPath, s);
    // Skip the first-run folder trust dialog for this clone.
    const statePath = env.CLAUDE_CONFIG_DIR ? join(configDir, '.claude.json') : join(home, '.claude.json');
    const st = readJson(statePath);
    st.projects ||= {};
    st.projects[dir] = { ...st.projects[dir], hasTrustDialogAccepted: true };
    if (env.ANTHROPIC_API_KEY) {
      // API key mode (`hauptling key set claude`): pre-approve the key (the TUI asks once otherwise) and skip first-run onboarding.
      const tail = env.ANTHROPIC_API_KEY.slice(-20);
      const r = st.customApiKeyResponses || {};
      st.customApiKeyResponses = { approved: [...new Set([...(r.approved || []), tail])], rejected: (r.rejected || []).filter(x => x !== tail) };
      st.hasCompletedOnboarding = true;
    }
    writeJson(statePath, st);
  } else if (vendor === 'codex') {
    const codexHome = env.CODEX_HOME || join(home, '.codex');
    if (env.OPENAI_API_KEY) {
      // API key mode: CODEX_HOME is the slot's separate codex-key dir; store the key there once (or when it changed).
      mkdirSync(codexHome, { recursive: true });
      const auth = readJson(join(codexHome, 'auth.json'));
      if (auth.OPENAI_API_KEY !== env.OPENAI_API_KEY) {
        const r = run('codex', ['login', '--with-api-key'], { input: env.OPENAI_API_KEY, env: { ...env, CODEX_HOME: codexHome }, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`codex login --with-api-key failed: ${(r.stderr || r.stdout || '').trim().slice(-300)}`);
      }
    }
    // Hooks are managed (/etc/codex, see managedFiles()); drop copies older versions wrote here.
    const hooksPath = join(codexHome, 'hooks.json');
    if (existsSync(hooksPath)) {
      const h = readJson(hooksPath);
      for (const e of Object.keys(h.hooks || {})) h.hooks[e] = h.hooks[e].filter(x => !ours(x));
      writeJson(hooksPath, h);
    }
    const configPath = join(codexHome, 'config.toml');
    const header = `[projects."${dir}"]`;
    const config = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
    if (!config.includes(header)) appendFileSync(configPath, `\n${header}\ntrust_level = "trusted"\n`);
  } else if (vendor === 'agy') {
    const hooksPath = join(home, '.gemini', 'config', 'hooks.json');
    const h = readJson(hooksPath);
    for (const e of HOOK_EVENTS.agy) {
      const handler = { type: 'command', command: cmd('agy', e), timeout: 10 };
      h[`hauptling-${e}`] = { [e]: e === 'PostToolUse' ? [{ matcher: '.*', hooks: [handler] }] : [handler] };
    }
    writeJson(hooksPath, h);
    const settingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json');
    const s = readJson(settingsPath);
    s.trustedWorkspaces = [...new Set([...(s.trustedWorkspaces || []), dir])];
    // Unattended (PRD "Vendor autonomy"): the container is the sandbox, as for Codex. agy's own terminal sandbox
    // fails in Docker, and its auto mode stops to ask about anything it doesn't judge safe; nobody is there to answer.
    s.toolPermission = 'always-proceed';
    s.enableTerminalSandbox = false;
    s.permissions ||= {};
    s.permissions.allow = [...new Set([...(s.permissions.allow || []), 'command(hauptling)'])];
    s.statusLine = { type: 'command', command: 'hauptling usage agy' };
    writeJson(settingsPath, s);
  } else if (vendor === 'local') {
    // pi: its whole config is written fresh (nothing of the slot's but its session dir is mounted).
    const agentDir = env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent');
    const mcp = mcpPath && existsSync(mcpPath) ? readJson(mcpPath) : null;
    for (const [rel, content] of Object.entries(piFiles(env, ROOT, { mcp }))) { mkdirSync(dirname(join(agentDir, rel)), { recursive: true }); writeFileSync(join(agentDir, rel), content); }
  } else throw new Error(`Unknown vendor ${vendor}`);
}

/** Seconds a clone's dependency install may take before it is killed. */
export const INSTALL_TIMEOUT_S = 900;

/**
 * Installs the clone's dependencies (hauptling.json / detect.mjs "install") before the CLI starts, inside the
 * worker container, so through the egress proxy. Output goes to <dir>/.hauptling/install.log (excluded from git).
 * Never throws: a failure is put at the top of the brief so the worker knows to retry it itself.
 * @returns {{ status: 'none' | 'ok' | 'failed', cmd?: string }}
 */
export function installDeps(dir, { env = process.env, run = spawnSync, timeoutS = INSTALL_TIMEOUT_S } = {}) {
  let argv;
  try { argv = detect(dir).install; } catch (e) { note(dir, `Dependency detection failed (${e.message}); install dependencies yourself.`); return { status: 'failed' }; }
  if (!Array.isArray(argv) || !argv.length) return { status: 'none' };
  const cmd = argv.join(' ');
  const logPath = join(dir, '.hauptling', 'install.log');
  mkdirSync(dirname(logPath), { recursive: true });
  const r = run(argv[0], argv.slice(1), { cwd: dir, env: { ...env, CI: '1' }, encoding: 'utf8', timeout: timeoutS * 1000, killSignal: 'SIGKILL', maxBuffer: 64 << 20 });
  const out = `${r.stdout || ''}${r.stderr || ''}${r.error ? `\n${r.error.message}` : ''}`;
  writeFileSync(logPath, `$ ${cmd}\n${out}\n[exit ${r.status ?? r.signal}]\n`);
  if (r.status === 0) return { status: 'ok', cmd };
  const why = r.error?.code === 'ETIMEDOUT' || (r.signal && r.status === null) ? `timed out after ${timeoutS} s` : `exit ${r.status ?? r.signal}`;
  const tail = out.trim().split('\n').slice(-5).join(' | ').slice(-600);
  note(dir, `Dependency install failed (${why}): ${tail || 'no output'}. Run \`${cmd}\` yourself (full log: .hauptling/install.log).`);
  return { status: 'failed', cmd };
}

/** Puts a line at the top of the clone's brief (written by the broker before the container starts). */
function note(dir, line) {
  const p = join(dir, '.hauptling', 'brief.md');
  const brief = existsSync(p) ? readFileSync(p, 'utf8') : '';
  writeFileSync(p, `> **${line}**\n\n${brief}`);
}

/** Normalizes a vendor's hook stdin. */
export function hookInput(vendor, raw) {
  if (vendor === 'guard') return { command: raw.command || raw.tool_input?.command || '', subagent: false };
  if (vendor === 'claude' && raw.hook_event_name === 'PreToolUse') return { sessionId: raw.session_id, model: raw.model, cwd: raw.cwd, tool: raw.tool_name, command: raw.tool_input?.command, subagent: Boolean(raw.agent_id || raw.subagent) };
  if (vendor === 'agy') return { sessionId: raw.conversationId, model: raw.modelName, cwd: raw.workspacePaths?.[0], subagent: false };
  return { sessionId: raw.session_id, model: raw.model, cwd: raw.cwd, tool: raw.tool, subagent: Boolean(raw.agent_id || raw.subagent) };
}

/** Vendor-specific hook stdout for injected context (while working) or a stop block (mail arrived at Stop). */
export function hookOutput(vendor, event, { context, block }) {
  if (vendor === 'guard') return block ? { block } : null;
  if (block) {
    if (vendor === 'local' && event === 'PreToolUse') return { block }; // the pi extension blocks the tool call
    if (event !== 'Stop') return hookOutput(vendor, event, { context: block });
    return vendor === 'agy' ? { decision: 'continue', reason: block } : vendor === 'local' ? { block } : { decision: 'block', reason: block };
  }
  if (!context) return null;
  if (vendor === 'local') return event === 'Stop' ? null : { context }; // the pi extension injects it (src/pi/hauptling.mjs)
  if (vendor === 'agy') {
    if (event === 'SessionStart') return { injectSteps: [{ systemMessage: { systemMessage: context } }] };
    if (event === 'PreInvocation') return { injectSteps: [{ ephemeralMessage: context }] };
    return null;
  }
  if (event === 'Stop') return null;
  return { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
}

/** A tool result this long (JSON chars) makes a paid worker's PostToolUse hook say how to read less (PRD "Decided while building", tool-result hint). */
export const BIG_RESULT = 12000;

/**
 * Hook context for a paid worker whose last tool result was over BIG_RESULT chars (Claude and Codex PostToolUse
 * carry `tool_response`); null otherwise. The local and agy workers have their own guards.
 * @returns {string|null}
 */
export function sizeHint(vendor, event, raw) {
  if (event !== 'PostToolUse' || (vendor !== 'claude' && vendor !== 'codex')) return null;
  const chars = JSON.stringify(raw?.tool_response ?? '').length;
  if (chars <= BIG_RESULT) return null;
  return `Your last tool output was ${chars} chars. Next time use grep -n to find lines, then sed -n a,bp or tail/head with a small range.`;
}

/** Events at which a vendor can receive injected text (mail is only claimed there). */
export function canInject(vendor, event) {
  if (event === 'Stop') return true;
  if (event === 'PreToolUse') return false; // heartbeat only: mail waits for the PostToolUse after it
  if (vendor === 'agy') return event === 'SessionStart' || event === 'PreInvocation';
  return true;
}
