#!/usr/bin/env node
// Quantitative measurement of lossy capture modes for a "video mode" (docs/video-mode.md).
//
// Compares, on real heavy content at 960x672:
//   a  png960     today's lossless path (CDP captureScreenshot png, sharp decode)  [baseline]
//   b  cdp-qNN    CDP captureScreenshot jpeg q50/70/85 (what screencast jpeg gives)
//   c  sj80       lossless capture + sharp JPEG q80 re-encode + decode (also mozjpeg variant mj80)
//   d  halfpng    half-resolution capture (CDP clip scale 0.5, 480x336) lossless + x2 upscale
//   e  halfq70    half-resolution capture jpeg q70 + x2 upscale
// plus, on the JPEG modes, a colour quantise (posterise to 64 / 128 colours) to restore long
// runs after JPEG noise.
//
// For every mode and every consecutive frame pair we measure:
//   digits/frame  diffToRuns + encodeFrames, BEFORE compression and after permessage-deflate
//                 (zlib.deflateRawSync of the digit strings, per frame - an upper bound, no
//                 context takeover across frames)
//   strokes/frame runs = pen strokes the project must draw (the real user-perceived cost)
//   capture + encode + decode ms  per-stage medians
//   quality vs the lossless frame: MAE, bad% (|dR|+|dG|+|dB| > 24 per px), sharpness proxy
//   (variance of the Laplacian of luma, relative to the baseline).
//
//   node tools/qm/measure.mjs [--frames 20] [--page canvas|scroll|both]
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { diffToRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: opt } = parseArgs({ options: { frames: { type: 'string', default: '20' }, page: { type: 'string', default: 'both' } } });
const K = Number(opt.frames);
const W = 960, H = 672, HW = 480, HH = 336;
const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : NaN);
const f1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : '-');

// ------------------------------------------------------------------ static fixture server
const fxDir = path.join(here, 'fixtures');
const fx = await new Promise((resolve) => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(fs.readFileSync(path.join(fxDir, new URL(req.url, 'http://x').pathname.slice(1) || 'canvas.html')));
  });
  srv.listen(0, '127.0.0.1', () => resolve({ url: (p) => `http://127.0.0.1:${srv.address().port}${p}`, close: () => srv.close() }));
});

// ------------------------------------------------------------------ helpers
const now = () => performance.now();
async function toRgb(buf, w = W, h = H) {
  const t0 = now();
  const { data, info } = await sharp(buf).removeAlpha().resize(w, h, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  return { rgb: new Uint8Array(data.buffer, data.byteOffset, data.length), ms: now() - t0, W: info.width, H: info.height };
}
const maeBad = (a, b) => {
  let s = 0, bad = 0;
  const n = a.length / 3;
  for (let i = 0; i < a.length; i += 3) {
    const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    s += d;
    if (d > 24) bad++;
  }
  return { mae: s / n, badPct: (100 * bad) / n };
};
/** Sharpness proxy: variance of the 4-neighbour Laplacian of luma. Higher = sharper. */
const sharpness = (rgb, w, h) => {
  let sum = 0, sum2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 3;
      const l = (i) => 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
      const lap = 4 * l(i) - l(i - 3) - l(i + 3) - l(i - w * 3) - l(i + w * 3);
      sum += lap; sum2 += lap * lap; n++;
    }
  const m = sum / n;
  return sum2 / n - m * m;
};
/** Posterise to <= n colours: per-channel bit packing (more levels on G). 64 = 4x4x4, 128 = 4x8x4. */
const posterise = (rgb, n) => {
  // keep the top bits per channel with mid-step rounding: 64 colours = 4x4x4 levels,
  // 128 colours = 4x8x4 levels (extra levels on green, the eye's favourite).
  const drop = n <= 64 ? [6, 6, 6] : [6, 5, 6];
  const out = new Uint8Array(rgb.length);
  for (let i = 0; i < rgb.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      const d = drop[c];
      out[i + c] = Math.min(255, ((rgb[i + c] + (1 << (d - 1))) >> d) << d);
    }
  }
  return out;
};
const deflate = (payloads) => zlib.deflateRawSync(Buffer.from(payloads.join(''), 'utf8')).length;

