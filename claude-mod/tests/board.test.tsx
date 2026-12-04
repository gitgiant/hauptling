import { describe, expect, test } from 'claude-code/testing'

import {
  BRAND_TEXT, alertsOf, bandModel, brandWidth, cellSize, circleOf, ctxText, dashboardHref, fit, isEnded, isListed, isSshSession, listed, newAlerts, parseSignIn,
  hostLine, hostLines, repoMatches, repoSlug, shortNames, sseParser, titleWord,
} from '../hooks/board'
import { NOW, agent, board, delegator, iso, merged } from './fixtures'

const HERE = { slug: 'acme/app', root: '/home/me/app' }

describe('short names', () => {
  test('the first distinctive word of the title, after a prefix', async () => {
    expect(titleWord('Scenes: vaporwave sky')).toBe('vaporwave')
    expect(titleWord('Fix: the broken gate')).toBe('broken')
    expect(titleWord('Claude CLI mod: foundation and agent band')).toBe('foundation')
    expect(titleWord('Add a retry to the uploader')).toBe('retry')
    expect(titleWord('UI')).toBe('ui')
  })

  test('vendor·word, the ID suffix only on a clash, initials', async () => {
    const a = agent({ id: 'claude_opus-5-5_aaaaa', title: 'Scenes: vaporwave sky' })
    const b = agent({ id: 'codex_gpt-6_bbbbb', vendor: 'codex', title: 'Fix: vaporwave colors' })
    const c = agent({ id: 'claude_opus-5-5_ccccc', title: 'Vaporwave fog' })
    const names = shortNames([a, b])
    // Names differ by vendor; the initials clash (cv, cv) and take the suffix's first two characters.
    expect(names.get(a.id)).toEqual({ name: 'claude·vaporwave', initials: 'cvaa' })
    expect(names.get(b.id)).toEqual({ name: 'codex·vaporwave', initials: 'cvbb' })
    expect(shortNames([a])).toEqual(new Map([[a.id, { name: 'claude·vaporwave', initials: 'cv' }]]))
    const clash = shortNames([a, c])
    expect(clash.get(a.id)?.name).toBe('claude·vaporwave·aaaaa')
    expect(clash.get(c.id)?.name).toBe('claude·vaporwave·ccccc')
    expect(clash.get(c.id)?.initials).toBe('cvcc')
  })
})

describe('which agents', () => {
  test('live ones, and ended ones for 30 minutes', async () => {
    for (const state of ['queued', 'working', 'blocked', 'paused', 'done', 'parked', 'failed'])
      expect(isListed(agent({ title: 'x', state }), NOW)).toBe(true)
    expect(isListed(agent({ title: 'x', state: 'merged', ended: true, updated_at: iso(29 * 60e3) }), NOW)).toBe(true)
    expect(isListed(agent({ title: 'x', state: 'killed', ended: true, updated_at: iso(31 * 60e3) }), NOW)).toBe(false)
  })

  test('unfinished in start order, then finished newest first; "all" adds the older ones', async () => {
    const old = agent({ title: 'old', state: 'killed', ended: true, created_at: iso(90e3), updated_at: iso(2 * 3600e3) })
    const first = agent({ title: 'first', state: 'merged', ended: true, created_at: iso(80e3), updated_at: iso(20 * 60e3) })
    const failed = agent({ title: 'failed', state: 'failed', created_at: iso(70e3), updated_at: iso(2 * 3600e3) })
    const last = agent({ title: 'last', state: 'closed', ended: true, created_at: iso(60e3), updated_at: iso(60e3) })
    const live = agent({ title: 'live', created_at: iso(50e3) })
    const b = board([live, last, failed, first, old])
    expect(listed(b, 'd_111111', NOW).map(a => a.title)).toEqual(['failed', 'live', 'last', 'first'])
    expect(listed(b, 'd_111111', NOW, true).map(a => a.title)).toEqual(['failed', 'live', 'last', 'first', 'old'])
    expect([failed, last].map(isEnded)).toEqual([false, true])
  })

  test('only the delegator’s, in start order', async () => {
    const late = agent({ title: 'late', created_at: iso(10e3) })
    const early = agent({ title: 'early', created_at: iso(20e3) })
    const other = agent({ title: 'other', delegator: 'd_222222' })
    expect(listed(board([late, early, other]), 'd_111111', NOW).map(a => a.title)).toEqual(['early', 'late'])
  })
})

