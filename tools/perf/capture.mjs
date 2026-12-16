#!/usr/bin/env node
// Screenshot alternatives: cost, losslessness, and how lossy noise inflates diffs. Also Page.startScreencast.
//
// usage: node tools/perf/capture.mjs [--reps 12] [--real]     (--real also loads example.com / HN / Wikipedia)
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { diffToRuns, fullFrameRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';
import { cpuProbe, f1, here, loadavg, median, now, pct, sleep, startFixtures } from './lib.mjs';

const { values: opt } = parseArgs({ options: { reps: { type: 'string', default: '12' }, real: { type: 'boolean', default: false }, out: { type: 'string', default: path.join(here, 'results') } } });
const REPS = Number(opt.reps);
const W = 960;
const H = 672;
const fx = await startFixtures();
const browser = await chromium.launch({ headless: true });
const probe = cpuProbe().ms;
console.log(`machine: load ${loadavg().map((v) => v.toFixed(1)).join(' ')}, cpu probe ${probe.toFixed(0)} ms`);

const decode = async (buf) => {
  const { data, info } = await sharp(buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { rgb: new Uint8Array(data.buffer, data.byteOffset, data.length), W: info.width, H: info.height };
};
const mae = (a, b) => {
  let s = 0;
  let exact = 0;
  for (let i = 0; i < a.length; i += 3) {
    const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    s += d;
    if (d === 0) exact++;
  }
  return { mae: s / a.length, exactPct: (100 * exact) / (a.length / 3) };
};

const METHODS = {
  'playwright png (current)': async (page) => ({ buf: await page.screenshot({ type: 'png', timeout: 5000, animations: 'allow', caret: 'hide' }), cdp: false }),
  'playwright png, no font wait/anim opts': async (page) => ({ buf: await page.screenshot({ type: 'png', timeout: 5000 }), cdp: false }),
  'CDP png': (page, cdp) => cdpShot(cdp, { format: 'png' }),
  'CDP png optimizeForSpeed': (page, cdp) => cdpShot(cdp, { format: 'png', optimizeForSpeed: true }),
  'CDP jpeg q100': (page, cdp) => cdpShot(cdp, { format: 'jpeg', quality: 100 }),
  'CDP jpeg q90': (page, cdp) => cdpShot(cdp, { format: 'jpeg', quality: 90 }),
  'CDP webp q100': (page, cdp) => cdpShot(cdp, { format: 'webp', quality: 100 }),
};
async function cdpShot(cdp, params) {
  const r = await cdp.send('Page.captureScreenshot', { ...params, captureBeyondViewport: false, fromSurface: true });
  return { buf: Buffer.from(r.data, 'base64'), cdp: true };
}

const pages = [['local long text', fx.url('/long.html')], ['local counter', fx.url('/counter.html?ms=1000000')], ['local flat', fx.url('/flat.html')]];
if (opt.real) pages.push(['example.com', 'https://example.com'], ['news.ycombinator.com', 'https://news.ycombinator.com'], ['wikipedia Scratch', 'https://en.wikipedia.org/wiki/Scratch_(programming_language)']);

const results = { probe, loadavg: loadavg(), pages: {} };
console.log('\n## capture methods: ms per capture (median [min] over ' + REPS + ' interleaved reps), bytes, decode ms, exactness vs playwright png\n');
console.log('| page | method | capture ms med / p25 / min | decode ms med / min | total p25 | bytes | exact px % | mean abs err |\n|---|---|---|---|---|---|---|---|');
for (const [pname, url] of pages) {
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'load', timeout: 60000 }).catch((e) => console.log('load problem', pname, e.message.split('\n')[0]));
  await sleep(2000);
  const cdp = await context.newCDPSession(page);
  const names = Object.keys(METHODS);
  const stat = Object.fromEntries(names.map((n) => [n, { cap: [], dec: [], bytes: 0 }]));
  let ref = null;
  for (let r = 0; r < REPS + 1; r++) {
    for (const n of names) {
      const t0 = now();
      const { buf } = await METHODS[n](page, cdp);
      const t1 = now();
      const d = await decode(buf);
      const t2 = now();
      if (r === 0) {
        if (n.startsWith('playwright png (')) ref = d.rgb;
        stat[n].bytes = buf.length;
        stat[n].cmp = d.W === W && d.H === H ? null : `size ${d.W}x${d.H}`;
        stat[n].d = d.rgb;
        continue; // first round is a warm-up
      }
      stat[n].cap.push(t1 - t0);
      stat[n].dec.push(t2 - t1);
    }
  }
  results.pages[pname] = {};
  for (const n of names) {
    const s = stat[n];
    const q = s.cmp ?? (() => { const m = mae(ref, s.d); return `${m.exactPct.toFixed(2)} | ${m.mae.toFixed(3)}`; })();
    const cap = median(s.cap);
    const dec = median(s.dec);
    console.log(`| ${pname} | ${n} | ${f1(cap)} / ${f1(pct(s.cap, 25))} / ${f1(Math.min(...s.cap))} | ${f1(dec)} / ${f1(Math.min(...s.dec))} | ${f1(pct(s.cap, 25) + pct(s.dec, 25))} | ${s.bytes} | ${q} |`);
    results.pages[pname][n] = { cap, capP25: pct(s.cap, 25), capMin: Math.min(...s.cap), dec, decMin: Math.min(...s.dec), bytes: s.bytes };
  }
  delete stat.d;
  await context.close();
}

