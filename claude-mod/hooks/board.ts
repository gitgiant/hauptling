// Pure logic for the Claude CLI mod (PRD "Claude CLI mod"): no `$`, no clock, so every rule here is tested
// directly (test/board.test.ts). The band, pane, commands and toasts all derive what they show from these.
import type { Agent, Alert, Board, Delegator, HostRow } from '../types'

/** Finished agents stay in Completed (and the band's count) this long after their last update. */
export const FINISHED_MS = 30 * 60e3

/** The broker's ended states (`ENDED` in src/dashboard.mjs). */
const ENDED = ['merged', 'killed', 'closed', 'handed-off']

// ---------------------------------------------------------------- repo matching

/**
 * `owner/name` from a git remote URL (https, ssh `git@host:o/n`, `ssh://`), or a bare `owner/name`; null for a
 * local path or anything else.
 */
export function repoSlug(remote: string | null | undefined): string | null {
  const s = String(remote ?? '').trim()
  if (!s || /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('/') || s.startsWith('.') || s.startsWith('~')) return null
  const m =
    /^(?:[a-z+]+:\/\/(?:[^@/]+@)?[^/]+(?::\d+)?\/|[^@\s/]+@[^:\s/]+:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(s)
  return m ? `${m[1]}/${m[2]}` : null
}

/** A local path with `\` as `/`, no trailing slash, for comparing. */
const cleanPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')

/** Where this Claude session works: its git remote's `owner/name` and its checkout's top folder. */
export type Here = { slug: string | null; root: string | null }

/**
 * Whether a delegator's `repo` (an `owner/name`, a remote URL or a local path, as `hauptling delegator start`
 * stores it) is this session's repo.
 */
export function repoMatches(repo: string | null | undefined, here: Here): boolean {
  if (!repo) return false
  const slug = repoSlug(repo)
  if (slug) return here.slug != null && slug.toLowerCase() === here.slug.toLowerCase()
  return here.root != null && cleanPath(repo) === cleanPath(here.root)
}

/** The board's active delegators for this session's repo, oldest first (one band tab each). */
export function delegatorsHere(board: Board | null, here: Here): Delegator[] {
  return (board?.delegators ?? []).filter(d => repoMatches(d.repo, here))
}

// ---------------------------------------------------------------- which agents

/** Merged, killed, closed or handed off: off the band. `failed` and `exited` are not (they need attention). */
export const isEnded = (a: Agent): boolean => a.ended || ENDED.includes(a.state)

/** What an action on a finished agent answers. */
export const endedText = (name: string, a: Agent): string => `${name} has ended (${a.state})`

/** Whether the agent is on the list: anything unfinished, plus what finished in the last 30 minutes. */
export function isListed(a: Agent, now: number): boolean {
  if (!isEnded(a)) return true
  const at = Date.parse(a.updated_at ?? '')
  return Number.isFinite(at) && now - at <= FINISHED_MS
}

const compare = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0)

/**
 * A delegator's agents as the band, the pane and `/h` number them: the unfinished ones in start order (the
 * band's, so its numbers close up when one finishes), then the finished ones, newest first. `all`: every
 * finished one the board holds, not only the last 30 minutes'.
 */
export function listed(board: Board | null, delegator: string, now: number, all = false): Agent[] {
  const mine = (board?.agents ?? []).filter(a => a.delegator === delegator && (all || isListed(a, now)))
  return [
    ...mine.filter(a => !isEnded(a)).sort((x, y) => compare(x.created_at, y.created_at)),
    ...mine.filter(isEnded).sort((x, y) => compare(y.updated_at ?? '', x.updated_at ?? '')),
  ]
}

// ---------------------------------------------------------------- status circles

export type Circle = {
  glyph: string
  /** A theme key the surface colors it with. */
  color: 'success' | 'warning' | 'error' | 'inactive' | 'suggestion' | 'merged'
  dim: boolean
  blink: boolean
  /** In words, for a screen reader and the pane. */
  label: string
}

