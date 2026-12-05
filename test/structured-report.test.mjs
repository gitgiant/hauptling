// Structured reports and auto-fix (PRD "Software Factory" part 3, deterministic core).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runHook } from '../bin/hauptling.mjs';
import { openDb } from '../src/db.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { hauptlingExtension } from '../src/pi/hauptling.mjs';
import { brokerHandler } from '../src/server.mjs';
import { settle, tempClones } from './clone-fixture.mjs';

/** The host: the repo's hauptling.json and the worker's container exec (`fix` makes the clone dirty); git runs in real clones. */
function fakeHost() {
  const calls = [];
  const state = { config: null, fixDirty: false, fixFails: false, dirty: () => {} };
  return {
    calls, state, workRoot: '/hl/work',
    async run(user, argv) {
      calls.push(argv.join(' '));
      if (argv[0] === 'cat' && argv[1].endsWith('hauptling.json')) { if (!state.config) throw new Error('no file'); return { stdout: JSON.stringify(state.config) }; }
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async workerExec(id, argv) {
      calls.push(`exec ${id} ${argv.join(' ')}`);
      if (state.fixFails) throw new Error('prettier: command not found');
      if (state.fixDirty) state.dirty('src/a.mjs');
    },
    async startWorker() {}, async stopWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; },
    attachArgv: () => [], async hostGit() { return 'main'; },
  };
}

function fakeGithub(sha) {
  const log = [];
  return {
    log,
    gitAuthEnv: async () => ({}),
    prFind: async () => null,
    prCreate: async (slug, head, base, title, body) => { log.push(['create', body]); return { url: `https://github.com/${slug}/pull/5`, number: 5 }; },
    requiredChecks: async () => [],
    prAutoMerge: async (s, n) => log.push(['auto', n]),
    prMerge: async (s, n) => log.push(['merge', n]),
    prView: async () => ({ state: 'OPEN', headRefOid: sha(), statusCheckRollup: [] }),
  };
}

async function setup(vendor = 'claude') {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub(() => row().sha);
  const clones = tempClones();
  const core = createCore({ db, host, clone: clones.clone, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => true, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const { id } = await core.call('spawn', { brief: 'task', vendor, mode: 'cheapest' });
  await settle();
  host.state.dirty = (file) => clones.dirty(id, file);
  db.prepare('DELETE FROM events').run();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  const events = () => db.prepare('SELECT kind, text, quiet, data FROM events ORDER BY id').all().map(e => ({ ...e, data: e.data ? JSON.parse(e.data) : null }));
  const gateJobs = () => db.prepare("SELECT id FROM tests WHERE agent = ? AND purpose = 'gate'").all(id);
  return { db, host, gh, clones, core, d, id, row, who, events, gateJobs };
}

test('a report carries "blocked hosts" from the egress log (since the agent started) on the event and the card field; none when nothing was blocked', async () => {
  const s = await setup();
  const asked = [];
  s.host.egressBlocked = (id, since) => { asked.push([id, since]); return 'blocked hosts: registry.example (3), x.example (1)'; };
  await s.core.call('report', { text: 'did it' }, s.who);
  await settle();
  const ev = s.events().find(e => e.kind === 'report');
  assert.match(ev.text, /\n {2}blocked hosts: registry\.example \(3\), x\.example \(1\)/);
  assert.equal(ev.data.blocked, 'blocked hosts: registry.example (3), x.example (1)');
  assert.equal(s.row().blocked, ev.data.blocked);
  assert.equal(asked[0][0], s.id);
  assert.equal(asked[0][1], Date.parse(s.row().created_at));
});

test('a plain report is status done: typed data on [report], gate as before', async () => {
  const s = await setup();
  const r = await s.core.call('report', { text: 'did it' }, s.who);
  await settle();
  assert.equal(r.status, 'done');
  assert.equal(s.row().report_status, 'done');
  const ev = s.events().find(e => e.kind === 'report');
  assert.deepEqual([ev.data.status, ev.data.sha, ev.data.commits], ['done', s.clones.head(s.id), 1]);
  assert.equal(s.gateJobs().length, 1);
});

test('Codex gets recovery instructions from a failed report and can retry with a tracked, ignored note', async (t) => {
  const s = await setup('codex');
  const cwd = s.clones.path(s.id);
  const note = '.hauptling/decisions.md';
  mkdirSync(join(cwd, '.hauptling'), { recursive: true });
  writeFileSync(join(cwd, note), 'Keep the old note.\n');
  writeFileSync(join(cwd, '.gitignore'), `${note}\n`);
  s.clones.git(s.id, 'add', '-f', '--', '.gitignore', note);
  s.clones.git(s.id, 'commit', '-m', 'Track a legacy decisions note');
  assert.equal(s.clones.git(s.id, 'check-ignore', '--no-index', note), note);
  writeFileSync(join(cwd, note), 'Keep the checkout copy for the PR.\n');
  writeFileSync(join(cwd, 'README.md'), 'Updated readme.\n');

  const server = createServer(brokerHandler({ core: s.core, dash: { handle: async () => false }, adminToken: 'ADMIN' }));
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const cli = fileURLToPath(new URL('../bin/hauptling.mjs', import.meta.url));
  const command = 'hauptling report "Updated the readme"';
  const report = () => promisify(execFile)(process.execPath, [cli, 'report', 'Updated the readme'], {
    cwd,
    env: { ...process.env, HAUPTLING_BROKER: `http://127.0.0.1:${server.address().port}`, HAUPTLING_TOKEN: s.row().token },
  });

  const lock = join(cwd, '.git', 'index.lock');
  writeFileSync(lock, '');
  await assert.rejects(report(), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /index\.lock/);
    assert.match(error.stderr, /retry `hauptling report`/);
    assert.match(error.stderr, /hauptling ask.*--choice/);
    return true;
  });
  await runHook('codex', 'PostToolUse', {
    hook_event_name: 'PostToolUse', session_id: 'codex-report', cwd, tool_name: 'exec_command',
    tool_input: { command }, tool_response: { exit_code: 1 },
  }, (name, args) => s.core.call(name, args, s.who));
  assert.equal(s.row().session_id, 'codex-report');
  assert.equal(s.row().state, 'working');
  const failures = s.events().filter(e => e.kind === 'report-failed');
  assert.equal(failures.length, 1);
  assert.match(failures[0].text, /index\.lock/);
  assert.doesNotMatch(failures[0].text, /retry `hauptling report`/);
  assert.equal(s.events().filter(e => e.kind === 'report').length, 0);

  rmSync(lock);
  assert.match((await report()).stdout, /^Reported\. Committed your leftover changes\./);
  assert.equal(s.clones.git(s.id, 'ls-files', '--', note), '');
  assert.equal(readFileSync(join(cwd, note), 'utf8'), 'Keep the checkout copy for the PR.\n');
  assert.equal(s.clones.git(s.id, 'show', 'HEAD:README.md'), 'Updated readme.');
});

