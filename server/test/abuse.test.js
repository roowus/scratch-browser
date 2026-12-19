// Abuse attribution (docs/hosting.md "Abuse attribution and response"): egress marking (Via +
// X-Scratch-Browser-Session on every outbound page request) and the opt-in JSONL audit log (ABUSE_LOG).

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { BrowserSession, FilteringProxy } from '../src/session.js';
import { LiveSession } from '../src/live.js';
import { abuseContact, createAbuseLog, viaValue } from '../src/abuse.js';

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

bt('BrowserSession passes user + ip to the audit request lines', async (t) => {
  const seen = [];
  const s = new BrowserSession({
    allowPrivateNetworks: true,
    pollMs: 0,
    sessionId: 'sess77',
    user: 'somevisitor',
    ip: '::ffff:203.0.113.7',
    audit: { request: (e) => seen.push(e) },
  });
  t.after(() => s.close());
  await s.start({ W: 320, H: 200 });
  const r = await s.navigate(`${base()}/audit`);
  assert.equal(r.ok, true, r.error);
  assert.ok(seen.length > 0, 'the navigation produced audit lines');
  assert.ok(seen.every((e) => e.user === 'somevisitor'));
  assert.ok(seen.every((e) => e.ip === '::ffff:203.0.113.7'), 'the ip travels through to the log line (abuse.js normalises it)');
});

// ---- the audit log (ABUSE_LOG) -----------------------------------------------------------------------

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abuse-log-'));
  const file = path.join(dir, 'abuse.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return file;
}

const lines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('createAbuseLog: session start, request and session end lines carry exactly the agreed fields', (t) => {
  const file = tmpFile(t);
  const log = createAbuseLog(file, { now: () => 1_700_000_000_000 });
  log.sessionStart({ sessionId: 'k3x9f', user: 'visitor', token: 'AbCdEf0123456789', ip: '203.0.113.7' });
  log.request({ sessionId: 'k3x9f', user: 'visitor', host: 'victim.example', method: 'GET', url: 'https://victim.example/spam?form=1', via: true, ip: '203.0.113.7' });
  log.request({ sessionId: 'zz', user: null, host: 'ok.example', method: 'POST', url: 'http://ok.example/x', via: false, ip: '::ffff:198.51.100.9' });
  log.sessionEnd({ sessionId: 'k3x9f', user: 'visitor' });
  log.close();
  const [start, req1, req2, end] = lines(file);
  assert.deepEqual(start, { event: 'session', sessionId: 'k3x9f', user: 'visitor', token: 'AbCdEf', ip: '203.0.113.7', ts: 1_700_000_000_000 });
  assert.deepEqual(req1, { event: 'request', sessionId: 'k3x9f', user: 'visitor', host: 'victim.example', method: 'GET', url: 'https://victim.example/spam?form=1', via: true, ip: '203.0.113.7', ts: 1_700_000_000_000 });
  assert.equal(req2.token, undefined);
  assert.equal(req2.user, null);
  // IPv4-mapped IPv6 (dual-stack listener) is collapsed to the plain IPv4
  assert.equal(req2.ip, '198.51.100.9');
  assert.deepEqual(end, { event: 'session_end', sessionId: 'k3x9f', user: 'visitor', ts: 1_700_000_000_000 });
});

test('createAbuseLog: a missing or non-string ip is logged as null', (t) => {
  const file = tmpFile(t);
  const log = createAbuseLog(file, { now: () => 2 });
  log.sessionStart({ sessionId: 's', user: 'u', token: null, ip: undefined });
  log.sessionStart({ sessionId: 's2', user: 'u', token: null, ip: { spoof: true } });
  log.close();
  const [a, b] = lines(file);
  assert.equal(a.ip, null);
  assert.equal(b.ip, null);
});

test('createAbuseLog: a hostile handshake username is capped, never parsed as anything but a string', (t) => {
  const file = tmpFile(t);
  const log = createAbuseLog(file, { now: () => 7 });
  log.sessionStart({ sessionId: 's', user: 'x'.repeat(500), token: null });
  log.close();
  const line = lines(file)[0];
  assert.equal(line.user, 'x'.repeat(100));
  assert.equal(line.token, null);
});

