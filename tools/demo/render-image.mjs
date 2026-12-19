#!/usr/bin/env node
// Visual quality demo: push a REAL image or a web page screenshot through the Scratch project
// (real turbowarp.org player, pen drawing) and save source | rendered (colour), an error heatmap and a zoomed crop.
//
// usage: node tools/demo/render-image.mjs (--image photo.jpg | --url https://example.com)
//          [--size 960x720] [--colours 0] [--passes 2] [--oy=-0.5] [--hqpen] [--out ~/scratch-browser-demo/NAME]
//   --colours N : quantise to N colours first (0 = keep full colour). Photos need this; flat web pages don't.
//   --passes N  : draw the same frame N times (the pen's round end caps cover ~89% of each run's end pixels;
//                 a second pass raises that to ~99%).
//
// Uses a frozen copy of the spike project (git HEAD), so it keeps working while the spike is being edited.
// Needs the env from docs/design-notes.md: PATH with node+goboscript, LD_LIBRARY_PATH for Chromium.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { startCloudServer } from '../../server/src/cloud.js';
import { makeComparison } from './compare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const { values: opt } = parseArgs({
  options: {
    image: { type: 'string' },
    url: { type: 'string' },
    size: { type: 'string', default: '960x720' },
    colours: { type: 'string', default: '0' },
    passes: { type: 'string', default: '2' },
    oy: { type: 'string', default: '-0.5' },
    ox: { type: 'string', default: '0' },
    hqpen: { type: 'boolean', default: false },
    out: { type: 'string', default: path.join(os.homedir(), 'scratch-browser-demo', 'demo') },
    timeout: { type: 'string', default: '240' },
  },
});
if (!opt.image && !opt.url) {
  console.error('give --image <file> or --url <page>');
  process.exit(2);
}
const [W, H] = opt.size.split('x').map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(path.dirname(opt.out), { recursive: true });

