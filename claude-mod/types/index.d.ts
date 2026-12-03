// The `$.state` contract of the hauptling mod, and the board shapes it holds: the fields of `snapshot()` in
// src/dashboard.mjs that the mod reads (an agent row carries more; extra fields pass through untouched).

/** The latest test job of an agent (`test` on a board agent). */
export type AgentTest = {
  id: string
  state: string
  gpu: boolean
  purpose: string
  /** `pass`, `fail`, `error`, … once reported; null while queued or running. */
  status: string | null
  passed: number | null
  failed: number | null
  at: string
  position: number | null
  retry: string | null
}

/** An open ask (`hauptling ask`). */
export type AgentAsk = { id: number; question: string; choices: string[]; at: string }

/** One worker on the board. */
export type Agent = {
  id: string
  delegator: string
  vendor: string
  model: string
  title: string
  repo: string
  state: string
  /** 1 while a working agent's turn has ended with no mail waiting. */
  idle: number
  created_at: string
  updated_at: string
  ended: boolean
  /** Place in its delegator's queue, 1 first; null when not queued. */
  queue: number | null
  /** Set while the agent waits to be unparked: those queue ahead of the rest, as their own group. */
  unpark?: string | null
  usage: { context_pct?: number | null; model?: string | null } | null
  test: AgentTest | null
  ask: AgentAsk | null
  report: string | null
  pr_url: string | null
  pr_number: number | null
  status: string | null
  headline: string | null
  host?: string | null
  /** `offline` or `lost` while the agent's satellite is. */
  host_state?: string
  paused_state?: string | null
  billing?: string | null
  /** Open [stuck] causes (PRD "Standing checks"): JSON `[{ cause, text, since }]`, null when none. */
  stuck?: string | null
}

/** An active delegator session. */
export type Delegator = {
  id: string
  repo: string | null
  cli: string | null
  gate: boolean
  automerge: boolean
  /** Adversarial review (PRD "Software Factory"): another vendor's worker reviews each PR before it merges. */
  review?: boolean
  review_order?: 'after-gate' | 'parallel' | 'before-gate'
  fix_rounds?: number
  created_at: string
  handoff_waiting: boolean
}

/** A `/dash/board` snapshot, the parts the mod reads. */
export type Board = {
  agents: Agent[]
  delegators: Delegator[]
  /** Remote dashboard URL (tailnet HTTPS when proxied, else loopback), without any token. */
  dashboard_url?: string | null
  tests?: unknown
  gpu?: unknown
  blocked?: number
  /** The hub's headline stats (PRD "Where it shows"); absent until the hub has a sample. */
  hub_stats?: HostStats | null
  /** The joined satellites, when there are any. */
  hosts?: HostRow[]
}

/** A host's headline numbers: percentages and the hottest temperature (°C); null where unread. */
export type HostStats = { at?: number | null; cpu: number | null; mem: number | null; gpu: number | null; vram: number | null; temp: number | null }

/** One joined satellite on the board: its effective role (`off` = paused) and its latest stats. */
export type HostRow = { name: string; online?: boolean; revoked?: boolean; paused?: boolean; role?: string | null; pin?: string | null; stats?: HostStats | null }

/** One toast-worthy event: an ask, a block, a report, a failed gate. */
export type Alert = { key: string; text: string }

/** How the broker answered the last poll. */
export type Link = 'unknown' | 'up' | 'down'

/** What the side pane shows (pane.tsx): the table, a view of the selected agent, or the delegator's options. */
export type PaneView = 'table' | 'diff' | 'events' | 'suggest' | 'claude' | 'answer' | 'options' | 'terminal'

/** A kill, restart or merge waiting for y/n (PRD "Confirmation"). */
export type PanePending = { action: 'kill' | 'restart' | 'merge'; agent: string; name: string }

/** The pane's status line: the last action's result or error. */
export type PaneStatus = { text: string; isError: boolean }

/** The diff or events of one agent, as lines to draw. */
export type PaneDetail = { agent: string; kind: 'diff' | 'events'; lines: string[]; note: string | null }

/** `/dash/usage`, the parts the pane header reads: each vendor's windows and the model tier preference. */
export type PaneUsage = { vendors: { vendor: string; limits: { window: string; used_pct: number }[] }[]; prefer: string | null }

/** The pane's terminal view (terminal.tsx): one agent's live screen and its input switch. */
export type TermView = {
  agent: string
  /** The agent's short name, as the pane lists it. */
  name: string
  /** The newest screen (`capture-pane -e` text), or null before the first. */
  frame: string | null
  /** True while `frame` is the screen saved at parking (`/dash/agent/<id>/screen`), not a live one. */
  saved: boolean
  /** Whether keys go to the worker, until when, and the agent's state when that keeps input off. */
  input: boolean
  until: string | null
  state: string | null
  /** When input went off by itself (the broker's 10 idle minutes), or null. */
  offAt: string | null
  /** What the field has sent to the worker's input line since the last Enter. */
  typed: string
  /** A passing word from the broker (a satellite offline) or a failed call, or null. */
  note: string | null
  /** Why the stream ended (the session exited, the agent ended, the broker went away), or null while live. */
  ended: string | null
}

declare module 'claude-code' {
  interface PluginState {
    hauptling: {
      /** The last board polled from the broker; null before the first. */
      board: Shaped<Board | null>
      /** Whether the broker answered the last poll. */
      link: Link
      /** This session's repo: its git remote's `owner/name` and its checkout's top folder. */
      here: { slug: string | null; root: string | null } | null
      /** The delegator tab the band shows (several delegators for one repo). */
      tab: string | null
      /** The agent under the band's focus ring. */
      focused: string | null
      /** The agent the pane shows. */
      opened: string | null
      /** Alert keys seen on the last board, and whether the first board has been seen (it toasts nothing). */
      alerts: Shaped<{ keys: string[]; primed: boolean }>
      /** Blink phase of the red circle: true while lit, as it starts. */
      blink: boolean
      /** The pane's view. */
      paneView: PaneView
      /** The pane lists every agent of the delegator on the board, not only the band's. */
      paneShowAll: boolean
      /** The confirmation the pane is asking, or null. */
      panePending: PanePending | null
      /** The pane's status line, or null. */
      paneStatus: PaneStatus | null
      /** The diff or events view's content, or null. */
      paneDetail: Shaped<PaneDetail | null>
      /** Vendor usage and the tier preference for the pane header; null before the first read. */
      paneUsage: Shaped<PaneUsage | null>
      /** The host last picked for the delegator's new agents (the board does not carry it), or null. */
      paneHost: string | null
      /** A reply the pane refused (too long), put back in the field to shorten. */
      paneDraft: string | null
      /** The terminal view's screen and input state, or null while it is closed. */
      term: Shaped<TermView | null>
    }
  }
}
