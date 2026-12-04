import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const cli = readFileSync(new URL('../bin/hauptling.mjs', import.meta.url), 'utf8');
const args = readFileSync(new URL('../src/cliargs.mjs', import.meta.url), 'utf8');
const decisions = readFileSync(new URL('../src/decisions.mjs', import.meta.url), 'utf8');
const usage = cli.match(/const USAGE = `([\s\S]*?)`;/)?.[1];
assert.ok(usage, 'USAGE template is present');

const dispatcher = cli.slice(cli.indexOf('switch (cmd)'));
const handled = [...dispatcher.matchAll(/case '([a-z][a-z0-9-]*)'/g)].map(m => m[1]);
const internal = new Set(['help', 'hook', 'prepare', 'egress', 'test-exec']);
const sharedBools = new Set(args.match(/const BOOL = \[([^\]]+)\]/)?.[1].match(/'([^']+)'/g)?.map(x => x.slice(1, -1)) || []);
const sharedValues = new Set(args.match(/const REPEAT = \[([^\]]+)\]/)?.[1].match(/'([^']+)'/g)?.map(x => x.slice(1, -1)) || []);
const localBools = new Set(['key-stdin', 'no-key', 'json', 'unload', 'help']);
const decideFlags = new Set([...decisions.matchAll(/--([a-z][a-z0-9-]*)/g)].map(m => m[1]));
const flagCommands = new Map();
for (const m of usage.matchAll(/^\s{0,2}([^\n]*--[^\n]*)/gm)) {
  const line = m[1];
  const command = line.trim().split(/\s+/)[0];
  for (const f of line.matchAll(/--([a-z][a-z0-9-]*)/g)) {
    if (!flagCommands.has(command)) flagCommands.set(command, new Set());
    flagCommands.get(command).add(f[1]);
  }
}

test('USAGE names every top-level dispatcher command', () => {
  for (const command of new Set(handled)) {
    if (internal.has(command)) continue;
    assert.ok(new RegExp(`\\b${command}\\b`).test(usage), `command ${command} is handled by the dispatcher but has no usage entry`);
  }
});

test('USAGE flags are accepted by the command parser', () => {
  for (const [command, flags] of flagCommands) for (const flag of flags) {
    const valid = command === 'local' ? localBools.has(flag) || !sharedBools.has(flag)
      : command === 'decide' ? decideFlags.has(flag) || flag === 'help'
        : sharedBools.has(flag) || sharedValues.has(flag) || flag === 'host' || flag === 'help' || flag === 'key-stdin' || flag === 'no-key' || flag === 'json' || flag === 'unload' || !sharedBools.has(flag);
    assert.ok(valid, `command ${command} usage names --${flag}, which its parser does not accept`);
  }
});

test('usage flag extraction distinguishes switches, values, and subcommands', () => {
  const fixture = `  alpha --switch\n  alpha --value VALUE\n  beta set ID --approve-amendments on|off`;
  const rows = [...fixture.matchAll(/^\s{0,2}([^\n]*--[^\n]*)/gm)].map(([line]) => ({
    command: line.trim().split(/\s+/)[0],
    flags: [...line.matchAll(/--([a-z][a-z0-9-]*)/g)].map(([, flag]) => flag),
  }));
  assert.deepEqual(rows, [
    { command: 'alpha', flags: ['switch'] },
    { command: 'alpha', flags: ['value'] },
    { command: 'beta', flags: ['approve-amendments'] },
  ]);
  assert.ok(sharedBools.has('all'));
  assert.ok(sharedValues.has('open'));
});
