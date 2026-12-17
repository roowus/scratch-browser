// End-to-end test of scratch/browser against a fake protocol server, in the real TurboWarp player.
// run:  export PATH=$HOME/.local/opt/node/bin:$HOME/.local/opt/goboscript:$PATH LD_LIBRARY_PATH=$HOME/.local/opt/chromium-libs/usr/lib/x86_64-linux-gnu
//       node --test tools/e2e/e2e.test.mjs        (about 35 s; needs internet for turbowarp.org; artefacts in $E2E_OUT or /tmp/e2e-out)
// env:  GOBOSCRIPT=/path/to/goboscript, HEADED=1 to watch, DEBUG=1 for page console output
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { buildBrowserProject } from './sb3.mjs';
import { FakeServer, blank, crop, diffStats, fillRect, launchBrowser, makeScene, openPlayer, readStage, sleep } from './harness.mjs';

const OUT = process.env.E2E_OUT ?? path.join(os.tmpdir(), 'e2e-out');
fs.mkdirSync(OUT, { recursive: true });
const BAR = 48; // keep in sync with BAR in scratch/browser/main.gs
const STAGE_W = 960;
const STAGE_H = 720;
const MAE_LIMIT = 3; // mean abs error per channel (0..255) accepted in the page area


// ---- chrome bar geometry (keep in sync with btn_x / btn_w in scratch/browser/main.gs; docs/project-ui.md)
const BTN = { back: [6, 32], fwd: [42, 32], reload: [78, 32], field: [116, 438], type: [562, 56], up: [626, 32], down: [662, 32], zout: [704, 32], zpct: [739, 56], zin: [798, 32], small: [842, 56], full: [898, 56] };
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
const C_BAR = 0xd0d4da;
const C_BTN = 0xf4f5f7;
const C_ACTIVE = 0x2b2f36;
const C_TRACK = 0xb4bac4;
const C_PROG = 0x1f6fea;

