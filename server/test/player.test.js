import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { createPlayerHandler, renderPlayer, CLOUD_EXPRESSION } from '../src/player.js';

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
