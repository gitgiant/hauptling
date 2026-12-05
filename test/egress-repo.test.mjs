import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, unwatchFile, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HAUPTLING_HOME = mkdtempSync(join(tmpdir(), 'hl-egress-repo-'));
const { allowed, blockedHosts, parseMap, runEgress, setSource, validateEgress } = await import('../src/egress.mjs');
const { registerSource, unregisterSource, egressLog } = await import('../src/docker.mjs');

test('validateEgress keeps hosts and subdomain wildcards, refuses bare, single-label and public-suffix wildcards', () => {
  const r = validateEgress(['api.example.com', '*.Example.org', '*', '*.com', '*.io', '*.co.uk', '*.com.au', 'https://x.com', 'a.b/c', 'host:80', 42, '', 'localhost', '*.internal.example.co.uk']);
  assert.deepEqual(r.hosts, ['api.example.com', '*.example.org', 'localhost', '*.internal.example.co.uk']);
  assert.deepEqual(r.refused, ['*', '*.com', '*.io', '*.co.uk', '*.com.au', 'https://x.com', 'a.b/c', 'host:80', '42', '']);
  assert.deepEqual(validateEgress('nope'), { hosts: [], refused: [] });
});

test('allowed: a source\'s extra hosts add to the global rules, never replace them', () => {
  assert.equal(allowed(['a.test'], 'b.test'), false);
  assert.equal(allowed(['a.test'], 'b.test', ['b.test']), true);
  assert.equal(allowed(['a.test'], 'x.b.test', ['*.b.test']), true);
  assert.equal(allowed(['a.test'], 'a.test', ['b.test']), true);
});

test('map file: setSource adds, replaces by id or ip, removes; parseMap re-validates hosts', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'hl-map-')), 'map.json');
  setSource(f, { ip: '10.0.0.2', id: 'w1', entry: { repo: 'r', hosts: ['a.test', '*.com'] } });
  setSource(f, { ip: '10.0.0.3', id: 'w2', entry: { repo: 'r', hosts: [] } });
  setSource(f, { ip: '10.0.0.4', id: 'w1', entry: { repo: 'r', hosts: ['c.test'] } }); // w1 moved
  const m = parseMap(readFileSync(f, 'utf8'));
  assert.deepEqual([...m.keys()].sort(), ['10.0.0.3', '10.0.0.4']);
  assert.deepEqual(m.get('10.0.0.4').hosts, ['c.test']);
  setSource(f, { id: 'w2', entry: null });
  assert.deepEqual([...parseMap(readFileSync(f, 'utf8')).keys()], ['10.0.0.4']);
  assert.equal(parseMap('not json').size, 0);
});

test('registerSource writes the container IP from docker inspect; unregisterSource drops it; a docker failure is not fatal', async () => {
  const f = join(mkdtempSync(join(tmpdir(), 'hl-map-')), 'map.json');
  const dk = async (args) => { assert.equal(args[0], 'inspect'); assert.match(args[2], /hauptling-int/); return { stdout: '172.20.0.5\n' }; };
  await registerSource(dk, 'c1', { id: 'agent1', repo: 'org/r', hosts: ['x.test'] }, f);
  assert.deepEqual(parseMap(readFileSync(f, 'utf8')).get('172.20.0.5'), { id: 'agent1', repo: 'org/r', hosts: ['x.test'] });
  unregisterSource('agent1', f);
  assert.equal(parseMap(readFileSync(f, 'utf8')).size, 0);
  await registerSource(async () => { throw new Error('no docker'); }, 'c1', { id: 'a' }, f);
});

test('blockedHosts: per source and since start, counted, noise left out; old-format lines ignored', () => {
  const log = [
    '2026-12-05T06:00:00.000Z BLOCK old.test w1',
    '2026-12-05T06:10:00.000Z BLOCK a.test w1',
    '2026-12-05T06:10:01.000Z BLOCK a.test w1',
    '2026-12-05T06:10:02.000Z BLOCK b.test w1',
    '2026-12-05T06:10:03.000Z BLOCK b.test w2',
    '2026-12-05T06:10:04.000Z BLOCK cdn.oaiusercontent.com w1',
    '2026-12-05T06:10:05.000Z BLOCK www.gstatic.com w1',
    '2026-12-05T06:10:06.000Z BLOCK mcp.figma.com w1',
    '2026-12-05T06:10:07.000Z BLOCK legacy.test',
    '2026-12-05T06:10:08.000Z ERROR a.test ECONNRESET',
    '2026-12-05T06:10:09.000Z BLOCK - -',
  ].join('\n');
  const since = Date.parse('2026-12-05T06:05:00Z');
  assert.equal(blockedHosts(log, 'w1', since), 'blocked hosts: a.test (2), b.test (1)');
  assert.equal(blockedHosts(log, 'w2', since), 'blocked hosts: b.test (1)');
  assert.equal(blockedHosts(log, 'w3', since), '');
  assert.match(blockedHosts(log, 'w1', 0), /old\.test \(1\)/);
  assert.equal(blockedHosts(log, 'w1', since, { top: 1 }), 'blocked hosts: a.test (2), and 1 more');
});

