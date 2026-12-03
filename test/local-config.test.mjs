import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import {
  ENDPOINT_TYPES, WORKER_MIN_CTX, checkEndpointType, checkWorkers, createLocal,
  jobAllows, knownEndpointContext, listText, localConfig, parseModelCtx,
  parseModelJobs, parseModelTier, probeEndpointContext,
} from '../src/local.mjs';
import { addLocalEndpoint, loadModels, removeLocalEndpoint, setLocalModel, updateLocalEndpoint } from '../src/models.mjs';
import { deleteSecret, getSecret, hasSecret, parseKeyLine, readSecrets, setSecret } from '../src/secrets.mjs';

const CLI = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));
const tmpDir = () => mkdtempSync(join(tmpdir(), 'hl-local-cfg-'));

async function fakeServer({ ctx = 65536 } = {}) {
  const seen = [];
  const s = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.push({ path: url.pathname, auth: req.headers.authorization });
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v1/models') {
      return json(200, {
        data: [
          { id: 'qwen', status: { value: 'loaded', args: ['--ctx-size', '0'] } },
          { id: 'gemma', status: { value: 'unloaded', args: ['-c', '8192'] } },
        ],
      });
    }
    if (url.pathname === '/props') return json(200, url.searchParams.get('model') === 'qwen' ? { default_generation_settings: { n_ctx: ctx } } : {});
    if (url.pathname === '/v1/chat/completions') {
      return json(200, { model: 'qwen', choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 1 } });
    }
    json(404, { error: 'nope' });
  });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, seen, close: () => { s.closeAllConnections(); s.close(); } };
}

