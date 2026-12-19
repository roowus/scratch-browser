#!/usr/bin/env node
// Measure the real TurboWarp player running a Scratch project (default 775204207) with the GL probe.
// usage: node measure-tw-3d.mjs [--url https://turbowarp.org/775204207?turbo] [--secs 20] [--warm 12] [--no-flag] [--keys w] [--out file.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '../node_modules/playwright/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: o } = parseArgs({ options: { drag: { type: 'boolean' }, dpr: { type: 'string', default: '1' }, noinst: { type: 'boolean' }, url: { type: 'string', default: 'https://turbowarp.org/775204207?turbo' }, secs: { type: 'string', default: '20' }, warm: { type: 'string', default: '12' }, 'no-flag': { type: 'boolean' }, keys: { type: 'string', default: '' }, out: { type: 'string' }, w: { type: 'string', default: '1000' }, h: { type: 'string', default: '800' }, shot: { type: 'string' } } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: +o.w, height: +o.h }, deviceScaleFactor: +o.dpr });
await context.addInitScript({ path: path.join(here, 'gl-probe.js') });
if (o.noinst) await context.addInitScript({ path: path.join(here, 'no-instancing.js') });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)));
await page.goto(o.url, { waitUntil: 'load', timeout: 120000 });
console.error('loaded', o.url);
await page.locator('canvas').first().waitFor({ state: 'visible', timeout: 120000 });
// there may be a "click to start" / interaction overlay in the embed
await sleep(3000);
if (!o['no-flag']) {
  const flag = page.locator('[class*=green-flag_green-flag_]').first();
  if (await flag.count()) await flag.click();
  else await page.mouse.click(300, 300);
}
console.error('flag clicked; warming', o.warm, 's');
const canvasBox = await page.locator('canvas').first().boundingBox();
await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2);
// --drag: keep the mouse button down and move it in a circle on the stage so that an editor-style project keeps redrawing
let dragTimer = null;
if (o.drag) {
  const cx = canvasBox.x + canvasBox.width * 0.55, cy = canvasBox.y + canvasBox.height * 0.5;
  await page.mouse.move(cx, cy); await page.mouse.down();
  let ang = 0;
  dragTimer = setInterval(() => { ang += 0.35; page.mouse.move(cx + 80 * Math.cos(ang), cy + 80 * Math.sin(ang)).catch(() => {}); }, 40);
}
await sleep(+o.warm * 1000);
for (const k of o.keys) await page.keyboard.down(k);
const a = await page.evaluate(() => window.__probe.snapshot());
await sleep(+o.secs * 1000);
const b = await page.evaluate(() => window.__probe.snapshot());
const raf = await page.evaluate(() => window.__probe.rafTimes.slice(-400));
const fclears = await page.evaluate((t0) => window.__probe.fboClears.filter((f) => f.t >= t0), a.t);
const frames = await page.evaluate((t0) => window.__probe.frames.filter((f) => f.t >= t0), a.t);
for (const k of o.keys) await page.keyboard.up(k);
if (dragTimer) { clearInterval(dragTimer); await page.mouse.up().catch(() => {}); }
const dt = (b.t - a.t) / 1000;
const d = (x, y) => (b[x] ?? 0) - (a[x] ?? 0);
const calls = {};
for (const k of Object.keys(b.calls)) calls[k] = (b.calls[k] - (a.calls[k] || 0)) / dt;
const gaps = raf.slice(1).map((t, i) => t - raf[i]);
const rafFps = gaps.length ? 1000 / (gaps.reduce((s, v) => s + v, 0) / gaps.length) : 0;
const res = { penViewport: b.vp, url: o.url, window: `${o.w}x${o.h}`, secs: dt, rafFps: (b.rafN - a.rafN) / dt, rafFpsTail: rafFps, drawFboPerSec: d('drawFbo') / dt, drawDefaultPerSec: d('drawDefault') / dt, fboClearsPerSec: d('clearsFbo') / dt, defaultClearsPerSec: d('clearsDefault') / dt, drawVertsPerSec: d('drawVerts') / dt, glJsMsPerSec: d('glMs') / dt, callsPerSec: Object.fromEntries(Object.entries(calls).filter(([, v]) => v > 0.5).map(([k, v]) => [k, Math.round(v)])), errors: errors.slice(0, 3) };
res.framesPerSec = frames.length / dt;
const ft = frames.slice(1).map((f, i) => f.t - frames[i].t).sort((x, y) => x - y);
res.frameMsMedian = ft[Math.floor(ft.length / 2)];
res.frameMsP90 = ft[Math.floor(ft.length * 0.9)];
const inst = frames.map((f) => f.inst).sort((x, y) => x - y);
res.strokesPerFrameMedian = inst[Math.floor(inst.length / 2)];
res.strokesPerFrameMax = inst[inst.length - 1];
res.strokesPerSec = (o.noinst ? d('fboVerts') / 6 : d('instances')) / dt;
res.bufMBPerSec = d('bufBytes') / dt / 1e6;
// strokes between consecutive framebuffer clears = strokes per pen frame (clear-to-clear)
res.fboClearsInWindow = fclears.length;
const fi = fclears.map((f) => (o.noinst ? Math.round(f.verts / 6) : f.inst)).sort((x, y) => x - y);
res.strokesPerFboClearMedian = fi[Math.floor(fi.length / 2)];
res.strokesPerFboClearMax = fi[fi.length - 1];
res.fboDrawsPerFboClear = res.fboClearsPerSec ? res.drawFboPerSec / res.fboClearsPerSec : null;
console.log(JSON.stringify(res, null, 1));
if (o.out) fs.writeFileSync(o.out, JSON.stringify(res, null, 1));
if (o.shot) await page.screenshot({ path: o.shot, timeout: 90000 }).catch((e) => console.error('screenshot failed', e.message.split('\n')[0]));
await browser.close();
