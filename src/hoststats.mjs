import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statfsSync } from 'node:fs';
import { cpus, freemem, totalmem, uptime } from 'node:os';
import { basename } from 'node:path';
import { tx } from './db.mjs';
import { adapterFor } from './local-adapters.mjs';

/*
 * Host stats: collection, downsampling and history (PRD "Host stats and satellite roles").
 * Every host (hub and satellites) samples itself every 5 s: CPU %, memory %, swap, CPU temp,
 * GPU metrics via nvidia-smi, Docker & models disk free, uptime & last wake, local llama.cpp
 * throughput/slots, and Tailscale direct vs relay + RTT. Every reading may be null; probes
 * never throw. History: 1 h at 5 s in memory; 24 h at 1 min and 7 d at 5 min in SQLite.
 */

export const SAMPLE_INTERVAL_MS = 5e3;
export const MEM_RETENTION_MS = 3600e3;
export const RES_1M_MS = 60e3;
export const RETENTION_1M_MS = 24 * 3600e3;
export const RES_5M_MS = 5 * 60e3;
export const RETENTION_5M_MS = 7 * 24 * 3600e3;
export const WAKE_GAP_MS = 60e3;
export const VALID_RES = new Set(['5s', '1m', '5m']);

const NVIDIA_FIELDS = [
  'name',
  'utilization.gpu',
  'memory.used',
  'memory.total',
  'temperature.gpu',
  'power.draw',
  'power.limit',
  'clocks.current.graphics',
  'clocks.current.memory',
  'clocks_throttle_reasons.active',
];

/** NVML throttle reason bitmask flags (excluding 0x1 gpu_idle and 0x2 applications_clocks_setting). */
const THROTTLE_BITS = [
  [0x0000000000000004n, 'sw_power_cap'],
  [0x0000000000000008n, 'hw_slowdown'],
  [0x0000000000000010n, 'sync_boost'],
  [0x0000000000000020n, 'sw_thermal'],
  [0x0000000000000040n, 'hw_thermal'],
  [0x0000000000000080n, 'hw_power_brake'],
  [0x0000000000000100n, 'display_clock'],
];

const round1 = (n) => Math.round(n * 10) / 10;

/** Parses a numeric csv cell from nvidia-smi; treats [N/A], [Not Supported], empty, NaN as null. */
function parseNum(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || s.startsWith('[') || /^n\/a$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Decodes nvidia-smi `clocks_throttle_reasons.active` hex bitmask into a comma-separated string or null. */
export function decodeThrottleReasons(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s || s.startsWith('[') || /^n\/a$/i.test(s) || /^none$/i.test(s)) return null;
  let bits;
  try { bits = BigInt(s); } catch { return null; }
  if (bits === 0n) return null;
  const reasons = [];
  for (const [mask, label] of THROTTLE_BITS) {
    if ((bits & mask) !== 0n) reasons.push(label);
  }
  return reasons.length ? reasons.join(', ') : null;
}

/**
 * Parses one line of `nvidia-smi --query-gpu=... --format=csv,noheader,nounits`.
 * Returns null when output is empty or unparseable; missing/unsupported individual fields become null.
 */
export function parseNvidiaSmi(stdout) {
  if (typeof stdout !== 'string') return null;
  const line = stdout.split(/\r?\n/).map(l => l.trim()).find(Boolean);
  if (!line || /^nvidia-smi has failed/i.test(line) || /^no devices were found/i.test(line)) return null;
  const cols = line.split(',').map(s => s.trim());
  const rawName = cols[0] || '';
  const name = rawName && !rawName.startsWith('[') && !/^n\/a$/i.test(rawName) ? rawName : null;
  const util = parseNum(cols[1]);
  const memUsedMB = parseNum(cols[2]);
  const memTotalMB = parseNum(cols[3]);
  const tempC = parseNum(cols[4]);
  const powerDrawW = parseNum(cols[5]);
  const powerLimitW = parseNum(cols[6]);
  const clockGraphicsMHz = parseNum(cols[7]);
  const clockMemMHz = parseNum(cols[8]);
  const throttle = decodeThrottleReasons(cols[9]);
  // If every single field failed to parse (e.g. an error message without commas), treat as no GPU.
  if (name === null && util === null && memUsedMB === null && memTotalMB === null && tempC === null) return null;
  const vramPct = memUsedMB != null && memTotalMB != null && memTotalMB > 0
    ? Math.round((100 * memUsedMB) / memTotalMB)
    : null;
  return {
    name,
    util: util != null ? Math.round(util) : null,
    memUsedMB: memUsedMB != null ? Math.round(memUsedMB) : null,
    memTotalMB: memTotalMB != null ? Math.round(memTotalMB) : null,
    vramPct,
    tempC: tempC != null ? round1(tempC) : null,
    powerDrawW: powerDrawW != null ? round1(powerDrawW) : null,
    powerLimitW: powerLimitW != null ? round1(powerLimitW) : null,
    clockGraphicsMHz: clockGraphicsMHz != null ? Math.round(clockGraphicsMHz) : null,
    clockMemMHz: clockMemMHz != null ? Math.round(clockMemMHz) : null,
    throttle,
  };
}

