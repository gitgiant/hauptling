import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createReportTestCore as createCore } from './report-fixture.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';
import { settle, tempClones } from './clone-fixture.mjs';
import * as judge from '../src/judge.mjs';
import { slotSources } from '../src/improve.mjs';
import { runHook } from '../bin/hauptling.mjs';

// Self-improvement loop, part B, in the broker: a due batch starts a Score worker on another vendor (claude ↔ agy
// with codex off), its files are written, its submission is checked and stored, proposals are approved into
// `Improve:` workers; the cap and the 80% window hold batches back. The judge's output is faked.
const CLAUDE = readFileSync(new URL('./fixtures/transcripts/claude-session.jsonl', import.meta.url), 'utf8');

function fakeHost(root, written) {
  const slot = (s) => join(root, 'slots', s);
  return {
    workRoot: '/hl/work', slot, home: join(root, 'host-home'),
    async run(_s, argv, opts = {}) {
      if (argv[0] === 'sh' && typeof argv[3] === 'string' && argv[3].includes('/.hauptling/score/')) written.set(argv[3].replace(/^.*\/\.hauptling\/score\//, ''), opts.input);
      if (argv[0] === 'cat') throw new Error('no file'); return { stdout: '' };
    },
    async startWorker() {}, async stopWorker() {}, async pauseWorker() {}, async unpauseWorker() {}, async tmuxType() {},
    async tmuxAlive() { return true; }, async tmuxCapture() { return ''; }, async tmuxScreen() { return 'screen'; },
    transcriptsRoot: () => join(root, 'transcripts'),
    transcriptSources: ({ slot: s, vendor }) => (s ? slotSources(slot(s), vendor) : []),
    attachArgv: () => ['tmux', 'attach'],
    async hostGit() { return 'main'; },
  };
}

async function setup({ cap, local = null, vendorPrefer } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'improve-score-'));
  const db = openDb(':memory:');
  const written = new Map();
  const host = fakeHost(root, written);
  const cfg = loadModels(join(tmpdir(), 'none.json'));
  cfg.vendors.codex.enabled = false; // as on the user's host
  if (vendorPrefer) cfg.vendorPrefer = vendorPrefer;
  const gh = { gitAuthEnv: async () => ({}), prFind: async () => null, prCreate: async (slug) => ({ url: `https://github.com/${slug}/pull/5`, number: 5 }), requiredChecks: async () => [], prAutoMerge: async () => {}, prMerge: async () => {}, prView: async () => ({ state: 'OPEN', headRefOid: 'abc1234def', statusCheckRollup: [] }) };
  const settings = staticSettings({ flakyRerun: false });
  const clones = tempClones();
  const core = createCore({ db, host, settings, clone: clones.clone, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, models: () => cfg, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUNNER', parkDelayMs: 0, scoreCloseMs: 0, judgeRand: () => 0.99, local });
  await core.call('slots.set', { slots: ['hl-w1', 'hl-w2', 'hl-w3'] });
  if (cap != null) judge.setSettings(db, { cap });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const who = (id) => core.authenticate(row(id).token, 'ADMIN');
  /** n ended, flagged, measured claude agents waiting for a judge; the first has a kept transcript. */
  let made = 0;
  function ended(n, { vendor = 'claude', repo = 'gitgiant/demo' } = {}) {
    const ids = [];
    for (let i = 0; i < n; i++) {
      const id = `${vendor}_haiku-5-5_${(0x10000 + made++).toString(16).slice(-5)}`;
      db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, created_at, updated_at, role)
        VALUES (?, 'd_x', ?, 'haiku-5-5', ?, 'main', ?, 'Fix the parser', 'Fix the parser', 'merged', ?, ?, ?, 'impl')`).run(id, vendor, repo, `hl/${id}`, `t-${id}`, new Date().toISOString(), new Date().toISOString());
      db.prepare("INSERT INTO agent_metrics (agent, role, vendor, model, repo, state, ended_at, has_transcript, flagged, tool_calls) VALUES (?, 'impl', ?, 'haiku-5-5', ?, 'merged', ?, 1, 1, 8)").run(id, vendor, repo, new Date().toISOString());
      if (!i) {
        mkdirSync(join(root, 'transcripts', id, 'claude/projects/-work'), { recursive: true });
        writeFileSync(join(root, 'transcripts', id, 'claude/projects/-work/s1.jsonl'), CLAUDE);
      }
      db.prepare('INSERT INTO transcripts (agent, vendor, saved_at) VALUES (?, ?, ?)').run(id, vendor, new Date().toISOString());
      judge.considerAgent(db, { agent: id, vendor, has_transcript: 1, flagged: 1 });
      ids.push(id);
    }
    return ids;
  }
  const scorers = () => db.prepare("SELECT * FROM agents WHERE role = 'score' ORDER BY created_at").all();
  return { root, db, clones, core, row, who, ended, scorers, written };
}

test('a full batch of claude agents starts one agy Score worker on the Hauptling repo, with condensed transcripts and rubrics', async () => {
  const { db, core, ended, scorers, written } = await setup();
  const ids = ended(judge.BATCH);
  await core.call('improve.set', { sample: 20 }); // kicks the batches
  await settle(6);
  const [s] = scorers();
  assert.ok(s, 'a Score worker was spawned');
  assert.deepEqual([s.vendor, s.delegator, s.repo, s.title, s.want_host], ['agy', 'improve', 'gitgiant/hauptling', `Score: ${judge.BATCH} transcript(s)`, 'hub']);
  assert.match(s.model, /^gemini/, 'not agy\'s Claude models: the agents were Claude');
  assert.equal(judge.judgeModel(loadModels(join(tmpdir(), 'none.json')), 'agy', ['claude']).id, s.model);
  assert.deepEqual(db.prepare('SELECT agent FROM judge_queue WHERE judge = ? ORDER BY agent').all(s.id).map(r => r.agent), [...ids].sort());
  const d = db.prepare("SELECT * FROM delegators WHERE id = 'improve'").get();
  assert.deepEqual([d.kind, d.active, d.gate, d.automerge], ['improve', 0, 1, 1]);
  assert.match(s.brief, /hauptling improve submit/);
  for (const r of ['efficiency.md', 'tests.md', 'code.md', 'procedure.md']) assert.match(written.get(`rubrics/${r}`) || '', /insufficient_evidence/, r);
  assert.match(written.get(`${ids[0]}.md`), new RegExp(`^# ${ids[0]}\\nrole impl, claude haiku-5-5, repo gitgiant/demo`));
  assert.match(written.get(`${ids[0]}.md`), /## Transcript\n\n\[0\] user:/);
  assert.match(written.get(`${ids[1]}.md`), /\(no transcript\)/);
  // One Score worker per judge vendor at a time: ten more wait.
  ended(judge.BATCH);
  await core.call('improve.set', { cap: 10 });
  await settle(4);
  assert.equal(scorers().length, 1);
});

test('Score brief commands expose bounded Claude transcript previews and batch excerpts by citation', async (t) => {
  const { root, core, ended, scorers, written } = await setup();
  const ids = ended(judge.BATCH);
  const extra = Array.from({ length: 40 }, (_, i) => JSON.stringify({
    type: 'assistant',
    sessionId: 's1',
    message: { id: `extra-${i}`, content: [{ type: 'text', text: `Step ${i} 🧪\n[999] within a message\n${'x'.repeat(1500)}` }] },
  }));
  writeFileSync(join(root, 'transcripts', ids[0], 'claude/projects/-work/s1.jsonl'), [CLAUDE.trimEnd(), ...extra].join('\n'));
  await core.call('improve.set', {});
  await settle(6);

  const cwd = mkdtempSync(join(tmpdir(), 'score-excerpts-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, '.hauptling/score'), { recursive: true });
  writeFileSync(join(cwd, '.hauptling/brief.md'), scorers()[0].brief);
  const file = `${ids[0]}.md`;
  for (const name of [file, `${file}.index`]) writeFileSync(join(cwd, '.hauptling/score', name), written.get(name));
  const transcript = `.hauptling/score/${file}`;
  const [indexCommand, excerptCommand] = [...scorers()[0].brief.matchAll(/^```sh\n([\s\S]*?)^```/gm)]
    .map(([, script]) => script.replace('agent-id.md', file));
  const hook = (event, tool, input, response) => runHook('claude', event, {
    hook_event_name: event, cwd, tool_name: tool, tool_input: input, tool_response: response,
  }, async () => ({}));
  const blocked = await hook('PreToolUse', 'Read', { file_path: transcript });
  assert.equal(blocked.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(await hook('PreToolUse', 'Read', { file_path: `${transcript}.index`, offset: 1, limit: 50 }), null);

  const index = execFileSync('bash', ['-c', indexCommand], { cwd, encoding: 'utf8' });
  assert.match(index, /^2\t\d+\t\d+\t\[2\] read Read:/m);
  assert.match(index, /^11\t\d+\t\d+\t\[11\] assistant: Step 0 🧪 \[999\] within a message/m);
  assert.match(index, /^status\t\d+\t\d+\t… \d+ entries left out …$/m);
  assert.doesNotMatch(index, /^(25|999)\t/m);
  assert.ok(index.trimEnd().split('\n').every(row => row.split('\t')[3].length <= 96));

  const command = excerptCommand.replace('header 12 42', '2 11 50 4');
  assert.equal(await hook('PreToolUse', 'Bash', { command }), null);
  const stdout = execFileSync('bash', ['-c', command], { cwd, encoding: 'utf8' });
  const batch = /^\[2\] read Read: [^\n]+\n(\[11\] assistant: Step 0 🧪\n\[999\] within a message\nx+)\n(\[50\] assistant: Step 39 🧪\n\[999\] within a message\nx+)\n$/.exec(stdout);
  assert.ok(batch, 'the command prints only the first three selected entries');
  assert.deepEqual(batch.slice(1).map(excerpt => excerpt.length), [600, 600]);
  assert.equal(await hook('PostToolUse', 'Bash', { command }, { stdout, stderr: '', interrupted: false }), null);
});

test('submit stores scores and opens a proposal whose lost worker can be replaced with a chosen model', async () => {
  const { db, core, row, who, ended, scorers } = await setup();
  const ids = ended(judge.BATCH);
  await core.call('improve.set', {});
  await settle(6);
  const [s] = scorers();
  await core.call('hook', { vendor: 'agy', event: 'SessionStart', sessionId: 'x' }, who(s.id));
  await assert.rejects(core.call('report', { text: 'done' }, who(s.id)), /submits scores instead of a report/);
  await assert.rejects(core.call('improve.submit', { scores: { scores: [] } }, who(s.id)), /Not accepted:\n- missing: /);
  await assert.rejects(core.call('improve.submit', { scores: { scores: [] } }), /for Score workers/);
  const scores = ids.flatMap(a => judge.RUBRICS.map(r => ({ agent: a, rubric: r, label: a === ids[0] && r === 'efficiency' ? 0.2 : 1, reason: 'ok' })));
  const proposals = [{ agents: [ids[0]], rubric: 'efficiency', title: 'Reads whole files', failure_mode: 'Re-reads', cause: 'No line ranges', suggested: 'A brief line', target: 'gitgiant/hauptling', difficulty: 'easy', evidence: [{ agent: ids[0], excerpt: '[3] read src/x.mjs (whole)' }] }];
  const r = await core.call('improve.submit', { scores: { scores, proposals } }, who(s.id));
  assert.equal(r.recorded, judge.BATCH * 4);
  const [p] = await core.call('improve.list', {});
  assert.deepEqual([p.state, p.count, p.target, p.title], ['open', 1, 'gitgiant/hauptling', 'Reads whole files']);
  assert.equal(db.prepare('SELECT pinned FROM transcripts WHERE agent = ?').get(ids[0]).pinned, 1);
  const ev = db.prepare("SELECT kind, quiet, text FROM events WHERE delegator = 'improve' ORDER BY id").all();
  assert.ok(ev.some(e => e.kind === 'proposal' && e.text.includes(p.id)), 'a [proposal] event');
  assert.deepEqual(ev.filter(e => !e.quiet), [], 'quiet: they wake no delegator');
  await settle(3);
  assert.equal(row(s.id).state, 'closed', 'closed after its submit');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM judge_queue WHERE done_at IS NULL').get().n, 0);
  const shown = await core.call('improve.show', { agent: ids[0] });
  assert.equal(shown.scores.find(x => x.rubric === 'efficiency').label, 0.2);
  assert.equal(shown.scores[0].judge_model, s.model);

  // Approve: one worker on the target, no delegator CLI, titled Improve:, model by rule from the difficulty.
  const a = await core.call('improve.approve', { proposal: p.id });
  await settle();
  const w = row(a.worker);
  assert.deepEqual([w.delegator, w.repo, w.title, w.role], ['improve', 'gitgiant/hauptling', 'Improve: Reads whole files', 'impl']);
  const tier = loadModels(join(tmpdir(), 'none.json')).vendors[w.vendor].models.find(m => m.id === w.model).tier;
  assert.equal(tier, 1, 'easy → the rule\'s tier 1');
  assert.match(w.brief, /Failure mode: Re-reads/);
  assert.match(w.brief, /\[3\] read src\/x\.mjs \(whole\)/);
  const shownP = await core.call('improve.proposal', { proposal: p.id });
  assert.deepEqual([shownP.state, shownP.worker], ['approved', a.worker]);
  await assert.rejects(core.call('improve.approve', { proposal: p.id }), /only an open or reopened/);
  // Killing the worker before it reports keeps the approval and its evidence.
  await core.call('kill', { agent: a.worker });
  await settle();
  const lost = await core.call('improve.proposal', { proposal: p.id });
  assert.deepEqual([lost.state, lost.worker], ['approved', null]);
  assert.equal(db.prepare('SELECT pinned FROM transcripts WHERE agent = ?').get(ids[0]).pinned, 1);
  await assert.rejects(core.call('improve.approve', { proposal: p.id, vendor: 'claude', model: 'missing' }), /No claude model/);
  const retryable = await core.call('improve.proposal', { proposal: p.id });
  assert.deepEqual([retryable.state, retryable.worker], ['approved', null]);
  const override = { proposal: p.id, vendor: 'claude', model: 'sonnet-5-5', effort: 'high' };
  const approvals = await Promise.allSettled([core.call('improve.approve', override), core.call('improve.approve', override)]);
  assert.equal(approvals.filter(x => x.status === 'fulfilled').length, 1);
  assert.match(approvals.find(x => x.status === 'rejected').reason.message, /only an open or reopened/);
  const replacement = approvals.find(x => x.status === 'fulfilled').value;
  assert.notEqual(replacement.worker, a.worker);
  const fix = row(replacement.worker);
  assert.deepEqual([fix.vendor, fix.model, fix.effort], ['claude', 'sonnet-5-5', 'high']);
  assert.equal((await core.call('improve.proposal', { proposal: p.id })).worker, fix.id);
  const event = db.prepare("SELECT text, data FROM events WHERE delegator = 'improve' AND kind = 'proposal' ORDER BY id DESC LIMIT 1").get();
  assert.match(event.text, /approved: .* \(claude sonnet-5-5\)/);
  assert.deepEqual(JSON.parse(event.data), { proposal: p.id, state: 'approved', worker: fix.id, vendor: 'claude', model: 'sonnet-5-5' });
  await core.call('kill', { agent: fix.id });
});

test('approval attaches recent decision outcomes to the spawned improvement worker brief', async () => {
  const { db, core, row } = await setup();
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO proposals (id, title, rubric, failure_mode, cause, suggested, target, difficulty, state, count, created_at, updated_at)
    VALUES ('ip_route', 'Decision routing fix proceeds without a breakdown', 'code', 'fallbacks changed without data', 'worker could not read decision_calls', 'attach the failure breakdown', ?, 'easy', 'open', 1, ?, ?)`)
    .run(judge.HAUPTLING_REPO, at, at);
  const add = db.prepare("INSERT INTO local_calls (at, job, outcome, error) VALUES (?, 'decision', ?, 'private endpoint error')");
  for (const outcome of ['busy', 'busy', 'ok', 'timeout']) add.run(at, outcome);

  const { worker } = await core.call('improve.approve', { proposal: 'ip_route' });
  const { brief } = row(worker);
  assert.match(brief, /Broker local_calls, decision job, .*busy=2, ok=1, timeout=1\./);
  assert.match(brief, /identify the failure category before changing fallback routing/);
  assert.doesNotMatch(brief, /private endpoint error/);
  await core.call('kill', { agent: worker });
  await settle();
});

test('automatic approval and the model picker honor vendor tier caps', async () => {
  const { db, core, row } = await setup({ vendorPrefer: { claude: 'cheap', agy: 'cheap' } });
  const at = new Date().toISOString();
  const proposal = 'ip_capped';
  db.prepare(`INSERT INTO proposals (id, title, rubric, failure_mode, cause, suggested, target, difficulty, state, created_at, updated_at)
    VALUES (?, 'Fix a hard problem', 'code', 'f', 'c', 's', ?, 'hard', 'open', ?, ?)`)
    .run(proposal, judge.HAUPTLING_REPO, at, at);
  const cfg = loadModels(join(tmpdir(), 'none.json'));
  const catalog = await core.call('improve.models');
  assert.deepEqual(catalog, ['claude', 'agy'].map(vendor => ({
    vendor, models: cfg.vendors[vendor].models.filter(m => m.tier <= 1).map(m => m.id),
  })));
  const { worker } = await core.call('improve.approve', { proposal });
  const { vendor, model } = row(worker);
  assert.equal(cfg.vendors[vendor].models.find(m => m.id === model).tier, 1);
  await core.call('kill', { agent: worker });
});

test('a Score worker that ends without submitting hands its batch back', async () => {
  const { db, core, ended, scorers } = await setup();
  ended(judge.BATCH);
  await core.call('improve.set', {});
  await settle(6);
  const [s] = scorers();
  await core.call('kill', { agent: s.id });
  await settle(6);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM judge_queue WHERE judge = ? AND done_at IS NULL').get(s.id).n, 0);
  const next = scorers().find(x => x.id !== s.id);
  assert.ok(next, 'a new Score worker took the batch');
  assert.equal(db.prepare('SELECT MAX(attempts) n FROM judge_queue').get().n, 2);
});

test('cap and window: no Score worker on a vendor over its daily points or at 80% of a window', async () => {
  const { db, core, ended, scorers } = await setup();
  ended(judge.BATCH);
  db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, created_at, updated_at, role, points_5h)
    VALUES ('agy_gemini_aaaaa', 'improve', 'agy', 'gemini-4-neon-medium', 'gitgiant/hauptling', '', 'b', 'x', 'Score: 1', 'closed', 'tk', ?, ?, 'score', 10)`).run(new Date().toISOString(), new Date().toISOString());
  await core.call('improve.set', {});
  await settle(4);
  assert.equal(scorers().filter(x => x.state !== 'closed').length, 0, 'agy spent its 10 points today');
  db.prepare("INSERT INTO slot_usage (slot, vendor, window, used_pct, resets_at, at) VALUES ('hl-w1', 'agy', '5h', 85, ?, ?)").run(new Date(Date.now() + 3600e3).toISOString(), new Date().toISOString());
  await core.call('improve.set', { cap: '20pt' });
  await settle(4);
  assert.equal(scorers().filter(x => x.state !== 'closed').length, 0, 'agy at 85% of its Gemini 5h window');
  db.prepare("UPDATE slot_usage SET used_pct = 40").run();
  await core.call('improve.set', { cap: '20pt' });
  await settle(6);
  assert.equal(scorers().filter(x => x.state !== 'closed').length, 1);
});

test('an agent that ends is drawn for judging when measured (with a kept transcript)', async () => {
  const { root, db, core, row, who } = await setup();
  judge.setSettings(db, { sample: 100 });
  const { id: d } = await core.call('delegator.start', { repo: 'gitgiant/demo' });
  const spawnOne = async (sessionId, transcript) => {
    const { id } = await core.call('spawn', { brief: 'task', vendor: 'claude', mode: 'cheapest', delegator: d });
    await settle();
    await core.call('hook', { vendor: 'claude', event: 'SessionStart', sessionId }, who(id));
    if (transcript) {
      const dir = join(root, 'slots', row(id).slot, 'claude/projects/-work');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${sessionId}.jsonl`), CLAUDE);
    }
    await core.call('kill', { agent: id });
    await settle(4);
    return id;
  };
  const a = await spawnOne('sess-j1', true);
  assert.equal(row(a).state, 'killed');
  assert.equal(db.prepare('SELECT reason FROM judge_queue WHERE agent = ?').get(a)?.reason, 'sample', 'drawn: --sample 100');
  const b = await spawnOne('sess-j2', false);
  assert.equal(db.prepare('SELECT reason FROM judge_queue WHERE agent = ?').get(b), undefined, 'no transcript: nothing to judge');
});

test('long transcripts reach the judge with a local summary; a sampled miss too many stops triage with an event', async () => {
  const jobs = [];
  const local = { async call(job) { jobs.push(job); return { text: 'Read x again and again [2].', model: 'qwen' }; } };
  const { root, db, core, who, ended, scorers, written } = await setup({ local });
  const ids = ended(judge.BATCH);
  const line = (i) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T10:00:00Z', sessionId: 's1', message: { id: `m${i}`, role: 'assistant', content: [{ type: 'text', text: `step ${i} ${'y'.repeat(600)}` }] } });
  writeFileSync(join(root, 'transcripts', ids[0], 'claude/projects/-work/s1.jsonl'), Array.from({ length: 50 }, (_, i) => line(i)).join('\n'));
  await core.call('improve.set', {});
  await settle(6);
  const [s] = scorers();
  assert.deepEqual(jobs, ['summary']);
  assert.match(written.get(`${ids[0]}.md`), /summarised by local model qwen[\s\S]*Read x again[\s\S]*step 49 /);
  const index = written.get(`${ids[0]}.md.index`);
  assert.match(index, /^summary\t\d+\t\d+\t\(Entries \[0\]/m);
  assert.match(index, /^49\t\d+\t\d+\t\[49\] assistant: step 49 /m);
  assert.doesNotMatch(index, /^2\t/m, 'summary citations are not indexed as verbatim entries');
  // 29 sampled agents already judged, all misses; this batch's sampled one is the 30th.
  const at = new Date().toISOString();
  const tri = db.prepare("INSERT INTO triage (agent, rubric, failed, note, model, at) VALUES (?, 'code', 0, '', 'qwen', ?)");
  for (let i = 0; i < 29; i++) {
    db.prepare("INSERT INTO judge_queue (agent, reason, queued_at, judge, done_at, outcome) VALUES (?, 'sample', ?, 'j', ?, 'scored')").run(`old${i}`, at, at);
    db.prepare("INSERT INTO scores (agent, rubric, label, reason, judge, at) VALUES (?, 'code', 0.2, 'r', 'j', ?)").run(`old${i}`, at);
    tri.run(`old${i}`, at);
  }
  db.prepare("UPDATE judge_queue SET reason = 'sample' WHERE agent = ?").run(ids[1]);
  tri.run(ids[1], at);
  await core.call('hook', { vendor: 'agy', event: 'SessionStart', sessionId: 'x' }, who(s.id));
  const scores = ids.flatMap(a => judge.RUBRICS.map(r => ({ agent: a, rubric: r, label: 1, reason: 'ok' })));
  await core.call('improve.submit', { scores: { scores, proposals: [] } }, who(s.id));
  assert.match(db.prepare("SELECT text FROM events WHERE delegator = 'improve' AND kind = 'triage'").get().text, /stops escalating.*29 of the 30/);
  assert.equal((await core.call('improve.stats', {})).triage.stopped.missed, 29);
});
