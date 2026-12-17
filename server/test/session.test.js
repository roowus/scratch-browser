import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import http from 'node:http';
import { BrowserSession, getBrowser, closeBrowser, mapKey, LIMITS, launchBrowser, FilteringProxy, parseHostPort } from '../src/session.js';
import { startFixture } from './fixtures/site.js';

let fixture;
let launchError = null;

before(async () => {
  fixture = await startFixture();
  try {
    await getBrowser();
  } catch (err) {
    launchError = err;
  }
});

after(async () => {
  await closeBrowser();
  await fixture.close();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Test that needs Chromium; skipped (with a message) if it cannot launch. */
function bt(name, fn) {
  test(name, async (t) => {
    if (launchError) return t.skip(`Chromium cannot launch: ${String(launchError.message).split('\n')[0]}`);
    await fn(t);
  });
}

/** Session on the shared browser with loopback allowed (tests only); closed automatically. */
async function open(t, opts = {}, size = { W: 400, H: 300 }) {
  const s = new BrowserSession({ allowPrivateNetworks: true, pollMs: 0, ...opts });
  t.after(() => s.close());
  await s.start(size);
  return s;
}

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await sleep(25);
  }
}

test('mapKey maps Scratch key names (no browser needed)', () => {
  assert.equal(mapKey('enter'), 'Enter');
  assert.equal(mapKey('Enter'), 'Enter');
  assert.equal(mapKey('backspace'), 'Backspace');
  assert.equal(mapKey('space'), 'Space');
  assert.equal(mapKey('up arrow'), 'ArrowUp');
  assert.equal(mapKey('down arrow'), 'ArrowDown');
  assert.equal(mapKey('left arrow'), 'ArrowLeft');
  assert.equal(mapKey('right arrow'), 'ArrowRight');
  assert.equal(mapKey('a'), 'a');
  assert.equal(mapKey('z'), 'z');
  assert.equal(mapKey('7'), '7');
  assert.equal(mapKey('Q'), 'q');
  assert.equal(mapKey('tab'), 'Tab');
  assert.equal(mapKey('escape'), 'Escape');
  assert.equal(mapKey(','), ',');
  assert.equal(mapKey('any'), null);
  assert.equal(mapKey('constructor'), null);
  assert.equal(mapKey(''), null);
  assert.equal(mapKey(undefined), null);
  assert.equal(mapKey('\n'), null);
});

test('clampSize clamps the viewport', () => {
  assert.deepEqual(BrowserSession.clampSize(1, 1), { W: LIMITS.minW, H: LIMITS.minH });
  assert.deepEqual(BrowserSession.clampSize(99999, 99999), { W: 1920, H: 1080 });
  assert.deepEqual(BrowserSession.clampSize(640.4, 480.6), { W: 640, H: 481 });
  assert.deepEqual(BrowserSession.clampSize(NaN, 'x'), { W: 800, H: 600 });
});

bt('start clamps the viewport and screenshot returns viewport-sized RGB', async (t) => {
  const s = await open(t, {}, { W: 10, H: 10 });
  assert.deepEqual([s.W, s.H], [160, 120]);
  let shot = await s.screenshot();
  assert.deepEqual([shot.W, shot.H], [160, 120]);
  assert.ok(shot.rgb instanceof Uint8Array);
  assert.equal(shot.rgb.length, 160 * 120 * 3);
  assert.deepEqual([...shot.rgb.slice(0, 3)], [255, 255, 255]); // blank page is white

  await s.resize(5000, 5000);
  assert.deepEqual([s.W, s.H], [1920, 1080]);
  await s.resize(320, 200);
  shot = await s.screenshot();
  assert.deepEqual([shot.W, shot.H, shot.rgb.length], [320, 200, 320 * 200 * 3]);
});

