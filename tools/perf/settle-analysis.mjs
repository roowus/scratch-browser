#!/usr/bin/env node
// How many of the settle-pass strokes (live.js: redraw every touched pixel once more) are actually needed?
// One pen pass covers 99.2% of a pixel, so a pixel keeps 0.008 * |old - new| of its old colour after a pass. That is < 0.5 of a level
// (invisible after rounding) whenever |old - new| < 62. So the settle pass could skip pixels whose old/new colours are close.
// This measures, on real before/after screenshots (scroll by 100 px, text changes), how many runs that skips.
// usage: node tools/perf/settle-analysis.mjs [--real]
import { chromium } from 'playwright';
import sharp from 'sharp';
import { f1, sleep, startFixtures } from './lib.mjs';

const W = 960;
const H = 672;
const fx = await startFixtures();
const browser = await chromium.launch({ headless: true, args: ['--disable-smooth-scrolling'] });
const pages = [['local long text', fx.url('/long.html')]];
if (process.argv.includes('--real')) pages.push(['news.ycombinator.com', 'https://news.ycombinator.com'], ['wikipedia Scratch', 'https://en.wikipedia.org/wiki/Scratch_(programming_language)']);
const shot = async (page) => {
  const { data } = await sharp(await page.screenshot({ type: 'png' })).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.length);
};
function countRuns(B, mask) {
  let runs = 0;
  for (let y = 0; y < H; y++) {
    let x = 0;
    while (x < W) {
      let p = y * W + x;
      if (!mask[p]) { x++; continue; }
      const r = B[p * 3], g = B[p * 3 + 1], b = B[p * 3 + 2];
      let x2 = x + 1;
      while (x2 < W) {
        p = y * W + x2;
        if (!mask[p] || B[p * 3] !== r || B[p * 3 + 1] !== g || B[p * 3 + 2] !== b) break;
        x2++;
      }
      runs++;
      x = x2;
    }
  }
  return runs;
}
console.log('| page (scroll 100 px) | first-pass runs (changed pixels) | settle runs: all touched | skip if max channel change < 32 | < 48 | < 62 | < 96 | residual error of skipped pixels at 62: mean / max levels |\n|---|---|---|---|---|---|---|---|');
for (const [name, url] of pages) {
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'load', timeout: 60000 }).catch(() => {});
  await sleep(2500);
  const A = await shot(page);
  await page.mouse.move(400, 300);
  await page.mouse.wheel(0, 100);
  await sleep(900);
  const B = await shot(page);
  const n = W * H;
  const touched = new Uint8Array(n);
  const dmax = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    const d = Math.max(Math.abs(A[p * 3] - B[p * 3]), Math.abs(A[p * 3 + 1] - B[p * 3 + 1]), Math.abs(A[p * 3 + 2] - B[p * 3 + 2]));
    dmax[p] = d;
    touched[p] = d > 0 ? 1 : 0;
  }
  const first = countRuns(B, touched);
  const row = [first];
  let resSum = 0, resN = 0, resMax = 0;
  const all = countRuns(B, touched);
  const cols = [all];
  for (const T of [32, 48, 62, 96]) {
    const m = new Uint8Array(n);
    for (let p = 0; p < n; p++) if (touched[p] && dmax[p] >= T) m[p] = 1;
    cols.push(countRuns(B, m));
    if (T === 62) for (let p = 0; p < n; p++) if (touched[p] && dmax[p] < T) { const e = 0.008 * dmax[p]; resSum += e; resN++; if (e > resMax) resMax = e; }
  }
  console.log(`| ${name} | ${first} | ${cols.map((c, i) => (i === 0 ? c : `${c} (${f1((100 * c) / all)}%)`)).join(' | ')} | ${(resSum / Math.max(1, resN)).toFixed(3)} / ${resMax.toFixed(2)} |`);
  await ctx.close();
}
await browser.close();
process.exit(0);
