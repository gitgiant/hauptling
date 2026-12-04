import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

test('host status lines: installed idempotently; the previous command is chained with the same stdin', (t) => {
  const h = mkdtempSync(join(tmpdir(), 'hl-home-'));
  t.after(() => rmSync(h, { recursive: true, force: true }));
  const echo = join(h, 'echo-stdin.mjs');
  const command = `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(echo)}`;
  const source = `
    import assert from 'node:assert/strict';
    import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { installStatusLines, chained } from ${JSON.stringify(new URL('../src/hoststatus.mjs', import.meta.url).href)};
    const h = process.env.TEST_HOME;
    mkdirSync(join(h, '.claude'), { recursive: true });
    writeFileSync(${JSON.stringify(echo)}, "process.stdin.pipe(process.stdout);\\n");
    writeFileSync(join(h, '.claude', 'settings.json'), JSON.stringify({ model: 'x', statusLine: { type: 'command', command: ${JSON.stringify(command)} } }));
    const statePath = join(h, '.hauptling', 'statusline-prev.json');
    installStatusLines(h, statePath);
    installStatusLines(h, statePath);
    const s = JSON.parse(readFileSync(join(h, '.claude', 'settings.json'), 'utf8'));
    assert.equal(s.statusLine.command, 'hauptling usage claude --host');
    assert.equal(s.model, 'x');
    assert.equal(chained('claude', 'hello', statePath), 'hello', 'the user\\'s own line still shows');
    assert.equal(chained('agy', '{}', statePath), null, 'agy not installed on this host: nothing chained');
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8', env: { ...process.env, TEST_HOME: h, HAUPTLING_HOME: join(h, '.hauptling') },
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});
