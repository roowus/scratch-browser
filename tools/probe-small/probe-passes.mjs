// probe-small: is small-mode residue a coverage problem (more passes fix it) or a k=2 geometry bias
// (same pixels missed every pass)? Compare residue after: 1 pass+settle vs Full/Small toggle (2 extra full passes).
import fs from 'node:fs';
import { startCloudServer } from '../../server/src/cloud.js';
import { LiveSession } from '../../server/src/live.js';
import { closeBrowser } from '../../server/src/session.js';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { launchBrowser, openPlayer, readStage, sleep } from '../e2e/harness.mjs';
import sharp from 'sharp';

const BAR = 48;
const A = 'https://news.ycombinator.com';
const B = 'https://example.com';

async function settled(live, quietMs = 3000) {
  let last = -1;
  let quiet = Date.now();
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    await sleep(250);
    const f = live?.stats.frames ?? 0;
    if (f !== last || live?.inFlight || live?.queue.length) { last = f; quiet = Date.now(); }
    else if (f > 0 && Date.now() - quiet > quietMs) return;
  }
}

const browser = await launchBrowser();
const sb3 = buildBrowserProject({ out: '/tmp/probe-small/browser.sb3' });
let live;
const server = await startCloudServer({ port: 0, onConnection: (c) => (live = new LiveSession(c, { startUrl: A, settleMs: 600, log: (m) => console.log('[live]', m) })) });
const { context, canvas, page } = await openPlayer(browser, sb3, server.port, { stageW: 960, stageH: 720 });
const box = await canvas.boundingBox();
await settled(live);
// switch to small while page A is up, settle
await page.mouse.click(box.x + 870, box.y + 24);
await sleep(600);
await settled(live);
// navigate to B, settle -> residue present
await live.session.navigate(B);
await sleep(1500);
await settled(live);
const after = await readStage(canvas);

// NOW: toggle Full, settle, toggle Small, settle -> everything redrawn 2 more times (k=1 full pass + k=2 pass + settles)
await page.mouse.click(box.x + 926, box.y + 24);
await sleep(600);
await settled(live);
await page.mouse.click(box.x + 870, box.y + 24);
await sleep(600);
await settled(live);
await sleep(1000);
const retoggled = await readStage(canvas);

const cmp = (f, a, tag) => {
  const W = f.W, H = f.H;
  let bad = 0, maxd = 0, sum = 0;
  const n = (H - BAR) * W;
  for (let y = BAR; y < H; y++) for (let x = 0; x < W; x++) {
    const p = (y * W + x) * 3;
    let m = 0;
    for (let c = 0; c < 3; c++) m = Math.max(m, Math.abs(f.data[p + c] - a.data[p + c]));
    sum += m; if (m > 8) bad++; if (m > maxd) maxd = m;
  }
  console.log(`${tag}: bad>8 ${bad} (${((100 * bad) / n).toFixed(3)}%), maxdelta ${maxd}, mean ${((sum / n) / 1).toFixed(4)}`);
};
const png = (s) => sharp(s.data, { raw: { width: s.W, height: s.H, channels: 3 } }).png().toBuffer();
fs.writeFileSync('/tmp/probe-small/burnin/toggle-after.png', await png(after));
fs.writeFileSync('/tmp/probe-small/burnin/toggle-retoggled.png', await png(retoggled));
// compare each against the FRESH small-B capture from the earlier probe run
const freshSmall = await sharp('/tmp/probe-small/burnin/small-settle600-fresh.png').removeAlpha().raw().toBuffer();
cmp({ data: freshSmall, W: 960, H: 720 }, after, 'small B: fresh vs after(A->B), settle on');
cmp({ data: freshSmall, W: 960, H: 720 }, retoggled, 'small B: fresh vs after(A->B)+Full/Small toggle');
await context.close();
live.close();
await server.close();
await browser.close();
await closeBrowser();
process.exit(0);
