// probe-small: click -> outcome matrix for bar buttons and page area, in FULL mode and SMALL mode.
// Uses the real player (openPlayer) + FakeServer from tools/e2e/harness.mjs (imported, not modified).
// run: export PATH=$HOME/.local/opt/node/bin:$HOME/.local/opt/goboscript:$PATH
//      node tools/probe-small/probe-clicks.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { FakeServer, launchBrowser, openPlayer, readStage, sleep } from '../e2e/harness.mjs';

const OUT = '/tmp/probe-small';
fs.mkdirSync(OUT, { recursive: true });
const BAR = 48;
const STAGE_W = 960;
const STAGE_H = 720;

// Full-mode button geometry (tools/e2e/e2e.test.mjs BTN): [x, w]
const BTN = { back: [6, 32], fwd: [42, 32], reload: [78, 32], field: [116, 516], type: [640, 56], zout: [704, 32], zpct: [739, 56], zin: [798, 32], small: [842, 56], full: [898, 56] };
const cx = (name) => BTN[name][0] + BTN[name][1] / 2;

const browser = await launchBrowser();
const sb3 = buildBrowserProject({ out: path.join(OUT, 'browser.sb3') });
const server = new FakeServer();
await server.start();
const player = await openPlayer(browser, sb3, server.port);
let box = null;
for (let i = 0; i < 20 && !box; i++) {
  box = await player.canvas.boundingBox();
  if (!box) await sleep(500);
}
if (!box) throw new Error('no canvas box');
const report = { full: {}, small: {} };

async function click(x, y = 24, settleMs = 450) {
  const cur = server.events.length;
  await player.page.mouse.click(box.x + x, box.y + y);
  await sleep(settleMs);
  return server.events.slice(cur).map((e) => `${e.type}:${e.args.join(',')}`);
}

// wait for the first frame
await server.waitFor(() => server.acked >= 1, 30000, 'first frame');
await sleep(500);

// ------------------------------------------------ FULL mode baseline
await player.page.mouse.click(box.x + cx('zpct'), box.y + 24); // make sure zoom is 100
await sleep(300);
report.full.back = await click(cx('back'));
report.full.fwd = await click(cx('fwd'));
report.full.reload = await click(cx('reload'));
report.full.zout = await click(cx('zout'));
report.full.zpct = await click(cx('zpct')); // back to 100
report.full.zin = await click(cx('zin'));
report.full.zpct = await click(cx('zpct'));
report.full.smallSeg = await click(cx('small')); // switches to small: x event
// field / type open ask boxes; close them with Enter afterwards
report.full.field = await click(cx('field'), 800);
await player.page.keyboard.press('Enter');
await sleep(400);
report.full.type = await click(cx('type'), 800);
await player.page.keyboard.press('Enter');
await sleep(400);
// page-area clicks (full): corners and centre
for (const [px_, py] of [[100, 200], [480, 400], [859, 719], [2, BAR + 2], [958, BAR + 2], [480, BAR + 2]]) {
  report.full[`page ${px_},${py}`] = await (async () => {
    const cur = server.events.length;
    await player.page.mouse.move(box.x + px_, box.y + py);
    await sleep(120);
    await player.page.mouse.down();
    await sleep(80);
    await player.page.mouse.up();
    await sleep(300);
    return server.events.slice(cur).filter((e) => ['d', 'u', 'm', 'c'].includes(e.type)).map((e) => `${e.type}:${e.args.join(',')}`);
  })();
}
// switch back to full for cleanliness (already full after full.smallSeg? No: that click switched to SMALL)
console.log('FULL matrix:\n', JSON.stringify(report.full, null, 1));

// ------------------------------------------------ SMALL mode
// (we are in small mode already from the switch above — but be explicit and robust either way)
{
  const cur = server.events.length;
  await player.page.mouse.click(box.x + cx('small'), box.y + 24);
  await sleep(600);
  const evs = server.events.slice(cur).map((e) => e.type);
  if (evs.includes('x')) {
    await server.waitFor(() => server.sentFrames.at(-1)?.clear && server.viewport.W === 480, 10000, 'full frame 480');
    await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
    await sleep(400);
  }
}
const stage = await readStage(player.canvas);
fs.writeFileSync(path.join(OUT, 'small-mode-bar.png'), stage.png);
// confirm the drawn bar layout in small mode: sample each button's pill colour at its centre (y=24)
const samplePill = (x, y) => {
  const o = (y * stage.W + x) * 3;
  return [stage.data[o], stage.data[o + 1], stage.data[o + 2]];
};
report.small.pillSamples = Object.fromEntries(Object.entries(BTN).map(([n, [x]]) => [n, samplePill(Math.round(cx(n)), 24)]));

report.small.back = await click(cx('back'));
report.small.fwd = await click(cx('fwd'));
report.small.reload = await click(cx('reload'));
report.small.zout = await click(cx('zout'));
report.small.zpct = await click(cx('zpct'));
report.small.zin = await click(cx('zin'));
report.small.zpct = await click(cx('zpct'));
report.small.fullSeg = await click(cx('full')); // would switch back to full! undo below
if (report.small.fullSeg.some((e) => e.startsWith('x'))) {
  await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
  await sleep(300);
  const cur = server.events.length;
  await player.page.mouse.click(box.x + cx('small'), box.y + 24);
  await sleep(600);
  await server.waitFor(() => server.sentFrames.at(-1)?.clear && server.viewport.W === 480, 10000, 'full frame 480 again');
  await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
  await sleep(400);
  report.small.fullSegReswitch = server.events.slice(cur).map((e) => e.type);
}
report.small.smallSegActive = await click(cx('small')); // active segment: expected nothing
report.small.field = await click(cx('field'), 800);
await player.page.keyboard.press('Enter');
await sleep(400);
report.small.type = await click(cx('type'), 800);
await player.page.keyboard.press('Enter');
await sleep(400);
// page-area clicks in small mode: stage -> expected scene (x/2, (y-BAR)/2)
const sceneExp = (sx, sy) => `d:${Math.floor(sx / 2)},${Math.floor((sy - BAR) / 2)}`;
for (const [px_, py] of [[600, 348], [100, 200], [480, 400], [859, 719], [2, BAR + 2], [958, BAR + 2], [480, BAR + 2], [240, 200]]) {
  report.small[`page ${px_},${py}`] = await (async () => {
    const cur = server.events.length;
    await player.page.mouse.move(box.x + px_, box.y + py);
    await sleep(150);
    await player.page.mouse.down();
    await sleep(80);
    await player.page.mouse.up();
    await sleep(300);
    return server.events.slice(cur).filter((e) => ['d', 'u', 'm', 'c'].includes(e.type)).map((e) => `${e.type}:${e.args.join(',')}`);
  })();
}
console.log('SMALL matrix:\n', JSON.stringify(report.small, null, 1));
fs.writeFileSync(path.join(OUT, 'matrix.json'), JSON.stringify({ expectedPage: sceneExp, ...report }, null, 1));
await player.context.close();
await server.stop();
await browser.close();
process.exit(0);
