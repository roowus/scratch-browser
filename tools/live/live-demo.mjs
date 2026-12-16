#!/usr/bin/env node
// Live end-to-end run with NOTHING faked: the real server (LiveSession + headless Chromium), the real Scratch
// project (scratch/browser) and the real turbowarp.org player. Saves screenshots of the Scratch stage.
//
// usage: node tools/live/live-demo.mjs [--url https://example.com] [--click 300,606 ...] [--out ~/scratch-browser-demo/live]
//   --click X,Y   click the Scratch stage at stage pixel X,Y (repeatable); waits for the page to settle, saves a shot
//   --type TEXT   after the clicks, use the project's "type" flow? (not automated yet)
// env: same as the other tools (PATH with node+goboscript, LD_LIBRARY_PATH for Chromium), DEBUG=1 for page logs.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { startCloudServer } from '../../server/src/cloud.js';
import { LiveSession } from '../../server/src/live.js';
import { closeBrowser } from '../../server/src/session.js';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { launchBrowser, openPlayer, readStage, sleep } from '../e2e/harness.mjs';

const { values: opt } = parseArgs({
  options: {
    url: { type: 'string', default: 'https://en.wikipedia.org/wiki/Scratch_(programming_language)' },
    click: { type: 'string', multiple: true, default: [] },
    out: { type: 'string', default: path.join(os.homedir(), 'scratch-browser-demo', 'live') },
    settle: { type: 'string', default: '4000' },
    timeout: { type: 'string', default: '120' },
  },
});
fs.mkdirSync(path.dirname(opt.out), { recursive: true });

const t0 = performance.now();
const stamp = () => `${((performance.now() - t0) / 1000).toFixed(1).padStart(5)}s`;
const sb3 = buildBrowserProject();

let live;
const server = await startCloudServer({
  port: 0,
  onConnection: (conn) => {
    live = new LiveSession(conn, { startUrl: opt.url, log: (...a) => console.log(stamp(), '[server]', ...a) });
    conn.on('set', (name, v) => process.env.DEBUG && console.log(stamp(), '[ev]', name, String(v).slice(0, 100)));
  },
});

const browser = await launchBrowser();
const { context, page, canvas, errors } = await openPlayer(browser, sb3, server.port);
console.log(stamp(), 'player open, flag clicked');

const waitSettled = async (label) => {
  // settled = at least one frame was acked and nothing new has been sent for `settle` ms
  const deadline = Date.now() + Number(opt.timeout) * 1000;
  let lastFrames = -1;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    await sleep(250);
    const frames = live?.stats.frames ?? 0;
    const busy = live?.inFlight || live?.queue.length; // idle background polling (capturing) does not count
    if (process.env.DEBUG_STATE && Date.now() % 5000 < 300) console.log(stamp(), 'state', { seq: live?.seq, inFlight: live?.inFlight, queue: live?.queue.length, capturing: live?.capturing, needCapture: live?.needCapture });
    if (frames !== lastFrames || busy) {
      lastFrames = frames;
      quietSince = Date.now();
    } else if (frames > 0 && Date.now() - quietSince > Number(opt.settle)) break;
  }
  console.log(stamp(), `${label}: settled after ${live?.stats.frames} frames, ${(live?.stats.digits / 1e6).toFixed(2)}M digits total`);
};

const shot = async (name) => {
  const { png } = await readStage(canvas);
  const file = `${opt.out}-${name}.png`;
  fs.writeFileSync(file, png);
  console.log(stamp(), 'saved', file);
};

await waitSettled('first page');
await shot('1-first');

let i = 2;
for (const c of opt.click) {
  const [x, y] = c.split(',').map(Number);
  console.log(stamp(), `click stage (${x},${y})`);
  const box = await canvas.boundingBox();
  await page.mouse.click(box.x + x, box.y + y);
  await sleep(500);
  await waitSettled(`after click ${i - 1}`);
  await shot(`${i++}-click`);
}
if (errors.length) console.log('page errors:', errors.filter((e) => !/interest-cohort|GL Driver/.test(e)).slice(0, 3));

await context.close();
await browser.close();
live?.close();
await server.close();
await closeBrowser();
process.exit(0);
