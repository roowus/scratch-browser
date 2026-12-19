#!/usr/bin/env node
// Run a decode benchmark project (gen.mjs) in the real turbowarp.org player and print us/rect per variant.
// usage: node run.mjs <bench.sb3> <variants.json> [--scene hn] [--rounds 5] [--reps 2] [--only a,b,c] [--out file.json]
// The project times each variant with the VM `timer` (checked against wall clock here); rounds interleave all variants.
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { startCloudServer } from '../../../server/src/cloud.js';
import { launchBrowser, openPlayer, sleep } from './player.mjs';
import { encodeF0, encodeF1, encodeF3, loadRgb, runsFor, scenes } from './formats.mjs';

const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { scene: { type: 'string', default: 'hn' }, query: { type: 'string', default: '' }, nogldraw: { type: 'boolean' }, rounds: { type: 'string', default: '5' }, reps: { type: 'string', default: '2' }, out: { type: 'string' } } });
const sb3 = fs.readFileSync(positionals[0]);
const ids = JSON.parse(fs.readFileSync(positionals[1], 'utf8'));
const sc = scenes()[o.scene];
const next = await loadRgb(sc.next);
const prev = sc.prev ? await loadRgb(sc.prev) : null;
const runs = runsFor(prev, next);
const pay = { d0: encodeF0(runs, !prev), d1: encodeF1(runs, !prev), d3: encodeF3(runs, !prev) };
console.error(`scene ${o.scene}: ${runs.length} runs; digits F0 ${pay.d0.length} F1 ${pay.d1.length} F3 ${pay.d3.length}`);

const NOGL = `for (const C of [WebGL2RenderingContext, WebGLRenderingContext]) for (const f of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) if (C.prototype[f]) C.prototype[f] = function () {};`;
let result = null;
const server = await startCloudServer({
  port: 0,
  onConnection: (c) => {
    c.on('ready', () => c.send([['☁ d0', pay.d0], ['☁ d1', pay.d1], ['☁ d3', pay.d3], ['☁ rounds', o.rounds], ['☁ reps', o.reps], ['☁ res', ''], ['☁ go', '1']]));
    c.on('set', (n, v) => { if (n === '☁ res' && v) result = String(v); });
  },
});
const browser = await launchBrowser();
const t0 = Date.now();
const player = await openPlayer(browser, sb3, server.port, { query: o.query, initScripts: o.nogldraw ? [{ content: NOGL }] : [] });
while (!result && Date.now() - t0 < 900000) await sleep(500);
const wall = (Date.now() - t0) / 1000;
await browser.close();
await server.close();
if (!result) { console.error('no result'); process.exit(1); }
const per = {};
for (const item of result.split(';').filter(Boolean)) {
  const [v, sec, acc] = item.split(',');
  (per[ids[+v - 1]] ??= []).push({ sec: +sec, acc: +acc });
}
const reps = +o.reps;
for (const xs of Object.values(per)) xs.shift(); // round 1 = JIT warm-up
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const rows = [];
let totalVmSec = 0;
for (const [name, xs] of Object.entries(per)) {
  const us = xs.map((x) => (x.sec * 1e6) / reps / runs.length);
  totalVmSec += xs.reduce((a, x) => a + x.sec, 0);
  const srt = [...us].sort((a, b) => a - b);
  rows.push({ variant: name, min: +srt[0].toFixed(3), p25: +srt[Math.floor(srt.length / 4)].toFixed(3), median: +med(us).toFixed(3), n: us.length, acc: xs[0].acc });
}
console.table(rows);
const accs = rows.filter((r) => r.variant !== 'floor').map((r) => r.acc);
console.error(`checksum spread (max-min)/max: ${((Math.max(...accs) - Math.min(...accs)) / Math.abs(Math.max(...accs))).toExponential(2)} ; VM-timer total ${totalVmSec.toFixed(1)} s vs wall ${wall.toFixed(1)} s (incl. page load, payload transfer)`);
if (o.out) fs.writeFileSync(o.out, JSON.stringify({ scene: o.scene, runs: runs.length, rows, raw: per }, null, 1));
