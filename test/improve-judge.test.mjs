import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { loadModels } from '../src/models.mjs';
import * as judge from '../src/judge.mjs';
import { improveListText, proposalText } from '../bin/hauptling.mjs';

// Self-improvement loop, part B, without the broker: sampling, batches and judge vendors, the cap, submissions,
// proposals (evidence attach, pins, reopen, verify), condensed transcripts. The judge's output is faked.
const cfg = () => loadModels(join(tmpdir(), 'none.json'));
const T0 = '2026-12-01T10:00:00.000Z';
const later = (h) => new Date(Date.parse(T0) + h * 3600e3).toISOString();

function store() {
  const db = openDb(':memory:');
  const agent = (id, { vendor = 'claude', role = 'impl', repo = 'gitgiant/demo', created = T0, flagged = 0 } = {}) => {
    db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, created_at, updated_at, role)
      VALUES (?, 'd_1', ?, 'm', ?, 'main', ?, 'the brief', 'a task', 'killed', ?, ?, ?, ?)`).run(id, vendor, repo, `hl/${id}`, `tok-${id}`, created, created, role);
    db.prepare("INSERT INTO agent_metrics (agent, role, vendor, model, repo, state, ended_at, has_transcript, flagged) VALUES (?, ?, ?, 'm', ?, 'killed', ?, 1, ?)").run(id, role, vendor, repo, created, flagged);
    db.prepare("INSERT INTO transcripts (agent, vendor, saved_at) VALUES (?, ?, ?)").run(id, vendor, created);
    return { agent: id, vendor, role, repo, has_transcript: 1, flagged };
  };
  return { db, agent };
}
const score = (agent, rubric, label = 1, reason = 'fine') => ({ agent, rubric, label, reason });
const allScores = (agents, over = {}) => agents.flatMap(a => judge.RUBRICS.map(r => score(a, r, over[`${a} ${r}`] ?? 1)));
let seq = 0;
const newId = () => `ip_${String(++seq).padStart(6, '0')}`;

test('sampling: flagged always, unflagged by the draw, once per agent; a later flag still queues it', () => {
  const { db, agent } = store();
  assert.equal(judge.pickReason({ has_transcript: 1, flagged: 1 }, 0, () => 0.99), 'flagged');
  assert.equal(judge.pickReason({ has_transcript: 1, flagged: 0 }, 20, () => 0.19), 'sample');
  assert.equal(judge.pickReason({ has_transcript: 1, flagged: 0 }, 20, () => 0.2), null);
  assert.equal(judge.pickReason({ has_transcript: 0, flagged: 1 }, 100, () => 0), null, 'no transcript: nothing to judge');
  const a = agent('claude_a_00001');
  assert.equal(judge.considerAgent(db, a, { rand: () => 0.9 }), null);
  assert.equal(judge.considerAgent(db, a, { rand: () => 0 }), null, 'drawn once: a re-measure does not draw again');
  assert.equal(judge.considerAgent(db, { ...a, flagged: 1 }, { rand: () => 0.9 }), 'flagged', 'flagged after a restart');
  assert.equal(judge.waiting(db).length, 1);
  judge.setSettings(db, { sample: 100 });
  const b = agent('claude_b_00002');
  assert.equal(judge.considerAgent(db, b, { rand: () => 0.99 }), 'sample');
  assert.deepEqual(judge.waiting(db).map(r => [r.agent, r.reason]), [['claude_a_00001', 'flagged'], ['claude_b_00002', 'sample']]);
});

test('settings: --sample, --cap in points, --repo; bad values refused', () => {
  const { db } = store();
  assert.deepEqual(judge.settings(db), { sample: 20, cap: 10, repo: 'gitgiant/hauptling' });
  assert.deepEqual(judge.setSettings(db, { sample: '5', cap: '4pt', repo: 'me/hl' }), { sample: 5, cap: 4, repo: 'me/hl' });
  assert.throws(() => judge.setSettings(db, { sample: 120 }), /percentage/);
  assert.throws(() => judge.setSettings(db, { cap: 'lots' }), /points/);
});

test('judge vendor: another enabled vendor, claude ↔ agy with codex off; alone → itself; the model avoids the scored family', () => {
  assert.deepEqual(judge.judgeVendors('claude', ['claude', 'codex', 'agy']), ['codex', 'agy']);
  assert.deepEqual(judge.judgeVendors('claude', ['claude', 'agy']), ['agy']);
  assert.deepEqual(judge.judgeVendors('agy', ['claude', 'agy']), ['claude']);
  assert.deepEqual(judge.judgeVendors('codex', ['claude', 'agy']), ['claude', 'agy'], 'a disabled vendor\'s agents: any enabled one');
  assert.deepEqual(judge.judgeVendors('claude', ['claude']), ['claude']);
  const c = cfg();
  const onAgy = judge.judgeModel(c, 'agy', ['claude']);
  assert.equal(onAgy.tier, 2);
  assert.match(onAgy.id, /^gemini/, 'agy judging Claude agents runs Gemini, not its Claude models');
  assert.equal(judge.judgeModel(c, 'claude', ['agy']).tier, 2);
});

test('batches: due when full or the oldest waited 24 h; never on the scored vendor; canJudge (cap, window) can hold them', () => {
  const { db, agent } = store();
  for (let i = 0; i < 12; i++) judge.considerAgent(db, agent(`claude_x_${String(i).padStart(5, '0')}`, { flagged: 1 }), { at: later(i / 10) });
  judge.considerAgent(db, agent('agy_g_00001', { vendor: 'agy', flagged: 1 }), { at: later(0) });
  const enabledInOrder = ['claude', 'agy'];
  const asked = [];
  const canJudge = (v, scored) => { asked.push([v, scored]); return { model: `${v}-judge` }; };
  const b = judge.nextBatch(judge.waiting(db), { enabledInOrder, canJudge, at: later(2) });
  assert.equal(b.vendor, 'agy');
  assert.equal(b.agents.length, judge.BATCH);
  assert.ok(b.agents.every(r => r.vendor === 'claude'), 'agy judges only the claude agents');
  assert.deepEqual(asked[0], ['agy', ['claude']]);
  // The single agy agent: not due until it has waited 24 h, then claude judges it.
  judge.assignBatch(db, 'agy_judge_1', b.agents.map(r => r.agent));
  const rest = () => judge.waiting(db, ['agy_judge_1']);
  assert.equal(judge.nextBatch(rest(), { enabledInOrder, canJudge: () => null, at: later(2) }), null);
  assert.equal(judge.nextBatch(rest().filter(r => r.vendor === 'agy'), { enabledInOrder, canJudge, at: later(2) }), null, 'one agent, not yet due');
  const late = judge.nextBatch(rest(), { enabledInOrder, canJudge, at: later(25) });
  assert.equal(late.vendor, 'claude');
  assert.deepEqual(late.agents.map(r => r.agent), ['agy_g_00001']);
  // Capped or at 80%: canJudge says no, nothing starts.
  assert.equal(judge.nextBatch(rest(), { enabledInOrder, canJudge: () => null, at: later(25) }), null);
});

test('cap: points of a vendor\'s Score workers started in the last 24 h', () => {
  const { db } = store();
  const scorer = (id, vendor, points, created) => db.prepare(`INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, created_at, updated_at, role, points_5h)
    VALUES (?, 'improve', ?, 'm', 'r', '', 'b', 'x', 'Score: 1', 'closed', ?, ?, ?, 'score', ?)`).run(id, vendor, `t${id}`, created, created, points);
  scorer('agy_s_1', 'agy', 6, later(0));
  scorer('agy_s_2', 'agy', 3, later(10));
  scorer('agy_s_3', 'agy', 50, later(-30));
  scorer('claude_s_1', 'claude', 4, later(10));
  assert.equal(judge.spentToday(db, 'agy', Date.parse(later(12))), 9);
  assert.equal(judge.spentToday(db, 'claude', Date.parse(later(12))), 4);
});

test('releasing a batch: requeued, dropped after the second attempt', () => {
  const { db, agent } = store();
  judge.considerAgent(db, agent('claude_r_00001', { flagged: 1 }));
  judge.assignBatch(db, 'j1', ['claude_r_00001']);
  assert.deepEqual(judge.releaseBatch(db, 'j1'), { requeued: 1, dropped: 0 });
  assert.equal(judge.waiting(db).length, 1);
  judge.assignBatch(db, 'j2', ['claude_r_00001']);
  assert.deepEqual(judge.releaseBatch(db, 'j2'), { requeued: 0, dropped: 1 });
  assert.equal(judge.waiting(db).length, 0);
});

test('submission: every agent × rubric, labels, failed scores need a proposal, targets and matches checked', () => {
  const batch = ['claude_a_00001', 'claude_b_00002'];
  const repos = { claude_a_00001: 'gitgiant/demo', claude_b_00002: 'gitgiant/demo' };
  const known = new Map([['ip_000abc', { id: 'ip_000abc' }]]);
  const check = (sub) => judge.validateSubmission(sub, { batch, repos, known });
  assert.throws(() => check({}), /scores/);
  assert.throws(() => check({ scores: allScores(batch).slice(1) }), /missing: claude_a_00001 efficiency/);
  assert.throws(() => check({ scores: [...allScores(batch).slice(1), score('claude_a_00001', 'efficiency', 0.5)] }), /label must be/);
  assert.throws(() => check({ scores: [...allScores(batch), score('claude_z_00009', 'tests')] }), /not in your batch/);
  const failing = allScores(batch, { 'claude_a_00001 efficiency': 0.2 });
  assert.throws(() => check({ scores: failing }), /scored 0.2: add a proposal/);
  const proposal = { agents: ['claude_a_00001'], rubric: 'efficiency', title: 'Re-reads', failure_mode: 'f', cause: 'c', suggested: 's', target: 'gitgiant/demo', difficulty: 'easy', evidence: [{ agent: 'claude_a_00001', excerpt: '[3] read x (whole)' }] };
  assert.throws(() => check({ scores: failing, proposals: [{ ...proposal, target: 'someone/else' }] }), /target must be gitgiant\/hauptling or gitgiant\/demo/);
  assert.throws(() => check({ scores: failing, proposals: [{ ...proposal, difficulty: 'tricky' }] }), /difficulty/);
  assert.throws(() => check({ scores: failing, proposals: [{ match: 'ip_nope', agents: ['claude_a_00001'], rubric: 'efficiency', evidence: proposal.evidence }] }), /no proposal ip_nope/);
  const ok = check({ scores: failing.map(s => (s.rubric === 'tests' ? { ...s, label: 'insufficient_evidence' } : s)), proposals: [proposal] });
  assert.equal(ok.scores.length, 8);
  assert.equal(ok.scores.find(s => s.rubric === 'tests').label, null, 'insufficient_evidence is stored as no label');
  assert.equal(ok.proposals[0].target, 'gitgiant/demo');
  assert.equal(check({ scores: failing, proposals: [{ match: 'ip_000abc', agents: ['claude_a_00001'], rubric: 'efficiency', evidence: proposal.evidence }] }).proposals[0].match, 'ip_000abc');
});

test('proposals: new, a match attaches (count +1), pins; approve, merged → watching, recurrence reopens, 20 clean → verified', () => {
  const { db, agent } = store();
  const a = agent('claude_a_00001', { flagged: 1 });
  judge.considerAgent(db, a);
  judge.assignBatch(db, 'agy_j_00001', [a.agent]);
  const proposal = { agents: [a.agent], rubric: 'efficiency', title: 'Re-reads', failure_mode: 'f', cause: 'c', suggested: 's', target: 'gitgiant/hauptling', difficulty: 'easy', evidence: [{ agent: a.agent, excerpt: 'x' }] };
  const v1 = judge.validateSubmission({ scores: allScores([a.agent], { [`${a.agent} efficiency`]: 0.2 }), proposals: [proposal] }, { batch: [a.agent] });
  const r1 = judge.recordSubmission(db, { id: 'agy_j_00001', vendor: 'agy', model: 'gemini-x' }, v1, { newId, at: later(1) });
  assert.equal(r1.scores, 4);
  const id = r1.events[0].proposal;
  assert.equal(r1.events[0].kind, 'new');
  const p = judge.proposalRow(db, id);
  assert.deepEqual([p.state, p.count, p.role, p.repo, p.judge], ['open', 1, 'impl', 'gitgiant/demo', 'agy_j_00001']);
  assert.equal(db.prepare('SELECT judge_model FROM scores WHERE agent = ? AND rubric = ?').get(a.agent, 'efficiency').judge_model, 'gemini-x');
  assert.equal(db.prepare('SELECT pinned FROM transcripts WHERE agent = ?').get(a.agent).pinned, 1);
  assert.equal(judge.waiting(db).length, 0);
  assert.equal(judge.listProposals(db)[0].id, id);

  // A second agent matches it: evidence attached, count +1, no new proposal.
  const b = agent('claude_b_00002');
  judge.considerAgent(db, { ...b, flagged: 1 });
  judge.assignBatch(db, 'agy_j_00002', [b.agent]);
  const known = new Map([[id, p]]);
  const v2 = judge.validateSubmission({ scores: allScores([b.agent], { [`${b.agent} efficiency`]: 0.4 }), proposals: [{ match: id, agents: [b.agent], rubric: 'efficiency', evidence: [{ agent: b.agent, excerpt: 'y' }] }] }, { batch: [b.agent], known });
  const r2 = judge.recordSubmission(db, { id: 'agy_j_00002', vendor: 'agy', model: 'gemini-x' }, v2, { newId, at: later(2) });
  assert.deepEqual(r2.events.map(e => e.kind), ['count']);
  assert.equal(judge.proposalRow(db, id).count, 2);
  assert.equal(judge.showProposal(db, id).evidence.length, 2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM proposals').get().n, 1);

  // Approve → worker; it merges → watching.
  assert.throws(() => judge.reject(db, 'ip_missing'), /No proposal/);
  judge.approve(db, id);
  judge.setWorker(db, id, 'claude_fix_00001');
  assert.throws(() => judge.approve(db, id), /approved: only an open/);
  assert.deepEqual(judge.workerEnded(db, 'claude_fix_00001', 'merged', later(3)), { id, title: 'Re-reads', state: 'watching' });
  assert.equal(judge.workerEnded(db, 'someone_else', 'merged'), null);

  // A match from an agent that started before the merge only counts; one started after reopens it.
  const old = agent('claude_c_00003', { created: later(2.5) });
  const fresh = agent('claude_d_00004', { created: later(4) });
  for (const [x, j] of [[old, 'agy_j_00003'], [fresh, 'agy_j_00004']]) {
    judge.considerAgent(db, { ...x, flagged: 1 });
    judge.assignBatch(db, j, [x.agent]);
    const v = judge.validateSubmission({ scores: allScores([x.agent], { [`${x.agent} efficiency`]: 0.2 }), proposals: [{ match: id, agents: [x.agent], rubric: 'efficiency', evidence: [{ agent: x.agent, excerpt: 'z' }] }] }, { batch: [x.agent], known });
    const r = judge.recordSubmission(db, { id: j, vendor: 'agy', model: 'g' }, v, { newId, at: later(5) });
    assert.equal(r.events[0].kind, x === old ? 'count' : 'reopened');
    assert.equal(judge.proposalRow(db, id).state, x === old ? 'watching' : 'reopened');
  }
});

test('verified after 20 clean judged agents of its role started after the merge; rejected and verified unpin', () => {
  const { db, agent } = store();
  const a = agent('claude_a_00001', { flagged: 1 });
  judge.considerAgent(db, a);
  judge.assignBatch(db, 'j0', [a.agent]);
  const v = judge.validateSubmission({ scores: allScores([a.agent], { [`${a.agent} tests`]: 0.2 }), proposals: [{ agents: [a.agent], rubric: 'tests', title: 'No tests', failure_mode: 'f', cause: 'c', suggested: 's', target: 'gitgiant/demo', difficulty: 'normal', evidence: [{ agent: a.agent, excerpt: 'x' }] }] }, { batch: [a.agent], repos: { [a.agent]: 'gitgiant/demo' } });
  const id = judge.recordSubmission(db, { id: 'j0', vendor: 'agy', model: 'g' }, v, { newId, at: later(1) }).events[0].proposal;
  judge.approve(db, id);
  judge.setWorker(db, id, 'w1');
  judge.workerEnded(db, 'w1', 'merged', later(2));
  const judgedClean = (n, opts) => {
    for (let i = 0; i < n; i++) {
      const x = agent(`claude_v_${opts.tag}${String(i).padStart(3, '0')}`, opts);
      judge.considerAgent(db, { ...x, flagged: 1 });
      db.prepare("UPDATE judge_queue SET done_at = ?, outcome = 'scored' WHERE agent = ?").run(later(3), x.agent);
    }
  };
  judgedClean(19, { tag: 'a', created: later(3) });
  judgedClean(5, { tag: 'b', created: later(3), repo: 'other/repo' }); // another repo: the fix was in gitgiant/demo
  judgedClean(5, { tag: 'c', created: later(1.5) }); // started before the merge
  assert.deepEqual(judge.checkVerified(db), []);
  judgedClean(1, { tag: 'd', created: later(3) });
  assert.deepEqual(judge.checkVerified(db).map(p => p.id), [id]);
  assert.equal(judge.proposalRow(db, id).state, 'verified');
  assert.equal(db.prepare('SELECT pinned FROM transcripts WHERE agent = ?').get(a.agent).pinned, 0);
  // An Improve worker that ends without merging hands the proposal back.
  const b = agent('claude_b_00002', { flagged: 1 });
  judge.considerAgent(db, b);
  judge.assignBatch(db, 'j1', [b.agent]);
  const v2 = judge.validateSubmission({ scores: allScores([b.agent], { [`${b.agent} code`]: 0.4 }), proposals: [{ agents: [b.agent], rubric: 'code', title: 'Scope creep', failure_mode: 'f', cause: 'c', suggested: 's', target: 'gitgiant/hauptling', difficulty: 'hard', evidence: [{ agent: b.agent, excerpt: 'x' }] }] }, { batch: [b.agent] });
  const id2 = judge.recordSubmission(db, { id: 'j1', vendor: 'agy', model: 'g' }, v2, { newId }).events[0].proposal;
  judge.approve(db, id2);
  const worker = agent('claude_fix_00002').agent;
  db.prepare('UPDATE agents SET report = ? WHERE id = ?').run('Sent a fix', worker);
  judge.setWorker(db, id2, worker);
  assert.equal(judge.workerEnded(db, worker, 'killed').state, 'open');
  judge.reject(db, id2);
  assert.equal(db.prepare('SELECT pinned FROM transcripts WHERE agent = ?').get(b.agent).pinned, 0);
  assert.deepEqual(judge.listProposals(db).map(p => p.id), [], 'closed proposals leave the default list');
  assert.equal(judge.listProposals(db, { state: 'all' }).length, 2);
});

test('condensed transcript: header, measures, brief, entries in order, long output cut, the middle left out when too long', () => {
  const tools = Array.from({ length: 200 }, (_, i) => ({ i: i * 2 + 1, kind: 'shell', name: 'Bash', args: {}, command: `cmd ${i}`, read: null, edits: null, result: 'x'.repeat(400), resultChars: 5000, error: i === 0 }));
  const messages = Array.from({ length: 200 }, (_, i) => ({ i: i * 2, role: i ? 'assistant' : 'user', text: `message ${i}` }));
  const t = { messages, tools };
  const text = judge.condense(t, { agent: 'claude_a_00001', role: 'impl', vendor: 'claude', model: 'm', repo: 'r', state: 'merged', title: 'T', brief: 'Do X', metrics: { tool_calls: 200, outliers: '[{"metric":"tool_calls","value":200,"p90":50}]' }, hits: [{ lint: 'reread-whole-file', note: 'a.mjs read whole 3 times' }] }, { max: 12000 });
  assert.match(text, /^# claude_a_00001\nrole impl, claude m, repo r, ended merged: T/);
  assert.match(text, /outlier: tool_calls 200 \(p90 of its role × model: 50\)/);
  assert.match(text, /lint reread-whole-file: a.mjs read whole 3 times/);
  assert.match(text, /## Brief\n\nDo X/);
  assert.match(text, /\[0\] user: message 0\n\[1\] shell Bash: `cmd 0` → ERROR x{300}… \(5000 chars\)/);
  assert.match(text, /… \d+ entries left out …/);
  assert.match(text, /\[399\] shell Bash: `cmd 199`/, 'the end is kept');
  assert.ok(text.length <= 12100);
  assert.match(judge.condense(null, { agent: 'd_1' }), /\(no transcript\)/);
});

test('showProposal attaches vendor from agent_metrics; improveBrief includes vendor line', () => {
  const { db, agent } = store();
  const a = agent('claude_a_00001', { vendor: 'claude', flagged: 1 });
  const b = agent('claude_b_00002', { vendor: 'local', flagged: 1 });
  judge.considerAgent(db, a);
  judge.considerAgent(db, b);
  judge.assignBatch(db, 'j0', [a.agent]);
  const v = judge.validateSubmission({ scores: allScores([a.agent, b.agent], { [`${a.agent} code`]: 0.2, [`${b.agent} code`]: 0.4 }), proposals: [{ agents: [a.agent, b.agent], rubric: 'code', title: 'Bad code', failure_mode: 'f', cause: 'c', suggested: 's', target: 'gitgiant/hauptling', difficulty: 'easy', evidence: [{ agent: a.agent, excerpt: 'x' }, { agent: b.agent, excerpt: 'y' }] }] }, { batch: [a.agent, b.agent] });
  const id = judge.recordSubmission(db, { id: 'j0', vendor: 'agy', model: 'g' }, v, { newId, at: later(1) }).events[0].proposal;
  // showProposal attaches vendor from agent_metrics
  const { evidence } = judge.showProposal(db, id);
  assert.equal(evidence.length, 2);
  const vendorMap = Object.fromEntries(evidence.map(e => [e.agent, e.vendor]));
  assert.equal(vendorMap[a.agent], 'claude', 'agent a has vendor claude');
  assert.equal(vendorMap[b.agent], 'local', 'agent b has vendor local');
  // improveBrief includes vendor line with distinct vendors
  const brief = judge.improveBrief(judge.proposalRow(db, id), evidence, ['local', 'claude']);
  assert.match(brief, /Affected vendors: local, claude/);
  assert.match(brief, /Verify and test against each vendor's hook payload and tool names/);
  // improveBrief without vendors omits the line (backward compat)
  const briefNoVendors = judge.improveBrief(judge.proposalRow(db, id), evidence, []);
  assert.doesNotMatch(briefNoVendors, /Affected vendors/);
});

test('dashboard preview fixture proposals begin with a baseline/edit/recheck browser loop', () => {
  const p = { title: 'Preview fixture investigation never reaches a browser check', count: 1, rubric: 'code', failure_mode: 'display gaps persist', cause: 'fixture repair stops at source discovery', suggested: 'put a baseline board shot and minimal fixture edit first' };
  const brief = judge.improveBrief(p, []);
  assert.match(brief, /Capture the board once with `node scripts\/dash-preview\.mjs --shots <dir> --only board-1366x768`/);
  assert.match(brief, /one minimal fake-data fixture edit for a concrete field the renderer reads/);
  assert.match(brief, /Rerun the exact same board shot and inspect it/);
  assert.match(brief, /importing `createPreviewServer` from `scripts\/dash-preview\.mjs` and making HTTP requests to that server; never copy its handler into the test/);
  assert.match(brief, /removing that injection and confirming the test fails/);
  assert.doesNotMatch(judge.improveBrief({ ...p, title: 'Unrelated parser improvement' }, []), /Capture the board once/);
});

test('decision-routing briefs require a partial report when recent failure evidence is unavailable', () => {
  const { db } = store();
  const p = { title: 'Decision routing fix proceeds without the required failure breakdown', target: judge.HAUPTLING_REPO };
  const add = db.prepare('INSERT INTO local_calls (at, job, outcome) VALUES (?, ?, ?)');
  add.run(T0, 'decision', 'busy');
  add.run(later(25), 'worker', 'error');
  add.run(later(25), 'decision', 'ok');
  add.run(later(27), 'decision', 'timeout');
  const routing = judge.decisionRoutingBrief(db, p, later(26));
  assert.match(routing, /No decision failure breakdown is available/);
  assert.match(routing, /leave routing untouched and use `hauptling report --status partial`/);

  add.run(later(25), 'decision', 'busy');
  assert.match(judge.decisionRoutingBrief(db, p, later(26)), /busy=1, ok=1\./);
  assert.match(judge.decisionRoutingBrief(db, { ...p, target: 'gitgiant/demo' }, later(26)), /No decision failure breakdown is available/);
  assert.equal(judge.decisionRoutingBrief(db, { ...p, title: 'Fix parser failures' }, later(26)), '');
  db.close();
  assert.match(judge.decisionRoutingBrief(db, p, later(26)), /hauptling report --status partial/);
});

test('the shipped rubrics: four, each with the labels and insufficient_evidence; the Score brief lists agents and proposals', () => {
  const r = judge.rubricFiles();
  assert.deepEqual(r.map(x => x.name), ['code.md', 'efficiency.md', 'procedure.md', 'tests.md']);
  for (const x of r) {
    for (const l of ['**1**', '**0.8**', '**0.4**', '**0.2**', '**insufficient_evidence**', 'Roles:']) assert.ok(x.text.includes(l), `${x.name}: ${l}`);
  }
  const b = judge.scoreBrief({ items: [{ agent: 'claude_a_00001', role: 'impl', repo: 'r', file: 'claude_a_00001.md' }], proposals: [{ id: 'ip_abc123', state: 'open', count: 3, rubric: 'efficiency', role: 'impl', title: 'Re-reads', cause: 'c' }] });
  assert.match(b, /claude_a_00001 \(impl, repo r\): \.hauptling\/score\/claude_a_00001\.md/);
  assert.match(b, /ip_abc123 \[open, 3×, efficiency, impl\]: Re-reads/);
  assert.match(b, /hauptling improve submit \.hauptling\/scores\.json/);
});

test('proposalCounts: distinct evidence agents split at merged_at (agents + delegators); improve list|show formatting', () => {
  const { db, agent } = store();
  const a1 = agent('claude_a_00001', { created: later(1), flagged: 1 });
  const a2 = agent('claude_a_00002', { created: later(3), flagged: 1 }); // exact merge time → before
  const a3 = agent('claude_a_00003', { created: later(4), flagged: 1 }); // after merge → since
  db.prepare("INSERT INTO delegators (id, cli, created_at) VALUES ('d_before', 'claude', ?), ('d_after', 'claude', ?)").run(later(2), later(5));

  const addProposal = (id, mergedAt, state = mergedAt ? 'watching' : 'open', count = 1) =>
    db.prepare("INSERT INTO proposals (id, title, rubric, failure_mode, cause, suggested, target, difficulty, role, repo, state, count, worker, merged_at, created_at, updated_at) VALUES (?, ?, 'efficiency', 'f', 'c', 's', 'gitgiant/hauptling', 'easy', 'impl', 'gitgiant/demo', ?, ?, ?, ?, ?, ?)")
      .run(id, `Title ${id}`, state, count, mergedAt ? 'claude_fix_1' : null, mergedAt, later(0), later(6));
  const addEv = (id, ag, excerpt = 'saw it') =>
    db.prepare("INSERT INTO proposal_evidence (proposal, agent, rubric, excerpt, at) VALUES (?, ?, 'efficiency', ?, ?)").run(id, ag, excerpt, later(6));

  addProposal('ip_open01', null, 'open', 2);
  addEv('ip_open01', a1.agent);
  addEv('ip_open01', a2.agent);

  assert.equal(judge.proposalCounts(db, 'ip_missing'), null);
  assert.equal(judge.proposalCounts(db, 'ip_open01'), null);

  addProposal('ip_fix001', later(3), 'watching', 6);
  addEv('ip_fix001', a1.agent, 'first excerpt');
  addEv('ip_fix001', a1.agent, 'duplicate agent excerpt'); // distinct agent: counted once
  addEv('ip_fix001', a2.agent); // started at merged_at → before
  addEv('ip_fix001', a3.agent); // started after merged_at → since
  addEv('ip_fix001', 'd_before'); // delegator started before → before
  addEv('ip_fix001', 'd_after'); // delegator started after → since
  addEv('ip_fix001', 'ghost_agent'); // unknown start → before

  assert.deepEqual(judge.proposalCounts(db, 'ip_fix001'), { before: 4, since: 2 });

  const listed = judge.listProposals(db);
  const openRow = listed.find(p => p.id === 'ip_open01');
  const fixRow = listed.find(p => p.id === 'ip_fix001');
  assert.deepEqual([openRow.merged_at, openRow.before_fix, openRow.since_fix], [null, null, null]);
  assert.deepEqual([fixRow.merged_at, fixRow.before_fix, fixRow.since_fix], [later(3), 4, 2]);

  const listOut = improveListText(listed);
  assert.match(listOut, /ip_open01\s+open\s+2×\s+efficiency/);
  assert.match(listOut, /ip_fix001\s+watching\s+4 before fix · 2 since fix\s+efficiency/);

  const openShown = judge.showProposal(db, 'ip_open01');
  const fixShown = judge.showProposal(db, 'ip_fix001');
  assert.deepEqual([openShown.before_fix, openShown.since_fix], [null, null]);
  assert.deepEqual([fixShown.before_fix, fixShown.since_fix], [4, 2]);
  assert.match(proposalText(openShown), /\[open, seen 2×\]/);
  assert.match(proposalText(fixShown), /\[watching, 4 before fix · 2 since fix\]/);
});