describe('finished agents leave the band', () => {
  const model = (agents: Parameters<typeof board>[0], columns = 200) => bandModel(board(agents), HERE, { now: NOW, columns })!
  const sky = agent({ id: 'claude_x_aaaaa', title: 'Sky', created_at: iso(20e3) })
  const fog = agent({ id: 'claude_x_bbbbb', title: 'Fog', created_at: iso(10e3) })

  test('2 live and 5 merged: two cells and a count of 5', async () => {
    const m = model([...merged(5), sky, fog])
    expect(m.cells.map(c => [c.n, c.id])).toEqual([[1, sky.id], [2, fog.id]])
    expect(m.merged).toBe(5)
    expect(m.more).toBe(0)
  })

  test('a merged agent leaves on the next board and the numbers close up', async () => {
    expect(model([sky, fog]).merged).toBe(0)
    const m = model([{ ...sky, state: 'merged', ended: true, updated_at: iso(0) }, fog])
    expect(m.cells.map(c => [c.n, c.id])).toEqual([[1, fog.id]])
    expect(m.merged).toBe(1)
  })

  test('failed and exited stay; killed, closed and handed off leave uncounted, as do old merges', async () => {
    const as = ['failed', 'exited'].map(state => agent({ title: state, state }))
    const gone = ['killed', 'closed', 'handed-off'].map(state => agent({ title: state, state, ended: true }))
    const old = agent({ title: 'old', state: 'merged', ended: true, updated_at: iso(31 * 60e3) })
    const m = model([...as, ...gone, old])
    expect(m.cells.map(c => c.id)).toEqual(as.map(a => a.id))
    expect(m.merged).toBe(0)
  })

  test('the count takes room in the row', async () => {
    const agents = [sky, fog, ...merged(5)]
    const need = brandWidth(true) + model(agents).cells.reduce((w, c, i) => w + (i ? 2 : 0) + cellSize(c, 'full'), 0) + 5 // H + gap, cells, gap + `✓ 5`
    expect(model(agents, need).mode).toBe('full')
    expect(model(agents, need - 1).mode).toBe('short')
  })

  test('a finished agent with an unanswered ask does not blink', async () => {
    const a = agent({ title: 'x', state: 'killed', ended: true, ask: { id: 1, question: 'q', choices: [], at: iso(0) } })
    expect(circleOf(a)).toEqual(expect.objectContaining({ glyph: '✗', blink: false }))
  })
})

describe('status circles', () => {
  const glyph = (over: Parameters<typeof agent>[0]) => circleOf(agent(over)).glyph
  test('state to circle', async () => {
    expect(glyph({ title: 'x' })).toBe('●')
    expect(glyph({ title: 'x', idle: 1 })).toBe('◐')
    expect(glyph({ title: 'x', state: 'done' })).toBe('◐')
    expect(glyph({ title: 'x', state: 'paused' })).toBe('‖')
    expect(glyph({ title: 'x', state: 'queued' })).toBe('◌')
    expect(glyph({ title: 'x', state: 'merged' })).toBe('✓')
    expect(glyph({ title: 'x', state: 'killed' })).toBe('✗')
    expect(glyph({ title: 'x', state: 'failed' })).toBe('✗')
    const gate = { id: 't1', state: 'running', gpu: false, purpose: 'gate', status: null, passed: null, failed: null, at: iso(0), position: null, retry: null }
    expect(glyph({ title: 'x', state: 'done', test: gate })).toBe('◆')
  })

  test('blocked and asking blink red', async () => {
    const blocked = circleOf(agent({ title: 'x', state: 'blocked' }))
    expect(blocked).toEqual(expect.objectContaining({ glyph: '●!', color: 'error', blink: true }))
    const asking = circleOf(agent({ title: 'x', state: 'blocked', ask: { id: 3, question: 'Which?', choices: ['A'], at: iso(0) } }))
    expect(asking.blink).toBe(true)
  })

  test('ctx % or a dash', async () => {
    expect(ctxText(agent({ title: 'x', usage: { context_pct: 41.6 } }))).toBe('42%')
    expect(ctxText(agent({ title: 'x', usage: null }))).toBe('—')
  })
})