/** Whether the agent's merge gate is queued or running. */
export const inGate = (a: Agent): boolean =>
  a.test?.purpose === 'gate' && a.test.state !== 'done' && !a.test.status

/** The status circle (PRD "Status circles"). */
export function circleOf(a: Agent): Circle {
  const c = (glyph: string, color: Circle['color'], label: string, more: Partial<Circle> = {}): Circle => ({
    glyph, color, label, dim: false, blink: false, ...more,
  })
  if (a.host_state) return c('○', 'inactive', `host ${a.host_state}`, { dim: true })
  if (a.ask && !isEnded(a)) return c('●!', 'error', 'asking', { blink: true })
  switch (a.state) {
    case 'blocked': return c('●!', 'error', 'blocked', { blink: true })
    case 'paused': return c('‖', 'inactive', 'paused')
    case 'queued':
    case 'waiting': return c('◌', 'inactive', a.state, { dim: true })
    case 'merged': return c('✓', 'success', 'merged')
    case 'handed-off': return c('✓', 'inactive', 'handed off', { dim: true })
    case 'killed':
    case 'closed':
    case 'failed':
    case 'exited': return c('✗', 'error', a.state)
  }
  if (inGate(a)) return c('◆', 'suggestion', 'in the gate')
  // Reported (done, parked) waits on a gate or a merge; a worker whose turn ended waits for mail: both idle.
  if (a.state === 'done' || a.state === 'parked') return c('◐', 'warning', a.state === 'done' ? 'reported' : 'parked')
  if (a.state === 'working' && a.idle) return c('◐', 'warning', 'idle')
  return c('●', 'success', a.state === 'working' ? 'running' : a.state)
}

// ---------------------------------------------------------------- short names

/** Words a title starts with that say nothing about the task. */
const STOP = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'for', 'in', 'on', 'with', 'from', 'into', 'by', 'at', 'as', 'is',
  'add', 'adds', 'fix', 'fixes', 'make', 'use', 'new', 'update', 'support', 'implement', 'build', 'more', 'some',
  'first', 'part', 'task', 'do', 'get', 'set', 'let', 'allow', 'show', 'all', 'one', 'two', 'its', 'this', 'that',
])

/** The first distinctive word of a title, lowercased, after prefixes like `Scenes:` or `Fix:`. */
export function titleWord(title: string): string {
  let t = String(title ?? '').trim()
  // `Scenes: …`, `Fix: …`, `Claude CLI mod: …`: a short label before a colon, maybe several.
  while (/^[^:]{1,40}:\s+\S/.test(t)) t = t.replace(/^[^:]{1,40}:\s+/, '')
  const words = t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  return words.find(w => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)) ?? words[0] ?? 'task'
}

/** The 5-character suffix of an agent id (`claude_opus-5-5_3f2fc` → `3f2fc`). */
export const idSuffix = (id: string): string => id.slice(id.lastIndexOf('_') + 1) || id

export type Name = { name: string; initials: string }

/**
 * Short names for a list of agents (PRD "Short name"): `vendor·word`, with the ID suffix only where two clash;
 * initials (`cv`) for the collapsed band, also made unique with the suffix.
 */
export function shortNames(agents: readonly Agent[]): Map<string, Name> {
  const base = agents.map(a => {
    const word = titleWord(a.title)
    return { id: a.id, name: `${a.vendor}·${word}`, initials: `${a.vendor[0] ?? '?'}${word[0] ?? '?'}` }
  })
  const count = (key: 'name' | 'initials') => {
    const n = new Map<string, number>()
    for (const b of base) n.set(b[key], (n.get(b[key]) ?? 0) + 1)
    return n
  }
  const names = count('name'), initials = count('initials')
  return new Map(base.map(b => [b.id, {
    name: names.get(b.name)! > 1 ? `${b.name}·${idSuffix(b.id)}` : b.name,
    initials: initials.get(b.initials)! > 1 ? `${b.initials}${idSuffix(b.id).slice(0, 2)}` : b.initials,
  }]))
}

