#!/usr/bin/env node
// permessage-deflate on REAL frames: bytes before/after and CPU ms per message, per page and per kind of frame (full / small diff / scroll diff).
// Frames come from tools/perf2/frames.mjs (HN, Wikipedia, local fixture) and are the exact WebSocket text messages CloudConnection.send writes.
// "fresh" = every message compressed on its own (server_no_context_takeover), "takeover" = one compressor per connection, messages in order
// (full, 3 small, 3 scroll), as ws does when context takeover is allowed.   usage: node tools/perf2/compress-bench.mjs [--refresh] [--reps 5]
import zlib from 'node:zlib';
import { captureFrames } from './frames.mjs';
import { f1, median } from './lib.mjs';

const reps = Number(process.argv.includes('--reps') ? process.argv[process.argv.indexOf('--reps') + 1] : 5);
const frames = await captureFrames({ refresh: process.argv.includes('--refresh') });
const LEVELS = [1, 3, 6];
const kb = (n) => (n / 1024).toFixed(n < 10240 ? 2 : 0);
const hr = () => Number(process.hrtime.bigint()) / 1e6;

const fresh = (buf, level) => zlib.deflateRawSync(buf, { level, finishFlush: zlib.constants.Z_SYNC_FLUSH }).length - 4;

async function takeover(bufs, level) {
  const d = zlib.createDeflateRaw({ level });
  let cur = [];
  d.on('data', (c) => cur.push(c));
  const sizes = [];
  for (const b of bufs) {
    cur = [];
    d.write(b);
    await new Promise((r) => d.flush(zlib.constants.Z_SYNC_FLUSH, r));
    sizes.push(cur.reduce((n, c) => n + c.length, 0) - 4);
  }
  d.close();
  return { sizes };
}

console.log('| page | frame | runs | raw KB | L1 fresh KB (x, ms) | L3 fresh KB (x, ms) | L6 fresh KB (x, ms) | L1 takeover KB (x) | L3 takeover KB (x) |\n|---|---|---|---|---|---|---|---|---|');
const agg = { raw: 0, l1: 0, l3: 0, l6: 0, t1: 0, t3: 0 };
const inflateMs = [];
for (const [page, msgs] of Object.entries(frames)) {
  const bufs = msgs.map((m) => Buffer.from(m.text, 'utf8'));
  // takeover needs sequential single-shot: do it for all levels
  const tk = { 1: await takeover(bufs, 1), 3: await takeover(bufs, 3) };
  // warm up
  for (const b of bufs.slice(0, 2)) fresh(b, 1);
  msgs.forEach((m, i) => {
    const b = bufs[i];
    const row = {};
    for (const l of LEVELS) {
      const ts = [];
      let size = 0;
      for (let r = 0; r < reps; r++) {
        const t0 = hr();
        size = fresh(b, l);
        ts.push(hr() - t0);
      }
      row[l] = { size, ms: median(ts) };
    }
    const comp = zlib.deflateRawSync(b, { level: 1 });
    const t0 = hr();
    for (let r = 0; r < reps; r++) zlib.inflateRawSync(comp);
    inflateMs.push((hr() - t0) / reps);
    const x = (s) => (b.length / s).toFixed(1);
    console.log(`| ${page} | ${m.kind} #${i} | ${m.runs} | ${kb(b.length)} | ${kb(row[1].size)} (${x(row[1].size)}x, ${f1(row[1].ms)}) | ${kb(row[3].size)} (${x(row[3].size)}x, ${f1(row[3].ms)}) | ${kb(row[6].size)} (${x(row[6].size)}x, ${f1(row[6].ms)}) | ${kb(tk[1].sizes[i])} (${x(tk[1].sizes[i])}x) | ${kb(tk[3].sizes[i])} (${x(tk[3].sizes[i])}x) |`);
    agg.raw += b.length; agg.l1 += row[1].size; agg.l3 += row[3].size; agg.l6 += row[6].size; agg.t1 += tk[1].sizes[i]; agg.t3 += tk[3].sizes[i];
  });
}
console.log(`\nall frames: raw ${kb(agg.raw)} KB; L1 fresh ${kb(agg.l1)} (${(agg.raw / agg.l1).toFixed(1)}x), L3 fresh ${kb(agg.l3)} (${(agg.raw / agg.l3).toFixed(1)}x), L6 fresh ${kb(agg.l6)} (${(agg.raw / agg.l6).toFixed(1)}x), L1 takeover ${kb(agg.t1)} (${(agg.raw / agg.t1).toFixed(1)}x), L3 takeover ${kb(agg.t3)} (${(agg.raw / agg.t3).toFixed(1)}x)`);
console.log(`client-side inflate (node, sync): median ${f1(median(inflateMs))} ms per message (browsers do this natively)`);
process.exit(0);
