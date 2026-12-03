// `hauptling_compact` (hooks/compact.ts) against a fake engine: what the tool stores, and how the pending
// compaction runs once the turn ends (retried while the engine rejects, vetoed by a hook, replaced, given up).
import { expect, test } from 'claude-code/testing'

import type { EngineInterface } from 'claude-code'
import { compactPending, compactWhenIdle, requestCompact } from '../hooks/compact'

type Compact = { instructions: string }
type Fake = {
  $: EngineInterface
  calls: Compact[]
  toasts: string[]
  submits: unknown[]
  /** Engine answers for each compaction attempt, in order; a string rejects with that message. */
  answers: Array<{ skip: string } | { messages: never[] } | string>
  now: number
}

/** A fake `$` with the four calls the compaction makes; the clock advances 1 s per wait. */
function fake(answers: Fake['answers'], start = 1_000_000): Fake {
  const f = { calls: [], toasts: [], submits: [], answers, now: start } as Fake
  f.$ = {
    clock: {
      now: async () => f.now,
      after: async (ms: number) => { f.now += ms },
    },
    session: {
      compact: async (input: Compact) => {
        f.calls.push(input)
        const next = f.answers.shift() ?? { messages: [] }
        if (typeof next === 'string') throw new Error(next)
        return next
      },
      waitUntil: (work: Promise<unknown>) => { void work },
    },
    ui: { toast: (text: string) => { f.toasts.push(text) } },
    prompt: { submit: async (input: unknown) => { f.submits.push(input); return {} } },
  } as unknown as EngineInterface
  return f
}

test('the tool refuses instructions that are missing or empty, and stores the rest', () => {
  expect(requestCompact(undefined)).toBe('hauptling_compact needs instructions.')
  expect(requestCompact('   ')).toBe('hauptling_compact needs instructions.')
  expect(compactPending()).toBe(false)
  expect(requestCompact('  d_111111: read the note  ')).toBeNull()
  expect(compactPending()).toBe(true)
})

test('a compaction the engine rejects while a turn runs is retried, then runs and resumes', async () => {
  const f = fake(['turn running', 'turn running', { messages: [] }])
  requestCompact('d_111111: run hauptling resume first')
  await compactWhenIdle(f.$, f.now)
  expect(f.calls).toEqual([
    { instructions: 'd_111111: run hauptling resume first' },
    { instructions: 'd_111111: run hauptling resume first' },
    { instructions: 'd_111111: run hauptling resume first' },
  ])
  expect(f.submits).toEqual([{ text: 'resume', asUser: true }])
  expect(f.toasts).toEqual([])
  expect(compactPending()).toBe(false)
})

test('a compaction a hook vetoes toasts the reason and submits nothing', async () => {
  const f = fake([{ skip: 'auto-compaction is off' }])
  requestCompact('d_111111: x')
  await compactWhenIdle(f.$, f.now)
  expect(f.toasts).toEqual(['Compact skipped: auto-compaction is off'])
  expect(f.submits).toEqual([])
  expect(compactPending()).toBe(false)
})

test('a second call before the compaction runs replaces the instructions', async () => {
  const f = fake([{ messages: [] }])
  requestCompact('first')
  requestCompact('second')
  await compactWhenIdle(f.$, f.now)
  expect(f.calls).toEqual([{ instructions: 'second' }])
})

test('still rejecting after 2 minutes: gives up with a toast and submits nothing', async () => {
  const f = fake(Array.from({ length: 500 }, () => 'turn running'))
  requestCompact('d_111111: x')
  await compactWhenIdle(f.$, f.now)
  expect(f.toasts).toEqual(['Compact gave up after 2 min: the turn did not end. Run /compact yourself.'])
  expect(f.submits).toEqual([])
  expect(f.calls.length).toBe(121)
  expect(compactPending()).toBe(false)
})
