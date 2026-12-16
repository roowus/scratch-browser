#!/usr/bin/env node
// Measure OUR renderer (scratch/browser project in the real turbowarp.org player, driven by the harness FakeServer) with the
// same GL probe used on the 3D game (gl-probe.js). Sends a busy full-page frame and small diffs; reports per-frame draw time,
// runs/s, pen strokes (instances)/s, GL calls per run.
// usage: node measure-ours.mjs [--rounds 3] [--runs 85000] [--out file.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { FakeServer, diffToGroups, launchBrowser, openPlayer, readStage, sleep } from '../e2e/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: o } = parseArgs({ options: { project: { type: 'string' }, scene: { type: 'string' }, shot: { type: 'string' }, noinst: { type: 'boolean' }, palette: { type: 'string', default: '48' }, rounds: { type: 'string', default: '3' }, runs: { type: 'string', default: '85000' }, out: { type: 'string' } } });

// deterministic PRNG
let seed = 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

/** A busy "page": rows of runs with random lengths and colours (text-like), about `targetRuns` runs in total. */
function busyScene(W, H, targetRuns, palette = 48) {
  const b = Buffer.alloc(W * H * 3);
  const avg = (W * H) / targetRuns;
  const pal = Array.from({ length: palette }, () => [Math.floor(rnd() * 256), Math.floor(rnd() * 256), Math.floor(rnd() * 256)]);
  for (let y = 0; y < H; y++) {
    let x = 0;
    let last = -1;
    while (x < W) {
      let len = 1 + Math.floor(rnd() * (2 * avg - 1));
      if (x + len > W) len = W - x;
      let c;
      do c = Math.floor(rnd() * palette); while (c === last);
      last = c;
      for (let i = 0; i < len; i++) {
        const o2 = (y * W + x + i) * 3;
        b[o2] = pal[c][0]; b[o2 + 1] = pal[c][1]; b[o2 + 2] = pal[c][2];
      }
      x += len;
    }
  }
  return b;
}
/** copy of `base` with a w x h box at (x0,y0) replaced by fresh busy content */
function withPatch(base, W, H, x0, y0, w, h, runsInPatch) {
  const out = Buffer.from(base);
  const patch = busyScene(w, h, runsInPatch, 12);
  for (let y = 0; y < h; y++) patch.copy(out, ((y0 + y) * W + x0) * 3, y * w * 3, (y + 1) * w * 3);
  return out;
}
const countRuns = (r, W, H) => { let n = 0; for (let y = 0; y < H; y++) for (let x = 0; x < W; ) { const p = (y * W + x) * 3; let e = x + 1; while (e < W && r[(y * W + e) * 3] === r[p] && r[(y * W + e) * 3 + 1] === r[p + 1] && r[(y * W + e) * 3 + 2] === r[p + 2]) e++; n++; x = e; } return n; };

