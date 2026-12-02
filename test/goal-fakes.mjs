import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db.mjs';
import { createCore } from '../src/core.mjs';
import { staticSettings } from '../src/settings.mjs';
import * as keyStore from '../src/keys.mjs';
import { loadModels } from '../src/models.mjs';

/** Goals (PRD "Software Factory", part 4) on fakes like test/plans.test.mjs's. */
export function fakeHost() {
  const calls = [];
  const inputs = [];
  const typed = [];
  const state = { heads: new Map(), n: 0, base: 'b'.repeat(40), files: {}, env: {} };
  const headOf = (dir) => { if (!state.heads.has(dir)) state.heads.set(dir, `${(++state.n).toString(16).padStart(4, '0')}aaaa`); return state.heads.get(dir); };
  return {
    calls, inputs, typed, state, workRoot: '/hl/work',
    async run(user, argv, opts = {}) {
      calls.push([user, ...argv]);
      if (opts.input) inputs.push(opts.input);
      if (argv[0] === 'git' && argv[1] === 'ls-remote') return { stdout: `${state.base}\trefs/heads/main\n` };
      const dir = argv[0] === 'git' ? argv[2] : null;
      const g = dir ? argv.slice(3).filter((x, i, all) => x !== '-c' && all[i - 1] !== '-c') : null;
      if (g?.[0] === 'rev-parse' && g[1] === '--abbrev-ref') return { stdout: 'main\n' };
      if (g?.[0] === 'merge-base') return { stdout: `${'f'.repeat(40)}\n` };
      if (g?.[0] === 'rev-parse') return { stdout: `${headOf(dir)}\n` };
      if (g?.[0] === 'status') return { stdout: '' };
      if (g?.[0] === 'rev-list') return { stdout: '1\n' };
      if (g?.[0] === 'diff') return { stdout: '' };
      if (argv[0] === 'cat') { if (state.files[argv[1]] != null) return { stdout: state.files[argv[1]] }; throw new Error('no file'); }
      return { stdout: '' };
    },
    async startWorker({ slot, id, dir, argv, env }) { calls.push(['tmux', slot, id, dir, argv]); state.env[id] = env; },
    async tmuxType(slot, id, text) { typed.push([id, text]); },
    async stopWorker(user, session) { calls.push(['kill', session]); },
    async tmuxAlive() { return true; },
    async tmuxCapture() { return ''; },
    attachArgv: () => [],
    async hostGit() { return 'main'; },
    // Script maps: a job ends when a test resolves it (state.mapEnd[id]).
    mapJobs: [],
    async startMapJob(job) { this.mapJobs.push(job); state.mapEnd = state.mapEnd || {}; state.mapWait = state.mapWait || {}; state.mapWait[job.id] = new Promise(r => { state.mapEnd[job.id] = r; }); },
    async waitMapJob(id) { return state.mapWait[id]; },
  };
}

/** The squash commit a merged PR left on base. */
export const mergeOid = (n) => String(n).padStart(40, 'c');

export function fakeGithub() {
  const log = [];
  const merged = new Set();
  let next = 5;
  return {
    log, merged,
    gitAuthEnv: async () => ({}),
    prFind: async () => null,
    prCreate: async (slug, branch, base, title, body) => { const n = next++; log.push(['create', n, branch, body]); return { url: `https://github.com/${slug}/pull/${n}`, number: n }; },
    requiredChecks: async () => [],
    prAutoMerge: async (s, n) => log.push(['auto', n]),
    prMerge: async (s, n) => { log.push(['merge', n]); merged.add(n); },
    prView: async (s, n) => ({ state: merged.has(n) ? 'MERGED' : 'OPEN', headRefOid: 'x', statusCheckRollup: [], mergeCommit: merged.has(n) ? { oid: mergeOid(n) } : null }),
    prComment: async () => {},
    issueView: async (s, n) => ({ title: `Issue ${n}`, body: 'Make the thing.\n- R: it works', state: 'OPEN' }),
    issueComment: async (s, n, body) => log.push(['issue-comment', n, body]),
    issueClose: async (s, n) => log.push(['issue-close', n]),
  };
}

export const settle = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 25)); };

export async function setup({ models = () => loadModels(join(tmpdir(), 'none.json')), local = null } = {}) {
  const db = openDb(':memory:');
  const host = fakeHost();
  const gh = fakeGithub();
  const settings = staticSettings();
  const core = createCore({ db, host, settings, local, github: gh, keys: { ...keyStore, getKey: () => null, getBudget: () => null }, notify: () => false, models, saveVendor: () => { throw new Error('tests never write models.json'); }, workerUrl: 'http://172.0.0.1:47800', runnerToken: 'RUN', parkDelayMs: 5 });
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const goal = (id) => db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
  const as = (id) => core.authenticate(row(id).token, 'ADMIN');
  const runner = core.authenticate('RUN', 'ADMIN');
  /** Every queued test job passes (or `status(job)` decides). */
  const runTests = async (status = () => 'pass') => {
    for (let job; (job = (await core.call('test.claim', { wait: 0 }, runner)).job);) {
      const s = status(job);
      await core.call('test.report', { id: job.id, report: { sha: job.sha, status: s, passed: s === 'pass' ? 3 : 2, failed: s === 'pass' ? 0 : 1, skipped: 0, failures: s === 'pass' ? [] : [{ test_id: 'test/x.test.mjs > it breaks', loc: 'test/x.test.mjs:3' }], duration_s: 1 } }, runner);
      await settle(1);
    }
    await settle();
  };
  const events = (kind) => db.prepare('SELECT text FROM events WHERE kind = ? ORDER BY id').all(kind).map(e => e.text);
  const mailTo = (id) => db.prepare('SELECT text FROM mail WHERE recipient = ? ORDER BY id').all(id).map(m => m.text);
  const stop = async (id) => { core.call('hook', { vendor: row(id).vendor, event: 'Stop' }, as(id)); await settle(); };
  return { db, host, gh, core, settings, row, goal, as, runTests, events, mailTo, stop };
}

export const plan = (extra = {}) => ({
  title: 'Thing',
  requirements: [{ id: 'R1', text: 'The API answers' }, { id: 'R2', text: 'The UI shows it' }],
  tasks: [
    { name: 'api', goal: 'Add the endpoint', acceptance: 'GET /x answers 200', paths: ['src/api/**'], covers: ['R1'], difficulty: 'easy', checks: [['npm', 'test', '--', 'test/api.test.mjs']], vendor: 'claude', model: 'haiku-5-5' },
    { name: 'ui', goal: 'Show it', paths: ['src/ui/**'], covers: ['R2'], dependsOn: ['api'], vendor: 'claude', model: 'haiku-5-5' },
  ],
  ...extra,
});

/** Starts a goal, lets its planner submit `p`, returns ids. */
export async function planned(t, p = plan(), opts = {}) {
  const r = await t.core.call('goal.start', { spec: '# Thing\n\nThe API answers; the UI shows it.', repo: 'gitgiant/demo', ...opts });
  await settle();
  const res = await t.core.call('goal.submit', { plan: p }, t.as(r.planner));
  await settle();
  return { ...r, res };
}