/** The model as the band shows it: without the vendor's own prefix (`claude-opus-5-5` → `opus-5-5`). */
export const shortModel = (a: Agent): string => String(a.model ?? '').replace(/^claude-/, '')

/** `42%` from `usage.context_pct`, `—` where the worker reports none. */
export function ctxText(a: Agent): string {
  const p = a.usage?.context_pct
  return typeof p === 'number' && Number.isFinite(p) ? `${Math.round(p)}%` : '—'
}

// ---------------------------------------------------------------- the band

export type Cell = {
  id: string
  /** 1–9: its hotkey; later agents have none. */
  n: number
  name: string
  initials: string
  model: string
  ctx: string
  circle: Circle
}

export type Tab = { id: string; label: string }

export type BandModel = {
  /** Dashboard URL for the leading "H" Link (tailnet URL when reported, else loopback; never holds a token). */
  href: string
  tabs: Tab[]
  /** The delegator whose agents are shown. */
  tab: string
  /** `full`: name | model | ctx | circle; `short`: circle plus initials. */
  mode: 'full' | 'short'
  cells: Cell[]
  /** Agents left out for lack of room (`+N`). */
  more: number
  /** Agents merged in the last 30 minutes (`✓ N`, the band's last Button; none when 0). */
  merged: number
  /** One line per host (`hostLines`): the hub first; empty until a satellite has joined. */
  hosts: string[]
}

/** Default loopback dashboard origin when the board does not report `dashboard_url`. */
export const DEFAULT_DASHBOARD_URL = 'http://127.0.0.1:47800'
/** The clickable brand glyph at the start of the band (stays even when the row collapses). */
export const BRAND_TEXT = 'H'
/** Tooltip / label text for the dashboard Link. */
export const DASHBOARD_LABEL = 'Hauptling dashboard'

/**
 * The dashboard URL for the band's H link: the origin from `url` (usually `board.dashboard_url`, which prefers the
 * hub's `tailscale serve` HTTPS URL), falling back to `fallback` (loopback). Strips any path, query (token) or hash.
 */
export function dashboardHref(url: string | null | undefined, fallback = DEFAULT_DASHBOARD_URL): string {
  for (const raw of [url, fallback, DEFAULT_DASHBOARD_URL]) {
    const m = /^(https?:\/\/[^\s/?#]+)/i.exec(String(raw ?? '').trim())
    if (m) return m[1]!
  }
  return DEFAULT_DASHBOARD_URL
}

/** SSH sessions cannot open the host browser; copy the dashboard origin to the client terminal instead. */
export function isSshSession(env: Record<string, string | undefined>): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_TTY)
}

/** Cells the leading H takes, plus the gap after it when anything follows. */
export const brandWidth = (hasAfter: boolean): number => cellWidth(BRAND_TEXT) + (hasAfter ? GAP.length : 0)

/** The `key` of the band's merged-count Button (an agent's Button has its id). */
export const COUNT_KEY = 'completed'

/** The count as drawn. */
export const countText = (merged: number): string => `✓ ${merged}`

/** Terminal cells a string takes (each code point one cell: the glyphs used here are all narrow). */
export const cellWidth = (s: string): number => [...s].length

/** The separator between two agents. */
export const GAP = '  '

/** What a cell draws, in either mode, after the `1: ` the terminal draws for its hotkey. */
export const cellText = (c: Cell, mode: 'full' | 'short'): string =>
  mode === 'full' ? `${c.name} ${c.model} ${c.ctx} ${c.circle.glyph}` : `${c.circle.glyph} ${c.initials}`

/** Cells a band cell takes: its text plus its hotkey's `1: `. */
export const cellSize = (c: Cell, mode: 'full' | 'short'): number => (c.n <= 9 ? 3 : 0) + cellWidth(cellText(c, mode))

