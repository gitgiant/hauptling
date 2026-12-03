import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIGEST_MAX, createDecide, createRun, digest, execFlow, flowDir, flowStatus, headline, readLedger, sh, startFlow } from '../src/flow.mjs';
import { flowLabel, headline as boardLine } from '../src/dashboard.mjs';

const BIN = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'hl-flow-'));
const fast = { concurrency: 8, timeout: 60, retries: 0, idempotentRetries: 2, abortAfter: 20, threshold: 0.8, backoffMs: 1 };
const run = (dir, defaults = fast) => createRun({ dir, defaults });

test('map records every item, keeps results out of the return path, and a second run skips what is ok', async () => {
  const dir = tmp();
  let calls = 0;
  const work = async (n) => { calls++; if (n % 5 === 0) throw new Error(`bad ${n}`); return n > 40 ? { big: 'x'.repeat(400) } : n * 2; };
  const a = run(dir);
  const out = await a.api.map(Array.from({ length: 50 }, (_, i) => i + 1), work);
  assert.equal(calls, 50);
  assert.deepEqual(a.counts(), { total: 50, ok: 40, failed: 10, look: 0, done: 50, pending: 0 });
  assert.deepEqual(out[0], { key: 'map1/1', status: 'ok', value: 2, error: undefined });
  assert.equal(out[4].error, 'bad 5');
  const ledger = readLedger(dir);
  assert.equal(ledger.size, 50);
  assert.match(ledger.get('map1/41').out, /^out\/\d+\.json$/); // a large result goes to a file
  assert.equal(ledger.get('map1/1').value, 2);

  calls = 0;
  const b = run(dir);
  const again = await b.api.map(Array.from({ length: 50 }, (_, i) => i + 1), async (n) => { calls++; return n * 2; });
  assert.equal(calls, 10); // only the failed ones
  assert.deepEqual(b.counts(), { total: 50, ok: 50, failed: 0, look: 0, done: 50, pending: 0 });
  assert.deepEqual(again[40].value, { big: 'x'.repeat(400) }); // a skipped item returns its stored result
});

test('concurrency is bounded and clamped to the maximum', async () => {
  let live = 0, peak = 0;
  const fn = async () => { peak = Math.max(peak, ++live); await new Promise(r => setTimeout(r, 5)); live--; };
  await run(tmp()).api.map(Array.from({ length: 30 }, (_, i) => i), fn, { concurrency: 3 });
  assert.equal(peak, 3);
  peak = 0;
  await createRun({ dir: tmp(), defaults: fast, limits: { concurrency: 4, timeout: 600, retries: 5 } }).api.map(Array.from({ length: 30 }, (_, i) => i), fn, { concurrency: 99 });
  assert.equal(peak, 4);
});

test('retries only when asked, never after fail() or an unsure judgment; an item times out', async () => {
  const tries = new Map();
  const flaky = async (k) => { tries.set(k, (tries.get(k) || 0) + 1); if (tries.get(k) < 3) throw new Error('flaky'); return 'ok'; };
  const r = run(tmp());
  assert.equal((await r.api.map(['a'], flaky))[0].status, 'failed'); // no retries by default
  assert.equal(tries.get('a'), 1);
  const [b] = await r.api.map(['b'], flaky, { idempotent: true });
  assert.equal(b.status, 'ok');
  assert.equal(tries.get('b'), 3);
  let n = 0;
  const [c] = await r.api.map(['c'], async () => { n++; r.api.fail('not wanted'); }, { idempotent: true });
  assert.deepEqual([c.status, c.error, n], ['failed', 'not wanted', 1]);
  const [d] = await r.api.map(['d'], (x) => r.api.decide.choice(x, { yes: /^y/, no: /^n/ }), { idempotent: true });
  assert.deepEqual([d.status, d.error], ['look', 'no option matched']);
  const t0 = Date.now();
  const [e] = await r.api.map(['e'], () => r.api.sh('sleep 5'), { timeout: 0.2 });
  assert.equal(e.error, 'timeout after 0.2s');
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(r.counts().look, 1);
});

test('a flow whose first 20 items all fail stops; the rest are not attempted', async () => {
  const r = run(tmp());
  let calls = 0;
  await assert.rejects(r.api.map(Array.from({ length: 200 }, (_, i) => i), async () => { calls++; throw new Error('down'); }, { concurrency: 4 }), /first \d+ items all failed/);
  assert.ok(calls >= 20 && calls <= 24, `calls ${calls}`);
  assert.equal(r.aborted, true);
  assert.equal(r.counts().pending, 200 - calls);
  await assert.rejects(r.api.map([1], async () => 1), /aborted/);
  // One success among the first 20 keeps it going.
  const ok = run(tmp());
  await ok.api.map(Array.from({ length: 60 }, (_, i) => i), async (i) => { if (i) throw new Error('x'); });
  assert.equal(ok.counts().failed, 59);
});