test('a worker PRD.md change is noted on the report line and still advances to the gate', async () => {
  const s = await setup();
  s.clones.started(s.id);
  s.clones.commit(s.id, { 'PRD.md': '# New decision\n' });
  await s.core.call('report', { text: 'did it' }, s.who);
  await settle();
  assert.match(s.events().find(e => e.kind === 'report').text.split('\n')[0], /\(touched PRD\.md\): did it$/);
  assert.equal(s.gateJobs().length, 1);
});

test('a PRD.md change only on base is absent from the worker report line', async () => {
  const s = await setup();
  s.clones.land({ 'PRD.md': '# Delegator decision\n' });
  await s.clones.clone.fetch(s.row(), 'main');
  await s.core.call('report', { text: 'did it' }, s.who);
  assert.doesNotMatch(s.events().find(e => e.kind === 'report').text, /touched PRD\.md/);
  await settle();
});

test('partial: pushed and a PR opened, but no gate and no merge; `merge` refuses it', async () => {
  const s = await setup();
  const r = await s.core.call('report', { text: 'half of it', status: 'partial', followups: ['wire up the CLI'] }, s.who);
  await settle();
  assert.equal(r.status, 'partial');
  assert.equal(s.row().gate, 'partial');
  assert.equal(s.row().pr_number, 5);
  assert.match(s.gh.log.find(x => x[0] === 'create')[1], /Partial/);
  assert.equal(s.gateJobs().length, 0);
  const ev = s.events().find(e => e.kind === 'report');
  assert.equal(ev.quiet, 0);
  assert.match(ev.text, /partial: not merging/);
  assert.match(ev.text, /followups: wire up the CLI/);
  assert.deepEqual(ev.data.followups, ['wire up the CLI']);
  assert.deepEqual(JSON.parse(s.row().followups), ['wire up the CLI']);
  await assert.rejects(s.core.call('merge', { agent: s.id }), /reported partial work/);
});

test('question: nothing pushed; the worker is blocked and the delegator gets [question]; a reply puts it back to work', async () => {
  const s = await setup();
  const r = await s.core.call('report', { text: 'which table?', status: 'question', questions: ['Use the users or accounts table?'] }, s.who);
  assert.equal(r.status, 'question');
  assert.equal(s.row().state, 'blocked');
  assert.ok(!s.clones.log.some(([k]) => k === 'push' || k === 'pushToBase'), 'nothing pushed');
  assert.equal(s.clones.tip(s.row().branch), null);
  const ev = s.events().find(e => e.kind === 'question');
  assert.equal(ev.quiet, 0);
  assert.deepEqual(ev.data.questions, ['Use the users or accounts table?']);
  await s.core.call('reply', { agent: s.id, text: 'users' });
  await s.core.call('hook', { vendor: 'claude', event: 'UserPromptSubmit' }, s.who);
  assert.equal(s.row().state, 'working');
});

