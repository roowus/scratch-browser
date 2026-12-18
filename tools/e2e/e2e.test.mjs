// End-to-end test of scratch/browser against a fake protocol server, in the real TurboWarp player.
// run:  export PATH=$HOME/.local/opt/node/bin:$HOME/.local/opt/goboscript:$PATH LD_LIBRARY_PATH=$HOME/.local/opt/chromium-libs/usr/lib/x86_64-linux-gnu
//       node --test tools/e2e/e2e.test.mjs        (about 35 s; needs internet for turbowarp.org; artefacts in $E2E_OUT or /tmp/e2e-out)
// env:  GOBOSCRIPT=/path/to/goboscript, HEADED=1 to watch, DEBUG=1 for page console output
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { buildBrowserProject } from './sb3.mjs';
import { FakeServer, blank, crop, diffStats, fillRect, launchBrowser, makeScene, openPlayer, readStage, sleep } from './harness.mjs';
import { startCloudServer } from '../../server/src/cloud.js';
import { LiveSession } from '../../server/src/live.js';
import { BrowserSession } from '../../server/src/session.js';
import { startFixture } from '../../server/test/fixtures/site.js';

const OUT = process.env.E2E_OUT ?? path.join(os.tmpdir(), 'e2e-out');
const HERE = path.dirname(fileURLToPath(import.meta.url));
fs.mkdirSync(OUT, { recursive: true });
const BAR = 48; // keep in sync with BAR in scratch/browser/main.gs
const STAGE_W = 960;
const STAGE_H = 720;
const MAE_LIMIT = 3; // mean abs error per channel (0..255) accepted in the page area


// ---- chrome bar geometry (keep in sync with btn_x / btn_w in scratch/browser/main.gs; docs/project-ui.md).
// There is no Small | Full switch and no Video button any more: both live in the settings panel (Detail / Video rows).
const BTN = { back: [6, 32], fwd: [42, 32], reload: [78, 32], field: [116, 578], type: [702, 52], zout: [760, 32], zpct: [796, 52], zin: [852, 32], gear: [890, 60] };
const cx = (name) => BTN[name][0] + BTN[name][1] / 2; // centre of a button, stage px
const LOAD_Y = 42; // loading bar rows 42..45
const px = (stage, x, y) => [...stage.data.subarray((y * STAGE_W + x) * 3, (y * STAGE_W + x) * 3 + 3)];
const near = (a, rgb, tol = 4) => a.every((v, i) => Math.abs(v - ((rgb >> (16 - 8 * i)) & 255)) <= tol);
const region = (stage, x0, y0, w, h) => {
  const out = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) stage.data.copy(out, y * w * 3, ((y0 + y) * STAGE_W + x0) * 3, ((y0 + y) * STAGE_W + x0 + w) * 3);
  return out;
};
const barStrip = (stage) => region(stage, 0, LOAD_Y - 1, STAGE_W, 6); // the loading bar and its margin
// ---- settings panel geometry (keep in sync with MENU_* in scratch/browser/main.gs); rows are 36 high
const MENU = { x: 270, y: 120, w: 420, minus: [270 + 300 + 18, 0], plus: [270 + 344 + 18, 0], rowY: (k) => 120 + 48 + (k - 1) * 44 };
const C_BAR = 0xd0d4da;
const C_BTN = 0xf4f5f7;
const C_ACTIVE = 0x2b2f36;
const C_TRACK = 0xb4bac4;
const C_PROG = 0x1f6fea;
const C_FIELD = 0xffffff;

let browser;
let sb3;
before(async () => {
  sb3 = await buildBrowserProject({ out: path.join(OUT, 'browser.sb3') });
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
});

const save = (name, png) => fs.writeFileSync(path.join(OUT, name), png);
const pageArea = (stage) => crop(stage.data, stage.W, BAR, stage.H - BAR);

