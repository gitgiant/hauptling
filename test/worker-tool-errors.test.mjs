import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePi, transcriptMetrics } from '../src/improve.mjs';
import { piFiles } from '../src/vendors.mjs';

const dockerfile = readFileSync(new URL('../docker/worker.Dockerfile', import.meta.url), 'utf8');

test('the worker image has ripgrep and fd (grep and find tools), no editor prompt, and no proxy notice', () => {
  assert.match(dockerfile, /ripgrep fd-find/);
  assert.match(dockerfile, /ln -sf \/usr\/bin\/fdfind \/usr\/local\/bin\/fd/);
  assert.match(dockerfile, /GIT_EDITOR=true/);
  assert.match(dockerfile, /NODE_OPTIONS=--disable-warning=UNDICI-EHPA/);
});

test('the pi prompt tells a worker that the broker pushes, so it neither pushes nor fetches', () => {
  const f = piFiles({ HAUPTLING_LOCAL: JSON.stringify({ endpoint: 'e', models: [{ id: 'm' }] }), HAUPTLING_BROKER: 'http://b' });
  assert.match(f['APPEND_SYSTEM.md'], /never push or fetch/);
});

const line = (o) => JSON.stringify(o);
test('pi: a shell command that exits 1 with no output (grep no match) is not an error; other failures still are', () => {
  const text = [
    line({ type: 'session', id: 's1', cwd: '/work' }),
    line({ type: 'message', id: 'a1', message: { role: 'assistant', content: [
      { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'grep -n nope a.txt' } },
      { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'npm test' } },
      { type: 'toolCall', id: 'c3', name: 'grep', arguments: { pattern: 'x' } },
    ] } }),
    line({ type: 'message', id: 'r1', message: { role: 'toolResult', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: '(no output)\n\nCommand exited with code 1' }] } }),
    line({ type: 'message', id: 'r2', message: { role: 'toolResult', toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'not ok\n\nCommand exited with code 1' }] } }),
    line({ type: 'message', id: 'r3', message: { role: 'toolResult', toolCallId: 'c3', isError: true, content: [{ type: 'text', text: 'ripgrep (rg) / fd is not available' }] } }),
  ].join('\n');
  const t = parsePi(text);
  assert.deepEqual(t.tools.map(c => [c.name, c.error]), [['bash', false], ['bash', true], ['grep', true]]);
  const m = transcriptMetrics(t);
  assert.equal(m.tool_errors, 2);
  assert.deepEqual(m.tools, { shell: { calls: 2, errors: 1 }, search: { calls: 1, errors: 1 } });
});