test('createAbuseLog: rotates to path.1 by size (one generation)', (t) => {
  const file = tmpFile(t);
  const log = createAbuseLog(file, { maxBytes: 200, now: () => 1 });
  for (let i = 0; i < 30; i++) log.request({ sessionId: 's', user: 'u', host: 'h.example', method: 'GET', url: `https://h.example/${i}`, via: true });
  log.close();
  assert.ok(fs.existsSync(`${file}.1`), 'the previous generation exists');
  assert.ok(fs.statSync(file).size <= 200 + 200, 'the live file stays near the cap');
  // both generations parse
  for (const f of [file, `${file}.1`]) for (const l of lines(f)) assert.equal(l.event, 'request');
});

test('createAbuseLog: maxBytes 0 never rotates internally (the file belongs to an external logrotate)', (t) => {
  const file = tmpFile(t);
  const log = createAbuseLog(file, { maxBytes: 0, now: () => 1 });
  for (let i = 0; i < 500; i++) log.request({ sessionId: 's', user: 'u', host: 'h.example', method: 'GET', url: `https://h.example/${i}`, via: true });
  log.close();
  assert.ok(!fs.existsSync(`${file}.1`), 'no internal generation was made');
  assert.equal(lines(file).length, 500);
});

test('createAbuseLog: a write failure (unwritable path) never throws', () => {
  const log = createAbuseLog('/proc/nonexistent-dir/abuse.jsonl', { now: () => 1 });
  assert.doesNotThrow(() => {
    log.sessionStart({ sessionId: 's', user: 'u', token: 't' });
    log.request({ sessionId: 's', user: 'u', host: 'h', method: 'GET', url: 'https://h/', via: true });
    log.nav({ sessionId: 's', url: 'https://h/', title: 'h' });
    log.close();
  });
});

// ---- the nav lines (browser-history entries: title + url, written when the title is known) -----------

test('createAbuseLog: nav lines carry exactly {event, sessionId, url, title, ts}, title capped to 200', (t) => {
  const file = tmpFile(t);
  const log = createAbuseLog(file, { now: () => 1_700_000_001_500 });
  log.nav({ sessionId: 'k3x9f', url: 'https://en.wikipedia.org/wiki/Spam', title: 'Spam - Wikipedia' });
  log.nav({ sessionId: 'k3x9f', url: 'https://x.example/', title: 'T'.repeat(500) });
  log.nav({ sessionId: 'k3x9f', url: 'https://y.example/', title: 42 });
  log.close();
  const [nav1, nav2, nav3] = lines(file);
  assert.deepEqual(nav1, { event: 'nav', sessionId: 'k3x9f', url: 'https://en.wikipedia.org/wiki/Spam', title: 'Spam - Wikipedia', ts: 1_700_000_001_500 });
  assert.equal(nav2.title, 'T'.repeat(200));
  assert.equal(nav3.title, 42); // a non-string title is passed through as-is, never stringified into a spoofable form
});

bt('BrowserSession logs a nav line with the page title once BOTH the url and the title are known', async (t) => {
  const navs = [];
  const s = new BrowserSession({
    allowPrivateNetworks: true,
    pollMs: 0,
    sessionId: 'sess77',
    user: 'somevisitor',
    audit: { request: () => {}, nav: (e) => navs.push(e) },
  });
  t.after(() => s.close());
  await s.start({ W: 320, H: 200 });
  const r = await s.navigate(`${base()}/first`);
  assert.equal(r.ok, true, r.error);
  // a real visitor takes a moment on the page; give the title refresh time to settle so both
  // navigations are captured (a navigation that overruns the previous title read is deliberately
  // dropped rather than mis-paired — see #logNav)
  await new Promise((r) => setTimeout(r, 200));
  const r2 = await s.navigate(`${base()}/second`);
  assert.equal(r2.ok, true, r2.error);
  // the echo server titles every page "Echo"; each navigation gets exactly one nav line, deduped
  // across the several title refreshes (framenavigated + domcontentloaded + load + navigation end)
  await new Promise((r) => setTimeout(r, 300));
  const firsts = navs.filter((e) => e.url.endsWith('/first'));
  const seconds = navs.filter((e) => e.url.endsWith('/second'));
  assert.equal(firsts.length, 1, `one nav line for /first, got ${firsts.length}`);
  assert.equal(seconds.length, 1, `one nav line for /second, got ${seconds.length}`);
  assert.equal(firsts[0].sessionId, 'sess77');
  assert.equal(firsts[0].title, 'Echo');
  assert.ok(!('user' in firsts[0]) || firsts[0].user === undefined, 'the nav line carries no user field');
});

