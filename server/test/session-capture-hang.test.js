// A CDP Page.captureScreenshot issued while the page is reloading can lose its reply and NEVER settle (observed on 4 of 20
// reload+screenshot pairs with the bundled Chromium). BrowserSession.screenshot() has to give up and use another path, or
// LiveSession's capture would wait forever and the project would keep showing the old picture (docs/latency-findings.md).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { BrowserSession, getBrowser, closeBrowser } from '../src/session.js';

let server;
let launchError = null;
before(async () => {
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><div id=t></div><script>let n=0;setInterval(()=>{t.textContent="tick "+(++n)},50)</script>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await getBrowser();
  } catch (err) {
    launchError = err;
  }
});
after(async () => {
  await closeBrowser();
  server.close();
});

test('screenshot() returns even when the page reloads at the same moment', async (t) => {
  if (launchError) return t.skip(`Chromium cannot launch: ${String(launchError.message).split('\n')[0]}`);
  const s = new BrowserSession({ allowPrivateNetworks: true, pollMs: 0 });
  t.after(() => s.close());
  await s.start({ W: 320, H: 240 });
  await s.navigate(`http://127.0.0.1:${server.address().port}/`);
  const slowest = { ms: 0 };
  for (let i = 0; i < 20; i++) {
    const nav = s.reload();
    await new Promise((r) => setTimeout(r, [0, 20, 80, 200][i % 4]));
    const t0 = Date.now();
    const shot = await Promise.race([s.screenshot(), new Promise((r) => setTimeout(() => r('HUNG'), 8000))]);
    assert.notEqual(shot, 'HUNG', `screenshot ${i} never returned (lost CDP reply)`);
    assert.equal(shot.W, 320);
    slowest.ms = Math.max(slowest.ms, Date.now() - t0);
    await nav;
  }
  assert.ok(slowest.ms < 7000, `slowest screenshot took ${slowest.ms} ms`);
});