function runCli(args, { homeDir, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, HAUPTLING_HOME: homeDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}

test('secrets: stores keys in secrets.json mode 600 and deletes them cleanly', () => {
  const dir = tmpDir();
  const file = join(dir, 'secrets.json');
  assert.equal(getSecret('desk', file), null);
  assert.equal(hasSecret('desk', file), false);

  setSecret('desk', 'fake-key-alpha', file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(getSecret('desk', file), 'fake-key-alpha');
  assert.equal(hasSecret('desk', file), true);

  setSecret('other', 'fake-key-beta', file);
  assert.deepEqual(readSecrets(file), { desk: 'fake-key-alpha', other: 'fake-key-beta' });
  assert.equal(deleteSecret('desk', file), true);
  assert.equal(deleteSecret('desk', file), false);
  assert.equal(getSecret('desk', file), null);
  assert.equal(getSecret('other', file), 'fake-key-beta');

  assert.equal(parseKeyLine('fake-line-one\nignored-second-line\n'), 'fake-line-one');
  assert.throws(() => parseKeyLine('   \n'), /No key/);
  assert.throws(() => setSecret('desk', 'bad\nkey', file), /single non-empty line/);
  assert.throws(() => setSecret('desk', '', file), /single non-empty line/);
});

test('migration: loadModels moves key out of models.json into secrets.json (mode 600)', () => {
  const dir = tmpDir();
  const modelsFile = join(dir, 'models.json');
  const secrets = join(dir, 'secrets.json');
  writeFileSync(modelsFile, JSON.stringify({
    local: {
      endpoints: [
        { name: 'desk', url: 'http://desk:9931', key: 'fake-legacy-key' },
        { name: 'lab', url: 'http://lab:9931', key: 'fake-lab-old' },
      ],
    },
  }, null, 2));
  // Pre-existing key in secrets.json should not be overwritten by migration.
  setSecret('lab', 'fake-lab-new', secrets);

  const cfg = loadModels(modelsFile, secrets);
  assert.equal(cfg.local.endpoints[0].key, undefined);
  assert.equal(cfg.local.endpoints[1].key, undefined);
  const rawModels = readFileSync(modelsFile, 'utf8');
  assert.ok(!rawModels.includes('fake-legacy-key'), 'key removed from models.json');
  assert.ok(!rawModels.includes('"key"'), 'key property removed from models.json');
  assert.equal(getSecret('desk', secrets), 'fake-legacy-key');
  assert.equal(getSecret('lab', secrets), 'fake-lab-new');
  assert.equal(statSync(secrets).mode & 0o777, 0o600);
});

test('validation: type, workers (with 48k context check), and local model parsers', () => {
  assert.deepEqual(ENDPOINT_TYPES, ['llama.cpp', 'ollama', 'lmstudio', 'openai']);
  for (const t of ENDPOINT_TYPES) assert.equal(checkEndpointType(t), t);
  assert.equal(checkEndpointType(undefined), 'llama.cpp');
  assert.throws(() => checkEndpointType('vllm'), /Unknown endpoint type/);

  assert.equal(checkWorkers(1), 1);
  assert.equal(checkWorkers('2', 128 * 1024), 2);
  assert.equal(checkWorkers('3', null), 3); // unknown context allowed
  assert.throws(() => checkWorkers(0), /integer >= 1/);
  assert.throws(() => checkWorkers(-1), /integer >= 1/);
  assert.throws(() => checkWorkers('1.5'), /integer >= 1/);
  assert.throws(() => checkWorkers('abc'), /integer >= 1/);
  assert.throws(() => checkWorkers(2, 64 * 1024), /96k context.*64k/);
  assert.equal(checkWorkers(2, 2 * WORKER_MIN_CTX), 2);

  assert.deepEqual(parseModelJobs('triage,summary,triage'), ['triage', 'summary']);
  assert.deepEqual(parseModelJobs('none'), []);
  assert.deepEqual(parseModelJobs(''), []);
  assert.throws(() => parseModelJobs('triage,bogus'), /Unknown job "bogus"/);

  assert.equal(parseModelTier('0'), 0);
  assert.equal(parseModelTier('2'), 2);
  assert.throws(() => parseModelTier('-1'), /non-negative integer/);
  assert.throws(() => parseModelTier('1.5'), /non-negative integer/);

  assert.equal(parseModelCtx('65536'), 65536);
  assert.equal(parseModelCtx('64k'), 65536);
  assert.equal(parseModelCtx('128K'), 131072);
  assert.throws(() => parseModelCtx('0'), /positive integer/);
  assert.throws(() => parseModelCtx('abc'), /positive integer/);

  const norm = localConfig({ local: { endpoints: [{ name: 'a', url: 'http://a:1/' }] } });
  assert.equal(norm.endpoints[0].type, 'llama.cpp');
  assert.equal(norm.endpoints[0].workers, 1);
  assert.equal(knownEndpointContext({ models: { a: { ctx: 32768 } } }, { models: [{ id: 'b', ctx: 65536 }] }), 65536);
});

test('per-model jobs: local model --jobs scopes only that model without hiding others', async (t) => {
  const f = await fakeServer({ ctx: 65536 });
  t.after(f.close);
  const dir = tmpDir();
  const modelsFile = join(dir, 'models.json');
  const secrets = join(dir, 'secrets.json');
  addLocalEndpoint('desk', f.url, { type: 'llama.cpp', workers: 1 }, modelsFile);
  setLocalModel('desk', 'gemma', { jobs: ['triage', 'summary'], tier: 0, load: true, ctx: 16384 }, modelsFile);

  const db = openDb(':memory:');
  const local = createLocal({ db, config: () => loadModels(modelsFile, secrets), secret: (n) => getSecret(n, secrets), checkTimeoutMs: 500 });
  const r = await local.refresh();
  const ep = localConfig(loadModels(modelsFile, secrets)).endpoints[0];

  assert.equal(jobAllows(ep, 'triage', 'gemma'), true);
  assert.equal(jobAllows(ep, 'worker', 'gemma'), false);
  // qwen has no per-model jobs override, so it keeps all default non-decision jobs.
  assert.equal(jobAllows(ep, 'worker', 'qwen'), true);
  assert.equal(jobAllows(ep, 'triage', 'qwen'), true);

  const gemma = r.endpoints[0].models.find(m => m.id === 'gemma');
  assert.deepEqual(gemma.jobs, ['triage', 'summary']);
  assert.equal(gemma.load, true);
  assert.equal((await local.choose('worker')).model, 'qwen');
});

test('broker auth reads from secrets.json without restart and list never leaks the key', async (t) => {
  const f = await fakeServer({ ctx: 131072 });
  t.after(f.close);
  const dir = tmpDir();
  const modelsFile = join(dir, 'models.json');
  const secrets = join(dir, 'secrets.json');
  const fakeKey = 'fake-secret-never-print-98765';

  addLocalEndpoint('desk', f.url, { type: 'llama.cpp', workers: 2 }, modelsFile);
  setSecret('desk', fakeKey, secrets);

  const db = openDb(':memory:');
  const local = createLocal({ db, config: () => loadModels(modelsFile, secrets), secret: (n) => getSecret(n, secrets), checkTimeoutMs: 500 });
  const r = await local.refresh();
  assert.equal(f.seen.some(s => s.auth === `Bearer ${fakeKey}`), true);

  assert.equal(r.endpoints[0].key_set, true);
  assert.equal(r.endpoints[0].workers, 2);
  assert.equal(r.endpoints[0].type, 'llama.cpp');
  const text = listText({ ...r, usage: { jobs: [] } });
  assert.match(text, /key set/);
  assert.match(text, /workers: 0\/2/);
  assert.ok(!text.includes(fakeKey), 'listText must never include the key');
  assert.ok(!JSON.stringify(r).includes(fakeKey), 'list() JSON must never include the key');

  // Rotate key and remove key: broker picks up both immediately without restart.
  const rotatedKey = 'fake-rotated-key-11111';
  setSecret('desk', rotatedKey, secrets);
  await local.call('summary', { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(f.seen.at(-1).auth, `Bearer ${rotatedKey}`);

  deleteSecret('desk', secrets);
  const r2 = await local.refresh('desk');
  assert.equal(r2.endpoints[0].key_set, false);
  assert.doesNotMatch(listText({ ...r2, usage: { jobs: [] } }), /key set/);
  assert.equal(f.seen.at(-1).auth, undefined);

  // Removing endpoint and refreshing drops it without restart.
  removeLocalEndpoint('desk', modelsFile);
  const r3 = await local.refresh();
  assert.equal(r3.endpoints.length, 0);
});

test('CLI: local add, set, model, rm and workers context refusal', async (t) => {
  const small = await fakeServer({ ctx: 65536 });
  const big = await fakeServer({ ctx: 131072 });
  t.after(() => { small.close(); big.close(); });
  const homeDir = tmpDir();
  const fakeKey = 'fake-cli-key-424242';

  // Refuse workers=2 on 64k server (2 * 48k = 96k > 64k).
  const bad = await runCli(['local', 'add', 'smallbox', small.url, '--workers', '2'], { homeDir });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /96k context.*64k/);

  // Accept workers=2 on 128k server, with --key-stdin.
  const added = await runCli(['local', 'add', 'bigbox', big.url, '--type', 'llama.cpp', '--workers', '2', '--key-stdin'], { homeDir, input: `${fakeKey}\nsecond-line\n` });
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /Added bigbox.*type llama\.cpp, workers 2, key set/);
  assert.ok(!added.stdout.includes(fakeKey), 'stdout must never leak key');
  assert.ok(!added.stderr.includes(fakeKey), 'stderr must never leak key');

  const modelsFile = join(homeDir, 'models.json');
  const secrets = join(homeDir, 'secrets.json');
  assert.equal(getSecret('bigbox', secrets), fakeKey);
  assert.equal(statSync(secrets).mode & 0o777, 0o600);
  assert.ok(!readFileSync(modelsFile, 'utf8').includes(fakeKey));

  // local set: change type, workers, and remove key with --no-key.
  const updated = await runCli(['local', 'set', 'bigbox', '--type', 'ollama', '--workers', '1', '--no-key'], { homeDir });
  assert.equal(updated.status, 0, updated.stderr);
  assert.match(updated.stdout, /Updated bigbox: type ollama, workers 1, key removed/);
  assert.equal(getSecret('bigbox', secrets), null);
  const ep = loadModels(modelsFile, secrets).local.endpoints.find(e => e.name === 'bigbox');
  assert.equal(ep.type, 'ollama');
  assert.equal(ep.workers, 1);

  // local set: refuse --key-stdin and --no-key together, and refuse unknown type.
  assert.notEqual((await runCli(['local', 'set', 'bigbox', '--key-stdin', '--no-key'], { homeDir })).status, 0);
  assert.notEqual((await runCli(['local', 'set', 'bigbox', '--type', 'bogus'], { homeDir })).status, 0);

  // local set: refuse workers=2 against known ctx (via --ctx on model).
  const mod = await runCli(['local', 'model', 'bigbox', 'qwen', '--jobs', 'triage,worker', '--tier', '1', '--load', 'on', '--ctx', '64k'], { homeDir });
  assert.equal(mod.status, 0, mod.stderr);
  assert.match(mod.stdout, /Updated bigbox \/ qwen: jobs triage,worker, tier 1, load on, ctx 64k/);
  const ep2 = loadModels(modelsFile, secrets).local.endpoints.find(e => e.name === 'bigbox');
  assert.deepEqual(ep2.models.qwen, { jobs: ['triage', 'worker'], tier: 1, load: true, ctx: 65536 });

  const tooMany = await runCli(['local', 'set', 'bigbox', '--workers', '2'], { homeDir });
  assert.notEqual(tooMany.status, 0);
  assert.match(tooMany.stderr, /96k context.*64k/);

  // Re-add key via local set --key-stdin, then verify local rm deletes both endpoint and key.
  const rekey = await runCli(['local', 'set', 'bigbox', '--key-stdin'], { homeDir, input: 'fake-new-key\n' });
  assert.equal(rekey.status, 0, rekey.stderr);
  assert.equal(getSecret('bigbox', secrets), 'fake-new-key');
  assert.ok(!rekey.stdout.includes('fake-new-key'));

  const removed = await runCli(['local', 'rm', 'bigbox'], { homeDir });
  assert.equal(removed.status, 0, removed.stderr);
  assert.match(removed.stdout, /Removed bigbox \(and its key\)/);
  assert.equal(getSecret('bigbox', secrets), null);
  assert.deepEqual(loadModels(modelsFile, secrets).local.endpoints, []);
});

test('probeEndpointContext: returns max context for llama.cpp and null for other types', async (t) => {
  const f = await fakeServer({ ctx: 98304 });
  t.after(f.close);
  assert.equal(await probeEndpointContext(f.url, { type: 'llama.cpp' }), 98304);
  assert.equal(await probeEndpointContext(f.url, { type: 'ollama' }), null);
  assert.equal(await probeEndpointContext('http://127.0.0.1:1', { type: 'llama.cpp', timeoutMs: 200 }), null);
});

test('updateLocalEndpoint: throws for unknown endpoint', () => {
  const file = join(tmpDir(), 'models.json');
  assert.throws(() => updateLocalEndpoint('nope', { workers: 2 }, file), /No local endpoint "nope"/);
  assert.throws(() => setLocalModel('nope', 'm', { tier: 1 }, file), /No local endpoint "nope"/);
});
