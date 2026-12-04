// JUnit XML parser (src/junit.mjs: parseJunit): loc normalisation from stack traces.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detect, fill } from '../src/detect.mjs';
import { parseJunit } from '../src/junit.mjs';

test('parseJunit: testcase with file attribute keeps it as-is', () => {
  const xml = `<testsuite><testcase classname="foo" name="bar" file="test/foo.test.mjs:42"><failure message="boom">stack</failure></testcase></testsuite>`;
  const r = parseJunit(xml);
  assert.equal(r.failed, 1);
  assert.equal(r.failures[0].loc, 'test/foo.test.mjs:42');
});

test('parseJunit: normalises file:// and /work/ prefix from regex fallback', () => {
  // The exact bug case: stack frame `(file:///work/test/review-briefs.test.mjs:231:5`
  const xml = `<testsuite><testcase classname="foo" name="bar"><failure message="boom">(file:///work/test/review-briefs.test.mjs:231:5)</failure></testcase></testsuite>`;
  const r = parseJunit(xml);
  assert.equal(r.failed, 1);
  assert.equal(r.failures[0].loc, 'test/review-briefs.test.mjs:231:5');
});

test('parseJunit: strips leading punctuation like ( from regex fallback', () => {
  const xml = `<testsuite><testcase classname="foo" name="bar"><failure message="x">(test/foo.test.mjs:10:3)</failure></testcase></testsuite>`;
  const r = parseJunit(xml);
  assert.equal(r.failed, 1);
  assert.equal(r.failures[0].loc, 'test/foo.test.mjs:10:3');
});

test('parseJunit: strips trailing punctuation ) from regex fallback', () => {
  const xml = `<testsuite><testcase classname="foo" name="bar"><failure>foo (test/foo.test.mjs:10:3) bar</failure></testcase></testsuite>`;
  const r = parseJunit(xml);
  assert.equal(r.failed, 1);
  assert.equal(r.failures[0].loc, 'test/foo.test.mjs:10:3');
});

test('parseJunit: prefers test file over node:internal frame', () => {
  const xml = `<testsuite><testcase classname="foo" name="bar"><failure>node:internal/process/task_queues:99:5
    at test/foo.test.mjs:42:7</failure></testcase></testsuite>`;
  const r = parseJunit(xml);
  assert.equal(r.failed, 1);
  assert.equal(r.failures[0].loc, 'test/foo.test.mjs:42:7');
});

test('parseJunit: prefers test file over node:internal with file:// prefix', () => {
  const xml = `<testsuite><testcase classname="foo" name="bar"><failure>at node:internal/foo:1
   at file:///work/test/bar.test.mjs:55:2</failure></testcase></testsuite>`;
  const r = parseJunit(xml);
  assert.equal(r.failed, 1);
  assert.equal(r.failures[0].loc, 'test/bar.test.mjs:55:2');
});

test('parseJunit: falls back to the only available frame when no test file', () => {
  const xml = `<testsuite><testcase classname="foo" name="bar"><failure>node:internal/foo:123</failure></testcase></testsuite>`;
  const r = parseJunit(xml);
  assert.equal(r.failed, 1);
  // No test file available, so it falls back to the regex match, stripped
  assert.equal(r.failures[0].loc, '');
});

test('parseJunit: picks first test file among multiple frames', () => {
  const xml = `<testsuite><testcase classname="foo" name="bar"><failure>at file:///work/src/utils.mjs:10
   at file:///work/test/foo.test.mjs:5
   at file:///work/src/main.mjs:20</failure></testcase></testsuite>`;
  const r = parseJunit(xml);
  assert.equal(r.failed, 1);
  // Picks the first test file frame
  assert.equal(r.failures[0].loc, 'test/foo.test.mjs:5');
});

test('parseJunit: skips JS identifiers like TestContext from "at TestContext.<anonymous>"', () => {
  const xml = `<testsuite><testcase classname="foo" name="bar"><failure>TestContext.<anonymous> (file:///work/test/x.test.mjs:227:10)
    at Object.<anonymous> (file:///work/test/x.test.mjs:240:3)</failure></testcase></testsuite>`;
  const r = parseJunit(xml);
  assert.equal(r.failed, 1);
  // Skips TestContext (no valid path), picks the first real test file
  assert.equal(r.failures[0].loc, 'test/x.test.mjs:227:10');
});

test('parseJunit: a named test frame takes precedence over a bare application frame', () => {
  const xml = `<testsuite><testcase name="reports a result"><failure>TypeError: github.fileAt is not a function
    at reportInner (file:///work/src/core.mjs:4137:28)
    at file:///work/src/core.mjs:8623:18
    at TestContext.&lt;anonymous&gt; (file:///work/test/broker-uses.test.mjs:626:3)
    at async Test.run (node:internal/test_runner/test:1054:7)</failure></testcase></testsuite>`;
  assert.equal(parseJunit(xml).failures[0].loc, 'test/broker-uses.test.mjs:626:3');
});

