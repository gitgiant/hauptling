import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { createHub } from '../src/hub.mjs';
import { createSatellite, joinHub, readSatellite } from '../src/satellite.mjs';
import { createDashboard, dashToken } from '../src/dashboard.mjs';
import { brokerHandler } from '../src/server.mjs';
import { staticSettings } from '../src/settings.mjs';
import { loadModels } from '../src/models.mjs';
import * as keyStore from '../src/keys.mjs';
import {
  createHostStats,
  decodeThrottleReasons,
  parseLlamaStats,
  parseMemInfo,
  parseNvidiaSmi,
  parseTailscalePing,
  parseTailscaleStatus,
  readCpuTemp,
  readDiskFree,
  readGpu,
  readLlm,
  readTailscale,
  RES_1M_MS,
  RES_5M_MS,
  RETENTION_1M_MS,
  RETENTION_5M_MS,
} from '../src/hoststats.mjs';

test('parseNvidiaSmi parses full output, missing/N/A fields, throttle reasons, and no-GPU errors', () => {
  const full = 'NVIDIA GeForce RTX 4090, 73, 18432, 24564, 68, 312.45, 450.00, 2520, 10501, 0x0000000000000044\n';
  const g = parseNvidiaSmi(full);
  assert.deepEqual(g, {
    name: 'NVIDIA GeForce RTX 4090',
    util: 73,
    memUsedMB: 18432,
    memTotalMB: 24564,
    vramPct: 75,
    tempC: 68,
    powerDrawW: 312.5,
    powerLimitW: 450,
    clockGraphicsMHz: 2520,
    clockMemMHz: 10501,
    throttle: 'sw_power_cap, hw_thermal',
  });

  // Missing / unsupported fields (common on laptops and WSL) become null without dropping the GPU.
  const partial = 'NVIDIA RTX 3060 Laptop GPU, 12, 2048, 6144, 51, [N/A], [Not Supported], 1425, N/A, 0x0000000000000001\n';
  const p = parseNvidiaSmi(partial);
  assert.equal(p.name, 'NVIDIA RTX 3060 Laptop GPU');
  assert.equal(p.util, 12);
  assert.equal(p.vramPct, 33);
  assert.equal(p.powerDrawW, null);
  assert.equal(p.powerLimitW, null);
  assert.equal(p.clockMemMHz, null);
  assert.equal(p.throttle, null, '0x1 (gpu_idle) is not a throttle reason');

  // Short line with omitted trailing columns
  const short = 'RTX 4070, 50, 4096, 12288';
  const s = parseNvidiaSmi(short);
  assert.equal(s.name, 'RTX 4070');
  assert.equal(s.vramPct, 33);
  assert.equal(s.tempC, null);
  assert.equal(s.throttle, null);

  // No GPU / errors / empty
  assert.equal(parseNvidiaSmi(''), null);
  assert.equal(parseNvidiaSmi(null), null);
  assert.equal(parseNvidiaSmi('NVIDIA-SMI has failed because it couldn\'t communicate with the NVIDIA driver.'), null);
  assert.equal(parseNvidiaSmi('No devices were found\n'), null);

  assert.equal(decodeThrottleReasons('0x0000000000000000'), null);
  assert.equal(decodeThrottleReasons('[Not Supported]'), null);
  assert.equal(decodeThrottleReasons('0x0000000000000020'), 'sw_thermal');
});