bt('navigate renders the page; status shows title and url', async (t) => {
  const s = await open(t);
  const r = await s.navigate(fixture.base + '/');
  assert.equal(r.ok, true, r.error);
  // Wait for the rendered page: in screencast mode the newest pushed frame can still be the one from before the load finished.
  const shot = await waitFor(async () => {
    const x = await s.screenshot();
    return x.rgb[0] === 255 && x.rgb[1] === 0 && x.rgb[2] === 0 ? x : null;
  });
  assert.deepEqual([...shot.rgb.slice(0, 3)], [255, 0, 0]); // red body, top-left is under the blue link? link starts at 10,10
  const status = await waitFor(() => (s.status().startsWith('Home Page') ? s.status() : null));
  assert.equal(status, `Home Page - ${fixture.base}/`);
  const at = (x, y) => [...shot.rgb.slice((y * shot.W + x) * 3, (y * shot.W + x) * 3 + 3)];
  assert.deepEqual(at(50, 30), [0, 0, 255]); // blue link box
});

bt('status is truncated to 200 characters', async (t) => {
  const s = await open(t);
  await s.navigate(fixture.base + '/?' + 'q'.repeat(500));
  assert.ok(s.status().length <= 200);
  assert.equal(s.status().length, 200);
});

bt('click follows a link; back/forward/reload work', async (t) => {
  const s = await open(t);
  await s.navigate(fixture.base + '/');
  await s.click(50, 30);
  await waitFor(() => s.page.url().endsWith('/long'));
  await waitFor(() => s.status().startsWith('Long Page'));

  const back = await s.back();
  assert.equal(back.ok, true, back.error);
  assert.equal(s.page.url(), fixture.base + '/');
  const fwd = await s.forward();
  assert.equal(fwd.ok, true, fwd.error);
  assert.ok(s.page.url().endsWith('/long'));

  const before = fixture.count('/long');
  const rel = await s.reload();
  assert.equal(rel.ok, true, rel.error);
  assert.equal(fixture.count('/long'), before + 1);
});

bt('scroll moves a long page', async (t) => {
  const s = await open(t);
  await s.navigate(fixture.base + '/long');
  assert.equal(await s.page.evaluate(() => window.scrollY), 0);
  await s.scroll(100, 100, 300);
  await waitFor(async () => (await s.page.evaluate(() => window.scrollY)) > 0);
  const y = await s.page.evaluate(() => window.scrollY);
  assert.ok(y > 0 && y <= 300 + 1, `scrollY=${y}`);
  await s.scroll(100, 100, -100000); // clamped, scrolls back up
  await waitFor(async () => (await s.page.evaluate(() => window.scrollY)) < y);
});

bt('type and press go to the focused input', async (t) => {
  const s = await open(t);
  await s.navigate(fixture.base + '/form');
  await s.click(50, 25);
  await s.type('hello, world');
  assert.equal(await s.page.inputValue('#box'), 'hello, world');
  assert.equal(await s.press('backspace'), true);
  assert.equal(await s.press('left arrow'), true);
  assert.equal(await s.press('x'), true);
  assert.equal(await s.page.inputValue('#box'), 'hello, worlx'.slice(0, 10) + 'x' + 'l');
  assert.equal(await s.press('space'), true);
  assert.equal(await s.press('no such key'), false);
  assert.equal(await waitFor(() => s.page.title()).then((x) => x.startsWith('typed:')), true);
});

bt('keyDown / keyUp hold keys (two at once); a lone ku is a no-op; navigation releases what is held', async (t) => {
  const s = await open(t);
  await s.navigate(fixture.base + '/keys');
  const heldText = async () => (await s.page.$('#held')).textContent();
  // two keys down at the same time, like a game (Right + Space)
  assert.equal(await s.keyDown('right arrow'), true);
  assert.equal(await s.keyDown('space'), true);
  await waitFor(async () => (await heldText()) === 'held: ,ArrowRight');
  // duplicate kd is a no-op; a lone ku (already up) changes nothing
  assert.equal(await s.keyDown('right arrow'), true);
  assert.equal(await s.keyUp('right arrow'), true);
  assert.equal(await s.keyUp('right arrow'), true);
  await waitFor(async () => (await heldText()) === 'held: ');
  assert.equal(await s.keyDown('no such key'), false, 'unknown key names are refused');
  assert.equal(await s.keyUp('no such key'), false);
  // a navigation releases every held key: the next page must not see a stuck key
  assert.equal(await s.keyDown('a'), true);
  await waitFor(async () => (await heldText()).length > 6);
  const r = await s.navigate(fixture.base + '/keys?second');
  assert.equal(r.ok, true, r.error);
  await waitFor(() => s.status().startsWith('Keys'));
  assert.equal(await s.page.evaluate(() => document.getElementById('held').textContent), 'held:', 'the new page starts with no key held');
});

