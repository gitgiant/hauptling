import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const skillDirectory = new URL('../skills/delegator/', import.meta.url);
const core = readFileSync(new URL('SKILL.md', skillDirectory));

test('delegator skill core fits the 8192-byte budget', () => {
  assert.ok(core.length <= 8192, `SKILL.md is ${core.length} bytes`);
});

test('delegator skill names every Markdown reference and each one exists', () => {
  const namedReferences = new Set(core.toString('utf8').match(/\b[\w./-]+\.md\b/g) ?? []);
  namedReferences.delete('SKILL.md');
  const referenceFiles = readdirSync(skillDirectory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'SKILL.md')
    .map(entry => entry.name);
  assert.deepEqual(namedReferences, new Set(referenceFiles));
});
