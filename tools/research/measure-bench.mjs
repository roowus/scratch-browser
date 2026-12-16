#!/usr/bin/env node
// Run tools/research/bench (pen primitive micro-benchmark) in the real turbowarp.org player with the GL probe.
// usage: node measure-bench.mjs <bench.sb3> [--n 20000] [--out file.json]      (build: goboscript build -i tools/research/bench -o bench.sb3)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '../node_modules/playwright/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { noinst: { type: 'boolean' }, n: { type: 'string', default: '20000' }, frames: { type: 'string', default: '6' }, out: { type: 'string' }, variants: { type: 'string', default: '7' } } });
const sb3 = fs.readFileSync(positionals[0]);
const NV = +o.variants, FR = +o.frames, N = +o.n;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cors = { 'access-control-allow-origin': '*' };
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
await context.addInitScript({ path: path.join(here, 'gl-probe.js') });
if (o.noinst) await context.addInitScript({ path: path.join(here, 'no-instancing.js') });
await context.route('https://trampoline.turbowarp.org/api/projects/*', (route) =>
  route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ id: 1000000002, title: 'bench', description: '', instructions: '', visibility: 'visible', public: true, comments_allowed: true, is_published: true, author: { id: 1, username: 'tester', scratchteam: false, history: { joined: '2020-01-01T00:00:00.000Z' }, profile: { id: null, images: {} } }, image: '', images: {}, history: { created: '2020-01-01T00:00:00.000Z', modified: '2020-01-01T00:00:00.000Z', shared: '2020-01-01T00:00:00.000Z' }, stats: { views: 0, loves: 0, favorites: 0, remixes: 0 }, remix: { parent: null, root: null }, project_token: 'faketoken' }) }));
await context.route('https://projects.scratch.mit.edu/*', (route) => route.fulfill({ status: 200, contentType: 'application/octet-stream', headers: cors, body: sb3 }));
const page = await context.newPage();
await page.goto('https://turbowarp.org/1000000002/embed', { waitUntil: 'load' });
await page.locator('canvas').first().waitFor({ state: 'visible', timeout: 60000 });
await sleep(1500);
await page.locator('[class*=green-flag_green-flag_]').first().click();
const want = NV * FR + 1;
let clears = [];
const t0 = Date.now();
while (Date.now() - t0 < 600000) {
  await sleep(2000);
  clears = await page.evaluate(() => window.__probe.fboClears);
  if (clears.length >= want) break;
}
const draws = await page.evaluate(() => window.__probe.snapshot());
const drains = await page.evaluate(() => window.__probe.drains);
const cl = clears.slice(-want);
const rows = [];
for (let v = 0; v < NV; v++) {
  const durs = [], insts = [];
  for (let f = 0; f < FR; f++) {
    const k = v * FR + f;
    durs.push(cl[k + 1].t - cl[k].t);
    insts.push(o.noinst ? Math.round(cl[k + 1].verts / 6) : cl[k + 1].inst); // strokes flushed before the NEXT clear = strokes of this frame
  }
  durs.sort((a, b) => a - b);
  const med = durs[Math.floor(durs.length / 2)];
  // whole-variant throughput: first erase_all of this variant -> moment the GPU finished its last command of this variant
  const tStart = cl[v * FR].t;
  const nextStart = v + 1 < NV ? cl[(v + 1) * FR].t : cl[v * FR + FR].t + 8000;
  const dr = drains.filter((d) => d.startT > cl[v * FR + FR - 1].t && d.startT < nextStart);
  const lastEnd = dr.length ? Math.max(...dr.map((d) => d.endT)) : NaN;
  const totalMs = lastEnd - tStart;
  // steady state: clear-to-clear time of frames 1..FR-1 (skips the first frame, whose backlog is absorbed by GL command buffering)
  const steadyMsPerFrame = (cl[v * FR + FR - 1].t - cl[v * FR + 1].t) / (FR - 2);
  rows.push({ variant: v, steadyMsPerFrame: Math.round(steadyMsPerFrame), usPerIterSteady: +((steadyMsPerFrame * 1000) / N).toFixed(1), itersPerSecSteady: Math.round(N / (steadyMsPerFrame / 1000)), totalMs: Math.round(totalMs), usPerIterTotal: +((totalMs * 1000) / (N * FR)).toFixed(2), itersPerSecTotal: Math.round((N * FR) / (totalMs / 1000)), frameMs: durs.map(Math.round), medianMs: Math.round(med), usPerIter: +((med * 1000) / N).toFixed(2), itersPerSec: Math.round(N / (med / 1000)), pen_instances_per_frame: insts[1] });
}
console.log(JSON.stringify({ N, FR, rows, maxInstancesPerDraw: draws.maxInstancesPerDraw, bufferDataCalls: draws.calls.bufferData, drawArraysInstanced: draws.calls.drawArraysInstanced }, null, 1));
if (o.out) fs.writeFileSync(o.out, JSON.stringify({ N, FR, rows, drains, clears: cl.map((c) => [Math.round(c.t), c.inst]) }, null, 1));
await browser.close();