describe('with a server', () => {
  let server;
  let player;
  let box;
  let frame1; // stage pixels after the first frame
  const scene1 = makeScene(960, 672);

  before(async () => {
    server = new FakeServer();
    await server.start();
    player = await openPlayer(browser, sb3, server.port);
    box = await player.canvas.boundingBox();
  });
  after(async () => {
    await player.context?.close();
    await server.stop();
  });

  test('(a) hello arrives with W,H and ids start at 1', async () => {
    const h = await server.nextEvent((e) => e.type === 'h');
    assert.deepEqual(h.args, ['1', '960', '672', '3', '100'], 'ver, W, H, the ring size K = 3 and the zoom');
    assert.equal(server.K, 3);
    assert.equal(h.id, 1);
    assert.deepEqual(server.viewport, { W: 960, H: 672 });
  });

  test('(b) a frame from the server appears in the page area; (d) ack has the right seq', async () => {
    await server.waitFor(() => server.acked >= 1, 30000, 'ack of frame 1');
    const a = await server.nextEvent((e) => e.type === 'a');
    assert.deepEqual(a.args, ['1']);
    await sleep(300);
    const stage = await readStage(player.canvas);
    save('frame1.png', stage.png);
    assert.equal(stage.W, STAGE_W);
    assert.equal(stage.H, STAGE_H);
    frame1 = stage;
    const st = diffStats(pageArea(stage), scene1);
    console.log(`frame 1: payload ${server.sentFrames[0].digits} digits, MAE ${st.mae.toFixed(3)}, bad(>32) ${st.badPct.toFixed(3)}%`);
    assert.ok(st.mae < MAE_LIMIT, `mean abs error ${st.mae}`);
    // 1px high-contrast stripes legitimately blend ~20% into their neighbours (round pen caps, docs/design-notes.md)
    assert.ok(st.badPct < 3, `bad pixels ${st.badPct}%`);
    // the chrome bar is drawn too, in the light grey bar colour (sampled in the left margin of the bar)
    const o = (24 * STAGE_W + 2) * 3;
    assert.ok(Math.abs(stage.data[o] - 0xd0) < 3 && Math.abs(stage.data[o + 1] - 0xd4) < 3 && Math.abs(stage.data[o + 2] - 0xda) < 3, 'bar colour');
  });

  test('(c) an incremental frame changes only the targeted pixels', async () => {
    const scene2 = Buffer.from(scene1);
    const patch = { x: 700, y: 330, w: 150, h: 90 }; // scene coordinates, in an empty area
    fillRect(scene2, 960, 672, patch.x, patch.y, patch.w, patch.h, 0xff8000);
    fillRect(scene2, 960, 672, patch.x + 20, patch.y + 20, 60, 1, 0x000000);
    const seq = await server.sendRaster(scene2);
    await sleep(300);
    assert.equal(server.sentFrames.at(-1).clear, false);
    assert.ok(server.sentFrames.at(-1).digits < 5000, 'incremental frame must be small');
    const stage = await readStage(player.canvas);
    save('frame2.png', stage.png);
    const st = diffStats(pageArea(stage), scene2);
    console.log(`frame 2 (seq ${seq}): payload ${server.sentFrames.at(-1).digits} digits, MAE ${st.mae.toFixed(3)}`);
    assert.ok(st.mae < MAE_LIMIT, `mean abs error ${st.mae}`);
    // outside the patch (+3 px margin for pen caps, +BAR) the stage must be byte-identical to after frame 1
    let changedOutside = 0;
    let changedInside = 0;
    for (let y = 0; y < STAGE_H; y++)
      for (let x = 0; x < STAGE_W; x++) {
        const o = (y * STAGE_W + x) * 3;
        const same = stage.data[o] === frame1.data[o] && stage.data[o + 1] === frame1.data[o + 1] && stage.data[o + 2] === frame1.data[o + 2];
        const inside = x >= patch.x - 3 && x < patch.x + patch.w + 3 && y >= BAR + patch.y - 3 && y < BAR + patch.y + patch.h + 3;
        if (!same) inside ? changedInside++ : changedOutside++;
      }
    assert.equal(changedOutside, 0, 'pixels changed outside the patch');
    assert.ok(changedInside > patch.w * patch.h * 0.9, `only ${changedInside} pixels changed inside the patch`);
    const a = await server.nextEvent((e) => e.type === 'a' && Number(e.args[0]) === seq);
    assert.ok(a);
  });

  test('ring: many small diffs written back to back (K-1 = 2 in flight) end up pixel-identical to the same frames sent one at a time', async () => {
    const region = { x: 400, y: 300, w: 250, h: 150 }; // empty in makeScene and untouched by the other tests
    const frames = [];
    for (let n = 1; n <= 60; n++) {
      const r = Buffer.from(scene1);
      fillRect(r, 960, 672, region.x + ((n * 13) % 200), region.y + ((n * 7) % 110), 40, 20, 0x202020 + n * 0x030507);
      fillRect(r, 960, 672, region.x + ((n * 29) % 240), region.y + ((n * 17) % 148), 8, 1, 0x000000 + n * 0x010305);
      frames.push(r);
    }
    server.cursor = server.events.length;
    const run = async (pipelined) => {
      await server.sendRaster(scene1, { clear: true }); // identical start: erase all, draw the scene
      const t0 = Date.now();
      for (const r of frames) await server.sendRaster(r, { waitAck: !pipelined });
      await server.waitFor(() => server.acked >= server.seq, 30000, 'ack of the last frame');
      const ms = Date.now() - t0;
      await sleep(400);
      return { stage: await readStage(player.canvas), ms };
    };
    server.maxUnacked = 0;
    const piped = await run(true);
    const maxPiped = server.maxUnacked;
    const serial = await run(false);
    save('stream-pipelined.png', piped.stage.png);
    const st = diffStats(pageArea(piped.stage), frames.at(-1));
    console.log(`60 small frames: pipelined ${piped.ms} ms (${((60 * 1000) / piped.ms).toFixed(1)} frames/s, up to ${maxPiped} unacked), serial ${serial.ms} ms (${((60 * 1000) / serial.ms).toFixed(1)} frames/s); MAE vs the server picture ${st.mae.toFixed(3)}`);
    assert.equal(maxPiped, 2, 'the ring was really used: K-1 = 2 frames in flight');
    assert.ok(st.mae < MAE_LIMIT, `mean abs error ${st.mae}`);
    assert.equal(Buffer.compare(piped.stage.data, serial.stage.data), 0, 'the pipelined stage is byte-identical to the one-at-a-time stage: no frame lost, repeated or reordered');
    assert.equal(server.events.slice(server.cursor).filter((e) => e.type === 'x').length, 0, 'a jump of 2 is inside the window: no resync');
  });

  test('newest-frame-wins: a backlog of self-contained (video-style) frames is skipped to the newest -- no intermediate ack, no resync', async () => {
    // The user report: when frames arrive faster than the render loop draws them, the project replayed the backlog
    // in order, showing stale frames. When the NEWEST waiting frame is self-contained (flags bit2, docs/pipeline.md:
    // every video-tier frame), it must ack the whole backlog and draw ONLY that frame -- "finish drawing the current
    // frame, then skip straight to the newest complete frame" -- and NOT ask for a resync (nothing is missing).
    const heavy = (t) => {
      // a full-coverage picture of 8064 runs (672 rows x 12 bands of 80 px, distinct colours): slow enough to draw
      // (~24k pen operations) that the project is busy with frame A when the backlog lands
      const b = Buffer.alloc(960 * 672 * 3);
      for (let y = 0; y < 672; y++)
        for (let s = 0; s < 12; s++) fillRect(b, 960, 672, s * 80, y, 80, 1, (t * 0x2a2a2a + s * 0x1d1d1d + y * 0x000707) % 0xffffff);
      return b;
    };
    server.cursor = server.events.length;
    const rA = heavy(1);
    await server.sendRaster(rA, { clear: true, sc: true, waitAck: false }); // the frame the project starts drawing
    await sleep(250); // the loop took it (a self-contained frame is acked BEFORE it is drawn) and is busy now
    const rB = heavy(2);
    const rC = heavy(3);
    const t0 = Date.now();
    const seqC = await server.sendRasterPair(rB, rC); // ONE WebSocket message: an atomic jump of 2, both slots valid
    await server.waitFor(() => server.acked >= seqC, 30000, 'ack of the newest frame');
    const ackMs = Date.now() - t0;
    let stage;
    for (let i = 0; i < 40; i++) {
      await sleep(200);
      stage = await readStage(player.canvas);
      if (diffStats(pageArea(stage), rC).mae < MAE_LIMIT) break;
    }
    save('newest-frame.png', stage.png);
    const st = diffStats(pageArea(stage), rC);
    const stB = diffStats(pageArea(stage), rB);
    console.log(`newest-frame-wins: acked ${server.acked}/${server.seq}, newest ack ${ackMs} ms after the backlog landed, stage MAE vs NEWEST ${st.mae.toFixed(3)}, vs the skipped middle frame ${stB.mae.toFixed(3)}`);
    assert.ok(st.mae < MAE_LIMIT, `the stage shows the NEWEST frame (MAE vs newest ${st.mae.toFixed(3)}, vs the skipped middle ${stB.mae.toFixed(3)})`);
    const evs = server.eventsSince(server.cursor);
    assert.equal(evs.some((e) => e.type === 'x'), false, 'no resync: the newest frame was complete, so no x event (no resync storm)');
    assert.equal(evs.some((e) => e.type === 'a' && Number(e.args[0]) === seqC - 1), false, 'the middle frame was never acked: the backlog was skipped, not replayed');
  });

  test('(e) a click in the page area sends d,x,y then u,x,y in scene px (and no legacy c)', async () => {
    server.cursor = server.events.length;
    for (const [cx, cy] of [[100, 200], [480, 400], [859, 719], [1, BAR + 1]]) {
      await player.page.mouse.move(box.x + cx, box.y + cy);
      await player.page.mouse.down();
      await sleep(80);
      await player.page.mouse.up();
      const d = await server.nextEvent((e) => e.type === 'd');
      const u = await server.nextEvent((e) => e.type === 'u');
      const [x, y] = d.args.map(Number);
      console.log(`click stage (${cx},${cy}) -> d,${x},${y} u,${u.args}`);
      assert.ok(Math.abs(x - cx) <= 1 && Math.abs(y - (cy - BAR)) <= 1, `expected ~(${cx},${cy - BAR}) got (${x},${y})`);
      assert.deepEqual(u.args, d.args, 'released where it was pressed');
      await sleep(100);
    }
    assert.equal(server.eventsSince(server.cursor, 'c').length, 0, 'page clicks are d+u now, never c');
  });

  test('(g) quick clicks all arrive in order, exactly once, through the rolling list', async () => {
    server.cursor = server.events.length;
    server.rawWrites.length = 0;
    const pts = [[50, 100], [150, 150], [250, 200], [350, 250], [450, 300], [550, 350]];
    for (const [cx, cy] of pts) {
      await player.page.mouse.move(box.x + cx, box.y + cy);
      await player.page.mouse.down();
      await sleep(30);
      await player.page.mouse.up();
      await sleep(25);
    }
    const ends = () => server.eventsSince(server.cursor, 'd', 'u');
    await server.waitFor(() => ends().length >= 2 * pts.length, 8000, 'all clicks');
    await sleep(500);
    const clicks = ends().filter((e) => e.type === 'd').map((e) => e.args.map(Number));
    assert.equal(clicks.length, pts.length, `got ${JSON.stringify(clicks)}`);
    assert.deepEqual(ends().map((e) => e.type), pts.flatMap(() => ['d', 'u']), 'd and u alternate, once each');
    clicks.forEach(([x, y], i) => assert.ok(Math.abs(x - pts[i][0]) <= 1 && Math.abs(y - (pts[i][1] - BAR)) <= 1, `click ${i}: ${x},${y}`));
    const ids = server.events.slice(server.cursor).map((e) => e.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    assert.equal(new Set(ids).size, ids.length);
    // the rolling list really did repeat events (the server had to dedupe)
    const rawEvents = server.rawWrites.flatMap((w) => w.split('¦')).filter((s) => s !== '');
    console.log(`${server.rawWrites.length} writes to in carried ${rawEvents.length} event copies for ${ids.length} distinct events`);
    assert.ok(rawEvents.length >= ids.length);
    for (const w of server.rawWrites) assert.ok(w.split('¦').length <= 8);
  });

  test('a press and release with no delay at all (faster than a frame) is still sent as d + u', async () => {
    server.cursor = server.events.length;
    for (const [cx, cy] of [[333, 222], [777, 555]]) {
      await player.page.mouse.move(box.x + cx, box.y + cy);
      await sleep(250);
      await player.page.mouse.down();
      await player.page.mouse.up();
      await sleep(600);
      const evs = server.eventsSince(server.cursor, 'd', 'u');
      server.cursor = server.events.length;
      assert.deepEqual(evs.map((e) => e.type), ['d', 'u'], `click at ${cx},${cy}: ${JSON.stringify(evs.map((e) => e.raw))}`);
      assert.ok(Math.abs(Number(evs[0].args[0]) - cx) <= 1 && Math.abs(Number(evs[0].args[1]) - (cy - BAR)) <= 1);
    }
  });

  test('(f) typing a URL in the URL bar produces n,<url>', async () => {
    await player.page.mouse.click(box.x + 400, box.y + 24); // the URL field
    const input = player.page.locator('[class*=question] input, input[class*=question]').first();
    await input.waitFor({ state: 'visible', timeout: 10000 });
    const url = 'https://example.com/a,b?q=1&r=x y';
    await input.fill(url);
    await player.page.keyboard.press('Enter');
    const ev = await server.nextEvent((e) => e.type === 'n');
    assert.deepEqual(ev.args, [url]);
  });

  test('typing text with the Type button produces t,<text>', async () => {
    await player.page.mouse.click(box.x + cx('type'), box.y + 24); // Type
    const input = player.page.locator('[class*=question] input, input[class*=question]').first();
    await input.waitFor({ state: 'visible', timeout: 10000 });
    await input.fill('hello, world');
    await player.page.keyboard.press('Enter');
    const ev = await server.nextEvent((e) => e.type === 't');
    assert.deepEqual(ev.args, ['hello, world']);
  });

  test('the ask prompt eats keys while open, and only Enter (or the x) closes it (the "arrows do nothing" trap)', async () => {
    await player.page.mouse.click(box.x + cx('field'), box.y + 24); // open the URL ask box
    const input = player.page.locator('[class*=question] input, input[class*=question]').first();
    await input.waitFor({ state: 'visible', timeout: 10000 });
    server.cursor = server.events.length;
    await player.page.keyboard.press('ArrowDown', { delay: 60 });
    await sleep(400);
    assert.equal(server.eventsSince(server.cursor, 's').length, 0, 'while the ask box is open, arrow keys go into the prompt: no scroll');
    await player.page.keyboard.press('Escape', { delay: 60 }); // TurboWarp quirk: Escape does NOT close the prompt
    await sleep(400);
    assert.equal(await input.isVisible(), true, 'the prompt is still open after Escape, still eating every key');
    await player.page.keyboard.press('Enter', { delay: 60 }); // the way out (empty input: no n event)
    await input.waitFor({ state: 'hidden', timeout: 5000 });
    await sleep(400);
    server.cursor = server.events.length;
    await player.page.keyboard.press('ArrowDown', { delay: 60 });
    await sleep(400);
    assert.equal(server.eventsSince(server.cursor, 's').length, 1, 'after the prompt is closed, the arrows scroll again');
  });

  test('toolbar buttons send b, f and r (there are no scroll buttons any more)', async () => {
    for (const [cx, type] of [[22, 'b'], [58, 'f'], [94, 'r']]) {
      await player.page.mouse.click(box.x + cx, box.y + 24);
      const ev = await server.nextEvent((e) => e.type === type);
      assert.deepEqual(ev.args, []);
    }
    // the old scroll buttons are gone: clicking where they used to be (the zoom group / field now) sends no s
    server.cursor = server.events.length;
    await player.page.mouse.click(box.x + cx('zout'), box.y + 24); // now the zoom - button
    await sleep(250);
    assert.equal(server.eventsSince(server.cursor, 's').length, 0, 'no scroll button there any more');
    assert.equal(server.eventsSince(server.cursor, 'z').length, 1, 'it is the zoom button');
    await player.page.mouse.click(box.x + cx('zpct'), box.y + 24); // back to 100 for the tests below
    await sleep(250);
  });

  test('keys: arrows scroll, plain keys are HELD (kd on press, ku on release)', async () => {
    await player.page.mouse.move(box.x + 300, box.y + 300);
    await player.page.keyboard.press('ArrowDown', { delay: 60 });
    assert.deepEqual((await server.nextEvent((e) => e.type === 's')).args, ['480', '336', '100']);
    await player.page.keyboard.press('ArrowUp', { delay: 60 });
    assert.deepEqual((await server.nextEvent((e) => e.type === 's')).args, ['480', '336', '-100']);
    // up / down arrow are scroll keys: they never send kd / ku (or k), only s
    await sleep(300);
    assert.equal(server.eventsSince(server.cursor, 'kd', 'ku').length, 0, 'the scroll arrows send no key events');
    server.cursor = server.events.length;
    for (const [key, name] of [['a', 'a'], ['Enter', 'enter'], ['Backspace', 'backspace'], [' ', 'space'], ['ArrowLeft', 'left arrow'], ['PageDown', 'page down'], ['Escape', 'escape'], ['PageUp', 'page up'], ['Home', 'home'], ['End', 'end'], ['Delete', 'delete'], ['7', '7']]) {
      server.cursor = server.events.length;
      await player.page.keyboard.press(key, { delay: 60 });
      await sleep(300);
      const evs = server.events.slice(server.cursor).filter((e) => ['k', 'kd', 'ku', 's'].includes(e.type));
      console.log(`key ${JSON.stringify(key)} ->`, evs.map((e) => e.raw.replace(/^\d+,/, '')).join(' | ') || '(nothing)');
      if (name !== 'page down' && name !== 'page up') {
        assert.deepEqual(evs.map((e) => [e.type, e.args[0]]), [['kd', name], ['ku', name]], `a plain press of ${key} is held: kd then ku`);
      } else {
        // page up / page down are scroll keys like the arrows, but a press shorter than a poll can arrive as a bare
        // k press (the hat's fallback for a tap the poll never saw) -- both are fine, what matters is s
        assert.ok(evs.some((e) => e.type === 's'), `page down/up must scroll, got ${evs.map((e) => e.raw)}`);
      }
    }
    server.cursor = server.events.length;
    await player.page.keyboard.press('a', { delay: 60 });
    assert.deepEqual((await server.nextEvent((e) => e.type === 'kd')).args, ['a']);
    await player.page.keyboard.press('Enter', { delay: 60 });
    assert.deepEqual((await server.nextEvent((e) => e.type === 'kd')).args, ['enter']);
    // wait for the ku too, so it cannot straggle into the next test's event window
    assert.deepEqual((await server.nextEvent((e) => e.type === 'ku' && e.args[0] === 'enter')).args, ['enter']);
  });

  test('Shift gives capitals and shifted symbols (one k press, no kd/ku for the bare key), Ctrl+key is ignored, Shift itself is a key', async () => {
    await player.page.mouse.move(box.x + 300, box.y + 300);
    const kp = async (...keys) => {
      server.cursor = server.events.length;
      const [mods, key] = [keys.slice(0, -1), keys.at(-1)];
      for (const m of mods) await player.page.keyboard.down(m);
      await sleep(150);
      await player.page.keyboard.press(key, { delay: 60 });
      await sleep(100);
      for (const m of mods.reverse()) await player.page.keyboard.up(m);
      await sleep(350);
      return server.events.slice(server.cursor).map((e) => [e.type, e.args[0] ?? '']);
    };
    // Shift held is itself a tracked key: kd,shift / ku,shift around the press (a game sees Shift go down and up)
    const shifted = await kp('Shift', 'A');
    assert.ok(shifted.some((e) => e[0] === 'k' && e[1] === 'A'), `Shift+a is a capital k press: ${JSON.stringify(shifted)}`);
    assert.deepEqual(shifted.filter((e) => e[0] === 'kd' || e[0] === 'ku').map((e) => e[0] + ' ' + e[1]), ['kd shift', 'ku shift'], 'the bare a is NOT sent, Shift itself is');
    assert.deepEqual((await kp('Shift', '!')).filter((e) => e[0] === 'k').map((e) => e[1]), ['!'], 'Shift+1');
    assert.deepEqual((await kp('Shift', '@')).filter((e) => e[0] === 'k').map((e) => e[1]), ['@']);
    assert.deepEqual((await kp('Shift', ':')).filter((e) => e[0] === 'k').map((e) => e[1]), [':']);
    const plain = await kp('.');
    assert.deepEqual(plain, [['kd', '.'], ['ku', '.']], 'plain punctuation is held now, not pressed');
    assert.deepEqual((await kp('/')).map((e) => [e[0], e[1]]), [['kd', '/'], ['ku', '/']]);
    assert.deepEqual((await kp('Shift', '?')).filter((e) => e[0] === 'k').map((e) => e[1]), ['?']);
    const ctrl = await kp('Control', 'a');
    assert.deepEqual(ctrl.filter((e) => e[0] === 'k' || e[0] === 'kd'), [], `Ctrl+a must not type an "a": ${JSON.stringify(ctrl)}`);
    assert.deepEqual((await kp('b')).filter((e) => e[0] === 'kd').map((e) => e[1]), ['b'], 'and the next plain key still works');
  });

  test('games: TWO keys held at the same time (a + d), released independently, ku for each', async () => {
    server.cursor = server.events.length;
    const kb = player.page.keyboard;
    await kb.down('a');
    await sleep(150);
    await kb.down('d');
    await sleep(300); // both held for 300 ms
    const downs = server.eventsSince(server.cursor, 'kd').map((e) => e.args[0]);
    assert.deepEqual(downs, ['a', 'd'], `both key downs arrive while held: ${JSON.stringify(downs)}`);
    await kb.up('a');
    await sleep(250);
    assert.deepEqual(server.eventsSince(server.cursor, 'ku').map((e) => e.args[0]), ['a'], 'a released first');
    await kb.up('d');
    await sleep(250);
    const ups = server.eventsSince(server.cursor, 'ku').map((e) => e.args[0]);
    assert.deepEqual(ups, ['a', 'd'], 'then d: every kd got exactly one ku');
  });

  test('the status text from st is drawn in the URL field', async () => {
    const before = await readStage(player.canvas);
    server.setStatus('Example Domain - https://example.com/');
    await sleep(600);
    const after = await readStage(player.canvas);
    save('status.png', after.png);
    const field = (s) => s.data.subarray(8 * STAGE_W * 3, 40 * STAGE_W * 3);
    assert.ok(diffStats(field(before), field(after)).mae > 0.3, 'URL field did not change');
    assert.equal(diffStats(pageArea(before), pageArea(after)).mae, 0, 'page area must be untouched by a status change');
  });

  test('drag: d, several m, u arrive in order with the right scene coordinates (full mode)', async () => {
    server.cursor = server.events.length;
    const path = [[200, 300], [260, 320], [330, 340], [400, 360], [470, 360], [520, 330]]; // stage px
    await player.page.mouse.move(box.x + path[0][0], box.y + path[0][1]);
    await sleep(150);
    server.cursor = server.events.length;
    await player.page.mouse.down();
    await sleep(120);
    for (const [x, y] of path.slice(1)) {
      await player.page.mouse.move(box.x + x, box.y + y, { steps: 6 });
      await sleep(130);
    }
    await player.page.mouse.up();
    await sleep(400);
    const evs = server.eventsSince(server.cursor, 'c', 'd', 'm', 'u');
    console.log('drag events:', evs.map((e) => e.raw.replace(/^\d+,/, '')).join(' '));
    assert.equal(evs[0].type, 'd');
    assert.equal(evs.at(-1).type, 'u');
    assert.equal(evs.filter((e) => e.type === 'd').length, 1);
    assert.equal(evs.filter((e) => e.type === 'u').length, 1);
    assert.equal(evs.filter((e) => e.type === 'c').length, 0);
    const ms = evs.filter((e) => e.type === 'm');
    assert.ok(ms.length >= 5, `expected several moves, got ${ms.length}`);
    const pos = (e) => e.args.map(Number);
    const [dx, dy] = pos(evs[0]);
    assert.ok(Math.abs(dx - 200) <= 1 && Math.abs(dy - (300 - BAR)) <= 1, `d at ${dx},${dy}`);
    const [ux, uy] = pos(evs.at(-1));
    assert.ok(Math.abs(ux - 520) <= 1 && Math.abs(uy - (330 - BAR)) <= 1, `u at ${ux},${uy}`);
    // the moves walk from the press point to the release point, at least 2 scene px apart, x never going backwards on this path
    let prev = [dx, dy];
    for (const m of ms) {
      const [x, y] = pos(m);
      assert.ok(Math.abs(x - prev[0]) >= 2 || Math.abs(y - prev[1]) >= 2, `move ${x},${y} too close to ${prev}`);
      assert.ok(x >= prev[0] - 1, `x went back: ${prev} -> ${x},${y}`);
      assert.ok(x >= 199 && x <= 521 && y >= 300 - BAR - 1 && y <= 360 - BAR + 1, `m ${x},${y} off the path`);
      prev = [x, y];
    }
    assert.deepEqual(server.mouse, { down: false, x: ux, y: uy });
  });

  test('hover: m without a button, only over the page area, and never d or u', async () => {
    await player.page.mouse.move(box.x + 50, box.y + 400);
    await sleep(200);
    server.cursor = server.events.length;
    for (const [x, y] of [[100, 420], [160, 440], [220, 460], [220, 464]]) {
      await player.page.mouse.move(box.x + x, box.y + y, { steps: 4 });
      await sleep(150);
    }
    const evs = server.eventsSince(server.cursor, 'c', 'd', 'm', 'u');
    console.log('hover events:', evs.map((e) => e.raw.replace(/^\d+,/, '')).join(' '));
    assert.ok(evs.length >= 3 && evs.every((e) => e.type === 'm'), `got ${evs.map((e) => e.raw)}`);
    const [x, y] = evs.at(-1).args.map(Number);
    assert.ok(Math.abs(x - 220) <= 3 && Math.abs(y - (464 - BAR)) <= 3, `last m at ${x},${y}`);
    // a move of 1 px is below the 2 px threshold: nothing is sent
    server.cursor = server.events.length;
    await player.page.mouse.move(box.x + 221, box.y + 464);
    await sleep(300);
    assert.equal(server.eventsSince(server.cursor, 'm').length, 0, 'a 1 px move sends nothing');
    // hovering over the bar sends nothing
    server.cursor = server.events.length;
    await player.page.mouse.move(box.x + 300, box.y + 20); // one jump from the page onto the bar
    await sleep(200);
    server.cursor = server.events.length;
    await player.page.mouse.move(box.x + 560, box.y + 22, { steps: 8 });
    await sleep(300);
    assert.deepEqual(server.eventsSince(server.cursor, 'd', 'm', 'u'), [], 'the bar does not send mouse events');
  });

  test('a press and release on the bar stay local, also when the pointer is dragged onto the page', async () => {
    server.cursor = server.events.length;
    // the gap between the zoom percent and zoom-in: the bar, but no button
    const gapX = BTN.zpct[0] + BTN.zpct[1] + 2;
    await player.page.mouse.move(box.x + gapX, box.y + 24);
    await player.page.mouse.down();
    await sleep(120);
    await player.page.mouse.up();
    await sleep(300);
    await player.page.mouse.move(box.x + gapX, box.y + 24);
    await player.page.mouse.down();
    await sleep(100);
    await player.page.mouse.move(box.x + 500, box.y + 300, { steps: 10 });
    await sleep(200);
    await player.page.mouse.move(box.x + 520, box.y + 340, { steps: 10 });
    await sleep(200);
    await player.page.mouse.up();
    await sleep(400);
    // nothing is sent during the press (not the d, not the moves of the drag over the page, no u). After the release the button is
    // up and the pointer is over the page, so ONE hover m at the release position is correct.
    const evs = server.eventsSince(server.cursor, 'c', 'd', 'm', 'u');
    assert.deepEqual(evs.filter((e) => e.type !== 'm'), [], 'no d, u or c for a bar press');
    assert.ok(evs.length <= 1 && evs.every((e) => e.args[0] === '520' && Number(e.args[1]) === 340 - BAR), `only the hover after the release: ${evs.map((e) => e.raw)}`);
  });

  test('a drag that leaves the page area (over the bar, below the stage) still ends with u, clamped', async () => {
    // up over the bar: y is clamped to 0
    await player.page.mouse.move(box.x + 300, box.y + 120);
    await sleep(200);
    server.cursor = server.events.length;
    await player.page.mouse.down();
    await sleep(100);
    await player.page.mouse.move(box.x + 300, box.y + 20, { steps: 10 });
    await sleep(250);
    await player.page.mouse.up();
    await sleep(400);
    let evs = server.eventsSince(server.cursor, 'd', 'm', 'u');
    console.log('drag over the bar:', evs.map((e) => e.raw.replace(/^\d+,/, '')).join(' '));
    assert.equal(evs[0].type, 'd');
    assert.equal(evs.at(-1).type, 'u');
    assert.deepEqual(evs.at(-1).args, ['300', '0'], 'u clamped to the top row of the page');
    assert.ok(evs.some((e) => e.type === 'm' && e.args[1] === '0'), 'm events continue while over the bar (clamped to y = 0)');
    assert.equal(server.mouse.down, false);
    // below the stage (the browser window is 60 px taller than the stage) and to the right: clamped to the last row
    await player.page.mouse.move(box.x + 800, box.y + 600);
    await sleep(200);
    server.cursor = server.events.length;
    await player.page.mouse.down();
    await sleep(100);
    await player.page.mouse.move(box.x + 850, box.y + STAGE_H + 40, { steps: 10 });
    await sleep(250);
    await player.page.mouse.up();
    await sleep(400);
    evs = server.eventsSince(server.cursor, 'd', 'm', 'u');
    console.log('drag below the stage:', evs.map((e) => e.raw.replace(/^\d+,/, '')).join(' '));
    assert.equal(evs[0].type, 'd');
    assert.equal(evs.at(-1).type, 'u');
    assert.equal(evs.at(-1).args[1], '671', 'u clamped to the last row of the scene');
    assert.equal(server.mouse.down, false);
  });

  test('the bar has no Small | Full switch and no Video button any more (they live in the settings panel)', async () => {
    await sleep(300);
    const stage = await readStage(player.canvas);
    save('bar-full.png', stage.png);
    // the gaps between the new buttons (field ends 694, Type 702..754, zoom group, gear 890..950) are plain bar colour
    for (const x of [697, 757, 794, 887]) {
      assert.ok(near(px(stage, x, 12), C_BAR) && near(px(stage, x, 36), C_BAR), `bar gap at x = ${x}: ${px(stage, x, 12)}`);
    }
    // ...the URL field takes the freed middle, and the zoom group and gear are where the layout lists say
    assert.ok(near(px(stage, 400, 12), C_FIELD), `wide URL field: ${px(stage, 400, 12)}`);
    assert.ok(near(px(stage, cx('zpct'), 24), C_BTN), `zoom readout pill: ${px(stage, cx('zpct'), 24)}`);
    assert.ok(near(px(stage, cx('gear'), 24), C_BTN), `gear pill: ${px(stage, cx('gear'), 24)}`);
  });

  test('the reload button shows a drawn circular-arrow icon (not the letter R)', async () => {
    const stage = await readStage(player.canvas);
    save('bar-reload-icon.png', stage.png);
    let dark = 0;
    let left = 0;
    let right = 0;
    for (let y = 12; y < 36; y++)
      for (let x = 82; x < 106; x++) {
        const p = px(stage, x, y);
        if (p[0] < 120 && p[1] < 120 && p[2] < 120) {
          dark++;
          if (x < 94) left++;
          else right++;
        }
      }
    // the icon is a ring: ink on BOTH sides of the button centre over many pixels (an "R" is also dark, but the
    // exact shape is checked by eye in the saved png; this only catches a blank or nearly blank button)
    console.log(`reload icon: ${dark} dark pixels (${left} left / ${right} right of centre)`);
    assert.ok(dark >= 40, `the icon is drawn (${dark} dark pixels)`);
    assert.ok(left >= 10 && right >= 10, 'ink on both sides of the centre (a ring, not a stroke)');
  });

  test('zoom buttons send z with the right levels and the readout follows; the percent resets to 100', async () => {
    const readout = async () => region(await readStage(player.canvas), BTN.zpct[0], 8, BTN.zpct[1], 32);
    const r100 = await readout();
    server.cursor = server.events.length;
    const clickZ = async (name) => {
      await player.page.mouse.click(box.x + cx(name), box.y + 24);
      await sleep(250);
    };
    const zs = () => server.eventsSince(server.cursor, 'z').map((e) => (/^z,\d+$/.test(e.raw.replace(/^\d+,/, '')) ? Number(e.args[0]) : e.raw)); // raw must be exactly z,<integer>
    await clickZ('zin');
    await clickZ('zin');
    await clickZ('zin');
    assert.deepEqual(zs(), [110, 125, 150]);
    assert.equal(server.zoom, 150);
    const r150 = await readout();
    assert.ok(diffStats(r100, r150).mae > 1, 'the readout changed');
    await clickZ('zout');
    assert.deepEqual(zs(), [110, 125, 150, 125]);
    await clickZ('zpct'); // reset
    assert.deepEqual(zs(), [110, 125, 150, 125, 100]);
    save('bar-zoom-reset.png', (await readStage(player.canvas)).png);
    const back = diffStats(await readout(), r100);
    assert.ok(back.mae < 1 && back.badPct === 0, `back to the 100% readout: ${JSON.stringify(back)}`); // not bit-exact: antialiased pill edges accumulate
    await clickZ('zpct'); // already 100: nothing
    assert.equal(zs().length, 5, 'resetting at 100 sends nothing');
    // down through the lower levels to the end, then one more: no event
    server.cursor = server.events.length;
    for (let i = 0; i < 9; i++) await clickZ('zout');
    assert.deepEqual(zs(), [90, 80, 75, 67, 50, 33, 25], 'every step, stops at 25');
    save('bar-zoom25.png', (await readStage(player.canvas)).png);
    await clickZ('zpct');
    server.cursor = server.events.length;
    for (let i = 0; i < 12; i++) await clickZ('zin');
    assert.deepEqual(zs(), [110, 125, 150, 175, 200, 250, 300, 400, 500], 'every step, stops at 500');
    save('bar-zoom500.png', (await readStage(player.canvas)).png);
    await clickZ('zpct');
    assert.equal(server.zoom, 100);
  });

  test('a loading status draws a progress bar on the bottom edge of the bar and clears it afterwards; the page is untouched', async () => {
    const idle = await readStage(player.canvas);
    assert.ok(near(px(idle, 100, 45), C_BAR) && near(px(idle, 700, 45), C_BAR), 'no bar while idle');
    server.setLoading('https://example.com/slow');
    await sleep(500);
    const a = await readStage(player.canvas);
    save('bar-loading.png', a.png);
    await sleep(230);
    const b = await readStage(player.canvas);
    const seg = (s) => {
      const xs = [];
      for (let x = 0; x < STAGE_W; x++) if (near(px(s, x, 45), C_PROG, 12)) xs.push(x);
      return xs;
    };
    const sa = seg(a);
    const sb = seg(b);
    console.log(`indeterminate segment: ${sa[0]}..${sa.at(-1)} then ${sb[0]}..${sb.at(-1)}`);
    assert.ok(sa.length > 100 && sb.length > 100, 'a moving segment is drawn');
    assert.notEqual(sa[0], sb[0], 'it moves');
    assert.ok(near(px(a, 480, 43), C_TRACK, 40) || sa.includes(480) || near(px(a, 20, 45), C_TRACK, 40) || near(px(a, 940, 45), C_TRACK, 40), 'the track is drawn');
    assert.equal(Buffer.compare(pageArea(idle), pageArea(a)), 0, 'page area untouched while the bar animates (row 48 included)');
    assert.equal(Buffer.compare(pageArea(idle), pageArea(b)), 0);
    // the URL field shows moving dots in front of the status text
    const field = (s) => region(s, BTN.field[0], 8, BTN.field[1], 32);
    assert.ok(diffStats(field(idle), field(a)).mae > 0.3, 'field text changed');
    assert.ok(diffStats(field(a), field(b)).mae > 0.02, 'the dots move');
    // a percentage fills the bar to it
    server.setLoading('https://example.com/slow', 40);
    await sleep(500);
    const c = await readStage(player.canvas);
    save('bar-loading40.png', c.png);
    assert.ok(near(px(c, 200, 45), C_PROG, 12), 'filled at 20%');
    assert.ok(near(px(c, 370, 45), C_PROG, 12), 'filled up to ~40% (384 px)');
    assert.ok(!near(px(c, 500, 45), C_PROG, 40), 'not filled beyond 40%');
    await sleep(300);
    const c2 = await readStage(player.canvas);
    const still = diffStats(barStrip(c), barStrip(c2));
    assert.ok(still.mae < 1 && still.badPct === 0, `a determinate bar does not move: ${JSON.stringify(still)}`);
    assert.equal(Buffer.compare(pageArea(idle), pageArea(c)), 0, 'page area untouched');
    // done: back to a plain bar immediately
    server.setStatus('Example Domain - https://example.com/');
    await sleep(500);
    const d = await readStage(player.canvas);
    const strip = barStrip(d);
    for (let i = 0; i < strip.length; i += 3)
      assert.ok(near([...strip.subarray(i, i + 3)], C_BAR, 2), `the bar strip is plain bar colour again (x ${(i / 3) % STAGE_W}, row ${LOAD_Y - 1 + Math.floor(i / 3 / STAGE_W)}: ${[...strip.subarray(i, i + 3)]})`);
    assert.equal(Buffer.compare(pageArea(idle), pageArea(d)), 0, 'page area untouched after the bar is cleared');
    // a status that only CONTAINS the word does not trigger it
    server.setStatus('Not loading https://example.com/');
    await sleep(400);
    assert.ok(near(px(await readStage(player.canvas), 100, 45), C_BAR), 'only a status that STARTS with "loading " counts');
  });

  test('a frame redraw (full frame) during loading brings the bar back and the bar goes away when the status ends', async () => {
    server.setLoading('https://example.com/again');
    await sleep(400);
    await server.sendRaster(scene1, { clear: true }); // erase all + chrome redraw
    await sleep(500);
    const s = await readStage(player.canvas);
    assert.ok(seen(s), 'bar is drawn again after the full frame');
    server.setStatus('Example Domain - https://example.com/');
    await sleep(400);
    const e = await readStage(player.canvas);
    assert.ok(near(px(e, 100, 45), C_BAR) && near(px(e, 700, 45), C_BAR) && near(px(e, 940, 45), C_BAR));
    function seen(st) {
      for (let x = 0; x < STAGE_W; x++) if (near(px(st, x, 45), C_PROG, 12)) return true;
      return false;
    }
  });

  test('a skipped seq makes the client ask for a full frame (x event)', async () => {
    server.cursor = server.events.length;
    const scene3 = Buffer.from(scene1);
    fillRect(scene3, 960, 672, 700, 330, 150, 90, 0x0000ff);
    const skipTo = server.seq + 3;
    await server.sendRaster(scene3, { seq: skipTo }); // pretend frames were lost: a jump of 3 is larger than K-1 = 2
    const x = await server.nextEvent((e) => e.type === 'x');
    assert.deepEqual(x.args.slice(0, 2), ['960', '672']);
    assert.equal(Number(x.args[2]), skipTo, 'x tells the server how far the project got (`last`)');
  });

  test('small-screen mode: the Detail row sends the x event, then a 480x336 scene is drawn at 2x', async () => {
    server.cursor = server.events.length;
    await player.page.mouse.click(box.x + cx('gear'), box.y + 24); // open the settings panel
    await sleep(300);
    await player.page.mouse.click(box.x + MENU.minus[0], box.y + MENU.rowY(3) + 18); // Detail: Full -> Small
    const x = await server.nextEvent((e) => e.type === 'x');
    assert.deepEqual(x.args.slice(0, 2), ['480', '336']);
    await server.waitFor(() => server.sentFrames.at(-1).clear && server.viewport.W === 480, 10000, 'full frame');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    await sleep(300);
    await player.page.mouse.click(box.x + MENU.x + MENU.w - 36 + 14, box.y + MENU.y + 20); // close the panel (a full frame restores the page)
    await server.waitFor(() => server.sentFrames.at(-1).clear, 10000, 'restoring full frame at 480');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    await sleep(400);
    const stage = await readStage(player.canvas);
    save('small.png', stage.png);
    // expected: the 480x336 scene scaled 2x with nearest neighbour
    const small = makeScene(480, 336);
    const big = Buffer.alloc(960 * 672 * 3);
    for (let y = 0; y < 672; y++) for (let x = 0; x < 960; x++) small.copy(big, (y * 960 + x) * 3, ((y >> 1) * 480 + (x >> 1)) * 3, ((y >> 1) * 480 + (x >> 1)) * 3 + 3);
    const st = diffStats(pageArea(stage), big);
    console.log(`small mode (k=2): MAE ${st.mae.toFixed(3)}, bad ${st.badPct.toFixed(3)}%`);
    assert.ok(st.mae < 6, `mean abs error ${st.mae}`);
    // click maps back to scene px with k = 2
    server.cursor = server.events.length;
    await player.page.mouse.click(box.x + 600, box.y + 348);
    const c = await server.nextEvent((e) => e.type === 'd');
    assert.ok(Math.abs(Number(c.args[0]) - 300) <= 1 && Math.abs(Number(c.args[1]) - 150) <= 1, `got ${c.args}`);
    assert.equal((await server.nextEvent((e) => e.type === 'u')).args.join(), c.args.join());
  });

  test('small mode: EVERY bar button fires its action at its BTN coordinates (the bar is 1:1, the page is 2x)', async () => {
    // the user report "button presses mis-register in small view": the bar lives in stage px in BOTH modes, but the
    // button hit test must not be confused by the page being drawn at k = 2. Sweep every button.
    await player.page.mouse.click(box.x + cx('back'), box.y + 24);
    assert.deepEqual((await server.nextEvent((e) => e.type === 'b', 8000)).args, [], 'back');
    await player.page.mouse.click(box.x + cx('fwd'), box.y + 24);
    assert.deepEqual((await server.nextEvent((e) => e.type === 'f', 8000)).args, [], 'forward');
    await player.page.mouse.click(box.x + cx('reload'), box.y + 24);
    assert.deepEqual((await server.nextEvent((e) => e.type === 'r', 8000)).args, [], 'reload (the icon button)');
    await player.page.mouse.click(box.x + cx('zout'), box.y + 24);
    assert.deepEqual((await server.nextEvent((e) => e.type === 'z', 8000)).args, ['90'], 'zoom out (from 100)');
    await player.page.mouse.click(box.x + cx('zin'), box.y + 24);
    assert.deepEqual((await server.nextEvent((e) => e.type === 'z', 8000)).args, ['100'], 'zoom in (back to 100)');
    await player.page.mouse.click(box.x + cx('type'), box.y + 24);
    const input = player.page.locator('[class*=question] input, input[class*=question]').first();
    await input.waitFor({ state: 'visible', timeout: 8000 });
    await player.page.keyboard.press('Enter'); // close the prompt (empty)
    await input.waitFor({ state: 'hidden', timeout: 5000 });
  });

  test('small mode: drag coordinates use k = 2, hover works', async () => {
    const stage = await readStage(player.canvas);
    save('bar-small.png', stage.png);
    // drag at k = 2: stage (200,300) -> (420,372)  =>  scene (100,126) -> (210,162)
    await player.page.mouse.move(box.x + 200, box.y + 300);
    await sleep(200);
    server.cursor = server.events.length;
    await player.page.mouse.down();
    await sleep(120);
    await player.page.mouse.move(box.x + 320, box.y + 340, { steps: 8 });
    await sleep(150);
    await player.page.mouse.move(box.x + 420, box.y + 372, { steps: 8 });
    await sleep(200);
    await player.page.mouse.up();
    await sleep(400);
    const evs = server.eventsSince(server.cursor, 'c', 'd', 'm', 'u');
    console.log('small drag events:', evs.map((e) => e.raw.replace(/^\d+,/, '')).join(' '));
    assert.equal(evs[0].type, 'd');
    assert.deepEqual(evs[0].args, ['100', '126']);
    assert.equal(evs.at(-1).type, 'u');
    assert.deepEqual(evs.at(-1).args, ['210', '162']);
    assert.ok(evs.filter((e) => e.type === 'm').length >= 3);
    assert.equal(evs.filter((e) => e.type === 'c').length, 0);
    // hover at k = 2: a move of 1 stage px is under the 2 SCENE px threshold, 4 stage px are not
    await player.page.mouse.move(box.x + 600, box.y + 400);
    await sleep(250);
    server.cursor = server.events.length;
    await player.page.mouse.move(box.x + 602, box.y + 401);
    await sleep(300);
    assert.equal(server.eventsSince(server.cursor, 'm').length, 0, '1 scene px: nothing');
    await player.page.mouse.move(box.x + 606, box.y + 401);
    await sleep(300);
    assert.deepEqual(server.eventsSince(server.cursor, 'm').at(-1).args, ['303', String(Math.floor((401 - BAR) / 2))]);
  });

  test('zoom does not change the scene px of a click, and the click at stage x = 0 (leftmost column) still produces d/u', async () => {
    await player.page.mouse.click(box.x + cx('zin'), box.y + 24);
    await sleep(300);
    assert.equal(server.zoom, 110);
    server.cursor = server.events.length;
    await player.page.mouse.move(box.x + 600, box.y + 348);
    await sleep(200);
    await player.page.mouse.down();
    await sleep(100);
    await player.page.mouse.up();
    const d = await server.nextEvent((e) => e.type === 'd');
    assert.ok(Math.abs(Number(d.args[0]) - 300) <= 1 && Math.abs(Number(d.args[1]) - 150) <= 1, `got ${d.args}`);
    await player.page.mouse.click(box.x + cx('zpct'), box.y + 24);
    await sleep(300);
    assert.equal(server.zoom, 100);
    // leftmost column of the stage (x = 0): TurboWarp's click hat does not fire there, so only the poll can see it. A press held for
    // a normal human time (>= 1 frame) is found; a press+release faster than one poll at x = 0 exactly is the one known gap.
    for (const delay of [100]) {
      server.cursor = server.events.length;
      await player.page.mouse.move(box.x, box.y + 300);
      await sleep(250);
      await player.page.mouse.down();
      if (delay) await sleep(delay);
      await player.page.mouse.up();
      await sleep(600);
      const evs = server.eventsSince(server.cursor, 'd', 'u');
      console.log(`click at stage x=0 (hold ${delay} ms):`, evs.map((e) => e.raw.replace(/^\d+,/, '')).join(' ') || '(nothing)');
      assert.deepEqual(evs.map((e) => e.type), ['d', 'u']);
      assert.equal(evs[0].args[0], '0');
    }
  });

  test('self-heal: frames of the wrong size make the project ask for its size again (and stop asking once it is right)', async () => {
    // the project is in small mode here (480x336). A stale or wrong full-size frame lands, e.g. after a racy switch.
    server.cursor = server.events.length;
    await server.sendRaster(makeScene(960, 672), { W: 960, H: 672, clear: true });
    const x = await server.nextEvent((e) => e.type === 'x', 8000);
    assert.deepEqual(x.args.slice(0, 2), ['480', '336'], 'the project must re-request the size it wants');
    // the fake server answers an x event with a full frame at that size
    await server.waitFor(() => server.sentFrames.at(-1).clear && server.viewport.W === 480, 10000, 'corrective full frame');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    server.cursor = server.events.length;
    await sleep(3500);
    assert.equal(server.events.slice(server.cursor).filter((e) => e.type === 'x').length, 0, 'no more requests once the size is right');
  });

  test('the Video ROW cycles normal -> video -> video-low -> normal: sends v,<mode>; video keeps the scene size, video-low is half-res, normal restores Full', async () => {
    // the project is in Small (480x336) from the tests above; the panel row reads "Normal"
    const openMenu = async () => {
      await player.page.mouse.click(box.x + cx('gear'), box.y + 24);
      await sleep(300);
    };
    const closeMenu = async () => {
      await player.page.mouse.click(box.x + MENU.x + MENU.w - 36 + 14, box.y + MENU.y + 20);
      await sleep(500);
    };
    const step = () => player.page.mouse.click(box.x + MENU.plus[0], box.y + MENU.rowY(4) + 18);
    const readout = async () => region(await readStage(player.canvas), MENU.x + 130, MENU.rowY(4), 130, 36);
    await openMenu();
    let r0 = await readout();
    // step 1: normal -> video (v,1); the scene size is UNCHANGED (still Small): no x
    server.cursor = server.events.length;
    await step();
    assert.deepEqual((await server.nextEvent((e) => e.type === 'v', 8000)).args, ['1']);
    await sleep(400);
    assert.equal(server.eventsSince(server.cursor, 'x').length, 0, 'video keeps the scene size (no x)');
    assert.equal(server.viewport.W, 480, 'still Small');
    const videoLbl = await readout();
    assert.ok(diffStats(r0, videoLbl).mae > 1, 'the readout changed from Normal');
    // step 2: video -> video-low (v,2); already half-res, so still no x
    server.cursor = server.events.length;
    await step();
    assert.deepEqual((await server.nextEvent((e) => e.type === 'v', 8000)).args, ['2']);
    await sleep(400);
    assert.equal(server.eventsSince(server.cursor, 'x').length, 0, 'already half-res');
    assert.ok(diffStats(videoLbl, await readout()).mae > 1, 'the readout changed from Video to Low');
    // step 3: video-low -> normal (v,0 + x,960,672; Full resolution restored)
    server.cursor = server.events.length;
    await step();
    assert.deepEqual((await server.nextEvent((e) => e.type === 'v', 8000)).args, ['0']);
    assert.deepEqual((await server.nextEvent((e) => e.type === 'x')).args.slice(0, 2), ['960', '672'], 'normal restores Full');
    await server.waitFor(() => server.sentFrames.at(-1).clear && server.viewport.W === 960, 10000, 'full frame');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    await sleep(400);
    r0 = await readout();
    assert.ok(diffStats(r0, videoLbl).mae > 1, 'the readout is back to Normal');
    await closeMenu(); // the panel closes with a resync; the Full picture is drawn
    const s = await readStage(player.canvas);
    assert.ok(diffStats(pageArea(s), makeScene(960, 672)).mae < MAE_LIMIT, 'the Full picture is drawn');
  });

  test('no page errors', () => {
    const errs = player.errors.filter((e) => !/interest-cohort|GL Driver|Permissions-Policy/.test(e));
    assert.deepEqual(errs, []);
  });
});

describe('game input through the real stack (player -> cloud -> LiveSession -> page)', () => {
  // A fixture page with keydown / keyup listeners (server/test/fixtures/site.js /keys) shown by a REAL BrowserSession,
  // driven by a REAL LiveSession: the player's key holds must reach the page as held keys, not just a press flash.
  let fixture;
  let cloud;
  let player;
  let live;
  before(async () => {
    fixture = await startFixture();
    cloud = await startCloudServer({
      port: 0,
      onConnection: (conn) => {
        live = new LiveSession(conn, {
          startUrl: `${fixture.base}/keys`,
          settleMs: 0,
          sessionOptions: { browser, allowPrivateNetworks: true, pollMs: 50, idleTimeoutMs: 0, maxLifetimeMs: 0 },
        });
      },
    });
    player = await openPlayer(browser, sb3, cloud.port);
  });
  after(async () => {
    await player?.context.close();
    await live?.close();
    await cloud?.close();
    await fixture?.close();
  });

  const gamePage = () => live?.session?.page;
  const held = async () => gamePage() && (await gamePage().$('#held')).textContent();
  const waitForHeld = async (text, ms = 15000) => {
    const end = Date.now() + ms;
    for (;;) {
      const h = await held();
      if (h === text) return;
      if (Date.now() > end) throw new Error(`timeout waiting for ${JSON.stringify(text)}, last ${JSON.stringify(h)}`);
      await sleep(50);
    }
  };

  test('the page loads and no key is held', async () => {
    await player.page.waitForTimeout(1000); // hello -> session start -> navigation
    const end = Date.now() + 20000;
    while (!(await held())) {
      if (Date.now() > end) throw new Error('the fixture page never loaded');
      await sleep(100);
    }
    assert.equal(await held(), 'held:', 'no key held');
  });

  test('holding Right + Space reaches the page as two HELD keys while held, and is fully released', async () => {
    const kb = player.page.keyboard;
    await kb.down('ArrowRight');
    await kb.down(' ');
    await waitForHeld('held: ,ArrowRight'); // a game loop reading the held set sees both, WHILE the keys are down
    await sleep(400); // still held well after the initial keydown: a hold, not a press flash
    assert.equal(await held(), 'held: ,ArrowRight', 'still held 400 ms later');
    const log = await (await gamePage().$('#log')).textContent();
    assert.equal(log.split('DArrowRight').length - 1, 1, 'exactly one keydown for the whole hold (no repeats or flashes)');
    assert.equal(log.split('D ').length - 1, 1, 'exactly one keydown for space');
    assert.equal(log.split('U').length - 1, 0, 'nothing released yet');
    await kb.up('ArrowRight');
    await waitForHeld('held: '); // only space remains (its own "held:" cell text still carries the space key)
    await kb.up(' ');
    await waitForHeld('held:', 15000); // now truly empty
    const log2 = await (await gamePage().$('#log')).textContent();
    assert.equal(log2.split('UArrowRight').length - 1, 1, 'exactly one keyup each');
    assert.equal(log2.split('U ').length - 1, 1);
  });
});

describe('packaged player (the deployed configuration): arrows and keys', () => {
  // The deployed build is player/browser.html from tools/package/package.mjs: a STANDALONE page (no turbowarp.org),
  // autoplay, cloud variables straight to the server. This is where "arrow keys don't work" was reported.
  let server;
  let context;
  let page;
  let canvas;
  let html;
  before(async () => {
    server = new FakeServer();
    await server.start();
    html = path.join(OUT, 'packaged.html');
    execFileSync(process.execPath, [path.join(HERE, '../package/package.mjs'), '--sb3', path.join(OUT, 'browser.sb3'), '--out', html, '--cloud', `ws://127.0.0.1:${server.port}`, '--width', '960', '--height', '720'], { stdio: 'pipe' });
  });
  after(async () => {
    await context?.close();
    await server.stop();
  });

  test('arrows scroll and letter keys are held, straight after autoplay (no click needed)', async () => {
    context = await browser.newContext({ viewport: { width: 960, height: 780 } });
    page = await context.newPage();
    await page.goto(`file://${html}`, { waitUntil: 'load' });
    canvas = page.locator('canvas').first();
    await canvas.waitFor({ state: 'visible', timeout: 60000 });
    await server.waitFor(() => server.acked >= 1, 30000, 'first frame through the packaged player');
    // FIRST the suspected broken case: keys without any click on the stage (autoplay just started the project)
    await page.keyboard.press('ArrowDown', { delay: 60 });
    await sleep(500);
    const downs = server.events.filter((e) => ['s', 'kd'].includes(e.type)).map((e) => e.raw.replace(/^\d+,/, ''));
    console.log('packaged player, keys with no prior click:', downs);
    assert.ok(downs.some((r) => r.startsWith('s,') && r.endsWith('100')), `ArrowDown scrolls (s event): ${JSON.stringify(downs)}`);
    await page.keyboard.press('ArrowUp', { delay: 60 });
    await sleep(400);
    assert.ok(server.events.some((e) => e.type === 's' && e.args[2] === '-100'), 'ArrowUp scrolls up');
    await page.keyboard.press('ArrowRight', { delay: 60 });
    await sleep(400);
    assert.ok(server.events.some((e) => e.type === 'kd' && e.args[0] === 'right arrow'), 'ArrowRight is a key down');
    assert.ok(server.events.some((e) => e.type === 'ku' && e.args[0] === 'right arrow'), 'and a key up');
    // and the two-at-once case in this configuration too
    await page.keyboard.down('a');
    await page.keyboard.down('d');
    await sleep(400);
    await page.keyboard.up('a');
    await page.keyboard.up('d');
    await sleep(400);
    const kds = server.events.filter((e) => e.type === 'kd').map((e) => e.args[0]);
    const kus = server.events.filter((e) => e.type === 'ku').map((e) => e.args[0]);
    assert.deepEqual(kds, ['right arrow', 'a', 'd']);
    assert.deepEqual(kus, ['right arrow', 'a', 'd']);
  });
});

describe('restart', () => {
  test('restarting the project (green flag) resets the zoom to 100, sends h again and the readout shows 100%', async () => {
    const server = new FakeServer();
    await server.start();
    const player = await openPlayer(browser, sb3, server.port);
    try {
      const box = await player.canvas.boundingBox();
      await server.waitFor(() => server.acked >= 1, 30000, 'first frame');
      await sleep(300);
      const readout = async () => region(await readStage(player.canvas), BTN.zpct[0], 8, BTN.zpct[1], 32);
      const r100 = await readout();
      await player.page.mouse.click(box.x + cx('zin'), box.y + 24);
      await sleep(200); // two presses inside one frame would start the click hat only once
      await player.page.mouse.click(box.x + cx('zin'), box.y + 24);
      await server.waitFor(() => server.zoom === 125, 5000, 'zoom 125');
      await sleep(300);
      assert.ok(diffStats(await readout(), r100).mae > 1, 'readout shows 125%');
      server.cursor = server.events.length;
      await player.page.locator('[class*=green-flag_green-flag_]').first().click(); // stop-and-restart
      const h = await server.nextEvent((e) => e.type === 'h', 15000);
      assert.equal(h.args[0], '1');
      assert.equal(server.zoom, 100, 'a hello resets the zoom');
      await server.waitFor(() => server.acked >= server.seq && server.seq >= 1, 20000, 'frame after restart');
      await sleep(500);
      const back = diffStats(await readout(), r100);
      assert.ok(back.mae < 0.5 && back.badPct === 0, `readout shows 100% again ${JSON.stringify(back)}`);
      // and the first zoom step after the restart goes 100 -> 110
      server.cursor = server.events.length;
      await player.page.mouse.click(box.x + cx('zin'), box.y + 24);
      assert.deepEqual((await server.nextEvent((e) => e.type === 'z')).args, ['110']);
    } finally {
      await player.context.close();
      await server.stop();
    }
  });
});

describe('fallback', () => {
  test('(h) the TurboWarp fallback screen appears when no server connects', async () => {
    // nothing listens on this port: the cloud connection fails
    const player = await openPlayer(browser, sb3, 1);
    try {
      await sleep(3000);
      const early = await readStage(player.canvas);
      const bar = (s) => [...s.data.subarray((24 * STAGE_W + 2) * 3, (24 * STAGE_W + 2) * 3 + 3)];
      assert.ok(Math.abs(bar(early)[0] - 0xd0) < 3, 'chrome bar should show first');
      await sleep(5000); // > FALLBACK_SECS
      const late = await readStage(player.canvas);
      save('fallback.png', late.png);
      assert.deepEqual(bar(late), [255, 255, 255], 'fallback screen should be white over the whole stage');
      // dark text pixels exist in the middle of the screen
      let dark = 0;
      for (let y = 230; y < 400; y++) for (let x = 100; x < 860; x++) if (late.data[(y * STAGE_W + x) * 3] < 100) dark++;
      assert.ok(dark > 500, `fallback text missing (${dark} dark pixels)`);
    } finally {
      await player.context.close();
    }
  });

  test('(i) the full fallback screen offers the C claim: C sends a bare c, and ☁ link shows as "your link: ..." (docs/claiming.md)', async () => {
    // a server that never sends a frame: the project stays on the fallback screen, like a full server
    const server = new FakeServer({ autoFrame: false });
    await server.start();
    const player = await openPlayer(browser, sb3, server.port);
    try {
      await server.waitFor(() => server.connections >= 1, 15000, 'cloud connection');
      await sleep(7500); // > FALLBACK_SECS: the fallback screen is up
      server.setStatus('server full (4/4 sessions in use)');
      await sleep(400);
      let s = await readStage(player.canvas);
      save('fallback-claim.png', s.png);
      let dark = 0;
      for (let y = 486; y < 506; y++) for (let x = 350; x < 610; x++) if (s.data[(y * STAGE_W + x) * 3] < 100) dark++;
      assert.ok(dark > 50, `the "press C to claim a session" hint is drawn under the status (${dark} dark pixels)`);
      server.cursor = server.events.length;
      // HOLD the key briefly: the claim fires from the render loop's key poll (key_pressed edges), which
      // can miss a press that is down and up between two passes (same reason the kd/ku tests hold keys)
      await player.page.keyboard.down('c');
      await sleep(300);
      await player.page.keyboard.up('c');
      await sleep(600);
      const claim = server.eventsSince(server.cursor, 'c');
      assert.equal(claim.length, 1, 'exactly one claim event per press');
      assert.deepEqual(claim[0].args, [], 'the BARE c (no arguments): the claim, not the legacy click');
      assert.equal(server.eventsSince(server.cursor, 'kd', 'ku').length, 0, 'C on the fallback screen sends no kd/ku');
      // the server answers (here: the fake pushes what claimFromProject would): the link shows up
      const link = 'https://browser.example.com/play/AbCdEfGhIjKlMnOpQrStUv';
      server.conn.send([['☁ link', link], ['☁ st', `your link: ${link}`]]);
      await sleep(600);
      s = await readStage(player.canvas);
      save('fallback-link.png', s.png);
      dark = 0;
      for (let y = 518; y < 538; y++) for (let x = 12; x < 470; x++) if (s.data[(y * STAGE_W + x) * 3] < 100) dark++;
      assert.ok(dark > 200, `the "your link: <link>" line is drawn (${dark} dark pixels)`);
    } finally {
      await player.context.close();
      await server.stop();
    }
  });
});

describe('settings menu (v1.5: quality, detail, zoom readout)', () => {
  let server;
  let player;
  let box;
  // panel geometry, keep in sync with MENU_* in scratch/browser/main.gs
  const MX = 270;
  const MY = 120;
  const MW = 420;
  const rowY = (k) => MY + 48 + (k - 1) * 44; // rows are 36 high
  const MINUS = [MX + 300 + 18, 0]; // filled in before()
  const PLUS = [MX + 344 + 18, 0];
  before(async () => {
    server = new FakeServer();
    await server.start();
    player = await openPlayer(browser, sb3, server.port);
    box = await player.canvas.boundingBox();
    MINUS[1] = 18;
    PLUS[1] = 18;
  });
  after(async () => {
    await player?.context.close();
    await server.stop();
  });
  const stage = () => readStage(player.canvas);
  const clickAt = async (x, y) => {
    await player.page.mouse.click(box.x + x, box.y + y);
    await sleep(300);
  };

  test('the Set button opens the panel over the page area; a press on it never reaches the page', async () => {
    await server.waitFor(() => server.acked >= 1, 30000, 'first frame');
    await sleep(300);
    await clickAt(cx('gear'), 24); // open
    const s = await stage();
    save('menu-open.png', s.png);
    assert.ok(near(px(s, 480, MY + 20), C_ACTIVE), `the title bar is drawn: ${px(s, 480, MY + 20)}`);
    assert.ok(px(s, MX + MW - 36 + 14, MY + 20)[0] > 140, 'the red close X pill is drawn');
    // a press on a stepper is a menu action: the server sees the q event, never d/u
    server.cursor = server.events.length;
    await clickAt(MINUS[0], rowY(1) + 18); // Colours: 256 -> 128 (the default is full colour)
    const q = await server.nextEvent((e) => e.type === 'q', 8000);
    assert.deepEqual(q.args, ['128', '70'], 'the whole quality setting is sent, colours AND jpeg q');
    await sleep(300);
    assert.equal(server.eventsSince(server.cursor, 'd', 'u').length, 0, 'no mouse events for a panel press');
  });

  test('the + / - steppers step the presets and the readouts follow', async () => {
    const val = async (k) => region(await stage(), MX + 130, rowY(k), 130, 36);
    const v0 = await val(1);
    await clickAt(PLUS[0], rowY(1) + 18); // 128 -> 256
    assert.deepEqual((await server.nextEvent((e) => e.type === 'q', 8000)).args, ['256', '70']);
    const v1 = await val(1);
    assert.ok(diffStats(v0, v1).mae > 1, 'the Colours readout changed');
    await clickAt(PLUS[0], rowY(1) + 18); // clamped at 256: no event
    server.cursor = server.events.length;
    await sleep(300);
    assert.equal(server.eventsSince(server.cursor, 'q').length, 0, 'no q past the last preset');
    await clickAt(MINUS[0], rowY(1) + 18); // 256 -> 128
    assert.deepEqual((await server.nextEvent((e) => e.type === 'q', 8000)).args, ['128', '70']);
    await clickAt(PLUS[0], rowY(1) + 18); // clamped at 256: no event
    server.cursor = server.events.length;
    await sleep(300);
    assert.equal(server.eventsSince(server.cursor, 'q').length, 0, 'no q past the last preset');
    await clickAt(MINUS[0], rowY(2) + 18); // JPEG 70 -> 40 (the second PLUS block above walked Colours back to 256)
    assert.deepEqual((await server.nextEvent((e) => e.type === 'q', 8000)).args, ['256', '40']);
  });

  test('the Detail row steps scene sizes live through the same x path as the bar switch', async () => {
    await clickAt(MINUS[0], rowY(3) + 18); // Full -> Small (480x336, k = 2); k = 1.5 was measured and rejected
    const x = await server.nextEvent((e) => e.type === 'x', 8000);
    assert.deepEqual(x.args.slice(0, 2), ['480', '336']);
    await server.waitFor(() => server.sentFrames.at(-1).clear && server.viewport.W === 480, 10000, 'full frame at 480');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    await sleep(200);
    await clickAt(MX + MW - 36 + 14, MY + 20); // close the panel (a full frame restores the page under it)
    await server.waitFor(() => server.sentFrames.at(-1).clear, 10000, 'restoring full frame at 480');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    await sleep(300);
    const s = await stage();
    save('menu-detail-small.png', s.png);
    // expected: the 480x336 scene scaled 2x with nearest neighbour (the small-mode comparison)
    const small = makeScene(480, 336);
    const exp = Buffer.alloc(960 * 672 * 3);
    for (let y = 0; y < 672; y++) for (let x = 0; x < 960; x++) small.copy(exp, (y * 960 + x) * 3, ((y >> 1) * 480 + (x >> 1)) * 3, ((y >> 1) * 480 + (x >> 1)) * 3 + 3);
    const st = diffStats(pageArea(s), exp);
    console.log(`detail small (k=2): MAE ${st.mae.toFixed(3)}, bad ${st.badPct.toFixed(3)}%`);
    assert.ok(st.mae < 6, `the 480x336 scene at k=2 draws correctly, MAE ${st.mae}`);
    // back to Full: reopen the menu, step Detail up, close
    await clickAt(cx('gear'), 24);
    await sleep(300);
    await clickAt(PLUS[0], rowY(3) + 18);
    const x2 = await server.nextEvent((e) => e.type === 'x' && e.args[0] === '960', 8000);
    assert.ok(x2);
    await server.waitFor(() => server.sentFrames.at(-1).clear && server.viewport.W === 960, 10000, 'full frame at 960');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    await sleep(200);
    await clickAt(MX + MW - 36 + 14, MY + 20); // close for the next test
    await server.waitFor(() => server.sentFrames.at(-1).clear, 10000, 'restoring full frame at 960');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    await sleep(300);
  });

  test('the Zoom row has working -/+ steppers (the same z path as the bar) and a panel press never leaks to the page', async () => {
    await clickAt(cx('gear'), 24); // open the panel
    await sleep(300);
    server.cursor = server.events.length;
    const val = async () => region(await stage(), MX + 130, rowY(5), 130, 36);
    const v0 = await val();
    await clickAt(MINUS[0], rowY(5) + 18); // the panel's Zoom -: 100 -> 90 (the same zoom_to pipeline the bar uses)
    const z = await server.nextEvent((e) => e.type === 'z', 8000);
    assert.equal(z.args[0], '90', 'the panel stepper steps through the zoom levels');
    await sleep(300);
    assert.equal(server.eventsSince(server.cursor, 'q', 'v', 'd', 'u').length, 0, 'a panel press never reaches the page');
    assert.ok(diffStats(v0, await val()).mae > 1, 'the Zoom readout followed its own stepper');
    await clickAt(PLUS[0], rowY(5) + 18); // the panel's Zoom +: 90 -> 100
    assert.equal((await server.nextEvent((e) => e.type === 'z', 8000)).args[0], '100', 'and steps back up');
    await sleep(300);
    const v1 = await val();
    assert.ok(diffStats(v0, v1).mae < 0.5, 'the readout is back at 100%');
    server.cursor = server.events.length;
    await clickAt(cx('zin'), 24); // the BAR zoom + (the menu is still open)
    await sleep(500);
    assert.equal(server.eventsSince(server.cursor, 'z').length, 1, 'the bar control still works');
    assert.ok(diffStats(v1, await val()).mae > 1, 'the menu readout followed the bar zoom (110%)');
    await clickAt(MX + MW - 36 + 14, MY + 20); // close (so the next test starts from a closed panel)
    await server.nextEvent((e) => e.type === 'x', 8000);
    await sleep(500);
    await clickAt(cx('zpct'), 24); // reset to 100 for the next tests
    await sleep(300);
  });

  test('the X closes the panel and a full frame restores the page pixels under it', async () => {
    await clickAt(cx('gear'), 24); // make sure it is open (also covers re-opening after the earlier tests)
    await sleep(300);
    await clickAt(MX + MW - 36 + 14, MY + 20); // the X
    const x = await server.nextEvent((e) => e.type === 'x', 8000);
    assert.deepEqual(x.args.slice(0, 2), ['960', '672'], 'closing asks for the page back (the standard resync)');
    await server.waitFor(() => server.sentFrames.at(-1).clear, 10000, 'restoring full frame');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    await sleep(400);
    const s = await stage();
    save('menu-closed.png', s.png);
    assert.ok(!near(px(s, 480, MY + 20), C_ACTIVE), 'the panel is gone');
    const st = diffStats(pageArea(s), makeScene(960, 672));
    assert.ok(st.mae < MAE_LIMIT, `the page is back under the panel, MAE ${st.mae}`);
  });
});

describe('demo mode forced in TurboWarp (docs/demo-mode.md: the "demo" broadcast test seam)', () => {
  // The e2e runs IN TurboWarp, so $tw_is_turbowarp is true and the tour (which replaces the fallback screen on
  // scratch.mit.edu) never plays on its own. The project exposes ONE test seam: a "demo" broadcast that starts
  // the tour. Nothing in the project ever broadcasts it. The server is DEAD here (port 1), like scratch.mit.edu
  // is dead for the browser: no frame can arrive while the tour plays.
  let player;
  let box0;
  let frame1; // stage pixels of tour frame 1 (screenshot in the first test)
  before(async () => {
    player = await openPlayer(browser, sb3, 1);
    box0 = await player.canvas.boundingBox();
    const hasVm = await player.page.evaluate(() => typeof window.vm !== 'undefined' && !!window.vm?.runtime);
    assert.ok(hasVm, 'the TurboWarp player exposes window.vm (the seam needs it)');
    // startHats matches HAT FIELDS: the broadcast hat's field is BROADCAST_OPTION (its .value is the message name)
    await player.page.evaluate(() => window.vm.runtime.startHats('event_whenbroadcastreceived', { BROADCAST_OPTION: 'demo' }));
    await sleep(2500); // drawing one 240x168 frame at k = 4 takes a while (thousands of pen strokes)
  });
  after(async () => {
    await player?.context.close();
  });

  const inkPct = (stage) => {
    let n = 0;
    const area = pageArea(stage);
    for (let p = 0; p < area.length; p += 3) if (area[p] < 200 || area[p + 1] < 200) n++;
    return (100 * n) / (area.length / 3);
  };

  test('the first tour frame fills the page area with a drawn page and the field shows the fake URL', async () => {
    frame1 = await readStage(player.canvas);
    save('demo-frame1.png', frame1.png);
    const ink = inkPct(frame1);
    console.log(`demo frame 1: ink ${ink.toFixed(1)}% of the page area`);
    assert.ok(ink > 2, `the page area has content (${ink.toFixed(1)}% ink)`);
    // the URL field carries text that is NOT "connecting..." (dark pixels inside the field pill)
    const field = region(frame1, BTN.field[0], 8, BTN.field[1], 32);
    let dark = 0;
    for (let p = 0; p < field.length; p += 3) if (field[p] < 120) dark++;
    assert.ok(dark > 50, `the field shows the fake URL (${dark} dark pixels)`);
  });

  test('space advances the tour and every frame differs; the last screen is the call to action', async () => {
    const frames = [];
    for (let i = 0; i < 3; i++) {
      await player.page.keyboard.press('Space', { delay: 60 });
      await sleep(2200);
      frames.push(await readStage(player.canvas));
      save(`demo-frame${i + 2}.png`, frames.at(-1).png);
      const st = diffStats(pageArea(i === 0 ? frame1 : frames[i - 1]), pageArea(frames[i]));
      assert.ok(st.mae > 1, `frame ${i + 2} differs from the previous screen (mae ${st.mae.toFixed(2)})`);
      assert.ok(inkPct(frames.at(-1)) > 2, `frame ${i + 2} has content`);
    }
    // one more advance leaves the tour: the CTA screen (drawn in code, mostly white with the live link)
    await player.page.keyboard.press('Space', { delay: 60 });
    await sleep(1200);
    const cta = await readStage(player.canvas);
    save('demo-cta.png', cta.png);
    assert.ok(inkPct(cta) < 1, `the CTA screen is mostly white (${inkPct(cta).toFixed(2)}% ink)`);
    let dark = 0;
    for (let y = 150; y < 450; y++) for (let x = 100; x < 860; x++) if (cta.data[(y * STAGE_W + x) * 3] < 100) dark++;
    assert.ok(dark > 500, `the CTA text is drawn (${dark} dark pixels)`);
    // a click restarts the tour at frame 1
    await player.page.mouse.click(box0.x + 480, box0.y + 360);
    await sleep(2500);
    const again = await readStage(player.canvas);
    save('demo-restarted.png', again.png);
    assert.ok(diffStats(pageArea(cta), pageArea(again)).mae > 1, 'a click after the CTA restarts the tour');
  });
});

describe('higher-resolution build (--stage 1280x960)', () => {
  test('a 1280x960 stage build draws its 1280x912 scene pixel-perfect (one command, docs/project-ui.md)', async () => {
    const big = await buildBrowserProject({ out: path.join(OUT, 'browser-1280.sb3'), stage: '1280x960' });
    const server = new FakeServer();
    await server.start();
    const player = await openPlayer(browser, big, server.port, { stageW: 1280, stageH: 960 });
    try {
      await server.waitFor(() => server.acked >= 1, 30000, 'first frame');
      await sleep(400);
      const stage = await readStage(player.canvas);
      assert.equal(stage.W, 1280);
      assert.equal(stage.H, 960);
      const st = diffStats(pageArea(stage), makeScene(1280, 912));
      console.log(`1280 build (k=1): MAE ${st.mae.toFixed(3)}, bad ${st.badPct.toFixed(3)}%`);
      assert.ok(st.mae < MAE_LIMIT, `the 1280x912 scene draws correctly, MAE ${st.mae}`);
    } finally {
      await player.context.close();
      await server.stop();
    }
  });
});
