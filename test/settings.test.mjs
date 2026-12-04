import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA, createSettings, defaults, hostSettings, sizeMB, staticSettings, testLimits, validate } from '../src/settings.mjs';

// Settings (PRD "Deepen core"): ~/.hauptling/config.json against one schema, reloaded when it changes.

function file(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  let tick = 0;
  /** Writes the file with a new mtime (two writes in one ms must still count as a change). */
  const write = (v) => { writeFileSync(path, typeof v === 'string' ? v : JSON.stringify(v)); const at = new Date(Date.now() + 1000 * ++tick); utimesSync(path, at, at); };
  return { dir, path, write };
}

test('every key has a default its own check accepts; no file means the defaults', (t) => {
  for (const [k, s] of Object.entries(SCHEMA)) {
    const r = s.check(s.default);
    assert.ok(!r.why, `${k}: default ${JSON.stringify(s.default)} fails its check: ${r.why}`);
    assert.ok(s.doc, `${k} has a doc line`);
  }
  const warns = [];
  const s = createSettings({ path: join(file(t).dir, 'none.json'), warn: (m) => warns.push(m) });
  assert.deepEqual(s.get(), defaults());
  assert.equal(s.get().maxWorkers, 6);
  assert.deepEqual(s.get().reserve, { claude: 20, codex: 30, agy: 30 });
  assert.deepEqual(s.get().hard, ['claude', 'codex', 'gemini']);
  assert.equal(s.get().headroomPct, null);
  assert.equal(s.get().testConcurrency, null, 'unset: the automatic choice');
  assert.deepEqual(warns, []);
});

test('ranges and types: good values pass, bad ones take the default with a reason', () => {
  const good = { maxWorkers: 2, reserve: { claude: 15, codex: 25, agy: 35 }, hard: ['claude', 'codex'], headroomPct: 100, contextPct: 40.5, testConcurrency: 1, gpuConcurrency: null, testScaling: 'fixed', gpuRunner: 'host', testRetries: 0,
    memory: '6g', gpuMemory: '4096m', cpus: 1.5, smallFixUsd: 0, flakyRerun: false, gpu: false, hostTests: ['a/b'], signins: { claude: 3 }, issueRepo: 'me/repo', reviewTurns: '4', fixContextK: 150 };
  const r = validate(good);
  assert.deepEqual(r.problems, []);
  assert.equal(r.values.reviewTurns, 4, 'a numeric string counts, as Number() did');
  assert.deepEqual({ ...r.values, reviewTurns: '4' }, { ...defaults(), ...good });
  // Deprecated headroomPct alias fills reserve when reserve is omitted.
  assert.deepEqual(validate({ headroomPct: 90 }).values.reserve, { claude: 10, codex: 10, agy: 10 });
  const bad = { maxWorkers: 0, reserve: 'lots', hard: ['bogus'], headroomPct: 150, contextPct: 0, testConcurrency: 0, testScaling: 'Fixed', gpuRunner: 'gpu', testRetries: -1, testRoundAsk: 2.5,
    memory: 'lots', gpuMemory: [1000], cpus: 0, smallFixUsd: -1, flakyRerun: 'no', gpu: 1, testShards: 'nope', reviewTurns: true, issueRepo: '', fixContextK: 0 };
  const b = validate(bad);
  for (const k of Object.keys(bad)) assert.deepEqual(b.values[k], SCHEMA[k].default, k);
  assert.deepEqual(b.problems.map(p => p.key).sort(), Object.keys(bad).sort());
  assert.match(b.problems.find(p => p.key === 'headroomPct').why, /at most 100; using the default null/);
});

