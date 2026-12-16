#!/usr/bin/env node
// End-to-end sustained-update benchmark of server-loop variants (see fastlive.mjs) against the real project and player.
// Page: tools/perf/fixtures/counter.html changing every --tick ms. Measures acked frames/s and change->visible latency.
// usage: node tools/perf/loop-bench.mjs [--seconds 12] [--reps 3] [--tick 50] [--configs name,name]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { startCloudServer } from '../../server/src/cloud.js';
import { closeBrowser, getBrowser } from '../../server/src/session.js';
import { FastLive } from './fastlive.mjs';
import { cpuProbe, f1, here, launchBrowser, loadavg, median, newRec, now, openPlayer, pct, sleep, startFixtures } from './lib.mjs';
import { buildVariant, ringVariant } from './variants.mjs';

const { values: opt } = parseArgs({
  options: {
    seconds: { type: 'string', default: '12' },
    reps: { type: 'string', default: '3' },
    tick: { type: 'string', default: '50' },
    configs: { type: 'string', default: 'all' },
    out: { type: 'string', default: path.join(here, 'results') },
  },
});
const CONFIGS = {
  'A today (poll 250, serial, pw png, K=1)': { K: 1, dirty: 'poll', capture: 'pw', pipeline: false },
  'B push dirty': { K: 1, dirty: 'push', capture: 'pw', pipeline: false },
  'C B + CDP png optimizeForSpeed': { K: 1, dirty: 'push', capture: 'cdp', pipeline: false },
  'D C + pipelined capture': { K: 1, dirty: 'push', capture: 'cdp', pipeline: true },
  'E D + ring K=2': { K: 2, dirty: 'push', capture: 'cdp', pipeline: true },
  'F D + ring K=3': { K: 3, dirty: 'push', capture: 'cdp', pipeline: true },
};
const names = opt.configs === 'all' ? Object.keys(CONFIGS) : opt.configs.split(',').map((k) => Object.keys(CONFIGS).find((n) => n.startsWith(k)));
const fx = await startFixtures();
await getBrowser();
const browser = await launchBrowser();
const sb3s = {};
const sb3For = (K) => (sb3s[K] ??= K === 1 ? buildVariant() : buildVariant({ ring: ringVariant(K) }));
console.log(`machine: load ${loadavg().map((v) => v.toFixed(1)).join(' ')}, cpu probe ${cpuProbe().ms.toFixed(0)} ms; page ticks every ${opt.tick} ms (${(1000 / Number(opt.tick)).toFixed(0)} changes/s)`);

async function runOne(name) {
  const cfg = CONFIGS[name];
  const rec = newRec();
  let live;
  const server = await startCloudServer({ port: 0, onConnection: (c) => (live = new FastLive(c, { startUrl: fx.url(`/counter.html?ms=${opt.tick}`), rec, ...cfg })) });
  const player = await openPlayer(browser, sb3For(cfg.K), server.port);
  const t0 = Date.now();
  while (!(live?.session?.page && live.acked >= 1) && Date.now() - t0 < 120000) {
    await sleep(100);
    if (process.env.FLDBG && (Date.now() - t0) % 2000 < 100) console.error('  dbg', live && { seq: live.seq, acked: live.acked, q: live.queue.length, prep: !!live.prepared, cap: live.capturing, need: live.needCapture, started: live.started });
  }
  await sleep(1500);
  const f0 = live.frameLog.length;
  const page = live.session.page;
  await page.evaluate(() => (window.__ticks.length = 0));
  const a0 = live.acked;
  const T0 = now();
  await sleep(Number(opt.seconds) * 1000);
  const T1 = now();
  const ticks = await page.evaluate(() => window.__ticks.slice());
  const frames = live.frameLog.slice(f0).filter((f) => f.tAck && f.tSend >= T0 && f.tSend <= T1);
  const lat = [];
  const used = new Set();
  for (const t of ticks) {
    const f = live.frameLog.find((q) => q.tAck && rec.caps[q.capIdx]?.t0 > t);
    if (f) {
      lat.push(f.tAck - t);
      used.add(f.seq);
    }
  }
  const res = {
    name,
    fps: frames.length / ((T1 - T0) / 1000),
    rects: median(frames.map((f) => f.rects)),
    sendAck: median(frames.map((f) => f.tAck - f.tSend)),
    latMed: median(lat),
    latP95: pct(lat, 95),
    coverage: used.size / Math.max(1, ticks.length),
    capMed: median(rec.caps.slice(-40).map((c) => c.t2 - c.t0)),
  };
  live.close();
  await player.context.close();
  await server.close();
  return res;
}

const all = {};
for (let r = 0; r < Number(opt.reps); r++) {
  for (const n of names) {
    console.error(`rep ${r + 1}: ${n}`);
    const x = await runOne(n);
    (all[n] ??= []).push(x);
    console.error('   ', JSON.stringify({ fps: +x.fps.toFixed(1), lat: +x.latMed.toFixed(0) }));
  }
}
console.log('\n| config | acked frames/s median [best] | updates covered % | change -> visible ms median [best rep] | p95 | send->ack ms | capture ms (png+decode) | rects/frame |\n|---|---|---|---|---|---|---|---|');
for (const n of names) {
  const rs = all[n];
  console.log(`| ${n} | ${f1(median(rs.map((x) => x.fps)))} [${f1(Math.max(...rs.map((x) => x.fps)))}] | ${f1(100 * median(rs.map((x) => x.coverage)))} | ${f1(median(rs.map((x) => x.latMed)))} [${f1(Math.min(...rs.map((x) => x.latMed)))}] | ${f1(median(rs.map((x) => x.latP95)))} | ${f1(median(rs.map((x) => x.sendAck)))} | ${f1(median(rs.map((x) => x.capMed)))} | ${f1(median(rs.map((x) => x.rects)))} |`);
}
fs.writeFileSync(path.join(opt.out, `loop-${Date.now()}.json`), JSON.stringify({ args: opt, load: loadavg(), all }, null, 1));
await browser.close();
await closeBrowser();
process.exit(0);