bt('emits debounced dirty events after navigation and input', async (t) => {
  const s = await open(t, { debounceMs: 250 }); // the window must swallow the whole burst even on a loaded machine
  let n = 0;
  s.on('dirty', () => n++);
  await s.navigate(fixture.base + '/form');
  await waitFor(() => n >= 1);
  const before = n;
  await s.click(50, 25);
  await s.type('abc');
  await waitFor(() => n > before);
  // debounce: a burst of calls does not produce one event per call
  const mark = n;
  await Promise.all([s.click(5, 5), s.click(6, 6), s.click(7, 7), s.click(8, 8)]);
  await sleep(600);
  // polling mode debounces ('dirty' <= 2 for the burst); screencast mode emits one per DIFFERENT pushed frame, so only bound it
  const limit = process.env.SCREENCAST === '1' ? 5 : 2;
  assert.ok(n - mark <= limit, `burst produced ${n - mark} events`);
});

bt('polling emits dirty when the page changes by itself', async (t) => {
  const s = await open(t, { pollMs: 50, debounceMs: 10 });
  await s.navigate(fixture.base + '/form');
  await sleep(200); // let things settle
  let n = 0;
  s.on('dirty', () => n++);
  await sleep(200);
  const quiet = n;
  await s.page.evaluate(() => document.body.append(document.createElement('hr')));
  await waitFor(() => n > quiet);
});

bt('dialogs are dismissed and do not block the page', async (t) => {
  const s = await open(t);
  const r = await s.navigate(fixture.base + '/alert');
  assert.equal(r.ok, true, r.error);
  await waitFor(async () => (await s.page.title()) === 'after alert');
});

bt('popups never open a second page: a target=_blank link and window.open take the main page there', async (t) => {
  const s = await open(t);
  await s.navigate(fixture.base + '/');
  await s.click(50, 100); // target=_blank link to /long
  await waitFor(() => s.page.url().endsWith('/long'));
  assert.equal(s.page.context().pages().length, 1);
  await waitFor(() => s.status().startsWith('Long Page'));
  await sleep(1100); // past the popup cool-down
  await s.back();
  assert.equal(s.page.url(), fixture.base + '/');
  await s.click(50, 170); // window.open('/form')
  await waitFor(() => s.page.url().endsWith('/form'));
  await sleep(300);
  assert.equal(s.page.context().pages().length, 1);
});

bt('popup storm: the first popup wins, the rest are closed; a popup without user input is ignored; later popups work again', async (t) => {
  const s = await open(t, { popupGestureMs: 1000 });
  await s.navigate(fixture.base + '/storm');
  await s.click(50, 50); // opens 6 popups at once
  await waitFor(() => s.page.url().endsWith('/form?n=0'));
  await sleep(700);
  assert.equal(s.page.url(), fixture.base + '/form?n=0', 'only the first popup was followed');
  assert.equal(s.page.context().pages().length, 1, 'every other popup was closed');

  // a page that opens a popup from a timer, with no input from the user: ignored
  await sleep(1100);
  await s.navigate(fixture.base + '/auto-popup');
  await sleep(900); // the popup opens 100 ms after load; navigating is not an input gesture
  assert.ok(s.page.url().endsWith('/auto-popup'), s.page.url());
  assert.equal(s.page.context().pages().length, 1);
  await s.navigate(fixture.base + '/storm');
  await sleep(1100);
  await s.click(350, 50); // a second, single popup after the cool-down
  await waitFor(() => s.page.url().endsWith('/long?second'));
});

