// Host switcher, Host info and role pins (PRD "Host stats and satellite roles", "Where it shows"). Pure: no DOM.

/** The role pins a host can be given (`satellite role HOST PIN`); `off` is the pause, shown by its own button. */
export const ROLE_PINS = ['local', 'agents', 'mixed', 'auto'];

/** The metrics a host row shows, in order: key in a stats summary or history sample, and its label. */
export const HOST_METRICS = [
  { key: 'cpu', label: 'CPU' },
  { key: 'gpu', label: 'GPU' },
  { key: 'mem', label: 'Mem' },
  { key: 'vram', label: 'VRAM' },
];

/** A host's short commit and, when it is not current, why: "abc1234 · behind hub". */
export function versionLabel(v) {
  return v?.short || v?.status ? [v.short, v.status].filter(Boolean).join(' · ') : '–';
}

/** A role as the badge reads it: `off` is a paused host. Missing role (offline, or not known yet) reads as `–`. */
export function roleLabel(role) {
  if (!role) return '–';
  return role === 'off' ? 'paused' : role;
}

/** The badge's CSS class: one per role, so the colour can say what the host takes. */
export function roleClass(role) {
  return role ? `role-${role}` : 'role-none';
}

/** The pin buttons, with the one in force marked. `pin` is the stored pin (null when automatic). */
export function pinButtons(pin) {
  return ROLE_PINS.map(p => ({ pin: p, label: p === 'auto' ? 'Auto' : p[0].toUpperCase() + p.slice(1), current: (pin ?? 'auto') === p }));
}

/** A percentage as text: `42%`, or `–` when the reading is missing. */
export function pctText(v) {
  return v == null ? '–' : `${Math.round(v)}%`;
}

/** The temperature as text (°C), or `–` when no sensor can be read (WSL has no CPU sensor). */
export function tempText(v) {
  return v == null ? '–' : `${Math.round(v)} °C`;
}

/**
 * One metric's history as numbers for a sparkline. `history` rows are stored samples (`cpu`, `mem`, `gpu.util`,
 * `gpu.vramPct`); a missing reading is dropped, so the line skips it instead of drawing a zero.
 * @param {Array<object>} history
 * @param {'cpu'|'mem'|'gpu'|'vram'} key
 * @returns {number[]}
 */
export function historyPoints(history, key) {
  const pick = {
    cpu: (r) => r.cpu,
    mem: (r) => r.mem,
    gpu: (r) => r.gpu?.util,
    vram: (r) => r.gpu?.vramPct,
  }[key];
  const out = [];
  for (const r of history || []) {
    const v = pick ? pick(r) : null;
    if (v != null) out.push(v);
  }
  return out;
}

/** A gauge's colour step, as the hub's gauges use it: 75 % warns, 90 % is full. */
export function levelOf(pct) {
  return pct == null ? '' : pct >= 90 ? 'full' : pct >= 75 ? 'warn' : '';
}

/** The gauges of Host info for a satellite, from its headline summary: label, pct, level and text. */
export function hostGauges(summary) {
  const s = summary || {};
  return [
    { label: 'CPU', pct: s.cpu ?? null, text: pctText(s.cpu) },
    { label: 'Memory', pct: s.mem ?? null, text: pctText(s.mem) },
    { label: 'GPU', pct: s.gpu ?? null, text: pctText(s.gpu) },
    { label: 'VRAM', pct: s.vram ?? null, text: pctText(s.vram) },
    { label: 'Hottest', pct: null, text: tempText(s.temp) },
  ].map(g => ({ ...g, level: levelOf(g.pct) }));
}

/**
 * The hosts in switcher order: the hub first, then satellites by name; each with its role, headline summary and
 * history from `GET /dash/host-stats`. `hosts` is that reply's `hosts` map.
 */
export function switcherRows(reply) {
  const roles = reply?.roles || {};
  return Object.entries(reply?.hosts || {}).map(([name, v]) => ({
    name,
    role: roles[name] ?? null,
    summary: v.summary ?? null,
    history: v.history || [],
  }));
}
