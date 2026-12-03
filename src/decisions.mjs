import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Decision models (PRD "Decision models"): llama.cpp's `POST /v1/systemone` answers named questions about a state in
 * one forward pass, with probabilities instead of text. This module holds the question catalogue (`decisions/*.json`),
 * the wire format, the call log with its labels, and the calibration that turns a model's uncalibrated probability
 * into a per question × version × model threshold. `src/local.mjs` sends the request (queue, endpoint, model).
 */

export const TYPES = ['noul', 'choice', 'score'];
/** Below this many labelled answers a question is advisory: logged and shown, callers must not act on it. */
export const ADVISORY_UNDER = 30;
export const ADVISORY_THRESHOLD = 0.8;
export const TARGET_PRECISION = 0.9;
/** A fitted threshold needs at least this many labelled answers at or over it. */
export const MIN_SUPPORT = 5;
/** A state over this many characters is not cut (the part left out may be what counts): fallback. */
export const STATE_MAX = 24000;
export const CHOICE_MAX = 26;
export const LEVELS = [2, 10];
/** Models that answer `/v1/systemone` (and not chat) when no `jobs.decision` list or `decision: true` says otherwise. */
export const DECISION_MODEL = /kev|jev/i;
export const CATALOGUE_DIR = fileURLToPath(new URL('../decisions/', import.meta.url));
/** Bounded size of the decision input state stored in `decision_calls.state` for benchmark replay. */
export const STATE_LOG_MAX = 8000;
/** Newest calls whose input is kept; older rows keep their answer and lose `state` (bounded count). */
export const STATE_KEEP = 5000;
/** Default for the `decisionStateLog` setting (config.json); the core passes the setting on each call. */
export const LOG_STATE = process.env.DECISION_STATE_LOG !== '0';

const ID = /^[a-z0-9][\w.-]{0,63}$/;
const str = (v) => typeof v === 'string' && v.trim() !== '';

/** Whether an endpoint model is a decision model (`models.<id>.decision` in models.json wins over the name). */
export const isDecisionModel = (id, ep) => (typeof ep?.models?.[id]?.decision === 'boolean' ? ep.models[id].decision : DECISION_MODEL.test(id));
/** Default order of decision models without a `jobs.decision` list: OpenJev (27B, for hard questions) after the rest. */
export const decisionOrder = (ids) => [...ids].sort((a, b) => /openjev/i.test(a) - /openjev/i.test(b));

/** Options or levels as [{name, means}]: from {name: means}, [name, …] or [{name, means}]. */
function named(v) {
  if (Array.isArray(v)) return v.map((x, i) => (typeof x === 'string' ? { name: x, means: '' } : { name: String(x?.name ?? i), means: String(x?.means ?? x?.description ?? '') }));
  if (v && typeof v === 'object') return Object.entries(v).map(([name, means]) => ({ name, means: String(means ?? '') }));
  return null;
}

/**
 * A question's problems, as text (empty: fine). Shape: `{id, type, instructions, criteria, version, hard?}`, where
 * criteria is text for `noul` (what yes means), `{option: definition}` for `choice` (2–26) and an ordered list of 2–10
 * levels, lowest first (text, or `{name, means}`), for `score`.
 */
export function questionErrors(q, { file = null } = {}) {
  const e = [];
  if (!q || typeof q !== 'object' || Array.isArray(q)) return ['not an object'];
  if (!ID.test(String(q.id ?? ''))) e.push('id: lower-case letters, digits, . _ - (≤ 64)');
  if (file && q.id !== basename(file, '.json')) e.push(`id "${q.id}" must match the file name`);
  if (!TYPES.includes(q.type)) e.push(`type: one of ${TYPES.join(', ')}`);
  if (!str(q.instructions)) e.push('instructions: text');
  if (!Number.isInteger(q.version) || q.version < 1) e.push('version: a whole number ≥ 1 (raise it when the question changes)');
  if (q.hard !== undefined && typeof q.hard !== 'boolean') e.push('hard: true or false');
  if (q.type === 'noul' && !str(q.criteria)) e.push('criteria: text saying what yes means');
  if (q.type === 'choice') {
    const o = Array.isArray(q.criteria) ? null : named(q.criteria);
    if (!o || o.length < 2 || o.length > CHOICE_MAX) e.push(`criteria: {option: definition} with 2–${CHOICE_MAX} options`);
    else if (o.some(x => !str(x.means))) e.push('criteria: every option needs a definition');
  }
  if (q.type === 'score') {
    const l = Array.isArray(q.criteria) ? named(q.criteria) : null;
    if (!l || l.length < LEVELS[0] || l.length > LEVELS[1]) e.push(`criteria: a list of ${LEVELS[0]}–${LEVELS[1]} levels, lowest first`);
    else if (new Set(l.map(x => x.name)).size !== l.length) e.push('criteria: level names must differ');
  }
  const extra = Object.keys(q).filter(k => !['id', 'type', 'instructions', 'criteria', 'version', 'hard'].includes(k));
  if (extra.length) e.push(`unknown field(s): ${extra.join(', ')}`);
  return e;
}