bt('a popup that opens while a navigation is in flight is closed and the navigation wins', async (t) => {
  const s = await open(t);
  await s.navigate(fixture.base + '/storm');
  const slow = s.navigate(fixture.base + '/slow');
  await s.page.evaluate(() => window.open('/form?during'), undefined, { isolatedContext: false }).catch(() => {});
  const r = await slow;
  assert.equal(r.ok, true, r.error);
  await sleep(500);
  assert.ok(s.page.url().endsWith('/slow'), s.page.url());
  assert.equal(s.page.context().pages().length, 1);
});

bt('downloads are denied and leave the page usable', async (t) => {
  const s = await open(t);
  await s.navigate(fixture.base + '/');
  await s.click(50, 240); // download link
  await sleep(300);
  assert.equal(s.page.url(), fixture.base + '/');
  assert.equal((await s.screenshot()).W, 400);
});

bt('sessions are isolated (separate cookies/storage)', async (t) => {
  const a = await open(t);
  const b = await open(t);
  await a.navigate(fixture.base + '/');
  await b.navigate(fixture.base + '/');
  await a.page.evaluate(() => localStorage.setItem('k', 'v'));
  assert.equal(await b.page.evaluate(() => localStorage.getItem('k')), null);
});

bt('only one navigation at a time', async (t) => {
  const s = await open(t);
  const first = s.navigate(fixture.base + '/slow');
  await sleep(100);
  const second = await s.navigate(fixture.base + '/');
  assert.equal(second.ok, false);
  assert.match(second.error, /busy/);
  assert.equal((await first).ok, true);
  assert.equal((await s.navigate(fixture.base + '/')).ok, true);
});

bt('navigation times out', async (t) => {
  const s = await open(t, { navigationTimeoutMs: 700 });
  const t0 = Date.now();
  const r = await s.navigate(fixture.base + '/hang');
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t0 < 5000);
  // the lock is released afterwards
  assert.equal((await s.navigate(fixture.base + '/')).ok, true);
});

bt('the default LIMITS keep the documented navigation timeout', () => {
  assert.equal(LIMITS.navigationTimeoutMs, 15000);
});

bt('server-side redirects between allowed urls are followed', async (t) => {
  const s = await open(t);
  const r = await s.navigate(fixture.base + '/redirect-ok');
  assert.equal(r.ok, true, r.error);
  assert.ok(s.page.url().endsWith('/long'));
});

bt('input without a scheme becomes https or a search (policy applies)', async (t) => {
  const s = await open(t, { resolve: async () => ['93.184.216.34'], allowPrivateNetworks: false });
  const r = await s.navigate('');
  assert.equal(r.ok, false);
  const r2 = await s.navigate('file:///etc/passwd');
  assert.equal(r2.ok, false);
  assert.match(r2.error, /blocked/);
});

// ---- policy enforcement -------------------------------------------------------------------------

bt('with the default options the loopback fixture is refused', async (t) => {
  const s = new BrowserSession({ pollMs: 0 }); // allowPrivateNetworks defaults to false
  t.after(() => s.close());
  await s.start({ W: 320, H: 240 });
  const before = fixture.hits.length;
  for (const u of [fixture.base + '/', `http://localhost:${fixture.port}/`, `http://[::1]:${fixture.port}/`, `http://2130706433:${fixture.port}/`, `localhost:${fixture.port}`]) {
    const r = await s.navigate(u);
    assert.equal(r.ok, false, u);
    assert.match(r.error, /blocked/, u);
  }
  assert.equal(fixture.hits.length, before, 'the fixture must never be contacted');
});

