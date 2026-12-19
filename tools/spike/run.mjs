#!/usr/bin/env node
// Rendering spike harness.
//   builds scratch/spike with goboscript (stage size patched in), serves it, runs our cloud server,
//   opens it in the real TurboWarp player via Playwright, streams synthetic frames, and reports
//   throughput + pixel accuracy of the pen drawing.
//
// usage: node tools/spike/run.mjs [--size 480x360] [--display 960x720] [--hqpen] [--scene runs|blocks] [--rects 2000]
//                                 [--modes 0,1,2] [--frames 4] [--same] [--seedA 1] [--seedB 2]
//                                 [--out /tmp/spike-out] [--headed]
//   --modes   comma list of variants "mode[:ox[:oy[:ext[:passes[:extR[:sz]]]]]]"
//             mode 0 = decode only, 1 = pen line (round caps), 2 = old "overshoot by half the height",
//             3 = like 1 but pen size set only when the height changes (cheaper).
//             ox/oy = pen offset in scene pixels, ext = how far each line end is moved OUTWARD (scene px,
//             negative = inward; extL = ext, extR = extR if given else ext), passes = times each run is drawn (default 1),
//             sz = pen size trim added to the height (scene px, e.g. -0.02).
//   default  "B over A": frames alternate scene A (seed A) and scene B (seed B), the LAST frame is always B, and the
//            final pen buffer is compared with B only. That is what incremental redraw looks like (ghosting of A shows).
//   --same   old behaviour: every frame is scene A (seed A); accuracy is measured against A.
//   --scene probe   calibration probe: black 1px runs on white; prints the dot centroid offset (dx,dy) and coverage profile
//   env WORST=n prints the first n badly wrong pixels; EDGES=1 prints mean error of the border rows/columns.
//   --frames number of frames sent (default 4: A B A B). With --same, 10 was the old default.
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
    frames: { type: 'string', default: '4' },
    same: { type: 'boolean', default: false },
    seedA: { type: 'string', default: '1' },
    seedB: { type: 'string', default: '2' },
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
  const [mode, ox = 0, oy = 0, ext = 0, passes = 1, extR = ext, sz = 0] = v.split(':').map(Number);
  return { mode, ox, oy, extL: ext, extR, passes, sz, label: v };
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

async function compare(png, expected, w, h, rects = []) {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== w || info.height !== h) return { error: `canvas is ${info.width}x${info.height}, expected ${w}x${h}` };
  let exact = 0;
  let sumAbs = 0;
  let bad = 0;
  let worst = 0;
  let ok2 = 0;
  // run-end pixels (first/last pixel of each rect row) vs interior, to separate cap error from offset error
  const isEnd = new Uint8Array(w * h);
  for (const r of rects) for (let yy = r.y; yy < r.y + r.h; yy++) isEnd[yy * w + r.x] = isEnd[yy * w + r.x + r.w - 1] = 1;
  const worstList = [];
  let endSum = 0;
  let endN = 0;
  let inSum = 0;
  let inN = 0;
  for (let p = 0; p < w * h; p++) {
    let maxd = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(data[p * 3 + c] - expected[p * 3 + c]);
      sumAbs += d;
      if (d > maxd) maxd = d;
    }
    if (maxd === 0) exact++;
    if (maxd > 32) bad++;
    if (maxd > worst) worst = maxd;
    if (maxd <= 2) ok2++;
    if (maxd > 32 && worstList.length < Number(process.env.WORST ?? 0)) {
      const rr = rects.find((r) => Math.floor(p / w) >= r.y && Math.floor(p / w) < r.y + r.h && p % w >= r.x && p % w < r.x + r.w);
      worstList.push(`(${p % w},${Math.floor(p / w)}) got ${[0, 1, 2].map((c) => data[p * 3 + c])} want ${[0, 1, 2].map((c) => expected[p * 3 + c])} run x=${rr?.x} w=${rr?.w}`);
    }
    let pe = 0;
    for (let c = 0; c < 3; c++) pe += Math.abs(data[p * 3 + c] - expected[p * 3 + c]);
    if (isEnd[p]) { endSum += pe; endN++; } else { inSum += pe; inN++; }
  }
  if (worstList.length) console.log(worstList.join('\n'));
  if (process.env.EDGES) {
    const rowErr = (yy) => { let t = 0; for (let xx = 0; xx < w; xx++) for (let c = 0; c < 3; c++) t += Math.abs(data[(yy * w + xx) * 3 + c] - expected[(yy * w + xx) * 3 + c]); return (t / (3 * w)).toFixed(1); };
    const colErr = (xx) => { let t = 0; for (let yy = 0; yy < h; yy++) for (let c = 0; c < 3; c++) t += Math.abs(data[(yy * w + xx) * 3 + c] - expected[(yy * w + xx) * 3 + c]); return (t / (3 * h)).toFixed(1); };
    console.log(`edge errs: row0 ${rowErr(0)} row1 ${rowErr(1)} row2 ${rowErr(2)} rowLast ${rowErr(h - 1)} rowLast-1 ${rowErr(h - 2)} col0 ${colErr(0)} col1 ${colErr(1)} colLast ${colErr(w - 1)}`);
  }
  return {
    exactPct: +((100 * exact) / (w * h)).toFixed(2),
    meanAbsErr: +(sumAbs / (w * h * 3)).toFixed(3),
    badPct: +((100 * bad) / (w * h)).toFixed(2),
    maxErr: worst,
    within2Pct: +((100 * ok2) / (w * h)).toFixed(2),
    endErr: +(endSum / Math.max(1, endN * 3)).toFixed(2),
    interiorErr: +(inSum / Math.max(1, inN * 3)).toFixed(2),
  };
}

