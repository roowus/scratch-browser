#!/usr/bin/env node
// Effect of WebSocket compression on a throttled link, with the REAL cloud server (cloud.js) and tools/live/delayproxy.mjs between server and client.
// A ws client (permessage-deflate offered, like every browser) receives real captured frames (frames.mjs: full frame, small diffs, scroll diffs);
// we time "server send() called" -> "client has the whole message" and count the bytes that crossed the proxy.
//   node tools/perf2/netbench.mjs [--kbps 0,2000,500,150] [--latency 30] [--pages hackernews,wikipedia,fixture]
// kbps = the proxy's --down-kbps (KiB/s; 2000 ~ 16 Mbit/s, 500 ~ 4 Mbit/s, 150 ~ 1.2 Mbit/s). Note: the node ws client inflates in JS (a browser does it natively).
import WebSocket from 'ws';
import { startCloudServer } from '../../server/src/cloud.js';
import { startDelayProxy } from '../live/delayproxy.mjs';
import { captureFrames } from './frames.mjs';
import { f0, f1, median, now, sleep } from './lib.mjs';

const arg = (n, d) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : d);
const kbpsList = arg('kbps', '0,2000,500,150').split(',').map(Number);
const latency = Number(arg('latency', 30));
const pageList = arg('pages', 'hackernews,wikipedia,fixture').split(',');
const reps = Number(arg('reps', 3));
const frames = await captureFrames();
const CONFIGS = {
  off: false,
  'default (L1, 1 KB window, fresh)': true,
  'L1, 32 KB window, fresh': { serverMaxWindowBits: 15 },
  'L1, 1 KB window, takeover': { serverNoContextTakeover: false },
  'L3, 1 KB window, fresh': { zlibDeflateOptions: { level: 3 } },
  'L6, 1 KB window, fresh': { zlibDeflateOptions: { level: 6 } },
};

/** Replay one page's messages through server -> proxy -> client; returns per-kind arrays of ms and the wire bytes. */
async function replay(cfg, kbps, msgs) {
  let sendConn;
  let ready;
  const connected = new Promise((r) => (ready = r));
  const srv = await startCloudServer({ port: 0, perMessageDeflate: cfg, onConnection: (c) => ((sendConn = c), ready()) });
  const proxy = await startDelayProxy({ targetPort: srv.port, latencyMs: latency, downKBps: kbps });
  const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}`, { perMessageDeflate: true });
  let got = null;
  ws.on('message', (d) => got?.(d));
  await new Promise((r) => ws.once('open', r));
  await connected;
  const out = { full: [], small: [], scroll: [] };
  const base = proxy.stats.downBytes;
  const bytesBy = { full: 0, small: 0, scroll: 0 };
  for (const m of msgs) {
    const b0 = proxy.stats.downBytes;
    const t0 = now();
    const done = new Promise((r) => (got = r));
    // send the exact text: bypass CloudConnection.send's formatting (messages are already formatted)
    sendConn.ws.send(m.text);
    await done;
    out[m.kind].push(now() - t0);
    bytesBy[m.kind] += proxy.stats.downBytes - b0;
  }
  const total = proxy.stats.downBytes - base;
  ws.close();
  await sleep(50);
  await proxy.close();
  await srv.close();
  return { out, total, bytesBy };
}

for (const page of pageList) {
  const msgs = frames[page];
  if (!msgs) continue;
  const raw = msgs.reduce((n, m) => n + Buffer.byteLength(m.text), 0);
  console.log(`\n### ${page}: ${msgs.length} messages, ${(raw / 1024).toFixed(0)} KB uncompressed (first message ${(Buffer.byteLength(msgs[0].text) / 1024).toFixed(0)} KB)`);
  console.log('| link | config | wire KB (all) | full frame ms | small diff ms | scroll diff ms |\n|---|---|---|---|---|---|');
  for (const kbps of kbpsList) {
    for (const [name, cfg] of Object.entries(CONFIGS)) {
      const runs = [];
      for (let r = 0; r < reps; r++) runs.push(await replay(cfg, kbps, msgs));
      const med = (k) => median(runs.flatMap((x) => x.out[k]));
      console.log(`| ${kbps ? `${kbps} KB/s` : 'unlimited'} +${latency} ms | ${name} | ${f0(median(runs.map((x) => x.total)) / 1024)} | ${f0(med('full'))} | ${f0(med('small'))} | ${f0(med('scroll'))} |`);
    }
  }
}
process.exit(0);
