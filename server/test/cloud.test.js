import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';

async function setup() {
  const conns = [];
  const server = await startCloudServer({ port: 0, onConnection: (c) => conns.push(c) });
  const url = `ws://127.0.0.1:${server.port}`;
  return { server, conns, url };
}

const hello = JSON.stringify({ method: 'handshake', project_id: '123', user: 'tester' }) + '\n';

test('handshake then set is delivered to the connection', async () => {
  const { server, conns, url } = await setup();
  const ws = new WebSocket(url);
  await once(ws, 'open');
  ws.send(hello);
  // connection object exists once the socket is open
  await new Promise((r) => setTimeout(r, 20));
  const conn = conns[0];
  assert.equal(conn.ready, true);
  assert.equal(conn.projectId, '123');
  assert.equal(conn.user, 'tester');

  const got = once(conn, 'set');
  ws.send(JSON.stringify({ method: 'set', name: '☁ up', value: 5 }) + '\n');
  const [name, value] = await got;
  assert.equal(name, '☁ up');
  assert.equal(value, '5'); // numbers are normalised to strings
  ws.close();
  await server.close();
});

test('server batches updates into ONE frame, newline separated, values as strings', async () => {
  const { server, conns, url } = await setup();
  const ws = new WebSocket(url);
  await once(ws, 'open');
  ws.send(hello);
  await new Promise((r) => setTimeout(r, 20));
  const frames = [];
  ws.on('message', (d) => frames.push(d.toString()));

  conns[0].send([
    ['☁ f0', '0012003400'],
    ['☁ seq', 7],
  ]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(frames.length, 1);
  const lines = frames[0].split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines, [
    { method: 'set', name: '☁ f0', value: '0012003400' }, // leading zeros preserved
    { method: 'set', name: '☁ seq', value: '7' },
  ]);
  ws.close();
  await server.close();
});

test('protocol violations close the connection with 4000', async () => {
  const cases = [
    ['not json', 'nope\n'],
    ['set before handshake', JSON.stringify({ method: 'set', name: 'x', value: 1 }) + '\n'],
    ['unknown method', hello + JSON.stringify({ method: 'explode' }) + '\n'],
    ['empty variable name', hello + JSON.stringify({ method: 'set', name: '', value: 1 }) + '\n'],
    ['duplicate handshake', hello + hello],
  ];
  for (const [label, payload] of cases) {
    const { server, url } = await setup();
    const ws = new WebSocket(url);
    await once(ws, 'open');
    ws.send(payload);
    const [code] = await once(ws, 'close');
    assert.equal(code, 4000, label);
    await server.close();
  }
});

test('an invalid value is ignored, not fatal', async () => {
  const { server, conns, url } = await setup();
  const ws = new WebSocket(url);
  await once(ws, 'open');
  ws.send(hello + JSON.stringify({ method: 'set', name: '☁ a' }) + '\n');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(conns[0].vars.has('☁ a'), false);
  ws.close();
  await server.close();
});

test('each connection has independent state', async () => {
  const { server, conns, url } = await setup();
  const a = new WebSocket(url);
  const b = new WebSocket(url);
  await Promise.all([once(a, 'open'), once(b, 'open')]);
  a.send(hello);
  b.send(hello);
  await new Promise((r) => setTimeout(r, 30));
  const got = [];
  b.on('message', (d) => got.push(d.toString()));
  a.send(JSON.stringify({ method: 'set', name: '☁ x', value: '1' }) + '\n');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(got.length, 0, 'b must not see a\'s variables');
  assert.equal(conns[0].vars.get('☁ x'), '1');
  assert.equal(conns[1].vars.has('☁ x'), false);
  a.close();
  b.close();
  await server.close();
});
