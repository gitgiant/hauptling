import * as A from '../src/agents.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createDashboard, dashToken } from '../src/dashboard.mjs';
import { trends, trendsText, bucketStart } from '../src/trends.mjs';
import { chartLayout, inbox, stateCounts, improveWorkers, waitingCount, countLabel, proposalDetail } from '../web/dashboard/improve.js';

// Self-improvement loop, part C: trend series, judge separation, fix markers, the inbox and the loop's workers.
const AT = Date.parse('2026-12-20T00:00:00.000Z');
const day = (d, h = 10) => `2026-12-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00.000Z`;

function store(db = openDb(':memory:')) {
  const agent = (id, ended, { role = 'impl', model = 'm1', repo = 'gitgiant/demo', state = 'merged', tin = 100, tout = 10, rounds = 1, gate = 0, lints = 0 } = {}) =>
    db.prepare('INSERT INTO agent_metrics (agent, role, vendor, model, repo, state, ended_at, tokens_in, tokens_out, test_rounds, gate_failures, lint_hits) VALUES (?, ?, \'claude\', ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, role, model, repo, state, ended, tin, tout, rounds, gate, lints);
  const score = (id, label, judge, { rubric = 'efficiency', at = day(15), by = `s_${judge}` } = {}) =>
    db.prepare("INSERT INTO scores (agent, rubric, label, reason, judge, judge_vendor, judge_model, at) VALUES (?, ?, ?, 'r', ?, 'v', ?, ?)").run(id, rubric, label, by, judge, at);
  const proposal = (id, mergedAt, { rubric = 'efficiency', role = 'impl', repo = 'gitgiant/demo', target = repo, state = 'watching', count = 1 } = {}) => {
    db.prepare("INSERT INTO proposals (id, title, rubric, failure_mode, cause, suggested, target, difficulty, role, repo, state, count, merged_at, created_at, updated_at) VALUES (?, ?, ?, 'f', 'c', 's', ?, 'easy', ?, ?, ?, ?, ?, ?, ?)")
      .run(id, `title ${id}`, rubric, target, role, repo, state, count, mergedAt, day(1), day(1));
    db.prepare("INSERT INTO proposal_evidence (proposal, agent, rubric, excerpt, at) VALUES (?, 'a', ?, 'saw it', ?)").run(id, rubric, day(1));
  };
  return { db, agent, score, proposal };
}

test('trends: daily rubric averages and metrics; filters by role, model and repo', () => {
  const s = store();
  s.agent('a', day(10), { tin: 100, tout: 20, rounds: 2, lints: 1 });
  s.agent('b', day(10, 20), { state: 'killed', rounds: 4, gate: 1 });
  s.agent('c', day(12), { role: 'review', model: 'm2', repo: 'gitgiant/other', tin: 300, tout: 0 });
  s.score('a', 1, 'j1'); s.score('b', 0.2, 'j1'); s.score('c', 0.8, 'j1'); s.score('b', null, 'j1', { rubric: 'tests' });
  const r = trends(s.db, { at: AT });
  assert.equal(r.bucket, 'day');
  assert.deepEqual(r.rubrics.efficiency, [{ t: '2026-12-10', value: 0.6, n: 2 }, { t: '2026-12-12', value: 0.8, n: 1 }]);
  assert.deepEqual(r.rubrics.tests, [], 'insufficient evidence is left out');
  assert.deepEqual(r.metrics.tokens_per_merged, [{ t: '2026-12-10', value: 120, n: 1 }, { t: '2026-12-12', value: 300, n: 1 }]);
  assert.deepEqual(r.metrics.test_rounds[0], { t: '2026-12-10', value: 3, n: 2 });
  assert.equal(r.metrics.gate_failures[0].value, 0.5);
  assert.equal(r.metrics.lint_hits[0].value, 0.5);
  for (const f of [{ role: 'review' }, { model: 'm2' }, { repo: 'gitgiant/other' }]) {
    const x = trends(s.db, { at: AT, ...f });
    assert.equal(x.agents, 1);
    assert.deepEqual(x.rubrics.efficiency, [{ t: '2026-12-12', value: 0.8, n: 1 }]);
  }
  assert.deepEqual(r.roles, ['impl', 'review']);
  assert.equal(trends(s.db, { at: AT, days: 8.5 }).agents, 1, 'only the last --days');
});

test('trends: one judge model at a time, never mixed; the latest label of that judge counts', () => {
  const s = store();
  s.agent('a', day(10)); s.agent('b', day(10));
  s.score('a', 0.2, 'old', { at: day(11) });
  s.score('a', 0.4, 'new', { at: day(12), by: 's1' });
  s.score('a', 1, 'new', { at: day(13), by: 's2' });
  s.score('b', 0.2, 'old', { at: day(11) });
  const r = trends(s.db, { at: AT });
  assert.equal(r.judge, 'new', 'the judge that scored last');
  assert.deepEqual(r.judges.map(j => j.model), ['new', 'old']);
  assert.deepEqual(r.rubrics.efficiency, [{ t: '2026-12-10', value: 1, n: 1 }]);
  assert.deepEqual(trends(s.db, { at: AT, judge: 'old' }).rubrics.efficiency, [{ t: '2026-12-10', value: 0.2, n: 2 }]);
  assert.deepEqual(trends(s.db, { at: AT, judge: 'none' }).rubrics.efficiency, []);
});

test('trends: fix markers by merge time and filter; long spans go weekly; text form', () => {
  const s = store();
  s.agent('a', day(10)); s.score('a', 1, 'j1');
  s.proposal('ip_here', day(11));
  s.proposal('ip_hl', day(12), { target: 'gitgiant/hauptling', repo: 'gitgiant/other' });
  s.proposal('ip_other', day(12), { repo: 'gitgiant/other', role: 'review' });
  s.proposal('ip_open', null, { state: 'open' });
  assert.deepEqual(trends(s.db, { at: AT }).fixes.map(f => f.id), ['ip_here', 'ip_hl', 'ip_other']);
  const r = trends(s.db, { at: AT, repo: 'gitgiant/demo', role: 'impl' });
  assert.deepEqual(r.fixes.map(f => f.id), ['ip_here', 'ip_hl']);
  assert.equal(r.to, Date.parse(day(12)), 'a merge after the last data stretches the axis');
  const text = trendsText(r);
  assert.match(text, /judge j1/);
  assert.match(text, /Efficiency|efficiency\s+12-10 1 \(1\)/);
  assert.match(text, /Fix merged 2026-12-11: ip_here/);
  s.agent('z', '2026-10-01T10:00:00.000Z');
  const w = trends(s.db, { at: AT });
  assert.equal(w.bucket, 'week');
  assert.equal(new Date(bucketStart(day(10), 'week')).toISOString().slice(0, 10), '2026-12-07', 'Monday');
  assert.equal(trendsText(trends(openDb(':memory:'), { at: AT })), 'No trend data.');
});

test('chart layout: points mid-bucket, markers at their merge time, outside the axis left out', () => {
  const from = Date.parse('2026-12-10'), to = Date.parse('2026-12-14');
  const L = chartLayout([{ t: '2026-12-10', value: 1, n: 1 }, { t: '2026-12-13', value: 0.5, n: 2 }],
    [{ at: day(12, 0) }, { at: day(1) }], { from, to, width: 408, height: 108, max: 1 });
  assert.deepEqual(L.points.map(p => [p.x, p.y]), [[54, 4], [354, 54]]);
  assert.deepEqual(L.markers.map(m => m.x), [204]);
  assert.equal(L.path, 'M54 4 L354 54');
});

test('inbox sorted by evidence count; the loop\'s workers, those needing someone first', () => {
  const p = (id, count, state) => ({ id, count, state, updated_at: day(1) });
  const list = [p('a', 1, 'open'), p('b', 5, 'watching'), p('c', 9, 'rejected'), p('d', 3, 'reopened')];
  assert.deepEqual(inbox(list).map(x => x.id), ['d', 'a', 'b']);
  // State rank first: open beats approved with more evidence; reopened ranks with open; approved above watching.
  const s = [p('w', 9, 'watching'), p('ap', 7, 'approved'), p('o', 1, 'open'), p('re', 2, 'reopened')];
  assert.deepEqual(inbox(s).map(x => x.id), ['re', 'o', 'ap', 'w']);
  assert.deepEqual(inbox(list, 'rejected').map(x => x.id), ['c']);
  assert.equal(stateCounts(list)[0].n, 3);
  const a = (id, over) => {
    const row = { id, delegator: 'improve', state: 'working', container: 'running', created_at: id, ...over };
    return { ...row, ended: A.ended(row), is: A.flags(row) };
  };
  const board = { agents: [a('1'), a('2', { state: 'blocked' }), a('3', { state: 'failed' }), a('4', { ask: { id: 1 } }), a('5', { state: 'merged' }), a('6', { delegator: 'd_1', state: 'blocked' })] };
  assert.deepEqual(improveWorkers(board).map(x => x.id), ['2', '3', '4', '1']);
  assert.equal(waitingCount(board), 3);
  assert.equal(countLabel({ count: 3, merged_at: null, before_fix: null, since_fix: null }), '3×');
  assert.equal(countLabel({ count: 3, merged_at: day(5), before_fix: 2, since_fix: 1 }), '2 before fix · 1 since fix');
  const h = (tag, attrs = {}, ...kids) => ({ tag, attrs, kids: kids.flat().filter(Boolean) });
  const find = (n, tag) => (n?.tag === tag ? n : (n?.kids || []).map(k => find(k, tag)).find(Boolean));
  const base = { id: 'ip_1', state: 'open', count: 2, failure_mode: 'f', cause: 'c', suggested: 's', target: 'r', difficulty: 'easy', rubric: 'efficiency', evidence: [{ agent: 'a', excerpt: 'x' }, { agent: 'b', excerpt: 'y' }] };
  assert.equal(find(proposalDetail(h, base, { act: () => {}, open: () => {} }), 'h4').attrs.text, 'Evidence (2)');
  assert.equal(find(proposalDetail(h, { ...base, state: 'watching', merged_at: day(5), before_fix: 2, since_fix: 0 }, { act: () => {}, open: () => {} }), 'h4').attrs.text, 'Evidence (2: 2 before fix · 0 since fix)');
});

test('the Approve picker defaults to auto and forwards the chosen vendor/model for a replacement', () => {
  const h = (tag, attrs = {}, ...kids) => ({ tag, attrs, kids: kids.flat().filter(Boolean) });
  const find = (node, match) => match(node) ? node : (node?.kids || []).map(k => find(k, match)).find(Boolean);
  const calls = [];
  const p = { id: 'ip_lost', state: 'approved', worker: null, evidence: [], worker_models: [{ vendor: 'local', models: ['qwen'] }] };
  const detail = proposalDetail(h, p, { act: (...args) => calls.push(args) });
  assert.ok(find(detail, node => node?.attrs?.text === 'worker lost'));
  const select = find(detail, node => node?.tag === 'select');
  assert.deepEqual(select.kids[0].attrs, { value: '', selected: true, text: 'auto' });
  const approve = find(detail, node => node?.tag === 'button' && node.kids[0] === 'Approve');
  approve.attrs.onclick();
  const qwen = find(select, node => node?.attrs?.text === 'qwen');
  select.attrs.onchange({ target: { value: qwen.attrs.value } });
  approve.attrs.onclick();
  assert.deepEqual(calls, [
    ['improve.approve', { proposal: p.id }, `${p.id} approved`],
    ['improve.approve', { proposal: p.id, vendor: 'local', model: 'qwen' }, `${p.id} approved`],
  ]);
});

test('dashboard routes: proposals, detail, trends, approve/reject actions; prompts are packaged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-imp-'));
  const s = store(openDb(join(dir, 'h.db')));
  s.proposal('ip_aaaaaa', null, { state: 'open', count: 2 });
  s.proposal('ip_merged', day(5), { state: 'watching', count: 3 });
  s.db.prepare("INSERT INTO agents (id, delegator, vendor, model, repo, base, branch, brief, title, state, token, created_at, updated_at) VALUES ('b_before', 'd', 'claude', 'm', 'r', 'main', 'b1', 'x', 't', 'killed', 'tok1', ?, ?), ('b_after', 'd', 'claude', 'm', 'r', 'main', 'b2', 'x', 't', 'killed', 'tok2', ?, ?)")
    .run(day(2), day(2), day(6), day(6));
  s.db.prepare("INSERT INTO proposal_evidence (proposal, agent, rubric, excerpt, at) VALUES ('ip_merged', 'b_before', 'efficiency', 'before', ?), ('ip_merged', 'b_after', 'efficiency', 'again', ?)").run(day(2), day(6));
  s.db.prepare("INSERT INTO events (delegator, agent, kind, text, at) VALUES ('improve', 'w', 'failed', 'w failed to start', ?)").run(day(2));
  const calls = [];
  const models = [{ vendor: 'claude', models: ['sonnet-5-5'] }];
  const core = { call: async (n, b) => { calls.push([n, b]); return n === 'improve.models' ? models : {}; } };
  const dash = createDashboard({ db: s.db, dbPath: join(dir, 'h.db'), core, host: {} });
  const tok = dashToken(s.db);
  const req = async (path, method = 'GET', body) => {
    const r = { method, url: path, headers: { host: 'x', cookie: `hl_dash=${tok}`, 'x-hauptling': '1' }, socket: { localAddress: '127.0.0.1' }, on() {}, async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body); } };
    const res = { code: 0, body: '', writeHead(c) { this.code = c; }, end(b) { this.body += b ?? ''; } };
    await dash.handle(r, res, new URL(path, 'http://x'));
    return { code: res.code, json: JSON.parse(res.body) };
  };
  const panel = (await req('/dash/improve')).json;
  assert.deepEqual(panel.proposals.map(p => p.id).sort(), ['ip_aaaaaa', 'ip_merged']);
  const openP = panel.proposals.find(p => p.id === 'ip_aaaaaa');
  const mergedP = panel.proposals.find(p => p.id === 'ip_merged');
  assert.deepEqual([openP.before_fix, openP.since_fix], [null, null]);
  assert.deepEqual([mergedP.merged_at, mergedP.before_fix, mergedP.since_fix], [day(5), 2, 1]);
  assert.equal(panel.events[0].kind, 'failed');
  const d = (await req('/dash/improve/proposal/ip_aaaaaa')).json;
  assert.equal(d.evidence[0].known, false);
  assert.deepEqual(d.worker_models, models);
  assert.deepEqual([d.before_fix, d.since_fix], [null, null]);
  const dm = (await req('/dash/improve/proposal/ip_merged')).json;
  assert.deepEqual([dm.before_fix, dm.since_fix], [2, 1]);
  assert.equal((await req('/dash/improve/proposal/ip_nope')).code, 400);
  assert.equal((await req('/dash/improve/trends?role=impl')).json.agents, 0);
  const approval = { proposal: 'ip_aaaaaa', vendor: 'claude', model: 'sonnet-5-5' };
  assert.equal((await req('/dash/do/improve.approve', 'POST', approval)).code, 200);
  assert.deepEqual(calls.find(([n]) => n === 'improve.approve')?.[1], approval);
  s.db.close(); rmSync(dir, { recursive: true, force: true });
  assert.ok(JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).files.includes('prompts'));
});
