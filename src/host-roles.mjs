/**
 * Host roles (PRD "Host stats and satellite roles", build step 2): what a host is doing for the fleet.
 *
 * - `local`: local work (a loaded worker model that is busy) runs here and no agent is left on the host.
 * - `mixed`: local work runs here while agents started earlier finish; no new agents land.
 * - `idle`: local work ended less than IDLE_MS ago; no new agents yet.
 * - `agents`: the host takes new agents (also when it serves no local model at all).
 * - `off`: paused (`hauptling satellite pause`), a role pin of `off` maps to that same pause.
 * A pin (`local|agents|mixed`) overrides what is observed; `auto` clears the pin.
 */

export const IDLE_MS = 10 * 60e3;
export const ROLE_PINS = ['local', 'agents', 'mixed', 'auto', 'off'];
const PINNED = new Set(['local', 'agents', 'mixed']);

/**
 * The role for one observation. `lastBusyEnd` is when local work last stopped (null: never, or long ago).
 * Pure: the tracker below supplies the state and the clock.
 * @param {{ pin?: string|null, paused?: boolean, loaded: boolean, busy: boolean, agentsLive: number,
 *   lastBusyEnd?: number|null, now: number, idleMs?: number }} o
 * @returns {'local'|'mixed'|'idle'|'agents'|'off'}
 */
export function decideRole({ pin = null, paused = false, loaded, busy, agentsLive, lastBusyEnd = null, now, idleMs = IDLE_MS }) {
  if (paused) return 'off';
  if (PINNED.has(pin)) return pin;
  if (busy) return agentsLive > 0 ? 'mixed' : 'local';
  if (loaded && lastBusyEnd != null && now - lastBusyEnd < idleMs) return 'idle';
  return 'agents';
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Local model endpoints are configured and probed by the hub, so their load is read from `local.list()`, not from
 * a satellite's own stats. An endpoint counts for a host when its URL names that host; the hub's own endpoints also
 * count when they are on loopback. An endpoint is busy while a request is in flight or a local worker holds it
 * (`holding`: endpoint names with a live worker, between requests too), so the role does not flap per request.
 * @param {string} host lower-case host name
 * @param {Array<{ name?: string, url?: string, busy?: boolean, models?: Array<{ loaded?: boolean }> }>} endpoints
 * @param {{ isHub?: boolean, holding?: Set<string> }} [opts]
 * @returns {{ busy: boolean, loaded: boolean }}
 */
export function endpointLoadOn(host, endpoints = [], { isHub = false, holding = new Set() } = {}) {
  let busy = false;
  let loaded = false;
  for (const e of endpoints) {
    let h;
    try { h = new URL(e?.url).hostname.toLowerCase(); } catch { continue; }
    if (!(h === host || (isHub && LOOPBACK.has(h)))) continue;
    busy ||= holding.has(e.name); // in-flight requests alone (decision calls) do not make a host local
    loaded ||= (e.models ?? []).some(m => m?.loaded === true);
  }
  return { busy, loaded };
}

/**
 * Keeps each host's last observed role and when its local work last ended. `observe` is called on every
 * stats sample; it reports whether the role changed (the first observation is not a change).
 * @param {{ clock?: () => number, idleMs?: number }} [opts]
 */
export function createRoleTracker({ clock = () => Date.now(), idleMs = IDLE_MS } = {}) {
  const state = new Map(); // host -> { role, busy, lastBusyEnd }

  function observe(host, { pin = null, paused = false, loaded = false, busy = false, agentsLive = 0 } = {}) {
    const now = clock();
    const prev = state.get(host) ?? { role: null, busy: false, lastBusyEnd: null };
    const lastBusyEnd = prev.busy && !busy ? now : prev.lastBusyEnd;
    const role = decideRole({ pin, paused, loaded, busy, agentsLive, lastBusyEnd, now, idleMs });
    state.set(host, { role, busy, lastBusyEnd });
    return { host, role, from: prev.role, changed: prev.role !== null && prev.role !== role };
  }

  /** The last observed role, or null before the first observation. */
  const get = (host) => state.get(host)?.role ?? null;
  const forget = (host) => state.delete(host);
  return { observe, get, forget };
}