test('egressLog (dashboard facts) still parses lines with a source id', () => {
  const at = Date.parse('2026-12-05T07:00:00Z');
  const r = egressLog('2026-12-05T06:10:00.000Z BLOCK a.test w1\n2026-12-05T06:10:01.000Z BLOCK a.test -\n2026-12-05T06:10:02.000Z BLOCK old.test\n2026-12-05T06:10:03.000Z ERROR h.test ECONNRESET\n', at);
  assert.deepEqual(r.blocked.map(b => [b.host, b.n]), [['old.test', 1], ['a.test', 2]]);
  assert.equal(r.errors, 1);
});

/** The proxy with an empty global allowlist and a map file; an echo upstream on localhost. */
async function proxy(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-px-'));
  const allow = join(dir, 'allow.txt'), map = join(dir, 'map.json'), log = join(dir, 'egress.log');
  writeFileSync(allow, 'global.test\n');
  writeFileSync(map, '{}');
  const up = createServer(s => s.on('data', d => s.end(d))).listen(0, '127.0.0.1');
  await once(up, 'listening');
  const { server } = runEgress({ allow, map, log, port: 0 });
  await once(server, 'listening');
  t.after(() => { server.close(); up.close(); unwatchFile(allow); unwatchFile(map); });
  return { port: server.address().port, upPort: up.address().port, map, log };
}

const connectVia = (port, target) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, method: 'CONNECT', path: target });
  req.on('connect', (res, sock) => { sock.destroy(); resolve(res.statusCode); });
  req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
  req.on('error', reject);
  req.end();
});

test('proxy: a source\'s extra hosts are allowed for it only; the map reloads; BLOCK lines carry the source id', async (t) => {
  const p = await proxy(t);
  // Unknown source: global rules only, id "-".
  assert.equal(await connectVia(p.port, `127.0.0.1:${p.upPort}`), 403);
  assert.match(readFileSync(p.log, 'utf8'), /BLOCK 127\.0\.0\.1 -\n$/);
  // The container appears in the map (read at once, not after the poll): its host is allowed.
  setSource(p.map, { ip: '127.0.0.1', id: 'agent7', entry: { repo: 'r', hosts: ['127.0.0.1'] } });
  assert.equal(await connectVia(p.port, `127.0.0.1:${p.upPort}`), 200);
  // Another host is still blocked, attributed to the source.
  assert.equal(await connectVia(p.port, 'other.test:443'), 403);
  assert.match(readFileSync(p.log, 'utf8'), /BLOCK other\.test agent7\n$/);
  // Removed again: back to the global rules.
  unregisterSource('agent7', p.map);
  await new Promise(r => setTimeout(r, 2600)); // the watcher's reload
  assert.equal(await connectVia(p.port, `127.0.0.1:${p.upPort}`), 403);
  assert.match(readFileSync(p.log, 'utf8'), /BLOCK 127\.0\.0\.1 -\n$/);
});

test('validateEgress refuses public-suffix wildcards outside the short list (*.ak.us, *.k12.ak.us), keeps registrable ones', () => {
  const r = validateEgress(['*.k12.ak.us', '*.ak.us', '*.pvt.k12.ma.us', '*.example.us', '*.internal.example.us', '*.example.ak.us', '*.example.de', '*.example.co.uk']);
  assert.deepEqual(r.hosts, ['*.example.us', '*.internal.example.us', '*.example.ak.us', '*.example.de', '*.example.co.uk']);
});

test('validateEgress refuses short second-level suffix wildcards (*.sch.uk, *.nhs.uk, *.gov.uk), keeps registrable ones', () => {
  const r = validateEgress(['*.sch.uk', '*.nhs.uk', '*.gov.uk', '*.example.uk']);
  assert.deepEqual(r.hosts, ['*.example.uk']);
  assert.equal(r.refused.length, 3);
});

test('validateEgress refuses 2-label .jp wildcards (*.kyoto.jp), keeps registrable ones', () => {
  const r = validateEgress(['*.kyoto.jp', '*.example.jp', '*.example.kyoto.jp', '*.ide.kyoto.jp', '*.city.kyoto.jp', '*.example.co.jp']);
  assert.deepEqual(r.hosts, ['*.example.co.jp']);
  assert.deepEqual(r.refused, ['*.kyoto.jp', '*.example.jp', '*.example.kyoto.jp', '*.ide.kyoto.jp', '*.city.kyoto.jp']);
});
