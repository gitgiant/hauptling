import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { home } from './util.mjs';

/**
 * Local endpoint API keys (PRD "Local endpoints and local-priority mode"): stored outside models.json in
 * ~/.hauptling/secrets.json (mode 600), keyed by endpoint name. Never logged, printed, or put in events.
 */

export const secretsFile = (base = home()) => join(base, 'secrets.json');

/** Reads the endpoint-name → key map; `{}` when the file does not exist. */
export function readSecrets(file = secretsFile()) {
  if (!existsSync(file)) return {};
  const raw = readFileSync(file, 'utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function writeSecrets(map, file = secretsFile()) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(map, null, 2) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** First non-empty line from stdin / raw input for `--key-stdin`. */
export function parseKeyLine(raw) {
  const line = String(raw ?? '').split(/\r?\n/)[0].trim();
  if (!line) throw new Error('No key provided on stdin');
  return line;
}

/** Key for a named endpoint, or null when none is stored. */
export function getSecret(name, file = secretsFile()) {
  const all = readSecrets(file);
  const v = Object.hasOwn(all, name) ? all[name] : null;
  return typeof v === 'string' && v.length > 0 ? v : null;
}

export const hasSecret = (name, file = secretsFile()) => getSecret(name, file) !== null;

/** Stores (or replaces) a key for `name` in secrets.json (mode 600). */
export function setSecret(name, key, file = secretsFile()) {
  if (!name || typeof name !== 'string') throw new Error('Endpoint name is required');
  const k = String(key ?? '').trim();
  if (!k || /[\r\n]/.test(k)) throw new Error('Key must be a single non-empty line');
  const all = readSecrets(file);
  all[name] = k;
  writeSecrets(all, file);
  return true;
}

/** Deletes the key for `name` from secrets.json; returns true if one existed. */
export function deleteSecret(name, file = secretsFile()) {
  if (!existsSync(file)) return false;
  const all = readSecrets(file);
  if (!Object.hasOwn(all, name)) return false;
  delete all[name];
  writeSecrets(all, file);
  return true;
}
