import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadModels } from '../src/models.mjs';

test('loadModels reads an unchanged override once and reloads it after its mtime changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-model-cache-'));
  const file = join(dir, 'models.json');
  writeFileSync(file, JSON.stringify({ prefer: 'cheap' }));
  let reads = 0;
  const io = { readFileSync(path, encoding) { if (path === file) reads++; return readFileSync(path, encoding); }, statSync };
  try {
    assert.equal(loadModels(file, join(dir, 'secrets.json'), io).prefer, 'cheap');
    assert.equal(loadModels(file, join(dir, 'secrets.json'), io).prefer, 'cheap');
    assert.equal(reads, 1);
    writeFileSync(file, JSON.stringify({ prefer: 'best' }));
    const stamp = new Date(statSync(file).mtimeMs + 2000);
    utimesSync(file, stamp, stamp);
    assert.equal(loadModels(file, join(dir, 'secrets.json'), io).prefer, 'best');
    assert.equal(reads, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
