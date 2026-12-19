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
    ['non-primitive handshake fields', JSON.stringify({ method: 'handshake', project_id: { toString: 1 }, user: 't' }) + '\n'],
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
  // JSON can carry objects whose own toString is not callable: String(value) used to throw inside the message
  // handler and terminate the process. Such values are invalid cloud values and must simply be ignored.
  ws.send(JSON.stringify({ method: 'set', name: '☁ b', value: { toString: 1 } }) + '\n');
  ws.send(JSON.stringify({ method: 'set', name: '☁ c', value: { nested: true } }) + '\n');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(conns[0].vars.has('☁ a'), false);
  assert.equal(conns[0].vars.has('☁ b'), false);
  assert.equal(conns[0].vars.has('☁ c'), false);
  // the connection still works afterwards
  const got = once(conns[0], 'set');
  ws.send(JSON.stringify({ method: 'set', name: '☁ ok', value: 1 }) + '\n');
  assert.deepEqual(await got, ['☁ ok', '1']);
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

test('a connection records the remote IP from the upgrade request socket (abuse.js audit log)', async () => {
  const { server, conns, url } = await setup();
  const ws = new WebSocket(url);
  await once(ws, 'open');
  ws.send(hello);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(conns[0].remoteIp, '127.0.0.1');
  ws.close();
  await server.close();
});

test('a failing onConnection closes only that socket, not the process', async () => {
  const server = await startCloudServer({
    port: 0,
    onConnection() {
      throw new Error('session initialiser failed');
    },
  });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  await once(ws, 'open');
  const [code] = await once(ws, 'close');
  assert.equal(code, 4000);
  assert.equal((await fetch(`http://127.0.0.1:${server.port}/`)).status, 426);
  await server.close();
});

test('a client that stops responding to pings is terminated so its slot frees up', async () => {
  // Short intervals: this must run in seconds, not real time.
  const conns = [];
  const server = await startCloudServer({
    port: 0,
    pingIntervalMs: 100,
    pingTimeoutMs: 400,
    onConnection: (c) => conns.push(c),
  });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  await once(ws, 'open');
  ws.send(hello);
  await new Promise((r) => setTimeout(r, 60));
  // Simulate a dead client: stop READING the socket. The kernel keeps the TCP connection alive, the ws library can no longer
  // auto-pong, so the server must notice the silence and terminate on its own.
  ws._socket.pause();
  const [what] = await Promise.race([
    once(conns[0], 'close').then(() => ['server closed']),
    new Promise((r) => setTimeout(() => r(['timeout']), 4000)),
  ]);
  assert.equal(what, 'server closed', 'the server must drop a dead connection on its own');
  assert.equal(conns[0].ws.readyState, WebSocket.CLOSED);
  ws._socket.resume();
  await server.close();
});
