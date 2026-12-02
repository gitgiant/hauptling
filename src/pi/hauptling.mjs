// Hauptling extension for pi workers (PRD "Local models" phase 2): pi's events call `hauptling hook local <event>`,
// the same hook flow as Claude's (heartbeat, session id, mail), and usage goes to the broker like a status line.
import { spawn } from 'node:child_process';
import { HOOK_EVENT, hookRaw, parseHookOutput, usagePayload, wrap } from './worker.mjs';

const BIN = process.env.HAUPTLING_BIN || 'hauptling';
/** Usage is sent at most this often while a run goes on (and always when it settles). */
const USAGE_EVERY_MS = 30e3;

/** Runs the Hauptling CLI with `input` on stdin; its stdout, or '' when it fails or takes longer than `timeoutMs`. */
export function runCli(args, input, timeoutMs = 10e3) {
  return new Promise((resolve) => {
    let out = '', done = false;
    const end = () => { if (!done) { done = true; clearTimeout(timer); resolve(out); } };
    let child;
    try { child = spawn(BIN, args, { stdio: ['pipe', 'pipe', 'ignore'] }); } catch { resolve(''); return; }
    const timer = setTimeout(() => { child.kill('SIGKILL'); end(); }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', end);
    child.on('close', end);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/**
 * The extension. `run` replaces the CLI call in tests: (args, stdin) → stdout.
 * @param {object} pi   pi's ExtensionAPI
 */
export function hauptlingExtension(pi, { run = runCli, now = Date.now } = {}) {
  let pending = []; // SessionStart context, given with the first prompt
  let lastUsage = 0;
  const raw = (event, ctx, tool = null) => hookRaw({
    event, tool, cwd: ctx?.cwd ?? null, model: ctx?.model?.id ?? null,
    sessionId: ctx?.sessionManager?.getSessionId?.() ?? null, sessionFile: ctx?.sessionManager?.getSessionFile?.() ?? null,
  });
  const hook = async (piEvent, ctx, tool = null) => {
    const event = HOOK_EVENT[piEvent];
    return parseHookOutput(await run(['hook', 'local', event], JSON.stringify(raw(event, ctx, tool))));
  };
  const report = async (ctx, force = false) => {
    if (!force && now() - lastUsage < USAGE_EVERY_MS) return;
    lastUsage = now();
    let payload;
    try {
      payload = usagePayload(ctx.sessionManager.getEntries(), { sessionId: ctx.sessionManager.getSessionId(), model: ctx.model?.id ?? null, context: ctx.getContextUsage?.() ?? null });
    } catch { return; }
    const line = String(await run(['usage', 'local'], JSON.stringify(payload))).trim();
    if (line && ctx.hasUI !== false) { try { ctx.ui?.setStatus?.('hauptling', line); } catch { /* no footer */ } }
  };

  pi.on('session_start', async (_e, ctx) => {
    const r = await hook('session_start', ctx);
    if (r?.context) pending.push(r.context);
    report(ctx, true);
  });
  pi.on('before_agent_start', async (_e, ctx) => {
    const r = await hook('before_agent_start', ctx);
    const text = [...pending, r?.context].filter(Boolean);
    pending = [];
    return text.length ? { message: { customType: 'hauptling', content: wrap(text.join('\n')), display: true } } : undefined;
  });
  pi.on('tool_call', async (e, ctx) => {
    const r = await hook('tool_call', ctx, e?.toolName);
    return r?.block ? { block: true, reason: String(r.block) } : undefined;
  });
  pi.on('tool_result', async (e, ctx) => {
    const r = await hook('tool_result', ctx, e?.toolName);
    return r?.context ? { content: [...(e.content || []), { type: 'text', text: `\n${wrap(r.context)}` }] } : undefined;
  });
  pi.on('turn_end', (_e, ctx) => { report(ctx); });
  pi.on('agent_settled', async (_e, ctx) => {
    await report(ctx, true);
    const r = await hook('agent_settled', ctx);
    // Mail that arrived as the run ended: a new run with it (pi starts it once every settled handler is done).
    if (r?.block) pi.sendUserMessage(wrap(r.block));
  });
}

export default function (pi) { hauptlingExtension(pi); }
