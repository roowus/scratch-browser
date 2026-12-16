#!/usr/bin/env node
// Build human-friendly comparison images from a source picture and what Scratch drew.
//   node tools/demo/compare.mjs <source.png> <rendered.png> <outPrefix>
// Writes: <outPrefix>-compare.png  source | rendered           (both full colour)
//         <outPrefix>-heatmap.png  rendered, errors lit up red -> yellow (dim = no error; gain x3)
//         <outPrefix>-zoom.png     the worst 160x90 area at 5x, source on top of rendered (no smoothing)

import fs from 'node:fs';
import sharp from 'sharp';

export async function makeComparison(sourcePng, renderedPng, outPrefix) {
  const src = await sharp(sourcePng).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const got = await sharp(renderedPng).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: W, height: H } = src.info;
  if (got.info.width !== W || got.info.height !== H) throw new Error('image sizes differ');
  const a = src.data;
  const b = got.data;

  // per-pixel error (max channel difference) + heatmap + the worst tile for the zoom
  const err = new Uint8Array(W * H);
  const heat = Buffer.alloc(W * H * 3);
  let sum = 0;
  let bad = 0;
  for (let p = 0; p < W * H; p++) {
    let m = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a[p * 3 + c] - b[p * 3 + c]);
      sum += d;
      if (d > m) m = d;
    }
    err[p] = m;
    if (m > 32) bad++;
    // dimmed rendered image as context, error added in red->yellow
    const level = Math.min(510, m * 3);
    for (let c = 0; c < 3; c++) heat[p * 3 + c] = Math.round(b[p * 3 + c] * 0.35);
    heat[p * 3] = Math.min(255, heat[p * 3] + Math.min(255, level));
    heat[p * 3 + 1] = Math.min(255, heat[p * 3 + 1] + Math.max(0, level - 255));
  }
  const TW = Math.min(160, W);
  const TH = Math.min(90, H);
  let best = { sum: -1, x: 0, y: 0 };
  for (let ty = 0; ty + TH <= H; ty += 15) {
    for (let tx = 0; tx + TW <= W; tx += 20) {
      let s = 0;
      for (let y = ty; y < ty + TH; y += 2) for (let x = tx; x < tx + TW; x += 2) s += err[y * W + x];
      if (s > best.sum) best = { sum: s, x: tx, y: ty };
    }
  }
  const raw3 = (data) => ({ raw: { width: W, height: H, channels: 3 } });
  const side = await sharp({ create: { width: W * 2 + 12, height: H, channels: 3, background: '#555' } })
    .composite([
      { input: a, raw: { width: W, height: H, channels: 3 }, left: 0, top: 0 },
      { input: b, raw: { width: W, height: H, channels: 3 }, left: W + 12, top: 0 },
    ])
    .png()
    .toBuffer();
  fs.writeFileSync(`${outPrefix}-compare.png`, side);
  await sharp(heat, { raw: { width: W, height: H, channels: 3 } }).png().toFile(`${outPrefix}-heatmap.png`);

  const Z = 5;
  const crop = (data) =>
    sharp(data, { raw: { width: W, height: H, channels: 3 } })
      .extract({ left: best.x, top: best.y, width: TW, height: TH })
      .resize(TW * Z, TH * Z, { kernel: 'nearest' })
      .png()
      .toBuffer();
  const zoom = await sharp({ create: { width: TW * Z, height: TH * Z * 2 + 10, channels: 3, background: '#e33' } })
    .composite([
      { input: await crop(a), left: 0, top: 0 },
      { input: await crop(b), left: 0, top: TH * Z + 10 },
    ])
    .png()
    .toBuffer();
  fs.writeFileSync(`${outPrefix}-zoom.png`, zoom);
  return {
    meanAbsError: +(sum / (W * H * 3)).toFixed(3),
    badPixelPct: +((100 * bad) / (W * H)).toFixed(3),
    zoomArea: `x=${best.x} y=${best.y} ${TW}x${TH}`,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [source, rendered, prefix] = process.argv.slice(2);
  if (!prefix) {
    console.error('usage: compare.mjs <source.png> <rendered.png> <outPrefix>');
    process.exit(2);
  }
  console.log(await makeComparison(fs.readFileSync(source), fs.readFileSync(rendered), prefix));
}
