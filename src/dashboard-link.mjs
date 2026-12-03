/** The dashboard's sign-in link (PRD "Dashboard link for other hosts"); `tailnetUrl` is also cached by the broker for `/dash/board`. */
import { execFile } from 'node:child_process';

const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];

/** `--host H`: a name (→ https) or a full http(s) URL, without trailing slashes. */
export function hostBase(host) {
  return (/^https?:\/\//i.test(host) ? host : `https://${host}`).replace(/\/+$/, '');
}

/** The HTTPS URL in `tailscale serve status --json` whose `/` proxies to this loopback port, or null. */
export function serveUrl(json, port) {
  let status;
  try { status = JSON.parse(json); } catch { return null; }
  // `tailscale serve` without --bg is listed under Foreground, per session.
  for (const config of [status, ...Object.values(status?.Foreground || {})]) {
    for (const [name, web] of Object.entries(config?.Web || {})) {
      const at = /^(.+):(\d+)$/.exec(name);
      if (!at || !config.TCP?.[at[2]]?.HTTPS || !proxiesTo(web?.Handlers?.['/']?.Proxy, port)) continue;
      return `https://${at[1]}${at[2] === '443' ? '' : `:${at[2]}`}`;
    }
  }
  return null;
}

function proxiesTo(target, port) {
  if (typeof target !== 'string') return false;
  try {
    const u = new URL(target.includes('://') ? target : `http://${target}`);
    return u.protocol === 'http:' && LOOPBACK.includes(u.hostname) && Number(u.port || 80) === port && u.pathname === '/';
  } catch { return false; }
}

/** Resolves a command's stdout; null when it is missing, fails or takes longer than `timeout`. */
export function runQuiet(bin, argv, { timeout = 2000 } = {}) {
  return new Promise(resolve => {
    try {
      const child = execFile(bin, argv, { encoding: 'utf8', timeout, killSignal: 'SIGKILL' }, (error, stdout) => resolve(error ? null : stdout));
      child.stdin?.end();
    } catch { resolve(null); }
  });
}

/** This machine's `tailscale serve` URL for the port (under WSL, Windows' tailscale.exe too), or null. */
export async function tailnetUrl(port, { run = runQuiet } = {}) {
  for (const bin of ['tailscale', 'tailscale.exe']) {
    const url = serveUrl(await run(bin, ['serve', 'status', '--json']), port);
    if (url) return url;
  }
  return null;
}

/**
 * `url`: the broker's loopback URL. → `{ base, link, local }`: the link to open or print, and the loopback link too
 * when `link` is the tailnet one (else null).
 */
export async function dashboardLinks({ token, url, host, run }) {
  const sign = (base) => `${base}/?k=${token}`;
  if (host) { const base = hostBase(host); return { base, link: sign(base), local: null }; }
  const tailnet = await tailnetUrl(Number(new URL(url).port || 80), { run });
  const base = tailnet || url;
  return { base, link: sign(base), local: tailnet ? sign(url) : null };
}
