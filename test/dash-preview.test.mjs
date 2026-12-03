import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { createPreviewServer, route, FAKE } from '../scripts/dash-preview.mjs';

// The real preview server and the real route table (no copies).
describe('dash-preview', () => {
  let server, base;
  before(() => new Promise(done => {
    server = createPreviewServer();
    server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
  }));
  after(() => new Promise(done => server.close(done)));

  it('serves the page with the fake-data stub before app.js, using the same route code', async () => {
    const html = await (await fetch(`${base}/`)).text();
    const stub = html.indexOf('window.fetch = async');
    assert.ok(stub > 0, 'page has the fetch stub');
    assert.ok(html.includes(route.toString()), 'stub injects route() from the module');
    assert.ok(stub < html.indexOf('/web/app.js'), 'stub loads before app.js');
    assert.strictEqual((await fetch(`${base}/web/app.js`)).status, 200);
  });

  const views = [
    ['board', '/dash/board', d => d.agents.length > 0 && d.gpu?.available === true],
    ['usage', '/dash/usage', d => d.vendors.length > 0 && d.spend.total.agents > 0 && d.messages.kinds.length > 0],
    ['history', '/dash/history', d => d.length > 0 && d.every(a => a.state === 'merged')],
    ['db tables', '/dash/db/tables', d => d.length > 0 && d.every(t => t.rows > 0)],
    ['db table', '/dash/db/table?name=agents', d => d.name === 'agents' && d.rows.length > 0],
    ['agent screen', `/dash/agent/${FAKE.board.agents[0].id}/screen`, d => d.text.length > 0],
  ];
  for (const [name, path, hasData] of views) {
    it(`${name} (${path}) returns data`, () => {
      const data = route(new URL(path, 'http://x'));
      assert.ok(data, 'route answers');
      assert.ok(hasData(data), 'answer carries the fake data');
    });
  }

  it('unknown routes answer null, so the page shows its error path', () => {
    assert.strictEqual(route(new URL('/dash/nope', 'http://x')), null);
  });
});
