import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createDashboard, dashToken, summarizeSample } from '../src/dashboard.mjs';
import {
  ROLE_PINS, roleLabel, roleClass, pinButtons, pctText, tempText, historyPoints, levelOf, hostGauges, switcherRows,
} from '../web/dashboard/hostmenu.js';

const sample = {
  at: 1000,
  cpu: 42.4,
  mem: 61,
  cpuTempC: null,
  gpu: { util: 88, memUsedMB: 6000, memTotalMB: 8000, vramPct: 75, tempC: 71 },
};

test('summarizeSample: headline numbers, hottest temperature, VRAM from the GPU reading', () => {
  assert.deepEqual(summarizeSample(sample), { at: 1000, cpu: 42.4, mem: 61, gpu: 88, vram: 75, temp: 71 });
  // No GPU: its numbers are null, the CPU temperature is the only one.
  assert.deepEqual(summarizeSample({ at: 5, cpu: 10, mem: 20, cpuTempC: 55, gpu: null }), { at: 5, cpu: 10, mem: 20, gpu: null, vram: null, temp: 55 });
  // A stored row without vramPct computes it from the memory figures.
  assert.equal(summarizeSample({ cpu: 1, mem: 1, gpu: { util: 1, memUsedMB: 1, memTotalMB: 4 } }).vram, 25);
  assert.equal(summarizeSample(null), null, 'an offline host with no sample has no summary');
});

test('roles read as badges: a paused host is `paused`, a missing role is a dash', () => {
  assert.equal(roleLabel('local'), 'local');
  assert.equal(roleLabel('off'), 'paused');
  assert.equal(roleLabel(null), '–');
  assert.equal(roleClass('mixed'), 'role-mixed');
  assert.equal(roleClass(null), 'role-none');
});

test('pin buttons: one per pin, `auto` marked when nothing is pinned', () => {
  assert.deepEqual(ROLE_PINS, ['local', 'agents', 'mixed', 'auto']);
  const none = pinButtons(null);
  assert.deepEqual(none.map(p => p.label), ['Local', 'Agents', 'Mixed', 'Auto']);
  assert.deepEqual(none.filter(p => p.current).map(p => p.pin), ['auto']);
  assert.deepEqual(pinButtons('agents').filter(p => p.current).map(p => p.pin), ['agents']);
});

test('percent and temperature text: missing readings are a dash, not zero', () => {
  assert.equal(pctText(null), '–');
  assert.equal(pctText(41.6), '42%');
  assert.equal(tempText(null), '–');
  assert.equal(tempText(70.2), '70 °C');
  assert.equal(levelOf(null), '');
  assert.equal(levelOf(75), 'warn');
  assert.equal(levelOf(90), 'full');
});

test('sparklines skip missing readings and read the metric from each sample', () => {
  const history = [
    { cpu: 10, mem: 20, gpu: { util: 30, vramPct: 40 } },
    { cpu: null, mem: 22, gpu: null },
    { cpu: 12, mem: 24, gpu: { util: null, vramPct: 44 } },
  ];
  assert.deepEqual(historyPoints(history, 'cpu'), [10, 12]);
  assert.deepEqual(historyPoints(history, 'mem'), [20, 22, 24]);
  assert.deepEqual(historyPoints(history, 'gpu'), [30]);
  assert.deepEqual(historyPoints(history, 'vram'), [40, 44]);
  assert.deepEqual(historyPoints(undefined, 'cpu'), []);
});

test('host gauges: the hottest temperature is a plain text gauge with no bar', () => {
  const g = hostGauges(summarizeSample(sample));
  assert.deepEqual(g.map(x => x.label), ['CPU', 'Memory', 'GPU', 'VRAM', 'Hottest']);
  assert.equal(g[0].text, '42%');
  assert.equal(g[0].level, '');
  assert.equal(g[4].pct, null);
  assert.equal(g[4].text, '71 °C');
  // An offline host has no summary: every gauge is empty, none is a fake zero.
  assert.ok(hostGauges(null).every(x => x.pct == null));
});

test('switcher rows: each host with its role, summary and history, in the order the reply gives', () => {
  const rows = switcherRows({
    roles: { hub: 'agents', desktop: 'local' },
    hosts: {
      hub: { latest: sample, history: [sample], summary: summarizeSample(sample) },
      desktop: { latest: null, history: [], summary: null },
    },
  });
  assert.deepEqual(rows.map(r => [r.name, r.role]), [['hub', 'agents'], ['desktop', 'local']]);
  assert.equal(rows[0].summary.cpu, 42.4);
  assert.equal(rows[1].summary, null);
  assert.deepEqual(switcherRows({}), []);
});

test('GET /dash/host-stats: each host gets its headline summary, and the reply carries every role', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-hostmenu-'));
  const db = openDb(join(dir, 'hauptling.db'));
  const seen = [];
  const core = {
    publicUrl: 'http://127.0.0.1:47800',
    async call(op, args) {
      seen.push([op, args]);
      if (op === 'host.roles') return [{ name: 'hub', role: 'agents' }, { name: 'desktop', role: 'off' }];
      if (op === 'host.stats') {
        if (args.host) return { host: args.host, res: args.res, latest: sample, history: [sample] };
        return { res: args.res, hosts: { hub: { latest: sample, history: [sample] }, desktop: { latest: null, history: [] } } };
      }
      throw new Error(`unexpected ${op}`);
    },
  };
  const dash = createDashboard({ db, dbPath: '', core, host: {} });
  const tok = dashToken(db);
  const get = async (path) => {
    const res = { code: 0, body: '', writeHead(c) { this.code = c; }, end(b) { this.body += b ?? ''; }, write(b) { this.body += b; } };
    const r = { method: 'GET', url: path, headers: { host: '127.0.0.1:47800', cookie: `hl_dash=${tok}` }, socket: { localAddress: '127.0.0.1' }, on() {}, async *[Symbol.asyncIterator]() {} };
    await dash.handle(r, res, new URL(path, 'http://x'));
    return { code: res.code, json: JSON.parse(res.body) };
  };
  try {
    const all = await get('/dash/host-stats?res=5s&limit=60');
    assert.equal(all.code, 200);
    assert.equal(all.json.hosts.hub.summary.gpu, 88);
    assert.equal(all.json.hosts.desktop.summary, null);
    assert.deepEqual(all.json.roles, { hub: 'agents', desktop: 'off' });
    assert.deepEqual(seen.find(([op]) => op === 'host.stats')[1], { host: null, res: '5s', limit: 60 });

    const one = await get('/dash/host-stats?host=hub&res=1m&limit=1440');
    assert.equal(one.json.summary.vram, 75, 'a single host carries its summary at top level');
    assert.equal(one.json.roles.desktop, 'off');
    assert.equal(one.json.summary.cpu, 42.4);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