describe('repo matching', () => {
  test('owner/name from https and ssh remotes', async () => {
    expect(repoSlug('https://github.com/acme/app.git')).toBe('acme/app')
    expect(repoSlug('https://github.com/acme/app')).toBe('acme/app')
    expect(repoSlug('git@github.com:acme/app.git')).toBe('acme/app')
    expect(repoSlug('ssh://git@github.com/acme/app.git')).toBe('acme/app')
    expect(repoSlug('https://user@github.com/acme/my.app/')).toBe('acme/my.app')
    expect(repoSlug('acme/app')).toBe('acme/app')
    expect(repoSlug('/home/me/app')).toBe(null)
    expect(repoSlug('C:\\src\\app')).toBe(null)
    expect(repoSlug('')).toBe(null)
  })

  test('a delegator’s repo against this session', async () => {
    expect(repoMatches('acme/app', HERE)).toBe(true)
    expect(repoMatches('Acme/App', HERE)).toBe(true)
    expect(repoMatches('https://github.com/acme/app.git', HERE)).toBe(true)
    expect(repoMatches('acme/other', HERE)).toBe(false)
    expect(repoMatches('/home/me/app/', HERE)).toBe(true)
    expect(repoMatches('/home/me/elsewhere', HERE)).toBe(false)
    expect(repoMatches(null, HERE)).toBe(false)
    expect(repoMatches('acme/app', { slug: null, root: null })).toBe(false)
  })
})

describe('collapse to fit', () => {
  const agents = [agent({ title: 'Scenes: vaporwave sky' }), agent({ title: 'Fix: gate', vendor: 'codex', model: 'gpt-6-luna' })]
  const model = (columns: number) => bandModel(board(agents), HERE, { now: NOW, columns })!

  test('full while every cell fits, else circle plus initials, else +N', async () => {
    const wide = model(200)
    expect(wide.mode).toBe('full')
    const need = brandWidth(true) + wide.cells.reduce((w, c, i) => w + (i ? 2 : 0) + cellSize(c, 'full'), 0)
    expect(model(need).mode).toBe('full')
    expect(model(need - 1).mode).toBe('short')
    const tiny = model(14) // `H` (1), gap (2), `1: ● cv` (7), gap (2), `+1` (2)
    expect(tiny.mode).toBe('short')
    expect(tiny.cells.length).toBe(1)
    expect(tiny.more).toBe(1)
    expect(model(13).cells.length).toBe(0)
    expect(fit([], 0)).toEqual({ mode: 'full', shown: 0 })
    expect(BRAND_TEXT).toBe('H')
  })

  test('dashboard link href: prefers tailnet URL from board, falls back to loopback, strips query/token', async () => {
    expect(dashboardHref('https://box.tail1.ts.net')).toBe('https://box.tail1.ts.net')
    expect(dashboardHref('https://box.tail1.ts.net:8443/?k=SECRET#frag')).toBe('https://box.tail1.ts.net:8443')
    expect(dashboardHref(null)).toBe('http://127.0.0.1:47800')
    expect(dashboardHref(undefined, 'http://127.0.0.1:47801')).toBe('http://127.0.0.1:47801')
    expect(dashboardHref('not-a-url', 'http://127.0.0.1:47802/?k=SECRET')).toBe('http://127.0.0.1:47802')
    const tailnet = bandModel(board(agents, [delegator()], { dashboard_url: 'https://box.tail1.ts.net' }), HERE, { now: NOW, columns: 200 })!
    expect(tailnet.href).toBe('https://box.tail1.ts.net')
    const local = bandModel(board(agents), HERE, { now: NOW, columns: 200, fallbackUrl: 'http://127.0.0.1:47801' })!
    expect(local.href).toBe('http://127.0.0.1:47801')
  })

  test('SSH detection requires either SSH marker', async () => {
    expect(isSshSession({})).toBe(false)
    expect(isSshSession({ SSH_CONNECTION: 'client server' })).toBe(true)
    expect(isSshSession({ SSH_TTY: '/dev/pts/1' })).toBe(true)
  })

  test('no delegator for this repo: no band; several: one tab each', async () => {
    expect(bandModel(board(agents, [delegator({ repo: 'acme/other' })]), HERE, { now: NOW, columns: 200 })).toBe(null)
    const two = bandModel(board(agents, [delegator(), delegator({ id: 'd_222222' })]), HERE, { now: NOW, columns: 200, tab: 'd_222222' })!
    expect(two.tabs.map(t => t.id)).toEqual(['d_111111', 'd_222222'])
    expect(two.tab).toBe('d_222222')
    expect(two.cells).toEqual([])
  })
})

