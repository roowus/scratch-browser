// Screencast capture mode (BrowserSession option `screencast: true`, env SCREENCAST=1): frames pushed by Chromium instead of polled
// screenshots. Needs Chromium. See docs/capture-and-compression.md.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { BrowserSession, getBrowser, closeBrowser } from '../src/session.js';

let server;
let launchError = null;
before(async () => {
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/counter') {
      res.end('<!doctype html><body style="margin:0"><div id=n style="font:bold 60px monospace;color:#c0392b">0</div><script>let n=0;setInterval(()=>{n++;document.getElementById("n").textContent=n},60)</script>');
    } else if (u.pathname === '/manual') {
      res.end('<!doctype html><body style="margin:0;background:#fff"><div id=b style="width:100px;height:100px;background:#00f"></div><script>window.flip=()=>{b.style.background=b.style.background==="red"?"#00f":"red"}</script>');
    } else {
      res.end('<!doctype html><title>static</title><body style="margin:0;background:linear-gradient(#fff,#39c)"><p style="font:20px serif;padding:20px">static page, some text, 0123456789</p>');
    }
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const url = (p) => `http://127.0.0.1:${server.address().port}${p}`;

function bt(name, fn) {
  test(name, async (t) => {
    if (launchError) return t.skip(`Chromium cannot launch: ${String(launchError.message).split('\n')[0]}`);
    await fn(t);
  });
}

async function open(t, opts = {}, size = { W: 320, H: 240 }) {
  const s = new BrowserSession({ allowPrivateNetworks: true, screencast: true, ...opts });
  t.after(() => s.close());
  await s.start(size);
  return s;
}

async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor timed out');
    await sleep(20);
  }
}

