import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { tmpdir } from 'node:os';

const WEB = join(process.cwd(), 'web/dashboard');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

// Simulate what dash-preview.mjs does for the index.html response
function previewHandler(req, res) {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/' || p.startsWith('/web/')) {
    const f = normalize(join(WEB, p === '/' ? 'index.html' : p.slice(5)));
    if (!f.startsWith(WEB)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[f.slice(f.lastIndexOf('.'))] || 'application/octet-stream' });
    if (p === '/') {
      // Inline snapshot like dash-preview does
      const snapshot = JSON.stringify({
        agents: [{ id: 'test-agent', vendor: 'claude', title: 'Test task', state: 'working' }],
        delegators: [],
        blocked: 0,
        gpu: { available: true, paused: false, freeMB: 6210 },
      });
      const stub = `<script>window.__DASH_INITIAL_BOARD__ = ${snapshot}; window.__DASH_RENDERED = true;</script>`;
      return res.end(readFileSync(f, 'utf8').replace('<head>', `<head>\n${stub}`));
    }
    return res.end(readFileSync(f));
  }
  if (p === '/dash/board') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ agents: [{ id: 'test-agent', vendor: 'claude', title: 'Test task', state: 'working' }] }));
    return true;
  }
  res.writeHead(404); res.end();
}

describe('dash-preview inline snapshot', () => {
  it('injects __DASH_INITIAL_BOARD__ into the HTML before app.js', async () => {
    return new Promise((resolve, reject) => {
      const server = createServer(previewHandler);
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        fetch(`http://127.0.0.1:${port}/`)
          .then(r => r.text())
          .then(html => {
            server.close();
            // The inline board data must appear before the app.js script tag
            const inlineIdx = html.indexOf('__DASH_INITIAL_BOARD__');
            const appJsIdx = html.indexOf('/web/app.js');
            assert.ok(inlineIdx >= 0, 'HTML must contain __DASH_INITIAL_BOARD__');
            assert.ok(appJsIdx >= 0, 'HTML must contain app.js script tag');
            assert.ok(inlineIdx < appJsIdx,
              '__DASH_INITIAL_BOARD__ must appear before /web/app.js so it loads first');
            // Must contain the snapshot data (agents array)
            assert.ok(html.includes('test-agent'), 'Snapshot must contain agent data');
            assert.ok(html.includes('Test task'), 'Snapshot must contain task data');
            resolve();
          })
          .catch(reject);
      });
    });
  });

  it('/dash/board returns the snapshot as JSON', async () => {
    return new Promise((resolve, reject) => {
      const server = createServer(previewHandler);
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        fetch(`http://127.0.0.1:${port}/dash/board`)
          .then(r => r.json())
          .then(data => {
            server.close();
            assert.ok(data.agents, 'Response must have agents');
            assert.strictEqual(data.agents.length, 1, 'Must have 1 test agent');
            assert.strictEqual(data.agents[0].id, 'test-agent');
            resolve();
          })
          .catch(reject);
      });
    });
  });
});