describe('toasts', () => {
  test('an ask, a block, a report and a failed gate, each once', async () => {
    const ask = agent({ title: 'Scenes: vaporwave', state: 'blocked', ask: { id: 7, question: 'Which palette?', choices: [], at: iso(0) } })
    const stuck = agent({ title: 'Fix: gate', state: 'blocked', headline: 'Stuck: permission prompt' })
    const done = agent({ title: 'Docs: readme', state: 'done', report: 'Rewrote the README' })
    const failed = agent({
      title: 'Speed: cache', state: 'done',
      test: { id: 't9', state: 'done', gpu: false, purpose: 'gate', status: 'fail', passed: 3, failed: 1, at: iso(0), position: null, retry: null },
    })
    const now = alertsOf(board([ask, stuck, done, failed]), new Set(['d_111111']), NOW)
    expect(now.map(a => a.text)).toEqual([
      'claude·vaporwave asks: Which palette?',
      'claude·gate is stuck: Stuck: permission prompt',
      'claude·readme reported: Rewrote the README',
      'claude·cache: merge gate failed (3/4)',
    ])
    expect(newAlerts(now.map(a => a.key), now)).toEqual([])
    expect(newAlerts([], now).length).toBe(4)
    expect(alertsOf(board([ask]), new Set(['d_other']), NOW)).toEqual([])
  })

  test('a [stuck] cause, once per cause; a new cause toasts again', async () => {
    const cause = (c: string, text: string) => ({ cause: c, text, since: iso(600e3) })
    const queued = cause('gate queued', 'claude_opus-5-5_x stuck: gate queued for 61 min; gate job t_1 has not started')
    const gate = agent({ title: 'Speed: cache', state: 'done', stuck: JSON.stringify([queued]) })
    const first = alertsOf(board([gate]), new Set(['d_111111']), NOW)
    expect(first.map(a => a.text)).toEqual(['claude·cache stuck: gate queued for 61 min; gate job t_1 has not started'])
    expect(newAlerts(first.map(a => a.key), alertsOf(board([gate]), new Set(['d_111111']), NOW))).toEqual([])
    const running = cause('gate running', 'claude_opus-5-5_x stuck: gate running past its 30 min timeout for 45 min; `hauptling test get t_1`')
    const later = alertsOf(board([{ ...gate, stuck: JSON.stringify([running]) }]), new Set(['d_111111']), NOW)
    expect(newAlerts(first.map(a => a.key), later).map(a => a.text)).toEqual(['claude·cache stuck: gate running past its 30 min timeout for 45 min; `hauptling test get t_1`'])
    expect(alertsOf(board([{ ...gate, stuck: 'not json' }]), new Set(['d_111111']), NOW)).toEqual([])
  })
})