// ------------------------------------------------------------------------------------------ lossy noise in diffs
console.log('\n## do lossy formats inflate diffs? counter 1234 -> 1235 and a 80x80 square colour change (the true change is small)\n');
console.log('| method | runs in diff | digits | rect pixels differing | mean abs err vs lossless (state B) | pixels with any error |\n|---|---|---|---|---|---|');
{
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.goto(fx.url('/counter.html?ms=1000000'));
  await sleep(500);
  const cdp = await context.newCDPSession(page);
  const setState = (n, c) => page.evaluate(([n, c]) => { document.getElementById('n').textContent = n; document.getElementById('b').style.background = c; }, [n, c]);
  const shot = async (n, fmt) => decode((await cdpShot(cdp, fmt)).buf).then((d) => d.rgb);
  const fmts = { 'png (lossless)': { format: 'png' }, 'jpeg q100': { format: 'jpeg', quality: 100 }, 'jpeg q90': { format: 'jpeg', quality: 90 }, 'webp q100': { format: 'webp', quality: 100 } };
  const out = {};
  await setState(1234, '#2980b9');
  const A = {};
  for (const [k, f] of Object.entries(fmts)) A[k] = await shot(0, f);
  await setState(1235, '#e67e22');
  const B = {};
  for (const [k, f] of Object.entries(fmts)) B[k] = await shot(0, f);
  const trueRuns = diffToRuns(A['png (lossless)'], B['png (lossless)'], W, H);
  for (const k of Object.keys(fmts)) {
    const runs = diffToRuns(A[k], B[k], W, H);
    const digits = encodeFrames({ W, H, runs }).reduce((a, p) => a + p.length, 0);
    const m = mae(B['png (lossless)'], B[k]);
    let pxDiff = 0;
    for (const r of runs) pxDiff += r.w;
    console.log(`| ${k} | ${runs.length} (true ${trueRuns.length}) | ${digits} | ${pxDiff} | ${m.mae.toFixed(3)} | ${(100 - m.exactPct).toFixed(2)} % |`);
    out[k] = { runs: runs.length, digits, pxDiff, mae: m.mae };
  }
  results.noise = out;
  await context.close();
}

// ------------------------------------------------------------------------------------------ screencast
console.log('\n## Page.startScreencast (counter page changing every 100 ms), format png vs jpeg\n');
console.log('| format | frames/s delivered | frame bytes (median) | tick -> frame arrival ms median [p95] | exact vs captureScreenshot png |\n|---|---|---|---|---|');
for (const [fmt, q] of [['png', undefined], ['jpeg', 100]]) {
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.goto(fx.url('/counter.html?ms=100'));
  await sleep(500);
  const cdp = await context.newCDPSession(page);
  const frames = [];
  cdp.on('Page.screencastFrame', async (ev) => {
    frames.push({ t: now(), bytes: ev.data.length * 0.75, data: ev.data, meta: ev.metadata });
    cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
  });
  await page.evaluate(() => (window.__ticks.length = 0));
  await cdp.send('Page.startScreencast', { format: fmt, quality: q, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
  const t0 = now();
  await sleep(6000);
  await cdp.send('Page.stopScreencast');
  const dt = (now() - t0) / 1000;
  const ticks = await page.evaluate(() => window.__ticks.slice());
  const sizes = frames.map((x) => x.bytes);
  const nFrames = frames.length;
  const lat = [];
  for (const t of ticks) {
    const f = frames.find((x) => x.t > t);
    if (f) lat.push(f.t - t);
  }
  // compare the last frame with a lossless capture of the same state (page is still changing, so freeze it first)
  await page.evaluate(() => { for (let i = 0; i < 100000; i++) clearInterval(i); });
  frames.length = 0;
  await cdp.send('Page.startScreencast', { format: fmt, quality: q, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
  await page.evaluate(() => (document.getElementById('n').textContent = '777'));
  await sleep(800);
  await cdp.send('Page.stopScreencast');
  const ref = (await decode((await cdpShot(cdp, { format: 'png' })).buf)).rgb;
  const last = frames.at(-1);
  let cmp = 'no frame';
  if (last) {
    const d = await decode(Buffer.from(last.data, 'base64'));
    cmp = d.W === W && d.H === H ? (() => { const m = mae(ref, d.rgb); return `${m.exactPct.toFixed(2)} % exact, mae ${m.mae.toFixed(3)}`; })() : `size ${d.W}x${d.H}`;
  }
  console.log(`| ${fmt} | ${f1(nFrames / dt)} (first run) | ${Math.round(median(sizes) || 0)} | ${f1(median(lat))} [${f1([...lat].sort((a, b) => a - b)[Math.floor(lat.length * 0.95)])}] | ${cmp} |`);
  results['screencast-' + fmt] = { fps: nFrames / dt, latMed: median(lat) };
  await context.close();
}

fs.writeFileSync(path.join(opt.out, `capture-${Date.now()}.json`), JSON.stringify(results, null, 1));
await browser.close();
process.exit(0);
