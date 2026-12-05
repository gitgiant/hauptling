// The `hauptling_compact` tool (PRD "Compact in place"): a delegator calls it at the end of its handoff. The
// instructions wait for the turn to end, then `$.session.compact` runs (it rejects while a turn runs, so it is
// retried on the clock for up to 2 min), then `resume` is submitted as the person's prompt so the next turn runs
// `hauptling resume`. A compaction a hook vetoes toasts the reason and submits nothing.
import type { EngineInterface, On, SessionStartInput } from 'claude-code'

type $ = EngineInterface

const TOOL = 'mcp__hauptling__hauptling_compact'
const RETRY_MS = 1000
const GIVE_UP_MS = 2 * 60 * 1000

/** The instructions of the compaction waiting for the turn to end; a second call replaces them. */
let pending: string | null = null
/** True while an attempt runs, so a turn ending again does not start a second one. */
let running = false

/** Registers the tool with the model. */
export async function startCompact($: $, _e: SessionStartInput): Promise<void> {
  await $.tool.register({
    name: 'hauptling_compact',
    description: 'Compacts this conversation once the current turn ends, then resumes with `hauptling resume`. Call it after writing the handoff note. Pass short instructions: the delegator id, what to read first, which background waits to restart, standing rules.',
    inputSchema: { type: 'object', properties: { instructions: { type: 'string' } }, required: ['instructions'] },
  })
}

/** Stores the instructions for the turn's end. Returns the reason it refused them, or null when stored. */
export function requestCompact(instructions: unknown): string | null {
  if (typeof instructions !== 'string' || instructions.trim() === '') return 'hauptling_compact needs instructions.'
  pending = instructions.trim()
  return null
}

/** Whether a compaction is waiting for a turn to end. */
export function compactPending(): boolean {
  return pending !== null
}

/**
 * Attempts the pending compaction until the engine accepts it or 2 min pass. `since` is the clock's time when
 * the turn ended. Each attempt reads `pending` afresh, so instructions replaced meanwhile are the ones used.
 */
export async function compactWhenIdle($: $, since: number): Promise<void> {
  if (running) return
  running = true
  try {
    for (;;) {
      const instructions = pending
      if (instructions === null) return
      let result: Awaited<ReturnType<$['session']['compact']>>
      try {
        result = await $.session.compact({ instructions })
      } catch {
        if ((await $.clock.now()) - since >= GIVE_UP_MS) {
          pending = null
          $.ui.toast('Compact gave up after 2 min: the turn did not end. Run /compact yourself.')
          return
        }
        await $.clock.after(RETRY_MS)
        continue
      }
      pending = null
      if ('skip' in result) {
        $.ui.toast(`Compact skipped: ${result.skip}`)
        return
      }
      void $.prompt.submit({ text: 'resume', asUser: true }).catch(() => {})
      return
    }
  } finally {
    running = false
  }
}

/** The hooks: the tool's run (`tool.run` answers a plugin's own registered tool) stores its instructions; the main turn's end starts the compaction. */
export function registerCompact(on: On): void {
  on('tool.run', { tool: TOOL }, ($, e) => {
    const refused = requestCompact(e.input.instructions)
    if (refused !== null) return { deny: refused }
    return { result: 'Compacting after this turn.' }
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined && pending !== null && !running) {
      const since = await $.clock.now()
      $.session.waitUntil(compactWhenIdle($, since), { label: 'hauptling compact' })
    }
    return done
  })
}
