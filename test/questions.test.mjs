// Questions never sit unseen (PRD): an ask reaches the delegator; an unanswered question escalates once.
import * as A from '../src/agents.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

const settle = () => new Promise(r => setTimeout(r, 20));

async function setup() {
  const db = openDb(':memory:');
  const typed = [];
  const host = {
    workRoot: '/hl/work',
    async run(user, argv) {
      const g = argv[0] === 'git' ? argv.slice(3) : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'symbolic-ref') return { stdout: 'origin/main\n' };
      if (g?.[0] === 'rev-parse') return { stdout: 'abc1234\n' };
      if (argv[0] === 'cat') throw new Error('no file');
      return { stdout: '' };
    },
    async startWorker() {}, async stopWorker() {}, async pauseWorker() {}, async unpauseWorker() {},
    async tmuxType(user, session, text) { typed.push(text); },
    async tmuxAlive() { return true; },
    async cliState() { return 'up'; },
    async tmuxCapture() { return ''; },
    attachArgv: () => [],
    async hostGit() { return 'main'; },
  };
  const core = createCore({ db, host, github: { gitAuthEnv: async () => ({}) }, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => {}, models: () => loadModels(join(tmpdir(), 'none.json')), workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN' });
  await core.call('delegator.start', { repo: 'x/y' });
  const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest' });
  await settle();
  const row = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = core.authenticate(row().token, 'ADMIN');
  const events = (kind) => db.prepare('SELECT text, quiet FROM events WHERE agent = ? AND kind = ? ORDER BY id').all(id, kind);
  const asks = () => db.prepare('SELECT * FROM asks WHERE agent = ? ORDER BY id').all(id);
  const mails = () => db.prepare("SELECT text FROM mail WHERE recipient = ? AND sender = 'user'").all(id);
  const after = (m) => core.reconcile(Date.now() + m * 60e3);
  const escalations = () => events('stuck').filter(e => /waiting on a question/.test(e.text));
  return { db, core, typed, id, row, who, events, asks, mails, after, escalations };
}

test('ask: the delegator hears [question] with choices, page and how to reply; a reply settles it once', async () => {
  const s = await setup();
  const q = await s.core.call('ask', { question: 'Which DB?', choices: ['sqlite', 'postgres'] }, s.who);
  const [e, ...more] = s.events('question');
  assert.equal(more.length, 0);
  assert.equal(e.quiet, 0);
  assert.match(e.text, /asks: Which DB\?\n  choices: sqlite \| postgres/);
  assert.ok(e.text.includes(`hauptling reply ${s.id} "<answer>"`));
  assert.match(e.text, new RegExp(`/ask/${q.ask}\\?k=`));
  await s.core.call('reply', { agent: s.id, text: 'sqlite' });
  assert.equal(s.asks()[0].answer, 'sqlite');
  assert.ok(s.asks()[0].answered_at);
  assert.equal(s.row().state, 'working');
  assert.equal(s.mails().length, 1);
  assert.deepEqual(await s.core.call('answer', { ask: q.ask, choice: 1 }), { already: 'sqlite' });
  assert.equal(s.mails().length, 1);
});

test('ask: a long question keeps the reply line and page within the event', async () => {
  const s = await setup();
  await s.core.call('ask', { question: 'q'.repeat(300), choices: ['a'.repeat(80), 'b'.repeat(80), 'c'.repeat(80)] }, s.who);
  assert.match(s.events('question')[0].text, /hauptling reply .* "<answer>"`, or on http\S+\/ask\/\d+\?k=\S+$/);
});

test('unanswered ask: one [stuck] after 20 min, once per question, none once answered', async () => {
  const s = await setup();
  await s.core.call('ask', { question: 'Which DB?', choices: ['a', 'b'] }, s.who);
  await s.after(19);
  assert.equal(s.escalations().length, 0);
  await s.after(21);
  await s.after(40);
  assert.equal(s.escalations().length, 1);
  assert.match(s.escalations()[0].text, new RegExp(`^${s.id} stuck: waiting on a question for 2\\d min; answer with \`hauptling reply ${s.id} `));
  // Paused and back: the same question is not told again.
  s.db.prepare('UPDATE agents SET paused_at = ? WHERE id = ?').run(new Date().toISOString(), s.id);
  await s.after(41);
  s.db.prepare('UPDATE agents SET paused_at = NULL WHERE id = ?').run(s.id);
  await s.after(42);
  assert.equal(s.escalations().length, 1);
  await s.core.call('answer', { ask: s.asks()[0].id, choice: 0 });
  await s.after(60);
  assert.equal(s.escalations().length, 1);
  assert.equal(s.row().stuck, null);
  await settle();
  await s.core.call('ask', { question: 'And now?', choices: [] }, s.who);
  await s.after(25);
  assert.equal(s.escalations().length, 2);
});

test('unanswered report --status question: [stuck] after 20 min even after its turn ended; a reply clears it', async () => {
  const s = await setup();
  const ask = () => s.core.call('report', { text: 'need a call', status: 'question', questions: ['A or B?'] }, s.who);
  await ask();
  await s.core.call('hook', { vendor: 'claude', event: 'Stop' }, s.who);
  await s.after(21);
  await s.after(30);
  assert.equal(s.escalations().length, 1);
  assert.match(s.escalations()[0].text, /asked: A or B\?/);

  const answered = await setup();
  await answered.core.call('report', { text: 'need a call', status: 'question', questions: ['A or B?'] }, answered.who);
  await answered.core.call('reply', { agent: answered.id, text: 'A' });
  await answered.after(25);
  assert.equal(answered.escalations().length, 0);
});

test('report --status question: hooks keep it blocked and it gets no idle nudge, until answered', async () => {
  const s = await setup();
  await s.core.call('report', { text: 'need a call', status: 'question', questions: ['A or B?'] }, s.who);
  for (const event of ['PostToolUse', 'Stop']) await s.core.call('hook', { vendor: 'claude', event }, s.who);
  assert.equal(s.row().state, 'blocked');
  assert.equal(s.row().idle, 1);
  const old = new Date(Date.now() - 60 * 60e3).toISOString();
  s.db.prepare('UPDATE identities SET seen_at = ? WHERE identity = ?').run(old, s.id);
  s.db.prepare('UPDATE agents SET last_activity_at = ? WHERE id = ?').run(old, s.id);
  await s.core.watch();
  assert.equal(s.row().state, 'blocked');
  assert.deepEqual(s.typed, []);
  assert.equal(s.mails().length, 0);
  await s.core.call('unstick', { agent: s.id });
  assert.equal(s.row().state, 'blocked');
  await s.core.call('reply', { agent: s.id, text: 'A' });
  assert.equal(s.row().state, 'working');
  await s.core.call('hook', { vendor: 'claude', event: 'PostToolUse' }, s.who);
  assert.equal(s.row().state, 'working');
});

test('report --status question answered while paused: still paused, and resumes working', async () => {
  const s = await setup();
  await s.core.call('report', { text: 'need a call', status: 'question', questions: ['A or B?'] }, s.who);
  await s.core.call('pause', { agent: s.id });
  assert.equal(A.pausedBlocked(s.row()), true);
  await s.core.call('reply', { agent: s.id, text: 'A' });
  assert.deepEqual([s.row().state, A.shown(s.row()), A.frozen(s.row())], ['working', 'paused', true]);
  await s.core.call('unpause', { agent: s.id });
  assert.deepEqual([A.shown(s.row()), A.paused(s.row())], ['working', false]);
});
