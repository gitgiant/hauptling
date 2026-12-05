// Improve tab (PRD "Self-improvement loop", part C): the loop's workers that need someone, the proposal inbox and
// detail, and trends as small SVG line charts. Data shaping is pure; DOM building takes app.js's element helper `h`.

export const STATES = ['open', 'reopened', 'approved', 'watching', 'verified', 'rejected'];
/** The built-in delegator of Score and Improve workers: inactive, so the board shows no group for it. */
export const DELEGATOR = 'improve';

/** Does a Score/Improve worker wait on a person? No CLI delegator hears its questions or failures. */
export function needsYou(a) {
  return Boolean(a.ask || (a.stuck && Object.keys(a.stuck).length) || a.is?.blocked || a.is?.failed || a.is?.exited
    || (!a.ended && ['question', 'blocked', 'partial'].includes(a.report_status)));
}

/** The loop's workers that haven't ended, those needing someone first, then oldest first. */
export function improveWorkers(board) {
  return (board?.agents || []).filter(a => a.delegator === DELEGATOR && !a.ended)
    .sort((a, b) => needsYou(b) - needsYou(a) || (a.created_at < b.created_at ? -1 : 1));
}

export const waitingCount = (board) => improveWorkers(board).filter(needsYou).length;

/** Sort rank by state: open and reopened need a decision, so they come first; then approved, watching, verified, rejected. */
const STATE_RANK = { open: 0, reopened: 0, approved: 1, watching: 2, verified: 3, rejected: 4 };

/** Proposals of one state ('active': all but verified and rejected): by state rank, then most evidence first, then latest. */
export function inbox(proposals, filter = 'active') {
  return proposals.filter(p => (filter === 'active' ? !['verified', 'rejected'].includes(p.state) : p.state === filter))
    .sort((a, b) => (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9) || b.count - a.count || (a.updated_at < b.updated_at ? 1 : -1));
}

/** The state chips: [{key, n}], 'active' first, then every state. */
export function stateCounts(proposals) {
  return ['active', ...STATES].map(key => ({ key, n: inbox(proposals, key).length }));
}

/**
 * One chart's geometry. points: [{t: 'YYYY-MM-DD', value, n}]; each sits in the middle of its bucket on the time axis
 * from..to (ms). fixes: [{at, …}], placed at their merge time (outside the axis: left out). max: the top of the y axis
 * (default: the largest value). Returns {points: [{x, y, …}], path, markers: [{x, …}], max}.
 */
export function chartLayout(points, fixes, { from, to, bucket = 'day', width = 320, height = 80, pad = 4, max = null }) {
  const top = max ?? (Math.max(0, ...points.map(p => p.value)) || 1);
  const span = to - from || 1;
  const x = (ms) => pad + ((ms - from) / span) * (width - 2 * pad);
  const y = (v) => height - pad - (Math.min(v, top) / top) * (height - 2 * pad);
  const half = (bucket === 'week' ? 7 : 1) * 43200e3;
  const r = (v) => Math.round(v * 10) / 10;
  const pts = points.map(p => ({ ...p, x: r(x(Date.parse(p.t) + half)), y: r(y(p.value)) }));
  const markers = fixes.map(f => ({ ...f, ms: Date.parse(f.at) })).filter(f => f.ms >= from && f.ms <= to).map(f => ({ ...f, x: r(x(f.ms)) }));
  return { points: pts, path: pts.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' '), markers, max: top };
}

export const RUBRIC_NAMES = { efficiency: 'Efficiency', tests: 'Test quality', code: 'Code quality and brief fit', procedure: 'Verbosity and procedure' };
export const METRIC_NAMES = { tokens_per_merged: 'Tokens per merged task', test_rounds: 'Test rounds per agent', gate_failures: 'Gate failures per agent', lint_hits: 'Lint hits per agent', turns: 'Turns per agent', ctx_avg: 'Context per turn (tokens)', parallel_share: 'Share of parallel turns' };

export const shortValue = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e4 ? `${Math.round(v / 1e3)}k` : String(Math.round(v * 100) / 100));

const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  el.append(...kids.flat().filter(k => k != null));
  return el;
};

