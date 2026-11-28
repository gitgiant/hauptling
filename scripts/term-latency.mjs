#!/usr/bin/env node
/*
 * Key → frame latency of the web terminal (PRD "Typing feels instant"), against a real tmux on a private socket
 * whose every process start costs EXEC_MS (default 250, what one `docker exec` costs on WSL2). It drives the real
 * dashboard handler (SSE stream and the keys POST) and acts like the page: the old page batched keys for 40 ms.
 *
 *   node scripts/term-latency.mjs [--src DIR] [--exec-ms 250] [--old-page]
 *
 * `--src` points at another checkout's root (e.g. `git archive main | tar -x -C /tmp/main`) to measure that code.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const root = resolve(arg('--src', new URL('..', import.meta.url).pathname));
const EXEC_MS = Number(arg('--exec-ms', 250));
const oldPage = process.argv.includes('--old-page');
const imp = (p) => import(pathToFileURL(join(root, p)).href);
const { openDb } = await imp('src/db.mjs');
const { createCore } = await imp('src/core.mjs');
const keyStore = await imp('src/keys.mjs');
const { createDashboard, dashToken } = await imp('src/dashboard.mjs');
const { loadModels } = await imp('src/models.mjs');

const sock = `hl-latency-${process.pid}`;
const tmuxNow = (args) => new Promise((ok, no) => execFile('tmux', ['-L', sock, ...args], (e, out) => (e ? no(e) : ok(out))));
const slowTmux = (args) => new Promise(r => setTimeout(r, EXEC_MS)).then(() => tmuxNow(args));
await tmuxNow(['new-session', '-d', '-s', 'main', '-x', '120', '-y', '30', 'cat']);

const host = {
  async run() { return { stdout: '' }; }, workRoot: '/hl/work',
  async startWorker() {}, async tmuxType() {}, async stopWorker() {}, attachArgv: () => [], async hostGit() { return 'main'; },
  async tmuxCapture() { return ''; },
  tmuxAlive: async () => (await slowTmux(['display-message', '-p', '-t', 'main:', '#{pane_dead}'])).trim() === '0',
  tmuxScreen: () => slowTmux(['capture-pane', '-p', '-e', '-t', 'main:']),
  tmuxHistory: () => slowTmux(['capture-pane', '-p', '-e', '-t', 'main:', '-S', '-500', '-E', '-1']),
  tmuxKeys: (_s, _id, args) => slowTmux(['send-keys', '-t', 'main:', ...args]),
  async tmuxResize() {},
  tmuxControlArgv: () => ['sh', '-c', `sleep ${EXEC_MS / 1000}; exec tmux -L ${sock} -C attach-session -t main -f ignore-size`],
};
const dir = mkdtempSync(join(tmpdir(), 'hl-latency-'));
const db = openDb(join(dir, 'hauptling.db'));
const gh = { gitAuthEnv: async () => ({}), prFind: async () => null, prCreate: async () => ({ url: 'u', number: 1 }), requiredChecks: async () => [], prAutoMerge: async () => {}, prMerge: async () => {}, prView: async () => ({ state: 'OPEN', statusCheckRollup: [] }) };
const core = createCore({ db, host, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(dir, 'none.json')), workerUrl: 'http://w', publicUrl: 'http://127.0.0.1:47800', runnerToken: 'RUN' });
const dash = createDashboard({ db, dbPath: '', core, host });
await core.call('delegator.start', { repo: 'gitgiant/demo' });
const { id } = await core.call('spawn', { brief: 'latency', vendor: 'claude', mode: 'cheapest' });
await new Promise(r => setTimeout(r, 50));
const tok = dashToken(db);

const reqOf = (method, url, body) => ({ method, url, headers: { host: '127.0.0.1:47800', cookie: `hl_dash=${tok}`, 'x-hauptling': '1' }, socket: { localAddress: '127.0.0.1' }, on(ev, fn) { if (ev === 'close') this.close = fn; }, async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body); } });
const post = async (path, body) => { const res = { body: '', writeHead() {}, write(b) { this.body += b; }, end(b) { this.body += b ?? ''; } }; await dash.handle(reqOf('POST', path, body), res, new URL(path, 'http://x')); return res.body; };
const stream = reqOf('GET', `/dash/term/${id}/stream`);
let latest = '';
const sres = { writableLength: 0, writeHead() {}, write(b) { for (const m of String(b).matchAll(/event: frame\ndata: (.*)\n/g)) latest = JSON.parse(m[1]).text; }, end() {} };
await dash.handle(stream, sres, new URL(stream.url, 'http://x'));
await post(`/dash/term/${id}/input`, { on: true });

// The page: the old one queued keys for 40 ms; the new one posts the first key at once and batches while in flight.
let queue = []; let timer = null; let inflight = false;
const flush = () => {
  if (oldPage) { timer = null; } else if (inflight) return;
  if (!queue.length) return;
  const keys = queue; queue = []; inflight = true;
  post(`/dash/term/${id}/keys`, { keys }).finally(() => { inflight = false; if (!oldPage) flush(); });
};
const type = (c) => {
  const p = queue.at(-1);
  if (p) p.v += c; else queue.push({ t: 'lit', v: c });
  if (oldPage) timer ||= setTimeout(flush, 40); else flush();
};
const waitFor = async (text, from) => { while (!latest.includes(text)) { if (Date.now() - from > 10e3) return NaN; await new Promise(r => setTimeout(r, 2)); } return Date.now() - from; };

await waitFor('', Date.now());
await new Promise(r => setTimeout(r, 1500)); // channel open, first frames out
const single = [];
for (let i = 0; i < 8; i++) {
  const mark = `k${i}`;
  const t0 = Date.now();
  for (const c of mark) type(c);
  single.push(await waitFor(mark, t0));
  await new Promise(r => setTimeout(r, 300));
}
const t0 = Date.now();
for (const c of 'burstoftwentykeysabc') { type(c); await new Promise(r => setTimeout(r, 15)); } // a fast burst: a key every 15 ms
// All 20 characters on the screen, in any order (the old page's overlapping requests could reorder them).
const typed = () => (latest.split('k7')[1] || '').split('\n')[0].replace(/\s+$/, ''); // the line so far, after the singles
const seen = async (from) => { while (typed().length < 20) { if (Date.now() - from > 15e3) return NaN; await new Promise(r => setTimeout(r, 2)); } return Date.now() - from; };
const burst = await seen(t0) - 19 * 15;
const inOrder = typed() === 'burstoftwentykeysabc';
const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
console.log(JSON.stringify({ code: root, exec_ms: EXEC_MS, page: oldPage ? 'old (40 ms batch)' : 'new (first key at once)', key_to_frame_ms: { median: med(single), min: Math.min(...single), max: Math.max(...single), all: single }, burst_last_key_to_frame_ms: burst, burst_in_order: inOrder }));
stream.close?.();
await tmuxNow(['kill-server']).catch(() => {});
db.close();
rmSync(dir, { recursive: true, force: true });
process.exit(0);
