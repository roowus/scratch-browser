#!/usr/bin/env node
// End-to-end measurement of the capture modes of measure.mjs through the REAL pipeline:
// the real LiveSession (server/src/live.js), the real cloud server, and the real Scratch
// browser project in the real turbowarp.org player (tools/e2e harness style). The browser
// session is a replay: screenshot() hands back precomputed frames of one mode, so the number
// you read is the sustainable acked frames/s of capture-diff-encode -> cloud -> pen draw.
//
//   node tools/qm/pipeline-qm.mjs [--seconds 8] [--modes ...]
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { startCloudServer } from '../../server/src/cloud.js';
import { LiveSession } from '../../server/src/live.js';
import { diffToRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';
import { launchBrowser, openPlayer, readStage, sleep, diffStats } from '../e2e/harness.mjs';
import { buildBrowserProject } from '../e2e/sb3.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: opt } = parseArgs({ options: { seconds: { type: 'string', default: '8' }, modes: { type: 'string', default: 'png960,cdp85,cdp85q128,halfj70,halfj70q128' } } });
const W = 960, H = 672;
const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : NaN);
const f1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : '-');

// ---------------------------------------------------------------- fixtures + frame capture
const fxDir = path.join(here, 'fixtures');
const fx = await new Promise((resolve) => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(fs.readFileSync(path.join(fxDir, new URL(req.url, 'http://x').pathname.slice(1))));
  });
  srv.listen(0, '127.0.0.1', () => resolve({ url: (p) => `http://127.0.0.1:${srv.address().port}${p}`, close: () => srv.close() }));
});
const toRgb = async (buf, w = W, h = H) => {
  const { data } = await sharp(buf).removeAlpha().resize(w, h, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.length);
};
const posterise = (rgb, n) => {
  const drop = n <= 64 ? [6, 6, 6] : [6, 5, 6];
  const out = new Uint8Array(rgb.length);
  for (let i = 0; i < rgb.length; i += 3) for (let c = 0; c < 3; c++) out[i + c] = Math.min(255, ((rgb[i + c] + (1 << (drop[c] - 1))) >> drop[c]) << drop[c]);
  return out;
};

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
await page.goto(fx.url('/canvas.html'), { waitUntil: 'load' });
await sleep(1200);
const cdp = await ctx.newCDPSession(page);
const K = 8;
const raw = [];
for (let i = 0; i < K; i++) {
  await page.evaluate('void __step(1/30)');
  raw.push({
    png: Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, fromSurface: true })).data, 'base64'),
    j85: Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 85, fromSurface: true })).data, 'base64'),
    jHalf70: Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 70, fromSurface: true, clip: { x: 0, y: 0, width: W, height: H, scale: 0.5 } })).data, 'base64'),
  });
}
await ctx.close();
await browser.close();
fx.close();

const MODES = {
  png960: raw.map((f) => toRgb(f.png)),
  cdp85: raw.map((f) => toRgb(f.j85)),
  cdp85q128: raw.map(async (f) => posterise(await toRgb(f.j85), 128)),
  halfj70: raw.map(async (f) => {
    const { data } = await sharp(f.jHalf70).removeAlpha().resize(W, H, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
    return new Uint8Array(data.buffer, data.byteOffset, data.length);
  }),
  halfj70q128: raw.map(async (f) => {
    const { data } = await sharp(f.jHalf70).removeAlpha().resize(W, H, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
    return posterise(new Uint8Array(data.buffer, data.byteOffset, data.length), 128);
  }),
};
const framesByMode = {};
for (const [name, ps] of Object.entries(MODES)) framesByMode[name] = await Promise.all(ps);
console.error('frames ready:', Object.entries(framesByMode).map(([n, f]) => `${n}=${f[0].length / 3 / 1000}kpx`).join(' '));

// ---------------------------------------------------------------- replay session
class ReplaySession extends EventEmitter {
  constructor(frames) {
    super();
    this.frames = frames;
    this.i = 0;
    this.W = W;
    this.H = H;
  }
  next() {
    this.i++;
    this.img = this.frames[this.i % this.frames.length];
    this.emit('dirty');
  }
  async start() {}
  async resize() {}
  async screenshot() {
    return { W, H, rgb: this.img };
  }
  async navigate() {
    return { ok: true };
  }
  async close() {}
}

// ---------------------------------------------------------------- run one mode through the real pipeline
async function runOnce(browser, sb3, mode) {
  const frames = framesByMode[mode];
  const fake = new ReplaySession(frames);
  fake.img = frames[0];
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
        if (f && s && Number(s[1]) > 0) rec.sends.push({ seq: Number(s[1]), t: performance.timeOrigin + performance.now(), digits: String(f[1]).length });
        return send(updates);
      };
      c.on('set', (name, value) => {
        if (name !== '☁ ev') return;
        for (const m of String(value).matchAll(/(?:^|¦)(\d+),(\w+)(?:,([^¦]*))?/g)) {
          if (m[2] === 'a') rec.acks.push({ seq: Number(m[3].split(',')[0]), t: performance.timeOrigin + performance.now() });
        }
      });
      live = new LiveSession(c, { makeSession: () => fake, settleMs: 0, ackTimeoutMs: 60000 });
    },
  });
  const player = await openPlayer(browser, sb3, server.port);
  try {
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
    const T0 = performance.timeOrigin + performance.now();
    const iv = setInterval(() => fake.next(), 5); // offer a new frame as fast as the pipeline takes it
    await sleep(Number(opt.seconds) * 1000);
    clearInterval(iv);
    const T1 = performance.timeOrigin + performance.now();
    await waitFor(() => ackedSeq() >= rec.sends.at(-1).seq && !live.queue.length && !live.capturing && !live.needCapture, 60000, 'drain').catch(() => {});
    const framesWin = rec.sends.filter((s) => s.t >= T0 && s.t <= T1);
    const acked = framesWin.filter((s) => rec.acks.some((a) => a.seq >= s.seq && a.t <= T1 + 2000));
    const digits = median(framesWin.map((s) => s.digits));
    const stage = await readStage(player.canvas);
    const mae = diffStats(stage.data, fake.img).mae;
    return { mode, fps: acked.length / ((T1 - T0) / 1000), digits, sends: framesWin.length, mae };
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
console.log('\n| mode | acked updates/s | digits/frame | final stage MAE |');
console.log('|---|---|---|---|');
for (const r of all) console.log(`| ${r.mode} | ${r.failed ? 'FAILED' : f1(r.fps)} | ${r.digits ? Math.round(r.digits).toLocaleString() : '-'} | ${r.mae != null ? r.mae.toFixed(2) : '-'} |`);
process.exit(0);