test('sh: string through bash, array as argv, non-zero exit throws unless check is off', async () => {
  assert.equal((await sh('echo $((1+2))')).stdout, '3\n');
  assert.equal((await sh(['echo', '$HOME; rm -rf x'])).stdout, '$HOME; rm -rf x\n'); // no shell
  await assert.rejects(sh('echo nope >&2; exit 3'), /^Error: exit 3: nope$/);
  assert.equal((await sh('exit 3', { check: false })).code, 3);
  assert.equal((await sh('cat', { input: 'in' })).stdout, 'in');
  await assert.rejects(sh(['no-such-command-here']), /ENOENT/);
});

test('decide: code tests give typed answers with probability 1', async () => {
  const d = createDecide();
  assert.deepEqual(await d.yesno('an error', /error/), { answer: true, p: 1 });
  assert.deepEqual(await d.yesno(3, (n) => n > 5), { answer: false, p: 1 });
  assert.deepEqual(await d.choice('warn: x', { error: /^err/, warning: { when: /^warn/, means: 'a warning line' } }), { answer: 'warning', p: 1 });
  assert.deepEqual(await d.score('abcd', (s) => s.length, [0, 10]), { answer: 4, p: 1 });
  await assert.rejects(d.score('abcd', (s) => s.length, [0, 3]), /outside 0–3/);
  await assert.rejects(d.yesno('x', 'is it bad?'), /RegExp or a function/);
});

