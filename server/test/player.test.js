import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { createPlayerHandler, renderPlayer, renderBench, CLOUD_EXPRESSION } from '../src/player.js';

const PAGE = '<script>new WebSocketProvider("ws://__CLOUD_HOST__", "1")</script>';

test('renderPlayer swaps the placeholder for an expression based on location', () => {
  const out = renderPlayer(PAGE);
  assert.ok(out.includes(CLOUD_EXPRESSION));
  assert.ok(!out.includes('__CLOUD_HOST__'));
  assert.ok(out.includes('location.host') && out.includes('"wss://"'));
});

test('renderPlayer refuses a page that was packaged for a fixed host', () => {
  assert.throws(() => renderPlayer('<script>"ws://127.0.0.1:9080"</script>'), /__CLOUD_HOST__/);
});

test('one port serves the player over HTTP and the cloud protocol over WebSocket', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-test-'));
  const file = path.join(dir, 'browser.html');
  fs.writeFileSync(file, PAGE);
  const conns = [];
  const server = await startCloudServer({ port: 0, httpHandler: createPlayerHandler(file), onConnection: (c) => conns.push(c) });
  const base = `http://127.0.0.1:${server.port}`;

  const ok = await fetch(`${base}/`);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-type'), /text\/html/);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.ok((await ok.text()).includes('location.host'));

  assert.equal((await fetch(`${base}/index.html`)).status, 200);
  assert.equal((await fetch(`${base}/secret`)).status, 404);
  assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 404);

  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  await once(ws, 'open');
  ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 'u' }) + '\n');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(conns[0].ready, true);
  ws.close();

  fs.unlinkSync(file);
  const missing = await fetch(`${base}/`);
  assert.equal(missing.status, 503);
  assert.match(await missing.text(), /run-local/);
  await server.close();
});

test('without a handler, plain HTTP gets a clear 426 instead of hanging', async () => {
  const server = await startCloudServer({ port: 0 });
  const res = await fetch(`http://127.0.0.1:${server.port}/`);
  assert.equal(res.status, 426);
  await server.close();
});

// The packaged benchmark has no cloud placeholder (it never opens a WebSocket) and, like every TurboWarp page, mentions
// "</body>" inside its JavaScript strings before the real closing tag.
const BENCH_PAGE = '<html><body><script>const t = "<div></body></div>";</script></body></html>\n';

test('renderBench injects the progress/copy script before the LAST </body> and needs no cloud placeholder', () => {
  const out = renderBench(BENCH_PAGE);
  assert.ok(out.startsWith('<html><body><script>const t = "<div></body></div>";</script>'));
  assert.ok(out.endsWith('</body></html>\n'));
  assert.ok(out.includes('bench_status') && out.includes('bench_report') && out.includes('Copy results'));
  assert.equal(out.split('</body>').length, 3, 'one extra script, no extra </body>');
  assert.ok(!out.includes('$&'), 'replace patterns are not interpreted');
  assert.throws(() => renderBench('<html>no end</html>'), /<\/body>/);
});

test('GET /bench serves the benchmark page next to the player, without a WebSocket', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-test-'));
  const player = path.join(dir, 'browser.html');
  const bench = path.join(dir, 'bench.html');
  fs.writeFileSync(player, PAGE);
  fs.writeFileSync(bench, BENCH_PAGE);
  const server = await startCloudServer({ port: 0, httpHandler: createPlayerHandler(player, bench) });
  const base = `http://127.0.0.1:${server.port}`;

  for (const p of ['/bench', '/bench/', '/bench.html', '/bench?x=1']) {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 200, p);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.text();
    assert.ok(body.includes('bench_report') && body.includes('const t = "<div></body></div>"'), p);
  }
  const head = await fetch(`${base}/bench`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await fetch(`${base}/bench`, { method: 'POST' })).status, 404);
  assert.equal((await fetch(`${base}/bench/secret`)).status, 404);

  // GET / is unchanged: still the player, still rewired to location.host, and without the benchmark script
  const root = await (await fetch(`${base}/`)).text();
  assert.ok(root.includes('location.host') && !root.includes('bench_report'));

  // a missing benchmark file is a 503 that says how to build it; the player keeps working
  fs.unlinkSync(bench);
  const missing = await fetch(`${base}/bench`);
  assert.equal(missing.status, 503);
  assert.match(await missing.text(), /benchmark page not available[\s\S]*run-local/);
  assert.equal((await fetch(`${base}/`)).status, 200);

  // a page that was packaged without --cloud ws://__CLOUD_HOST__ must not break the benchmark route, only the player route
  fs.writeFileSync(bench, BENCH_PAGE);
  fs.writeFileSync(player, '<html></html>');
  assert.equal((await fetch(`${base}/bench`)).status, 200);
  assert.equal((await fetch(`${base}/`)).status, 503);
  await server.close();
});

test('without a benchmark file configured, /bench is a plain 404', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-test-'));
  const player = path.join(dir, 'browser.html');
  fs.writeFileSync(player, PAGE);
  const server = await startCloudServer({ port: 0, httpHandler: createPlayerHandler(player) });
  assert.equal((await fetch(`http://127.0.0.1:${server.port}/bench`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${server.port}/`)).status, 200);
  await server.close();
});

test('a malformed request target is a 400 and does not take the server down', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-test-'));
  const file = path.join(dir, 'browser.html');
  fs.writeFileSync(file, PAGE);
  const server = await startCloudServer({ port: 0, httpHandler: createPlayerHandler(file) });
  const reply = await new Promise((resolve, reject) => {
    const socket = net.connect(server.port, '127.0.0.1', () => {
      socket.write('GET http://[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (d) => (data += d));
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
  assert.match(reply, /^HTTP\/1\.1 400 /);
  assert.equal((await fetch(`http://127.0.0.1:${server.port}/`)).status, 200, 'the server is still alive');
  fs.unlinkSync(file);
  await server.close();
});

test('an http handler that throws returns 500 and the server stays up', async () => {
  const server = await startCloudServer({
    port: 0,
    httpHandler() {
      throw new Error('handler bug');
    },
  });
  for (let i = 0; i < 2; i++) {
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    assert.equal(res.status, 500);
    assert.match(await res.text(), /internal error/);
  }
  await server.close();
});
