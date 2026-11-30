import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runClaimed, runnerLoop } from '../src/host-runner.mjs';
import { execTests } from '../src/runner.mjs';

/** A git repo with a hauptling.json whose "gpu" command writes the commit it ran on. */
function repo(gpu) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-runner-repo-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'hauptling.json'), JSON.stringify({ test: ['true'], gpu }));
  g('add', '.');
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one');
  const sha = g('rev-parse', 'HEAD');
  return { dir, sha };
}

test('runner loop: claims a GPU job, runs the "gpu" command on the checked-out sha, reports, cleans up', async () => {
  const r = repo(['node', '-e', "require('fs').writeFileSync('ran.txt', 'gpu')"]);
  const root = mkdtempSync(join(tmpdir(), 'hl-runner-'));
  const job = { id: 't_1', url: r.dir, sha: r.sha, selector: '', timeout_s: 60, artifacts: ['ran.txt'], gpu: true };
  const calls = [];
  const call = async (name, args) => {
    calls.push([name, args]);
    if (name === 'test.claim') return { job: calls.filter(c => c[0] === 'test.claim').length === 1 ? job : null };
    return { ok: true };
  };
  const report = await runnerLoop({ call, gpu: true, once: true, root });
  assert.equal(report.status, 'pass', report.notes);
  assert.equal(report.id, 't_1');
  assert.equal(report.sha, r.sha);
  assert.deepEqual(calls[0], ['test.claim', { gpu: true, wait: 25 }]);
  const sent = calls.find(c => c[0] === 'test.report');
  assert.equal(sent[1].id, 't_1');
  assert.equal(sent[1].report.status, 'pass');
  assert.equal(readFileSync(join(root, 't_1-artifacts', 'ran.txt'), 'utf8'), 'gpu', 'artifact collected from the gpu command');
  assert.equal(existsSync(join(root, 't_1')), false, 'checkout removed');
});

test('runner: a failing command is a fail report; a bad sha or a throwing exec is an error report', async () => {
  const r = repo(['node', '-e', 'process.exit(3)']);
  const root = mkdtempSync(join(tmpdir(), 'hl-runner-'));
  const base = { url: r.dir, sha: r.sha, timeout_s: 60, gpu: true };
  const failed = await runClaimed({ ...base, id: 't_f' }, { root, exec: execTests });
  assert.equal(failed.status, 'fail');
  assert.match(failed.failures[0].message, /exit code 3/);
  const bad = await runClaimed({ ...base, id: 't_b', sha: 'deadbeef'.repeat(5) }, { root });
  assert.equal(bad.status, 'error');
  assert.match(bad.notes, /checkout failed/);
  const threw = await runClaimed({ ...base, id: 't_x' }, { root, exec: async () => { throw new Error('boom'); } });
  assert.equal(threw.status, 'error');
  assert.match(threw.notes, /runner: boom/);
});

test('runner loop: broker errors are retried, not fatal', async () => {
  let n = 0;
  const call = async (name) => {
    if (name !== 'test.claim') return {};
    n++;
    if (n === 1) throw new Error('Broker unreachable');
    return { job: null };
  };
  await runnerLoop({ call, gpu: true, root: mkdtempSync(join(tmpdir(), 'hl-runner-')), retryMs: 1, stop: () => n >= 3 });
  assert.equal(n, 3);
});

test('runner loop: heartbeats carry the job id and its progress (step, latest line, results so far)', async () => {
  const r = repo(['node', '-e', "console.log('ok   one'); console.log('ok   two'); setTimeout(() => {}, 300)"]);
  const root = mkdtempSync(join(tmpdir(), 'hl-runner-'));
  const job = { id: 't_p', url: r.dir, sha: r.sha, timeout_s: 60, gpu: true };
  const beats = [];
  let claims = 0;
  const call = async (name, args) => {
    if (name === 'test.claim') return { job: ++claims === 1 ? job : null };
    if (name === 'test.heartbeat') beats.push(args);
    return { ok: true };
  };
  const report = await runnerLoop({ call, gpu: true, once: true, root, progressMs: 0 });
  assert.equal(report.status, 'pass', report.notes);
  const last = beats.filter(b => b.progress).pop();
  assert.equal(last.id, 't_p');
  assert.equal(last.progress.step, 'tests');
  assert.equal(last.progress.results, 2);
  assert.equal(last.progress.line, 'ok   two');
});

// ---------- host jobs (PRD "Host tests in the gate") ----------
import { hostJobEnv, runHostJob } from '../src/host-runner.mjs';

/** A git repo whose hauptling.json has the given "host" command (and a container "test" that must not run). */
function hostRepo(host, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hl-hostjob-repo-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q');
  writeFileSync(join(dir, 'hauptling.json'), JSON.stringify({ test: ['node', '-e', 'process.exit(9)'], host, ...extra }));
  g('add', '.');
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one');
  return { dir, sha: g('rev-parse', 'HEAD') };
}
// A killed process nobody reaped yet (a container whose PID 1 doesn't) still answers signal 0: a zombie is not alive.
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()[0] !== 'Z'; } catch { return true; }
};

