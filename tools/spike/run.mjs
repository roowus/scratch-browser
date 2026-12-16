#!/usr/bin/env node
// Rendering spike harness.
//   builds scratch/spike with goboscript (stage size patched in), serves it, runs our cloud server,
//   opens it in the real TurboWarp player via Playwright, streams synthetic frames, and reports
//   throughput + pixel accuracy of the pen drawing.
//
// usage: node tools/spike/run.mjs [--size 480x360] [--scene runs|blocks] [--rects 2000]
//                                 [--modes 0,1,2] [--frames 10] [--out /tmp/spike-out] [--headed]
// env:   GOBOSCRIPT=/path/to/goboscript  (default: "goboscript" on PATH)
//        LD_LIBRARY_PATH must contain Chromium's shared libs on machines that lack them.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { startCloudServer } from '../../server/src/cloud.js';
import { encodePayload, makeScene, rasterise } from './scenes.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(here, '../../scratch/spike');

const { values: opt } = parseArgs({
  options: {
    size: { type: 'string', default: '480x360' }, // logical stage size baked into the project
    display: { type: 'string' }, // CSS size of the stage canvas (simulates window / fullscreen); default = size
    hqpen: { type: 'boolean', default: false },
    turbo: { type: 'boolean', default: false },
    scene: { type: 'string', default: 'runs' },
    rects: { type: 'string', default: '2000' },
    modes: { type: 'string', default: '0,1,2' },
    frames: { type: 'string', default: '10' },
    out: { type: 'string', default: path.join(os.tmpdir(), 'spike-out') },
    headed: { type: 'boolean', default: false },
    timeout: { type: 'string', default: '120' },
  },
});
const [SW, SH] = opt.size.split('x').map(Number);
const [W, H] = (opt.display ?? opt.size).split('x').map(Number); // scene pixels == canvas CSS pixels
const K = SW / W; // pen units per scene pixel
const FRAMES = Number(opt.frames);
// variants: "mode[:ox[:oy]]" - ox/oy are pen offsets in pixels (see scratch/spike/main.gs)
const variants = opt.modes.split(',').map((v) => {
  const [mode, ox = 0, oy = 0] = v.split(':').map(Number);
  return { mode, ox, oy, label: v };
});
fs.mkdirSync(opt.out, { recursive: true });

function buildProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spike-build-'));
  fs.cpSync(projectDir, dir, { recursive: true, filter: (src) => !src.endsWith('.sb3') });
  const tomlPath = path.join(dir, 'goboscript.toml');
  let toml = fs.readFileSync(tomlPath, 'utf8');
  toml = toml
    .replace(/stage_width\s*=.*/, `stage_width = ${SW}`)
    .replace(/stage_height\s*=.*/, `stage_height = ${SH}`)
    .replace(/high_quality_pen\s*=.*/, `high_quality_pen = ${opt.hqpen}`);
  fs.writeFileSync(tomlPath, toml);
  const out = path.join(dir, 'spike.sb3');
  execFileSync(process.env.GOBOSCRIPT ?? 'goboscript', ['build', '-i', dir, '-o', out], { stdio: 'pipe' });
  return fs.readFileSync(out);
}

const PROJECT_ID = 1000000001; // fake Scratch id; all the requests TurboWarp makes for it are mocked below

/**
 * Emulates a Scratch-hosted project inside the real turbowarp.org player: TurboWarp only connects
 * cloud variables for projects loaded by Scratch id (not via ?project_url=), so we answer the two
 * requests it makes for that id (metadata from trampoline.turbowarp.org, project file from
 * projects.scratch.mit.edu) with our own build.
 */
