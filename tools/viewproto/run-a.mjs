// (a) Small = Chrome rendering at deviceScaleFactor 1/r, versus rendering at r=1 and downscaling in Node (box average, lanczos3).
import fs from 'node:fs';
import { launch, startFixtures, median, sharp, sleep } from './lib.mjs';
import { makeController, BASE } from './checks.mjs';
import { fullFrameRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';

const OUT = new URL('./out/', import.meta.url).pathname;
const REPEATS = 3;
const pagesArg = process.argv[2]?.split(',');
const rsArg = (process.argv[3] ?? '2,4').split(',').map(Number);

/** exact box average by an integer factor k (RGB) */
function boxDown(rgb, W, H, k) {
  const w = Math.floor(W / k), h = Math.floor(H / k), out = new Uint8Array(w * h * 3), n = k * k;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
    let s = 0;
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) s += rgb[((y * k + dy) * W + x * k + dx) * 3 + c];
    out[(y * w + x) * 3 + c] = Math.round(s / n);
  }
  return { W: w, H: h, rgb: out };
}
async function lanczos(rgb, W, H, w, h, kernel = 'lanczos3') {
  const { data } = await sharp(Buffer.from(rgb.buffer, rgb.byteOffset, rgb.length), { raw: { width: W, height: H, channels: 3 } }).resize(w, h, { kernel, fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  return { W: w, H: h, rgb: new Uint8Array(data.buffer, data.byteOffset, data.length) };
}
const luma = (rgb, i) => 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2];
function meanGradient(img) { // mean |dx|+|dy| of luma: higher = sharper
  const { W, H, rgb } = img; let s = 0, n = 0;
  for (let y = 0; y < H - 1; y++) for (let x = 0; x < W - 1; x++) {
    const i = (y * W + x) * 3; const l = luma(rgb, i);
    s += Math.abs(l - luma(rgb, i + 3)) + Math.abs(l - luma(rgb, i + W * 3)); n++;
  }
  return s / n;
}
function mad(a, b) { let s = 0; for (let i = 0; i < a.rgb.length; i++) s += Math.abs(a.rgb[i] - b.rgb[i]); return s / a.rgb.length; }
function inkContrast(img) { // fraction of pixels darker than luma 96 on a page that is mostly light: text weight / darkness proxy
  const { W, H, rgb } = img; let dark = 0, minL = 255;
  for (let i = 0; i < W * H * 3; i += 3) { const l = luma(rgb, i); if (l < 96) dark++; if (l < minL) minL = l; }
  return { dark: dark / (W * H), minLuma: minL };
}
function codecCost(img) {
  const t0 = performance.now();
  const runs = fullFrameRuns(img.rgb, img.W, img.H);
  const payloads = encodeFrames({ W: img.W, H: img.H, runs, clear: true });
  const ms = performance.now() - t0;
  const colours = new Set(runs.map((r) => r.rgb)).size;
  return { runs: runs.length, digits: payloads.reduce((a, p) => a + p.length, 0), colours, ms };
}
const png = (img) => sharp(Buffer.from(img.rgb.buffer, img.rgb.byteOffset, img.rgb.length), { raw: { width: img.W, height: img.H, channels: 3 } });

const fx = await startFixtures();
const b = await launch();
const targets = [
  ['hn', 'https://news.ycombinator.com/'],
  ['wiki', 'https://en.wikipedia.org/wiki/Typography'],
  ['small', fx.base + '/small'],
].filter(([n]) => !pagesArg || pagesArg.includes(n));
const results = [];
try {
  for (const [name, url] of targets) {
    const ctl = await makeController(b, fx, '/probe');
    const { vc, page } = ctl;
    try { await page.goto(url, { waitUntil: 'load', timeout: 25000 }); } catch (e) { console.log(name, 'load problem', e.message.split('\n')[0]); }
    await sleep(600);
    for (const r of rsArg) {
      const scene = { W: Math.round(BASE.W / r), H: Math.round(BASE.H / r) };
      const t = { native: [], full: [], box: [], lanczos: [] };
      let imgs = {};
      for (let rep = 0; rep < REPEATS; rep++) {
        // native: Chrome renders at deviceScaleFactor 1/r
        await vc.apply({ scene, zoom: 1 });
        let t0 = performance.now();
        const nat = await vc.screenshot();
        t.native.push(performance.now() - t0);
        // full-res then Node downscale
        await vc.apply({ scene: BASE, zoom: 1 });
        t0 = performance.now();
        const full = await vc.screenshot();
        t.full.push(performance.now() - t0);
        t0 = performance.now();
        const bx = Number.isInteger(r) ? boxDown(full.rgb, full.W, full.H, r) : await lanczos(full.rgb, full.W, full.H, scene.W, scene.H, 'mitchell');
        t.box.push(performance.now() - t0);
        t0 = performance.now();
        const lz = await lanczos(full.rgb, full.W, full.H, scene.W, scene.H);
        t.lanczos.push(performance.now() - t0);
        imgs = { native: nat, box: bx, lanczos: lz, full };
      }
      const { native, box, lanczos: lz, full } = imgs;
      const row = { page: name, r, scene,
        mad_native_box: mad(native, box), mad_native_lanczos: mad(native, lz), mad_box_lanczos: mad(box, lz),
        grad: { native: meanGradient(native), box: meanGradient(box), lanczos: meanGradient(lz), full: meanGradient(full) },
        ink: { native: inkContrast(native), box: inkContrast(box), lanczos: inkContrast(lz) },
        codec: { native: codecCost(native), box: codecCost(box), lanczos: codecCost(lz), full: codecCost(full) },
        ms: { native_capture_decode: median(t.native), full_capture_decode: median(t.full), box_downscale: median(t.box), lanczos_downscale: median(t.lanczos) } };
      results.push(row);
      console.log(JSON.stringify(row));
      // side-by-side crop (native | box | lanczos3), 3x nearest-neighbour enlargement so pixels are visible; a text-dense region
      const cw = Math.min(200, scene.W), ch = Math.min(130, scene.H);
      const cx = Math.min(8, scene.W - cw), cy = Math.round(scene.H * 0.12);
      const parts = [];
      for (const im of [native, box, lz]) parts.push(await png(im).extract({ left: cx, top: cy, width: cw, height: ch }).resize(cw * 3, ch * 3, { kernel: 'nearest' }).png().toBuffer());
      const gap = 12;
      await sharp({ create: { width: cw * 9 + gap * 2, height: ch * 3, channels: 3, background: '#ff00ff' } })
        .composite(parts.map((input, i) => ({ input, left: i * (cw * 3 + gap), top: 0 }))).png().toFile(`${OUT}crop-${name}-r${r}.png`);
      await png(native).png().toFile(`${OUT}scene-${name}-r${r}-native.png`);
      await png(box).png().toFile(`${OUT}scene-${name}-r${r}-box.png`);
      if (r === rsArg[0]) await png(full).png().toFile(`${OUT}scene-${name}-full.png`);
    }
    await ctl.close();
  }
} finally { await b.close(); await fx.close(); }
fs.writeFileSync(`${OUT}quality-results.json`, JSON.stringify(results, null, 1));
