// Payload format prototypes for the decode benchmarks (NOT protocol changes; docs/protocol.md is the real format).
//   F0  current protocol: group rgb(8) h(4) n(5), rect x(4) y(4) w(4)                       12 digits / rect
//   F1  3-digit fields:   group header as F0, rect x(3) y(3) w(3)                           9 digits / rect (scene <= 999 px)
//   F3  palette stream, row-major, y and x implicit: header, np(5), np x rgb(8), then items
//         colour item  ci(4) w(3)   (ci >= 1 = palette index)                              7 digits / run
//         skip item    0000 n(6)    (n unchanged pixels, may span rows)                    10 digits
//       The decoder keeps a running pixel position; runs never cross a row.
//   F2 (not benchmarked, size only): rows inside colour groups: group rgb(8) nrows(4), row: y(3) m(3) m x (x(3) w(3))
import fs from 'node:fs';
import sharp from 'sharp';
import { diffToRuns, fullFrameRuns } from '../../../server/src/diff.js';
import { encodeFrames } from '../../../server/src/codec.js';

export const W = 960;
export const H = 672;
const pad = (v, n) => String(v).padStart(n, '0');

export async function loadRgb(file) {
  const { data } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data);
}

export function runsFor(prev, next) {
  return prev ? diffToRuns(prev, next, W, H) : fullFrameRuns(next, W, H);
}

const groupBy = (runs) => {
  const m = new Map();
  for (const r of runs) (m.get(r.rgb) ?? m.set(r.rgb, []).get(r.rgb)).push(r);
  return m;
};

export const encodeF0 = (runs, clear) => encodeFrames({ W, H, runs, clear, maxDigits: 50_000_000 })[0] ?? '';

export function encodeF1(runs, clear) {
  let s = `1${pad(W, 4)}${pad(H, 4)}${clear ? 1 : 0}`;
  for (const [rgb, rs] of groupBy(runs)) {
    s += pad(rgb, 8) + '0001' + pad(rs.length, 5);
    for (const r of rs) s += pad(r.x, 3) + pad(r.y, 3) + pad(r.w, 3);
  }
  return s;
}

/** Row-major runs -> palette stream. Runs must be sorted by (y, x); non-overlapping. */
export function encodeF3(runs, clear) {
  const sorted = [...runs].sort((a, b) => a.y - b.y || a.x - b.x);
  const pal = new Map();
  for (const r of sorted) if (!pal.has(r.rgb)) pal.set(r.rgb, pal.size + 1);
  let s = `1${pad(W, 4)}${pad(H, 4)}${clear ? 1 : 0}${pad(pal.size, 5)}`;
  for (const rgb of pal.keys()) s += pad(rgb, 8);
  let pos = 0;
  for (const r of sorted) {
    const p = r.y * W + r.x;
    if (p > pos) s += '0000' + pad(p - pos, 6);
    s += pad(pal.get(r.rgb), 4) + pad(r.w, 3);
    pos = p + r.w;
  }
  return s;
}

export function sizeF2(runs, clear) {
  let digits = 10;
  for (const [, rs] of groupBy(runs)) {
    const rows = new Map();
    for (const r of rs) rows.set(r.y, (rows.get(r.y) ?? 0) + 1);
    digits += 8 + 4 + rows.size * 6 + rs.length * 6;
  }
  return digits;
}

export function scenes(pagesDir = '/tmp/research-scratch-opt/pages') {
  return {
    hn: { next: `${pagesDir}/hn.png` },
    wiki: { next: `${pagesDir}/wiki.png` },
    example: { next: `${pagesDir}/example.png` },
    'hn-scroll100': { prev: `${pagesDir}/hn.png`, next: `${pagesDir}/hn-scroll100.png` },
    'wiki-scroll100': { prev: `${pagesDir}/wiki.png`, next: `${pagesDir}/wiki-scroll100.png` },
  };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  // size table
  const rows = [];
  const sc = scenes(process.argv[2]);
  // a small update: invert a 300x40 box on HN (about a counter / hover change)
  for (const [name, s] of Object.entries(sc)) {
    const next = await loadRgb(s.next);
    const prev = s.prev ? await loadRgb(s.prev) : null;
    const runs = runsFor(prev, next);
    rows.push({ name, runs: runs.length, colours: new Set(runs.map((r) => r.rgb)).size, w1: (100 * runs.filter((r) => r.w === 1).length / runs.length).toFixed(0) + '%', F0: encodeF0(runs, !prev).length, F1: encodeF1(runs, !prev).length, F2: sizeF2(runs), F3: encodeF3(runs, !prev).length });
  }
  {
    const base = await loadRgb(sc.hn.next);
    const next = new Uint8Array(base);
    for (let y = 200; y < 240; y++) for (let x = 300; x < 600; x++) for (let c = 0; c < 3; c++) next[(y * W + x) * 3 + c] = 255 - next[(y * W + x) * 3 + c];
    const runs = runsFor(base, next);
    rows.push({ name: 'hn-box-inverted', runs: runs.length, colours: new Set(runs.map((r) => r.rgb)).size, F0: encodeF0(runs, false).length, F1: encodeF1(runs, false).length, F2: sizeF2(runs), F3: encodeF3(runs, false).length });
  }
  console.table(rows);
}