describe('wire formats', () => {
  test('server-sent events split across pieces', async () => {
    const parse = sseParser()
    expect(parse('retry: 2000\n\nevent: viewer\ndata: {"id"')).toEqual([])
    expect(parse(':"v1"}\n\n: ping\n\nevent: frame\r\ndata: a\r\ndata: b\r\n\r\n')).toEqual([
      { event: 'viewer', data: '{"id":"v1"}' },
      { event: 'frame', data: 'a\nb' },
    ])
  })

  test('the sign-in link', async () => {
    expect(parseSignIn('http://127.0.0.1:47800/?k=abc123_-x\n')).toEqual({ origin: 'http://127.0.0.1:47800', token: 'abc123_-x' })
    expect(parseSignIn('https://box.tail1.ts.net/?k=abc\non this machine: http://127.0.0.1:47801/?k=abc\n')).toEqual({ origin: 'http://127.0.0.1:47801', token: 'abc' })
    expect(parseSignIn('Error: broker not running')).toBe(null)
  })
})

describe('host lines (PRD "Where it shows")', () => {
  const stats = { cpu: 42.4, gpu: 88, mem: 61, vram: 75, temp: 71 }
  test('one line per host: name, role, CPU, GPU, Mem, VRAM and the hottest temperature', async () => {
    expect(hostLine({ name: 'desktop', role: 'local', online: true, stats })).toBe('desktop · local · CPU 42% · GPU 88% · Mem 61% · VRAM 75% · 71 °C')
  })
  test('a missing reading is a dash, and no temperature is left out, not zero', async () => {
    expect(hostLine({ name: 'old', role: 'agents', stats: { cpu: 3, gpu: null, mem: 4, vram: null, temp: null } })).toBe('old · agents · CPU 3% · GPU – · Mem 4% · VRAM –')
    expect(hostLine({ name: 'old', role: null, online: true, stats: null })).toBe('old · – · CPU – · GPU – · Mem – · VRAM –')
  })
  test('offline, revoked and paused hosts say so instead of showing stale numbers', async () => {
    expect(hostLine({ name: 'a', online: false, stats })).toBe('a · offline')
    expect(hostLine({ name: 'a', revoked: true, online: false })).toBe('a · revoked')
    expect(hostLine({ name: 'a', role: 'off', online: true, stats })).toBe('a · paused')
    expect(hostLine({ name: 'a', paused: true, online: true, stats })).toBe('a · paused')
  })
  test('the list is empty until a satellite has joined; then the hub comes first', async () => {
    expect(hostLines(board([]))).toEqual([])
    const b = board([], [delegator()], { hosts: [{ name: 'hub', role: 'local', online: true, stats }, { name: 'desktop', role: 'agents', online: true, stats }] })
    expect(hostLines(b).map(l => l.split(' · ')[0])).toEqual(['hub', 'desktop'])
    expect(hostLines(b)[0]).toBe('hub · local · CPU 42% · GPU 88% · Mem 61% · VRAM 75% · 71 °C')
    expect(hostLines(board([], [delegator()], { hosts: [{ name: 'hub', online: true, stats: null }] }))[0]).toBe('hub · – · CPU – · GPU – · Mem – · VRAM –')
  })
  const agents = [agent({ title: 'x' })]
  test('the band carries one line per host, from the board', async () => {
    const hosts = [{ name: 'hub', role: 'agents', online: true, stats }, { name: 'desktop', role: 'local', online: true, stats }]
    expect(bandModel(board(agents, [delegator()], { hosts }), HERE, { now: NOW, columns: 200 })!.hosts).toEqual(hostLines(board([], [delegator()], { hosts })))
    expect(bandModel(board(agents), HERE, { now: NOW, columns: 200 })!.hosts).toEqual([])
  })
})
