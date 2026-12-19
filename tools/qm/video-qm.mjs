#!/usr/bin/env node
// End-to-end measurement of VIDEO MODE (docs/video-mode.md) through the REAL pipeline: the real LiveSession
// (server/src/live.js, with its frameTransform / videoMode applied exactly as a `v,<mode>` event would), the real
// cloud server and the real Scratch browser project in the real turbowarp.org player. A ReplaySession hands back
// precomputed canvas frames of one mode, so the number you read is the sustainable acked frames/s of
// capture -> transform -> diff -> encode -> cloud -> pen draw, for a 30 fps <canvas> "video" fixture.
//
//   node tools/qm/video-qm.mjs [--seconds 6] [--modes normal,video,videolow] [--frames 8]
//
// The mode is applied by setting the LiveSession's public videoMode/frameTransform (the `v` event plumbing itself is
// covered by server/test/live-video.test.js and tools/e2e/e2e.test.mjs); the transform is the SAME posterise the
// server uses. Strokes/frame and digits/frame are reported next to updates/s because they transfer to any machine
// (the draw ceiling is ~50k strokes/s; updates/s depends on the local draw speed).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { startCloudServer } from '../../server/src/cloud.js';
import { LiveSession } from '../../server/src/live.js';
import { diffToRuns } from '../../server/src/diff.js';
import { posterise } from '../../server/src/qm.js';
import { launchBrowser, openPlayer, readStage, sleep, diffStats, crop } from '../e2e/harness.mjs';
import { buildBrowserProject } from '../e2e/sb3.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: opt } = parseArgs({ options: { seconds: { type: 'string', default: '6' }, modes: { type: 'string', default: 'normal,video,videolow' }, frames: { type: 'string', default: '8' } } });
const W = 960;
const H = 672;
const HW = 480;
const HH = 336;
const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : NaN);
const f1 = (v) => (Number.isFinite(v) ? v.toFixed(2) : '-');

// ---------------------------------------------------------------- fixtures + frame capture
const fxDir = path.join(here, 'fixtures');
const fx = await new Promise((resolve) => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(fs.readFileSync(path.join(fxDir, new URL(req.url, 'http://x').pathname.slice(1))));
  });
  srv.listen(0, '127.0.0.1', () => resolve({ url: (p) => `http://127.0.0.1:${srv.address().port}${p}`, close: () => srv.close() }));
});
const toRgb = async (buf, w, h) => {
  const { data } = await sharp(buf).removeAlpha().resize(w, h, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.length);
};

const captureBrowser = await chromium.launch({ headless: true });
const cctx = await captureBrowser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
const cpage = await cctx.newPage();
await cpage.goto(fx.url('/canvas.html'), { waitUntil: 'load' });
await sleep(1200);
const cdp = await cctx.newCDPSession(cpage);
const K = Number(opt.frames);
const raw = [];
for (let i = 0; i < K; i++) {
  await cpage.evaluate('void __step(1/30)');
  raw.push({
    png: Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, fromSurface: true })).data, 'base64'),
    j70: Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 70, fromSurface: true })).data, 'base64'),
    j70half: Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 70, fromSurface: true, clip: { x: 0, y: 0, width: W, height: H, scale: 0.5 } })).data, 'base64'),
  });
}
await cctx.close();
await captureBrowser.close();
fx.close();

// Per mode: the decoded frames the ReplaySession hands back, the scene size the LiveSession must be in, and the
// transform the LiveSession applies (null = identity). These are EXACTLY what the real server does for each tier.
const MODES = {
  normal: { W, H, transform: null, frames: await Promise.all(raw.map((f) => toRgb(f.png, W, H))) },
  video: { W, H, transform: (rgb, w, h) => posterise(rgb, w, h), frames: await Promise.all(raw.map((f) => toRgb(f.j70, W, H))) },
  videolow: { W: HW, H: HH, transform: (rgb, w, h) => posterise(rgb, w, h), frames: await Promise.all(raw.map((f) => toRgb(f.j70half, HW, HH))) },
};
// Offline strokes/frame: the run count of the transform-then-diff the pipeline computes (the real draw cost).
for (const m of Object.values(MODES)) {
  const tf = m.transform ? (r) => m.transform(r, m.W, m.H) : (r) => r;
  const tfFrames = m.frames.map(tf);
  const runs = [];
  for (let i = 0; i < tfFrames.length; i++) runs.push(diffToRuns(i === 0 ? null : tfFrames[i - 1], tfFrames[i], m.W, m.H).length);
  m.strokes = median(runs);
}

// ---------------------------------------------------------------- replay session (size-aware)
class ReplaySession extends EventEmitter {
  constructor(mode) {
    super();
    this.mode = mode;
    this.W = mode.W;
    this.H = mode.H;
    this.i = 0;
    this.img = mode.frames[0];
  }
  next() {
    this.i++;
    this.img = this.mode.frames[this.i % this.mode.frames.length];
    this.emit('dirty');
  }
  async start() {
    this.W = this.mode.W;
    this.H = this.mode.H;
  }
  async resize() {}
  async setView() {}
  async setCaptureFormat() {
    return false;
  }
  async screenshot() {
    return { W: this.W, H: this.H, rgb: this.img };
  }
  async navigate() {
    return { ok: true };
  }
  async close() {}
}