// ------------------------------------------------------------------ capture pass
// Returns per-instant aligned captures: { png, j50, j70, j85, pngHalf, jHalf70 } buffers,
// plus the stage timings of each capture call.
async function captureSequence(url, k) {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('PAGEERROR', e.message));
  await page.goto(url, { waitUntil: 'load' });
  await new Promise((r) => setTimeout(r, 1200));
  if ((await page.evaluate(url.includes('canvas') ? 'typeof window.__step' : 'typeof window.__scroll')) !== 'function')
    throw new Error('fixture did not define its control hook');
  const cdp = await context.newCDPSession(page);
  const shot = async (params) => {
    const t0 = now();
    const r = await cdp.send('Page.captureScreenshot', { ...params, captureBeyondViewport: false, fromSurface: true, optimizeForSpeed: params.format === 'png' });
    return { buf: Buffer.from(r.data, 'base64'), ms: now() - t0 };
  };
  const seq = [];
  for (let i = 0; i < k; i++) {
    await page.evaluate(url.includes('canvas') ? 'void __step(1/30)' : `void (window.scrollBy(0,140), 0)`);
    await page.evaluate('void 0'); // let the scroll/style settle
    // CDP clip coordinates are DOCUMENT-relative: on a scrolled page the half-res clip must
    // follow scrollY or it keeps capturing the top of the document (empty diffs).
    const scrollY = await page.evaluate('window.scrollY');
    const f = {};
    f.png = await shot({ format: 'png' });
    for (const q of [50, 70, 85]) f['j' + q] = await shot({ format: 'jpeg', quality: q });
    f.pngHalf = await shot({ format: 'png', clip: { x: 0, y: scrollY, width: W, height: H, scale: 0.5 } });
    f.jHalf70 = await shot({ format: 'jpeg', quality: 70, clip: { x: 0, y: scrollY, width: W, height: H, scale: 0.5 } });
    seq.push(f);
    if (i === 0) {
      const d = await toRgb(f.pngHalf.buf, HW, HH);
      if (d.W !== HW || d.H !== HH) throw new Error(`half capture is ${d.W}x${d.H}, expected ${HW}x${HH}`);
    }
  }
  await browser.close();
  return seq;
}

// ------------------------------------------------------------------ modes
// Each mode: { name, frames: rgb[] (full-res 960x672 scene), capMs, encMs, decMs, halfEncode?: }
// For half-res modes the diff/encode grid is 480x336 (each run = 2x2 stage px, pen size x2).
const MODES = [
  { key: 'png960 (baseline)', get: (f) => ({ rgb: f.png.rgbFull }), capMs: (s) => s.png.ms },
  { key: 'cdp-q50', get: (f) => f.j50, capMs: (s) => s.j50.ms },
  { key: 'cdp-q70', get: (f) => f.j70, capMs: (s) => s.j70.ms },
  { key: 'cdp-q85', get: (f) => f.j85, capMs: (s) => s.j85.ms },
  { key: 'png+sj80', jpeg: { quality: 80 }, from: 'png', capMs: (s) => s.png.ms },
  { key: 'png+mj80 (mozjpeg)', jpeg: { quality: 80, mozjpeg: true }, from: 'png', capMs: (s) => s.png.ms },
  { key: 'halfpng x2', half: 'png', capMs: (s) => s.pngHalf.ms },
  { key: 'halfjpeg70 x2', half: 'jHalf70', capMs: (s) => s.jHalf70.ms },
];

