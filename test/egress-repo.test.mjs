import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, unwatchFile, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HAUPTLING_HOME = mkdtempSync(join(tmpdir(), 'hl-egress-repo-'));
const { allowed, blockedHosts, parseMap, runEgress, setSource, validateEgress } = await import('../src/egress.mjs');
const { dockerHost, registerSource, unregisterSource, egressLog } = await import('../src/docker.mjs');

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

test('wildcard typo guard accepts longer country-code domains and deeper suffixes', () => {
  const refused = ['*', '*.com', '*.co.uk', '*.com.br', '*.sch.uk', '*.ak.us'];
  const hosts = ['*.example.co.jp', '*.internal.example.us', '*.floripa.br', '*.example.kyoto.jp', '*.k12.ak.us', '*.kyoto.jp', '*.pvt.k12.ma.us', '*.example.us'];
  assert.deepEqual(validateEgress([...refused, ...hosts]), { hosts, refused });
});

async function testJobLaunch(id, { failStart = false, failInspect = false, failCreate = false } = {}) {
  const url = mkdtempSync(join(tmpdir(), 'hl-test-launch-'));
  const git = (...args) => execFileSync('git', ['-C', url, ...args]);
  git('init', '--quiet');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--quiet', '--allow-empty', '-m', 'fixture');
  const home = process.env.HAUPTLING_HOME;
  const map = join(home, 'egress', 'map.json');
  const ip = '172.19.0.20';
  const calls = [];
  let sourceAtStart;
  const host = dockerHost({
    testNetwork: async () => {},
    testImage: async () => 'repo-image',
    docker: async (args) => {
      calls.push(args);
      const cmd = args[0];
      if (cmd === 'create') {
        if (!args.includes('test-exec')) return { stdout: 'network-id\n' };
        if (failCreate) throw new Error('name already in use');
        return { stdout: 'test-id\n' };
      }
      if (cmd === 'inspect') {
        if (failInspect) throw new Error('inspect failed');
        return { stdout: ip };
      }
      if (cmd === 'start' && args[1] === 'test-id') {
        sourceAtStart = existsSync(map) ? JSON.parse(readFileSync(map, 'utf8'))[ip] : undefined;
        if (failStart) throw new Error('start failed');
        writeFileSync(join(home, 'jobs', `${id}-artifacts`, 'report.json'), '{"status":"pass"}');
      }
      return { stdout: '' };
    },
  });
  try {
    const report = await host.runTestJob({ id, url, sha: 'HEAD', repo: 'org/r' }, { egress: ['extra.example'] });
    const sourceAfter = existsSync(map) ? JSON.parse(readFileSync(map, 'utf8'))[ip] : undefined;
    return { calls, report, sourceAtStart, sourceAfter };
  } finally {
    rmSync(url, { recursive: true, force: true });
  }
}

test('test-exec starts with the source for its network already registered', async () => {
  const { calls, report, sourceAtStart } = await testJobLaunch('t_registered');
  assert.equal(report.status, 'pass', report.notes);
  assert.deepEqual(sourceAtStart, { id: 't_registered', repo: 'org/r', hosts: ['extra.example'] });
  const create = calls.findIndex(args => args[0] === 'create' && args.includes('test-exec'));
  const inspect = calls.findIndex(args => args[0] === 'inspect');
  const start = calls.findIndex(args => args[0] === 'start' && args.at(-1) === 'test-id');
  assert.ok(create < inspect && inspect < start);
  assert.equal(calls[create][calls[create].indexOf('--network') + 1], 'container:network-id');
  assert.equal(calls[inspect].at(-1), 'network-id');
});

test('a failed test launch removes only the containers it created by ID', async () => {
  const started = await testJobLaunch('t_start_failed', { failStart: true });
  assert.match(started.report.notes, /start failed/);
  assert.equal(started.sourceAfter, undefined);
  assert.deepEqual(started.calls.filter(args => args[0] === 'rm'), [
    ['rm', '-f', 'test-id'],
    ['rm', '-f', 'network-id'],
  ]);
  const created = await testJobLaunch('t_create_failed', { failCreate: true });
  assert.match(created.report.notes, /name already in use/);
  assert.deepEqual(created.calls.filter(args => args[0] === 'rm'), [['rm', '-f', 'network-id']]);
});

test('the test container never starts if its source cannot be registered', async () => {
  const { calls, report } = await testJobLaunch('t_unregistered', { failInspect: true });
  assert.match(report.notes, /inspect failed/);
  assert.ok(!calls.some(args => args[0] === 'start' && args[1] === 'test-id'));
});