test('parseMemInfo, parseLlamaStats, and Tailscale parsers handle valid and missing data', () => {
  const mi = parseMemInfo('MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\nSwapTotal:       4096000 kB\nSwapFree:        3072000 kB\n');
  assert.equal(mi.memTotalMB, 16000);
  assert.equal(mi.memAvailMB, 8000);
  assert.equal(mi.swapTotalMB, 4000);
  assert.equal(mi.swapFreeMB, 3000);
  assert.equal(parseMemInfo(''), null);

  const llama = parseLlamaStats(
    [
      { id: 0, is_processing: true, timings: { prompt_per_second: 512.34, predicted_per_second: 48.76 } },
      { id: 1, is_processing: false },
    ],
    { model_path: '/models/qwen3-32b-q4_k_m.gguf', total_slots: 2 },
    { endpoint: 'desktop', queueDepth: 1 },
  );
  assert.deepEqual(llama, {
    endpoint: 'desktop',
    model: 'qwen3-32b-q4_k_m.gguf',
    slotsBusy: 1,
    slotsTotal: 2,
    queueDepth: 1,
    promptTps: 512.3,
    genTps: 48.8,
  });
  assert.equal(parseLlamaStats(null, null), null);

  const tsDirect = parseTailscaleStatus({
    Peer: { k1: { HostName: 'shittylappy', DNSName: 'shittylappy.tail.ts.net.', CurAddr: '192.168.1.5:41641', Relay: 'fra' } },
  }, 'shittylappy.tail.ts.net');
  assert.deepEqual(tsDirect, { mode: 'direct', relay: null, rttMs: null });

  const tsRelay = parseTailscaleStatus({
    Peer: { k1: { HostName: 'shittylappy', DNSName: 'shittylappy.tail.ts.net.', CurAddr: '', Relay: 'fra' } },
  }, 'shittylappy');
  assert.deepEqual(tsRelay, { mode: 'relay', relay: 'fra', rttMs: null });

  assert.deepEqual(parseTailscalePing('pong from hub (100.64.0.1) via 192.168.1.5:41641 in 4.2ms\n'), { mode: 'direct', relay: null, rttMs: 4.2 });
  assert.deepEqual(parseTailscalePing('pong from hub (100.64.0.1) via DERP(fra) in 38.7ms\n'), { mode: 'relay', relay: 'fra', rttMs: 38.7 });
  assert.equal(parseTailscalePing('timeout waiting for ping'), null);
});

test('probes never throw on missing tools and respect WSL / Linux / Windows CPU temp rules', async () => {
  // WSL always reports null for CPU temp
  assert.equal(await readCpuTemp({ platform: 'linux', isWsl: () => true }), null);

  // Linux hwmon prefers CPU driver over GPU/NVMe
  const files = {
    '/sys/class/hwmon/hwmon0/name': 'amdgpu\n',
    '/sys/class/hwmon/hwmon0/temp1_input': '85000\n',
    '/sys/class/hwmon/hwmon1/name': 'k10temp\n',
    '/sys/class/hwmon/hwmon1/temp1_input': '61500\n',
    '/sys/class/hwmon/hwmon1/temp2_input': '58000\n',
  };
  const dirs = {
    '/sys/class/hwmon': ['hwmon0', 'hwmon1'],
    '/sys/class/hwmon/hwmon0': ['name', 'temp1_input'],
    '/sys/class/hwmon/hwmon1': ['name', 'temp1_input', 'temp2_input'],
  };
  const temp = await readCpuTemp({
    platform: 'linux',
    isWsl: false,
    readdir: (p) => { if (!dirs[p]) throw new Error('ENOENT'); return dirs[p]; },
    readFile: (p) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; },
  });
  assert.equal(temp, 61.5);

  // Windows WMI tenths-of-Kelvin conversion: (3252 / 10) - 273.15 = 52.05 -> 52.1
  const winTemp = await readCpuTemp({
    platform: 'win32',
    isWsl: false,
    exec: async () => '3252\n',
  });
  assert.equal(winTemp, 52.1);

  // Missing tools / throwing stubs never throw
  assert.equal(await readGpu({ findNvidiaSmi: () => null }), null);
  assert.equal(await readGpu({ findNvidiaSmi: () => 'nvidia-smi', exec: async () => { throw new Error('boom'); } }), null);
  assert.equal(readDiskFree('/nope', { statfs: () => { throw new Error('ENOENT'); } }), null);
  assert.equal(await readLlm({ endpoint: { url: 'http://127.0.0.1:1' }, fetchImpl: async () => { throw new Error('ECONNREFUSED'); } }), null);
  assert.equal(await readTailscale({ target: 'hub', exec: async () => { throw new Error('ENOENT'); } }), null);
});