test('host env: an allowlist, nothing named like a token, key or Hauptling setting', () => {
  const env = hostJobEnv({ PATH: '/bin', HOME: '/h', LANG: 'C', HAUPTLING_TOKEN: 't', HAUPTLING_BROKER: 'b', ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k', GH_TOKEN: 'g', GIT_CONFIG_VALUE_0: 'Authorization: x', AWS_SECRET_ACCESS_KEY: 's', NODE_OPTIONS: '--require x', SSH_AUTH_SOCK: '/s' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', LANG: 'C' });
});

test('host job: runs the "host" command in a child with no tokens in its environment; git credentials reach the clone only', async () => {
  const check = "const bad = Object.keys(process.env).filter(k => /TOKEN|KEY|HAUPTLING|GIT_CONFIG|SECRET/i.test(k)); if (bad.length) { console.error('leaked: ' + bad.join(',')); process.exit(1); } require('fs').writeFileSync('ran.txt', 'host')";
  const r = hostRepo(['node', '-e', check]);
  const root = mkdtempSync(join(tmpdir(), 'hl-hostjob-'));
  const saved = { ...process.env };
  Object.assign(process.env, { HAUPTLING_TOKEN: 'secret', HAUPTLING_AGENT: 'a', ANTHROPIC_API_KEY: 'sk-x', GH_TOKEN: 'gh' });
  const progress = [];
  let report;
  try {
    report = await runHostJob({ id: 't_h1', url: r.dir, sha: r.sha, timeout_s: 60, artifacts: ['ran.txt'], host: true },
      { root, gitEnv: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: 'Authorization: Basic c2VjcmV0' }, onProgress: (p) => progress.push(p) });
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; }
  assert.equal(report.status, 'pass', `${report.notes} ${JSON.stringify(report.failures)}`);
  assert.equal(report.id, 't_h1');
  assert.equal(readFileSync(join(root, 't_h1-artifacts', 'ran.txt'), 'utf8'), 'host', 'the "host" command ran, not "test"');
  assert.ok(progress.some(p => p.step === 'tests'), 'progress reaches the parent');
  assert.equal(existsSync(join(root, 't_h1')), false, 'checkout removed');
});

test('host job: a hanging command is killed at its timeout (timeout report, process gone)', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'hl-hostjob-pid-')), 'pid');
  const r = hostRepo(['node', '-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`]);
  const root = mkdtempSync(join(tmpdir(), 'hl-hostjob-'));
  const t0 = Date.now();
  const report = await runHostJob({ id: 't_hang', url: r.dir, sha: r.sha, timeout_s: 2, host: true }, { root });
  assert.equal(report.status, 'timeout', report.notes);
  assert.ok(Date.now() - t0 < 20e3);
  assert.equal(alive(Number(readFileSync(pidFile, 'utf8'))), false, 'the hanging command was killed');
});

test('host job: a child that outlives timeout + slack is killed (here: a hanging install)', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'hl-hostjob-pid-')), 'pid');
  const hang = ['node', '-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`];
  const r = hostRepo(['true'], { install: hang });
  const root = mkdtempSync(join(tmpdir(), 'hl-hostjob-'));
  const report = await runHostJob({ id: 't_slack', url: r.dir, sha: r.sha, timeout_s: 1, host: true }, { root, slackS: 1, killGraceMs: 500 });
  assert.equal(report.status, 'timeout');
  assert.match(report.notes, /host job killed after 2s/);
  await new Promise(res => setTimeout(res, 200));
  assert.equal(alive(Number(readFileSync(pidFile, 'utf8'))), false, 'the hanging install was killed with the child');
  assert.equal(existsSync(join(root, 't_slack')), false, 'checkout removed');
});

test('host job: cancelling kills the child and its commands', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'hl-hostjob-pid-')), 'pid');
  const r = hostRepo(['node', '-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); console.log('started'); setInterval(() => {}, 1000)`]);
  const root = mkdtempSync(join(tmpdir(), 'hl-hostjob-'));
  const ac = new AbortController();
  const poll = setInterval(() => { if (existsSync(pidFile)) { clearInterval(poll); ac.abort(); } }, 20);
  const report = await runHostJob({ id: 't_cancel', url: r.dir, sha: r.sha, timeout_s: 60, host: true }, { root, signal: ac.signal });
  assert.equal(report.status, 'error');
  assert.equal(report.notes, 'cancelled');
  await new Promise(res => setTimeout(res, 200));
  assert.equal(alive(Number(readFileSync(pidFile, 'utf8'))), false, 'the command of a cancelled job was killed');
  assert.equal(existsSync(join(root, 't_cancel')), false, 'checkout removed');
});

test('host job: a repo without a "host" command is an error, not a pass', async () => {
  const r = hostRepo(undefined);
  const report = await runHostJob({ id: 't_none', url: r.dir, sha: r.sha, timeout_s: 30, host: true }, { root: mkdtempSync(join(tmpdir(), 'hl-hostjob-')) });
  assert.equal(report.status, 'error');
  assert.match(report.notes, /No "host"/);
});
