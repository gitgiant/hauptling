#!/usr/bin/env node
// Serves web/dashboard with fake data, for looking at layout changes without a broker.
//   node scripts/dash-preview.mjs                 → http://127.0.0.1:8411/ (Ctrl-C to stop)
//   node scripts/dash-preview.mjs --shots DIR     → screenshots of every view at several sizes, then exits.
//     --only usage-1366x768                       → just that one;  --hosts → with satellites (PRD "Part 3").
// Screenshots use headless Edge or Chromium: $BROWSER, else msedge.exe (WSL) or chromium on PATH.
// Each page shows a size label at the bottom left, red if anything sticks out past the right edge.
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WEB = fileURLToPath(new URL('../web/dashboard/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const ago = (min) => new Date(Date.now() - min * 60e3).toISOString();
const STATES = ['working', 'blocked', 'working', 'done', 'waiting', 'working', 'queued', 'exited'];
const TITLES = ['Dashboard: resizable panes, hideable header, any aspect ratio', 'Fix the egress proxy race when two workers start at once',
  'GPU queue: pause --now requeues the running job', 'Per-vendor usage chips in the header', 'Port the mailbox to hauptling mail',
  'CodeGraph index cache across clones', 'Retry flaky CI on the GPU runner once', 'API budget: stop new API spawns at the limit'];

function agent(i, delegator, repo) {
  const st = STATES[i % STATES.length];
  return {
    id: `claude_opus-5-5_${(0xe9583 + i * 7919).toString(16).slice(0, 5)}`, vendor: ['claude', 'codex', 'agy'][i % 3], model: ['claude-opus-5-5', 'gpt-5.5-codex', 'gemini-3.8-flash'][i % 3],
    state: st, ended: false, is: {}, title: TITLES[i % TITLES.length], headline: i % 2 ? `Step ${i}: ${TITLES[(i + 3) % TITLES.length].toLowerCase()}` : null,
    repo, delegator, branch: `hl/agent_${i}`, base: 'main', slot: `hl-w${(i % 3) + 1}`, created_at: ago(5 + i * 17), updated_at: ago(i),
    pr_url: i % 2 ? `https://github.com/example/${repo.split('/').pop()}/pull/${40 + i}` : null, pr_number: 40 + i,
    test: i % 4 === 0 ? { id: `t${i}`, status: i % 8 ? 'pass' : 'fail', passed: 54, failed: i % 8 ? 0 : 2, purpose: 'gate', at: ago(3) } : null,
    usage: { context_pct: 20 + i * 9, cost_usd: 0.4 + i * 1.3, tokens_in: 120e3 * (i + 1), tokens_out: 9e3 * (i + 1) },
    ask: st === 'blocked' ? { id: 1, question: 'Store the split per orientation or once for both?', choices: ['Per orientation', 'Once'] } : null,
    report: st === 'done' ? 'Splitters, hideable header and stacked layout; 54 tests pass.' : null,
  };
}
const agents = [
  ...[0, 1, 2, 3, 4].map(i => agent(i, 'claude_opus-5-5_d72c0', '/home/me/hauptling')),
  ...[5, 6, 7].map(i => agent(i, 'codex_gpt-5_a11b2', 'example/nullpunkt')),
  ...[8, 9].map(i => ({ ...agent(i, 'claude_opus-5-5_d72c0', '/home/me/hauptling'), state: 'merged', ended: true })),
];
Object.assign(agents[2], { state: 'spawning', headline: 'Starting its container', test: null, pr_url: null, step: 'building worker image', step_at: ago(0.7) });
const places = {};
for (const a of agents.filter(a => a.state === 'queued')) a.queue = places[a.delegator] = (places[a.delegator] || 0) + 1;
const wave = (n, f) => Array.from({ length: n }, (_, i) => Math.round(f(i)));
const delegators = [
  { id: agents[0].delegator, repo: agents[0].repo, cli: 'claude', created_at: ago(90), handoff_waiting: false, auto_max_agents: false, max_agents: 6, effective_max_agents: 6 },
  { id: agents[5].delegator, repo: agents[5].repo, created_at: ago(150), handoff_waiting: false, auto_max_agents: false, max_agents: 6, effective_max_agents: 6 },
  { id: 'd_f1c20a', repo: 'example/docs', cli: 'codex', created_at: ago(120), handoff_waiting: true },
];
// A goal (PRD "Software Factory" part 4): a running one with its task agents, and one that ended.
const goalTasks = [
  ['schema', [], 'merged', 'claude', 'old', { kind: 'merged', since: ago(28) }, { pr: 'https://github.com/example/shop/pull/7', prNumber: 7, testRounds: 1 }],
  ['api', ['schema'], 'working', 'agy', 'old', { kind: 'tests', progress: { done: 5, total: 8 }, since: ago(3) }, { pr: 'https://github.com/example/shop/pull/8', prNumber: 8, testRounds: 2 }],
  ['ui', ['api'], 'waiting', 'codex', 'gpu-box', { kind: 'dep', since: ago(12), detail: 'waiting on api' }, {}],
  ['docs', [], 'killed', 'claude', 'old', { kind: 'failed', label: 'killed', since: ago(15) }, { retries: 1 }],
];
goalTasks.forEach(([task, , st, vendor], i) => agents.push({ ...agent(10 + i, 'g_4b1c2e', 'example/shop'), vendor, state: st, ended: st === 'merged', title: `Task ${task}` }));
agents.unshift({ ...agent(14, 'improve', '/home/me/hauptling'), title: 'Improve: show approved workers on the board', state: 'working', headline: 'Inspecting dashboard group rendering' });
delegators.push({ id: 'improve', repo: 'Improve', kind: 'improve', session: null });
const goalTask = ([task, dependsOn, st, vendor, host, activity, extra], i) => ({
  task, agent: agents[10 + i].id, state: st, dependsOn, covers: [`R${i + 1}`],
  vendor, host, activity, pr: extra.pr ?? null, ...(extra.prNumber ? { prNumber: extra.prNumber } : {}),
  status: st === 'working' ? 'writing the handlers' : null, retries: extra.retries || 0,
  ...(extra.testRounds ? { testRounds: extra.testRounds } : {}),
  spent: { usd: 0.31 + i * 0.4, tokens: 90e3 * (i + 1), estimated: i % 2 === 1 },
  is: { merged: st === 'merged' },
});
const goalReqs = [1, 2, 3, 4].map(i => ({ id: `R${i}`, text: ['Orders persist', 'The API lists orders', 'The UI shows them', 'Docs explain it'][i - 1] }));
const goalsData = [
  { id: 'g_4b1c2e', title: 'Order history', repo: 'example/shop', state: 'running', paused: 0, merged: 1, tasks: goalTasks.map(goalTask), amendments: 1, amend_limit: 3, retries: { docs: 1 },
    blocks: [{ kind: 'retries', text: 'task docs was lost twice; raise --retries or retry it yourself', agent: agents[13].id }], budget: { unit: 'usd', used: 3.9, cap: 5, pct: 78, warn: false, over: false },
    spent: { usd: 3.9, tokens: 1.2e6 }, byRole: { impl: { usd: 2.4, tokens: 8e5, n: 4 }, plan: { usd: 1.1, tokens: 3e5, n: 1 }, review: { usd: 0.4, tokens: 1e5, n: 1 } },
    planner: { id: 'claude_opus-5-5_p1', state: 'parked', model: 'opus-5-5', warmMinutes: 32 }, requirements: goalReqs, verdict: null, final: null, spec: '# Order history\n\nCustomers see their past orders.', created_at: ago(80) },
  { id: 'g_77aa01', title: 'Coupon codes', repo: 'example/shop', state: 'done', paused: 0, merged: 2, tasks: goalTasks.slice(0, 2).map(goalTask).map(t => ({ ...t, state: 'merged', activity: { kind: 'merged', since: ago(1380) }, is: { merged: true } })), amendments: 0, amend_limit: 3, retries: {},
    blocks: [], budget: null, spent: { usd: 2.1, tokens: 7e5 }, byRole: { impl: { usd: 1.5, tokens: 5e5, n: 2 }, plan: { usd: 0.6, tokens: 2e5, n: 1 } }, planner: null,
    requirements: goalReqs.slice(0, 2), verdict: goalReqs.slice(0, 2).map(r => ({ id: r.id, met: true, reason: '' })), final: { stage: 'done' }, spec: '# Coupon codes', created_at: ago(1500), done_at: ago(1380) },
];
delegators.push({ id: 'g_4b1c2e', repo: 'example/shop', cli: null, kind: 'goal', created_at: ago(80), handoff_waiting: false });
// An interactive plan showing every task-graph activity, review state, vendor+host chip, PR link, and blocking vs plain edge.
const planReviewers = [
  { id: 'codex_gpt-5.5_r1a2b', vendor: 'codex', model: 'gpt-5.5-codex', role: 'review', state: 'closed', ended: true, depends_on: agents[8].id, title: 'Review: schema', headline: 'Approved round 1' },
  { id: 'codex_gpt-5.5_r2c3d', vendor: 'codex', model: 'gpt-5.5-codex', role: 'review', state: 'working', ended: false, depends_on: agents[0].id, title: 'Review: api', headline: `Reviewing ${agents[0].id}` },
  { id: 'agy_gemini-3.8-flash_r4g5h', vendor: 'agy', model: 'gemini-3.8-flash', role: 'review', state: 'parked', ended: false, depends_on: agents[1].id, title: 'Review: worker', headline: 'Changes requested (round 1)' },
].map((r, i) => ({ ...agent(20 + i, agents[0].delegator, agents[0].repo), ...r, shown: r.state, is: { ended: r.ended, live: !r.ended } }));
agents.push(...planReviewers);
// Terminal cards have no broker session; label their visible state for the empty-session message.
for (const a of agents) a.shown ??= a.state;
const plansData = [{
  plan: 'p_preview1', title: 'Task graph activity & review states', state: 'active', delegator: agents[0].delegator, merged: 2, ended_at: null,
  tasks: [
    { task: 'schema', agent: agents[8].id, state: 'merged', dependsOn: [], vendor: 'claude', host: 'old',
      pr: 'https://github.com/example/hauptling/pull/48', prNumber: 48, spent: { usd: 0.42, tokens: 120e3 }, testRounds: 1, is: { merged: true },
      activity: { kind: 'merged', since: ago(40) },
      review: { reviewer: planReviewers[0].id, round: 1, state: 'approved', verdict: 'approve', summary: 'Clean migration and indexes.' } },
    { task: 'seed', agent: agents[9].id, state: 'merged', dependsOn: [], vendor: 'agy', host: 'old',
      pr: 'https://github.com/example/hauptling/pull/49', prNumber: 49, spent: { usd: 0.18, tokens: 45e3, estimated: true }, is: { merged: true },
      activity: { kind: 'merged', since: ago(35) } },
    { task: 'api', agent: agents[0].id, state: 'done', dependsOn: ['schema'], vendor: 'agy', host: 'old',
      pr: 'https://github.com/example/hauptling/pull/50', prNumber: 50, spent: { usd: 0.31, tokens: 95e3, estimated: true }, retries: 1, testRounds: 2, is: {},
      activity: { kind: 'review', round: 2, verdict: null, since: ago(4), detail: 'reviewing' },
      review: { reviewer: planReviewers[1].id, round: 2, state: 'reviewing', verdict: null } },
    { task: 'gate-job', agent: agents[3].id, state: 'done', dependsOn: ['schema'], vendor: 'codex', host: 'old',
      pr: 'https://github.com/example/hauptling/pull/51', prNumber: 51, spent: { usd: 0.55, tokens: 160e3 }, testRounds: 3, is: {},
      activity: { kind: 'gate', progress: { done: 3, total: 7 }, since: ago(6), detail: 'test/core.test.mjs' } },
    { task: 'quota-wait', agent: agents[6].id, state: 'queued', dependsOn: ['seed'], vendor: 'agy', host: 'old',
      spent: { usd: 0.12, tokens: 30e3, estimated: true }, is: {},
      activity: { kind: 'quota', resets_at: ago(-238), since: ago(9), detail: 'waiting for agy Gemini 5h reset' } },
    { task: 'worker', agent: agents[1].id, state: 'working', dependsOn: [], vendor: 'claude', host: 'gpu-box',
      pr: 'https://github.com/example/hauptling/pull/52', prNumber: 52, spent: { usd: 0.89, tokens: 240e3 }, testRounds: 1, is: {},
      activity: { kind: 'review', round: 1, verdict: 'changes', since: ago(7), detail: 'Handle retry timeout when queue is full.' },
      review: { reviewer: planReviewers[2].id, round: 1, state: 'changes', verdict: 'changes', summary: 'Handle retry timeout when queue is full.' } },
    { task: 'ingest', agent: agents[2].id, state: 'working', dependsOn: ['seed'], vendor: 'codex', host: 'old',
      spent: { usd: 0.24, tokens: 70e3 }, is: {},
      activity: { kind: 'building', since: ago(11) } },
    { task: 'landing', agent: agents[5].id, state: 'done', dependsOn: ['seed'], vendor: 'claude', host: 'old',
      pr: 'https://github.com/example/hauptling/pull/53', prNumber: 53, spent: { usd: 0.44, tokens: 115e3 }, is: {},
      activity: { kind: 'merging', since: ago(1) } },
    { task: 'blocked-ui', agent: agents[7].id, state: 'blocked', dependsOn: ['api', 'gate-job'], vendor: 'agy', host: 'old',
      spent: { usd: 0.08, tokens: 22e3, estimated: true }, is: {},
      activity: { kind: 'blocked', label: 'stuck', since: ago(14), detail: 'idle 14m waiting for prompt' } },
    { task: 'deploy', agent: agents[4].id, state: 'waiting', dependsOn: ['api', 'gate-job'], vendor: 'claude', host: 'old',
      is: {},
      activity: { kind: 'dep', since: ago(18), detail: 'waiting on api, gate-job' } },
  ],
}];
const board = { agents, delegators, goals: goalsData, plans: plansData, blocked: 1, gpu: { available: true, paused: false, freeMB: 6210, running: [{ id: 'g12', agent: agents[0].id }], queued: [{ id: 'g13', waiting_since: ago(1) }] } };
const host = { name: 'preview-host-with-a-long-name', cpu: 37, mem: 61, gpu: 88, every_s: 5, hist: { cpu: wave(120, i => 30 + 20 * Math.sin(i / 9)), mem: wave(120, i => 55 + i / 20), gpu: wave(120, i => (i % 40 < 25 ? 90 : 5)) } };
const vendor = (v, l5, lw, extra = {}) => ({ vendor: v, key: null, limits: [{ window: '5h', used_pct: l5, resets_at: ago(-90), at: ago(3) }, { window: '7d', used_pct: lw, resets_at: ago(-3000), at: ago(3) }],
  slots: ['hl-w1', 'hl-w2', 'hl-w3'].map((s, i) => ({ slot: s, signed_in: i < 3, busy: i === 0 ? agents[0].id : null, login: `${v} login` })), ...extra });
// agy's two quota pools, 5h and week each.
const agyLimits = [['5h', 12], ['week', 8], ['3p-5h', 95], ['3p-week', 55]].map(([window, used_pct]) => ({ window, used_pct, resets_at: ago(window.endsWith('5h') ? -90 : -3000), at: ago(3) }));
const row = (key, n) => ({ key, agents: n, cost_usd: n * 2.37, unknown: 0, estimated: 0, tokens_in: n * 310e3, tokens_out: n * 21e3 });
const usage = {
  vendors: [vendor('claude', 42, 71, { key: 'sk-…a1', budget: { usd: 100, spent: 38.2, stop_at: 95, until: ago(-20 * 1440) } }), vendor('codex', 93, 40, { enabled: false }), vendor('agy', 12, 8, { limits: agyLimits, refresh: { status: 'failed', note: 'timed out after 45 s', at: ago(1) } })],
  messages: { days: 7, kinds: [{ kind: 'brief', n: 12, median: 1450, p90: 3900 }, { kind: 'report', n: 30, median: 180, p90: 290 }, { kind: 'mail', n: 44, median: 96, p90: 240 }], models: [{ vendor: 'claude', model: 'claude-opus-5-5', n: 9, median: 1210 }, { vendor: 'codex', model: 'gpt-5.5-codex', n: 14, median: 640 }] },
  spend: { total: row('total', 31), byVendor: [row('claude', 22), row('codex', 9)], byRepo: [row('/home/me/hauptling', 25), row('example/nullpunkt', 6)], byDay: [0, 1, 2, 3].map(d => row(ago(d * 1440).slice(0, 10), 8 - d)) },
};
const tables = ['agents', 'events', 'tests', 'gpu_jobs', 'mail', 'usage', 'keys'].map((name, i) => ({ name, rows: (i + 1) * 37 }));
const screen = { text: Array.from({ length: 40 }, (_, i) => `✓ step ${i}: ${TITLES[i % TITLES.length]}`).join('\n') };

// The fake data goes into the page itself (stub EventSource and fetch that answer in microtasks), so it is
// rendered before the load event: headless --screenshot fires then, and --virtual-time-budget hangs on WSL Edge.
// --hosts: two satellites (one offline), host chips, the Hosts panel and one window read on a satellite.
if (process.argv.includes('--hosts')) {
  board.hosts = [{ name: 'hub', online: true, lost: false }, { name: 'gpu-box', online: true, lost: false }, { name: 'laptop', online: false, lost: false }];
  board.agents.forEach((a, i) => { a.host = ['hub', 'gpu-box', 'laptop'][i % 3]; });
  for (const a of board.agents.filter(x => x.host === 'laptop' && !x.ended)) { a.host_state = 'offline'; a.headline = 'Host offline: laptop'; }
  usage.vendors[0].limits[0] = { window: '5h', used_pct: 64, resets_at: ago(-40), at: ago(2), host: 'gpu-box' };
  usage.hosts = [
    { name: 'gpu-box', online: true, revoked: false, lost: false, lastSeen: ago(0.3), vendors: { claude: ['hl-w1', 'hl-w2'], codex: ['hl-w1'] }, free: { claude: 1, codex: 1 }, gpu: true, maxWorkers: 6, workers: 3, pendingCommands: 0, revoke: 'hauptling satellite revoke gpu-box' },
    { name: 'laptop', online: false, revoked: false, lost: false, lastSeen: ago(25), vendors: { claude: ['hl-w1'] }, free: { claude: 0 }, gpu: false, maxWorkers: 2, workers: 1, pendingCommands: 2, revoke: 'hauptling satellite revoke laptop' },
  ];
}
const FAKE = { board, host, usage, tables, screen,
  history: agents.map(a => ({ ...a, state: 'merged', report: 'Merged after review.' })),
  table: { offset: 0, total: 3, columns: ['agent_id_with_a_long_name', 'state', 'repo', 'title', 'updated_at', 'report'], rows: agents.slice(0, 3).map(a => [a.id, a.state, a.repo, a.title, a.updated_at, a.report || '']) } };
const STUB = `<script>
if (new URLSearchParams(location.search).get('theme') === 'light') localStorage.setItem('hl-theme', 'light');
const FAKE = ${JSON.stringify(FAKE).replace(/</g, '\\u003c')};
window.EventSource = class {
  constructor(url) {
    this.l = {};
    if (url !== '/dash/stream') return;
    queueMicrotask(() => { this.onopen?.(); for (const k of ['board', 'host']) for (const f of this.l[k] || []) f({ data: JSON.stringify(FAKE[k]) }); });
  }
  addEventListener(k, f) { (this.l[k] ||= []).push(f); }
  close() {}
};
function route(u) {
  const p = u.pathname;
  if (p === '/dash/board') return FAKE.board;
  if (p === '/dash/usage') return FAKE.usage;
  if (p === '/dash/history') return FAKE.history;
  if (p === '/dash/db/tables') return FAKE.tables;
  if (p === '/dash/db/table') return { name: u.searchParams.get('name'), ...FAKE.table };
  const m = /^\\/dash\\/agent\\/[\\w.-]+\\/(screen|diff|events)$/.exec(p);
  if (m) return m[1] === 'screen' ? FAKE.screen : m[1] === 'diff' ? { stat: '', patch: '' } : { events: [] };
  return null;
}
window.fetch = async (url) => {
  const d = route(new URL(url, location.href));
  return { ok: d != null, statusText: 'not in the preview', json: async () => d ?? { error: 'not in the preview' } };
};
addEventListener('DOMContentLoaded', () => {
  const view = new URLSearchParams(location.search).get('preview');
  if (view === 'plans' || view === 'goals') {
    setTimeout(() => {
      const group = document.querySelector('.group[data-key^="g_4b1c2e|"]');
      group?.querySelector('.gtoggle')?.click();
      const board = document.getElementById('view-board');
      board?.classList.remove('phone-detail'); board?.removeAttribute('hidden');
      document.getElementById('view-history')?.setAttribute('hidden', '');
      const panels = [...document.querySelectorAll(view === 'plans' ? '.plan-panel' : '.goal-panel')];
      panels.forEach((panel) => { panel.open = true; });
      panels[0]?.scrollIntoView({ block: 'start' });
    }, 150);
  }
  if (new URLSearchParams(location.search).get('preview') === 'db') {
    const q = new URLSearchParams(location.search);
    history.replaceState({}, '', location.pathname + location.search + '#db');
    document.getElementById('view-db')?.removeAttribute('hidden');
    document.getElementById('view-board')?.setAttribute('hidden', '');
    document.getElementById('view-history')?.setAttribute('hidden', '');
    const tablesEl = document.getElementById('db-tables');
    for (const t of FAKE.tables) {
      const b = document.createElement('button'); b.textContent = t.name + ' ' + t.rows; tablesEl?.append(b);
    }
    const table = document.createElement('table'); table.className = 'grid';
    table.innerHTML = '<thead><tr>' + FAKE.table.columns.map(c => '<th>' + c + '</th>').join('') + '</tr></thead><tbody>' + FAKE.table.rows.map(r => '<tr>' + r.map(c => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody>';
    document.getElementById('db-grid')?.append(table);
  }
});
// Size label (bottom left): red when the page or a card, pane or header item sticks out on the right.
function probe() {
  const w = innerWidth, sw = document.documentElement.scrollWidth;
  const out = [...document.querySelectorAll('.top > *, .top .more-btn, .split > *, .card, .panel, .usage, .split')].filter(e => { const r = e.getBoundingClientRect(); return r.width && r.right > w + 0.5; });
  const bad = sw > w || out.length;
  const el = document.getElementById('probe') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'probe' }));
  el.textContent = w + '×' + innerHeight + ' · page ' + sw + 'px' + (out.length ? ' · past the right edge: ' + out.slice(0, 3).map(e => e.id ? '#' + e.id : e.className).join(', ') : '');
  el.style.cssText = 'position:fixed;left:4px;bottom:4px;z-index:9;font:11px monospace;padding:1px 4px;color:#fff;background:' + (bad ? '#c00' : '#060');
}
addEventListener('DOMContentLoaded', probe); addEventListener('load', probe); addEventListener('resize', probe);
</script>`;

/** Request handler: serves dashboard static files with the FAKE data stub. Exported for test fixtures. */
export function handler(req, res) {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/' || p.startsWith('/web/')) {
    const f = normalize(join(WEB, p === '/' ? 'index.html' : p.slice(5)));
    if (!f.startsWith(WEB) || !existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[f.slice(f.lastIndexOf('.'))] || 'application/octet-stream' });
    return res.end(p === '/' ? readFileSync(f, 'utf8').replace('<head>', `<head>\n${STUB}`) : readFileSync(f));
  }
  res.writeHead(404); res.end();
}

