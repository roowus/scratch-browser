// The view model (resolution "Small" and zoom) wired into a real BrowserSession, mouse input and the loading signal.
// docs/view-integration.md, docs/view-model.md. Needs Chromium; runs in both capture modes (SCREENCAST=0/1).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { BrowserSession, getBrowser, closeBrowser } from '../src/session.js';
import { startCloudServer } from '../src/cloud.js';
import { LiveSession } from '../src/live.js';

const BASE = { W: 960, H: 672 };
const SMALL = { W: 480, H: 336 };

const PAGES = {
  '/grid': () => `<!doctype html><meta charset=utf-8><title>grid</title>
<body style="margin:0;background:#000"><div id=g></div><script>
const cols=60,rows=40,cell=20;window.clicks=[];const g=document.getElementById('g');
for(let i=0;i<cols*rows;i++){const b=document.createElement('div');const id=i+1;
 b.dataset.id=id;b.style.cssText='position:absolute;left:'+(i%cols)*cell+'px;top:'+Math.floor(i/cols)*cell+'px;width:'+cell+'px;height:'+cell+'px;background:rgb('+((id>>8)&255)+','+(id&255)+',128)';g.appendChild(b);}
addEventListener('click',e=>{const t=e.target.dataset&&e.target.dataset.id;clicks.push(t?+t:0)},true);
</script>`,
  '/probe': () => `<!doctype html><meta charset=utf-8><title>probe</title><body style="margin:0;background:#fff">
<div style="position:absolute;left:10px;top:10px;width:100px;height:50px;background:#f0f"></div>`,
  '/hover': () => `<!doctype html><meta charset=utf-8><title>hover</title><style>
body{margin:0;background:#fff}#a{position:absolute;left:20px;top:20px;width:100px;height:100px;background:#00f}#a:hover{background:#f00}
#b{position:absolute;left:200px;top:20px;width:100px;height:100px;background:#0a0}</style>
<div id=a></div><div id=b></div><script>
window.log=[];b.addEventListener('mouseenter',()=>log.push('enter-b'));
addEventListener('mousemove',e=>log.push('move:'+e.buttons),true);
addEventListener('mousedown',e=>log.push('down:'+e.detail),true);
addEventListener('mouseup',e=>log.push('up:'+e.buttons),true);
addEventListener('dblclick',()=>log.push('dbl'),true);
</script>`,
  '/drag': () => `<!doctype html><meta charset=utf-8><title>drag</title><body style="margin:0;background:#fff">
<div id=track style="position:absolute;left:50px;top:50px;width:600px;height:40px;background:#ddd"><div id=knob style="position:absolute;left:0;top:0;width:20px;height:40px;background:#036"></div></div>
<script>
let down=false;window.moves=0;window.knobX=0;
track.addEventListener('mousedown',e=>{down=true;});
addEventListener('mousemove',e=>{if(e.buttons===1&&down){moves++;knobX=e.clientX-50;knob.style.left=Math.max(0,Math.min(580,knobX))+'px'}},true);
addEventListener('mouseup',()=>{down=false;window.released=(window.released|0)+1},true);
</script>`,
  '/tall': () => '<!doctype html><body style="margin:0"><div style="height:30000px;background:linear-gradient(#fff,#000)"></div>',
  '/two': () => `<!doctype html><meta charset=utf-8><title>two</title><body>two</body>`,
  '/link': () => `<!doctype html><meta charset=utf-8><title>link</title><body style="margin:0"><a id=l href="/slowdoc" style="display:block;width:200px;height:100px;background:#00f">go</a>`,
  '/slowdoc': () => new Promise((r) => setTimeout(() => r('<!doctype html><title>slowdoc</title>slow'), 700)),
  '/many': () => `<!doctype html><title>many</title>${Array.from({ length: 8 }, (_, i) => `<script src="/js?i=${i}"></script>`).join('')}`,
  '/js': () => new Promise((r) => setTimeout(() => r('window.x=1'), 120)),
};

