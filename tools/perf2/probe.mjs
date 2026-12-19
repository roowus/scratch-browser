// Exploration: how does Page.startScreencast behave (first frame on a static page, sizes, resize, navigation)?
import sharp from 'sharp';
import { launchBrowser } from '../../server/src/session.js';
import { startFixtures, sleep, now } from '../perf/lib.mjs';
const fx = await startFixtures();
const browser = await launchBrowser();
const ctx = await browser.newContext({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
const frames = [];
cdp.on('Page.screencastFrame', async (ev) => {
  const png = Buffer.from(ev.data, 'base64');
  const m = await sharp(png).metadata();
  frames.push({ t: now(), w: m.width, h: m.height, meta: ev.metadata });
  cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
});
await page.goto(fx.url('/flat.html'));
let t0 = now();
await cdp.send('Page.startScreencast', { format: 'png', maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
await sleep(1500);
console.log('static after start: frames', frames.length, frames.map((f) => `${f.w}x${f.h}@${(f.t - t0).toFixed(0)}`).join(' '));
for (const [w, h] of [[800, 600], [161, 121], [1920, 1080], [333, 777], [640, 480]]) {
  frames.length = 0; t0 = now();
  await page.setViewportSize({ width: w, height: h });
  await sleep(800);
  console.log(`resize ${w}x${h}: ${frames.map((f) => `${f.w}x${f.h}@${(f.t - t0).toFixed(0)}`).join(' ')}`);
}
frames.length = 0; t0 = now();
await page.goto(fx.url('/long.html')); await sleep(800);
console.log('nav same origin', frames.length, frames.map((f) => `${f.w}x${f.h}@${(f.t - t0).toFixed(0)}`).join(' '));
frames.length = 0; t0 = now();
await page.goto('about:blank'); await sleep(800);
console.log('nav about:blank', frames.length);
frames.length = 0; t0 = now();
await page.goto(fx.url('/flat.html')); await sleep(800);
console.log('nav back', frames.length);
await browser.close(); fx.close();
