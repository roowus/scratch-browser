#!/usr/bin/env node
// The REAL TurboWarp player + the real Scratch project against the REAL server (cloud.js + LiveSession + headless Chromium), with WebSocket
// compression off / on and push capture off / on. Passes when the player connects, draws, and the stage matches what the server believes it sent.
//   node tools/perf2/e2e-deflate.mjs [--url <page>] [--configs off,deflate,screencast,both]       (needs internet: turbowarp.org)
// Prints: negotiated extension, bytes the server wrote to the socket, frames, settle time, and the error between the player's stage and the
// server's picture (mean abs error per channel, page area; the pen's own error is about 0.3, docs/calibration.md).
import { startCloudServer } from '../../server/src/cloud.js';
import { LiveSession } from '../../server/src/live.js';
import { closeBrowser } from '../../server/src/session.js';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { crop, diffStats, launchBrowser, openPlayer, readStage, sleep } from '../e2e/harness.mjs';
import { startFixtures } from './lib.mjs';

const arg = (n, d) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : d);
const configs = arg('configs', 'off,deflate,screencast,both').split(',');
const CFG = { off: {}, deflate: { deflate: true }, screencast: { screencast: true }, both: { deflate: true, screencast: true } };
const fx = await startFixtures();
const startUrl = arg('url', `http://127.0.0.1:${fx.port}/pf/long.html`);
const sb3 = buildBrowserProject();
const browser = await launchBrowser();
const BAR = 48;
let failed = 0;

console.log(`page: ${startUrl}\n| config | ws extension | server wrote KB | frames | settled after s | stage vs server MAE | bad px % | page errors |\n|---|---|---|---|---|---|---|---|`);
for (const name of configs) {
  const cfg = CFG[name];
  let live;
  let conn;
  const server = await startCloudServer({
    port: 0,
    perMessageDeflate: !!cfg.deflate,
    onConnection: (c) => {
      conn = c;
      live = new LiveSession(c, { startUrl, sessionOptions: { allowPrivateNetworks: true, screencast: !!cfg.screencast } });
    },
  });
  const t0 = Date.now();
  const { context, canvas, errors } = await openPlayer(browser, sb3, server.port);
  // settled: frames were sent, nothing in flight or queued, and quiet for 2.5 s
  let last = -1, quiet = Date.now();
  while (Date.now() - t0 < 90_000) {
    await sleep(250);
    const f = live?.stats.frames ?? 0;
    if (f !== last || live?.inFlight || live?.queue.length) (last = f, (quiet = Date.now()));
    else if (f > 0 && Date.now() - quiet > 2500) break;
  }
  const settled = (quiet - t0) / 1000;
  const stage = await readStage(canvas);
  const mine = live.sent;
  const area = crop(stage.data, stage.W, BAR, stage.H - BAR);
  const st = mine && area.length === mine.length ? diffStats(area, mine) : { mae: NaN, badPct: NaN };
  const ext = conn.ws.extensions || '(none)';
  const wrote = conn.ws._socket.bytesWritten / 1024;
  const real = errors.filter((e) => !/interest-cohort|GL Driver|Failed to load resource/.test(e));
  const ok = live.stats.frames > 0 && st.mae < 3 && (!cfg.deflate || ext.includes('permessage-deflate'));
  if (!ok) failed++;
  console.log(`| ${name} | ${ext} | ${wrote.toFixed(0)} | ${live.stats.frames} | ${settled.toFixed(1)} | ${st.mae.toFixed(2)} | ${st.badPct.toFixed(2)} | ${real.length} ${ok ? '' : 'FAIL'} |`);
  await context.close();
  live.close();
  await server.close();
}
fx.close();
await browser.close();
await closeBrowser();
process.exit(failed ? 1 : 0);