async function mockScratchProject(context, sb3) {
  const cors = { 'access-control-allow-origin': '*' };
  await context.route('https://trampoline.turbowarp.org/api/projects/*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify({
        id: PROJECT_ID, title: 'Spike', description: '', instructions: '', visibility: 'visible', public: true,
        comments_allowed: true, is_published: true,
        author: { id: 1, username: 'tester', scratchteam: false, history: { joined: '2020-01-01T00:00:00.000Z' }, profile: { id: null, images: {} } },
        image: '', images: {},
        history: { created: '2020-01-01T00:00:00.000Z', modified: '2020-01-01T00:00:00.000Z', shared: '2020-01-01T00:00:00.000Z' },
        stats: { views: 0, loves: 0, favorites: 0, remixes: 0 }, remix: { parent: null, root: null },
        project_token: 'faketoken',
      }),
    }),
  );
  await context.route('https://projects.scratch.mit.edu/*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/octet-stream', headers: cors, body: sb3 }),
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function compare(png, expected, w, h) {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== w || info.height !== h) return { error: `canvas is ${info.width}x${info.height}, expected ${w}x${h}` };
  let exact = 0;
  let sumAbs = 0;
  let bad = 0;
  for (let p = 0; p < w * h; p++) {
    let maxd = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(data[p * 3 + c] - expected[p * 3 + c]);
      sumAbs += d;
      if (d > maxd) maxd = d;
    }
    if (maxd === 0) exact++;
    if (maxd > 32) bad++;
  }
  return {
    exactPct: +((100 * exact) / (w * h)).toFixed(2),
    meanAbsErr: +(sumAbs / (w * h * 3)).toFixed(3),
    badPct: +((100 * bad) / (w * h)).toFixed(2),
  };
}

async function runMode(browser, sb3, { mode, ox = 0, oy = 0 }, scene, expected) {
  const payload = encodePayload(mode, W, H, scene, ox, oy, K);
  const result = { mode, rects: scene.length, payloadDigits: payload.length, frames: [] };

  let done;
  const finished = new Promise((r) => (done = r));
  const cloud = await startCloudServer({
    port: 0,
    onConnection: (conn) => {
      if (process.env.DEBUG) {
        console.log('[cloud] connection');
        conn.on('ready', (h) => console.log('[cloud] handshake', h));
        conn.on('set', (n, v) => console.log('[cloud] set', n, v.slice(0, 40)));
        conn.on('close', () => console.log('[cloud] closed'));
      }
      let seq = 0;
      let sentAt = 0;
      const sendFrame = () => {
        seq++;
        sentAt = performance.now();
        conn.send([['☁ f0', payload], ['☁ seq', seq]]);
      };
      conn.on('ready', () => conn.send([['☁ f0', '0'], ['☁ seq', '0'], ['☁ rep', '0']]));
      conn.on('set', (name, value) => {
        if (name !== '☁ rep') return;
        if (value === 'hello') return sendFrame();
        const [ackSeq, ms] = value.split(',');
        if (Number(ackSeq) !== seq) return;
        result.frames.push({ projectMs: Number(ms), roundTripMs: performance.now() - sentAt });
        if (seq < FRAMES) sendFrame();
        else done();
      });
    },
  });

  const context = await browser.newContext({ viewport: { width: W, height: H + 60 } });
  await mockScratchProject(context, sb3);
  // Keep the WebGL drawing buffer readable so we can compare the exact pixels the pen produced.
  // (A page screenshot is resampled when the canvas sits at a fractional CSS offset, which hides the truth.)
  await context.addInitScript(() => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      if (typeof type === 'string' && type.startsWith('webgl')) attrs = { ...attrs, preserveDrawingBuffer: true };
      return orig.call(this, type, attrs);
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (process.env.DEBUG) console.log('[page]', m.type(), m.text().slice(0, 160));
    if (m.type() === 'error') errors.push(m.text().slice(0, 200));
  });
  const url = `https://turbowarp.org/${PROJECT_ID}/embed?cloud_host=ws://127.0.0.1:${cloud.port}`;
  await page.goto(url, { waitUntil: 'load' });
  const canvas = page.locator('canvas').first();
  await canvas.waitFor({ state: 'visible', timeout: 60000 });

  // Make the stage canvas exactly WxH CSS pixels (the embed player has a control bar above it).
  for (let i = 0; i < 3; i++) {
    const box = await canvas.boundingBox();
    if (Math.round(box.width) === W && Math.round(box.height) === H) break;
    const vp = page.viewportSize();
    await page.setViewportSize({ width: vp.width + (W - Math.round(box.width)), height: vp.height + (H - Math.round(box.height)) });
    await sleep(500);
  }
  const box = await canvas.boundingBox();
  result.canvas = `${Math.round(box.width)}x${Math.round(box.height)}`;
  result.buffer = await canvas.evaluate((c) => `${c.width}x${c.height}`);

  const flag = page.locator('[class*=green-flag_green-flag_]').first();
  if (opt.turbo) {
    // Shift+click toggles turbo mode (it does not start the project); the ?turbo URL flag is reset by project load.
    await flag.click({ modifiers: ['Shift'] });
    await sleep(300);
    if (!page.url().includes('turbo')) console.log('WARNING: turbo mode did not engage, url =', page.url());
  }
  await flag.click();
  const timeoutMs = Number(opt.timeout) * 1000;
  const outcome = await Promise.race([finished.then(() => 'done'), sleep(timeoutMs).then(() => 'timeout')]);
  result.outcome = outcome;
  await sleep(600); // let the last frame reach the screen
  result.finalUrl = page.url();
  const dataUrl = await canvas.evaluate((c) => c.toDataURL('image/png'));
  const png = Buffer.from(dataUrl.split(',')[1], 'base64');
  fs.writeFileSync(path.join(opt.out, `mode${mode}_${ox}_${oy}.png`), png);
  result.accuracy = scene.length ? await compare(png, expected, W, H) : {};
  result.pageErrors = errors.filter((e) => !/interest-cohort|GL Driver/.test(e)).slice(0, 3);

  await context.close();
  await cloud.close();
  return result;
}