test('the digest never exceeds its cap and groups failures by error', () => {
  const counts = { total: 5000, ok: 1000, failed: 3990, look: 5, done: 4995, pending: 5 };
  const unfinished = [];
  for (let i = 0; i < 3990; i++) unfinished.push({ key: `map1/item-${i}`, status: 'failed', error: i < 3000 ? 'HTTP 429' : `unique failure number ${i} for item-${i} ${'z'.repeat(150)}` });
  for (let i = 0; i < 5; i++) unfinished.push({ key: `map1/look-${i}`, status: 'look', error: 'no option matched' });
  const text = digest({ id: 'big', state: 'finished', seconds: 125, counts, unfinished, script: 'scan.mjs' });
  assert.ok(text.length <= DIGEST_MAX, `length ${text.length}`);
  const lines = text.split('\n');
  assert.equal(lines[0], 'Flow big finished in 2 min: 5000 items: 1000 ok, 3990 failed, 5 need a look, 5 not attempted.');
  assert.match(lines[1], /^ {2}3000× failed: HTTP 429 \(e\.g\. item-0, item-1, item-2\)$/);
  assert.match(text, /5× needs a look: no option matched/);
  assert.match(text, /more kinds of error/);
  assert.match(text, /ledger\.jsonl/);
  assert.match(lines.at(-1), /^To retry what isn't ok: hauptling flow run scan\.mjs/);
  assert.ok((text.match(/item-\d+|look-\d+/g) || []).length <= 10); // at most 10 examples
  const clean = digest({ id: 'ok', state: 'finished', seconds: 3, counts: { total: 2, ok: 2, failed: 0, look: 0, pending: 0 } });
  assert.equal(clean.split('\n').length, 2);
  assert.match(headline({ id: 'x', state: 'crashed', seconds: 1, counts: { total: 0, ok: 0, failed: 0, look: 0, pending: 0 }, crash: new Error('boom') }), /crashed in 1 s \(the script threw: boom\)/);
});

test('execFlow: heartbeats, writes the digest and state, and sends one short mail', async () => {
  const cwd = tmp();
  writeFileSync(join(cwd, 'scan.mjs'), `export default async ({ map, sh, fail }) => {
    await map(['a', 'b', 'c'], async (x) => { if (x === 'b') fail('is b'); return (await sh(['echo', x])).stdout.trim(); });
  };`);
  const calls = [];
  const r = await execFlow({ script: 'scan.mjs', id: 'scan', cwd, defaults: fast, call: async (name, args) => { calls.push([name, args]); } });
  assert.equal(r.state, 'finished');
  assert.deepEqual(calls[0], ['flow.beat', { id: 'scan', done: 0, total: 0, failed: 0 }]);
  assert.deepEqual(calls.at(-1), ['flow.done', { id: 'scan', text: 'Flow scan finished in 0 s: 3 items: 2 ok, 1 failed. Read .hauptling/flows/scan/digest.txt' }]);
  assert.equal(readFileSync(join(flowDir(cwd, 'scan'), 'digest.txt'), 'utf8').trim(), r.text);
  assert.match(r.text, /1× failed: is b \(e\.g\. b\)/);
  assert.equal(flowStatus({ id: 'scan', cwd }), r.text);
  assert.equal(flowStatus({ cwd }), 'scan: finished, 3/3 done, 1 not ok');
  // A script that throws, or exports nothing to run, still ends with a digest and the mail.
  writeFileSync(join(cwd, 'bad.mjs'), 'export const x = 1;');
  const bad = await execFlow({ script: 'bad.mjs', id: 'bad', cwd, call: async (n, a) => { calls.push([n, a]); } });
  assert.equal(bad.state, 'crashed');
  assert.match(calls.at(-1)[1].text, /^Flow bad crashed .*export default/);
  assert.ok(calls.at(-1)[1].text.length <= 300);
});

test('flow run starts a detached runner that finishes on its own; a rerun skips finished items', { timeout: 30e3 }, async (t) => {
  const cwd = tmp();
  writeFileSync(join(cwd, 'my flow.mjs'), `import { appendFileSync } from 'node:fs';
  export default async ({ map }) => { await map([1, 2, 3], async (n) => { appendFileSync('ran.txt', n + '\\n'); if (n === 2 && !process.env.FIXED) throw new Error('two'); }); };`);
  assert.throws(() => startFlow({ script: 'none.mjs', cwd, bin: BIN }), /No script/);
  assert.throws(() => startFlow({ script: 'my flow.mjs', id: '../x', cwd, bin: BIN }), /flow id/);
  const { HAUPTLING_AGENT: _a, ...env } = process.env;
  const runDetached = async (expected, extra = {}) => {
    let child;
    const start = (cmd, argv, opts) => {
      child = spawn(cmd, argv, { ...opts, env: { ...env, ...extra }, signal: t.signal });
      return child;
    };
    const message = startFlow({ script: 'my flow.mjs', cwd, bin: BIN, start });
    child.ref(); // The test observes completion after startFlow detaches the runner.
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    assert.match(message, expected);
  };
  await runDetached(/^Flow my-flow started\. End your turn now/);
  assert.match(flowStatus({ id: 'my-flow', cwd }), /3 items: 2 ok, 1 failed/);
  await runDetached(/2 items already ok are skipped/, { FIXED: '1' });
  assert.match(flowStatus({ id: 'my-flow', cwd }), /3 items: 3 ok, 0 failed/);
  assert.equal(readFileSync(join(cwd, 'ran.txt'), 'utf8'), '1\n2\n3\n2\n');
});

test('the board shows a running flow while its heartbeat is fresh', () => {
  const at = Date.parse('2026-11-30T10:00:30Z');
  const a = { state: 'working', title: 't', flow: JSON.stringify({ id: 'scan', done: 420, total: 1000, failed: 3, at: '2026-11-30T10:00:00Z' }) };
  assert.equal(flowLabel(a, at), 'Running a flow: 420/1000 done, 3 not ok');
  assert.equal(boardLine(a, at), 'Running a flow: 420/1000 done, 3 not ok');
  assert.equal(boardLine(a, at + 120e3), 'Working on it'); // a runner that died stops counting
  assert.equal(flowLabel({ flow: null }, at), null);
  assert.equal(flowLabel({ flow: '{bad' }, at), null);
});

test('a script map\'s run (flow exec --sample N --items FILE): the script gets the items; the sample does N, the full run the rest', async () => {
  const cwd = tmp();
  writeFileSync(join(cwd, 'map.mjs'), `export default async ({ map, items }) => { await map(items, async (x) => x.toUpperCase()); };`);
  writeFileSync(join(cwd, 'items.json'), JSON.stringify(['a', 'b', 'c', 'd', 'e', 'f', 'g']));
  const exec = (...extra) => new Promise((ok, no) => {
    const p = spawn(process.execPath, [BIN, 'flow', 'exec', 'map', 'map.mjs', '--items', 'items.json', ...extra], { cwd, env: { ...process.env, HAUPTLING_AGENT: '' }, stdio: 'ignore' });
    p.on('exit', code => (code ? no(new Error(`exit ${code}`)) : ok()));
  });
  await exec('--sample', '5');
  const state = () => JSON.parse(readFileSync(join(flowDir(cwd, 'map'), 'state.json'), 'utf8'));
  assert.deepEqual([state().state, state().total, state().ok], ['finished', 5, 5]);
  assert.equal(readLedger(flowDir(cwd, 'map')).size, 5);
  await exec();
  assert.deepEqual([state().total, state().ok], [7, 7]);
  assert.equal(readLedger(flowDir(cwd, 'map')).get('map1/g').value, 'G');
  assert.match(readFileSync(join(flowDir(cwd, 'map'), 'digest.txt'), 'utf8'), /7 items: 7 ok/);
});