async function runMode(browser, sb3, v, scene, expected, sceneA = scene) {
  const { mode, ox = 0, oy = 0 } = v;
  const params = { mode, ox, oy, extL: v.extL ?? 0, extR: v.extR ?? 0, passes: v.passes ?? 1, sz: v.sz ?? 0, k: K };
  const payload = encodePayload(W, H, scene, params);
  const payloadA = sceneA === scene ? payload : encodePayload(W, H, sceneA, params);
  // frame i is scene B (the one we measure) when (FRAMES - i) is even, else scene A; so the last frame is always B.
  const payloadFor = (i) => ((FRAMES - i) % 2 === 0 ? payload : payloadA);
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
        conn.send([['☁ f0', payloadFor(seq)], ['☁ seq', seq]]);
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
  fs.writeFileSync(path.join(opt.out, `v_${v.label.replaceAll(':', '_')}.png`), png);
  if (opt.scene === 'probe' && scene.length) {
    // black runs over white: coverage = 1 - value/255. Reports the coverage matrix around the 1px dot (x=100,y=8), its
    // centroid relative to the exact pixel centre (100.5, 8.5) = the effective drawing offset in scene px (add -dx,-dy
    // to ox,oy to cancel it), and the coverage profile of the 20px run (columns around its two ends) on row 8.
    const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const cov = (x, y) => (x < 0 || y < 0 || x >= info.width || y >= info.height ? 0 : 1 - data[(y * info.width + x) * 3] / 255);
    const lines = [];
    let sx = 0, sy = 0, sw = 0;
    for (let y = 5; y <= 11; y++) {
      const row = [];
      for (let x = 97; x <= 103; x++) { const c = cov(x, y); row.push(c.toFixed(2).padStart(5)); sx += c * (x + 0.5); sy += c * (y + 0.5); sw += c; }
      lines.push(`  dot y=${y}: ${row.join('')}   (x=97..103)`);
    }
    result.dx = sx / sw - 100.5;
    result.dy = sy / sw - 8.5;
    result.dotMass = sw;
    lines.push(`  dot centroid offset dx=${result.dx.toFixed(3)} dy=${result.dy.toFixed(3)} mass=${sw.toFixed(3)}`);
    const xs = [18, 19, 20, 21, 38, 39, 40, 41];
    lines.push(`  run20 row8 x=${xs.join(',')}: ${xs.map((x) => cov(x, 8).toFixed(2)).join(' ')};  rows 7,9 at x=30: ${cov(30, 7).toFixed(4)} ${cov(30, 8).toFixed(4)} ${cov(30, 9).toFixed(4)}`);
    result.probe = lines.join('\n');
  }
  result.accuracy = scene.length ? await compare(png, expected, W, H, scene) : {};
  result.pageErrors = errors.filter((e) => !/interest-cohort|GL Driver/.test(e)).slice(0, 3);

  await context.close();
  await cloud.close();
  return result;
}

const sceneA = makeScene(opt.scene, W, H, Number(opt.rects), Number(opt.seedA));
// B = the scene we measure. With --same it is A itself (old behaviour).
const scene = opt.same ? sceneA : makeScene(opt.scene, W, H, Number(opt.rects), Number(opt.seedB));
const expected = opt.scene === 'probe' ? rasterise([...sceneA, ...scene], W, H) : rasterise(scene, W, H);
await sharp(expected, { raw: { width: W, height: H, channels: 3 } }).png().toFile(path.join(opt.out, 'expected.png'));

const sb3 = buildProject();
const browser = await chromium.launch({
  headless: !opt.headed,
  // Chromium >= 142 gates localhost access behind a permission prompt; there is nobody to click it here.
  args: ['--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,PrivateNetworkAccessPermissionPrompt'],
});

console.log(`scene=${opt.scene} stage=${SW}x${SH} display=${W}x${H} k=${K} hqpen=${opt.hqpen} turbo=${opt.turbo} rects=${scene.length} frames=${FRAMES} ${opt.same ? 'same-scene' : `B-over-A seeds ${opt.seedA}/${opt.seedB}`}`);
const rows = [];
// Baseline: an empty frame measures the fixed cost of one cloud round trip (WebSocket + frame polling).
let baseline = 0;
{
  const b = await runMode(browser, sb3, { mode: 0, label: 'empty' }, [], expected);
  baseline = b.frames.map((f) => f.roundTripMs).sort((x, y) => x - y)[Math.floor(b.frames.length / 2)];
  rows.push({ variant: 'empty', outcome: b.outcome, frames: b.frames.length, 'round trip ms (median)': +baseline.toFixed(1) });
}
for (const v of variants) {
  const r = await runMode(browser, sb3, v, scene, expected, sceneA);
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
    'rects/sec (best frame)': r.rects && baseline ? Math.round(r.rects / Math.max(0.001, (rt[0] - baseline) / 1000)) : '',
    'rects/sec (vs baseline)': r.rects && baseline ? Math.round(r.rects / Math.max(0.001, (median(rt) - baseline) / 1000)) : '',
    exactPct: r.accuracy.exactPct ?? r.accuracy.error,
    meanAbsErr: r.accuracy.meanAbsErr,
    badPct: r.accuracy.badPct,
    maxErr: r.accuracy.maxErr,
    within2Pct: r.accuracy.within2Pct,
    endErr: r.accuracy.endErr,
    interiorErr: r.accuracy.interiorErr,
  });
  if (v === variants[0]) console.log('player url:', r.finalUrl);
  if (r.probe) console.log(`--- probe ${v.label} ---\n${r.probe}`);
  if (r.pageErrors.length) console.log(`variant ${v.label} page errors:`, r.pageErrors);
}
console.table(rows);
console.log(`images: ${opt.out}`);
await browser.close();
process.exit(0);