/** Parses `/proc/meminfo` text into { memTotalMB, memAvailMB, swapTotalMB, swapFreeMB } (null fields if absent). */
export function parseMemInfo(text) {
  if (typeof text !== 'string' || !text) return null;
  const kb = (k) => {
    const m = new RegExp(`^${k}:\\s+(\\d+)\\s*kB`, 'm').exec(text);
    return m ? Number(m[1]) / 1024 : null;
  };
  return {
    memTotalMB: kb('MemTotal'),
    memAvailMB: kb('MemAvailable'),
    swapTotalMB: kb('SwapTotal'),
    swapFreeMB: kb('SwapFree'),
  };
}

/** Parses llama.cpp `/slots` and `/props` JSON into { endpoint, model, slotsBusy, slotsTotal, queueDepth, promptTps, genTps }. */
export function parseLlamaStats(slotsJson, propsJson, { endpoint = null, queueDepth = null, recentTps = null } = {}) {
  const slots = Array.isArray(slotsJson) ? slotsJson : null;
  const props = propsJson && typeof propsJson === 'object' && !Array.isArray(propsJson) ? propsJson : null;
  if (!slots && !props) return null;

  let slotsTotal = slots ? slots.length : null;
  if (slotsTotal == null && Number.isFinite(Number(props?.total_slots))) slotsTotal = Number(props.total_slots);
  let slotsBusy = null;
  let promptTps = null;
  let genTps = null;
  if (slots) {
    slotsBusy = 0;
    const pRates = [], gRates = [];
    for (const s of slots) {
      if (!s || typeof s !== 'object') continue;
      if (s.is_processing === true || s.state === 1 || s.state === 'processing') slotsBusy++;
      const t = s.timings;
      if (t && typeof t === 'object') {
        if (Number.isFinite(Number(t.prompt_per_second)) && Number(t.prompt_per_second) > 0) pRates.push(Number(t.prompt_per_second));
        if (Number.isFinite(Number(t.predicted_per_second)) && Number(t.predicted_per_second) > 0) gRates.push(Number(t.predicted_per_second));
      }
    }
    if (pRates.length) promptTps = round1(pRates.reduce((a, b) => a + b, 0) / pRates.length);
    if (gRates.length) genTps = round1(gRates.reduce((a, b) => a + b, 0) / gRates.length);
  }
  if (promptTps == null && Number.isFinite(Number(recentTps?.promptTps))) promptTps = round1(Number(recentTps.promptTps));
  if (genTps == null && Number.isFinite(Number(recentTps?.genTps))) genTps = round1(Number(recentTps.genTps));

  let model = null;
  if (typeof props?.model_alias === 'string' && props.model_alias.trim()) model = props.model_alias.trim();
  else if (typeof props?.model_path === 'string' && props.model_path.trim()) model = basename(props.model_path.trim());

  return {
    endpoint,
    model,
    slotsBusy,
    slotsTotal,
    queueDepth: Number.isFinite(Number(queueDepth)) ? Number(queueDepth) : null,
    promptTps,
    genTps,
  };
}

/** Parses `tailscale status --json` for a target host (by hostname, DNS name or IP). */
export function parseTailscaleStatus(json, target) {
  if (!json || typeof json !== 'object') return null;
  const peers = json.Peer && typeof json.Peer === 'object' ? Object.values(json.Peer) : [];
  if (!peers.length) return null;
  const needle = target ? String(target).toLowerCase().replace(/\.$/, '') : null;
  let peer = null;
  if (needle) {
    peer = peers.find((p) => {
      const hn = String(p?.HostName || '').toLowerCase();
      const dns = String(p?.DNSName || '').toLowerCase().replace(/\.$/, '');
      const ips = Array.isArray(p?.TailscaleIPs) ? p.TailscaleIPs.map(x => String(x).toLowerCase()) : [];
      return hn === needle || dns === needle || dns.startsWith(`${needle}.`) || ips.includes(needle);
    }) || null;
  }
  if (!peer) return null;
  const curAddr = typeof peer.CurAddr === 'string' && peer.CurAddr.trim() ? peer.CurAddr.trim() : null;
  const relay = typeof peer.Relay === 'string' && peer.Relay.trim() ? peer.Relay.trim() : null;
  if (curAddr) return { mode: 'direct', relay: null, rttMs: null };
  if (relay) return { mode: 'relay', relay, rttMs: null };
  return { mode: null, relay: null, rttMs: null };
}

/** Parses `tailscale ping -c 1` output, e.g. `pong from host ... via 1.2.3.4:41641 in 12ms` or `via DERP(fra) in 45ms`. */
export function parseTailscalePing(stdout) {
  if (typeof stdout !== 'string' || !stdout) return null;
  const derp = /via\s+DERP\(([^)]+)\)\s+in\s+([\d.]+)\s*(ms|µs|us|s)\b/i.exec(stdout);
  if (derp) {
    const rttMs = toMs(Number(derp[2]), derp[3]);
    return { mode: 'relay', relay: derp[1], rttMs };
  }
  const direct = /via\s+([^\s]+)\s+in\s+([\d.]+)\s*(ms|µs|us|s)\b/i.exec(stdout);
  if (direct) {
    const rttMs = toMs(Number(direct[2]), direct[3]);
    return { mode: 'direct', relay: null, rttMs };
  }
  return null;
}