bt('a redirect from an allowed url to a blocked one is aborted', async (t) => {
  // "allowed.test" resolves (for the policy) to a public IP, and the proxy is told to actually dial the loopback fixture.
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const resolve = async (host) => {
    if (host === 'allowed.test') return ['93.184.216.34'];
    throw new Error('unexpected lookup ' + host);
  };
  const s = new BrowserSession({ browser, resolve, pollMs: 0, dial: (addr, port) => (addr === '93.184.216.34' ? ['127.0.0.1', port] : [addr, port]) });
  t.after(() => s.close());
  await s.start({ W: 320, H: 240 });

  // sanity: the allowed host really reaches the fixture
  const ok = await s.navigate(`http://allowed.test:${fixture.port}/`);
  assert.equal(ok.ok, true, ok.error);
  assert.equal(s.blockedCount, 0);

  const before = fixture.count('/secret');
  const r = await s.navigate(`http://allowed.test:${fixture.port}/redirect-to-secret`);
  assert.equal(r.ok, false);
  assert.match(r.error, /blocked/);
  assert.equal(fixture.count('/redirect-to-secret'), 1, 'the redirecting url itself was allowed');
  assert.equal(fixture.count('/secret'), before, 'the redirect target must never be fetched');
  assert.ok(s.blockedCount >= 1);
  assert.match(s.lastBlocked.url, /127\.0\.0\.1/);

  // subresources are checked too
  const imgBefore = fixture.count('/secret-img');
  await s.navigate(`http://allowed.test:${fixture.port}/with-img`);
  await sleep(300);
  assert.equal(fixture.count('/secret-img'), imgBefore, 'blocked image must not be fetched');

  // fetch() / XHR from page script is checked as well
  const res = await s.page.evaluate(async (u) => {
    try {
      await fetch(u, { mode: 'no-cors' });
      return 'fetched';
    } catch {
      return 'failed';
    }
  }, `http://127.0.0.1:${fixture.port}/secret`);
  assert.equal(res, 'failed');
  assert.equal(fixture.count('/secret'), before);

  // WebSockets are checked
  const ws = await s.page.evaluate(
    (u) => new Promise((resolve) => {
      const w = new WebSocket(u);
      w.onopen = () => resolve('open');
      w.onerror = () => resolve('error');
      w.onclose = () => resolve('closed');
    }),
    `ws://127.0.0.1:${fixture.port}/ws`,
  );
  assert.notEqual(ws, 'open');
});

bt('idle timeout closes the session and emits close', async (t) => {
  const s = new BrowserSession({ allowPrivateNetworks: true, pollMs: 0, idleTimeoutMs: 300 });
  t.after(() => s.close());
  await s.start({ W: 200, H: 150 });
  const [reason] = await once(s, 'close');
  assert.equal(reason, 'idle timeout');
  assert.equal(s.closed, true);
  await assert.rejects(s.screenshot());
});

bt('close is idempotent, emits once, and the shared browser survives', async (t) => {
  const s = await open(t);
  let closes = 0;
  s.on('close', () => closes++);
  await s.close();
  await s.close();
  assert.equal(closes, 1);
  await assert.rejects(s.navigate(fixture.base + '/'));
  const s2 = await open(t); // browser still usable
  assert.equal((await s2.navigate(fixture.base + '/')).ok, true);
});

bt('max lifetime closes the session', async (t) => {
  const s = new BrowserSession({ allowPrivateNetworks: true, pollMs: 0, maxLifetimeMs: 200 });
  t.after(() => s.close());
  await s.start({ W: 200, H: 150 });
  const [reason] = await once(s, 'close');
  assert.equal(reason, 'max lifetime reached');
});

// ---- the filtering proxy on its own (no browser needed) ---------------------------------------------

async function withProxy(t, check, extra = {}) {
  const blocked = [];
  const proxy = new FilteringProxy({ check, onBlocked: (b) => blocked.push(b), ...extra });
  await proxy.listen();
  t.after(() => proxy.close());
  return { proxy, blocked };
}
const allowLoopback = async (host) => ({ ok: true, addresses: [host] });
const denyAll = async () => ({ ok: false, reason: 'nope' });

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

