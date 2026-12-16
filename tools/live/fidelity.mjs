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
  const drawn = crop(stage.data, stage.W, BAR, H);
  const believed = live.sent;
  const st = diffStats(drawn, believed);
  step++;
  const prefix = path.join(opt.out, `${step}-${label.replace(/\W+/g, '_')}`);
  const raw = (b) => sharp(Buffer.from(b.buffer, b.byteOffset, b.length), { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
  const cmp = await makeComparison(await raw(believed), await raw(drawn), prefix);
  console.log(`${stamp()} ${label.padEnd(18)} frames=${live.stats.frames} seq=${live.seq}  mean=${st.mae.toFixed(2)}  bad=${st.badPct.toFixed(2)}%  worst area ${cmp.zoomArea}`);
  return st;
}

const click = async (x, y) => {
  const box = await canvas.boundingBox();
  await page.mouse.click(box.x + x, box.y + y);
  await sleep(600);
};

await check('1 load');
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
console.log(`images in ${opt.out} (NN-*-compare.png = server believes | stage shows, -heatmap.png, -zoom.png)`);
await context.close();
await browser.close();
live?.close();
await server.close();
await closeBrowser();
process.exit(0);
