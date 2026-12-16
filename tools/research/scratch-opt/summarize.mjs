#!/usr/bin/env node
// Summarise results/<file>.json from run.mjs: per variant us/rect (min, p25) and the median of PAIRED per-round ratios against a baseline
// (both variants of a round ran within about a second of each other, so the ratio cancels most of the machine load).
// usage: node summarize.mjs results/stub-hn.json [baseline=cur] [reps=3]
import fs from 'node:fs';
const [file, base = 'cur', repsArg = '3'] = process.argv.slice(2);
const d = JSON.parse(fs.readFileSync(file, 'utf8'));
const reps = +repsArg;
const raw = d.raw;
const n = d.runs;
const rows = [];
const b = raw[base]; // run.mjs already dropped round 1 (JIT warm-up)
for (const [name, xs0] of Object.entries(raw)) {
  const xs = xs0;
  const us = xs.map((x) => (x.sec * 1e6) / reps / n).sort((p, q) => p - q);
  const ratios = xs.map((x, i) => x.sec / b[i].sec).sort((p, q) => p - q);
  rows.push({ variant: name, min: +us[0].toFixed(3), p25: +us[Math.floor(us.length / 4)].toFixed(3), ['paired ratio vs ' + base]: +ratios[Math.floor(ratios.length / 2)].toFixed(2) });
}
console.log(`${file}: ${n} rects, ${b.length} rounds`);
console.table(rows);