test('report fields are validated', async () => {
  const s = await setup();
  await assert.rejects(s.core.call('report', { text: 'x', status: 'maybe' }, s.who), /--status is done, partial, question/);
  await assert.rejects(s.core.call('report', { text: 'x', status: 'question' }, s.who), /needs at least one --question/);
  await assert.rejects(s.core.call('report', { text: 'x', followups: 'nope' }, s.who), /list of strings/);
  await assert.rejects(s.core.call('report', { text: 'x', followups: Array(11).fill('a') }, s.who), /At most 10/);
});

test('pi worker tools submit literal text and return broker validation errors', async (t) => {
  const s = await setup();
  const server = createServer(brokerHandler({ core: s.core, dash: { handle: async () => false }, adminToken: 'ADMIN' }));
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  for (const [key, value] of Object.entries({
    HAUPTLING_BROKER: `http://127.0.0.1:${server.address().port}`,
    HAUPTLING_TOKEN: s.row().token,
  })) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    process.env[key] = value;
  }

  const cwd = mkdtempSync(join(tmpdir(), 'hl-pi-report-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, '.hauptling'));
  writeFileSync(join(cwd, '.hauptling', 'decisions.md'), 'Keep the original schema.');
  const tools = {};
  hauptlingExtension({ registerTool: tool => { tools[tool.name] = tool; }, on() {} }, { hasCodegraph: false });
  const invoke = (name, params) => tools[name].execute('call', params, undefined, undefined, { cwd });

  await assert.rejects(invoke('report', { summary: 'Work', status: 'maybe' }), { message: '--status is done, partial, question; got "maybe"' });
  await assert.rejects(invoke('report', { summary: 'Work', status: 'question' }), /needs at least one --question/);
  await assert.rejects(invoke('ask', { question: 'Which?', choices: [] }), /Give at least one --choice/);
  await assert.rejects(invoke('ask', { question: 'Which?', choices: ['x'.repeat(81)] }), { message: 'Choice must contain 1–80 characters; say less' });

  const question = 'Which table?';
  const choices = ['users', 'accounts'];
  const ask = await invoke('ask', { question, choices });
  assert.match(ask.content[0].text, /End your turn now/);
  assert.equal(s.row().state, 'blocked');
  const event = s.events().find(e => e.kind === 'question');
  assert.deepEqual(event.data.questions, [question]);
  assert.deepEqual(event.data.choices, choices);
  await s.core.call('reply', { agent: s.id, text: 'users' });
  await s.core.call('hook', { vendor: 'claude', event: 'UserPromptSubmit' }, s.who);

  const summary = 'Filter `files` and `windows`.';
  const report = await invoke('report', { summary, status: 'partial', followups: ['Check the dashboard.'] });
  assert.match(report.content[0].text, /^Reported as partial\./);
  assert.equal(s.row().report, summary);
  assert.deepEqual(JSON.parse(s.row().followups), ['Check the dashboard.']);
  await settle();
  assert.match(s.gh.log.find(([kind]) => kind === 'create')[1], /Keep the original schema\./);
});

test('auto-fix: the repo\'s fix command runs in the container before the push; its changes are one commit', async () => {
  const s = await setup();
  s.host.state.config = { fix: ['npx', 'prettier', '--write', '.'] };
  s.host.state.fixDirty = true;
  const r = await s.core.call('report', { text: 'done' }, s.who);
  assert.equal(r.fix, 'auto-fix committed changes');
  assert.ok(s.host.calls.some(c => c.startsWith(`exec ${s.id} npx prettier`)), s.host.calls.join('\n'));
  // The fix's change is its own commit, on top of the work, and that is what was pushed.
  assert.equal(s.clones.git(s.id, 'log', '-1', '--format=%s'), 'hauptling: auto-fix');
  assert.deepEqual(s.clones.git(s.id, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['src/a.mjs']);
  assert.equal(s.clones.git(s.id, 'status', '--porcelain'), '');
  assert.equal(s.clones.tip(s.row().branch), s.clones.head(s.id), 'pushed after the fix commit');
  assert.match(s.events().find(e => e.kind === 'report').text, /auto-fix committed changes/);
});

test('auto-fix: a failing fix command is noted, never fatal; no fix config runs nothing', async () => {
  const s = await setup();
  s.host.state.config = { fix: ['prettier', '--write', '.'] };
  s.host.state.fixFails = true;
  const r = await s.core.call('report', { text: 'done' }, s.who);
  assert.match(r.fix, /auto-fix failed: .*command not found/);
  const t = await setup();
  await t.core.call('report', { text: 'done' }, t.who);
  assert.ok(!t.host.calls.some(c => c.startsWith('exec ')));
});

test('handoff/resume: the broker writes the state; the note keeps only what the delegator adds', async () => {
  const s = await setup();
  await s.core.call('report', { text: 'half', status: 'partial' }, s.who);
  await settle();
  const h = await s.core.call('handoff', { delegator: s.d, text: 'Decided: users table. Next: wire CLI.' });
  assert.match(h.state, /Reported, not merged: .*: partial/);
  const r = await s.core.call('resume', { delegator: s.d });
  assert.equal(r.delegator.handoff, 'Decided: users table. Next: wire CLI.');
  assert.match(r.state, new RegExp(`Reported, not merged: ${s.id}`));
});
