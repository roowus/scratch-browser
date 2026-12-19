// probe-small: burn-in at k=2 (small mode) vs k=1 (full), with the settle pass on (default 600 ms) and off (0).
// Copy of the tools/live/burnin.mjs approach, driven through the CURRENT tree's LiveSession (not modified).
// For each config: FRESH = session shows page B from the start; AFTER = session starts on page A, then navigates to B.
// burn-in = AFTER vs FRESH over the page area (stage rows BAR..). Small mode = click the Small segment first.
// usage: node tools/probe-small/probe-burnin.mjs [--quick]
import fs from 'node:fs';
import path from 'node:path';
import { startCloudServer } from '../../server/src/cloud.js';
import { LiveSession } from '../../server/src/live.js';
import { closeBrowser } from '../../server/src/session.js';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { launchBrowser, openPlayer, readStage, sleep } from '../e2e/harness.mjs';
import sharp from 'sharp';

const OUT = '/tmp/probe-small/burnin';
fs.mkdirSync(OUT, { recursive: true });
const BAR = 48;
const A = 'https://news.ycombinator.com';
const B = 'https://example.com';
const SETTLE_QUIET = 3000; // ms of frame silence before we call it settled

const logs = [];
const log = (m) => logs.push(String(m));

async function run(browser, sb3, mode, settleMs, startUrl, thenUrl) {
  logs.length = 0;
  let live;
  const server = await startCloudServer({ port: 0, onConnection: (c) => (live = new LiveSession(c, { startUrl, settleMs, log })) });
  const { context, canvas } = await openPlayer(browser, sb3, server.port, { stageW: 960, stageH: 720 });
  const settled = async () => {
    let last = -1;
    let quiet = Date.now();
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      await sleep(250);
      const f = live?.stats.frames ?? 0;
      if (f !== last || live?.inFlight || live?.queue.length) {
        last = f;
        quiet = Date.now();
      } else if (f > 0 && Date.now() - quiet > SETTLE_QUIET) return;
    }
  };
  await settled();
  if (mode === 'small') {
    // switch to Small: click the Small segment, then wait for the 480x336 full frame
    const box = await canvas.boundingBox();
    await context.pages()[0].mouse.click(box.x + 870, box.y + 24);
    await sleep(500);
    await settled();
  }
  if (thenUrl) {
    await live.session.navigate(thenUrl);
    await sleep(1500);
    await settled();
  }
  await sleep(1000);
  const stage = await readStage(canvas);
  const settlePasses = logs.filter((l) => l.startsWith('settle:')).length;
  await context.close();
  live.close();
  await server.close();
  return { stage, settlePasses };
}

function stats(fresh, after) {
  const { W, H } = fresh;
  let sum = 0;
  let bad = 0;
  const n = (H - BAR) * W;
  for (let y = BAR; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 3;
      let m = 0;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(fresh.data[p + c] - after.data[p + c]);
        sum += d;
        if (d > m) m = d;
      }
      if (m > 8) bad++;
    }
  }
  return { mae: +(sum / (n * 3)).toFixed(3), badPctGt8: +((100 * bad) / n).toFixed(3) };
}

const png = (s) => sharp(s.data, { raw: { width: s.W, height: s.H, channels: 3 } }).png().toBuffer();
const browser = await launchBrowser();
const sb3 = buildBrowserProject({ out: '/tmp/probe-small/browser.sb3' });
const rows = [];
for (const mode of ['full', 'small']) {
  for (const settleMs of [600, 0]) {
    const fresh = await run(browser, sb3, mode, settleMs, B, null);
    const after = await run(browser, sb3, mode, settleMs, A, B);
    const st = stats(fresh.stage, after.stage);
    const tag = `${mode}-settle${settleMs}`;
    fs.writeFileSync(path.join(OUT, `${tag}-fresh.png`), await png(fresh.stage));
    fs.writeFileSync(path.join(OUT, `${tag}-after.png`), await png(after.stage));
    rows.push({ mode, settleMs, ...st, settlePassesFresh: fresh.settlePasses, settlePassesAfter: after.settlePasses });
    console.log(JSON.stringify(rows[rows.length - 1]));
  }
}
console.table(rows);
await browser.close();
await closeBrowser();
process.exit(0);