/** A titled line chart with dashed markers where fixes merged. */
function chart(h, title, points, fixes, t, max = null) {
  const last = points.at(-1);
  const head = h('figcaption', {}, h('span', { text: title }), h('b', { text: last ? shortValue(last.value) : '–' }));
  if (!points.length) return h('figure', { class: 'imp-chart' }, head, h('p', { class: 'empty', text: 'No data.' }));
  const W = 320, H = 80;
  const L = chartLayout(points, fixes, { from: t.from, to: t.to, bucket: t.bucket, width: W, height: H, max });
  const el = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${title}: ${points.map(p => `${p.t} ${shortValue(p.value)}`).join(', ')}${L.markers.length ? `; ${L.markers.length} fix(es) merged` : ''}` },
    svg('line', { class: 'axis', x1: 0, x2: W, y1: H - 4, y2: H - 4 }),
    L.markers.map(m => svg('g', { class: 'fix' }, svg('title', {}, `Fix merged ${m.at.slice(0, 10)}: ${m.title}`),
      svg('line', { class: 'hit', x1: m.x, x2: m.x, y1: 0, y2: H }), svg('line', { x1: m.x, x2: m.x, y1: 0, y2: H }))),
    svg('path', { class: 'line', d: L.path }),
    L.points.map(p => svg('circle', { cx: p.x, cy: p.y, r: 2.5 }, svg('title', {}, `${p.t}: ${shortValue(p.value)} (${p.n} agent${p.n === 1 ? '' : 's'})`))));
  const date = (ms) => new Date(ms).toISOString().slice(5, 10);
  return h('figure', { class: 'imp-chart' }, head, el, h('div', { class: 'imp-axis' }, h('span', { text: date(t.from) }), h('span', { text: `top ${shortValue(L.max)}` }), h('span', { text: date(t.to) })));
}

/** Local triage's quality rows on the random sample: [{model, agents, misses, alarms}] as text. */
export function triageRows(q) {
  const rate = (v, a, b) => (v == null ? '–' : `${Math.round(v * 100)}% (${a}/${b})`);
  return (q?.models || []).map(m => ({ model: m.model, agents: m.agents, misses: rate(m.miss_rate, m.missed, m.fine), alarms: rate(m.false_alarm_rate, m.false_alarms, m.alarms) }));
}

/** The triage panel's body: the decision path (once it decides something) and the chat path. */
export function triageView(h, q) {
  const path = (title, p) => {
    const rows = triageRows(p);
    return [
      title ? h('h4', { text: title }) : null,
      p.stopped ? h('p', { text: `Escalation is off since ${p.stopped.at.slice(0, 10)}: missed ${p.stopped.missed} of ${p.stopped.fine} called fine. Re-enable: hauptling local set triage on` }) : null,
      rows.length ? h('ul', { class: 'imp-list' }, rows.map(r => h('li', {}, h('b', { text: r.model }), ` ${r.agents} sampled agent(s): misses ${r.misses}, false alarms ${r.alarms}`)))
        : h('p', { class: 'empty', text: 'No sampled agent has been both triaged and judged yet.' }),
    ];
  };
  return q.decision ? [...path('Decision model (calibrated)', q.decision), ...path('Chat model', q)] : path(null, q);
}

/** The trends panel's body: filters (one judge model at a time) and the charts. */
export function trendsView(h, t, filters, onFilter) {
  const pick = (key, label, options, any, current = filters[key] || '') => h('label', {}, `${label} `,
    h('select', { 'data-filter': key, onchange: (e) => onFilter(key, e.target.value) },
      any ? h('option', { value: '', text: any }) : null,
      options.map(([value, text]) => h('option', { value, selected: value === current, text }))));
  const same = (list) => list.map(v => [v, v]);
  return [
    h('div', { class: 'imp-filters' },
      pick('role', 'Role', same(t.roles), 'all'), pick('model', 'Model', same(t.models), 'all'), pick('repo', 'Repo', same(t.repos), 'all'),
      t.judges.length ? pick('judge', 'Judge', t.judges.map(j => [j.model, `${j.model} (${j.n})`]), null, t.judge) : null),
    h('p', { class: 'empty', text: `${t.agents} agent(s) ended, by ${t.bucket}. Dashed lines: a fix merged (rubric charts: that rubric's fixes).` }),
    h('h3', { text: t.judge ? `Average rubric score (judge ${t.judge})` : 'Rubric scores: none yet' }),
    t.judge ? h('div', { class: 'imp-charts' }, Object.entries(t.rubrics).map(([k, p]) => chart(h, RUBRIC_NAMES[k] || k, p, t.fixes.filter(f => f.rubric === k), t, 1))) : null,
    h('h3', { text: 'Metrics' }),
    h('div', { class: 'imp-charts' }, Object.entries(t.metrics).map(([k, p]) => chart(h, METRIC_NAMES[k] || k, p, t.fixes, t, k === 'parallel_share' ? 1 : null))),
  ];
}