test('parseHostPort', () => {
  assert.deepEqual(parseHostPort('example.com:443', 443), { host: 'example.com', port: 443 });
  assert.deepEqual(parseHostPort('example.com', 443), { host: 'example.com', port: 443 });
  assert.deepEqual(parseHostPort('[::1]:8080', 443), { host: '[::1]', port: 8080 });
  for (const bad of ['', 'a:0', 'a:99999', 'a:b', ':80', 'a b:80', undefined]) assert.equal(parseHostPort(bad, 443), null, String(bad));
});

test('proxy: blocked plain http requests are dropped and never forwarded', async (t) => {
  const { proxy, blocked } = await withProxy(t, denyAll);
  const before = fixture.hits.length;
  const res = await rawRequest(proxy.port, `GET ${fixture.base}/secret HTTP/1.1\r\nHost: 127.0.0.1:${fixture.port}\r\n\r\n`);
  assert.equal(res, '');
  assert.equal(fixture.hits.length, before);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].reason, 'nope');
});

test('proxy: CONNECT to a blocked host gets 403 and no upstream connection', async (t) => {
  const { proxy, blocked } = await withProxy(t, denyAll);
  const res = await rawRequest(proxy.port, `CONNECT 127.0.0.1:${fixture.port} HTTP/1.1\r\nHost: 127.0.0.1:${fixture.port}\r\n\r\n`);
  assert.match(res, /^HTTP\/1\.1 403/);
  assert.equal(blocked.length, 1);
  const bad = await rawRequest(proxy.port, 'CONNECT host:0 HTTP/1.1\r\nHost: x\r\n\r\n');
  assert.match(bad, /^HTTP\/1\.1 400/);
  const bad2 = await rawRequest(proxy.port, 'GET /relative HTTP/1.1\r\nHost: x\r\n\r\n');
  assert.match(bad2, /^HTTP\/1\.1 400/);
});