let server;
let launchError = null;
before(async () => {
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const page = PAGES[u.pathname];
    if (!page) {
      res.writeHead(404);
      return res.end('nope');
    }
    const body = await page();
    res.writeHead(200, { 'content-type': u.pathname === '/js' ? 'text/javascript' : 'text/html; charset=utf-8' });
    res.end(body);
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
  server.closeAllConnections?.();
  server.close();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const url = (p) => `http://127.0.0.1:${server.address().port}${p}`;
const bt = (name, fn) =>
  test(name, async (t) => {
    if (launchError) return t.skip(`Chromium cannot launch: ${String(launchError.message).split('\n')[0]}`);
    await fn(t);
  });

async function open(t, opts = {}, size = BASE) {
  const s = new BrowserSession({ allowPrivateNetworks: true, pollMs: 0, ...opts });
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

const inPage = (s, fn, arg) => s.page.evaluate(fn, arg, { isolatedContext: false });
const px = (shot, x, y) => [...shot.rgb.slice((y * shot.W + x) * 3, (y * shot.W + x) * 3 + 3)];
const sameColour = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

/** Screenshot until the page shows the (first-cell) colour: after navigation a screencast frame can be the blank page. */
const shotWhen = (s, pred) => waitFor(async () => {
  const shot = await s.screenshot();
  return pred(shot) ? shot : null;
});
const gridReady = (s) => shotWhen(s, (shot) => sameColour(px(shot, 2, 2), [0, 1, 128]) || shot.W < 0);

/** Bounding box of the pixels equal to `rgb`. */
function bbox(shot, rgb) {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let y = 0; y < shot.H; y++) {
    for (let x = 0; x < shot.W; x++) {
      if (sameColour(px(shot, x, y), rgb)) {
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
      }
    }
  }
  return x1 < 0 ? null : { w: x1 - x0 + 1, h: y1 - y0 + 1, x0, y0 };
}

// ---------------------------------------------------------------------------------------------------------------- view

bt('Small keeps the layout: innerWidth stays 960 while the screenshot is 480x336; Full restores', async (t) => {
  const s = await open(t);
  await s.navigate(url('/probe'));
  const v = await s.setView({ W: SMALL.W, H: SMALL.H, base: BASE });
  assert.equal(v.layout.W, 960);
  assert.deepEqual([s.W, s.H], [480, 336]);
  const inner = () => inPage(s, () => [innerWidth, innerHeight, devicePixelRatio, screen.width, screen.height]);
  assert.deepEqual(await inner(), [960, 672, 0.5, 1920, 1080], 'layout unchanged, dpr 0.5, identity screen kept');
  const shot = await s.screenshot();
  assert.deepEqual([shot.W, shot.H, shot.rgb.length], [480, 336, 480 * 336 * 3]);
  const box = await waitFor(async () => bbox(await s.screenshot(), [255, 0, 255]));
  assert.ok(Math.abs(box.w - 50) <= 1 && Math.abs(box.h - 25) <= 1, `100x50 css px box is ${box.w}x${box.h} at 1/2 scale`);
  await s.setView({ W: BASE.W, H: BASE.H, base: BASE });
  assert.deepEqual((await inner()).slice(0, 3), [960, 672, 1]);
  assert.equal((await s.screenshot()).W, 960);
});

bt('zoom 50 / 150 / 200: the layout becomes base / Z, the screenshot stays the scene size and shows the zoomed page', async (t) => {
  const s = await open(t);
  await s.navigate(url('/probe'));
  for (const z of [0.5, 1.5, 2, 1]) {
    const v = await s.setView({ W: BASE.W, H: BASE.H, base: BASE, zoom: z });
    const [iw, ih, dpr] = await inPage(s, () => [innerWidth, innerHeight, devicePixelRatio]);
    assert.equal(iw, Math.ceil(960 / z), `innerWidth at ${z}`);
    assert.equal(ih, Math.ceil(672 / z));
    assert.ok(Math.abs(dpr - z) < 1e-4);
    assert.equal(s.zoom, z);
    assert.equal(v.zoom, z);
    const shot = await s.screenshot();
    assert.deepEqual([shot.W, shot.H], [960, 672], `scene size at ${z}`);
    const box = await waitFor(async () => {
      const b = bbox(await s.screenshot(), [255, 0, 255]);
      return b && Math.abs(b.w - 100 * z) <= 1 ? b : null; // a stale picture of another zoom would have another width
    });
    assert.ok(Math.abs(box.h - 50 * z) <= 1);
  }
});

bt('zoom and Small combine; every combination gives exactly the scene size (also odd scenes)', async (t) => {
  const s = await open(t);
  await s.navigate(url('/probe'));
  for (const sc of [BASE, SMALL, { W: 481, H: 337 }, { W: 333, H: 211 }, { W: 320, H: 224 }]) {
    for (const z of [0.25, 0.5, 0.9, 1, 1.1, 1.25, 1.75, 2, 2.5, 5]) {
      await s.setView({ W: sc.W, H: sc.H, base: BASE, zoom: z });
      const shot = await s.screenshot();
      assert.deepEqual([shot.W, shot.H], [sc.W, sc.H], `${sc.W}x${sc.H} @${z}`);
    }
  }
});

bt('clicks land on the element under the clicked scene pixel at every resolution x zoom (incl. odd scene sizes)', async (t) => {
  const s = await open(t);
  await s.navigate(url('/grid'));
  await gridReady(s);
  let checked = 0;
  const combos = [];
  for (const sc of [BASE, SMALL, { W: 481, H: 337 }, { W: 333, H: 211 }]) for (const z of [0.5, 0.9, 1, 1.5, 2, 2.5]) combos.push([sc, z]);
  for (const [sc, z] of combos) {
    await s.setView({ W: sc.W, H: sc.H, base: BASE, zoom: z });
    // the picture must already show this view (the first cell is 20 css px wide: 20 * z / r device px)
    const shot = await shotWhen(s, (x) => x.W === sc.W);
    await inPage(s, () => (window.clicks.length = 0));
    const want = [];
    for (let i = 0; i < 9; i++) {
      for (let j = 0; j < 6; j++) {
        const sx = Math.round(7 + (i * (sc.W - 14)) / 8);
        const sy = Math.round(7 + (j * (sc.H - 14)) / 5);
        const c = px(shot, sx, sy);
        // only unambiguous pixels: the blue channel marks a button and the 4 neighbours show the same button
        if (c[2] !== 128 || ![[2, 0], [-2, 0], [0, 2], [0, -2]].every(([dx, dy]) => sameColour(px(shot, Math.min(sc.W - 1, Math.max(0, sx + dx)), Math.min(sc.H - 1, Math.max(0, sy + dy))), c))) continue;
        want.push((c[0] << 8) | c[1]);
        await s.click(sx, sy);
        // (consecutive samples are >= 30 scene px apart, far outside the 4 px double-click radius)
      }
    }
    const got = await inPage(s, () => window.clicks.slice());
    assert.deepEqual(got, want, `${sc.W}x${sc.H} @${z}`);
    checked += want.length;
  }
  assert.ok(checked > 200, `only ${checked} clicks were checkable`);
});

bt('scroll distance is in scene px at every view (the page moves as far as it looks)', async (t) => {
  const s = await open(t);
  await s.navigate(url('/tall'));
  await s.screenshot();
  // 100 scene px = 100 on-screen px = 100 * r / Z css px
  for (const [sc, z] of [[BASE, 1], [SMALL, 1], [BASE, 2], [BASE, 0.5], [SMALL, 2]]) {
    await s.setView({ W: sc.W, H: sc.H, base: BASE, zoom: z });
    await inPage(s, () => scrollTo(0, 0));
    await s.scroll(10, 10, 100);
    const want = (100 * (BASE.W / sc.W)) / z;
    // smooth scrolling animates with compositor frames (a screenshot produces them): wait for the end
    let y = 0;
    await waitFor(async () => {
      await s.screenshot();
      y = await inPage(s, () => scrollY);
      return Math.abs(y - want) <= 1;
    }, 3000).catch(() => assert.fail(`scrollY ${y}, want ${want} (${sc.W} @${z})`));
    await sleep(200);
    assert.ok(Math.abs((await inPage(s, () => scrollY)) - want) <= 1, 'and it stays there (no overshoot)');
  }
});

bt('rapid switching: 40 quick toggles never produce a screenshot of the wrong size and settle in the last view', async (t) => {
  const s = await open(t);
  await s.navigate(url('/probe'));
  const shots = [];
  const views = [];
  const sets = [];
  for (let i = 0; i < 40; i++) {
    const v = { W: i % 2 ? SMALL.W : BASE.W, H: i % 2 ? SMALL.H : BASE.H, base: BASE, zoom: [1, 2, 1, 0.5][i % 4] };
    views.push(v);
    sets.push(s.setView(v));
    if (i % 3 === 0) shots.push(s.screenshot());
    if (i % 7 === 0) await sleep(15);
  }
  await Promise.all(sets);
  for (const shot of await Promise.all(shots)) {
    assert.ok((shot.W === 960 && shot.H === 672) || (shot.W === 480 && shot.H === 336), `wrong size ${shot.W}x${shot.H}`);
    assert.equal(shot.rgb.length, shot.W * shot.H * 3);
  }
  const last = views[39];
  const [iw, dpr] = await inPage(s, () => [innerWidth, devicePixelRatio]);
  assert.equal(iw, Math.ceil(960 / last.zoom));
  assert.ok(Math.abs(dpr - last.zoom / (960 / last.W)) < 1e-4);
  const shot = await s.screenshot();
  assert.deepEqual([shot.W, shot.H], [last.W, last.H]);
  const box = await waitFor(async () => {
    const b = bbox(await s.screenshot(), [255, 0, 255]);
    const d = last.zoom / (960 / last.W);
    return b && Math.abs(b.w - 100 * d) <= 1 ? b : null;
  });
  assert.ok(box);
});

bt('the page.screenshot fallback is also exactly the scene (Small, zoom, odd sizes) and shows the right content', async (t) => {
  const s = await open(t, { noCdpShot: true });
  await s.navigate(url('/probe'));
  for (const [sc, z] of [[BASE, 1], [SMALL, 1], [BASE, 1.5], [{ W: 481, H: 337 }, 2], [SMALL, 0.5]]) {
    await s.setView({ W: sc.W, H: sc.H, base: BASE, zoom: z });
    const shot = await waitFor(async () => {
      const x = await s.screenshot();
      return sameColour(px(x, Math.round(20 * z * (sc.W / 960)), Math.round(20 * z * (sc.W / 960))), [255, 0, 255]) ? x : null;
    });
    assert.deepEqual([shot.W, shot.H], [sc.W, sc.H]);
    const box = bbox(shot, [255, 0, 255]);
    const d = z * (sc.W / 960);
    assert.ok(Math.abs(box.w - 100 * d) <= 3, `box ${box.w} vs ${100 * d} (${sc.W} @${z})`);
  }
});

bt('screencast + view: frames only for the identity view, polled captures otherwise, and back', async (t) => {
  const s = await open(t, { screencast: true });
  await s.navigate(url('/probe'));
  await shotWhen(s, (x) => sameColour(px(x, 20, 20), [255, 0, 255]));
  const f0 = s.frameCount;
  assert.ok(f0 > 0, 'identity view uses the screencast');
  await s.setView({ W: SMALL.W, H: SMALL.H, base: BASE });
  const before = s.scStats.frames;
  let shot = await shotWhen(s, (x) => sameColour(px(x, 10, 10), [255, 0, 255]));
  assert.deepEqual([shot.W, shot.H], [480, 336]);
  await sleep(150);
  assert.equal(s.scStats.frames, before, 'no screencast frames are taken or kept while Small');
  await s.setView({ W: BASE.W, H: BASE.H, base: BASE, zoom: 2 });
  shot = await s.screenshot();
  assert.deepEqual([shot.W, shot.H], [960, 672]);
  await s.setView({ W: BASE.W, H: BASE.H, base: BASE, zoom: 1 });
  shot = await shotWhen(s, (x) => sameColour(px(x, 20, 20), [255, 0, 255]));
  assert.deepEqual([shot.W, shot.H], [960, 672]);
  assert.ok(s.frameCount > f0, 'the screencast is running again in the identity view');
});

bt('the identity screen survives setView (fingerprint) and the view survives a navigation', async (t) => {
  const s = await open(t);
  await s.navigate(url('/probe'));
  await s.setView({ W: SMALL.W, H: SMALL.H, base: BASE, zoom: 1.25 });
  await s.navigate(url('/two'));
  const info = await inPage(s, () => [innerWidth, screen.width, screen.height, screen.availWidth]);
  assert.equal(info[0], 768);
  assert.deepEqual(info.slice(1, 3), [1920, 1080]);
  const shot = await s.screenshot();
  assert.deepEqual([shot.W, shot.H], [480, 336]);
});

// ---------------------------------------------------------------------------------------------------------------- mouse

bt('mouse move: :hover style and a mouseenter handler fire from m, with no button down', async (t) => {
  const s = await open(t);
  await s.navigate(url('/hover'));
  await shotWhen(s, (x) => sameColour(px(x, 50, 50), [0, 0, 255]));
  let dirty = 0;
  s.on('dirty', () => dirty++);
  await s.mouseMove(50, 50);
  const hot = await shotWhen(s, (x) => sameColour(px(x, 50, 50), [255, 0, 0]));
  assert.ok(hot, ':hover turned the box red');
  await waitFor(() => dirty > 0); // a mouse move always marks the page dirty (debounced)
  await s.mouseMove(250, 50);
  const log = await inPage(s, () => window.log);
  assert.ok(log.includes('enter-b'), JSON.stringify(log));
  assert.ok(log.every((e) => !e.startsWith('move:') || e === 'move:0'), 'no button is reported down');
  await shotWhen(s, (x) => sameColour(px(x, 50, 50), [0, 0, 255]));
});

bt('mouse move works in Small and zoomed views (scene px -> css px)', async (t) => {
  const s = await open(t);
  await s.navigate(url('/hover'));
  await s.setView({ W: SMALL.W, H: SMALL.H, base: BASE, zoom: 2 }); // 1 scene px = 1 css px here (r 2 / Z 2)
  await s.mouseMove(250, 50);
  assert.ok((await inPage(s, () => window.log)).includes('enter-b'));
});

bt('drag through d / m / u moves a slider knob, with interpolated moves for long jumps', async (t) => {
  const s = await open(t);
  await s.navigate(url('/drag'));
  await shotWhen(s, (x) => sameColour(px(x, 60, 60), [0, 0x33, 0x66]) || sameColour(px(x, 52, 60), [0, 0x33, 0x66]));
  await s.mouseDown(60, 70);
  await s.mouseMove(300, 70); // one 240 px jump
  const moves = await inPage(s, () => window.moves);
  assert.ok(moves >= 5, `the jump was interpolated (${moves} move events)`);
  await s.mouseMove(450, 75);
  await s.mouseUp(450, 75);
  assert.equal(await inPage(s, () => window.released), 1);
  const x = await inPage(s, () => window.knobX);
  assert.equal(x, 450 - 50);
  const after = await inPage(s, () => window.moves);
  await s.mouseMove(100, 70);
  assert.equal(await inPage(s, () => window.moves), after, 'moving after the release does not drag');
  const shot = await shotWhen(s, (img) => sameColour(px(img, 50 + 400 + 10, 60), [0, 0x33, 0x66]));
  assert.ok(shot);
});

bt('double click: two downs within 400 ms and 4 px are clickCount 2; a later one is not', async (t) => {
  const s = await open(t);
  await s.navigate(url('/hover'));
  await s.mouseDown(50, 50); await s.mouseUp(50, 50);
  await s.mouseDown(52, 51); await s.mouseUp(52, 51);
  let log = await inPage(s, () => window.log.filter((e) => e.startsWith('down') || e === 'dbl'));
  assert.deepEqual(log, ['down:1', 'down:2', 'dbl']);
  await sleep(500);
  await inPage(s, () => (window.log.length = 0));
  await s.mouseDown(50, 50); await s.mouseUp(50, 50);
  await sleep(500);
  await s.mouseDown(50, 50); await s.mouseUp(50, 50);
  await sleep(10);
  await s.mouseDown(80, 80); await s.mouseUp(80, 80); // far away: a new click
  log = await inPage(s, () => window.log.filter((e) => e.startsWith('down') || e === 'dbl'));
  assert.deepEqual(log, ['down:1', 'down:1', 'down:1']);
  // legacy click() is a press + release and also double-clicks
  await sleep(500);
  await inPage(s, () => (window.log.length = 0));
  await s.click(50, 50);
  await s.click(50, 50);
  assert.deepEqual(await inPage(s, () => window.log.filter((e) => e.startsWith('down') || e === 'dbl')), ['down:1', 'down:2', 'dbl']);
});

bt('a d while the button is down releases first', async (t) => {
  const s = await open(t);
  await s.navigate(url('/hover'));
  await s.mouseDown(50, 50);
  await s.mouseDown(300, 300);
  const log = await inPage(s, () => window.log.filter((e) => e.startsWith('down') || e.startsWith('up')));
  assert.deepEqual(log, ['down:1', 'up:0', 'down:1']);
  await s.mouseUp(300, 300);
});

bt('stuck button: a button held for mouseHoldMs without any mouse event is released', async (t) => {
  const s = await open(t, { mouseHoldMs: 300 });
  await s.navigate(url('/hover'));
  await s.mouseDown(50, 50);
  await sleep(150);
  await s.mouseMove(60, 60); // an event restarts the clock
  await sleep(200);
  assert.equal((await inPage(s, () => window.log.filter((e) => e.startsWith('up')))).length, 0, 'still held');
  await waitFor(async () => (await inPage(s, () => window.log.filter((e) => e.startsWith('up')))).length === 1, 1500);
  await s.mouseMove(70, 70);
  const log = await inPage(s, () => window.log);
  assert.equal(log[log.length - 1], 'move:0', 'moves after the auto release have no button');
  await s.mouseUp(70, 70); // a late u is harmless
  assert.equal((await inPage(s, () => window.log.filter((e) => e.startsWith('up')))).length, 1);
});

bt('a held button is released on navigation, on a view change and on close', async (t) => {
  const s = await open(t);
  await s.navigate(url('/hover'));
  await s.mouseDown(50, 50);
  await s.setView({ W: SMALL.W, H: SMALL.H, base: BASE });
  assert.deepEqual(await inPage(s, () => window.log.filter((e) => e.startsWith('up'))), ['up:0'], 'released by the view change');
  await s.mouseDown(20, 20);
  const r = await s.navigate(url('/two'));
  assert.equal(r.ok, true, r.error);
  await s.mouseMove(40, 40);
  assert.equal((await s.page.evaluate(() => 1)), 1);
  // the new page never saw a held button
  await s.navigate(url('/hover'));
  await s.mouseMove(60, 60);
  assert.ok((await inPage(s, () => window.log)).every((e) => e !== 'move:1'));

  const s2 = await open(t);
  await s2.navigate(url('/hover'));
  await s2.mouseDown(50, 50);
  await s2.close();
  await assert.rejects(() => s2.mouseMove(1, 1), /not running/);
});

bt('mouse events are serialised in order even when issued without awaiting', async (t) => {
  const s = await open(t);
  await s.navigate(url('/hover'));
  await Promise.all([s.mouseDown(50, 50), s.mouseMove(60, 60), s.mouseMove(70, 70), s.mouseUp(70, 70)]);
  const log = await inPage(s, () => window.log.filter((e) => /^(down|up|move:1)/.test(e)));
  assert.equal(log[0], 'down:1');
  assert.equal(log[log.length - 1], 'up:0');
  assert.ok(log.includes('move:1'));
});

// ---------------------------------------------------------------------------------------------------------------- loading

bt('status starts with "loading " during a navigation (with a monotonic percentage when requests are counted) and not afterwards', async (t) => {
  const s = await open(t);
  const seen = [];
  s.on('status', (x) => seen.push(x));
  const nav = s.navigate(url('/many'));
  await waitFor(() => seen.some((x) => x.startsWith('loading ')));
  assert.ok(s.status().startsWith('loading '), s.status());
  assert.ok(s.status().endsWith(url('/many')) || /^loading \d+% http/.test(s.status()), s.status());
  const r = await nav;
  assert.equal(r.ok, true, r.error);
  await waitFor(() => !s.status().startsWith('loading '));
  const loading = seen.filter((x) => x.startsWith('loading '));
  const pcts = loading.map((x) => /^loading (\d+)% /.exec(x)?.[1]).filter(Boolean).map(Number);
  for (let i = 1; i < pcts.length; i++) assert.ok(pcts[i] > pcts[i - 1], `monotonic ${pcts}`);
  assert.ok(pcts.every((p) => p <= 90 && p % 5 === 0), `capped at 90: ${pcts}`);
  assert.ok(!seen[seen.length - 1].startsWith('loading '), 'the last status is the loaded page');
  assert.match(seen[seen.length - 1], /^many - http/);
});

bt('a navigation started by a click on a link is "loading" too, and it ends', async (t) => {
  const s = await open(t);
  await s.navigate(url('/link'));
  await s.mouseDown(50, 50);
  await s.mouseUp(50, 50);
  await waitFor(() => s.status().startsWith('loading '));
  await waitFor(() => s.status().startsWith('slowdoc'));
  assert.ok(!s.status().startsWith('loading '));
});

// ---------------------------------------------------------------------------------------------------------------- idle

bt('captures do not keep a session alive: an unattended page that keeps changing still idles out', async (t) => {
  const s = new BrowserSession({ allowPrivateNetworks: true, pollMs: 20, pollAlways: true, idleTimeoutMs: 500 });
  t.after(() => s.close());
  await s.start(BASE);
  const closed = once(s, 'close');
  const t0 = Date.now();
  const loop = (async () => {
    while (!s.closed) {
      await s.screenshot().catch(() => {}); // what LiveSession does on every dirty event
      await sleep(20);
    }
  })();
  const [reason] = await closed;
  await loop;
  assert.equal(reason, 'idle timeout');
  assert.ok(Date.now() - t0 < 2500, `closed after ${Date.now() - t0} ms`);
});

bt('a client that connects, sends its hello and goes silent: the session closes itself, then the cloud connection, and the slot is released', async (t) => {
  let live;
  let connClosed = 0; // index.js decrements its active-session counter in exactly this handler
  const server = await startCloudServer({
    port: 0,
    onConnection: (conn) => {
      conn.on('close', () => connClosed++);
      live = new LiveSession(conn, { settleMs: 0, sessionOptions: { allowPrivateNetworks: true, idleTimeoutMs: 700, pollMs: 30, pollAlways: true } });
    },
  });
  t.after(() => server.close());
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  t.after(() => ws.terminate());
  await once(ws, 'open');
  ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 't' }) + '\n');
  ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: '1,h,1,320,240,3' }) + '\n');
  await waitFor(() => live?.started);
  const wsClosed = once(ws, 'close');
  const t0 = Date.now();
  // the client never acks, never sends anything else (a half-open socket looks exactly like this)
  await waitFor(() => connClosed === 1, 6000);
  assert.ok(live.closed);
  assert.ok(Date.now() - t0 < 5000);
  await wsClosed;
});