/** Create the actual preview HTTP server so tests can exercise the same route used by the CLI. */
export function createPreviewServer() {
  return createServer(handler);
}

// A bare command name must be on PATH (execFile does the same lookup); anything with a slash is a path.
function onPath(cmd) {
  if (cmd.includes('/')) return existsSync(cmd);
  return (process.env.PATH || '').split(':').some(dir => dir && existsSync(join(dir, cmd)));
}

const args = process.argv.slice(2);
const shots = args.includes('--shots') ? resolve(args[args.indexOf('--shots') + 1] || 'shots') : null;
const port = shots ? 0 : Number(process.env.PORT || 8411);
const server = createPreviewServer();
server.listen(port, '127.0.0.1', async () => {
  const base = `http://127.0.0.1:${server.address().port}/`;
  if (!shots) { console.log(`Dashboard preview on ${base}`); return; }
  const edge = '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  const browser = process.env.BROWSER || (existsSync(edge) ? edge : 'chromium');
  if (!onPath(browser)) { // a missing binary otherwise fails once per view with ENOENT
    console.error(`dash-preview: browser "${browser}" not found; put chromium on PATH (the worker image does) or set BROWSER`);
    process.exitCode = 1;
    return server.close();
  }
  const win = browser.endsWith('.exe'); // Windows Edge from WSL: paths must be Windows paths
  const winPath = (f) => (win ? execFileSync('wslpath', ['-w', f]).toString().trim() : f);
  mkdirSync(shots, { recursive: true });
  const sizes = [[360, 780], [390, 844], [768, 1024], [1366, 768], [1920, 1080]];
  const themes = ['dark', 'light'];
  const views = { board: '', history: '#history', db: '#db', plans: '#board', goals: '#board', usage: '#usage' };
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
  for (const [w, h] of sizes) {
    for (const [name, hash] of Object.entries(views)) {
      if (only && only !== `${name}-${w}x${h}`) continue;
      for (const theme of themes) {
        const profile = mkdtempSync(join(win ? shots : tmpdir(), '.profile-'));
        const out = join(shots, `${theme === 'dark' ? '' : 'light-'}${name}-${w}x${h}.png`);
        try {
          // Linux Chromium in a container can't start its sandbox (it aborts); the page is our own fake data.
          const sandbox = win ? [] : ['--no-sandbox'];
          await runShot(browser, ['--headless', ...sandbox, '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${winPath(profile)}`, `--window-size=${w},${h}`,
            `--screenshot=${winPath(out)}`, base + `?theme=${theme}` + hash + (name === 'plans' || name === 'goals' || name === 'db' ? '&preview=' + name : '')]);
          console.log(out);
        } catch (e) { console.error(`${theme} ${name} ${w}x${h}: ${e.message}`); }
        finally { rmSync(profile, { recursive: true, force: true }); }
      }
    }
  }
  server.close();
  // Exit now: a browser helper can outlive the browser and keep the event loop (or the server's sockets) open.
  process.exit(process.exitCode ?? 0);
});

// Resolves when the browser process itself exits (not when its stdio closes: Edge's helpers can keep a pipe open
// after the PNG is written). Stdio is ignored, so nothing waits on it; a browser that never exits is killed after 60 s.
function runShot(browser, args) {
  return new Promise((ok, fail) => {
    const child = spawn(browser, args, { stdio: 'ignore' });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60e3);
    child.on('error', (e) => { clearTimeout(timer); fail(e); });
    child.on('exit', (code) => { clearTimeout(timer); (code === 0 ? ok() : fail(new Error(`exit ${code}`))); });
  });
}
