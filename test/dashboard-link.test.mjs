import test from 'node:test';
import assert from 'node:assert/strict';
import { cliArgs } from '../src/cliargs.mjs';
import { dashboardLinks, hostBase, runQuiet, serveUrl, tailnetUrl } from '../src/dashboard-link.mjs';

const url = 'http://127.0.0.1:47800';
const serve = (proxy, { name = 'box.tail1.ts.net:443', tcp = { HTTPS: true }, path = '/' } = {}) =>
  JSON.stringify({ TCP: { [name.split(':')[1]]: tcp }, Web: { [name]: { Handlers: { [path]: { Proxy: proxy } } } } });

test('--host takes a value, except where it is a bare switch', () => {
  for (const cmd of ['dashboard', 'delegator', 'spawn']) {
    for (const argv of [['--host', 'box.ts.net'], ['--host=box.ts.net']]) {
      const a = cliArgs(cmd, [...argv, '--print']);
      assert.deepEqual([a.host, a.print, a._], ['box.ts.net', true, []]);
    }
  }
  assert.throws(() => cliArgs('dashboard', ['--host', '--print']), /--host needs a value/);
  assert.equal(cliArgs('test', ['request', '--host', '--timeout', '60']).host, true);
  assert.deepEqual(cliArgs('usage', ['claude', '--host']), { _: ['claude'], host: true });
  assert.equal(cliArgs('setup', ['--no-host']).noHost, true);
});

test('--host becomes the link base; an http(s):// prefix is kept', async () => {
  assert.equal(hostBase('box.ts.net'), 'https://box.ts.net');
  assert.equal(hostBase('https://box.ts.net/'), 'https://box.ts.net');
  assert.equal(hostBase('http://10.0.0.2:47800'), 'http://10.0.0.2:47800');
  const run = () => assert.fail('--host needs no lookup');
  assert.deepEqual(await dashboardLinks({ token: 'T', url, host: 'box.ts.net', run }), { base: 'https://box.ts.net', link: 'https://box.ts.net/?k=T', local: null });
});

test('serve status: the HTTPS handler proxying to the broker port', () => {
  assert.equal(serveUrl(serve(url), 47800), 'https://box.tail1.ts.net');
  assert.equal(serveUrl(serve('http://localhost:47800/', { name: 'box.tail1.ts.net:8443' }), 47800), 'https://box.tail1.ts.net:8443');
  assert.equal(serveUrl(JSON.stringify({ Foreground: { s1: JSON.parse(serve(url)) } }), 47800), 'https://box.tail1.ts.net');
  assert.equal(serveUrl(serve('http://127.0.0.1:3000'), 47800), null);
  assert.equal(serveUrl(serve('http://10.0.0.2:47800'), 47800), null);
  assert.equal(serveUrl(serve(url, { path: '/other' }), 47800), null);
  assert.equal(serveUrl(serve(url, { tcp: { HTTP: true } }), 47800), null);
  for (const json of ['{}', 'null', 'not json', null]) assert.equal(serveUrl(json, 47800), null);
});

test('a serving tailscale gives the tailnet link and the loopback one; tailscale.exe is tried too', async () => {
  const asked = [];
  const run = async (bin, argv) => { asked.push([bin, ...argv].join(' ')); return bin === 'tailscale.exe' ? serve(url) : null; };
  assert.deepEqual(await dashboardLinks({ token: 'T', url, run }), { base: 'https://box.tail1.ts.net', link: 'https://box.tail1.ts.net/?k=T', local: `${url}/?k=T` });
  assert.deepEqual(asked, ['tailscale serve status --json', 'tailscale.exe serve status --json']);
});

test('no serve or no tailscale: the loopback link only', async () => {
  for (const out of [null, '{}']) {
    assert.deepEqual(await dashboardLinks({ token: 'T', url, run: async () => out }), { base: url, link: `${url}/?k=T`, local: null });
  }
  assert.equal(await tailnetUrl(47800, { run: (_, argv) => runQuiet('hauptling-no-such-binary', argv) }), null);
});

test('a missing, failing or slow command gives null', async () => {
  assert.equal(await runQuiet('hauptling-no-such-binary', []), null);
  assert.equal(await runQuiet(process.execPath, ['-e', 'process.exit(1)']), null);
  assert.equal(await runQuiet(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeout: 200 }), null);
  assert.equal(await runQuiet(process.execPath, ['-e', 'process.stdout.write("ok")']), 'ok');
});