const sb3 = buildBrowserProject(o.project ? { projectDirOverride: path.resolve(o.project) } : {});
const server = new FakeServer({ autoFrame: false });
await server.start();
const browser = await launchBrowser();
const origNewContext = browser.newContext.bind(browser);
browser.newContext = async (opts) => { const c = await origNewContext(opts); await c.addInitScript({ path: path.join(here, 'gl-probe.js') }); if (o.noinst) await c.addInitScript({ path: path.join(here, 'no-instancing.js') }); return c; };
const { context, page, canvas } = await openPlayer(browser, sb3, server.port);
await server.waitFor(() => server.viewport, 60000, 'hello');
const { W, H } = server.viewport;
console.error('viewport', W, H);
const snap = () => page.evaluate(() => window.__probe.snapshot());
const results = [];
async function sendAndMeasure(label, raster, clear) {
  await sleep(300);
  const a = await snap();
  const t0 = Date.now();
  // stats of what we send
  const groups = diffToGroups(raster, clear ? null : server.sent, W, H);
  const runsSent = groups.reduce((n, g) => n + g.rects.length, 0);
  const colours = groups.length;
  const seq = await server.sendRaster(raster, { W, H, clear });
  const ms = Date.now() - t0; // project acked: the VM finished issuing pen commands
  // GPU sync: wait one stage redraw so the last partial pen batch is flushed, then block until the GPU process has executed it all
  const gpuWaitMs = await page.evaluate(() => new Promise((r) => setTimeout(r, 80)).then(() => window.__probe.sync()));
  const doneMs = Date.now() - t0 - 80;
  const b = await snap();
  const stalls = await page.evaluate(([t0, t1]) => window.__probe.stalls.filter((s) => s.t + s.ms >= t0 && s.t <= t1 + 50), [a.t, b.t]);
  const rec = server.sentFrames.at(-1);
  // runs sent = count from payload size: 12 digits per rect, 17 per group header, 10 header
  const dInst = o.noinst ? Math.round((b.fboVerts - a.fboVerts) / 6) : b.instances - a.instances;
  const dCalls = Object.fromEntries(Object.entries(b.calls).map(([k, v]) => [k, v - (a.calls[k] || 0)]).filter(([, v]) => v > 0));
  results.push({ label, stalls: stalls.map((s) => `${s.kind}@${Math.round(s.t - a.t)}+${s.ms}`).join(' '), doneMs, gpuWaitMs: Math.round(gpuWaitMs), runsSent, colours, ackMs: ms, digits: rec.digits, strokes: dInst, maxInstPerDraw: b.maxInstancesPerDraw, drawFbo: b.drawFbo - a.drawFbo, bufferData: dCalls.bufferData || 0, bufMB: (b.bufBytes - a.bufBytes) / 1e6, calls: dCalls, glJsMs: b.glMs - a.glMs });
  return seq;
}
let base;
if (o.scene?.startsWith('shot:')) {
  // a real page: screenshot, cropped (from the bottom) until the payload fits the 1M-digit cloud limit
  const sharp = (await import('sharp')).default;
  const pw = await browser.newPage({ viewport: { width: W, height: H } });
  await pw.goto(o.scene.slice(5), { waitUntil: 'load', timeout: 45000 });
  await pw.waitForTimeout(1500);
  const png = await pw.screenshot({ type: 'png' });
  await pw.close();
  const { data } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  base = Buffer.from(data);
  let rows = H;
  const digits = () => { const g = diffToGroups(base, null, W, H); return g.reduce((n, x) => n + 17 + 12 * x.rects.length, 10); };
  while (digits() > 950000 && rows > 100) { rows -= 16; for (let y = rows; y < H; y++) for (let x = 0; x < W * 3; x++) base[y * W * 3 + x] = 255; }
  console.error('real page scene: kept', rows, 'of', H, 'rows');
} else base = busyScene(W, H, +o.runs, +o.palette);
const baseRuns = countRuns(base, W, H);
console.error('busy scene runs', baseRuns);
// warm-up with a blank frame so the first measurement is not the first frame
await sendAndMeasure('warmup-blank', Buffer.alloc(W * H * 3, 255), true);
for (let r = 0; r < +o.rounds; r++) {
  await sendAndMeasure(`full-page-${r}`, base, true);
  if (r === 0 && o.shot) { await sleep(500); fs.writeFileSync(o.shot, (await readStage(canvas)).png); }
  const small = withPatch(base, W, H, 100, 200, 200, 40, 1200);
  await sendAndMeasure(`small-diff-${r}`, small, false);
  const mid = withPatch(small, W, H, 50, 50, 600, 200, 12000);
  await sendAndMeasure(`mid-diff-${r}`, mid, false);
}
const summary = results.map((x) => {
  return { ...x, runsPerSec: Math.round(x.runsSent / (x.doneMs / 1000)), strokesPerRun: +(x.strokes / Math.max(1, x.runsSent)).toFixed(2), strokesPerSec: Math.round(x.strokes / (x.doneMs / 1000)), usPerStroke: Math.round((x.doneMs * 1000) / Math.max(1, x.strokes)) };
});
console.log(JSON.stringify({ W, H, baseRuns, results: summary.map(({ calls, ...r }) => r), exampleCalls: results.find((r) => r.label.startsWith('full')).calls }, null, 1));
if (o.out) fs.writeFileSync(o.out, JSON.stringify({ W, H, baseRuns, results: summary }, null, 1));
await context.close(); await browser.close(); await server.stop();
process.exit(0);