test('parseJunit: handles empty/missing failure', () => {
  const xml = `<testsuite><testcase classname="foo" name="bar"><failure message="no text"></failure></testcase></testsuite>`;
  const r = parseJunit(xml);
  assert.equal(r.failed, 1);
  assert.equal(r.failures[0].loc, '');
});

test('parseJunit: counts passed, failed, skipped', () => {
  const xml = `<testsuite>
    <testcase classname="a" name="pass"/>
    <testcase classname="b" name="fail"><failure>boom</failure></testcase>
    <testcase classname="c" name="skip"><skipped/></testcase>
  </testsuite>`;
  const r = parseJunit(xml);
  assert.equal(r.passed, 1);
  assert.equal(r.failed, 1);
  assert.equal(r.skipped, 1);
});

const cleanTestEnv = () => { const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; return env; };

test('parseJunit: real node --test fixture with after-test-end async error names file, test and diagnostic', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-junit-async-'));
  try {
    mkdirSync(join(dir, 'test'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    writeFileSync(join(dir, 'test/async-after-end.test.mjs'), [
      'import { test } from "node:test";',
      'test("quiet events do not end a wait", () => {',
      '  setTimeout(() => { Promise.reject(new Error("database is not open")); }, 10);',
      '});',
    ].join('\n'));
    const junit = join(dir, 'report.xml');
    const argv = fill(detect(dir).test, { junit });
    const res = spawnSync(argv[0], argv.slice(1), { cwd: dir, encoding: 'utf8', env: cleanTestEnv() });
    assert.notEqual(res.status, 0);
    const xml = readFileSync(junit, 'utf8');
    const r = parseJunit(xml, { log: (res.stdout || '') + (res.stderr || '') });
    assert.equal(r.failed, 1);
    const f = r.failures[0];
    assert.match(f.loc, /^test\/async-after-end\.test\.mjs:2:\d+$/);
    assert.equal(f.test_id, 'quiet events do not end a wait');
    assert.match(f.message, /generated asynchronous activity after the test ended/);
    assert.match(f.message, /database is not open/);
    assert.match(f.excerpt, /generated asynchronous activity after the test ended/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseJunit: real node --test fixture with top-level throw extracts file and error from spec log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-junit-crash-'));
  try {
    mkdirSync(join(dir, 'test'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    writeFileSync(join(dir, 'test/top-crash.test.mjs'), 'throw new Error("top-level boom");\n');
    const junit = join(dir, 'report.xml');
    const argv = fill(detect(dir).test, { junit });
    const res = spawnSync(argv[0], argv.slice(1), { cwd: dir, encoding: 'utf8', env: cleanTestEnv() });
    assert.notEqual(res.status, 0);
    const xml = readFileSync(junit, 'utf8');
    const r = parseJunit(xml, { log: (res.stdout || '') + (res.stderr || '') });
    assert.equal(r.failed, 1);
    const f = r.failures[0];
    assert.equal(f.loc, 'test/top-crash.test.mjs');
    assert.match(f.message, /Error: top-level boom/);
    assert.match(f.excerpt, /top-level boom/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseJunit: matches diagnostic comment when testcase name is empty and correlates interleaved files', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <!-- Error: Test "alpha async" at test/alpha.test.mjs:12:1 generated asynchronous activity after the test ended. This activity created the error "Error: alpha boom" and would have caused the test to fail, but instead triggered an unhandledRejection event. -->
  <!-- Error: Test "beta async" at test/beta.test.mjs:25:1 generated asynchronous activity after the test ended. This activity created the error "Error: beta boom" and would have caused the test to fail, but instead triggered an uncaughtException event. -->
  <testcase name="test/beta.test.mjs" classname="test" failure="test failed">
    <failure type="testCodeFailure" message="test failed">[Error: test failed]</failure>
  </testcase>
  <testcase name="" classname="">
    <failure type="testCodeFailure" message="test failed">[Error: test failed]</failure>
  </testcase>
</testsuites>`;
  const r = parseJunit(xml);
  assert.equal(r.failed, 2);
  assert.equal(r.failures[0].test_id, 'beta async');
  assert.equal(r.failures[0].loc, 'test/beta.test.mjs:25:1');
  assert.match(r.failures[0].message, /beta boom/);
  assert.equal(r.failures[1].test_id, 'alpha async');
  assert.equal(r.failures[1].loc, 'test/alpha.test.mjs:12:1');
  assert.match(r.failures[1].message, /alpha boom/);
});
