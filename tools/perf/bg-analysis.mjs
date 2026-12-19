#!/usr/bin/env node
// How many runs / digits does "clear to the dominant colour, then skip its runs" save on full paints of real pages?
// usage: node tools/perf/bg-analysis.mjs [--real]
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { fullFrameRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';
import { f1, here, sleep, startFixtures } from './lib.mjs';

const W = 960;
const H = 672;
const fx = await startFixtures();
const browser = await chromium.launch({ headless: true });
const pages = [['local flat', fx.url('/flat.html')], ['local long text', fx.url('/long.html')]];
if (process.argv.includes('--real')) pages.push(['example.com', 'https://example.com'], ['news.ycombinator.com', 'https://news.ycombinator.com'], ['wikipedia Scratch', 'https://en.wikipedia.org/wiki/Scratch_(programming_language)'], ['wikipedia Cat (image heavy)', 'https://en.wikipedia.org/wiki/Cat']);
console.log('| page | runs | colours | dominant colour | its runs | its pixels % | runs after skip | saved % | digits | digits after skip | encode ms | encode ms after skip |\n|---|---|---|---|---|---|---|---|---|---|---|---|');
const out = {};
const lossy = [];
const halves = [];
/** Greedy horizontal run merge: a run keeps extending while every channel is within `t` of the run's first pixel. */
function toleranceRuns(rgb, W, H, t) {
  const runs = [];
  for (let y = 0; y < H; y++) {
    let x = 0;
    while (x < W) {
      const i0 = (y * W + x) * 3;
      const r = rgb[i0], g = rgb[i0 + 1], b = rgb[i0 + 2];
      let e = x + 1;
      while (e < W) {
        const i = (y * W + e) * 3;
        if (Math.abs(rgb[i] - r) > t || Math.abs(rgb[i + 1] - g) > t || Math.abs(rgb[i + 2] - b) > t) break;
        e++;
      }
      runs.push({ x, y, w: e - x, rgb: (r << 16) | (g << 8) | b });
      x = e;
    }
  }
  return runs;
}
function runsError(rgb, runs, W) {
  let sum = 0, max = 0, bad = 0;
  for (const r of runs) {
    const R = (r.rgb >> 16) & 255, G = (r.rgb >> 8) & 255, B = r.rgb & 255;
    for (let x = r.x; x < r.x + r.w; x++) {
      const i = (r.y * W + x) * 3;
      const d = Math.abs(rgb[i] - R) + Math.abs(rgb[i + 1] - G) + Math.abs(rgb[i + 2] - B);
      sum += d;
      const m = Math.max(Math.abs(rgb[i] - R), Math.abs(rgb[i + 1] - G), Math.abs(rgb[i + 2] - B));
      if (m > max) max = m;
      if (m > 0) bad++;
    }
  }
  return { mae: sum / (rgb.length), max, badPct: (100 * bad) / (rgb.length / 3) };
}
for (const [name, url] of pages) {
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'load', timeout: 60000 }).catch(() => {});
  await sleep(2500);
  const png = await page.screenshot({ type: 'png' });
  const { data } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const rgb = new Uint8Array(data.buffer, data.byteOffset, data.length);
  const runs = fullFrameRuns(rgb, W, H);
  const byColourRuns = new Map();
  const byColourPx = new Map();
  for (const r of runs) {
    byColourRuns.set(r.rgb, (byColourRuns.get(r.rgb) ?? 0) + 1);
    byColourPx.set(r.rgb, (byColourPx.get(r.rgb) ?? 0) + r.w);
  }
  const [dom, domRuns] = [...byColourRuns].sort((a, b) => b[1] - a[1])[0];
  const rest = runs.filter((r) => r.rgb !== dom);
  const t0 = performance.now();
  const d1 = encodeFrames({ W, H, runs, clear: true }).reduce((a, p) => a + p.length, 0);
  const t1 = performance.now();
  const d2 = encodeFrames({ W, H, runs: rest, clear: true }).reduce((a, p) => a + p.length, 0) + 8;
  const t2 = performance.now();
  console.log(`| ${name} | ${runs.length} | ${byColourRuns.size} | #${dom.toString(16).padStart(6, '0')} | ${domRuns} | ${f1((100 * byColourPx.get(dom)) / (W * H))} | ${rest.length} | ${f1((100 * (runs.length - rest.length)) / runs.length)} | ${d1} | ${d2} | ${f1(t1 - t0)} | ${f1(t2 - t1)} |`);
  const half = await sharp(png).removeAlpha().resize(W / 2, H / 2, { kernel: 'lanczos3' }).raw().toBuffer();
  const hr = fullFrameRuns(new Uint8Array(half.buffer, half.byteOffset, half.length), W / 2, H / 2);
  halves.push(`| ${name} | ${runs.length} | ${hr.length} | ${f1((100 * hr.length) / runs.length)} |`);
  for (const t of [0, 1, 2, 3, 4, 8]) {
    const rt = toleranceRuns(rgb, W, H, t);
    const e = runsError(rgb, rt, W);
    lossy.push(`| ${name} | ${t} | ${rt.length} | ${f1((100 * (runs.length - rt.length)) / runs.length)} | ${e.mae.toFixed(3)} | ${e.max} | ${e.badPct.toFixed(2)} |`);
  }
  out[name] = { runs: runs.length, colours: byColourRuns.size, domRuns, rest: rest.length, d1, d2 };
  await ctx.close();
}
console.log('\n### half-resolution (k = 2) first pass: runs to draw\n\n| page | full-res runs | half-res runs | % of full |\n|---|---|---|---|');
for (const l of halves) console.log(l);
console.log('\n### lossy run merging (merge while every channel is within t of the run start), error vs the screenshot BEFORE the pen adds its own 0.69 mean / 3 max\n\n| page | t | runs | runs saved % | mean abs err (0..255) | max err | pixels changed % |\n|---|---|---|---|---|---|---|');
for (const l of lossy) console.log(l);
fs.writeFileSync(path.join(here, 'results', `bg-${Date.now()}.json`), JSON.stringify(out, null, 1));
await browser.close();
process.exit(0);
