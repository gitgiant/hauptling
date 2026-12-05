import { createServer, request as httpRequest } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import { appendFileSync, readFileSync, renameSync, statSync, watchFile, writeFileSync } from 'node:fs';

/*
 * Egress proxy, run in the `hauptling-egress` container: the only way out of the internal network.
 *   :3128   HTTP proxy. CONNECT host:port (HTTPS) and absolute-URI HTTP, allowed only for hosts
 *           on the allowlist ("example.com" exact, "*.example.com" subdomains). Blocked → 403, logged.
 *   :47800  plain TCP relay to the host broker (workers' HAUPTLING_BROKER points here).
 * A socket error ends only its own tunnel (logged as ERROR host code).
 */

export function parseAllow(text) {
  return text.split('\n').map(l => l.replace(/#.*/, '').trim().toLowerCase()).filter(Boolean);
}

/**
 * A repo's `egress` list from hauptling.json (read from the base branch): → { hosts, refused }. Refused: not a string,
 * bare `*`, a wildcard over a single label or a public suffix (`*.com`, `*.co.uk`), a host with a scheme, path or port.
 */
// Registry-run second levels under a .us state (k12.ak.us): a wildcard over one spans unrelated registrants.
const US_SUB = new Set(['k12', 'cc', 'lib', 'state', 'pvt', 'tec', 'dni', 'fed', 'isa', 'kids', 'nsn', 'chtr', 'paroch', 'ci', 'mus']);
const SUFFIX2 = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'sch', 'ltd', 'plc', 'nhs', 'mil', 'info', 'biz', 'gob', 'gv', 'ed', 'id', 'ad']);
// .jp wildcards: only under a Japanese organisation-type second level (example.co.jp); prefecture and city suffixes (ide.kyoto.jp) refused.
const JP_ORG = new Set(['co', 'or', 'ne', 'ac', 'go', 'ed', 'ad', 'gr', 'lg']);
export function validateEgress(list) {
  const hosts = [], refused = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const h = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/\.$/, '') : '';
    const name = h.startsWith('*.') ? h.slice(2) : h;
    const labels = name.split('.');
    const wild = h.startsWith('*.');
    const tld = labels[labels.length - 1], sld = labels[labels.length - 2] || '';
    // No public-suffix list here: refuse what looks like a suffix. co.uk, com.au; ak.us, k12.ak.us (registry sublevels of a .us state); other two-letter second levels directly under a ccTLD; any 2-label .jp wildcard (prefecture suffixes: *.kyoto.jp).
    const usSub = tld === 'us' && sld.length === 2 && (labels.length === 2 || (labels.length === 3 && US_SUB.has(labels[0])) || (labels.length === 4 && labels[1] === 'k12' && US_SUB.has(labels[0])));
    const suffix = (tld.length === 2 && SUFFIX2.has(sld) && labels.length === 2) || usSub || (tld === 'jp' && !(labels.length >= 3 && JP_ORG.has(sld))) || (tld.length === 2 && sld.length <= 3 && labels.length === 2);
    const ok = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(name) && (!wild || (labels.length >= 2 && !suffix));
    if (ok) hosts.push(h); else refused.push(String(raw));
  }
  return { hosts, refused };
}

/** The container map file: { "<ip>": { id, repo, hosts } } → Map. Unreadable or invalid: empty. */
export function parseMap(text) {
  try {
    const o = JSON.parse(text);
    return new Map(Object.entries(o && typeof o === 'object' ? o : {}).filter(([, v]) => v && typeof v.id === 'string')
      .map(([ip, v]) => [ip, { id: v.id, repo: v.repo || '', hosts: validateEgress(v.hosts).hosts }]));
  } catch { return new Map(); }
}

/** Adds (or with `entry` null removes) container `ip` / agent or job `id` in the map file, atomically. */
export function setSource(file, { ip, id, entry }) {
  let o = {};
  try { o = JSON.parse(readFileSync(file, 'utf8')) || {}; } catch {}
  for (const [k, v] of Object.entries(o)) if (k === ip || v?.id === id) delete o[k];
  if (entry && ip) o[ip] = { id, ...entry };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(o));
  renameSync(tmp, file);
}

/**
 * "blocked hosts: a.example (12), b.example (1)" from the BLOCK lines of source `id` since `since` (ms), most
 * blocked first, minus NOISE; '' when none. Lines: "<ISO time> BLOCK <host> <id>".
 */
export const NOISE = ['*.oaiusercontent.com', 'lh3.googleusercontent.com', 'www.gstatic.com', '*.datadoghq.com', 'mcp.figma.com', 'cdn.playwright.dev'];
export function blockedHosts(text, id, since = 0, { top = 10, noise = NOISE } = {}) {
  const n = new Map();
  for (const line of String(text).split('\n')) {
    const [time, verdict, host, who] = line.split(' ');
    if (verdict !== 'BLOCK' || who !== id || !(Date.parse(time) >= since) || allowed(noise, host)) continue;
    n.set(host, (n.get(host) || 0) + 1);
  }
  const list = [...n].sort((a, b) => b[1] - a[1]).slice(0, top);
  return list.length ? `blocked hosts: ${list.map(([h, c]) => `${h} (${c})`).join(', ')}${n.size > top ? `, and ${n.size - top} more` : ''}` : '';
}