function toMs(val, unit) {
  if (!Number.isFinite(val)) return null;
  const u = String(unit).toLowerCase();
  if (u === 's') return round1(val * 1000);
  if (u === 'us' || u === 'µs') return round1(val / 1000);
  return round1(val);
}

// ---------- probes (all never-throw) ----------

const defaultExec = (bin, args, opts = {}) => new Promise((resolve) => {
  try {
    execFile(bin, args, { timeout: opts.timeout ?? 5000, encoding: 'utf8', maxBuffer: 1 << 20 }, (err, stdout) => {
      resolve(err ? null : String(stdout || ''));
    });
  } catch { resolve(null); }
});

let cachedSmiPath;
function defaultFindNvidiaSmi() {
  if (cachedSmiPath !== undefined) return cachedSmiPath;
  cachedSmiPath = ['nvidia-smi', '/usr/lib/wsl/lib/nvidia-smi'].find((b) => {
    try { execFileSync(b, ['-L'], { stdio: 'ignore', timeout: 5e3 }); return true; } catch { return false; }
  }) || null;
  return cachedSmiPath;
}

function defaultIsWsl() {
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try { return /microsoft|wsl/i.test(readFileSync('/proc/version', 'utf8')); } catch { return false; }
}

const CPU_HWMON_NAMES = new Set(['coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'acpitz', 'thinkpad', 'dell_smm', 'nct6775']);
const CPU_THERMAL_TYPES = new Set(['x86_pkg_temp', 'k10temp', 'coretemp', 'cpu-thermal', 'cpu_thermal', 'tcpu', 'acpitz']);

/** Reads CPU temperature in °C where available; null on WSL or when unreadable. Never throws. */
export async function readCpuTemp({
  platform = process.platform,
  isWsl = defaultIsWsl,
  readFile = (p) => readFileSync(p, 'utf8'),
  readdir = (p) => readdirSync(p),
  exec = defaultExec,
} = {}) {
  try {
    if (typeof isWsl === 'function' ? isWsl() : Boolean(isWsl)) return null;
    if (platform === 'linux') {
      const preferred = [];
      const fallback = [];
      // 1. /sys/class/hwmon
      try {
        for (const dir of readdir('/sys/class/hwmon')) {
          const base = `/sys/class/hwmon/${dir}`;
          let name = '';
          try { name = readFile(`${base}/name`).trim().toLowerCase(); } catch {}
          if (name === 'amdgpu' || name === 'nouveau' || name === 'nvme') continue;
          let entries = [];
          try { entries = readdir(base); } catch { continue; }
          for (const f of entries) {
            if (!/^temp\d+_input$/.test(f)) continue;
            try {
              const raw = Number(readFile(`${base}/${f}`).trim());
              if (!Number.isFinite(raw)) continue;
              const c = raw > 1000 ? raw / 1000 : raw;
              if (c > -20 && c < 150) (CPU_HWMON_NAMES.has(name) ? preferred : fallback).push(c);
            } catch {}
          }
        }
      } catch {}
      // 2. /sys/class/thermal
      try {
        for (const dir of readdir('/sys/class/thermal')) {
          if (!dir.startsWith('thermal_zone')) continue;
          const base = `/sys/class/thermal/${dir}`;
          let type = '';
          try { type = readFile(`${base}/type`).trim().toLowerCase(); } catch {}
          try {
            const raw = Number(readFile(`${base}/temp`).trim());
            if (!Number.isFinite(raw)) continue;
            const c = raw > 1000 ? raw / 1000 : raw;
            if (c > -20 && c < 150) (CPU_THERMAL_TYPES.has(type) ? preferred : fallback).push(c);
          } catch {}
        }
      } catch {}
      const list = preferred.length ? preferred : fallback;
      return list.length ? round1(Math.max(...list)) : null;
    }
    if (platform === 'win32') {
      const out = await exec('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue | Measure-Object -Property CurrentTemperature -Maximum).Maximum',
      ], { timeout: 2000 });
      const raw = parseNum(out);
      if (raw != null && raw > 2000) {
        const c = (raw / 10) - 273.15;
        if (c > -20 && c < 150) return round1(c);
      }
    }
  } catch {}
  return null;
}

/** Reads free/total space (GB, free %) on a filesystem path. Never throws. */
export function readDiskFree(path, { statfs = statfsSync } = {}) {
  if (!path) return null;
  try {
    const s = statfs(path);
    if (!s || !s.blocks || !s.bsize) return null;
    const totalGB = (s.blocks * s.bsize) / 2 ** 30;
    const freeGB = (s.bavail * s.bsize) / 2 ** 30;
    if (!Number.isFinite(totalGB) || totalGB <= 0) return null;
    return {
      path,
      freeGB: round1(freeGB),
      totalGB: round1(totalGB),
      freePct: Math.round((100 * freeGB) / totalGB),
    };
  } catch { return null; }
}

/** Reads GPU stats via nvidia-smi. Never throws. */
export async function readGpu({ exec = defaultExec, findNvidiaSmi = defaultFindNvidiaSmi } = {}) {
  try {
    const bin = typeof findNvidiaSmi === 'function' ? findNvidiaSmi() : findNvidiaSmi;
    if (!bin) return null;
    const out = await exec(bin, [`--query-gpu=${NVIDIA_FIELDS.join(',')}`, '--format=csv,noheader,nounits'], { timeout: 5000 });
    return parseNvidiaSmi(out);
  } catch { return null; }
}

/** Reads llama.cpp (or local endpoint) slots/props throughput. Never throws. */
export async function readLlm({ endpoint, fetchImpl = globalThis.fetch, headers = {}, timeoutMs = 2000, queueDepth = null, recentTps = null } = {}) {
  if (!endpoint?.url) return null;
  const base = String(endpoint.url).replace(/\/+$/, '');
  const getJson = async (url) => {
    try {
      const r = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  };
  try {
    const type = endpoint.type || 'llama.cpp';
    if (type === 'llama.cpp') {
      const [slots, props] = await Promise.all([getJson(`${base}/slots`), getJson(`${base}/props`)]);
      return parseLlamaStats(slots, props, { endpoint: endpoint.name || base, queueDepth, recentTps });
    }
    // Non-llama.cpp endpoints: fall back to adapter listModels for the loaded model name.
    const adapter = adapterFor(type);
    const models = await adapter.listModels(endpoint, { fetch: fetchImpl, headers, timeoutMs }).catch(() => null);
    if (!Array.isArray(models) || !models.length) return null;
    const loaded = models.find(m => m.loaded) || models[0];
    return {
      endpoint: endpoint.name || base,
      model: loaded?.id ?? null,
      slotsBusy: null,
      slotsTotal: null,
      queueDepth: Number.isFinite(Number(queueDepth)) ? Number(queueDepth) : null,
      promptTps: Number.isFinite(Number(recentTps?.promptTps)) ? round1(Number(recentTps.promptTps)) : null,
      genTps: Number.isFinite(Number(recentTps?.genTps)) ? round1(Number(recentTps.genTps)) : null,
    };
  } catch { return null; }
}

/** Reads Tailscale direct/relay mode and RTT to `target`. Never throws. */
export async function readTailscale({ target = null, exec = defaultExec } = {}) {
  try {
    const [statusOut, pingOut] = await Promise.all([
      exec('tailscale', ['status', '--json'], { timeout: 2000 }),
      target ? exec('tailscale', ['ping', '-c', '1', '--timeout', '2s', target], { timeout: 3500 }) : Promise.resolve(null),
    ]);
    let status = null;
    if (statusOut) {
      try { status = parseTailscaleStatus(JSON.parse(statusOut), target); } catch {}
    }
    const ping = parseTailscalePing(pingOut);
    if (!status && !ping) return null;
    return {
      mode: ping?.mode ?? status?.mode ?? null,
      relay: ping?.relay ?? status?.relay ?? null,
      rttMs: ping?.rttMs ?? status?.rttMs ?? null,
    };
  } catch { return null; }
}

// ---------- SQLite downsampling, aggregation and pruning ----------

const NUMERIC_COLS = [
  ['cpu', (s) => s.cpu],
  ['mem', (s) => s.mem],
  ['swap_pct', (s) => s.swap?.pct ?? null],
  ['cpu_temp_c', (s) => s.cpuTempC],
  ['gpu_util', (s) => s.gpu?.util ?? null],
  ['vram_pct', (s) => s.gpu?.vramPct ?? null],
  ['gpu_temp_c', (s) => s.gpu?.tempC ?? null],
  ['gpu_power_w', (s) => s.gpu?.powerDrawW ?? null],
  ['gpu_power_limit_w', (s) => s.gpu?.powerLimitW ?? null],
  ['gpu_clock_mhz', (s) => s.gpu?.clockGraphicsMHz ?? null],
  ['gpu_mem_clock_mhz', (s) => s.gpu?.clockMemMHz ?? null],
  ['disk_docker_free_gb', (s) => s.disk?.docker?.freeGB ?? null],
  ['disk_models_free_gb', (s) => s.disk?.models?.freeGB ?? null],
  ['llm_slots_busy', (s) => s.llm?.slotsBusy ?? null],
  ['llm_slots_total', (s) => s.llm?.slotsTotal ?? null],
  ['llm_prompt_tps', (s) => s.llm?.promptTps ?? null],
  ['llm_gen_tps', (s) => s.llm?.genTps ?? null],
  ['ts_rtt_ms', (s) => s.tailscale?.rttMs ?? null],
];

const bucketOf = (at, stepMs) => Math.floor(at / stepMs) * stepMs;

function rowToSample(r) {
  let extra = {};
  if (r.extra) { try { extra = JSON.parse(r.extra); } catch {} }
  const hasGpu = r.gpu_util != null || r.vram_pct != null || r.gpu_temp_c != null || r.gpu_power_w != null || r.gpu_throttle != null || extra.gpuName != null;
  const hasLlm = r.llm_slots_busy != null || r.llm_slots_total != null || r.llm_prompt_tps != null || r.llm_gen_tps != null || extra.llmModel != null;
  const hasTs = r.ts_rtt_ms != null || r.ts_mode != null;
  return {
    at: r.bucket,
    count: r.count,
    cpu: r.cpu != null ? round1(r.cpu) : null,
    mem: r.mem != null ? round1(r.mem) : null,
    swap: r.swap_pct != null ? { pct: round1(r.swap_pct), usedMB: extra.swapUsedMB ?? null, totalMB: extra.swapTotalMB ?? null } : null,
    cpuTempC: r.cpu_temp_c != null ? round1(r.cpu_temp_c) : null,
    gpu: hasGpu ? {
      name: extra.gpuName ?? null,
      util: r.gpu_util != null ? round1(r.gpu_util) : null,
      memUsedMB: extra.gpuMemUsedMB ?? null,
      memTotalMB: extra.gpuMemTotalMB ?? null,
      vramPct: r.vram_pct != null ? round1(r.vram_pct) : null,
      tempC: r.gpu_temp_c != null ? round1(r.gpu_temp_c) : null,
      powerDrawW: r.gpu_power_w != null ? round1(r.gpu_power_w) : null,
      powerLimitW: r.gpu_power_limit_w != null ? round1(r.gpu_power_limit_w) : null,
      clockGraphicsMHz: r.gpu_clock_mhz != null ? Math.round(r.gpu_clock_mhz) : null,
      clockMemMHz: r.gpu_mem_clock_mhz != null ? Math.round(r.gpu_mem_clock_mhz) : null,
      throttle: r.gpu_throttle ?? null,
    } : null,
    disk: {
      docker: r.disk_docker_free_gb != null ? { freeGB: round1(r.disk_docker_free_gb), totalGB: extra.diskDockerTotalGB ?? null } : null,
      models: r.disk_models_free_gb != null ? { freeGB: round1(r.disk_models_free_gb), totalGB: extra.diskModelsTotalGB ?? null } : null,
    },
    uptimeSec: extra.uptimeSec ?? null,
    lastWakeAt: extra.lastWakeAt ?? null,
    llm: hasLlm ? {
      endpoint: extra.llmEndpoint ?? null,
      model: extra.llmModel ?? null,
      slotsBusy: r.llm_slots_busy != null ? round1(r.llm_slots_busy) : null,
      slotsTotal: r.llm_slots_total != null ? round1(r.llm_slots_total) : null,
      queueDepth: extra.llmQueueDepth ?? null,
      promptTps: r.llm_prompt_tps != null ? round1(r.llm_prompt_tps) : null,
      genTps: r.llm_gen_tps != null ? round1(r.llm_gen_tps) : null,
    } : null,
    tailscale: hasTs ? {
      mode: r.ts_mode ?? null,
      relay: extra.tsRelay ?? null,
      rttMs: r.ts_rtt_ms != null ? round1(r.ts_rtt_ms) : null,
    } : null,
  };
}

/**
 * Host stats sampler + multi-resolution history store.
 * - Samples this host every `intervalMs` (5 s) when `start()` is called.
 * - Stores 5 s samples for the last 1 h in memory per host.
 * - Aggregates into 1-min (24 h) and 5-min (7 d) buckets in SQLite (`host_stats`) and prunes expired rows.
 */
export function createHostStats({
  db = null,
  hostName = 'hub',
  storeLocal = true,
  intervalMs = SAMPLE_INTERVAL_MS,
  wakeGapMs = WAKE_GAP_MS,
  tailscaleCacheMs = 30e3,
  clock = () => Date.now(),
  onSample = null,
  log = () => {},
  // Injectable probes for tests
  readCpus = cpus,
  readMemInfo = () => { try { return readFileSync('/proc/meminfo', 'utf8'); } catch { return null; } },
  readTotalMem = totalmem,
  readFreeMem = freemem,
  readUptime = uptime,
  cpuTempProbe = () => readCpuTemp(),
  gpuProbe = () => readGpu(),
  diskDockerPath = () => (existsSync('/var/lib/docker') ? '/var/lib/docker' : '/'),
  diskModelsPath = () => process.env.HAUPTLING_MODELS_DIR || null,
  statfs = statfsSync,
  llmEndpoint = () => null,
  llmProbe = (ep) => readLlm({ endpoint: ep }),
  tailscaleTarget = () => null,
  tailscaleProbe = (target) => readTailscale({ target }),
} = {}) {
  const rings = new Map(); // host -> sorted array of 5 s samples (last 1 h)
  const latestMap = new Map(); // host -> latest sample
  let cpuPrev = null;
  let prevAt = null;
  let prevUptimeSec = null;
  let lastWakeAt = null;
  let tsCache = { at: -Infinity, value: null };
  let timer = null;
  let pruneTimer = null;
  let sampling = false;

  const readCpuTotals = () => {
    try {
      const list = readCpus();
      if (!Array.isArray(list) || !list.length) return null;
      return list.reduce((t, c) => {
        const v = c?.times;
        if (!v) return t;
        t.idle += v.idle || 0;
        t.all += (v.user || 0) + (v.nice || 0) + (v.sys || 0) + (v.idle || 0) + (v.irq || 0);
        return t;
      }, { idle: 0, all: 0 });
    } catch { return null; }
  };
  cpuPrev = readCpuTotals();

  /** Folds one sample into a single (host, res, bucket) row in SQLite using exact per-metric running averages. */
  function foldBucket(host, res, bucket, s) {
    if (!db) return;
    const existing = db.prepare('SELECT * FROM host_stats WHERE host = ? AND res = ? AND bucket = ?').get(host, res, bucket);
    let extra = {};
    if (existing?.extra) { try { extra = JSON.parse(existing.extra); } catch {} }
    const counts = (extra._n && typeof extra._n === 'object') ? extra._n : {};
    const next = {};
    for (const [col, getter] of NUMERIC_COLS) {
      const v = getter(s);
      if (v != null && Number.isFinite(Number(v))) {
        const num = Number(v);
        const prevN = Number(counts[col] || 0);
        const prevVal = existing?.[col];
        if (prevVal == null || prevN <= 0) {
          next[col] = num;
          counts[col] = 1;
        } else {
          next[col] = (prevVal * prevN + num) / (prevN + 1);
          counts[col] = prevN + 1;
        }
      } else {
        next[col] = existing?.[col] ?? null;
      }
    }
    const throttle = s.gpu?.throttle ?? existing?.gpu_throttle ?? null;
    const tsMode = s.tailscale?.mode ?? existing?.ts_mode ?? null;
    const nextExtra = {
      ...extra,
      _n: counts,
      ...(s.gpu?.name != null ? { gpuName: s.gpu.name } : {}),
      ...(s.gpu?.memUsedMB != null ? { gpuMemUsedMB: s.gpu.memUsedMB } : {}),
      ...(s.gpu?.memTotalMB != null ? { gpuMemTotalMB: s.gpu.memTotalMB } : {}),
      ...(s.swap?.usedMB != null ? { swapUsedMB: s.swap.usedMB } : {}),
      ...(s.swap?.totalMB != null ? { swapTotalMB: s.swap.totalMB } : {}),
      ...(s.disk?.docker?.totalGB != null ? { diskDockerTotalGB: s.disk.docker.totalGB } : {}),
      ...(s.disk?.models?.totalGB != null ? { diskModelsTotalGB: s.disk.models.totalGB } : {}),
      ...(s.uptimeSec != null ? { uptimeSec: s.uptimeSec } : {}),
      ...(s.lastWakeAt != null ? { lastWakeAt: s.lastWakeAt } : {}),
      ...(s.llm?.endpoint != null ? { llmEndpoint: s.llm.endpoint } : {}),
      ...(s.llm?.model != null ? { llmModel: s.llm.model } : {}),
      ...(s.llm?.queueDepth != null ? { llmQueueDepth: s.llm.queueDepth } : {}),
      ...(s.tailscale?.relay != null ? { tsRelay: s.tailscale.relay } : {}),
    };
    const count = (existing?.count || 0) + 1;
    db.prepare(`
      INSERT INTO host_stats (
        host, res, bucket, count,
        cpu, mem, swap_pct, cpu_temp_c,
        gpu_util, vram_pct, gpu_temp_c, gpu_power_w, gpu_power_limit_w, gpu_clock_mhz, gpu_mem_clock_mhz, gpu_throttle,
        disk_docker_free_gb, disk_models_free_gb,
        llm_slots_busy, llm_slots_total, llm_prompt_tps, llm_gen_tps,
        ts_rtt_ms, ts_mode, extra
      ) VALUES (
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?
      )
      ON CONFLICT (host, res, bucket) DO UPDATE SET
        count = excluded.count,
        cpu = excluded.cpu, mem = excluded.mem, swap_pct = excluded.swap_pct, cpu_temp_c = excluded.cpu_temp_c,
        gpu_util = excluded.gpu_util, vram_pct = excluded.vram_pct, gpu_temp_c = excluded.gpu_temp_c,
        gpu_power_w = excluded.gpu_power_w, gpu_power_limit_w = excluded.gpu_power_limit_w,
        gpu_clock_mhz = excluded.gpu_clock_mhz, gpu_mem_clock_mhz = excluded.gpu_mem_clock_mhz,
        gpu_throttle = excluded.gpu_throttle,
        disk_docker_free_gb = excluded.disk_docker_free_gb, disk_models_free_gb = excluded.disk_models_free_gb,
        llm_slots_busy = excluded.llm_slots_busy, llm_slots_total = excluded.llm_slots_total,
        llm_prompt_tps = excluded.llm_prompt_tps, llm_gen_tps = excluded.llm_gen_tps,
        ts_rtt_ms = excluded.ts_rtt_ms, ts_mode = excluded.ts_mode, extra = excluded.extra
    `).run(
      host, res, bucket, count,
      next.cpu, next.mem, next.swap_pct, next.cpu_temp_c,
      next.gpu_util, next.vram_pct, next.gpu_temp_c, next.gpu_power_w, next.gpu_power_limit_w,
      next.gpu_clock_mhz, next.gpu_mem_clock_mhz, throttle,
      next.disk_docker_free_gb, next.disk_models_free_gb,
      next.llm_slots_busy, next.llm_slots_total, next.llm_prompt_tps, next.llm_gen_tps,
      next.ts_rtt_ms, tsMode, JSON.stringify(nextExtra),
    );
  }

  /** Ingests one sample or a batch of samples for `host`. Dedupes by timestamp within the 5 s memory ring. */
  function ingest(host, sampleOrArray) {
    const h = String(host || '').toLowerCase();
    if (!h) return { accepted: 0 };
    const list = (Array.isArray(sampleOrArray) ? sampleOrArray : [sampleOrArray])
      .filter(s => s && typeof s === 'object' && Number.isFinite(Number(s.at)));
    if (!list.length) return { accepted: 0 };

    const nowMs = clock();
    const memCutoff = nowMs - MEM_RETENTION_MS;
    let ring = rings.get(h);
    if (!ring) { ring = []; rings.set(h, ring); }
    const seenAt = new Set(ring.map(x => x.at));
    const accepted = [];

    for (const raw of list) {
      const s = { ...raw, at: Math.round(Number(raw.at)) };
      if (seenAt.has(s.at)) continue;
      seenAt.add(s.at);
      accepted.push(s);
      if (s.at >= memCutoff) ring.push(s);
      const cur = latestMap.get(h);
      if (!cur || s.at >= cur.at) latestMap.set(h, s);
    }

    if (accepted.length) {
      ring.sort((a, b) => a.at - b.at);
      while (ring.length && ring[0].at < memCutoff) ring.shift();
      if (db) {
        tx(db, () => {
          for (const s of accepted) {
            foldBucket(h, '1m', bucketOf(s.at, RES_1M_MS), s);
            foldBucket(h, '5m', bucketOf(s.at, RES_5M_MS), s);
          }
        });
      }
    }
    return { accepted: accepted.length };
  }

  /** Prunes expired 5 s memory samples (>1 h) and SQLite 1m (>24 h) / 5m (>7 d) aggregates. */
  function prune(nowMs = clock()) {
    const memCutoff = nowMs - MEM_RETENTION_MS;
    for (const [, ring] of rings) {
      while (ring.length && ring[0].at < memCutoff) ring.shift();
    }
    let deleted1m = 0, deleted5m = 0;
    if (db) {
      deleted1m = db.prepare("DELETE FROM host_stats WHERE res = '1m' AND bucket < ?").run(nowMs - RETENTION_1M_MS).changes;
      deleted5m = db.prepare("DELETE FROM host_stats WHERE res = '5m' AND bucket < ?").run(nowMs - RETENTION_5M_MS).changes;
    }
    return { deleted1m, deleted5m };
  }

  /** Takes one live sample of this host. Never throws. */
  async function sample() {
    const at = clock();
    // CPU %
    let cpu = null;
    const cpuNow = readCpuTotals();
    if (cpuNow && cpuPrev) {
      const all = cpuNow.all - cpuPrev.all;
      if (all > 0) cpu = Math.max(0, Math.min(100, Math.round(100 * (1 - (cpuNow.idle - cpuPrev.idle) / all))));
    }
    if (cpuNow) cpuPrev = cpuNow;

    // Memory & swap
    let mem = null, swap = null;
    try {
      const mi = parseMemInfo(readMemInfo());
      const totalMB = mi?.memTotalMB ?? (readTotalMem() / 2 ** 20);
      const availMB = mi?.memAvailMB ?? (readFreeMem() / 2 ** 20);
      if (Number.isFinite(totalMB) && totalMB > 0 && Number.isFinite(availMB)) {
        mem = Math.max(0, Math.min(100, Math.round((100 * (totalMB - availMB)) / totalMB)));
      }
      if (mi?.swapTotalMB != null && mi?.swapFreeMB != null) {
        const usedMB = Math.max(0, Math.round(mi.swapTotalMB - mi.swapFreeMB));
        const totalSwapMB = Math.round(mi.swapTotalMB);
        swap = {
          usedMB,
          totalMB: totalSwapMB,
          pct: totalSwapMB > 0 ? Math.round((100 * usedMB) / totalSwapMB) : 0,
        };
      }
    } catch {}

    // Uptime & sleep/wake detection
    let uptimeSec = null;
    try {
      const u = readUptime();
      if (Number.isFinite(u) && u >= 0) uptimeSec = Math.round(u);
    } catch {}
    if (prevAt != null && at - prevAt > wakeGapMs) {
      lastWakeAt = at;
    } else if (prevUptimeSec != null && uptimeSec != null && uptimeSec + 2 < prevUptimeSec) {
      lastWakeAt = at - uptimeSec * 1000;
    }
    prevAt = at;
    if (uptimeSec != null) prevUptimeSec = uptimeSec;

    // Disk free (Docker + models drives)
    const dockerPath = typeof diskDockerPath === 'function' ? diskDockerPath() : diskDockerPath;
    const modelsPath = typeof diskModelsPath === 'function' ? diskModelsPath() : diskModelsPath;
    const disk = {
      docker: readDiskFree(dockerPath, { statfs }),
      models: readDiskFree(modelsPath, { statfs }),
    };

    // Async probes in parallel (all never-throw)
    const ep = typeof llmEndpoint === 'function' ? llmEndpoint() : llmEndpoint;
    const tsTarget = typeof tailscaleTarget === 'function' ? tailscaleTarget() : tailscaleTarget;
    const tsPromise = (at - tsCache.at >= tailscaleCacheMs)
      ? Promise.resolve().then(() => tailscaleProbe(tsTarget)).catch(() => null).then((v) => { tsCache = { at, value: v }; return v; })
      : Promise.resolve(tsCache.value);

    const [cpuTempC, gpu, llm, tailscale] = await Promise.all([
      Promise.resolve().then(() => cpuTempProbe()).catch(() => null),
      Promise.resolve().then(() => gpuProbe()).catch(() => null),
      ep ? Promise.resolve().then(() => llmProbe(ep)).catch(() => null) : Promise.resolve(null),
      tsPromise,
    ]);

    const s = {
      at,
      cpu,
      mem,
      swap,
      cpuTempC: cpuTempC ?? null,
      gpu: gpu ?? null,
      disk,
      uptimeSec,
      lastWakeAt,
      llm: llm ?? null,
      tailscale: tailscale ?? null,
    };

    if (storeLocal) ingest(hostName, s);
    if (onSample) { try { onSample(s); } catch (e) { log(`hoststats onSample: ${e.message}`); } }
    return s;
  }

  /** Latest sample for `host` (from memory, or reconstructed from latest SQLite 1m bucket). */
  function latest(host) {
    const h = String(host || '').toLowerCase();
    if (latestMap.has(h)) return latestMap.get(h);
    if (!db) return null;
    const row = db.prepare("SELECT * FROM host_stats WHERE host = ? AND res = '1m' ORDER BY bucket DESC LIMIT 1").get(h);
    return row ? rowToSample(row) : null;
  }

  /** History for `host` at resolution `res` ('5s' | '1m' | '5m'). */
  function history(host, res = '5s', { limit = null } = {}) {
    if (!VALID_RES.has(res)) throw new Error(`Invalid resolution "${res}": expected 5s, 1m or 5m`);
    const h = String(host || '').toLowerCase();
    const nowMs = clock();
    let list;
    if (res === '5s') {
      const cutoff = nowMs - MEM_RETENTION_MS;
      list = (rings.get(h) || []).filter(s => s.at >= cutoff);
    } else if (db) {
      const cutoff = nowMs - (res === '1m' ? RETENTION_1M_MS : RETENTION_5M_MS);
      list = db.prepare('SELECT * FROM host_stats WHERE host = ? AND res = ? AND bucket >= ? ORDER BY bucket ASC')
        .all(h, res, cutoff).map(rowToSample);
    } else {
      list = [];
    }
    if (limit != null && Number.isInteger(Number(limit)) && Number(limit) > 0 && list.length > Number(limit)) {
      list = list.slice(-Number(limit));
    }
    return list;
  }

  /** All known host names (hub, memory, SQLite host_stats, and joined hosts table). */
  function knownHosts() {
    const set = new Set([hostName, ...latestMap.keys(), ...rings.keys()]);
    if (db) {
      for (const r of db.prepare('SELECT DISTINCT host FROM host_stats').all()) set.add(r.host);
      try {
        for (const r of db.prepare('SELECT name FROM hosts').all()) set.add(r.name);
      } catch {}
    }
    return [...set].sort((a, b) => (a === 'hub' ? -1 : b === 'hub' ? 1 : a.localeCompare(b)));
  }

  /** Broker/dashboard query: one host or all hosts, with latest sample and history at `res`. */
  function query({ host = null, res = '5s', limit = null } = {}) {
    if (!VALID_RES.has(res)) throw new Error(`Invalid resolution "${res}": expected 5s, 1m or 5m`);
    if (host) {
      const h = String(host).toLowerCase();
      return { host: h, res, latest: latest(h), history: history(h, res, { limit }) };
    }
    const hosts = {};
    for (const h of knownHosts()) {
      hosts[h] = { latest: latest(h), history: history(h, res, { limit }) };
    }
    return { res, hosts };
  }

  function start() {
    if (timer) return this;
    const tick = () => {
      if (sampling) return;
      sampling = true;
      sample().catch(e => log(`hoststats: ${e.message}`)).finally(() => { sampling = false; });
    };
    tick();
    timer = setInterval(tick, intervalMs);
    timer.unref?.();
    pruneTimer = setInterval(() => { try { prune(); } catch (e) { log(`hoststats prune: ${e.message}`); } }, 60e3);
    pruneTimer.unref?.();
    return this;
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
  }

  return { sample, ingest, prune, latest, history, knownHosts, query, start, stop };
}