test('sampler tracks CPU delta, swap, disk, wake gap, uptime reset, and Tailscale cache', async () => {
  const db = openDb(':memory:');
  let now = 1_700_000_000_000;
  let cpuStep = 0;
  let up = 1000;
  let tsCalls = 0;

  const stats = createHostStats({
    db,
    hostName: 'hub',
    clock: () => now,
    wakeGapMs: 60e3,
    tailscaleCacheMs: 30e3,
    readCpus: () => {
      cpuStep++;
      // Step 0 (init): idle 100, user 0 -> total 100
      // Step 1: idle 150, user 50 -> delta idle 50, total 100 -> 50% CPU
      // Step 2: idle 175, user 125 -> delta idle 25, total 100 -> 75% CPU
      const states = [
        [{ times: { user: 0, nice: 0, sys: 0, idle: 100, irq: 0 } }],
        [{ times: { user: 50, nice: 0, sys: 0, idle: 150, irq: 0 } }],
        [{ times: { user: 125, nice: 0, sys: 0, idle: 175, irq: 0 } }],
        [{ times: { user: 150, nice: 0, sys: 0, idle: 250, irq: 0 } }],
      ];
      return states[Math.min(cpuStep - 1, states.length - 1)];
    },
    readMemInfo: () => 'MemTotal: 10240000 kB\nMemAvailable: 2560000 kB\nSwapTotal: 4096000 kB\nSwapFree: 2048000 kB\n',
    readUptime: () => up,
    cpuTempProbe: async () => 55.2,
    gpuProbe: async () => parseNvidiaSmi('RTX 4090, 40, 6144, 24576, 60, 200, 450, 2400, 10000, 0x0'),
    diskDockerPath: () => '/docker',
    diskModelsPath: () => '/models',
    statfs: (p) => (p === '/docker'
      ? { blocks: 1000, bavail: 400, bsize: 2 ** 30 }
      : { blocks: 2000, bavail: 1500, bsize: 2 ** 30 }),
    llmEndpoint: () => ({ name: 'local', url: 'http://127.0.0.1:8080' }),
    llmProbe: async () => ({ endpoint: 'local', model: 'qwen3', slotsBusy: 1, slotsTotal: 4, queueDepth: 0, promptTps: 400, genTps: 50 }),
    tailscaleTarget: () => 'hub',
    tailscaleProbe: async () => { tsCalls++; return { mode: 'direct', relay: null, rttMs: 3.1 }; },
  });

  const s1 = await stats.sample();
  assert.equal(s1.cpu, 50);
  assert.equal(s1.mem, 75);
  assert.deepEqual(s1.swap, { usedMB: 2000, totalMB: 4000, pct: 50 });
  assert.equal(s1.cpuTempC, 55.2);
  assert.equal(s1.gpu.util, 40);
  assert.equal(s1.gpu.vramPct, 25);
  assert.equal(s1.disk.docker.freeGB, 400);
  assert.equal(s1.disk.models.freeGB, 1500);
  assert.equal(s1.llm.slotsBusy, 1);
  assert.equal(s1.lastWakeAt, null);
  assert.equal(tsCalls, 1);

  // 5 s later: normal sample, Tailscale served from cache
  now += 5e3;
  up += 5;
  const s2 = await stats.sample();
  assert.equal(s2.cpu, 75);
  assert.equal(s2.lastWakeAt, null);
  assert.equal(tsCalls, 1, 'tailscale probe is cached for 30 s');

  // 120 s gap (host slept): sets lastWakeAt = now and refreshes Tailscale cache
  now += 120e3;
  up += 120;
  const s3 = await stats.sample();
  assert.equal(s3.lastWakeAt, now);
  assert.equal(tsCalls, 2);

  // Uptime reset (reboot): sets lastWakeAt = now - uptimeSec * 1000
  now += 5e3;
  up = 30;
  const s4 = await stats.sample();
  assert.equal(s4.lastWakeAt, now - 30_000);
});

