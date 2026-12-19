#!/usr/bin/env node
// Capture real pages as 960x672 PNGs (plus a 100 px scrolled copy) for the decode benchmarks.
// usage: node capture-pages.mjs [outdir=/tmp/research-scratch-opt/pages]
import fs from 'node:fs';
import { chromium } from '../../node_modules/playwright/index.mjs';
const out = process.argv[2] ?? '/tmp/research-scratch-opt/pages';
fs.mkdirSync(out, { recursive: true });
const pages = { hn: 'https://news.ycombinator.com/', wiki: 'https://en.wikipedia.org/wiki/Scratch_(programming_language)', example: 'https://example.com/' };
const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 960, height: 672 } });
for (const [name, url] of Object.entries(pages)) {
  const p = await ctx.newPage();
  await p.goto(url, { waitUntil: 'load', timeout: 45000 });
  await p.waitForTimeout(1500);
  fs.writeFileSync(`${out}/${name}.png`, await p.screenshot());
  await p.evaluate(() => window.scrollBy(0, 100));
  await p.waitForTimeout(500);
  fs.writeFileSync(`${out}/${name}-scroll100.png`, await p.screenshot());
  await p.close();
}
await browser.close();
