// WebSocket compression (permessage-deflate) in cloud.js: opt-in, bounded, lossless. No browser needed.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { DEFLATE_DEFAULTS, deflateOptions, startCloudServer } from '../src/cloud.js';

const open = [];
after(async () => {
  for (const x of open) {
    x.ws?.terminate();
    await x.server.close();
  }
});

const hello = JSON.stringify({ method: 'handshake', project_id: '1', user: 'u' }) + '\n';
const digits = (n, seed = 1) => {
  // frame-like digit string: runs of similar numbers, compresses like a real payload
  let s = '';
  let v = seed;
  while (s.length < n) {
    v = (v * 1103515245 + 12345) & 0x7fffffff;
    s += String(10000000 + (v % 40)).padStart(8, '0') + String(v % 7).padStart(4, '0') + '0001000200030004';
  }
  return s.slice(0, n);
};

async function setup(perMessageDeflate, clientDeflate = true) {
  const conns = [];
  const server = await startCloudServer({ port: 0, perMessageDeflate, onConnection: (c) => conns.push(c) });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, { perMessageDeflate: clientDeflate });
  await once(ws, 'open');
  ws.send(hello);
  while (!conns[0]?.ready) await new Promise((r) => setTimeout(r, 5));
  open.push({ server, ws });
  return { server, ws, conn: conns[0], conns };
}

test('deflateOptions: false stays off, true gives the safe defaults, objects override them', () => {
  assert.equal(deflateOptions(false), false);
  assert.equal(deflateOptions(undefined), false);
  const d = deflateOptions(true);
  assert.deepEqual(d, DEFLATE_DEFAULTS);
  assert.notEqual(d.zlibDeflateOptions, DEFLATE_DEFAULTS.zlibDeflateOptions); // a copy: ws must not share one object between servers
  assert.equal(d.threshold, 1024);
  assert.equal(d.zlibDeflateOptions.level, 1);
  assert.equal(d.serverNoContextTakeover, true);
  assert.ok(d.concurrencyLimit >= 1 && d.concurrencyLimit <= 4);
  const o = deflateOptions({ zlibDeflateOptions: { level: 3 }, serverNoContextTakeover: false });
  assert.equal(o.zlibDeflateOptions.level, 3);
  assert.equal(o.serverNoContextTakeover, false);
  assert.equal(o.threshold, 1024);
});

test('default: compression is not negotiated', async () => {
  const { server, ws } = await setup(false);
  assert.equal(ws.extensions, '');
  ws.close();
  await server.close();
});

test('compression on: negotiated with no context takeover, big messages arrive intact and much smaller on the wire', async () => {
  const { server, ws, conn } = await setup(true);
  assert.equal(ws.extensions, 'permessage-deflate');
  assert.equal(ws._extensions['permessage-deflate'].params.server_no_context_takeover, true);
  const got = [];
  ws.on('message', (d) => got.push(d.toString()));
  const before = ws._socket.bytesRead;
  const payload = digits(300_000);
  conn.send([['☁ f0', payload], ['☁ seq', 1]]);
  conn.send([['☁ f0', digits(300_000, 5)], ['☁ seq', 2]]);
  while (got.length < 2) await new Promise((r) => setTimeout(r, 5));
  const wire = ws._socket.bytesRead - before;
  assert.equal(JSON.parse(got[0].split('\n')[0]).value, payload, 'lossless');
  assert.equal(JSON.parse(got[1].split('\n')[1]).value, '2');
  assert.ok(wire < 600_000 / 4, `wire ${wire} bytes for 600000 characters`);
  ws.close();
  await server.close();
});

test('compression on: small messages are not compressed (threshold) but still arrive', async () => {
  const { server, ws, conn } = await setup(true);
  const got = [];
  ws.on('message', (d) => got.push(d.toString()));
  const before = ws._socket.bytesRead;
  conn.send([['☁ f0', '0'.repeat(300)], ['☁ seq', 1]]);
  while (!got.length) await new Promise((r) => setTimeout(r, 5));
  assert.ok(ws._socket.bytesRead - before > got[0].length, 'sent as is (compression would have made it tiny)');
  ws.close();
  await server.close();
});

test('compression on: a client that does not offer it still works', async () => {
  const { server, ws, conn } = await setup(true, false);
  assert.equal(ws.extensions, '');
  const got = [];
  ws.on('message', (d) => got.push(d.toString()));
  conn.send([['☁ f0', digits(50_000)], ['☁ seq', 1]]);
  while (!got.length) await new Promise((r) => setTimeout(r, 5));
  assert.equal(JSON.parse(got[0].split('\n')[0]).value.length, 50_000);
  ws.close();
  await server.close();
});

test('compression on: many connections sending big frames at once (concurrency limit) all arrive, in order', async () => {
  const conns = [];
  const server = await startCloudServer({ port: 0, perMessageDeflate: { concurrencyLimit: 2 }, onConnection: (c) => conns.push(c) });
  open.push({ server });
  const N = 12;
  const clients = [];
  for (let i = 0; i < N; i++) {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, { perMessageDeflate: true });
    const got = [];
    ws.on('message', (d) => got.push(JSON.parse(d.toString().split('\n')[0]).value));
    await once(ws, 'open');
    ws.send(hello);
    clients.push({ ws, got });
  }
  while (conns.length < N || !conns.every((c) => c.ready)) await new Promise((r) => setTimeout(r, 5));
  const sent = conns.map((c, i) => Array.from({ length: 5 }, (_, k) => digits(200_000, i * 10 + k + 1)));
  conns.forEach((c, i) => sent[i].forEach((p, k) => c.send([['☁ f0', p], ['☁ seq', k]])));
  const t0 = Date.now();
  while (clients.some((c) => c.got.length < 5)) {
    if (Date.now() - t0 > 15_000) assert.fail('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
  clients.forEach((c, i) => assert.deepEqual(c.got, sent[i]));
  clients.forEach((c) => c.ws.close());
  await server.close();
});

test('compression on: a compressed message that inflates beyond maxPayload is refused (no decompression bomb)', async () => {
  const { server, ws, conn } = await setup(true);
  conn.on('error', () => {});
  const closed = once(ws, 'close');
  ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: '0'.repeat(5 << 20) }) + '\n', { compress: true });
  const [code] = await closed;
  assert.equal(code, 1009); // message too big
  await server.close();
});
