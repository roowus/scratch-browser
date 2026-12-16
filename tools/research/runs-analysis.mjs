#!/usr/bin/env node
// How many pen strokes would a page need under different drawing strategies? Takes screenshots (960x672) and counts:
//   runs      1px-high horizontal single-colour runs (what we draw today; 2 pen instances each: pen down = dot, goto = line)
//   rects     the same runs with identical vertically adjacent runs merged into one h-high run (one thick stroke; same 2 instances)
//   quant     colours quantised to 4 bits/channel (lossy: max error 15/255) before counting runs and merging
//   half      the page quantised to a 2x2 grid first (coarse-first / half-resolution pass), then runs+rect merge on that grid
// usage: node runs-analysis.mjs [url ...]
import { chromium } from '../node_modules/playwright/index.mjs';
import sharp from 'sharp';
const urls = process.argv.slice(2).length ? process.argv.slice(2) : ['https://news.ycombinator.com/', 'https://en.wikipedia.org/wiki/Scratch_(programming_language)', 'https://example.com/'];
const W = 960, H = 672;
function runsOf(rgb, w, h) {
  const rows = [];
  let n = 0;
  const colours = new Set();
  for (let y = 0; y < h; y++) {
    const row = [];
    let x = 0;
    while (x < w) {
      const p = (y * w + x) * 3;
      let e = x + 1;
      while (e < w && rgb[(y * w + e) * 3] === rgb[p] && rgb[(y * w + e) * 3 + 1] === rgb[p + 1] && rgb[(y * w + e) * 3 + 2] === rgb[p + 2]) e++;
      const c = (rgb[p] << 16) | (rgb[p + 1] << 8) | rgb[p + 2];
      colours.add(c);
      row.push([x, e - x, c]);
      n++;
      x = e;
    }
    rows.push(row);
  }
  return { rows, n, colours: colours.size };
}
// Pen instances for a combined plan: dominant colour painted first with ONE stroke and its runs skipped; remaining runs merged
// vertically; 1-wide x 1-high rects cost 1 instance (dot), every other rect 2 (dot + line; corner patching of tall rects not counted).
function plan(rows) {
  const cnt = new Map();
  for (const row of rows) for (const [, w, c] of row) cnt.set(c, (cnt.get(c) || 0) + w);
  const dom = [...cnt].sort((a, b) => b[1] - a[1])[0][0];
  let prev = new Map(), rects = 0, inst = 1, skipped = 0, total = 0;
  const heights = new Map();
  const closed = [];
  for (const row of rows) {
    const cur = new Map();
    for (const [x, w, c] of row) {
      total++;
      if (c === dom) { skipped++; continue; }
      const k = `${x},${w},${c}`;
      if (prev.has(k)) { const r = prev.get(k); r.h++; cur.set(k, r); } else { const r = { w, h: 1 }; cur.set(k, r); closed.push(r); rects++; }
    }
    prev = cur;
  }
  for (const r of closed) inst += r.w === 1 && r.h === 1 ? 1 : 2;
  return { dom, skipped, total, rects, inst, domShare: cnt.get(dom) / (W * H) };
}
function widthStats(rows) {
  let n = 0, w1 = 0, w2 = 0;
  for (const row of rows) for (const r of row) { n++; if (r[1] === 1) w1++; if (r[1] === 2) w2++; }
  return { w1: (100 * w1) / n, w2: (100 * w2) / n };
}
function mergeRows(rows) {
  // a run continues the rect above if same x,w,colour
  let rects = 0;
  let prev = new Map();
  let multi = 0;
  for (const row of rows) {
    const cur = new Map();
    for (const [x, w, c] of row) {
      const k = `${x},${w},${c}`;
      if (prev.has(k)) cur.set(k, prev.get(k) + 1);
      else { cur.set(k, 1); rects++; }
    }
    prev = cur;
  }
  return rects;
}
function downsample2(rgb, w, h) {
  const w2 = w >> 1, h2 = h >> 1, out = Buffer.alloc(w2 * h2 * 3);
  for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) for (let c = 0; c < 3; c++) {
    const s = rgb[((2 * y) * w + 2 * x) * 3 + c] + rgb[((2 * y) * w + 2 * x + 1) * 3 + c] + rgb[((2 * y + 1) * w + 2 * x) * 3 + c] + rgb[((2 * y + 1) * w + 2 * x + 1) * 3 + c];
    out[(y * w2 + x) * 3 + c] = s >> 2;
  }
  return { out, w2, h2 };
}
const quant = (rgb, bits) => { const o = Buffer.from(rgb); const m = 255 ^ ((1 << bits) - 1); for (let i = 0; i < o.length; i++) o[i] = (o[i] & m) | (o[i] >> (8 - bits)); return o; };
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: W, height: H } });
console.log('url'.padEnd(60), 'colours'.padStart(8), 'runs'.padStart(8), 'rects'.padStart(8), 'rect/run'.padStart(9), 'half-runs'.padStart(10), 'half-rects'.padStart(11), 'inst now'.padStart(9), 'inst merged'.padStart(12), 'inst half+merged'.padStart(17), 'q4 runs'.padStart(8), 'q4 rects'.padStart(9), 'q3 rects'.padStart(9), '%w=1'.padStart(6), '%w=2'.padStart(6), 'bg%px'.padStart(6), 'bg runs'.padStart(8), 'plan rects'.padStart(11), 'plan inst'.padStart(10));
for (const u of urls) {
  try {
    await page.goto(u, { waitUntil: 'load', timeout: 45000 });
    await page.waitForTimeout(1500);
    const png = await page.screenshot({ type: 'png' });
    const { data } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const a = runsOf(data, W, H);
    const rects = mergeRows(a.rows);
    const { out, w2, h2 } = downsample2(data, W, H);
    const b = runsOf(out, w2, h2);
    const hr = mergeRows(b.rows);
    const ws = widthStats(a.rows);
    const pl = plan(a.rows);
    const q4 = runsOf(quant(data, 4), W, H); const q4r = mergeRows(q4.rows); const q3 = runsOf(quant(data, 3), W, H); const q3r = mergeRows(q3.rows);
    console.log(u.slice(0, 59).padEnd(60), String(a.colours).padStart(8), String(a.n).padStart(8), String(rects).padStart(8), (rects / a.n).toFixed(2).padStart(9), String(b.n).padStart(10), String(hr).padStart(11), String(a.n * 2).padStart(9), String(rects * 2).padStart(12), String(hr * 2).padStart(17), String(q4.n).padStart(8), String(q4r).padStart(9), String(q3r).padStart(9), ws.w1.toFixed(0).padStart(6), ws.w2.toFixed(0).padStart(6), (100 * pl.domShare).toFixed(0).padStart(6), String(pl.skipped).padStart(8), String(pl.rects).padStart(11), String(pl.inst).padStart(10));
  } catch (e) { console.log(u, 'failed', e.message.split('\n')[0]); }
}
await browser.close();