/** The tab label as drawn: the shown delegator bracketed, the others padded to the same width. */
export const tabText = (t: Tab, isShown: boolean): string => (isShown ? `[${t.label}]` : ` ${t.label} `)

/** Cells the tabs take with the gap after each; none for a single delegator (no tabs). */
export const tabsWidth = (tabs: readonly Tab[]): number =>
  tabs.length < 2 ? 0 : tabs.reduce((w, t) => w + cellWidth(tabText(t, false)) + GAP.length, 0)

/**
 * Which mode fits `columns`, and how many cells: full if every cell fits, else short, else as many short cells
 * as fit beside a `+N`.
 */
export function fit(cells: readonly Cell[], columns: number, reserved = 0): { mode: 'full' | 'short'; shown: number } {
  const total = (mode: 'full' | 'short', k: number) =>
    reserved + cells.slice(0, k).reduce((w, c, i) => w + (i ? GAP.length : 0) + cellSize(c, mode), 0)
  if (total('full', cells.length) <= columns) return { mode: 'full', shown: cells.length }
  if (total('short', cells.length) <= columns) return { mode: 'short', shown: cells.length }
  let k = cells.length
  while (k > 0 && total('short', k) + GAP.length + cellWidth(`+${cells.length - k}`) > columns) k--
  return { mode: 'short', shown: k }
}

/**
 * The band to draw: null when this session's repo has no active delegator (no band). `tab` picks the delegator
 * (the first when unset or gone).
 */
export function bandModel(board: Board | null, here: Here, opts: { now: number; columns: number; tab?: string | null; fallbackUrl?: string }): BandModel | null {
  const ds = delegatorsHere(board, here)
  if (!ds.length) return null
  const d = ds.find(x => x.id === opts.tab) ?? ds[0]!
  const tabs = ds.map(x => ({ id: x.id, label: x.id }))
  const all = listed(board, d.id, opts.now)
  // Names are unique over the whole list, so they read the same in the pane and `/h`.
  const names = shortNames(all)
  const cells = all.filter(a => !isEnded(a)).map((a, i): Cell => ({
    id: a.id, n: i + 1, ...names.get(a.id)!, model: shortModel(a), ctx: ctxText(a), circle: circleOf(a),
  }))
  const merged = all.filter(a => a.state === 'merged').length
  const count = merged ? (cells.length ? GAP.length : 0) + cellWidth(countText(merged)) : 0
  const brand = brandWidth(tabs.length > 1 || cells.length > 0 || merged > 0)
  const { mode, shown } = fit(cells, opts.columns, brand + tabsWidth(tabs) + count)
  return {
    href: dashboardHref(board?.dashboard_url, opts.fallbackUrl),
    tabs: tabs.length > 1 ? tabs : [], tab: d.id, mode, cells: cells.slice(0, shown), more: cells.length - shown, merged,
    hosts: hostLines(board),
  }
}

// ---------------------------------------------------------------- toasts

/** A small stable hash, to tell one report text from the next. */
/** One host's line for `/h status` and the band (PRD "Where it shows"): name, role, CPU, GPU, Mem and VRAM %, hottest °C. */
export function hostLine(h: HostRow): string {
  if (h.revoked) return `${h.name} · revoked`
  if (h.online === false) return `${h.name} · offline`
  if (h.paused || h.role === 'off') return `${h.name} · paused`
  const pct = (v: number | null | undefined): string => (v == null ? '–' : `${Math.round(v)}%`)
  const s = h.stats
  const temp = s?.temp == null ? '' : ` · ${Math.round(s.temp)} °C`
  return [h.name, h.role || '–', `CPU ${pct(s?.cpu)}`, `GPU ${pct(s?.gpu)}`, `Mem ${pct(s?.mem)}`, `VRAM ${pct(s?.vram)}`].join(' · ') + temp
}

/** The hub and every joined satellite, one line each; nothing until a satellite has joined (a single host needs no list). */
export function hostLines(board: Board | null): string[] {
  if (!board?.hosts?.length) return []
  return board.hosts.map(hostLine)
}