test('lists and per-vendor counts keep their good entries; unknown keys and a non-object are reported', () => {
  const r = validate({ hostTests: ['a/b', 3], signins: { claude: 2, codex: 0 }, reserve: { claude: 10, codex: 150 }, hard: ['claude', 'nope'], colour: 'red' });
  assert.deepEqual(r.values.hostTests, ['a/b']);
  assert.deepEqual(r.values.signins, { claude: 2 });
  assert.deepEqual(r.values.reserve, { claude: 10, codex: 30, agy: 30 });
  assert.deepEqual(r.values.hard, ['claude']);
  assert.deepEqual(r.problems.map(p => p.key), ['hostTests', 'signins', 'reserve', 'hard', 'colour']);
  assert.match(r.problems[4].why, /unknown key/);
  assert.deepEqual(validate([1]).values, defaults());
  assert.equal(validate([1]).problems.length, 1);
});

test('a bad value warns once while the file keeps it; an edit is read on the next get (mtime)', (t) => {
  const f = file(t);
  const warns = [];
  const s = createSettings({ path: f.path, warn: (m) => warns.push(m) });
  f.write({ maxWorkers: 2, headroomPct: 'high' });
  assert.equal(s.get().maxWorkers, 2);
  assert.equal(s.get().headroomPct, null);
  s.get();
  assert.deepEqual(warns, ['config.json: "headroomPct": "high" not a number; using the default null']);
  f.write({ maxWorkers: 3, headroomPct: 'high' });
  assert.equal(s.get().maxWorkers, 3, 'live edit applies');
  assert.equal(warns.length, 1, 'the same bad value is not warned again');
  f.write({ maxWorkers: 3, headroomPct: 70 });
  assert.equal(s.get().headroomPct, 70);
  assert.deepEqual(s.get().reserve, { claude: 30, codex: 30, agy: 30 });
  f.write({ maxWorkers: 3, headroomPct: 'high' });
  s.get();
  assert.equal(warns.length, 2, 'fixed, then broken again: warned again');
});

test('a file that does not parse keeps the last good values; deleting it restores the defaults', (t) => {
  const f = file(t);
  const warns = [];
  const s = createSettings({ path: f.path, warn: (m) => warns.push(m) });
  f.write({ maxWorkers: 2 });
  assert.equal(s.get().maxWorkers, 2);
  f.write('{"maxWorkers": 3,');
  assert.equal(s.get().maxWorkers, 2);
  s.get();
  assert.equal(warns.length, 1);
  assert.match(warns[0], /does not parse.*keeping the settings read before/);
  rmSync(f.path);
  assert.equal(s.get().maxWorkers, 6);
});

test('the legacy host gateFullOn setting is ignored with one migration note', (t) => {
  const f = file(t);
  const warns = [];
  f.write({ gateFullOn: ['src/foo.mjs'] });
  const s = createSettings({ path: f.path, warn: (m) => warns.push(m) });
  assert.deepEqual(s.get(), defaults());
  s.get();
  assert.equal(warns.length, 1);
  assert.match(warns[0], /gateFullOn.*ignored.*gateSelect\.fullOn/);
});

test('hostSettings reads $HAUPTLING_HOME/config.json; staticSettings validates what tests set', (t) => {
  const f = file(t);
  const prev = process.env.HAUPTLING_HOME;
  process.env.HAUPTLING_HOME = f.dir;
  t.after(() => { if (prev === undefined) delete process.env.HAUPTLING_HOME; else process.env.HAUPTLING_HOME = prev; });
  f.write({ maxWorkers: 4 });
  assert.equal(hostSettings({ warn: () => {} }).get().maxWorkers, 4);
  assert.equal(hostSettings().path, f.path);
  const st = staticSettings({ flakyRerun: false });
  assert.equal(st.get().flakyRerun, false);
  st.set({ testConcurrency: 0, maxWorkers: 2 });
  assert.equal(st.get().testConcurrency, null, '0 is not a count: automatic');
  assert.equal(st.get().maxWorkers, 2);
});

test('test container limits come from the container settings', () => {
  assert.equal(sizeMB('2560m'), 2560);
  assert.equal(sizeMB('6g'), 6144);
  assert.equal(sizeMB(1048576), 1);
  assert.deepEqual(testLimits(defaults(), false), { memMB: 2560, cpus: 3 });
  assert.deepEqual(testLimits(defaults(), true), { memMB: 6144, cpus: 4 });
});