/** A question in working shape: {id, type, instructions, version, hard, criteria?, options?, levels?}. Throws when invalid. */
export function normalise(q, where = 'question') {
  const e = questionErrors(q);
  if (e.length) throw new Error(`${where}: ${e.join('; ')}`);
  const n = { id: q.id, type: q.type, instructions: q.instructions.trim(), version: q.version, hard: q.hard === true };
  if (q.type === 'noul') n.criteria = q.criteria.trim();
  if (q.type === 'choice') n.options = named(q.criteria);
  if (q.type === 'score') n.levels = named(q.criteria);
  return n;
}

/** Every `*.json` in the catalogue directory, validated; throws listing every bad file. → Map id → question. */
export function loadCatalogue(dir = CATALOGUE_DIR) {
  let files;
  try { files = readdirSync(dir).filter(f => f.endsWith('.json')).sort(); } catch (e) { if (e.code === 'ENOENT') return new Map(); throw e; }
  const out = new Map(), bad = [];
  for (const f of files) {
    let q;
    try { q = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch (e) { bad.push(`${f}: not JSON (${e.message})`); continue; }
    const e = questionErrors(q, { file: f });
    if (e.length) bad.push(`${f}: ${e.join('; ')}`); else out.set(q.id, normalise(q, f));
  }
  if (bad.length) throw new Error(`decisions catalogue: ${bad.join(' | ')}`);
  return out;
}

/**
 * A question given inline (CLI, flows) has no catalogue id: it is logged as `adhoc-<hash>` of its content, version 1, so
 * the same question asked again shares its log and calibration.
 */
export function adhoc({ type, instructions, criteria, hard = false }) {
  const h = createHash('sha256').update(JSON.stringify([type, instructions, criteria])).digest('hex').slice(0, 10);
  return normalise({ id: `adhoc-${h}`, type, instructions, criteria, version: 1, ...(hard ? { hard } : {}) }, 'inline question');
}

/** A request's questions → [{name, q}]: catalogue ids (strings), question objects, or a {name: either} map. */
export function resolveQuestions(questions, catalogue = new Map()) {
  const entries = Array.isArray(questions) ? questions.map((x, i) => [typeof x === 'string' ? x : x?.name ?? x?.id ?? `q${i + 1}`, x])
    : questions && typeof questions === 'object' ? Object.entries(questions) : [];
  if (!entries.length) throw new Error('decide: no questions');
  const out = [];
  for (const [name, x] of entries) {
    if (!/^[\w.-]{1,64}$/.test(name)) throw new Error(`decide: question name "${name}": letters, digits, . _ -`);
    if (out.some(o => o.name === name)) throw new Error(`decide: question "${name}" twice`);
    let q;
    if (typeof x === 'string') {
      q = catalogue.get(x);
      if (!q) throw new Error(`decide: no question "${x}" in decisions/ (have: ${[...catalogue.keys()].join(', ') || 'none'})`);
    } else if (x?.id && catalogue.has(x.id) && x.instructions === undefined) q = catalogue.get(x.id);
    else if (x?.id && x.version !== undefined) q = normalise(x, `question ${name}`);
    else q = adhoc(x || {});
    out.push({ name, q });
  }
  return out;
}

/** Characters of a state (text, or chat messages whose content is text or parts). */
export function stateChars(state) {
  if (typeof state === 'string') return state.length;
  return (Array.isArray(state) ? state : []).reduce((n, m) => n + (typeof m?.content === 'string' ? m.content.length
    : Array.isArray(m?.content) ? m.content.reduce((k, p) => k + String(p?.text ?? '').length, 0) : 0), 0);
}
/** A state with an image part (OpenAI style `image_url` or `input_image`): it goes to the second model. */
export const hasImage = (state) => Array.isArray(state) && state.some(m => Array.isArray(m?.content) && m.content.some(p => /image/.test(String(p?.type))));

/** A level as the string sent for it (and as the answer's legend may name it): its name, with the definition if any. */
const levelText = (l) => (l.means ? `${l.name}: ${l.means}` : l.name);

/**
 * The `/v1/systemone` body for some questions (wire format probed live, see PRD "Deepen core, part 2"):
 * `{state, questions: {<name>: {type, instructions, criteria}}}`, where criteria is `{yes: text}` for noul,
 * `{option: description}` for choice and a list of level strings, lowest first, for score.
 * The model is added by the endpoint client.
 */
export function requestBody(state, items) {
  const questions = {};
  for (const { name, q } of items) {
    const criteria = q.type === 'noul' ? { yes: q.criteria }
      : q.type === 'choice' ? Object.fromEntries(q.options.map(o => [o.name, o.means || o.name]))
      : q.levels.map(levelText);
    questions[name] = { type: q.type, instructions: q.instructions, criteria };
  }
  return { state, questions };
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const prob = (v) => { const n = num(v); return n != null && n >= 0 && n <= 1 ? n : null; };

/** The answer for one question name, wherever the response keeps it: `answers`, `results` or `questions`, a map or a list. */
export function entryOf(j, name) {
  for (const k of ['answers', 'results', 'questions']) {
    const c = j?.[k];
    if (Array.isArray(c)) { const x = c.find(e => (e?.name ?? e?.id ?? e?.question) === name); if (x) return x; }
    else if (c && typeof c === 'object' && c[name] && typeof c[name] === 'object') return c[name];
  }
  return j?.[name] && typeof j[name] === 'object' ? j[name] : null;
}

/**
 * Probabilities over names (options or levels) from a map, a list of numbers (named by `legend`, else in order) or a
 * list of {name, p}. Names match ignoring case, also by their `aliases` ([other text, name]); a map with other keys but
 * as many entries is taken in order.
 */
function distribution(v, names, legend = null, aliases = []) {
  if (Array.isArray(v) && v.length && v.every(x => num(x) != null)) {
    if (Array.isArray(legend) && legend.length === v.length) v = Object.fromEntries(legend.map((n, i) => [String(n?.name ?? n), v[i]]));
    else return v.length === names.length ? Object.fromEntries(names.map((n, i) => [n, num(v[i])])) : null;
  }
  if (Array.isArray(v)) v = Object.fromEntries(v.map(x => [String(x?.name ?? x?.option ?? x?.label ?? ''), x?.p ?? x?.probability]));
  if (!v || typeof v !== 'object') return null;
  const other = new Map(aliases.map(([text, name]) => [text.toLowerCase(), name.toLowerCase()]));
  const lower = Object.fromEntries(Object.entries(v).map(([k, x]) => [other.get(k.toLowerCase()) ?? k.toLowerCase(), num(x)]));
  const o = Object.fromEntries(names.map(n => [n, lower[String(n).toLowerCase()] ?? null]));
  if (names.every(n => o[n] != null)) return o;
  const vals = Object.values(v).map(num);
  return vals.length === names.length && vals.every(x => x != null) ? Object.fromEntries(names.map((n, i) => [n, vals[i]])) : null;
}
const top = (d) => Object.entries(d).reduce((a, b) => (b[1] > a[1] ? b : a));

/**
 * One question's answer from the response → {type, answer, p, probabilities, confidence} or null when unusable.
 * `p` is the probability of the given answer (noul: of yes or no, whichever it is; choice: of the chosen option;
 * score: the confidence), the number thresholds and calibration go by. noul also carries `p_yes`; score's answer is the
 * expected level (0 = the lowest) and `level` the nearest level's name.
 */
export function parseAnswer(q, r) {
  if (!r || typeof r !== 'object') return null;
  // llama.cpp (b12887, seen live): {type, <type>: answer, probabilities: [..], legend: [names], confidence}.
  r = { ...r, answer: r.answer ?? r[q.type] };
  if (q.type === 'noul') {
    const yn = distribution(r.probabilities, ['yes', 'no'], r.legend);
    const said = typeof r.answer === 'boolean' ? r.answer : /^(yes|true)$/i.test(String(r.answer)) ? true : /^(no|false)$/i.test(String(r.answer)) ? false : null;
    let y = prob(r.p_yes ?? r.yes ?? yn?.yes ?? r.probability ?? r.p ?? (said == null ? r.answer : null));
    if (y == null && said != null && prob(r.confidence) != null) y = said ? r.confidence : 1 - r.confidence;
    if (y == null) return null;
    const answer = y >= 0.5;
    return { type: 'noul', answer, p: Math.max(y, 1 - y), p_yes: y, probabilities: { yes: y, no: 1 - y }, confidence: prob(r.confidence) ?? Math.max(y, 1 - y) };
  }
  const names = (q.options || q.levels).map(x => x.name);
  const d = distribution(r.probabilities ?? r.distribution ?? r.scores, names, r.legend, (q.levels || []).map(l => [levelText(l), l.name]));
  if (q.type === 'choice') {
    const answer = r.answer != null && names.includes(String(r.answer)) ? String(r.answer) : d ? top(d)[0] : null;
    if (answer == null) return null;
    const p = d ? d[answer] : prob(r.p ?? r.probability ?? r.confidence);
    if (p == null) return null;
    return { type: 'choice', answer, p, probabilities: d, confidence: prob(r.confidence) ?? p };
  }
  const expected = d ? names.reduce((s, n, i) => s + i * d[n], 0) : num(r.expected ?? r.answer ?? r.score ?? r.value);
  if (expected == null || expected < 0 || expected > names.length - 1) return null;
  const confidence = prob(r.confidence) ?? (d ? top(d)[1] : null);
  if (confidence == null) return null;
  return { type: 'score', answer: Math.round(expected * 1000) / 1000, level: names[Math.round(expected)], p: confidence, probabilities: d, confidence };
}

/** Text form of an answer or label, as logged: noul yes|no, choice the option, score the level index (0 = lowest). */
export function answerText(q, v) {
  if (q.type === 'noul') return v === true || /^(yes|true|1)$/i.test(String(v)) ? 'yes' : v === false || /^(no|false|0)$/i.test(String(v)) ? 'no' : null;
  if (q.type === 'choice') return v == null ? null : String(v);
  const names = (q.levels || []).map(l => l.name);
  const i = names.includes(String(v)) && num(v) == null ? names.indexOf(String(v)) : num(v);
  return i == null ? null : String(i);
}

/** Whether a logged answer matches its label: a score is right when it rounds to the labelled level. */
export const correct = (type, answer, truth) => (type === 'score' ? Math.round(Number(answer)) === Math.round(Number(truth)) : answer === truth);

/**
 * Log a decision call outcome. With `logState` (default `LOG_STATE`), stores the first 8000 chars of the input state
 * for replay and drops the input of calls more than `STATE_KEEP` older.
 */
export function logCall(db, { question, version, type, model, p, answer, subject = null, agent = null, at, state = null, logState = LOG_STATE }) {
  const s = logState && state ? String(state).slice(0, STATE_LOG_MAX) : null;
  const id = Number(db.prepare('INSERT INTO decision_calls (at, question, version, type, model, p, answer, subject, agent, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(at, question, version, type, model ?? null, p, answer, subject, agent, s).lastInsertRowid);
  if (s) db.prepare('UPDATE decision_calls SET state = NULL WHERE state IS NOT NULL AND id <= ?').run(id - STATE_KEEP);
  return id;
}

/**
 * Ground truth for a logged answer (by its id), from whoever learns it later: a judge, a regex, a merge or revert.
 * noul takes yes/no (or a boolean), choice the option, score the level's index or name. → the row.
 */
export function labelDecision(db, id, truth, { at = new Date().toISOString(), catalogue = null } = {}) {
  const row = db.prepare('SELECT * FROM decision_calls WHERE id = ?').get(id);
  if (!row) throw new Error(`No decision call ${id}`);
  const q = catalogue?.get(row.question)?.version === row.version ? catalogue.get(row.question) : { type: row.type, levels: [] };
  const t = answerText(q, truth);
  if (t == null) throw new Error(`Label "${truth}" doesn't fit a ${row.type} question${row.type === 'noul' ? ' (yes or no)' : ''}`);
  db.prepare('UPDATE decision_calls SET truth = ?, labelled_at = ? WHERE id = ?').run(t, at, id);
  db.prepare('DELETE FROM decision_thresholds WHERE question = ? AND version = ? AND model = ?').run(row.question, row.version, row.model ?? '');
  return { ...row, truth: t, labelled_at: at };
}

/**
 * The lowest threshold whose answers at or over it are right at least `target` of the time, with MIN_SUPPORT of them.
 * rows: [{p, right}]. → {threshold, precision, support} (threshold null: no threshold reaches the target).
 */
export function fitThreshold(rows, target = TARGET_PRECISION) {
  const s = [...rows].sort((a, b) => b.p - a.p);
  let best = { threshold: null, precision: null, support: 0 }, ok = 0;
  for (let i = 0; i < s.length; i++) {
    ok += s[i].right ? 1 : 0;
    if (i + 1 < s.length && s[i + 1].p === s[i].p) continue; // a threshold takes every answer at its p
    const precision = ok / (i + 1);
    if (precision >= target && i + 1 >= MIN_SUPPORT) best = { threshold: s[i].p, precision: Math.round(precision * 1000) / 1000, support: i + 1 };
  }
  return best;
}

/** Labelled answers per question × version × model, optionally one question. */
const keys = (db, question) => db.prepare(`SELECT question, version, model, type, COUNT(*) AS calls, SUM(truth IS NOT NULL) AS labelled FROM decision_calls
  ${question ? 'WHERE question = ?' : ''} GROUP BY question, version, model ORDER BY question, version DESC, model`).all(...(question ? [question] : []));

/** Fits and stores the threshold of every question × version × model with enough labels (or one question). */
export function calibrate(db, { question = null, target = TARGET_PRECISION, at = new Date().toISOString() } = {}) {
  if (!(target > 0 && target <= 1)) throw new Error('--target: a precision over 0, at most 1 (e.g. 0.9)');
  const out = [];
  for (const k of keys(db, question)) {
    const rows = db.prepare('SELECT p, answer, truth FROM decision_calls WHERE question = ? AND version = ? AND model IS ? AND truth IS NOT NULL')
      .all(k.question, k.version, k.model).map(r => ({ p: r.p, right: correct(k.type, r.answer, r.truth) }));
    if (rows.length < ADVISORY_UNDER) { out.push({ ...k, advisory: true, threshold: ADVISORY_THRESHOLD, target }); continue; }
    const f = fitThreshold(rows, target);
    db.prepare(`INSERT INTO decision_thresholds (question, version, model, threshold, precision, support, labelled, target, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (question, version, model) DO UPDATE SET threshold = excluded.threshold, precision = excluded.precision, support = excluded.support,
      labelled = excluded.labelled, target = excluded.target, at = excluded.at`).run(k.question, k.version, k.model ?? '', f.threshold, f.precision, f.support, rows.length, target, at);
    out.push({ ...k, advisory: false, target, ...f });
  }
  return out;
}

/**
 * What a caller may act on for a question × version × model: `{threshold, advisory}`. Advisory (threshold 0.8, no
 * effect) until ADVISORY_UNDER labelled answers; then the stored fit, made now if missing. A fit that reaches no
 * threshold gives threshold null: nothing is sure.
 */
export function thresholdFor(db, question, version, model) {
  const labelled = db.prepare('SELECT COUNT(*) AS n FROM decision_calls WHERE question = ? AND version = ? AND model IS ? AND truth IS NOT NULL').get(question, version, model ?? null).n;
  if (labelled < ADVISORY_UNDER) return { threshold: ADVISORY_THRESHOLD, advisory: true, labelled };
  const get = () => db.prepare('SELECT * FROM decision_thresholds WHERE question = ? AND version = ? AND model = ?').get(question, version, model ?? '');
  let t = get();
  if (!t) { calibrate(db, { question }); t = get(); }
  return { threshold: t?.threshold ?? null, advisory: false, labelled, precision: t?.precision ?? null, target: t?.target ?? TARGET_PRECISION };
}

/** `hauptling local decisions`: per question × version × model, calls, labelled, threshold or advisory; catalogue questions never asked too. */
export function summary(db, catalogue = new Map(), { since = null } = {}) {
  const rows = keys(db).map(k => {
    const t = thresholdFor(db, k.question, k.version, k.model);
    const last = db.prepare('SELECT MAX(at) AS at FROM decision_calls WHERE question = ? AND version = ? AND model IS ?').get(k.question, k.version, k.model).at;
    const recent = since ? db.prepare('SELECT COUNT(*) AS n FROM decision_calls WHERE question = ? AND version = ? AND model IS ? AND at >= ?').get(k.question, k.version, k.model, since).n : undefined;
    return { ...k, ...t, last, ...(recent !== undefined ? { recent } : {}), current: catalogue.has(k.question) ? catalogue.get(k.question).version === k.version : null };
  });
  for (const q of catalogue.values()) if (!rows.some(r => r.question === q.id && r.version === q.version)) rows.push({ question: q.id, version: q.version, type: q.type, model: null, calls: 0, labelled: 0, threshold: ADVISORY_THRESHOLD, advisory: true, current: true });
  return rows.sort((a, b) => a.question.localeCompare(b.question) || b.version - a.version);
}

export function summaryText(rows) {
  if (!rows.length) return 'No decision questions yet: add decisions/<id>.json, or ask one inline with hauptling decide.';
  return rows.map(r => `${`${r.question} v${r.version}`.padEnd(32)} ${String(r.type).padEnd(6)} ${String(r.model ?? '-').padEnd(16)} ${String(r.calls).padStart(5)} calls ${String(r.labelled).padStart(4)} labelled  ${r.advisory
    ? `advisory (${r.labelled}/${ADVISORY_UNDER} labels)` : r.threshold == null ? `never sure (no threshold reaches ${r.target ?? TARGET_PRECISION})` : `threshold ${r.threshold}${r.precision != null ? ` (precision ${r.precision})` : ''}`}${r.current === false ? '  (old version)' : ''}`).join('\n');
}

/** The decision job's call outcomes in the last 24 h (`local_calls` rows: outcome, n): how many failed, and why. */
export function outcomesText(rows) {
  const n = rows.reduce((s, r) => s + r.n, 0);
  if (!n) return 'Decision calls in the last 24 h: none.';
  const ok = rows.find(r => r.outcome === 'ok')?.n ?? 0;
  const failed = rows.filter(r => r.outcome !== 'ok').map(r => `${r.outcome} ${r.n}`).join(', ');
  return `Decision calls in the last 24 h: ${ok} ok of ${n} (${Math.round(100 * (n - ok) / n)}% failed${failed ? `: ${failed}` : ''}).`;
}

export const calibrateText = (rows) => (rows.length ? rows.map(r => `${r.question} v${r.version} ${r.model ?? '-'}: ${r.advisory ? `advisory, ${r.labelled}/${ADVISORY_UNDER} labelled`
  : r.threshold == null ? `no threshold reaches precision ${r.target} (${r.labelled} labelled)` : `threshold ${r.threshold}, precision ${r.precision} over ${r.support} of ${r.labelled} labelled`}`).join('\n') : 'No decision calls to calibrate.');

/**
 * Asks the decision model some questions about a state. `post({body, hard, model, timeoutMs, agent})` is the endpoint
 * client (`local.systemone`): {json, model, endpoint, ms} or {fallback, detail?}. Questions marked hard (or a state with
 * an image) go in their own request, to the job's second model. → {<name>: {type, answer, p, probabilities, confidence,
 * model, ms, question, version, id, threshold, advisory, sure}} or {<name>: {fallback}} per question.
 * `sure`: p at or over a calibrated threshold (never while advisory).
 */
export async function ask({ db, post, catalogue = new Map(), state, questions, model = null, subject = null, agent = null, timeoutMs = 60e3, now = Date.now, logState = LOG_STATE }) {
  const items = resolveQuestions(questions, catalogue);
  const out = {};
  const fallAll = (list, fallback, detail) => { for (const { name } of list) out[name] = { fallback, ...(detail ? { detail } : {}) }; };
  if (typeof state !== 'string' && !Array.isArray(state)) throw new Error('decide: state is text or a list of messages');
  if (stateChars(state) > STATE_MAX) { fallAll(items, 'input too long'); return out; }
  const image = hasImage(state);
  const groups = [items.filter(i => !(i.q.hard || image)), items.filter(i => i.q.hard || image)].filter(g => g.length);
  const t0 = now();
  for (const [gi, g] of groups.entries()) {
    const left = timeoutMs - (now() - t0);
    if (left <= 0) { fallAll(g, 'timeout'); continue; }
    const hard = g[0].q.hard || image;
    const r = await post({ body: requestBody(state, g), hard, model, timeoutMs: groups.length > 1 && gi === 0 ? Math.max(1000, left / 2) : left, agent });
    if (r.fallback) { fallAll(g, r.fallback, r.detail); continue; }
    const at = new Date(now()).toISOString();
    for (const { name, q } of g) {
      const a = parseAnswer(q, entryOf(r.json, name));
      if (!a) { out[name] = { fallback: 'bad answer' }; continue; }
      const id = logCall(db, { question: q.id, version: q.version, type: q.type, model: r.model, p: a.p, answer: answerText(q, a.answer), subject, agent, at, state, logState });
      const t = thresholdFor(db, q.id, q.version, r.model);
      out[name] = { ...a, model: r.model, ms: r.ms, question: q.id, version: q.version, id, threshold: t.threshold, advisory: t.advisory, sure: !t.advisory && t.threshold != null && a.p >= t.threshold };
    }
  }
  return out;
}

export const ASK_ITEMS_MAX = 200;
export const ASK_TIMEOUT_MS = 60e3;

/**
 * The broker call `decision.ask` (`hauptling decide`, workers and the host CLI): `{state | items: [{state, subject?}],
 * questions, model?, subject?, timeoutMs?}` → `{results: [{<name>: answer | {fallback}}]}`, one per state in order.
 * Without local endpoints (a satellite) every question falls back `no endpoint`.
 */
export async function brokerAsk(local, a = {}, { agent = null } = {}) {
  const items = Array.isArray(a.items) ? a.items : [{ state: a.state, subject: a.subject }];
  if (!items.length || items.length > ASK_ITEMS_MAX) throw new Error(`decide: 1–${ASK_ITEMS_MAX} states per call`);
  const timeoutMs = Math.min(2 * ASK_TIMEOUT_MS, Math.max(1000, Number(a.timeoutMs) || ASK_TIMEOUT_MS));
  const results = [];
  for (const it of items) {
    if (!local) { results.push(Object.fromEntries(resolveQuestions(a.questions).map(({ name }) => [name, { fallback: 'no endpoint' }]))); continue; }
    results.push(await local.decide({ state: it?.state, questions: a.questions, model: a.model || null, subject: it?.subject ?? a.subject ?? null, agent, timeoutMs }));
  }
  return { results };
}

export const DECIDE_HELP = `hauptling decide: ask a local decision model about a state (PRD "Decision models")
  questions:  --noul "QUESTION" [--criteria "what yes means"]
              --choice "QUESTION" --option NAME=DEFINITION --option …        (2–26 options)
              --score "QUESTION" --level NAME[=DEFINITION] --level …         (2–10 levels, lowest first)
              each takes --name N (default q1, q2, …) and --hard (the second, larger model);
              --question ID (decisions/ID.json, repeatable); --questions JSON|FILE ({name: question} or a list)
  state:      text after the flags, --state TEXT, --file FILE, or stdin; --each FILE.jsonl: one state per line
              (text, or {"state", "subject"}), one JSON answer line each
  also:       --subject S (logged, for labels later), --model M, --timeout SECONDS
  prints one JSON line per state: {name: {answer, p, model, threshold, advisory, sure, id}} (score: the expected level,
  0 = lowest). Exit 3 and "needs a look" on stderr when a question got no answer (no endpoint, paused, down, busy).`;

const VALUE = ['noul', 'choice', 'score', 'criteria', 'option', 'level', 'name', 'question', 'questions', 'state', 'file', 'each', 'subject', 'model', 'timeout'];

/**
 * `hauptling decide` arguments → {questions: [{name?, …} | id], state?, file?, each?, subject?, model?, timeout?, text}.
 * Flags are ordered: --criteria, --option, --level, --name and --hard belong to the last --noul/--choice/--score.
 */
export function parseDecideArgs(argv) {
  const o = { questions: [], text: [] };
  let cur = null;
  const need = (flag) => { if (!cur) throw new Error(`--${flag} goes after --noul, --choice or --score`); return cur; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { o.text.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('--')) { o.text.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    if (k === 'hard') { need(k).hard = true; continue; }
    if (k === 'help') { o.help = true; continue; }
    if (!VALUE.includes(k)) throw new Error(`decide: unknown flag --${k}\n${DECIDE_HELP}`);
    const v = inline ?? argv[++i];
    if (v === undefined) throw new Error(`--${k} needs a value`);
    if (['noul', 'choice', 'score'].includes(k)) { cur = { type: k, instructions: v, criteria: k === 'noul' ? undefined : k === 'choice' ? {} : [] }; o.questions.push(cur); }
    else if (k === 'criteria') { if (need(k).type !== 'noul') throw new Error('--criteria is for --noul (choice: --option, score: --level)'); cur.criteria = v; }
    else if (k === 'option') {
      if (need(k).type !== 'choice') throw new Error('--option is for --choice');
      const m = /^([^=]+)=(.+)$/s.exec(v);
      if (!m) throw new Error(`--option NAME=DEFINITION, not "${v}"`);
      cur.criteria[m[1].trim()] = m[2].trim();
    } else if (k === 'level') {
      if (need(k).type !== 'score') throw new Error('--level is for --score');
      const m = /^([^=]+)(?:=(.*))?$/s.exec(v);
      cur.criteria.push({ name: m[1].trim(), means: (m[2] ?? '').trim() });
    } else if (k === 'name') need(k).name = v;
    else if (k === 'question') { o.questions.push(v); cur = null; }
    else if (k === 'questions') o.questionsArg = v;
    else o[k] = v;
  }
  for (const q of o.questions) if (typeof q === 'object' && q.type === 'noul' && q.criteria === undefined) q.criteria = q.instructions;
  o.text = o.text.join(' ');
  return o;
}

/** The questions of parsed `decide` arguments as the `decision.ask` map; `--questions` is JSON or a JSON file. */
export function decideQuestions(o, readFile = (f) => readFileSync(f, 'utf8')) {
  const out = {};
  let n = 0;
  const add = (name, q) => { if (Object.hasOwn(out, name)) throw new Error(`decide: question "${name}" twice`); out[name] = q; };
  for (const q of o.questions) {
    n++;
    if (typeof q === 'string') add(q, q);
    else { const { name, ...rest } = q; add(name || `q${n}`, rest); }
  }
  if (o.questionsArg) {
    const raw = o.questionsArg.trim().startsWith('{') || o.questionsArg.trim().startsWith('[') ? o.questionsArg : readFile(o.questionsArg);
    let j;
    try { j = JSON.parse(raw); } catch (e) { throw new Error(`--questions: not JSON (${e.message})`); }
    const entries = Array.isArray(j) ? j.map((x, i) => [typeof x === 'string' ? x : x?.name ?? `q${n + i + 1}`, x]) : Object.entries(j || {});
    for (const [name, x] of entries) { if (x && typeof x === 'object') { const { name: _, ...rest } = x; add(name, rest); } else add(name, x); }
  }
  if (!Object.keys(out).length) throw new Error(`decide: no questions\n${DECIDE_HELP}`);
  return out;
}

/** Stderr lines for one state's answers: "needs a look" per question without an answer or under its threshold. */
export function lookLines(answers, prefix = '') {
  const lines = [];
  for (const [name, r] of Object.entries(answers)) {
    if (r.fallback) lines.push(`${prefix}needs a look: ${name} (no answer: ${r.fallback}${r.detail ? `, ${r.detail}` : ''})`);
    else if (!(r.p >= (r.threshold ?? 2))) lines.push(`${prefix}needs a look: ${name} (p ${r.p}${r.threshold == null ? ', no threshold reaches the target' : ` under ${r.threshold}`}${r.advisory ? ', advisory' : ''})`);
  }
  return lines;
}
