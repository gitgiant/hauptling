// PRD "Decided (2026-12-04)": the broker binds the docker0 address when docker0 appears after it started.
import test from 'node:test';
import assert from 'node:assert/strict';
import { watchDocker0 } from '../src/server.mjs';

const docker0 = (address) => ({ docker0: [{ family: 'IPv4', address }] });
const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

test('docker0 present at the first check: binds once and no timer keeps re-checking', async (t) => {
  const calls = [];
  const stop = watchDocker0({
    networkInterfaces: () => docker0('172.17.0.1'),
    listen: async (addr) => { calls.push(addr); },
    intervalMs: 10,
  });
  t.after(stop);
  await tick(60); // several intervals pass
  assert.deepEqual(calls, ['172.17.0.1'], 'bound once, then the re-checks stopped');
});

test('docker0 appearing on the 2nd check: binds once, on the address the check found', async (t) => {
  let checks = 0;
  const calls = [];
  const stop = watchDocker0({
    networkInterfaces: () => (++checks < 2 ? {} : docker0('172.18.0.1')),
    listen: async (addr) => { calls.push(addr); },
    intervalMs: 10,
  });
  t.after(stop);
  await tick(80);
  assert.equal(checks >= 2, true, 'the first check found nothing, so the timer ran');
  assert.deepEqual(calls, ['172.18.0.1'], 'bound on the second check and not again after');
});

test('a listen error is reported and the next check retries until it succeeds', async (t) => {
  const errors = [];
  const calls = [];
  let fail = true;
  const stop = watchDocker0({
    networkInterfaces: () => docker0('172.17.0.1'),
    listen: async () => {
      if (fail) { fail = false; throw Object.assign(new Error('bind failed'), { code: 'EADDRINUSE' }); }
      calls.push('bound');
    },
    onError: (e) => errors.push(e.code ?? e.message),
    intervalMs: 10,
  });
  t.after(stop);
  await tick(60);
  assert.deepEqual(errors, ['EADDRINUSE'], 'the error is reported, not swallowed');
  assert.deepEqual(calls, ['bound'], 'the retry after the error binds, and stops after that');
  const settled = calls.length;
  await tick(40);
  assert.equal(calls.length, settled, 'no re-check once bound');
});