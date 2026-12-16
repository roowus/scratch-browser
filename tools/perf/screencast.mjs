#!/usr/bin/env node
// Upper bound of Page.startScreencast (lossless PNG) versus back-to-back CDP captureScreenshot (png, optimizeForSpeed) on a page that changes
// every frame. Both include the sharp decode. usage: node tools/perf/screencast.mjs [--seconds 6]
import { chromium } from 'playwright';
import sharp from 'sharp';
import { cpuProbe, f1, loadavg, now, sleep, startFixtures } from './lib.mjs';

const W = 960, H = 672;
const secs = Number(process.argv[process.argv.indexOf('--seconds') + 1] || 6);
const fx = await startFixtures();
const browser = await chromium.launch({ headless: true });
console.log(`machine: load ${loadavg().map((v) => v.toFixed(1)).join(' ')}, cpu probe ${cpuProbe().ms.toFixed(0)} ms`);
console.log('| method | page changes every | frames/s (with sharp decode) |\n|---|---|---|');
for (const ms of [5, 100]) {
  for (const method of ['captureScreenshot png optimizeForSpeed, back to back', 'screencast png (ack after decode)']) {
    const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.goto(fx.url(`/counter.html?ms=${ms}`));
    await sleep(500);
    const cdp = await ctx.newCDPSession(page);
    let n = 0;
    const t0 = now();
    if (method.startsWith('capture')) {
      while (now() - t0 < secs * 1000) {
        const r = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, fromSurface: true });
        await sharp(Buffer.from(r.data, 'base64')).removeAlpha().raw().toBuffer();
        n++;
      }
    } else {
      cdp.on('Page.screencastFrame', async (ev) => {
        await sharp(Buffer.from(ev.data, 'base64')).removeAlpha().raw().toBuffer();
        n++;
        cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
      });
      await cdp.send('Page.startScreencast', { format: 'png', maxWidth: W, maxHeight: H, everyNthFrame: 1 });
      await sleep(secs * 1000);
      await cdp.send('Page.stopScreencast');
    }
    console.log(`| ${method} | ${ms} ms | ${f1(n / ((now() - t0) / 1000))} |`);
    await ctx.close();
  }
}
await browser.close();
process.exit(0);
