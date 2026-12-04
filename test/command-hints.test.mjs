import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const usage = readFileSync(new URL('../bin/hauptling.mjs', import.meta.url), 'utf8').match(/const USAGE = `([\s\S]*?)`;/)?.[1];
assert.ok(usage, 'USAGE is defined');

function files(dir) {
  return readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(`${dir}/${entry.name}`) : entry.name.endsWith('.mjs') ? [`${dir}/${entry.name}`] : []);
}

const commands = new Set();
const flags = new Set(usage.match(/--[a-z][a-z0-9-]*/g) || []);
for (const line of usage.split('\n')) {
  const prefix = line.trim().split(/\s{2,}/)[0];
  for (const part of prefix.split(/[|\s]+/)) {
    const command = part.replace(/[\[\]<>].*$/, '');
    if (/^[a-z][a-z-]*$/i.test(command)) commands.add(command);
  }
}

test('backticked hauptling commands in src and bin use commands and flags from USAGE', () => {
  const failures = [];
  for (const file of [...files('src'), ...files('bin')]) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const match of text.matchAll(/`(hauptling\s+[^`\n]+)`/g)) {
      if (match[1].includes('${') || /<cmd>|\.\.\./.test(match[1])) continue;
      const snippet = match[1].replace(/\\/g, '').trim().replace(/^hauptling\s+/, '');
      const words = snippet.split(/\s+/);
      const commandWords = [];
      for (const word of words) {
        if (word.startsWith('--') || /^[<"'${]/.test(word) || /^[A-Z][A-Z0-9_-]*$/.test(word) || word.includes('…')) break;
        if (/^[a-z][a-z-]*$/i.test(word)) commandWords.push(word);
      }
      const badFlags = words.filter((word) => /^--[a-z][a-z0-9-]*$/.test(word) && !flags.has(word));
      const missing = commandWords.filter((word) => !commands.has(word));
      if (!commandWords.length || missing.length || badFlags.length) {
        const line = text.slice(0, match.index).split('\n').length;
        failures.push(`${file}:${line}: ${snippet} (${missing.length ? `unknown command word(s): ${missing.join(', ')}` : ''}${badFlags.length ? ` bad flag(s): ${badFlags.join(', ')}` : ''})`);
      }
    }
  }
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('usage explains the values taken by recovery command arguments', () => {
  assert.match(usage, /--brief: file path/);
  assert.match(usage, /--difficulty: easy, normal or hard/);
  assert.match(usage, /retry only a killed or failed task/);
  assert.match(usage, /AGENT is an agent id/);
});