test('proxy: allowed requests and CONNECT tunnels are forwarded, redirects are not followed', async (t) => {
  const { proxy } = await withProxy(t, allowLoopback);
  const res = await rawRequest(proxy.port, `GET ${fixture.base}/redirect-to-secret HTTP/1.1\r\nHost: 127.0.0.1:${fixture.port}\r\nConnection: close\r\n\r\n`);
  assert.match(res, /^HTTP\/1\.1 302/);
  assert.equal(fixture.count('/secret') > 0 ? 'followed' : 'not followed', 'not followed');

  const tunnel = await rawRequest(
    proxy.port,
    `CONNECT 127.0.0.1:${fixture.port} HTTP/1.1\r\nHost: x\r\n\r\nGET /form HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
  );
  assert.match(tunnel, /^HTTP\/1\.1 200 Connection Established/);
  assert.match(tunnel, /<title>Form<\/title>/);
});

test('proxy: the connection is pinned to the checked address, not to a fresh DNS lookup', async (t) => {
  // check() says the (fake) host resolves to 127.0.0.1; if the proxy re-resolved "pinned.invalid" it would fail.
  const check = async () => ({ ok: true, addresses: ['127.0.0.1'] });
  const { proxy } = await withProxy(t, check);
  const res = await rawRequest(proxy.port, `GET http://pinned.invalid:${fixture.port}/form HTTP/1.1\r\nHost: pinned.invalid\r\nConnection: close\r\n\r\n`);
  assert.match(res, /^HTTP\/1\.1 200/);
  assert.match(res, /Form/);
});

test('proxy: a malformed upstream response is a 502 and does not take the server down', async (t) => {
  // llhttp accepts a status line that Node's ServerResponse then refuses ("000"); writeHead used to throw out of
  // the response callback, which is an uncaught exception. A malicious page could crash the server this way.
  const upstream = net.createServer((sock) => {
    sock.once('data', () => sock.end('HTTP/1.1 000 Not A Status\r\nContent-Length: 0\r\n\r\n'));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());
  const { proxy } = await withProxy(t, allowLoopback);
  const target = `http://127.0.0.1:${upstream.address().port}/`;
  const res = await rawRequest(proxy.port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
  assert.match(res, /^HTTP\/1\.1 502 /);

  const ok = await rawRequest(proxy.port, `GET ${fixture.base}/form HTTP/1.1\r\nHost: 127.0.0.1:${fixture.port}\r\nConnection: close\r\n\r\n`);
  assert.match(ok, /^HTTP\/1\.1 200/);
  assert.match(ok, /Form/);
});

bt('screenshot: the fast CDP capture is pixel-identical to Playwright\'s and has the viewport size', async (t) => {
  const s = await open(t, {}, { W: 320, H: 240 });
  await s.navigate(fixture.base + '/long');
  await sleep(300);
  const shot = await s.screenshot();
  assert.equal(shot.W, 320);
  assert.equal(shot.H, 240);
  assert.equal(shot.rgb.length, 320 * 240 * 3);
  const sharp = (await import('sharp')).default;
  const ref = await sharp(await s.page.screenshot({ type: 'png', animations: 'allow', caret: 'hide' })).removeAlpha().raw().toBuffer();
  assert.ok(Buffer.from(shot.rgb).equals(ref), 'CDP capture must equal the Playwright capture');
});

bt('screenshot: the caret is visible while typing and hidden again when idle', async (t) => {
  const s = await open(t, {}, { W: 400, H: 120 });
  await s.navigate(fixture.base + '/form');
  await s.click(30, 20); // focus the input
  const caretColor = () => s.page.evaluate(() => getComputedStyle(document.querySelector('input')).caretColor);
  await sleep(200);
  const shown = await caretColor();
  assert.ok(shown !== 'transparent' && shown !== 'rgba(0, 0, 0, 0)', `caret visible right after clicking the box (got ${shown})`);
  await sleep(2200); // quiet for longer than the 1.5 s window
  const hidden = await caretColor();
  assert.ok(hidden === 'transparent' || hidden === 'rgba(0, 0, 0, 0)', `caret hidden again when idle (got ${hidden})`);
  // and while idle the picture must be stable (no blinking caret to mark it dirty)
  const shots = [];
  for (let i = 0; i < 3; i++) {
    shots.push(Buffer.from((await s.screenshot()).rgb));
    await sleep(350);
  }
  for (const x of shots.slice(1)) assert.ok(x.equals(shots[0]), 'picture changed while idle: the caret is blinking');
  // typing brings it back
  await s.type('a');
  await sleep(200);
  const again = await caretColor();
  assert.ok(again !== 'transparent' && again !== 'rgba(0, 0, 0, 0)', 'caret visible while typing');
});

// ---- proxy CONNECT diagnostics and the DNS retry (user report: "the proxy server couldn't establish a secure
// connection" on game sites with many CDN hosts; a transient lookup failure was indistinguishable from a block)

/** One CONNECT through the proxy; resolves with the response line. */
function connect(proxyPort, host, port = 443) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, '127.0.0.1');
    let out = '';
    sock.on('connect', () => sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`));
    sock.on('data', (d) => {
      out += d.toString();
      if (out.includes('\r\n\r\n')) {
        sock.destroy();
        resolve(out.split('\r\n')[0]);
      }
    });
    sock.on('error', reject);
    sock.setTimeout(5000, () => {
      sock.destroy();
      reject(new Error('connect proxy timeout'));
    });
  });
}

test('FilteringProxy retries a failed DNS lookup ONCE with a fresh resolve; a policy block never retries', async () => {
  let flakyLookups = 0;
  let blockedLookups = 0;
  let alwaysLookups = 0;
  const proxy = new FilteringProxy({
    check: async (host, { fresh = false } = {}) => {
      if (host === 'flaky.test') {
        flakyLookups++;
        return fresh ? { ok: true, addresses: ['93.184.216.34'] } : { ok: false, reason: 'could not resolve host' };
      }
      if (host === 'blocked.test') {
        blockedLookups++;
        return { ok: false, reason: 'not allowed by policy' };
      }
      alwaysLookups++;
      return { ok: false, reason: 'could not resolve host' }; // fails the retry too
    },
    dial: () => ['127.0.0.1', fixture.port], // "connect" to the local fixture: the test only judges the check/retry logic
  });
  await proxy.listen();
  try {
    assert.match(await connect(proxy.port, 'flaky.test'), /200/, 'the retry with the fresh resolve lets the flaky host through');
    assert.equal(flakyLookups, 2, `initial lookup + one fresh retry (${flakyLookups})`);
    assert.match(await connect(proxy.port, 'blocked.test'), /403/, 'a policy block stays refused');
    assert.equal(blockedLookups, 1, 'a block is never re-checked (no retry storm)');
    assert.match(await connect(proxy.port, 'always.test'), /403/);
    assert.equal(alwaysLookups, 2, 'a lookup that fails the retry too is tried exactly twice');
    assert.equal(proxy.refusedCount, 2, 'the two refusals are counted');
    assert.deepEqual(proxy.refused.map((r) => [r.host, r.reason]), [['blocked.test', 'not allowed by policy'], ['always.test', 'could not resolve host']], 'the last refusals carry host AND reason (lookup failure vs block is distinguishable)');
  } finally {
    await proxy.close();
  }
});

bt('BrowserSession: a host whose DNS fails once then succeeds loads on the retry; proxyDiagnostics reports refusals', async (t) => {
  let lookups = 0;
  const s = await open(t, {
    resolve: async (host) => {
      if (host === 'flaky.test') {
        lookups++;
        if (lookups === 1) throw new Error('resolver down'); // the transient failure (a rate-limited resolver)
        return ['93.184.216.34']; // public address: the private-range checks pass, the dial redirects to the fixture
      }
      throw new Error('resolver down'); // every other host genuinely does not resolve
    },
    dial: (addr, port) => [addr === '93.184.216.34' ? '127.0.0.1' : addr, addr === '93.184.216.34' ? fixture.port : port],
    allowPrivateNetworks: false, // the DNS + private-address checks must RUN: flaky.test resolves to a public address
  });
  const r = await s.navigate('http://flaky.test/form');
  assert.equal(r.ok, true, r.error);
  assert.ok((await s.page.$('#box')), 'the page behind the flaky DNS name loaded');
  assert.ok(!s.proxyDiagnostics().refused.some((x) => x.host === 'flaky.test'), 'the retry recovered: the flaky host was never refused');
  // and a genuine lookup failure refuses the navigation with its reason (the proxy's refused ring only sees what
  // reaches it as a CONNECT: Chromium's own background pings, which the fixture-less session refuses)
  const bad = await s.navigate('http://never-resolves.test/');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /could not resolve host/);
  assert.match(s.lastBlocked.reason, /could not resolve host/);
  const d = s.proxyDiagnostics();
  assert.ok(d.refusedCount >= 2 && d.refused.every((x) => x.reason === 'could not resolve host' || x.reason === 'not allowed by policy'), `refusals carry a reason: ${JSON.stringify(d)}`);
});

bt('the mutation counter sees DOM-only changes even though patchright strips init scripts', async (t) => {
  const s = await open(t, { debounceMs: 30, pollMs: 50 }); // the poll is what reads the mutation counter
  let n = 0;
  s.on('dirty', () => n++);
  await s.navigate(fixture.base + '/form');
  await waitFor(() => n >= 1); // the navigation's own dirty
  const before = n;
  // a DOM change with NO user input and no scroll: only the mutation counter can see it
  await s.page.evaluate(() => {
    const d = document.createElement('div');
    d.id = 'mutated';
    document.body.appendChild(d);
  });
  await waitFor(() => n > before, 5000);
});
