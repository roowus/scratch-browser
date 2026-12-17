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
    assert.deepEqual(h.args, ['1', '960', '672', '3'], 'ver, W, H and the ring size K = 3');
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
    // the chrome bar is drawn too, in the light grey bar colour (sampled right of the buttons)
    const o = (24 * STAGE_W + 940) * 3;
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

  test('(e) a click in the page area sends c,x,y in scene px', async () => {
    for (const [cx, cy] of [[100, 200], [480, 400], [859, 719], [1, BAR + 1]]) {
      await player.page.mouse.move(box.x + cx, box.y + cy);
      await player.page.mouse.down();
      await sleep(80);
      await player.page.mouse.up();
      const ev = await server.nextEvent((e) => e.type === 'c');
      const [x, y] = ev.args.map(Number);
      console.log(`click stage (${cx},${cy}) -> c,${x},${y}`);
      assert.ok(Math.abs(x - cx) <= 1 && Math.abs(y - (cy - BAR)) <= 1, `expected ~(${cx},${cy - BAR}) got (${x},${y})`);
      await sleep(100);
    }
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
    await server.waitFor(() => server.events.slice(server.cursor).filter((e) => e.type === 'c').length >= pts.length, 8000, 'all clicks');
    await sleep(500);
    const got = server.events.slice(server.cursor).filter((e) => e.type === 'c').map((e) => e.args.map(Number));
    assert.equal(got.length, pts.length, `got ${JSON.stringify(got)}`);
    got.forEach(([x, y], i) => assert.ok(Math.abs(x - pts[i][0]) <= 1 && Math.abs(y - (pts[i][1] - BAR)) <= 1, `click ${i}: ${x},${y}`));
    const ids = server.events.slice(server.cursor).map((e) => e.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    assert.equal(new Set(ids).size, ids.length);
    // the rolling list really did repeat events (the server had to dedupe)
    const rawEvents = server.rawWrites.flatMap((w) => w.split('¦')).filter((s) => s !== '');
    console.log(`${server.rawWrites.length} writes to in carried ${rawEvents.length} event copies for ${ids.length} distinct events`);
    assert.ok(rawEvents.length >= ids.length);
    for (const w of server.rawWrites) assert.ok(w.split('¦').length <= 8);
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
    await player.page.mouse.click(box.x + 698, box.y + 24);
    const input = player.page.locator('[class*=question] input, input[class*=question]').first();
    await input.waitFor({ state: 'visible', timeout: 10000 });
    await input.fill('hello, world');
    await player.page.keyboard.press('Enter');
    const ev = await server.nextEvent((e) => e.type === 't');
    assert.deepEqual(ev.args, ['hello, world']);
  });

  test('toolbar buttons send b, f, r and scroll buttons send s', async () => {
    for (const [cx, type] of [[26, 'b'], [70, 'f'], [114, 'r']]) {
      await player.page.mouse.click(box.x + cx, box.y + 24);
      const ev = await server.nextEvent((e) => e.type === type);
      assert.deepEqual(ev.args, []);
    }
    await player.page.mouse.click(box.x + 798, box.y + 24);
    const down = await server.nextEvent((e) => e.type === 's');
    assert.deepEqual(down.args, ['480', '336', '100']);
    await player.page.mouse.click(box.x + 754, box.y + 24);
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
    await player.page.mouse.click(box.x + 862, box.y + 24); // "Small"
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
    const c = await server.nextEvent((e) => e.type === 'c');
    assert.ok(Math.abs(Number(c.args[0]) - 300) <= 1 && Math.abs(Number(c.args[1]) - 150) <= 1, `got ${c.args}`);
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

describe('fallback', () => {
  test('(h) the TurboWarp fallback screen appears when no server connects', async () => {
    // nothing listens on this port: the cloud connection fails
    const player = await openPlayer(browser, sb3, 1);
    try {
      await sleep(3000);
      const early = await readStage(player.canvas);
      const bar = (s) => [...s.data.subarray((24 * STAGE_W + 940) * 3, (24 * STAGE_W + 940) * 3 + 3)];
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