/** Reference: a real CDP capture, decoded the same way. */
async function reference(s) {
  const sharp = (await import('sharp')).default;
  const cdp = await s.page.context().newCDPSession(s.page);
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: false });
  await cdp.detach();
  const { data, info } = await sharp(Buffer.from(r.data, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { W: info.width, H: info.height, rgb: new Uint8Array(data.buffer, data.byteOffset, data.length) };
}

const same = (a, b) => a.W === b.W && a.H === b.H && Buffer.compare(a.rgb, b.rgb) === 0;

bt('screencast: frames are pixel-identical to captureScreenshot and have the viewport size', async (t) => {
  const s = await open(t, { pollMs: 0 });
  for (const [path, size] of [['/static', [320, 240]], ['/static', [161, 121]], ['/manual', [333, 200]], ['/static', [800, 600]]]) {
    await s.navigate(url(path));
    await s.resize(...size);
    await sleep(250);
    const shot = await s.screenshot();
    assert.deepEqual([shot.W, shot.H], size);
    assert.equal(shot.rgb.length, size[0] * size[1] * 3);
    const ref = await reference(s);
    assert.ok(same(shot, ref), `${path} ${size}: screencast frame differs from captureScreenshot`);
  }
  assert.equal(s.scStats.fallbacks, 0, 'no fallback was needed');
});

bt('screencast: a frame of an old size is never returned after resize()', async (t) => {
  const s = await open(t, { pollMs: 0 });
  await s.navigate(url('/counter'));
  const sizes = [[640, 480], [200, 150], [1000, 700], [161, 121], [320, 240], [333, 777], [400, 300]];
  for (const [w, h] of sizes) {
    await s.resize(w, h);
    const shot = await s.screenshot(); // immediately: must wait for / be a frame of the new size
    assert.deepEqual([shot.W, shot.H], [w, h]);
  }
  // resize without waiting for it, screenshot right away, several in a row
  for (const [w, h] of sizes) {
    const r = s.resize(w, h);
    const shot = await s.screenshot();
    assert.deepEqual([shot.W, shot.H], [w, h]);
    await r;
    const f = await s.latestFrame();
    assert.ok(f === null || (f.W === w && f.H === h));
  }
  assert.equal(s.scStats.fallbacks, 0);
});

bt('screencast: dirty follows real changes only; a static page is silent; the frame counter counts distinct pictures', async (t) => {
  const s = await open(t, { pollMs: 50 }); // pollMs is ignored in this mode
  await s.navigate(url('/manual'));
  await sleep(500);
  let dirty = 0;
  s.on('dirty', () => dirty++);
  const before = s.frameCount;
  await sleep(700);
  assert.equal(dirty, 0, 'no dirty on a page that does not change');
  assert.equal(s.frameCount, before);
  const a = await s.screenshot();
  await s.page.evaluate(() => window.flip(), undefined, { isolatedContext: false });
  await waitFor(() => dirty > 0);
  const b = await s.screenshot();
  assert.ok(b.frame > a.frame);
  assert.ok(!same(a, b), 'the picture changed');
  const c = await s.latestFrame();
  assert.equal(c.frame, b.frame, 'asking again without a change returns the same frame');
  assert.equal(c.rgb, b.rgb);
});

bt('screencast: a counter page produces a steady stream of dirty events without polling', async (t) => {
  const s = await open(t, { pollMs: 0 });
  await s.navigate(url('/counter'));
  let dirty = 0;
  s.on('dirty', () => dirty++);
  await sleep(1500);
  assert.ok(dirty >= 10, `only ${dirty} dirty events in 1.5 s`);
});

bt('screencast: survives navigation, reload, back and cross-site navigation', async (t) => {
  const s = await open(t, { pollMs: 0 });
  await s.navigate(url('/static'));
  const a = await s.screenshot();
  await s.navigate(url('/manual').replace('127.0.0.1', 'localhost')); // another site: another renderer process
  await sleep(300);
  const b = await s.screenshot();
  assert.ok(!same(a, b));
  assert.ok(same(b, await reference(s)));
  assert.ok((await s.reload()).ok);
  await sleep(300);
  assert.ok(same(await s.screenshot(), await reference(s)));
  assert.ok((await s.back()).ok);
  await sleep(300);
  assert.ok(same(await s.screenshot(), await reference(s)));
  assert.equal(s.scStats.fallbacks, 0);
});

bt('screencast: no frame within the wait time -> falls back to captureScreenshot and restarts the stream', async (t) => {
  let drop = false;
  const s = await open(t, { pollMs: 0, screencastWaitMs: 400, screencastWatchdogMs: 0, dropFrames: () => drop });
  await s.navigate(url('/manual'));
  await sleep(300);
  drop = true;
  await s.resize(260, 200); // the old frame is forgotten and no new one arrives
  const t0 = Date.now();
  const shot = await s.screenshot();
  assert.deepEqual([shot.W, shot.H], [260, 200]);
  assert.ok(Date.now() - t0 >= 350, 'waited for a frame first');
  assert.equal(s.scStats.fallbacks, 1);
  drop = false;
  await waitFor(() => s.scStats.restarts >= 1 && s.latestFrame());
  const f = await s.latestFrame();
  assert.ok(same(f, await reference(s)), 'frames flow again after the restart');
});

bt('screencast: the watchdog notices a stalled stream (DOM changed, no frame) and recovers', async (t) => {
  let drop = false;
  const s = await open(t, { pollMs: 0, screencastWatchdogMs: 250, dropFrames: () => drop });
  await s.navigate(url('/manual'));
  await sleep(400);
  drop = true;
  let dirty = 0;
  s.on('dirty', () => dirty++);
  const stale = await s.screenshot();
  await s.page.evaluate(() => { window.__sbm++; window.flip(); }, undefined, { isolatedContext: false }); // a visible change whose frame is "lost"
  await waitFor(() => s.scStats.missed >= 1, 3000);
  drop = false; // the restart delivers a fresh frame
  const fresh = await waitFor(async () => {
    const f = await s.screenshot();
    return same(f, await reference(s)) && !same(f, stale) ? f : null;
  });
  assert.ok(fresh);
  assert.ok(dirty >= 1);
});

bt('screencast: close() releases waiters and stops everything', async (t) => {
  let drop = false;
  const s = await open(t, { pollMs: 0, screencastWaitMs: 5000, dropFrames: () => drop });
  await s.navigate(url('/manual'));
  await sleep(300);
  drop = true;
  await s.resize(200, 150);
  const pending = s.screenshot().then(() => 'returned', (e) => e.message);
  await sleep(100);
  const t0 = Date.now();
  await s.close();
  assert.equal(await pending, 'session closed');
  assert.ok(Date.now() - t0 < 4000);
  await assert.rejects(s.screenshot(), /not running/);
  assert.equal(await s.latestFrame(), null);
});

// Video mode (docs/video-mode.md): the capture wire format is 'jpeg' for BOTH the screencast and captureScreenshot.
bt('captureFormat jpeg: the screencast streams JPEG frames (size-checked and used) and screenshot() still returns the exact RGB size', async (t) => {
  const s = await open(t, { pollMs: 0, captureFormat: 'jpeg', jpegQuality: 70 });
  await s.navigate(url('/counter'));
  await sleep(600);
  const shot = await s.screenshot();
  assert.deepEqual([shot.W, shot.H], [320, 240]);
  assert.equal(shot.rgb.length, 320 * 240 * 3);
  assert.ok(s.frameCount > 0, 'JPEG screencast frames were accepted (jpegSize parsed them)');
  assert.equal(s.scStats.fallbacks, 0, 'no fallback: the JPEG frames were used, not dropped as the wrong size');
});

bt('setCaptureFormat switches the wire format (restarting the stream) and is a no-op when unchanged', async (t) => {
  const s = await open(t, { pollMs: 0 });
  await s.navigate(url('/counter'));
  await sleep(400);
  assert.deepEqual(s.captureFormat, { format: 'png', quality: 70 });
  assert.equal(await s.setCaptureFormat('jpeg', 70), true, 'png -> jpeg is a change');
  assert.deepEqual(s.captureFormat, { format: 'jpeg', quality: 70 });
  await sleep(500);
  const shot = await s.screenshot();
  assert.deepEqual([shot.W, shot.H], [320, 240]);
  assert.ok(s.frameCount > 0 && s.scStats.fallbacks === 0, 'the restarted stream delivers usable frames');
  assert.equal(await s.setCaptureFormat('jpeg', 70), false, 'same format/quality: no change, no restart');
  assert.equal(await s.setCaptureFormat('png'), true, 'back to png');
  await sleep(400);
  assert.deepEqual([(await s.screenshot()).W, s.H], [320, 240]);
});