const pages = opt.page === 'both' ? ['canvas', 'scroll'] : [opt.page];
const all = {};
for (const pageName of pages) {
  const url = fx.url(`/${pageName}.html`);
  console.error(`capturing ${K} frames of ${pageName} ...`);
  const seq = await captureSequence(url, K);
  // decode every capture once (timed), and build the lossless reference chain
  for (const f of seq) {
    const p = await toRgb(f.png.buf);
    f.png.rgbFull = p.rgb;
    f.png.decMs = p.ms;
    for (const q of [50, 70, 85]) {
      f['j' + q].dec = await toRgb(f['j' + q].buf);
      f['j' + q].rgb = f['j' + q].dec.rgb;
      f['j' + q].decMs = f['j' + q].dec.ms;
    }
    f.pngHalf.dec = await toRgb(f.pngHalf.buf, HW, HH), (f.pngHalf.decMs = f.pngHalf.dec.ms);
    f.jHalf70.dec = await toRgb(f.jHalf70.buf, HW, HH), (f.jHalf70.decMs = f.jHalf70.dec.ms);
  }
  // sharp JPEG re-encode modes from the lossless png (timed) + decode
  for (const m of MODES.filter((m) => m.jpeg)) {
    for (const f of seq) {
      const t0 = now();
      const jbuf = await sharp(f.png.buf).jpeg(m.jpeg).toBuffer();
      f[m.key] = { encMs: now() - t0, buf: jbuf };
      const d = await toRgb(jbuf);
      f[m.key].rgb = d.rgb;
      f[m.key].decMs = d.ms;
    }
  }
  // half-res modes: upscale back to 960x672 (timed) for quality; diff stays on the 480x336 grid
  for (const m of MODES.filter((m) => m.half)) {
    for (const f of seq) {
      const src = m.half === 'png' ? f.pngHalf : f.jHalf70;
      const t0 = now();
      const { data } = await sharp(src.buf).removeAlpha().resize(W, H, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
      const upMs = now() - t0; // decode + x2 upscale in one sharp pass (what the server would run)
      f[m.key] = { rgb: new Uint8Array(data.buffer, data.byteOffset, data.length), upMs };
    }
  }

  // per-frame diff/encode metrics
  const results = [];
  for (const m of MODES) {
    const rows = { capMs: [], encMs: [], decMs: [], digits: [], ddigits: [], strokes: [], groups: [], mae: [], bad: [], sharp: [] };
    for (let i = 0; i < seq.length; i++) {
      const f = seq[i];
      const r = m.get ? m.get(f) : f[m.key];
      const rgb = r.rgbFull ?? r.rgb;
      const gw = m.half ? HW : W, gh = m.half ? HH : H;
      const grid = m.half
        ? (() => {
            // re-diff on the native 480x336 grid: decode the half capture again raw
            return (m.half === 'png' ? f.pngHalf : f.jHalf70).dec.rgb;
          })()
        : rgb;
      const prev = i === 0 ? null : (() => {
        const g = seq[i - 1];
        const p = m.get ? m.get(g) : g[m.key];
        const pv = p.rgbFull ?? p.rgb;
        if (m.half) return (m.half === 'png' ? g.pngHalf : g.jHalf70).dec.rgb;
        return pv;
      })();
      const t0 = now();
      const runs = diffToRuns(prev, grid, gw, gh);
      const diffMs = now() - t0;
      const payloads = encodeFrames({ W: gw, H: gh, runs });
      const digits = payloads.reduce((s, p) => s + p.length, 0);
      rows.capMs.push(m.capMs(f));
      if (m.jpeg) { rows.encMs.push(f[m.key].encMs); rows.decMs.push(f[m.key].decMs); }
      else if (m.half) { rows.decMs.push(f[m.key].upMs); } // one sharp pass: jpeg/png decode + x2 upscale
      else rows.decMs.push(f.png.decMs);
      rows.digits.push(digits);
      rows.ddigits.push(deflate(payloads));
      rows.strokes.push(runs.length);
      rows.groups.push(diffMs);
      const q = maeBad(rgb, f.png.rgbFull);
      rows.mae.push(q.mae);
      rows.bad.push(q.badPct);
      rows.sharp.push(sharpness(rgb, W, H));
      void diffMs;
    }
    results.push({ mode: m.key, rows });
  }

  // quantised variants of the JPEG modes
  for (const [base, n] of [['cdp-q85', 64], ['cdp-q85', 128], ['cdp-q70', 128], ['png+sj80', 128], ['halfjpeg70 x2', 128]]) {
    const m = MODES.find((x) => x.key === base);
    if (!m) continue;
    const rows = { capMs: [], encMs: [], decMs: [], digits: [], ddigits: [], strokes: [], groups: [], mae: [], bad: [], sharp: [] };
    const rgbs = seq.map((f) => (m.get ? m.get(f) : f[m.key]).rgb);
    const qrgbs = rgbs.map((r) => posterise(r, n));
    for (let i = 0; i < seq.length; i++) {
      const f = seq[i];
      const src = m.half ? (m.half === 'png' ? f.pngHalf : f.jHalf70).dec.rgb : (m.get ? m.get(f) : f[m.key]).rgb;
      const runs = diffToRuns(i === 0 ? null : qrgbs[i - 1], qrgbs[i], W, H);
      const payloads = encodeFrames({ W, H, runs });
      rows.capMs.push(m.capMs(f));
      rows.digits.push(payloads.reduce((s, p) => s + p.length, 0));
      rows.ddigits.push(deflate(payloads));
      rows.strokes.push(runs.length);
      const q = maeBad(qrgbs[i], f.png.rgbFull);
      rows.mae.push(q.mae);
      rows.bad.push(q.badPct);
      rows.sharp.push(sharpness(qrgbs[i], W, H));
      void src;
    }
    results.push({ mode: `${base} -> ${n} colours`, rows });
  }

  all[pageName] = results.map(({ mode, rows }) => ({
    mode,
    capMs: median(rows.capMs),
    encMs: rows.encMs.length ? median(rows.encMs) : null,
    decMs: median(rows.decMs),
    diffMs: median(rows.groups),
    digits: Math.round(median(rows.digits)),
    digitsDeflate: Math.round(median(rows.ddigits)),
    strokes: Math.round(median(rows.strokes)),
    mae: median(rows.mae),
    badPct: median(rows.bad),
    sharpness: median(rows.sharp),
  }));
  const ref = all[pageName][0].sharpness;
  for (const r of all[pageName]) r.sharpnessPct = (100 * r.sharpness) / ref;

}
fx.close();
fs.mkdirSync(path.join(here, 'results'), { recursive: true });
fs.writeFileSync(path.join(here, 'results.json'), JSON.stringify(all, null, 2));
for (const [page, rows] of Object.entries(all)) {
  console.log(`\n## ${page} (median over ${K} frame pairs)\n`);
  console.log('| mode | cap ms | enc ms | dec ms | digits/frame | digits after deflate | strokes/frame | MAE | bad% | sharpness % |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) console.log(`| ${r.mode} | ${f1(r.capMs)} | ${f1(r.encMs)} | ${f1(r.decMs)} | ${r.digits.toLocaleString()} | ${r.digitsDeflate.toLocaleString()} | ${r.strokes.toLocaleString()} | ${r.mae.toFixed(2)} | ${r.badPct.toFixed(2)} | ${r.sharpnessPct.toFixed(0)} |`);
}
