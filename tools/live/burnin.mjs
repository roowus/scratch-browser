#!/usr/bin/env node
// Burn-in experiment. Does drawing page B on top of page A leave traces of A, compared with drawing B on a fresh stage?
// For each (display size, pen mode) configuration:
//   fresh : session starts directly on page B                          -> canvas FRESH
//   after : session starts on page A, then navigates to page B         -> canvas AFTER
// burn-in = difference between AFTER and FRESH over the page area (same display size, same pixels in principle).
//
// usage: node tools/live/burnin.mjs [--a https://news.ycombinator.com] [--b https://example.com]
//          [--configs 960x720:hq,1137x853:hq,1137x853:nohq,1920x1440:hq] [--out /tmp/burnin]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { startCloudServer } from '../../server/src/cloud.js';
import { LiveSession } from '../../server/src/live.js';
import { closeBrowser } from '../../server/src/session.js';
import { buildBrowserProject, projectDir } from '../e2e/sb3.mjs';
import { launchBrowser, openPlayer, readStage, sleep } from '../e2e/harness.mjs';
import { makeComparison } from '../demo/compare.mjs';

const { values: opt } = parseArgs({
  options: {
    a: { type: 'string', default: 'https://news.ycombinator.com' },
    b: { type: 'string', default: 'https://example.com' },
    configs: { type: 'string', default: '960x720:hq,1137x853:hq,1137x853:nohq,1920x1440:hq' },
    out: { type: 'string', default: '/tmp/burnin' },
    settle: { type: 'string', default: '4000' },
  },
});
fs.mkdirSync(opt.out, { recursive: true });
const sleepMs = sleep;
const BAR = 48;

function buildProject(hq) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'burnin-proj-'));
  fs.cpSync(projectDir, tmp, { recursive: true, filter: (s) => !s.endsWith('.sb3') });
  const toml = path.join(tmp, 'goboscript.toml');
  fs.writeFileSync(toml, fs.readFileSync(toml, 'utf8').replace(/high_quality_pen\s*=.*/, `high_quality_pen = ${hq}`));
  return buildBrowserProject({ projectDirOverride: tmp });
}

async function run(browser, sb3, dispW, dispH, startUrl, thenUrl) {
  let live;
  const server = await startCloudServer({ port: 0, onConnection: (c) => (live = new LiveSession(c, { startUrl })) });
  const { context, canvas } = await openPlayer(browser, sb3, server.port, { stageW: dispW, stageH: dispH });
  const settled = async () => {
    let last = -1;
    let quiet = Date.now();
    const deadline = Date.now() + 150000;
    while (Date.now() < deadline) {
      await sleepMs(250);
      const f = live?.stats.frames ?? 0;
      if (f !== last || live?.inFlight || live?.queue.length) {
        last = f;
        quiet = Date.now();
      } else if (f > 0 && Date.now() - quiet > Number(opt.settle)) return;
    }
  };
  await settled();
  if (thenUrl) {
    await live.session.navigate(thenUrl);
    await sleepMs(1500);
    await settled();
  }
  await sleepMs(1000);
  const stage = await readStage(canvas);
  await context.close();
  live.close();
  await server.close();
  return stage;
}

/** Scan-line amplitude: in a flat strip of page background, how much does each row deviate from the average of its
 *  neighbours? 0 = perfectly smooth; CRT-like stripes show up as a positive number (levels out of 255). */
function scanlines(stage, dispW, dispH) {
  const y0 = Math.round(BAR * (dispH / 720)) + 12;
  const y1 = Math.min(dispH - 4, y0 + Math.round(300 * (dispH / 720)));
  const x0 = 4;
  const x1 = Math.round(90 * (dispW / 960));
  const rowMean = (y) => {
    let sum = 0;
    for (let x = x0; x < x1; x++) for (let c = 0; c < 3; c++) sum += stage.data[(y * dispW + x) * 3 + c];
    return sum / ((x1 - x0) * 3);
  };
  let dev = 0;
  let n = 0;
  let prev = rowMean(y0);
  let cur = rowMean(y0 + 1);
  for (let y = y0 + 1; y < y1; y++) {
    const next = rowMean(y + 1);
    dev += Math.abs(cur - (prev + next) / 2);
    n++;
    prev = cur;
    cur = next;
  }
  return dev / n;
}

const browser = await launchBrowser();
const rows = [];
for (const cfg of opt.configs.split(',')) {
  const [size, pen] = cfg.split(':');
  const [dw, dh] = size.split('x').map(Number);
  const sb3 = buildProject(pen === 'hq');
  console.log(`== ${cfg}: display ${dw}x${dh} = ${(dw / 960).toFixed(3)}x, ${pen === 'hq' ? 'high quality pen' : 'normal pen'}`);
  const fresh = await run(browser, sb3, dw, dh, opt.b, null);
  const after = await run(browser, sb3, dw, dh, opt.a, opt.b);
  const y0 = Math.round(BAR * (dh / 720));
  let sum = 0;
  let bad = 0;
  const n = (dh - y0) * dw;
  for (let y = y0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const p = (y * dw + x) * 3;
      let m = 0;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(fresh.data[p + c] - after.data[p + c]);
        sum += d;
        if (d > m) m = d;
      }
      if (m > 8) bad++;
    }
  }
  const prefix = path.join(opt.out, cfg.replace(/:/g, '_'));
  const png = (s) => sharp(s.data, { raw: { width: s.W, height: s.H, channels: 3 } }).png().toBuffer();
  const stats = await makeComparison(await png(fresh), await png(after), prefix);
  rows.push({ config: cfg, scale: +(dw / 960).toFixed(3), scanlines: +scanlines(fresh, dw, dh).toFixed(3), burnInMeanErr: +(sum / (n * 3)).toFixed(3), pixelsOff_gt8_pct: +((100 * bad) / n).toFixed(2) });
  console.log('   ', rows[rows.length - 1]);
}
console.table(rows);
console.log(`images: ${opt.out}/<config>-compare.png (fresh | after), -heatmap.png, -zoom.png`);
await browser.close();
await closeBrowser();
process.exit(0);