// ---------------------------------------------------------------- run one mode through the real pipeline
async function runOnce(browser, sb3, modeName) {
  const mode = MODES[modeName];
  const fake = new ReplaySession(mode);
  const rec = { sends: [], acks: [] };
  let live;
  const server = await startCloudServer({
    port: 0,
    onConnection: (c) => {
      const send = c.send.bind(c);
      c.send = (updates) => {
        const pairs = Array.isArray(updates) ? updates : Object.entries(updates);
        const f = pairs.find(([n]) => /^☁ f\d$/.test(n));
        const s = pairs.find(([n]) => n === '☁ seq');
        if (f && s && Number(s[1]) > 0) rec.sends.push({ seq: Number(s[1]), t: performance.now(), digits: String(f[1]).length });
        return send(updates);
      };
      c.on('set', (name, value) => {
        if (name !== '☁ ev') return;
        for (const m of String(value).matchAll(/(?:^|¦)(\d+),(\w+)(?:,([^¦]*))?/g)) {
          if (m[2] === 'a') rec.acks.push({ seq: Number(m[3].split(',')[0]), t: performance.now() });
        }
      });
      live = new LiveSession(c, { makeSession: () => fake, settleMs: 0, ackTimeoutMs: 60000 });
      // Apply the mode exactly as a `v,<mode>` event would (the transform + the scene size the project asks for).
      live.videoMode = modeName === 'normal' ? 0 : modeName === 'video' ? 1 : 2;
      live.frameTransform = mode.transform;
    },
  });
  const player = await openPlayer(browser, sb3, server.port);
  try {
    if (mode.W !== W) {
      // video-low draws a HALF-RES scene: put the project in Small so its scene size matches the 480x336 frames (the
      // real toggle does exactly this by sending `x,480,336`). The Small segment is at stage x 770..826 (main.gs).
      const box = await player.canvas.boundingBox();
      await player.page.mouse.click(box.x + 798, box.y + 24);
      await sleep(1200);
    }
    const ackedSeq = () => rec.acks.reduce((m, a) => Math.max(m, a.seq), 0);
    const waitFor = async (pred, ms, what) => {
      const t0 = Date.now();
      while (!pred()) {
        if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`);
        await sleep(50);
      }
    };
    await waitFor(() => rec.sends.length > 0 && ackedSeq() >= rec.sends[0].seq, 180000, 'first frame');
    await sleep(1500);
    const T0 = performance.now();
    const iv = setInterval(() => fake.next(), 5); // offer a new frame as fast as the pipeline takes it
    await sleep(Number(opt.seconds) * 1000);
    clearInterval(iv);
    const T1 = performance.now();
    await waitFor(() => ackedSeq() >= rec.sends.at(-1).seq && !live.queue.length && !live.capturing && !live.needCapture, 60000, 'drain').catch(() => {});
    const inWin = rec.sends.filter((s) => s.t >= T0 && s.t <= T1);
    const acked = inWin.filter((s) => rec.acks.some((a) => a.seq >= s.seq && a.t <= T1 + 2000));
    const digits = median(inWin.map((s) => s.digits));
    const stage = await readStage(player.canvas);
    // quality of the FINAL drawn picture vs the (upscaled) source, for a sanity check. The stage canvas includes the
    // 48 px chrome bar, so crop the page area out first.
    const src = mode.frames[mode.frames.length - 1];
    const ref = mode.W === W ? src : await toRgb(await sharp(Buffer.from(src), { raw: { width: HW, height: HH, channels: 3 } }).png().toBuffer(), W, H);
    const mae = diffStats(crop(stage.data, stage.W, 48, stage.H - 48), ref).mae;
    return { mode: modeName, fps: acked.length / ((T1 - T0) / 1000), digits, strokes: mode.strokes, mae };
  } finally {
    live?.close();
    await player.context.close();
    await server.close();
  }
}

const sb3 = buildBrowserProject();
const playerBrowser = await launchBrowser();
const all = [];
for (const mode of opt.modes.split(',')) {
  console.error(`running mode ${mode} ...`);
  try {
    const r = await runOnce(playerBrowser, sb3, mode);
    console.error('  ', JSON.stringify(r));
    all.push(r);
  } catch (e) {
    console.error('   FAILED', e.message.split('\n')[0]);
    all.push({ mode, failed: e.message.split('\n')[0] });
  }
}
console.log('\n| mode | acked updates/s | strokes/frame | digits/frame | final MAE |');
console.log('|---|---|---|---|---|');
for (const r of all) console.log(`| ${r.mode} | ${r.failed ? 'FAILED' : f1(r.fps)} | ${r.strokes ? Math.round(r.strokes).toLocaleString() : '-'} | ${r.digits ? Math.round(r.digits).toLocaleString() : '-'} | ${r.mae != null ? r.mae.toFixed(2) : '-'} |`);
process.exit(0);