/** A proposal's count label: split at the fix merge when merged_at is set, one count before. */
export function countLabel(p) {
  return p.merged_at && p.before_fix != null && p.since_fix != null
    ? `${p.before_fix} before fix · ${p.since_fix} since fix`
    : `${p.count}×`;
}

/** One proposal's detail; `open(agent)` shows an agent, `act` posts /dash/do/<call>. */
export function proposalDetail(h, p, { act, open }) {
  const link = (id, known) => (known ? h('button', { type: 'button', class: 'imp-link mono', onclick: () => open(id) }, id) : h('span', { class: 'mono', text: id }));
  const decide = ['open', 'reopened'].includes(p.state);
  const lost = p.state === 'approved' && !p.worker;
  let choice = {};
  const split = p.merged_at && p.before_fix != null && p.since_fix != null;
  return h('div', { class: 'imp-detail' },
    h('dl', {},
      h('dt', { text: 'Failure mode' }), h('dd', { text: p.failure_mode }),
      h('dt', { text: 'Cause' }), h('dd', { text: p.cause }),
      h('dt', { text: 'Suggested change' }), h('dd', { text: p.suggested }),
      h('dt', { text: 'Target' }), h('dd', {}, h('span', { class: 'mono', text: p.target }), ` · ${p.difficulty} · ${p.rubric}${p.role ? ` · role ${p.role}` : ''}${p.repo ? ` on ${p.repo}` : ''}`),
      p.worker ? [h('dt', { text: 'Fix' }), h('dd', {}, link(p.worker, p.worker_known), p.merged_at ? ` merged ${p.merged_at.slice(0, 10)}` : '')]
        : lost ? [h('dt', { text: 'Fix' }), h('dd', { text: 'worker lost' })] : null),
    h('h4', { text: split ? `Evidence (${p.evidence.length}: ${countLabel(p)})` : `Evidence (${p.evidence.length})` }),
    h('ul', { class: 'imp-evidence' }, p.evidence.map(e => h('li', {}, link(e.agent, e.known), h('span', { text: ` ${e.excerpt}` })))),
    decide || lost ? h('div', { class: 'imp-actions' },
      h('select', { 'aria-label': 'Worker vendor and model', onchange: (e) => { choice = e.target.value ? JSON.parse(e.target.value) : {}; } },
        h('option', { value: '', selected: true, text: 'auto' }),
        (p.worker_models || []).map(({ vendor, models }) => h('optgroup', { label: vendor },
          h('option', { value: JSON.stringify({ vendor }), text: `${vendor} · auto` }),
          models.map(model => h('option', { value: JSON.stringify({ vendor, model }), text: model }))))),
      h('button', { type: 'button', class: 'primary', title: `Spawns an Improve: worker on ${p.target}`, onclick: () => act('improve.approve', { proposal: p.id, ...choice }, `${p.id} approved`) }, 'Approve'),
      decide ? h('button', { type: 'button', class: 'danger', onclick: () => confirm(`Reject ${p.id}?`) && act('improve.reject', { proposal: p.id }, `${p.id} rejected`) }, 'Reject') : null) : null);
}

/** A Score/Improve worker's row: what it says, its question's choices, a reply box, and a link to its terminal. */
export function workerRow(h, a, { act, open, draft = '' }) {
  const reply = h('form', { class: 'reply', onsubmit: (e) => {
    e.preventDefault();
    const text = e.target.text.value.trim();
    if (text) { e.target.text.value = ''; act('reply', { agent: a.id, text }, 'Sent'); }
  } }, h('input', { name: 'text', maxlength: '300', 'data-agent': a.id, value: draft, placeholder: a.ask ? 'Answer in your own words…' : `Message ${a.id}…`, 'aria-label': `Reply to ${a.id}` }), h('button', {}, a.ask ? 'Answer' : 'Send'));
  return h('li', { class: needsYou(a) ? 'imp-worker needs' : 'imp-worker' },
    h('div', {}, h('button', { type: 'button', class: 'imp-link mono', onclick: () => open(a.id) }, a.id), ` ${a.title} · ${a.state}`),
    h('div', { class: 'imp-sub', text: a.headline || a.status || '' }),
    a.ask ? h('div', { class: 'choices' }, a.ask.choices.map((c, i) => h('button', { type: 'button', class: 'primary', onclick: () => act('answer', { ask: a.ask.id, choice: i }, `Answered: ${c}`) }, c))) : null,
    needsYou(a) ? reply : null);
}
