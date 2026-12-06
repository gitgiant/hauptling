// PRD "Claude's "Teach auto mode" screen never blocks a worker".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { readScreen } from '../src/screens.mjs';
import { prepare } from '../src/vendors.mjs';
import { createDelegatorSessions, quietHostClaude } from '../src/delegators.mjs';
import { agentWorking, tempClones } from './clone-fixture.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/screens/${name}.txt`, import.meta.url), 'utf8');
const OFFER = fixture('claude-auto-mode-offer');
const SETUP = fixture('claude-auto-mode-setup');
const INPUT = '\n────\n❯ \n────\n  ⏵⏵ auto mode on';

async function setup() {
  const db = openDb(':memory:');
  const keys = [];
  const typed = [];
  const host = {
    screen: '', workRoot: '/hl/work',
    async run(user, argv) { if (argv[0] === 'cat') throw new Error('no file'); return { stdout: '' }; },
    async startWorker() {}, async restartWorker() { return false; }, async stopWorker() {},
    async tmuxType(s, id, text) { typed.push({ text, screen: this.screen }); },
    async tmuxKeys(s, id, args) { keys.push(...args); this.screen = INPUT; },
    async tmuxAlive() { return true; }, async cliState() { return 'up'; },
    async tmuxCapture() { return this.screen; }, attachArgv: () => [], async hostGit() { return 'main'; },
  };
  const clones = tempClones({});
  const core = createCore({ db, host, clone: clones.clone, github: { gitAuthEnv: async () => ({}) }, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => {}, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'x/y', rules: false });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest', allowTier: true });
  await agentWorking(db, id);
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const unread = () => db.prepare('SELECT COUNT(*) n FROM mail WHERE recipient = ? AND seen_at IS NULL').get(id).n;
  const mailIt = (text) => db.prepare('INSERT INTO mail (recipient, sender, text, at) VALUES (?, ?, ?, ?)').run(id, 'peer', text, new Date().toISOString());
  const who = core.authenticate(row().token, 'ADMIN');
  return { db, host, core, id, row, unread, mailIt, keys, typed, who };
}

test('both screens are a dismissable notice, not a prompt; quoted in a transcript they are neither', () => {
  for (const [screen, what] of [[OFFER, 'auto mode offer'], [SETUP, 'auto mode setup']]) {
    const v = readScreen('claude', screen);
    assert.equal(v.dismiss, what);
    assert.equal(v.prompt, null);
    assert.equal(readScreen('claude', screen + INPUT).dismiss, null);
    assert.equal(readScreen('codex', screen).dismiss, null);
  }
});

for (const [name, screen] of [['offer', OFFER], ['setup', SETUP]]) {
  test(`watch presses Escape on the ${name} screen at once, without blocking, and types waiting mail after it`, async () => {
    const { host, core, row, unread, mailIt, keys, typed } = await setup();
    mailIt('hello');
    host.screen = screen;
    await core.watch();
    assert.deepEqual(keys, ['Escape']);
    assert.equal(row().state, 'working');
    assert.equal(typed.length, 1);
    assert.equal(typed[0].screen, INPUT, 'typed only after the notice was gone');
    assert.match(typed[0].text, /hello/);
    assert.equal(unread(), 0);
  });

  test(`unstick dismisses the ${name} screen`, async () => {
    const { host, core, id, row, keys } = await setup();
    host.screen = screen;
    const r = await core.call('unstick', { agent: id });
    assert.deepEqual(keys, ['Escape']);
    assert.match(r.found.join(), /auto mode/);
    assert.match(r.did.join(), /Escape/);
    assert.equal(row().state, 'working');
  });
}

test('mail typed just before the notice showed is delivered again; mail a hook answered is not', async () => {
  for (const landed of [false, true]) {
    const { db, host, core, id, mailIt, keys, typed, who } = await setup();
    db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(id);
    mailIt('swallowed?');
    host.screen = INPUT;
    await core.watch();
    assert.equal(typed.length, 1);
    if (landed) await core.call('hook', { vendor: 'claude', event: 'UserPromptSubmit' }, who);
    host.screen = OFFER;
    await core.watch();
    assert.deepEqual(keys, ['Escape']);
    assert.equal(typed.length, landed ? 1 : 2);
    if (!landed) assert.match(typed[1].text, /swallowed\?/);
  }
});

test('mail arriving while the notice shows: Escape first, then the text', async () => {
  const { db, host, core, id, keys, typed } = await setup();
  db.prepare('UPDATE agents SET idle = 1 WHERE id = ?').run(id);
  host.screen = OFFER;
  await core.call('mail.send', { from: 'user', to: id, text: 'new mail' }, { role: 'admin' });
  for (let i = 0; i < 100 && !typed.length; i++) await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(keys, ['Escape']);
  assert.equal(typed[0].screen, INPUT);
  assert.match(typed[0].text, /new mail/);
});

test('prepare writes "Don\'t show again" for a worker and keeps the rest of .claude.json', () => {
  const home = mkdtempSync(join(tmpdir(), 'hl-notice-'));
  try {
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ numStartups: 9, autoModeEnvSetup: { denials: 3 } }));
    prepare('claude', '/work', home, { env: {} });
    const st = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
    assert.deepEqual(st.autoModeEnvSetup, { denials: 3, dismissed: true });
    assert.equal(st.numStartups, 9);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('delegator run sets it on the host before claude starts; an unreadable file is left alone', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hl-notice-'));
  try {
    const path = join(home, '.claude.json');
    writeFileSync(path, JSON.stringify({ oauthAccount: { a: 1 } }), { mode: 0o600 });
    const order = [];
    const sessions = createDelegatorSessions({
      tmux: async (args) => { if (args[0] === 'new-session') order.push(readFileSync(path, 'utf8')); return ''; },
      run: async () => ({ code: 0, stdout: '', stderr: '' }), signedIn: () => ({ ok: true }), detect: () => ({ test: null }),
      quietClaude: () => quietHostClaude({ env: {}, homeDir: home }),
    });
    await sessions.start({ repo: home, cli: 'claude' });
    const st = JSON.parse(order[0]);
    assert.equal(st.autoModeEnvSetup.dismissed, true);
    assert.deepEqual(st.oauthAccount, { a: 1 });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(quietHostClaude({ env: {}, homeDir: home }), false, 'written once');
    writeFileSync(path, '{ broken');
    assert.throws(() => quietHostClaude({ env: {}, homeDir: home }));
    assert.equal(readFileSync(path, 'utf8'), '{ broken');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
