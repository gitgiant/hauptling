/** Parse the deliberately small YAML front matter supported by `hauptling spawn`. */
export function parseSpawnBrief(text) {
  const source = String(text);
  let body = source;
  let fields = {};
  if (source.startsWith('---\n') || source.startsWith('---\r\n')) {
    const lines = source.split(/\r?\n/);
    const end = lines.indexOf('---', 1);
    if (end < 0) throw new Error('spawn brief front matter is not closed with ---');
    fields = parseFields(lines.slice(1, end));
    body = lines.slice(end + 1).join('\n');
  }

  const firstHeading = body.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/m);
  if (!firstHeading || firstHeading[1] !== '#') throw new Error('spawn brief must start with a # title heading');
  const title = firstHeading[2].trim();
  if (!title) throw new Error('spawn brief must start with a # title heading');
  if (fields.difficulty !== undefined && !['easy', 'normal', 'hard'].includes(fields.difficulty)) {
    throw new Error('spawn brief difficulty must be easy, normal or hard');
  }
  return { body, title, ...fields };
}

/** Merge brief metadata with explicit spawn flags; explicit CLI values win. */
export function spawnBriefOptions(parsed, args = {}) {
  const difficulty = args.difficulty == null ? (parsed.difficulty ?? null)
    : ({ 1: 'easy', 2: 'normal', 3: 'hard' }[String(args.difficulty)] ?? args.difficulty);
  const checks = [...(parsed.checks || []), ...(args.check || []).map((raw) => {
    let argv;
    try { argv = JSON.parse(raw); } catch (e) { throw new Error(`--check must be a JSON argv array: ${e.message}`); }
    if (!Array.isArray(argv) || !argv.length || argv.some(x => typeof x !== 'string' || !x)) throw new Error('--check must be a non-empty JSON argv array of non-empty strings');
    return argv;
  })];
  return {
    brief: parsed.body,
    title: args.title || parsed.title,
    difficulty,
    mode: args.mode || (!args.model && difficulty ? 'rule' : undefined),
    paths: parsed.files,
    checks,
  };
}

function parseFields(lines) {
  const out = {};
  let key = null;
  for (const raw of lines) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const item = /^\s+-\s+(.+?)\s*$/.exec(raw);
    if (item && key) {
      (out[key] ||= []).push(parseScalar(item[1]));
      continue;
    }
    const pair = /^([a-z]+):(?:\s*(.*))?$/.exec(raw);
    if (!pair || !['difficulty', 'files', 'checks'].includes(pair[1])) throw new Error(`invalid spawn brief front matter: ${raw.trim()}`);
    key = pair[1];
    if (key === 'difficulty') {
      if (pair[2] === undefined || pair[2] === '') throw new Error('spawn brief difficulty needs a value');
      out[key] = parseScalar(pair[2]);
    } else if (pair[2]) {
      const parsed = parseScalar(pair[2]);
      if (!Array.isArray(parsed)) throw new Error(`spawn brief ${key} must be a list`);
      out[key] = parsed;
    } else out[key] = [];
  }
  if (out.files?.some(x => typeof x !== 'string' || !x.trim())) throw new Error('spawn brief files must be non-empty paths');
  if (out.checks?.some(x => !Array.isArray(x) || !x.length || x.some(a => typeof a !== 'string' || !a))) {
    throw new Error('spawn brief checks must be lists of non-empty argv strings');
  }
  return out;
}

function parseScalar(value) {
  const s = value.trim();
  if (s.startsWith('[') || s.startsWith('"') || s.startsWith("'")) {
    try { return JSON.parse(s); } catch { /* keep ordinary quoted YAML strings below */ }
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(/,(?=(?:[^'"\\]|\\.|'[^']*'|"[^"]*")*$)/).map(parseScalar);
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replaceAll("''", "'");
  if (s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1);
  return s;
}
