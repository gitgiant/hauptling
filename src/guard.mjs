import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolve } from 'node:path';

/** Return the first worker shell guard to refuse, or null. */
export function guardCommand(command, { now = Date.now(), stateFile = join(homedir(), '.hauptling', 'guard-reads.json') } = {}) {
  const s = String(command || '');
  const sleep = /\bsleep\s+(\d+(?:\.\d+)?)/g;
  for (const m of s.matchAll(sleep)) if (+m[1] >= 20) return { rule: 'sleep', reason: `Refusing sleep ${m[1]}s; use a predicate wait or end the turn.` };
  if (/\b(?:while|until)\b[\s\S]{0,300}\bsleep\b|\bsleep\b[\s\S]{0,300}\b(?:while|until)\b/.test(s)) return { rule: 'sleep', reason: 'Refusing a sleep loop; use a predicate wait or end the turn.' };
  let configured = [];
  try {
    const cfg = JSON.parse(readFileSync(resolve(process.cwd(), 'hauptling.json'), 'utf8'));
    if (Array.isArray(cfg.test) && cfg.test.length) configured.push(cfg.test.join(' ').replaceAll('{selector}', '').trim());
  } catch {}
  try {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));
    if (pkg.scripts?.test) configured.push(`npm test`, `npm run test`);
  } catch {}
  const normalized = s.replaceAll('"', '').replaceAll("'", '');
  const commandPrefix = configured.some(c => c && normalized.includes(c.split(' ').slice(0, 2).join(' ')));
  const testCommand = commandPrefix || /(?:^|[;&|]\s*)(?:npm\s+(?:run\s+)?test|node\s+--test|hauptling\s+test\s+run)(?:\s|$)/m.test(s);
  const filtered = /(?:--test-name-pattern(?:=|\s)|--test(?:=|\s)|(?:^|\s)test\/[^\s;&|]+|\{selector\})/.test(s);
  if (testCommand && !filtered) return { rule: 'full-test', reason: 'Refusing the full repo test command; use `hauptling test request`.' };
  const paths = [];
  for (const m of s.matchAll(/\b(cat|tail|head|less|sed)\b([^;&|]*)/g)) {
    const args = m[2].trim().split(/\s+/).filter(Boolean);
    let path = null;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-n' || args[i] === '-c') { i++; continue; }
      if (args[i].startsWith('-')) continue;
      if (/^\d+$/.test(args[i])) continue;
      path = args[i];
    }
    if (path) paths.push(path.replace(/^['"]|['"]$/g, ''));
  }
  if (paths.length) {
    let old = {};
    try { old = JSON.parse(readFileSync(stateFile, 'utf8')); } catch {}
    for (const path of paths) if (old[path] != null && now - old[path] < 30_000)
      return { rule: 'repeat-output', reason: `Refusing to re-read ${path} within 30s; use the existing output or wait for new output.` };
    for (const path of paths) old[path] = now;
    try { mkdirSync(join(stateFile, '..'), { recursive: true }); writeFileSync(stateFile, JSON.stringify(old)); } catch {}
  }
  return null;
}