const ipOf = (sock) => String(sock?.remoteAddress || '').replace(/^::ffff:/, '');

export function allowed(rules, host, extra = []) {
  host = String(host).toLowerCase().replace(/\.$/, '');
  return [...rules, ...extra].some(r => (r.startsWith('*.') ? host.endsWith(r.slice(1)) && host.length > r.length - 1 : host === r));
}

export function runEgress({ allow, map, log, relay, port = 3128, relayPort = 47800 }) {
  let rules = parseAllow(readFileSync(allow, 'utf8'));
  watchFile(allow, { interval: 2000 }, () => { try { rules = parseAllow(readFileSync(allow, 'utf8')); } catch {} });
  let sources = new Map();
  const load = () => { try { sources = parseMap(readFileSync(map, 'utf8')); } catch { sources = new Map(); } };
  if (map) {
    load();
    watchFile(map, { interval: 2000 }, load);
  }
  // A container that just started may not be in the map yet (the watch polls): an unknown source reloads it first.
  // A reused IP must not keep the previous container's rules: the map is re-read whenever its file changed (checked per call).
  let stamp = '';
  const fresh = () => { try { const st = statSync(map); const s = `${st.mtimeMs}:${st.size}`; if (s !== stamp) { stamp = s; load(); } } catch { /* keep */ } };
  const who = (sock) => { const ip = ipOf(sock); if (map) { fresh(); if (!sources.has(ip)) load(); } return sources.get(ip); };
  const ok = (host, sock) => allowed(rules, host, who(sock)?.hosts);
  const note = (verdict, host, sock) => { if (log) try { appendFileSync(log, `${new Date().toISOString()} ${verdict} ${host}${verdict === 'BLOCK' ? ` ${who(sock)?.id || '-'}` : ''}\n`); } catch {} };

  const fail = (host, e) => {
    const line = `${host} ${e?.code || e?.message || 'error'}`;
    note('ERROR', line);
    console.error(`egress: ${line}`);
  };
  /**
   * One tunnel's or request's parts: an error on any of them destroys all of them and logs one line.
   * Every socket, request and response must pass through here: an unheard 'error' kills the process.
   */
  const guard = (host) => {
    const parts = [];
    let failed = false;
    return (part) => {
      parts.push(part);
      part.on('error', (e) => {
        if (!failed) { failed = true; fail(host, e); }
        for (const p of parts) p.destroy();
      });
      return part;
    };
  };

  const server = createServer((req, res) => {
    // Absolute-URI HTTP (apt mirrors etc.).
    let url;
    try { url = new URL(req.url); } catch {}
    const add = guard(url?.hostname || '-');
    add(req); add(res);
    if (!url) { res.writeHead(400); return res.end('absolute URL required'); }
    if (!ok(url.hostname, req.socket)) { note('BLOCK', url.hostname, req.socket); res.writeHead(403); return res.end(`hauptling egress: ${url.hostname} is not on the allowlist\n`); }
    const bad = (e) => {
      fail(url.hostname, e);
      if (res.headersSent) return res.destroy(); // mid-body: cut it, so the client can't take it as complete
      res.writeHead(502);
      res.end();
    };
    let up;
    try {
      up = httpRequest({ host: url.hostname, port: url.port || 80, path: url.pathname + url.search, method: req.method, headers: req.headers }, (r) => {
        r.on('error', (e) => { fail(url.hostname, e); res.destroy(); });
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
    } catch (e) { return bad(e); }
    let gone = false; // the client left first: the upstream error that follows is ours
    res.on('close', () => { if (!res.writableFinished) { gone = true; up.destroy(); } });
    up.on('error', (e) => { if (!gone) bad(e); });
    req.pipe(up);
  });
  server.on('connect', (req, sock, head) => {
    const [host, p] = req.url.split(':');
    const add = guard(host);
    add(sock); // first: a refused client can reset too
    if (!ok(host, sock)) {
      note('BLOCK', host, sock);
      sock.end('HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nhauptling egress: host not on the allowlist\n');
      return;
    }
    let up;
    try { up = connect(Number(p) || 443, host); } catch (e) { fail(host, e); return sock.destroy(); } // port out of range
    add(up).once('connect', () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(sock); sock.pipe(up);
    });
  });
  server.on('clientError', (e, sock) => {
    fail('client', e);
    if (sock.writable && e.code !== 'ECONNRESET') sock.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
    else sock.destroy();
  });
  server.listen(port, '0.0.0.0');

  let relayServer = null;
  if (relay) {
    const [rh, rp] = relay.split(':');
    relayServer = createTcpServer((sock) => {
      const add = guard('relay');
      add(sock);
      const up = add(connect(Number(rp), rh));
      sock.pipe(up); up.pipe(sock);
    }).listen(relayPort, '0.0.0.0');
  }
  return { server, relayServer };
}

/** Last resort for the proxy process: log and keep serving. A failed listen still exits, so Docker restarts it. */
export function keepServing(proc = process) {
  proc.on('uncaughtException', (e) => {
    console.error(`egress: uncaught ${e?.stack || e}`);
    if (e?.syscall === 'listen') proc.exit(1);
  });
}