test('downsampling averages into 1m and 5m SQLite buckets (handling nulls) and prunes expired history', () => {
  const db = openDb(':memory:');
  const base = Math.floor(1_700_000_000_000 / RES_5M_MS) * RES_5M_MS; // aligned to 5-min boundary
  let now = base + 30e3;
  const stats = createHostStats({ db, hostName: 'hub', clock: () => now });

  // Three 5 s samples in the same 1-min bucket; one has null cpuTempC and null gpu
  stats.ingest('desktop', [
    { at: base + 5e3, cpu: 20, mem: 40, cpuTempC: 50, gpu: { name: 'RTX 4090', util: 60, vramPct: 50, tempC: 70, powerDrawW: 300, powerLimitW: 450, clockGraphicsMHz: 2400, clockMemMHz: 10000, throttle: null } },
    { at: base + 10e3, cpu: 40, mem: 60, cpuTempC: null, gpu: null },
    { at: base + 15e3, cpu: 60, mem: 50, cpuTempC: 70, gpu: { name: 'RTX 4090', util: 80, vramPct: 70, tempC: 80, powerDrawW: 350, powerLimitW: 450, clockGraphicsMHz: 2600, clockMemMHz: 10000, throttle: 'sw_power_cap' } },
  ]);

  // Duplicate timestamp is ignored
  const dup = stats.ingest('desktop', { at: base + 15e3, cpu: 99, mem: 99 });
  assert.equal(dup.accepted, 0);

  const h5s = stats.history('desktop', '5s');
  assert.equal(h5s.length, 3);
  assert.equal(stats.latest('desktop').cpu, 60);

  const h1m = stats.history('desktop', '1m');
  assert.equal(h1m.length, 1);
  assert.equal(h1m[0].at, base);
  assert.equal(h1m[0].count, 3);
  assert.equal(h1m[0].cpu, 40, 'mean of 20, 40, 60');
  assert.equal(h1m[0].mem, 50, 'mean of 40, 60, 50');
  assert.equal(h1m[0].cpuTempC, 60, 'mean of non-null 50, 70');
  assert.equal(h1m[0].gpu.util, 70, 'mean of non-null 60, 80');
  assert.equal(h1m[0].gpu.throttle, 'sw_power_cap');

  // Add another sample in the next minute (same 5-min bucket)
  now = base + RES_1M_MS + 10e3;
  stats.ingest('desktop', { at: base + RES_1M_MS + 5e3, cpu: 80, mem: 70, cpuTempC: 60, gpu: null });
  assert.equal(stats.history('desktop', '1m').length, 2);
  const h5m = stats.history('desktop', '5m');
  assert.equal(h5m.length, 1);
  assert.equal(h5m[0].count, 4);
  assert.equal(h5m[0].cpu, 50, 'mean of 20, 40, 60, 80');

  // Invalid resolution throws
  assert.throws(() => stats.history('desktop', '10m'), /Invalid resolution/);

  // Advance past 1 h from all 4 samples: 5 s memory pruned, 1m and 5m still retained
  now = base + 3600e3 + 2 * RES_1M_MS;
  stats.prune(now);
  assert.equal(stats.history('desktop', '5s').length, 0);
  assert.equal(stats.history('desktop', '1m').length, 2);
  assert.equal(stats.history('desktop', '5m').length, 1);

  // Advance past 24 h: 1m pruned, 5m still retained
  now = base + RETENTION_1M_MS + 2 * RES_1M_MS;
  const p24 = stats.prune(now);
  assert.equal(p24.deleted1m, 2);
  assert.equal(p24.deleted5m, 0);
  assert.equal(stats.history('desktop', '1m').length, 0);
  assert.equal(stats.history('desktop', '5m').length, 1);

  // Advance past 7 d: 5m pruned
  now = base + RETENTION_5M_MS + RES_5M_MS;
  const p7d = stats.prune(now);
  assert.equal(p7d.deleted5m, 1);
  assert.equal(stats.history('desktop', '5m').length, 0);
});