bt('BrowserSession without an audit logger (ABUSE_LOG off) logs no nav lines and still navigates', async (t) => {
  const s = new BrowserSession({ allowPrivateNetworks: true, pollMs: 0, sessionId: 'sess77' });
  t.after(() => s.close());
  await s.start({ W: 320, H: 200 });
  const r = await s.navigate(`${base()}/notitle-log`);
  assert.equal(r.ok, true, r.error); // nothing to observe: the audit writer is null, no crash is the assertion
});

bt('BrowserSession with an audit writer that has no nav method (older log format) still navigates', async (t) => {
  const s = new BrowserSession({ allowPrivateNetworks: true, pollMs: 0, sessionId: 'sess77', audit: { request: () => {} } });
  t.after(() => s.close());
  await s.start({ W: 320, H: 200 });
  const r = await s.navigate(`${base()}/no-nav-method`);
  assert.equal(r.ok, true, r.error);
});

test('LiveSession logs session start (with the handshake user and token prefix) and end via the abuse log', async () => {
  const entries = [];
  const abuse = {
    sessionStart: (e) => entries.push({ kind: 'start', ...e }),
    request: (e) => entries.push({ kind: 'request', ...e }),
    sessionEnd: (e) => entries.push({ kind: 'end', ...e }),
  };
  const fake = new EventEmitter();
  fake.send = () => {};
  fake.user = null;
  fake.remoteIp = '203.0.113.7';
  const live = new LiveSession(fake, { makeSession: () => new EventEmitter(), settleMs: 0, sessionId: 'abc12', token: 'ZxYwVuTsRq', abuse });
  fake.user = 'somevisitor';
  fake.emit('ready', { projectId: '1', user: 'somevisitor' });
  live.close();
  const start = entries.find((e) => e.kind === 'start');
  const end = entries.find((e) => e.kind === 'end');
  // (the first-6-chars truncation of the token is createAbuseLog's job — covered above; live.js passes it whole)
  assert.deepEqual(start, { kind: 'start', sessionId: 'abc12', user: 'somevisitor', token: 'ZxYwVuTsRq', ip: '203.0.113.7' });
  assert.deepEqual(end, { kind: 'end', sessionId: 'abc12', user: 'somevisitor' });
});

test('LiveSession without an abuse logger logs nothing and passes no audit to the browser session', async () => {
  const seen = [];
  const fake = new EventEmitter();
  fake.send = () => {};
  fake.user = 'v';
  const makeSession = (opts) => {
    seen.push(opts);
    const s = new EventEmitter();
    s.close = async () => {}; // close() calls session.close('connection closed')
    return s;
  };
  const live = new LiveSession(fake, { makeSession, settleMs: 0, sessionId: 'abc12' });
  fake.emit('ready', { projectId: '1', user: 'v' });
  // start a browser session the way #hello does (call the internal resize through a hello event is heavy; call the session start path via setView substitute is not needed: just check the plumbing options by triggering #resize through the hello handler)
  fake.emit('set', '☁ ev', `1,h,1,320,240,1`);
  await new Promise((r) => setTimeout(r, 30));
  live.close();
  const opts = seen[0];
  assert.ok(opts, 'a browser session was created');
  assert.equal(opts.sessionId, 'abc12');
  assert.equal(opts.user, 'v');
  assert.equal(opts.ip, null); // the fake carries no remoteIp: the log plumbing still gets a null
  assert.equal(opts.audit, null);
});
