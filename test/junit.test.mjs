// JUnit XML parser (src/junit.mjs: parseJunit): loc normalisation from stack traces.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
