#!/usr/bin/env node
// Protocol throughput benchmark: how many frames/s can the cloud-variable transport + the Scratch project sustain for a
// stream of small diffs, for today's "one frame in flight" rule versus a K-slot ring buffer? The server side is synthetic
// (pre-computed diffs, zero production time, no Chromium) so the number is the PROTOCOL ceiling; the real loop adds the
// capture time on top (see docs/perf.md). Also checks that the final pixels equal a reference run (losslessness).
//
// usage: node tools/perf/ring-bench.mjs [--frames 120] [--reps 3] [--rows 30] [--variants base:1,ring:2,ring:3,ring:4]
//   variant syntax  name:window   e.g.  base:1 (today), base:2 (today's project, window 2: must LOSE frames, negative control),
//                   ring:K        (K-slot project, window K), ringx:K (K-slot project, window K+1: negative control)
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { startCloudServer } from '../../server/src/cloud.js';
import { diffToRuns, fullFrameRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';
import { blank, fillRect, makeScene } from '../e2e/harness.mjs';
import { BAR, cpuProbe, f1, here, joinFrames, launchBrowser, loadavg, mean, median, now, openPlayer, payloadStats, readStageRgb, readWsLog, sleep } from './lib.mjs';
import { buildVariant, ringVariant } from './variants.mjs';

const { values: opt } = parseArgs({
  options: {
    frames: { type: 'string', default: '120' },
    reps: { type: 'string', default: '3' },
    rows: { type: 'string', default: '30' },
    variants: { type: 'string', default: 'base:1,ring:2,ring:3,ring:4,base:2,ringx:2' },
    out: { type: 'string', default: path.join(here, 'results') },
  },
});
const W = 960;
const H = 672;
const N = Number(opt.frames);
const ROWS = Number(opt.rows);

// ---- the synthetic stream: a striped box that moves 7 px per frame; frame n = diff(raster n-1, raster n)
const STRIPES = [0xd04040, 0x40a040, 0x4060d0, 0xe0b000, 0x202020, 0x9040c0];
function rasterAt(base, n) {
  const b = Buffer.from(base);
  const x = 40 + ((n * 7) % 600);
  const y = 100 + ((n * 3) % 200);
  for (let s = 0; s < STRIPES.length; s++) fillRect(b, W, H, x + s * 20, y, 20, ROWS, STRIPES[s]);
  return b;
}
const base = makeScene(W, H);
const rasters = [rasterAt(base, 0)];
for (let n = 1; n <= N; n++) rasters.push(rasterAt(base, n));
const payloads = [encodeFrames({ W, H, runs: fullFrameRuns(rasters[0], W, H), clear: true })[0]];
for (let n = 1; n <= N; n++) payloads.push(encodeFrames({ W, H, runs: diffToRuns(rasters[n - 1], rasters[n], W, H) })[0]);
const avgRects = Math.round(payloads.slice(1).reduce((a, p) => a + payloadStats(p).rects, 0) / N);
console.log(`stream: ${N} diff frames of ~${avgRects} rects (${Math.round(payloads[1].length)} digits), scene ${W}x${H}; machine load ${loadavg().map((v) => v.toFixed(1)).join(' ')}, cpu probe ${cpuProbe().ms.toFixed(0)} ms`);

const sb3s = {};
const sb3For = (name, K) => {
  const key = `${name}:${K}`;
  if (!sb3s[key]) sb3s[key] = name === 'base' ? buildVariant() : buildVariant({ ring: ringVariant(K) });
  return sb3s[key];
};

async function runOnce(browser, spec) {
  const [name, wStr] = spec.split(':');
  const num = Number(wStr);
  const K = name === 'base' ? 1 : num;
  const win = name === 'ringx' ? num + 1 : num;
  const sb3 = sb3For(name === 'ringx' ? 'ring' : name, K);
  const t = { send: [], ack: [] }; // per stream frame index n (1-based)
  let seq = 0;
  let acked = 0;
  let nextN = 1;
  let streaming = false;
  let conn;
  let done;
  const finished = new Promise((r) => (done = r));
  let resyncs = 0;
  const seen = new Set();
  const sendFrame = (payload) => {
    seq++;
    conn.send([[`☁ f${K === 1 ? 0 : seq % K}`, payload], ['☁ seq', seq]]);
    return seq;
  };
  const pump = () => {
    while (streaming && nextN <= N && seq - acked < win) {
      const n = nextN++;
      const s = sendFrame(payloads[n]);
      t.send[n] = { t: now(), seq: s };
    }
  };
  const server = await startCloudServer({
    port: 0,
    onConnection: (c) => {
      conn = c;
      c.on('ready', () => c.send([['☁ f0', '0'], ['☁ seq', '0'], ['☁ ev', ''], ['☁ st', 'bench']]));
      c.on('set', (nm, value) => {
        if (nm !== '☁ ev') return;
        const tt = now();
        for (const m of String(value).matchAll(/(?:^|¦)(\d+),(\w+)(?:,([^¦]*))?/g)) {
          const id = Number(m[1]);
          if (seen.has(id)) continue;
          seen.add(id);
          if (m[2] === 'h' && seq === 0) sendFrame(payloads[0]);
          else if (m[2] === 'x') resyncs++;
          else if (m[2] === 'a') {
            const a = Number(m[3]);
            if (a > acked) {
              for (let q = acked + 1; q <= a; q++) {
                const n = q - 1; // stream frame index = seq - 1
                if (n >= 1 && t.send[n]) t.ack[n] = tt;
              }
              acked = a;
              if (!streaming && acked >= 1) {
                streaming = true;
              }
              pump();
              if (acked >= N + 1) done();
            }
          }
        }
      });
    },
  });
  const player = await openPlayer(browser, sb3, server.port);
  const to = setTimeout(() => done(), 150000);
  // wait for the first frame to be acked, then stream
  const t0 = Date.now();
  while (acked < 1 && Date.now() - t0 < 90000) await sleep(50);
  await sleep(800);
  await readWsLog(player.page);
  streaming = true;
  const raf0 = await player.page.evaluate(() => window.__raf);
  const tStart = now();
  pump();
  await finished;
  clearTimeout(to);
  const tEnd = now();
  const raf1 = await player.page.evaluate(() => window.__raf);
  const ws = await readWsLog(player.page);
  const outs = ws.filter((m) => m.d === 'o' && m.ack > 1);
  await sleep(600);
  const stage = await readStageRgb(player.canvas);
  const page = stage.data.subarray(BAR * W * 3);
  const expected = rasters[N];
  let sum = 0;
  let exact = 0;
  for (let i = 0; i < expected.length; i += 3) {
    const d = Math.abs(page[i] - expected[i]) + Math.abs(page[i + 1] - expected[i + 1]) + Math.abs(page[i + 2] - expected[i + 2]);
    sum += d;
    if (d === 0) exact++;
  }
  const lat = [];
  for (let n = 1; n <= N; n++) if (t.ack[n]) lat.push(t.ack[n] - t.send[n].t);
  const recv = new Map();
  for (const m of ws) if (m.d === 'i' && m.seq > 1 && !recv.has(m.seq)) recv.set(m.seq, m.t);
  const res = {
    spec, K, win,
    seconds: (tEnd - tStart) / 1000,
    fps: acked >= N + 1 ? N / ((tEnd - tStart) / 1000) : NaN,
    acked: acked - 1,
    rafHz: (raf1 - raf0) / ((tEnd - tStart) / 1000),
    recvToOut: median(ws.filter((m) => m.d === 'i' && m.seq > 1).map((m) => { const o = ws.find((q) => q.d === 'o' && q.ack >= m.seq); return o ? o.t - m.t : NaN; }).filter(Number.isFinite)),
    resyncs,
    ackMsgs: outs.length,
    framesPerAck: N / Math.max(1, outs.length),
    latMed: median(lat),
    mae: sum / expected.length,
    exactPct: (100 * exact) / (expected.length / 3),
    finalStage: Buffer.from(page),
  };
  await player.context.close();
  await server.close();
  return res;
}

const browser = await launchBrowser();
const specs = opt.variants.split(',');
const runs = {};
let reference = null;
for (let rep = 0; rep < Number(opt.reps); rep++) {
  for (const spec of specs) {
    console.error(`rep ${rep + 1} ${spec}`);
    const r = await runOnce(browser, spec);
    if (spec === specs[0] && rep === 0) reference = r.finalStage;
    r.sameAsReference = reference ? Buffer.compare(reference, r.finalStage) === 0 : null;
    delete r.finalStage;
    (runs[spec] ??= []).push(r);
    console.error('  ->', JSON.stringify({ fps: +r.fps.toFixed(1), resyncs: r.resyncs, exactPct: +r.exactPct.toFixed(3), same: r.sameAsReference }));
  }
}
console.log('\n| variant (window) | player rAF Hz | recv->ack-write ms | frames/s median [min..max] | frames per upstream ack msg | send->ack latency ms | resync events | final pixels = reference run | mean abs err vs server raster | exact px % |\n|---|---|---|---|---|---|---|---|---|---|');
for (const spec of specs) {
  const rs = runs[spec];
  const fps = rs.map((r) => r.fps).filter(Number.isFinite);
  const label = { base: 'today (1 slot, 1 in flight)', ring: 'ring', ringx: 'ring, window K+1 (negative control)' }[spec.split(':')[0]];
  const nm = spec.startsWith('base:') ? `today's project, window ${spec.split(':')[1]}${spec === 'base:1' ? '' : ' (negative control)'}` : `${label} K=${spec.split(':')[1]}, window ${rs[0].win}`;
  console.log(`| ${nm} | ${f1(median(rs.map((r) => r.rafHz)))} | ${f1(median(rs.map((r) => r.recvToOut)))} | ${f1(median(fps))} [${f1(Math.min(...fps))}..${f1(Math.max(...fps))}] | ${f1(mean(rs.map((r) => r.framesPerAck)))} | ${f1(median(rs.map((r) => r.latMed)))} | ${rs.map((r) => r.resyncs).join('/')} | ${rs.every((r) => r.sameAsReference) ? 'yes' : rs.map((r) => (r.sameAsReference ? 'y' : 'NO')).join('/')} | ${f1(median(rs.map((r) => r.mae)))} | ${median(rs.map((r) => r.exactPct)).toFixed(2)} |`);
}
fs.writeFileSync(path.join(opt.out, `ring-${Date.now()}.json`), JSON.stringify({ args: opt, avgRects, load: loadavg(), runs }, null, 1));
await browser.close();
process.exit(0);
