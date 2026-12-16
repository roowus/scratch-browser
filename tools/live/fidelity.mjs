#!/usr/bin/env node
// Burn-in / fidelity check: after every step of a browsing session, compare what the SERVER believes the project shows
// (live.sent, the last screenshot it diffed against) with the pixels actually on the Scratch stage. Any mismatch that
// persists after the page settled is "burn-in" (old pixels that were not cleared, or pixels that were never drawn).
//
// usage: node tools/live/fidelity.mjs [--url https://news.ycombinator.com] [--out /tmp/fidelity]
//   steps: load, click "new" link, back button, reload button, click "past" link
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { startCloudServer } from '../../server/src/cloud.js';
import { LiveSession } from '../../server/src/live.js';
import { closeBrowser } from '../../server/src/session.js';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { crop, diffStats, launchBrowser, openPlayer, readStage, sleep } from '../e2e/harness.mjs';
import { makeComparison } from '../demo/compare.mjs';

const { values: opt } = parseArgs({
  options: {
    url: { type: 'string', default: 'https://news.ycombinator.com' },
    out: { type: 'string', default: '/tmp/fidelity' },
    settle: { type: 'string', default: '3500' },
    stress: { type: 'boolean', default: false }, // only run the rapid-toggle stress sequences
  },
});
fs.mkdirSync(opt.out, { recursive: true });
const BAR = 48;
const t0 = performance.now();
const stamp = () => `${((performance.now() - t0) / 1000).toFixed(1).padStart(5)}s`;

let live;
const server = await startCloudServer({
  port: 0,
  onConnection: (conn) => {
    live = new LiveSession(conn, { startUrl: opt.url, log: process.env.VERBOSE ? (...a) => console.log(stamp(), '[server]', ...a) : undefined });
  },
});
const browser = await launchBrowser();
const { page, canvas, context } = await openPlayer(browser, buildBrowserProject(), server.port);

async function settled() {
  let quietSince = Date.now();
  let last = -1;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    await sleep(250);
    const frames = live?.stats.frames ?? 0;
    if (frames !== last || live?.inFlight || live?.queue.length) {
      last = frames;
      quietSince = Date.now();
    } else if (frames > 0 && Date.now() - quietSince > Number(opt.settle)) return;
  }
  console.log('WARNING: did not settle');
}

let step = 0;
async function check(label) {
  await settled();
  await sleep(800);
  const stage = await readStage(canvas);
  const W = live.W;
  const H = live.H;
  const f = Math.max(1, Math.round(stage.W / W)); // 1 in full mode, 2 in small mode
  const drawn = crop(stage.data, stage.W, BAR, H * f);
  let believed = live.sent;
  if (f > 1) {
    // small mode: every scene pixel is drawn as an f x f block
    const up = new Uint8Array(W * f * H * f * 3);
    for (let y = 0; y < H * f; y++) for (let x = 0; x < W * f; x++) {
      const src = (Math.floor(y / f) * W + Math.floor(x / f)) * 3;
      up.set(believed.subarray(src, src + 3), (y * W * f + x) * 3);
    }
    believed = up;
  }
  const st = diffStats(drawn, believed);
  step++;
  const prefix = path.join(opt.out, `${step}-${label.replace(/\W+/g, '_')}`);
  const raw = (b) => sharp(Buffer.from(b.buffer, b.byteOffset, b.length), { raw: { width: W * f, height: H * f, channels: 3 } }).png().toBuffer();
  const cmp = await makeComparison(await raw(believed), await raw(drawn), prefix);
  console.log(`${stamp()} ${label.padEnd(18)} scene=${W}x${H} frames=${live.stats.frames} seq=${live.seq}  mean=${st.mae.toFixed(2)}  bad=${st.badPct.toFixed(2)}%  worst area ${cmp.zoomArea}`);
  return st;
}

const click = async (x, y) => {
  const box = await canvas.boundingBox();
  await page.mouse.click(box.x + x, box.y + y);
  await sleep(600);
};

await check('1 load');
if (opt.stress) {
  // rapid toggles: click Small/Full again before the previous switch has finished drawing
  for (let round = 1; round <= 3; round++) {
    await click(862, 24);
    await sleep(120 * round);
    await click(862, 24);
    await sleep(120 * round);
    await click(862, 24);
    await check(`S${round} 3 quick toggles`);
    await click(862, 24); // back to the other mode
    await sleep(700);
    await click(222, 150); // click into the page right after switching
    await sleep(200);
    await click(862, 24);
    await check(`S${round} toggle+click+toggle`);
  }
} else {
await click(222, 67);
await check('2 click new');
await click(46, 24); // back button
await check('3 back');
await click(113, 24); // reload button
await check('4 reload');
await click(264, 67);
await check('5 click past');
await click(113, 24);
await check('6 reload again');
await click(862, 24); // Small
await check('7 small mode');
await click(862, 24); // Full again
await check('8 full mode');
await click(862, 24);
await check('9 small again');
await click(222, 67); // click inside the page while small
await check('10 click (small)');
await click(862, 24);
await check('11 full again');
}
console.log(`images in ${opt.out} (NN-*-compare.png = server believes | stage shows, -heatmap.png, -zoom.png)`);
await context.close();
await browser.close();
live?.close();
await server.close();
await closeBrowser();
process.exit(0);