export function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h.toString(36)
}

const clip = (s: string, n = 120) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** An agent's open [stuck] causes (PRD "Standing checks"); a malformed value is none. */
export function stuckOf(a: Agent): { cause: string; text: string; since: string }[] {
  if (!a.stuck) return []
  try {
    const v: unknown = JSON.parse(a.stuck)
    return Array.isArray(v) ? v.filter(s => s && typeof s.text === 'string' && typeof s.cause === 'string') : []
  } catch { return [] }
}

/**
 * What deserves a toast now, for these delegators' agents (PRD "Extras"): an open ask, a block, a report, a
 * [stuck] cause, a failed gate. Each key stands for one event: the same key on the next board is the same event.
 */
export function alertsOf(board: Board | null, delegators: ReadonlySet<string>, now: number): Alert[] {
  const out: Alert[] = []
  const agents = (board?.agents ?? []).filter(a => delegators.has(a.delegator))
  const names = shortNames(agents.filter(a => isListed(a, now)))
  for (const a of agents) {
    const who = names.get(a.id)?.name ?? a.id
    if (a.ask) out.push({ key: `ask:${a.ask.id}`, text: `${who} asks: ${clip(a.ask.question)}` })
    else if (a.state === 'blocked') out.push({ key: `block:${a.id}`, text: `${who} is stuck: ${clip(a.headline ?? a.status ?? 'blocked')}` })
    if (a.report) out.push({ key: `report:${a.id}:${hash(a.report)}`, text: `${who} reported: ${clip(a.report)}` })
    for (const s of stuckOf(a)) out.push({ key: `stuck:${a.id}:${s.cause}:${s.since}`, text: `${who} ${clip(s.text.replace(/^\S+ stuck: /, 'stuck: '), 160)}` })
    const t = a.test
    if (t?.purpose === 'gate' && (t.status === 'fail' || t.status === 'error')) {
      const total = (t.passed ?? 0) + (t.failed ?? 0)
      out.push({ key: `gate:${t.id}`, text: `${who}: merge gate failed${total ? ` (${t.passed ?? 0}/${total})` : ''}` })
    }
  }
  return out
}

/** The alerts not seen on the last board: the toasts to show, once each. */
export const newAlerts = (seen: readonly string[], now: readonly Alert[]): Alert[] => {
  const was = new Set(seen)
  return now.filter(x => !was.has(x.key))
}

// ---------------------------------------------------------------- server-sent events

export type SseEvent = { event: string; data: string }

/**
 * Splits a text/event-stream into events, for a stream read in pieces: feed it each piece, it returns the
 * events completed so far and keeps the rest.
 */
export function sseParser(): (piece: string) => SseEvent[] {
  let buf = ''
  return piece => {
    buf += piece.replace(/\r\n?/g, '\n')
    const out: SseEvent[] = []
    let i: number
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i)
      buf = buf.slice(i + 2)
      let event = 'message'
      const data: string[] = []
      for (const line of block.split('\n')) {
        if (!line || line.startsWith(':')) continue
        const c = line.indexOf(':')
        const field = c < 0 ? line : line.slice(0, c)
        const value = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '')
        if (field === 'event') event = value
        else if (field === 'data') data.push(value)
      }
      if (data.length) out.push({ event, data: data.join('\n') })
    }
    return out
  }
}

/**
 * The token from `hauptling dashboard --print`'s sign-in link (`…/?k=<token>`) and the link's origin. Of several
 * links (a tailnet one, then "on this machine: …"), the loopback one.
 */
export function parseSignIn(text: string): { token: string; origin: string } | null {
  const links = [...String(text ?? '').matchAll(/(https?:\/\/[^\s/?#]+)\/?\?k=([\w-]+)/g)]
  const m = links.find(l => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(l[1]!)) ?? links[0]
  return m ? { origin: m[1]!, token: m[2]! } : null
}
