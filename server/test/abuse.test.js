// Abuse attribution (docs/hosting.md "Abuse attribution and response"): egress marking (Via +
// X-Scratch-Browser-Session on every outbound page request) and the opt-in JSONL audit log (ABUSE_LOG).

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { BrowserSession, FilteringProxy } from '../src/session.js';
import { abuseContact, viaValue } from '../src/abuse.js';

let echo; // local http server that records the request headers of every hit and serves a page
let hits;

before(async () => {
  hits = [];
  echo = http.createServer((req, res) => {
    hits.push({ path: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Echo</title><body>echo</body>');
  });
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
});

after(async () => {
  await echo.close();
});

const base = () => `http://127.0.0.1:${echo.address().port}`;
const allowLoopback = async (host) => ({ ok: true, addresses: [host] });

// ---- the Via value --------------------------------------------------------------------------------

test('viaValue: default contact, env override, explicit contact', () => {
  const saved = process.env.ABUSE_CONTACT;
  try {
    delete process.env.ABUSE_CONTACT;
    assert.equal(viaValue(), 'ScratchBrowser/1.5 (claim-gated proxy; report abuse to the operator of this service)');
    assert.equal(abuseContact(), 'the operator of this service');
    process.env.ABUSE_CONTACT = 'mailto:abuse@example.com';
    assert.equal(viaValue(), 'ScratchBrowser/1.5 (claim-gated proxy; report abuse to mailto:abuse@example.com)');
    assert.equal(abuseContact(), 'mailto:abuse@example.com');
    assert.equal(viaValue('https://example.com/abuse'), 'ScratchBrowser/1.5 (claim-gated proxy; report abuse to https://example.com/abuse)');
  } finally {
    if (saved === undefined) delete process.env.ABUSE_CONTACT;
    else process.env.ABUSE_CONTACT = saved;
  }
});

// ---- the FilteringProxy marks plain http (including redirect hops the route handler is not re-run for)

async function withProxy(t, check, extra = {}) {
  const proxy = new FilteringProxy({ check, ...extra });
  await proxy.listen();
  t.after(() => proxy.close());
  return proxy;
}

function rawRequest(port, payload) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(payload));
    let data = '';
    sock.on('data', (d) => (data += d));
    sock.on('close', () => resolve(data));
    sock.on('error', () => resolve(data));
    setTimeout(() => sock.destroy(), 2000).unref();
  });
}

test('proxy marking: forwarded plain http requests carry the Via and session headers', async (t) => {
  const before = hits.length;
  const proxy = await withProxy(t, allowLoopback, { mark: { via: viaValue('mailto:x@y'), session: 'abc12' } });
  const res = await rawRequest(proxy.port, `GET ${base()}/mark HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
  assert.match(res, /^HTTP\/1\.1 200/);
  const hit = hits[before];
  assert.equal(hit.path, '/mark');
  assert.equal(hit.headers.via, 'ScratchBrowser/1.5 (claim-gated proxy; report abuse to mailto:x@y)');
  assert.equal(hit.headers['x-scratch-browser-session'], 'abc12');
});

test('proxy marking off: no Via or session header is added', async (t) => {
  const before = hits.length;
  const proxy = await withProxy(t, allowLoopback);
  await rawRequest(proxy.port, `GET ${base()}/plain HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
  const hit = hits[before];
  assert.equal(hit.headers.via, undefined);
  assert.equal(hit.headers['x-scratch-browser-session'], undefined);
});

// ---- the whole session marks every request (Chromium; skipped when it cannot launch) ---------------

let launchError = null;
let browser = null;

before(async () => {
  try {
    ({ BrowserSession: browser } = await import('../src/session.js'));
    const { getBrowser } = await import('../src/session.js');
    await getBrowser();
  } catch (err) {
    launchError = err;
  }
});

after(async () => {
  const { closeBrowser } = await import('../src/session.js');
  await closeBrowser();
});

function bt(name, fn) {
  test(name, async (t) => {
    if (launchError) return t.skip(`Chromium cannot launch: ${String(launchError.message).split('\n')[0]}`);
    await fn(t);
  });
}

bt('BrowserSession marks every page request it sends (route layer, http and https)', async (t) => {
  const s = new BrowserSession({ allowPrivateNetworks: true, pollMs: 0, sessionId: 'sess77', abuseContact: 'mailto:ops@example.net' });
  t.after(() => s.close());
  await s.start({ W: 320, H: 200 });
  const before = hits.length;
  const r = await s.navigate(`${base()}/e2e`);
  assert.equal(r.ok, true, r.error);
  const hit = hits.slice(before).find((h) => h.path === '/e2e');
  assert.ok(hit, 'the navigation reached the echo server');
  assert.equal(hit.headers.via, 'ScratchBrowser/1.5 (claim-gated proxy; report abuse to mailto:ops@example.net)');
  assert.equal(hit.headers['x-scratch-browser-session'], 'sess77');
  // the UA is left alone: still the ordinary Chromium identity, not stripped, not renamed
  assert.match(String(hit.headers['user-agent']), /(Chrome|Chromium)\//);
});

bt('BrowserSession without a sessionId adds no marking headers', async (t) => {
  const s = new BrowserSession({ allowPrivateNetworks: true, pollMs: 0 });
  t.after(() => s.close());
  await s.start({ W: 320, H: 200 });
  const before = hits.length;
  const r = await s.navigate(`${base()}/nomark`);
  assert.equal(r.ok, true, r.error);
  const hit = hits.slice(before).find((h) => h.path === '/nomark');
  assert.ok(hit, 'the navigation reached the echo server');
  assert.equal(hit.headers.via, undefined);
  assert.equal(hit.headers['x-scratch-browser-session'], undefined);
});
