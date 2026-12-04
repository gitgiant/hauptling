import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));
const run = (args) => execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });

test('the CLI loads and `local --help` / `satellite --help` print that command usage', () => {
  assert.match(run(['local', '--help']), /^local /m);
  assert.match(run(['satellite', '--help']), /^satellite join/m);
});

test('`start-now --help` prints its usage without calling the broker', () => {
  assert.match(run(['start-now', '--help']), /^start-now AGENT/m);
});

test('review help names the required severities for new findings', () => {
  for (const args of [['--help'], ['review', '--help'], ['review', 'changes', '--help']]) {
    assert.match(run(args), /Each new finding requires severity blocking or minor\./);
  }
});

test('spawn help documents repeatable gate checks', () => {
  assert.match(run(['spawn', '--help']), /--check/);
});

test('improve approve sends the selected vendor, model and effort to the broker', async (t) => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.url, JSON.parse(body)]);
    res.end(JSON.stringify({ result: { proposal: 'ip_test', worker: 'worker', vendor: 'claude', model: 'sonnet-5-5', state: 'queued' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const args = ['improve', 'approve', 'ip_test', '--vendor', 'claude', '--model', 'sonnet-5-5', '--effort', 'high'];
  const { stdout } = await promisify(execFile)(process.execPath, [BIN, ...args], {
    env: { ...process.env, HAUPTLING_BROKER: `http://127.0.0.1:${server.address().port}`, HAUPTLING_TOKEN: 'test' },
  });
  assert.match(stdout, /ip_test approved: worker \(claude sonnet-5-5\)/);
  assert.deepEqual(requests, [['/api/improve.approve', { proposal: 'ip_test', vendor: 'claude', model: 'sonnet-5-5', effort: 'high' }]]);
});