// ---------- 1. source pixels ----------
let browser = await chromium.launch({
  args: [
    '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,PrivateNetworkAccessPermissionPrompt',
    // e.g. CHROMIUM_ARGS="--use-angle=gl-egl --ignore-gpu-blocklist" to try hardware rendering in headless mode
    ...(process.env.CHROMIUM_ARGS ? process.env.CHROMIUM_ARGS.split(' ') : []),
  ],
});
let sourcePng;
if (opt.url) {
  const ctx = await browser.newContext({ viewport: { width: W, height: H } });
  const p = await ctx.newPage();
  await p.goto(opt.url, { waitUntil: 'load', timeout: 60000 });
  await sleep(1500);
  sourcePng = await p.screenshot();
  await ctx.close();
} else {
  sourcePng = fs.readFileSync(opt.image);
}
let img = sharp(sourcePng).resize(W, H, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' });
let rgbPng = await img.png().toBuffer();
if (Number(opt.colours) > 0) {
  // palette quantisation without dithering (flat areas stay flat -> long runs)
  rgbPng = await sharp(rgbPng).png({ palette: true, colours: Number(opt.colours), dither: 0 }).toBuffer();
}
const { data: expected } = await sharp(rgbPng).removeAlpha().raw().toBuffer({ resolveWithObject: true });

// ---------- 2. pixels -> horizontal runs -> payload ----------
const pad = (n, w) => String(n).padStart(w, '0');
const parts = [];
let runs = 0;
for (let y = 0; y < H; y++) {
  let x = 0;
  while (x < W) {
    const o = (y * W + x) * 3;
    const rgb = (expected[o] << 16) | (expected[o + 1] << 8) | expected[o + 2];
    let x2 = x + 1;
    while (x2 < W) {
      const o2 = (y * W + x2) * 3;
      if (expected[o2] !== expected[o] || expected[o2 + 1] !== expected[o + 1] || expected[o2 + 2] !== expected[o + 2]) break;
      x2++;
    }
    parts.push(pad(x, 4) + pad(y, 4) + pad(x2 - x, 4) + pad(1, 4) + pad(rgb, 8));
    runs++;
    x = x2;
  }
}
const tenths = (v) => pad(Math.round(Number(v) * 10) + 50, 2);
// header must match scratch/spike/main.gs at git HEAD: mode W H ox oy k
const payload = '1' + pad(W, 4) + pad(H, 4) + tenths(opt.ox) + tenths(opt.oy) + pad(1000, 4) + parts.join('');
console.log(`image ${W}x${H}: ${runs} runs, payload ${(payload.length / 1e6).toFixed(2)}M digits, colours=${opt.colours}`);

// ---------- 3. frozen spike project, stage size patched ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-build-'));
const tar = execFileSync('git', ['-C', repo, 'archive', 'HEAD', 'scratch/spike'], { maxBuffer: 1 << 26 });
execFileSync('tar', ['-x', '-C', dir], { input: tar });
const proj = path.join(dir, 'scratch/spike');
let toml = fs.readFileSync(path.join(proj, 'goboscript.toml'), 'utf8');
toml = toml
  .replace(/stage_width\s*=.*/, `stage_width = ${W}`)
  .replace(/stage_height\s*=.*/, `stage_height = ${H}`)
  .replace(/high_quality_pen\s*=.*/, `high_quality_pen = ${opt.hqpen}`);
fs.writeFileSync(path.join(proj, 'goboscript.toml'), toml);
const sb3Path = path.join(dir, 'demo.sb3');
execFileSync(process.env.GOBOSCRIPT ?? 'goboscript', ['build', '-i', proj, '-o', sb3Path]);
const sb3 = fs.readFileSync(sb3Path);

// ---------- 4. run it in the real TurboWarp player ----------
const PROJECT_ID = 1000000002;
const passes = Number(opt.passes);
let seq = 0;
let finish;
const finished = new Promise((r) => (finish = r));
const cloud = await startCloudServer({
  port: 0,
  onConnection: (conn) => {
    const send = () => conn.send([['☁ f0', payload], ['☁ seq', ++seq]]);
    conn.on('ready', () => conn.send([['☁ f0', '0'], ['☁ seq', '0'], ['☁ rep', '0']]));
    conn.on('set', (name, value) => {
      if (name !== '☁ rep') return;
      if (value === 'hello') return send();
      if (Number(value.split(',')[0]) !== seq) return;
      console.log(`  pass ${seq}/${passes} drawn`);
      if (seq < passes) send();
      else finish();
    });
  },
});

const ctx = await browser.newContext({ viewport: { width: W, height: H + 60 } });
const cors = { 'access-control-allow-origin': '*' };
await ctx.route('https://trampoline.turbowarp.org/api/projects/*', (r) =>
  r.fulfill({
    status: 200, contentType: 'application/json', headers: cors,
    body: JSON.stringify({
      id: PROJECT_ID, title: 'Demo', description: '', instructions: '', visibility: 'visible', public: true,
      comments_allowed: true, is_published: true,
      author: { id: 1, username: 'tester', scratchteam: false, history: { joined: '2020-01-01T00:00:00.000Z' }, profile: { id: null, images: {} } },
      image: '', images: {},
      history: { created: '2020-01-01T00:00:00.000Z', modified: '2020-01-01T00:00:00.000Z', shared: '2020-01-01T00:00:00.000Z' },
      stats: { views: 0, loves: 0, favorites: 0, remixes: 0 }, remix: { parent: null, root: null }, project_token: 'faketoken',
    }),
  }),
);
await ctx.route('https://projects.scratch.mit.edu/*', (r) => r.fulfill({ status: 200, contentType: 'application/octet-stream', headers: cors, body: sb3 }));
await ctx.addInitScript(() => {
  const orig = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (typeof type === 'string' && type.startsWith('webgl')) attrs = { ...attrs, preserveDrawingBuffer: true };
    return orig.call(this, type, attrs);
  };
});
const page = await ctx.newPage();
await page.goto(`https://turbowarp.org/${PROJECT_ID}/embed?cloud_host=ws://127.0.0.1:${cloud.port}`);
const canvas = page.locator('canvas').first();
await canvas.waitFor({ state: 'visible', timeout: 60000 });
for (let i = 0; i < 3; i++) {
  const box = await canvas.boundingBox();
  if (Math.round(box.width) === W && Math.round(box.height) === H) break;
  const vp = page.viewportSize();
  await page.setViewportSize({ width: vp.width + (W - Math.round(box.width)), height: vp.height + (H - Math.round(box.height)) });
  await sleep(500);
}
console.log('WebGL renderer:', await page.evaluate(() => {
  const gl = document.createElement('canvas').getContext('webgl');
  const e = gl && gl.getExtension('WEBGL_debug_renderer_info');
  return e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'unknown';
}));
const t0 = Date.now();
await page.locator('[class*=green-flag_green-flag_]').first().click();
const outcome = await Promise.race([finished.then(() => 'done'), sleep(Number(opt.timeout) * 1000).then(() => 'timeout')]);
await sleep(800);
const rendered = Buffer.from((await canvas.evaluate((c) => c.toDataURL('image/png'))).split(',')[1], 'base64');
console.log(`${outcome} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
await browser.close();
await cloud.close();

// ---------- 5. compare + human-friendly images ----------
fs.writeFileSync(`${opt.out}-source.png`, rgbPng);
fs.writeFileSync(`${opt.out}-rendered.png`, rendered);
const stats = await makeComparison(rgbPng, rendered, opt.out);
console.log('accuracy vs the converted source pixels:', stats);
console.log(`saved in ${path.dirname(opt.out)}:`);
for (const f of ['source', 'rendered', 'compare', 'heatmap', 'zoom']) console.log(`  ${path.basename(opt.out)}-${f}.png`);
process.exit(0);
