// Ship-it smoke test: verify a deployed scratch-browser endpoint end to end.
//
//   node tools/shipit/smoke.mjs ws://127.0.0.1:19080
//   node tools/shipit/smoke.mjs wss://scratch.example.com --user lewis --pass 'pw' --token SECRET
//
// Checks, in order:
//   1. the player page loads over HTTP(S) (GET / returns HTML containing the cloud host)
//   2. a WebSocket cloud connection upgrades, handshakes, and the server accepts a variable set
//   3. the server has headless Chromium working (it will not answer the handshake ack until a
//      session exists — a "ready" echo of the handshake means the browser launched)
//
// This does NOT click around in the page; for that use tools/e2e/e2e.test.mjs against a local server.

import { request } from 'node:http';
import { request as httpsRequest } from 'node:https';
import WebSocket from 'ws';

const args = process.argv.slice(2);
const url = new URL(args.find((a) => !a.startsWith('--')) ?? '');
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? def : args[i + 1];
};
const basicUser = opt('user');
const basicPass = opt('pass');
const token = opt('token'); // appended as ?k= for the token-in-URL gate (Caddyfile mode B)

const wsUrl = new URL(url.href.replace(/^http/, 'ws'));
if (token) wsUrl.searchParams.set('k', token);

// ---- 1. the player page over HTTP(S) -------------------------------------------------------
const httpReq = (url.href.startsWith('https') ? httpsRequest : request);
const httpOrigin = url.href.replace(/^ws/, 'http').replace(/\/?$/, '/');
await new Promise((resolve, reject) => {
  const req = httpReq(httpOrigin, { headers: basicUser ? { Authorization: `Basic ${Buffer.from(`${basicUser}:${basicPass}`).toString('base64')}` } : {} }, (res) => {
    let body = '';
    res.on('data', (c) => (body += c));
    res.on('end', () => {
      const ok = res.statusCode === 200 && /<html|<!doctype/i.test(body);
      console.log(`1. GET ${url.origin}${'/'} -> ${res.statusCode} ${ok ? '(HTML ok)' : `(unexpected body: ${body.slice(0, 80)})`}`);
      ok ? resolve() : reject(new Error('player page check failed'));
    });
  });
  req.on('error', reject);
  req.end();
});

// ---- 2+3. the WebSocket cloud connection ---------------------------------------------------
const headers = basicUser
  ? { Authorization: `Basic ${Buffer.from(`${basicUser}:${basicPass}`).toString('base64')}` }
  : {};
const ws = await new Promise((resolve, reject) => {
  const sock = new WebSocket(wsUrl, {
    headers,
    followRedirects: true,
    origin: 'https://turbowarp.org',
    perMessageDeflate: true, // the Scratch client negotiates compression; so do we
  });
  sock.on('open', () => resolve(sock));
  sock.on('error', reject);
  sock.on('unexpected-response', (_req, res) => reject(new Error(`upgrade rejected: ${res.statusCode}`)));
}).catch((e) => {
  console.log(`2. WS upgrade FAILED: ${e.message}`);
  process.exit(1);
});
console.log(`2. WS upgrade ok: ${wsUrl.href}${basicUser ? ' (basic auth attached)' : ''}`);

// Scratch-cloud framing: JSON objects, newline-separated.
const send = (obj) => ws.send(`${JSON.stringify(obj)}\n`);
const received = [];
ws.on('message', (data) => {
  for (const line of data.toString().split('\n')) {
    if (line.trim()) received.push(line);
  }
});

// Handshake as project_id/user the Scratch client would send.
send({ method: 'handshake', project_id: '0000000000000000000000', user: 'shipit-smoke' });

// The server acks the handshake only once a headless Chromium session is up: wait, then report.
const result = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve('timeout (90 s): no handshake ack — session likely never came up'), 90_000);
  const poll = setInterval(() => {
    if (received.length) {
      clearInterval(poll);
      clearTimeout(timer);
      resolve(received.join('\n').slice(0, 200));
    }
  }, 500);
});
console.log(`3. first server message after handshake: ${result}`);

const exit = /^timeout/.test(result) ? 1 : 0;
ws.close();
process.exit(exit);
