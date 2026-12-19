// Does the REAL TurboWarp player accept a single cloud-variable payload far above the old
// 1,000,000-digit budget, draw it, and ack it? (docs/high-motion.md, "payload budget".)
//   node tools/high-motion/payload-acceptance.mjs [--digits 3000000] [--runs 200000]
// Sends ONE WebSocket message: a full frame (clear) of `--digits` digits at 960x672, then reads
// the stage and compares it with the rasterised payload, and reports hello -> ack time.
import path from 'node:path';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { launchBrowser, openPlayer, readStage, sleep, crop, diffStats } from '../e2e/harness.mjs';
import { fullFrameRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';
import { decodeFrame, applyFrame, rasterise } from '../../server/src/refdecode.js';

const { values: opt } = parseArgs({ options: { digits: { type: 'string', default: '3000000' }, runs: { type: 'string', default: '200000' } } });
const TARGET = Number(opt.digits);
const RUNS = Number(opt.runs);
const W = 960, H = 672, BAR = 48;

// A text-like scene with enough colour variety to hit the digit target in ONE payload.
function scene() {
  let a = 999;
  const rnd = () => (a = (a * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const b = new Uint8Array(W * H * 3);
  let runs = 0;
  for (let y = 0; y < H; y++) {
    let x = 0;
    while (x < W) {
      const len = Math.min(W - x, 1 + ((rnd() * 3) | 0));
      const r = (rnd() * 256) | 0, g = (rnd() * 256) | 0, bl = (rnd() * 256) | 0;
      for (let k = 0; k < len; k++, x++) b.set([r, g, bl], (y * W + x) * 3);
      runs++;
    }
  }
  return { b, runs };
}

let s = scene();
console.log(`scene: ${s.runs} runs`);
let payloads = encodeFrames({ W, H, runs: fullFrameRuns(s.b, W, H), clear: true, maxDigits: 20_000_000 });
console.log(`full frame at 1 rect/run: ${payloads.reduce((n, p) => n + p.length, 0)} digits, ${payloads.length} payload(s)`);
// scale colour variety / run length until one payload is about TARGET digits
// (the scene above is already dense; if it overshoots, thin the palette by re-rolling)
if (payloads[0].length < TARGET * 0.9) {
  // widen runs slightly to grow nothing... instead re-roll with longer runs until close
  let best = payloads[0];
  for (let i = 0; i < 40 && Math.abs(best.length - TARGET) > TARGET * 0.1; i++) {
    s = scene();
    payloads = encodeFrames({ W, H, runs: fullFrameRuns(s.b, W, H), clear: true, maxDigits: 20_000_000 });
    if (Math.abs(payloads[0].length - TARGET) < Math.abs(best.length - TARGET)) best = payloads[0];
  }
}
const payload = payloads.length === 1 ? payloads[0] : payloads.sort((a, b) => Math.abs(a.length - TARGET) - Math.abs(b.length - TARGET))[0];
console.log(`sending ONE payload of ${payload.length} digits (target ${TARGET})`);
const want = applyFrame(decodeFrame(payload), null);

const sb3 = buildBrowserProject({ out: path.join(os.tmpdir(), 'hm-payload.sb3') });
const browser = await launchBrowser();
const cloud = await (async () => {
  const { startCloudServer } = await import('../../server/src/cloud.js');
  return startCloudServer({ port: 0, onConnection: onConn });
})();
let conn = null;
let hello = null;
let acked = 0;
function onConn(c) {
  conn = c;
  c.on('ready', () => c.send([['☁ f0', '0'], ['☁ seq', '0'], ['☁ ev', ''], ['☁ st', '0']]));
  c.on('set', (name, value) => {
    if (name !== '☁ ev') return;
    for (const raw of value.split('¦')) {
      const parts = raw.split(',');
      if (parts[1] === 'h') hello = { W: Number(parts[2]), H: Number(parts[3]), K: Number(parts[4] ?? 1) };
      if (parts[1] === 'a') acked = Math.max(acked, Number(parts[2]));
    }
  });
}
const player = await openPlayer(browser, sb3, cloud.port);
const t0 = Date.now();
while (!hello && Date.now() - t0 < 30000) await sleep(50);
if (!hello) throw new Error('no hello in 30 s');
console.log(`hello after ${Date.now() - t0} ms:`, hello);
await sleep(200);
// the project counts from 0: send seq=0 first (as LiveSession.#seqRestart does for ring projects)
conn.send([['☁ seq', '0']]);
await sleep(100);
const seq = 1;
const t1 = Date.now();
conn.send([[`☁ f${hello.K > 1 ? seq % hello.K : 0}`, payload], ['☁ seq', String(seq)]]);
console.log(`write of ${payload.length} digits took ${Date.now() - t1} ms`);
while (acked < seq && Date.now() - t1 < 60000) await sleep(25);
const ackMs = Date.now() - t1;
console.log(acked >= seq ? `ACKED after ${ackMs} ms (project drew ${payload.length} digits)` : `NO ACK in 60 s`);
const stage = await readStage(player.canvas);
const got = crop(stage.data, stage.W, BAR, stage.H - BAR);
const stats = diffStats(got, Buffer.from(want));
console.log('stage vs payload raster:', JSON.stringify(stats));
console.log(acked >= seq && stats.mae <= 3 ? 'ACCEPTED' : 'REJECTED OR WRONG');
await player.context.close();
await browser.close();
await cloud.close();
process.exit(acked >= seq && stats.mae <= 3 ? 0 : 1);