let browser;
let sb3;
before(async () => {
  sb3 = buildBrowserProject({ out: path.join(OUT, 'browser.sb3') });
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
    await player.page.mouse.click(box.x + 590, box.y + 24); // Type
    const input = player.page.locator('[class*=question] input, input[class*=question]').first();
    await input.waitFor({ state: 'visible', timeout: 10000 });
    await input.fill('hello, world');
    await player.page.keyboard.press('Enter');
    const ev = await server.nextEvent((e) => e.type === 't');
    assert.deepEqual(ev.args, ['hello, world']);
  });

  test('toolbar buttons send b, f, r and scroll buttons send s', async () => {
    for (const [cx, type] of [[22, 'b'], [58, 'f'], [94, 'r']]) {
      await player.page.mouse.click(box.x + cx, box.y + 24);
      const ev = await server.nextEvent((e) => e.type === type);
      assert.deepEqual(ev.args, []);
    }
    await player.page.mouse.click(box.x + 678, box.y + 24);
    const down = await server.nextEvent((e) => e.type === 's');
    assert.deepEqual(down.args, ['480', '336', '100']);
    await player.page.mouse.click(box.x + 642, box.y + 24);
    const up = await server.nextEvent((e) => e.type === 's');
    assert.deepEqual(up.args, ['480', '336', '-100']);
  });

  test('keys: arrows scroll, others become k events', async () => {
    await player.page.mouse.move(box.x + 300, box.y + 300);
    await player.page.keyboard.press('ArrowDown', { delay: 60 });
    assert.deepEqual((await server.nextEvent((e) => e.type === 's')).args, ['480', '336', '100']);
    await player.page.keyboard.press('ArrowUp', { delay: 60 });
    assert.deepEqual((await server.nextEvent((e) => e.type === 's')).args, ['480', '336', '-100']);
    for (const [key, name] of [['a', 'a'], ['Enter', 'enter'], ['Backspace', 'backspace'], [' ', 'space'], ['ArrowLeft', 'left arrow'], ['PageDown', 'page down'], ['Escape', 'escape'], ['PageUp', 'page up'], ['Home', 'home'], ['End', 'end'], ['Delete', 'delete'], ['7', '7']]) {
      server.cursor = server.events.length;
      await player.page.keyboard.press(key, { delay: 60 });
      await sleep(250);
      const evs = server.events.slice(server.cursor).filter((e) => e.type === 'k' || e.type === 's');
      console.log(`key ${JSON.stringify(key)} ->`, evs.map((e) => e.raw).join(' | ') || '(nothing)');
    }
    server.cursor = server.events.length;
    await player.page.keyboard.press('a', { delay: 60 });
    assert.deepEqual((await server.nextEvent((e) => e.type === 'k')).args, ['a']);
    await player.page.keyboard.press('Enter', { delay: 60 });
    assert.deepEqual((await server.nextEvent((e) => e.type === 'k')).args, ['enter']);
  });

  test('Shift gives capitals and shifted symbols, punctuation works, Ctrl+key is ignored', async () => {
    await player.page.mouse.move(box.x + 300, box.y + 300);
    const kp = async (...keys) => {
      server.cursor = server.events.length;
      const [mods, key] = [keys.slice(0, -1), keys.at(-1)];
      for (const m of mods) await player.page.keyboard.down(m);
      await player.page.keyboard.press(key, { delay: 60 });
      for (const m of mods.reverse()) await player.page.keyboard.up(m);
      await sleep(350);
      return server.events.slice(server.cursor).filter((e) => e.type === 'k').map((e) => e.args[0]);
    };
    assert.deepEqual(await kp('a'), ['a']);
    assert.deepEqual(await kp('Shift', 'A'), ['A'], 'Shift+a is a capital');
    assert.deepEqual(await kp('Shift', 'Z'), ['Z']);
    // a real keyboard reports the produced character (event.key = '!') for Shift+1, so press that character
    assert.deepEqual(await kp('Shift', '!'), ['!'], 'Shift+1');
    assert.deepEqual(await kp('Shift', '@'), ['@']);
    assert.deepEqual(await kp('Shift', ':'), [':']);
    assert.deepEqual(await kp('.'), ['.']);
    assert.deepEqual(await kp('-'), ['-']);
    assert.deepEqual(await kp('/'), ['/']);
    assert.deepEqual(await kp('Shift', '?'), ['?']);
    assert.deepEqual(await kp('Shift', '"'), ['"']);
    assert.deepEqual(await kp('Control', 'a'), [], 'Ctrl+a must not type an "a"');
    assert.deepEqual(await kp('b'), ['b'], 'and the next plain key still works');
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
    // x = 558 is the gap between the URL field and Type: the bar, but no button
    await player.page.mouse.move(box.x + 558, box.y + 24);
    await player.page.mouse.down();
    await sleep(120);
    await player.page.mouse.up();
    await sleep(300);
    await player.page.mouse.move(box.x + 558, box.y + 24);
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

  test('the Small | Full switch draws Full as the active segment in full mode', async () => {
    await sleep(300);
    const stage = await readStage(player.canvas);
    assert.ok(near(px(stage, 930, 12), C_ACTIVE), `Full segment should be dark: ${px(stage, 930, 12)}`);
    assert.ok(near(px(stage, 860, 12), C_BTN), `Small segment should be light: ${px(stage, 860, 12)}`);
    // light text on the dark segment, dark text on the light one
    const count = (x0, y0, w, h, pred) => {
      let n = 0;
      for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) if (pred(px(stage, x, y))) n++;
      return n;
    };
    assert.ok(count(900, 14, 52, 20, (p) => p[0] > 200 && p[1] > 200) > 20, 'active segment has light text');
    assert.ok(count(844, 14, 52, 20, (p) => p[0] < 90) > 20, 'inactive segment has dark text');
    save('bar-full.png', (await readStage(player.canvas)).png);
  });

  test('clicking the ACTIVE segment (Full, in full mode) does nothing: no event, no repaint', async () => {
    const before = await readStage(player.canvas);
    server.cursor = server.events.length;
    const seq0 = server.seq;
    await player.page.mouse.click(box.x + cx('full'), box.y + 24);
    await sleep(800);
    assert.deepEqual(server.eventsSince(server.cursor).map((e) => e.raw), [], 'no event at all');
    assert.equal(server.seq, seq0, 'no new frame');
    const after = await readStage(player.canvas);
    assert.equal(Buffer.compare(before.data, after.data), 0, 'the stage is pixel-identical');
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
    assert.ok(back.mae < 0.5 && back.badPct === 0, `back to the 100% readout: ${JSON.stringify(back)}`); // not bit-exact: antialiased pill edges accumulate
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

  test('small-screen mode: x event, then a 480x336 scene is drawn at 2x', async () => {
    server.cursor = server.events.length;
    await player.page.mouse.click(box.x + 870, box.y + 24); // the "Small" segment
    const x = await server.nextEvent((e) => e.type === 'x');
    assert.deepEqual(x.args.slice(0, 2), ['480', '336']);
    await server.waitFor(() => server.sentFrames.at(-1).clear && server.viewport.W === 480, 10000, 'full frame');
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

  test('small mode: the switch shows Small as active, drag coordinates use k = 2, hover works', async () => {
    const stage = await readStage(player.canvas);
    save('bar-small.png', stage.png);
    assert.ok(near(px(stage, 860, 12), C_ACTIVE), `Small segment should be dark: ${px(stage, 860, 12)}`);
    assert.ok(near(px(stage, 930, 12), C_BTN), `Full segment should be light: ${px(stage, 930, 12)}`);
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

  test('clicking the ACTIVE segment (Small, in small mode) does nothing; Full switches back and Small forth again', async () => {
    const before = await readStage(player.canvas);
    server.cursor = server.events.length;
    const seq0 = server.seq;
    await player.page.mouse.click(box.x + cx('small'), box.y + 24);
    await sleep(800);
    assert.deepEqual(server.eventsSince(server.cursor).map((e) => e.raw), [], 'no event at all');
    assert.equal(server.seq, seq0, 'no new frame');
    assert.equal(Buffer.compare(before.data, (await readStage(player.canvas)).data), 0, 'no repaint');
    // the inactive segment switches
    await player.page.mouse.click(box.x + cx('full'), box.y + 24);
    const x1 = await server.nextEvent((e) => e.type === 'x');
    assert.deepEqual(x1.args.slice(0, 2), ['960', '672']);
    await server.waitFor(() => server.sentFrames.at(-1).clear && server.viewport.W === 960, 10000, 'full frame');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    await sleep(400);
    let stage = await readStage(player.canvas);
    assert.ok(near(px(stage, 930, 12), C_ACTIVE) && near(px(stage, 860, 12), C_BTN), 'Full is active again');
    const st = diffStats(pageArea(stage), makeScene(960, 672));
    assert.ok(st.mae < MAE_LIMIT, `full-size picture again, MAE ${st.mae}`);
    await player.page.mouse.click(box.x + cx('small'), box.y + 24);
    const x2 = await server.nextEvent((e) => e.type === 'x' && e.args[0] === '480');
    assert.deepEqual(x2.args.slice(0, 2), ['480', '336']);
    await server.waitFor(() => server.sentFrames.at(-1).clear && server.viewport.W === 480, 10000, 'full frame');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    await sleep(400);
    stage = await readStage(player.canvas);
    assert.ok(near(px(stage, 860, 12), C_ACTIVE) && near(px(stage, 930, 12), C_BTN), 'Small is active again');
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

  test('no page errors', () => {
    const errs = player.errors.filter((e) => !/interest-cohort|GL Driver|Permissions-Policy/.test(e));
    assert.deepEqual(errs, []);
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
});