const scene = makeScene(opt.scene, W, H, Number(opt.rects), 1);
const expected = rasterise(scene, W, H);
await sharp(expected, { raw: { width: W, height: H, channels: 3 } }).png().toFile(path.join(opt.out, 'expected.png'));

const sb3 = buildProject();
const browser = await chromium.launch({
  headless: !opt.headed,
  // Chromium >= 142 gates localhost access behind a permission prompt; there is nobody to click it here.
  args: ['--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,PrivateNetworkAccessPermissionPrompt'],
});

console.log(`scene=${opt.scene} stage=${SW}x${SH} display=${W}x${H} k=${K} hqpen=${opt.hqpen} turbo=${opt.turbo} rects=${scene.length} frames=${FRAMES}`);
const rows = [];
// Baseline: an empty frame measures the fixed cost of one cloud round trip (WebSocket + frame polling).
let baseline = 0;
{
  const b = await runMode(browser, sb3, { mode: 0 }, [], expected);
  baseline = b.frames.map((f) => f.roundTripMs).sort((x, y) => x - y)[Math.floor(b.frames.length / 2)];
  rows.push({ variant: 'empty', outcome: b.outcome, frames: b.frames.length, 'round trip ms (median)': +baseline.toFixed(1) });
}
for (const v of variants) {
  const r = await runMode(browser, sb3, v, scene, expected);
  const pm = r.frames.map((f) => f.projectMs).sort((a, b) => a - b);
  const rt = r.frames.map((f) => f.roundTripMs).sort((a, b) => a - b);
  const median = (a) => (a.length ? a[Math.floor(a.length / 2)] : NaN);
  rows.push({
    variant: v.label,
    outcome: r.outcome,
    buffer: r.buffer,
    frames: r.frames.length,
    'payload(KB digits)': +(r.payloadDigits / 1000).toFixed(0),
    'round trip ms (median)': +median(rt).toFixed(1),
    'rects/sec (vs baseline)': r.rects && baseline ? Math.round(r.rects / Math.max(0.001, (median(rt) - baseline) / 1000)) : '',
    exactPct: r.accuracy.exactPct ?? r.accuracy.error,
    meanAbsErr: r.accuracy.meanAbsErr,
    badPct: r.accuracy.badPct,
  });
  if (v === variants[0]) console.log('player url:', r.finalUrl);
  if (r.pageErrors.length) console.log(`variant ${v.label} page errors:`, r.pageErrors);
}
console.table(rows);
console.log(`images: ${opt.out}`);
await browser.close();
process.exit(0);