test('satellite batches host stats to hub separately from heartbeat; broker op, dashboard route and hub chip work', { timeout: 30_000 }, async (t) => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const hubHome = mkdtempSync(join(tmpdir(), 'hl-stats-hub-'));
  const satHome = mkdtempSync(join(tmpdir(), 'hl-stats-sat-'));
  const hubDb = openDb(join(hubHome, 'hauptling.db'));
  const satDb = openDb(join(satHome, 'hauptling.db'));

  const hubStats = createHostStats({ db: hubDb, hostName: 'hub', clock: () => now });
  const hub = createHub({ db: hubDb, emit: () => {}, pingMs: 50 });
  const hostStub = {};
  const core = createCore({
    db: hubDb,
    host: hostStub,
    settings: staticSettings(),
    github: {},
    hub,
    hostStats: hubStats,
    keys: { ...keyStore, getKey: () => null, getBudget: () => null },
    models: () => loadModels(join(tmpdir(), 'none.json')),
    workerUrl: 'http://127.0.0.1:1',
    runnerToken: 'RUN',
  });
  const dash = createDashboard({ db: hubDb, dbPath: join(hubHome, 'hauptling.db'), core, host: hostStub, hub, hostStats: hubStats });
  const server = createServer(brokerHandler({ core, hub, dash, adminToken: 'ADMIN' }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { hub.close(); server.closeAllConnections(); return new Promise(r => server.close(r)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Seed a hub sample and verify dashboard hostLoad() reads from hostStats (keeping the hub chip working)
  hubStats.ingest('hub', { at: now - 5e3, cpu: 23, mem: 61, gpu: { util: 44, vramPct: 30 } });
  const chip = await dash.hostLoad();
  assert.deepEqual(chip, { name: hostname(), cpu: 23, mem: 61, gpu: 44 });

  // Join satellite to hub
  const tokRes = await fetch(`${baseUrl}/api/hub.token`, {
    method: 'POST',
    headers: { authorization: 'Bearer ADMIN', 'content-type': 'application/json' },
    body: '{}',
  }).then(r => r.json());
  const prevHome = process.env.HAUPTLING_HOME;
  process.env.HAUPTLING_HOME = satHome;
  let satConfig;
  try {
    await joinHub(baseUrl, tokRes.result.token, { name: 'desktop' });
    satConfig = readSatellite();
  } finally {
    if (prevHome === undefined) delete process.env.HAUPTLING_HOME; else process.env.HAUPTLING_HOME = prevHome;
  }

  // Hold the initial heartbeat while the link-open stats flush runs on its own.
  const heartbeat = Promise.withResolvers();
  const statsPosted = Promise.withResolvers();
  const sat = createSatellite({
    db: satDb,
    config: satConfig,
    statsBatchMs: 24 * 60 * 60e3,
    capabilities: () => heartbeat.promise,
    fetchImpl: (url, options) => {
      const response = fetch(url, options);
      if (new URL(url).pathname === '/hub/stats') statsPosted.resolve(response);
      if (new URL(url).pathname === '/hub/link') response.catch(statsPosted.reject);
      return response;
    },
  });
  t.after(() => {
    heartbeat.resolve({ vendors: {}, free: {}, gpu: true, maxWorkers: 4 });
    return sat.stop();
  });

  sat.pushStats({ at: now - 10e3, cpu: 30, mem: 50, gpu: { name: 'RTX 4090', util: 85, vramPct: 70, tempC: 72 } });
  sat.pushStats({ at: now - 5e3, cpu: 35, mem: 52, gpu: { name: 'RTX 4090', util: 90, vramPct: 72, tempC: 74 } });
  sat.start();

  assert.equal((await statsPosted.promise).status, 200);
  await sat.flushStats(); // serialized behind the link-open flush, including its acknowledgement
  assert.equal(hubStats.history('desktop', '5s').length, 2);
  assert.equal(sat.status().statsQueued, 0);

  // Push one more sample while linked and flush
  sat.pushStats({ at: now, cpu: 40, mem: 54, gpu: { name: 'RTX 4090', util: 95, vramPct: 75, tempC: 75 } });
  await sat.flushStats();
  assert.equal(hubStats.history('desktop', '5s').length, 3);

  // Broker op: host.stats (all hosts + single host + 1m aggregate)
  const allOp = await fetch(`${baseUrl}/api/host.stats`, {
    method: 'POST',
    headers: { authorization: 'Bearer ADMIN', 'content-type': 'application/json' },
    body: JSON.stringify({ res: '5s' }),
  }).then(r => r.json());
  assert.equal(allOp.ok, true);
  assert.equal(allOp.result.hosts.hub.latest.cpu, 23);
  assert.equal(allOp.result.hosts.desktop.latest.cpu, 40);
  assert.equal(allOp.result.hosts.desktop.history.length, 3);

  // Dashboard route: GET /dash/host-stats?host=desktop&res=1m
  const dashRes = await fetch(`${baseUrl}/dash/host-stats?host=desktop&res=1m`, {
    headers: { cookie: `hl_dash=${dashToken(hubDb)}` },
  });
  assert.equal(dashRes.status, 200);
  const dashBody = await dashRes.json();
  assert.equal(dashBody.host, 'desktop');
  assert.equal(dashBody.res, '1m');
  assert.equal(dashBody.latest.gpu.util, 95);
  assert.ok(dashBody.history.length >= 1);

  // Auth & validation on /hub/stats
  const badAuth = await fetch(`${baseUrl}/hub/stats`, {
    method: 'POST',
    headers: { authorization: 'Bearer hls_wrong', 'x-hauptling-host': 'desktop', 'content-type': 'application/json' },
    body: JSON.stringify({ samples: [] }),
  });
  assert.equal(badAuth.status, 401);

  const badBody = await fetch(`${baseUrl}/hub/stats`, {
    method: 'POST',
    headers: { authorization: `Bearer ${satConfig.key}`, 'x-hauptling-host': 'desktop', 'content-type': 'application/json' },
    body: JSON.stringify({ samples: 'not-an-array' }),
  });
  assert.equal(badBody.status, 400);
});
