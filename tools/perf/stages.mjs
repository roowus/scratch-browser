#!/usr/bin/env node
// Per-stage latency of the REAL loop (real LiveSession + headless Chromium + real Scratch project in the real TurboWarp
// player). Nothing in server/src is edited: the session is subclassed (TimedSession), conn.send is wrapped, and the player
// page logs every WebSocket message (see lib.mjs).
//
// usage: node tools/perf/stages.mjs [--scenario firstpaint,click,small,scroll] [--set quick|real] [--seconds 10]
//   --set quick : local fixtures only (fast)       --set real : also news.ycombinator.com, wikipedia, example.com
// env: PATH with node+goboscript, LD_LIBRARY_PATH for Chromium (see docs/calibration.md "How to reproduce")
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { startCloudServer } from '../../server/src/cloud.js';
import { LiveSession } from '../../server/src/live.js';
import { chromium } from 'playwright';
import { LAUNCH_OPTIONS, closeBrowser, getBrowser } from '../../server/src/session.js';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { diffToRuns, fullFrameRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';
import { BAR, TimedSession, cpuProbe, f1, here, instrumentConn, joinFrames, launchBrowser, loadavg, mean, median, newRec, now, openPlayer, pct, readStalls, readWsLog, sleep, startFixtures, waitIdle } from './lib.mjs';

const { values: opt } = parseArgs({
  options: {
    scenario: { type: 'string', default: 'firstpaint,click,small,scroll' },
    set: { type: 'string', default: 'quick' },
    seconds: { type: 'string', default: '10' },
    out: { type: 'string', default: path.join(here, 'results') },
    project: { type: 'string', default: '' }, // alternative project directory (e.g. a variant)
  },
});
const scenarios = opt.scenario.split(',');
const real = opt.set === 'real';
fs.mkdirSync(opt.out, { recursive: true });

const fx = await startFixtures();
await getBrowser(); // pre-launch the server's Chromium so session start is not a cold start (hello retries would duplicate the first paint)
const sb3 = buildBrowserProject(opt.project ? { projectDirOverride: opt.project } : {});
const browser = await launchBrowser();
// PERF_NOSMOOTH=1: the server's Chromium is started with --disable-smooth-scrolling (wheel scrolls jump to the final position)
const serverBrowser = process.env.PERF_NOSMOOTH ? await chromium.launch({ ...LAUNCH_OPTIONS, args: [...LAUNCH_OPTIONS.args, '--disable-smooth-scrolling'] }) : null;
const results = { loadavg: loadavg(), cpuProbeMs: cpuProbe().ms };
console.log(`machine: load average ${loadavg().map((v) => v.toFixed(1)).join(' ')}, cpu probe ${results.cpuProbeMs.toFixed(0)} ms (about 60 ms when idle)`);
const t00 = performance.now();
const say = (...a) => console.error(`[${((performance.now() - t00) / 1000).toFixed(0).padStart(4)}s]`, ...a);

/** Start server+project+live for one scenario. */
async function open(startUrl, sessionOptions = {}) {
  const rec = newRec();
  rec.keepShots = 0;
  let live;
  const server = await startCloudServer({
    port: 0,
    onConnection: (conn) => {
      instrumentConn(conn, rec);
      live = new LiveSession(conn, {
        startUrl,
        log: process.env.PLOG ? (...a) => console.error('[live]', ...a) : undefined,
        sessionOptions: { allowPrivateNetworks: true, ...(serverBrowser ? { browser: serverBrowser } : {}), ...sessionOptions },
        makeSession: (o) => {
          const s = new TimedSession(o, rec);
          const start = s.start.bind(s);
          s.start = async (a) => {
            await start(a);
            rec.nav = [];
            for (const ev of ['domcontentloaded', 'load']) s.page.on(ev, () => rec.nav.push({ ev, t: now() }));
          };
          return s;
        },
      });
    },
  });
  const player = await openPlayer(browser, sb3, server.port);
  const ok = await (async () => {
    const dl = Date.now() + 90000;
    while (!(live && live.started && live.session?.page) && Date.now() < dl) await sleep(100);
    return !!live?.started;
  })();
  if (!ok) throw new Error('no connection');
  return {
    rec, live, server, ...player,
    async close() {
      live.close();
      await player.context.close();
      await server.close();
    },
    reset() {
      for (const k of ['dirty', 'caps', 'shots', 'frames', 'acks', 'events']) rec[k].length = 0;
      rec.nav = [];
    },
  };
}

const COLS = ['png', 'dec', 'diffEnc', 'ws', 'project', 'ret', 'roundtrip', 'gapToPrevAck', 'waitBeforeCap'];
function summarise(rows) {
  const s = { frames: rows.length };
  for (const c of COLS) {
    const v = rows.map((r) => r[c]).filter(Number.isFinite);
    s[c] = { med: median(v), p95: pct(v, 95), min: v.length ? Math.min(...v) : NaN, n: v.length };
  }
  s.rects = rows.reduce((a, r) => a + r.rects, 0);
  s.digits = rows.reduce((a, r) => a + r.digits, 0);
  return s;
}
function table(rows, title) {
  console.log(`\n### ${title}\n`);
  console.log('| frame | rects | digits | png | dec | diff+enc | ws | project | ack ret | send->ack | ack->ack |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rows.slice(0, 12)) {
    console.log(`| ${r.seq} | ${r.rects} | ${r.digits} | ${f1(r.png)} | ${f1(r.dec)} | ${f1(r.diffEnc)} | ${f1(r.ws)} | ${f1(r.project)} | ${f1(r.ret)} | ${f1(r.roundtrip)} | ${f1(r.gapToPrevAck)} |`);
  }
  if (rows.length > 12) console.log(`| ... ${rows.length - 12} more | | | | | | | | | | |`);
}
function printSummary(name, s) {
  const c = (k) => `${f1(s[k].med)} [min ${f1(s[k].min)}]`;
  console.log(`| ${name} | ${s.frames} | ${Math.round(s.rects / Math.max(1, s.frames))} | ${c('png')} | ${c('dec')} | ${c('diffEnc')} | ${c('ws')} | ${c('project')} | ${c('ret')} | ${c('roundtrip')} |`);
}
const HEAD = '| scenario | frames | rects/frame | png ms | decode ms | diff+enc ms | ws send->recv ms | project recv->ack-write ms | ack return ms | send->ack ms |\n|---|---|---|---|---|---|---|---|---|---|';

/** Offline cost of diff + encode on the captured screenshots (same functions the server uses). */
function offlineDiffEnc(shots, W, H) {
  const out = [];
  let sent = null;
  for (const rgb of shots) {
    const t0 = performance.now();
    const full = !sent;
    const runs = full ? fullFrameRuns(rgb, W, H) : diffToRuns(sent, rgb, W, H);
    const t1 = performance.now();
    const pl = encodeFrames({ W, H, runs, clear: full });
    const t2 = performance.now();
    out.push({ full, runs: runs.length, diff: t1 - t0, enc: t2 - t1, digits: pl.reduce((a, p) => a + p.length, 0) });
    if (full || runs.length) sent = rgb;
  }
  return out;
}

const urls = {
  quick: [['local flat', fx.url('/flat.html')], ['local long text', fx.url('/long.html')]],
  real: [['example.com', 'https://example.com'], ['news.ycombinator.com', 'https://news.ycombinator.com'], ['wikipedia Scratch', 'https://en.wikipedia.org/wiki/Scratch_(programming_language)']],
};
const pageSet = real ? [...urls.quick, ...urls.real] : urls.quick;

// ------------------------------------------------------------------------------------------------ (a) first paint
if (scenarios.includes('firstpaint')) {
  results.firstpaint = {};
  console.log('\n## (a) first full paint\n');
  console.log(HEAD);
  const detail = [];
  for (const [name, url] of pageSet) {
    say('firstpaint', name);
    const s = await open(url);
    s.rec.keepShots = 6;
    await waitIdle(s.live, s.rec, { quietMs: 2500 });
    const ws = await readWsLog(s.page);
    const stalls = await readStalls(s.page);
    const rows = joinFrames(s.rec, ws);
    const h = s.rec.events.find((e) => e.type === 'h');
    const firstSend = rows[0]?.tSend;
    const lastAck = rows.at(-1)?.tAck;
    const sum = summarise(rows);
    printSummary(name, sum);
    const off = offlineDiffEnc(s.rec.shots, s.live.W, s.live.H);
    detail.push({ name, rows, off });
    results.firstpaint[name] = {
      summary: sum,
      hello_to_first_send_ms: firstSend - (h?.t ?? NaN),
      hello_to_last_ack_ms: lastAck - (h?.t ?? NaN),
      first_send_to_last_ack_ms: lastAck - firstSend,
      dom_loaded_after_hello_ms: (s.rec.nav?.find((n) => n.ev === 'domcontentloaded')?.t ?? NaN) - (h?.t ?? NaN),
      captures: s.rec.caps.length,
      playerStallsMs: stalls.reduce((a, x) => a + x.gap, 0),
      playerLongestStallMs: Math.max(0, ...stalls.map((x) => x.gap)),
      lastStallEndAfterLastAckMs: stalls.length ? stalls.at(-1).tEnd - lastAck : NaN,
      offline: off.slice(0, 4),
      rowsHead: rows.slice(0, 12),
    };
    await s.close();
  }
  for (const d of detail) {
    table(d.rows, `first paint detail: ${d.name}`);
    const r = results.firstpaint[d.name];
    console.log(`\nplayer main thread blocked (>80 ms gaps): total ${f1(r.playerStallsMs)} ms, longest ${f1(r.playerLongestStallMs)} ms, last stall ended ${f1(r.lastStallEndAfterLastAckMs)} ms after the last ack.`);
    console.log(`hello -> first send ${f1(r.hello_to_first_send_ms)} ms; first send -> last ack ${f1(r.first_send_to_last_ack_ms)} ms; captures ${r.captures}; DOMContentLoaded at +${f1(r.dom_loaded_after_hello_ms)} ms.`);
    console.log('offline diff/encode on the captured screenshots: ' + d.off.map((o) => `${o.full ? 'full' : 'diff'} ${o.runs} runs: diff ${f1(o.diff)} ms + encode ${f1(o.enc)} ms`).join('; '));
    const tot = d.rows.reduce((a, r) => a + r.roundtrip, 0);
    const rects = d.rows.reduce((a, r) => a + r.rects, 0);
    console.log(`drawing speed (project, send->ack): ${Math.round((rects / tot) * 1000)} rects/s over ${rects} rects`);
  }
}

// ------------------------------------------------------------------------------------------------ (b) click that navigates
async function stageXY(s, selector) {
  // centre of the element in scene pixels (the project maps scene px 1:1 to stage px, bar on top)
  const r = await s.live.session.page.evaluate((sel) => {
    const e = document.querySelector(sel);
    if (!e) return null;
    const b = e.getBoundingClientRect();
    return { x: Math.floor(b.x + Math.min(b.width / 2, 20)), y: Math.floor(b.y + b.height / 2) };
  }, selector);
  return r;
}
if (scenarios.includes('click')) {
  results.click = {};
  console.log('\n## (b) click that navigates\n');
  console.log('| page | click->event at server | ->DOMContentLoaded | ->first capture start | ->first send | ->first ack | ->last ack (settled) | frames | rects |\n|---|---|---|---|---|---|---|---|---|');
  const targets = [['local flat -> long', fx.url('/flat.html'), '#go']];
  if (real) targets.push(['hacker news -> "new"', 'https://news.ycombinator.com', 'a[href="newest"]'], ['wikipedia -> first article link', 'https://en.wikipedia.org/wiki/Scratch_(programming_language)', '#mw-content-text p a[href^="/wiki/"]']);
  for (const [name, url, sel] of targets) {
    say('click', name);
    const s = await open(url);
    await waitIdle(s.live, s.rec, { quietMs: 2500 });
    const pos = await stageXY(s, sel);
    if (!pos) {
      console.log(`| ${name} | selector not found | | | | | | | |`);
      await s.close();
      continue;
    }
    s.reset();
    await readWsLog(s.page);
    const box = await s.canvas.boundingBox();
    const tClick = now();
    await s.page.mouse.click(box.x + pos.x, box.y + BAR + pos.y);
    await sleep(300);
    await waitIdle(s.live, s.rec, { quietMs: 2500 });
    const rows = joinFrames(s.rec, await readWsLog(s.page));
    const ev = s.rec.events.find((e) => e.type === 'c');
    const dcl = s.rec.nav?.find((n) => n.ev === 'domcontentloaded');
    const cap1 = s.rec.caps.find((c) => ev && c.t0 > ev.t);
    const rel = (t) => (t ? f1(t - tClick) : '-');
    console.log(`| ${name} | ${rel(ev?.t)} | ${rel(dcl?.t)} | ${rel(cap1?.t0)} | ${rel(rows[0]?.tSend)} | ${rel(rows[0]?.tAck)} | ${rel(rows.at(-1)?.tAck)} | ${rows.length} | ${rows.reduce((a, r) => a + r.rects, 0)} |`);
    results.click[name] = { toEvent: ev?.t - tClick, toDcl: dcl?.t - tClick, toCap: cap1?.t0 - tClick, toFirstSend: rows[0]?.tSend - tClick, toFirstAck: rows[0]?.tAck - tClick, toLastAck: rows.at(-1)?.tAck - tClick, summary: summarise(rows), rows: rows.slice(0, 12) };
    table(rows, `click detail: ${name}`);
    await s.close();
  }
}

// ------------------------------------------------------------------------------------------------ (c) small change
if (scenarios.includes('small')) {
  results.small = {};
  console.log('\n## (c) sustained small update (counter + blinking square changing every 100 ms)\n');
  console.log('| detection mode | acked frames/s | rects/frame | digits/frame | png | decode | diff+enc | ws | project | ack ret | send->ack | ack->ack | cycle idle before capture | change->visible median (p95) |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  const modes = [
    ['default (poll 250 ms, DOM mutations only)', { pollMs: 250 }],
    ['poll 50 ms, DOM mutations only', { pollMs: 50 }],
    ['pollAlways, poll 20 ms', { pollMs: 20, pollAlways: true, debounceMs: 0 }],
  ];
  const secs = Number(opt.seconds);
  for (const [mname, so] of modes) {
    say('small', mname);
    const s = await open(fx.url('/counter.html?ms=100'), so);
    await s.live.session.page.waitForFunction(() => window.__ticks && window.__ticks.length > 3, null, { timeout: 90000, polling: 200 });
    await waitIdle(s.live, s.rec, { quietMs: 1000, timeoutMs: 40000, minFrames: 1 }).catch(() => {});
    await sleep(1500);
    s.reset();
    await readWsLog(s.page);
    await s.live.session.page.evaluate(() => (window.__ticks.length = 0));
    const t0 = now();
    await sleep(secs * 1000);
    const t1 = now();
    const rows = joinFrames(s.rec, await readWsLog(s.page));
    const ticks = await s.live.session.page.evaluate(() => window.__ticks.slice());
    const sum = summarise(rows);
    // freshness: for each tick, time until the ack of the first frame whose capture STARTED after the tick
    const lat = [];
    for (const t of ticks) {
      const r = rows.find((q) => q.capEnd && s.rec.caps[s.rec.frames.find((f) => f.seq === q.seq).capIdx]?.t0 > t && q.tAck);
      if (r) lat.push(r.tAck - t);
    }
    const fps = rows.filter((r) => r.tAck >= t0 && r.tAck <= t1).length / ((t1 - t0) / 1000);
    const c = (k) => `${f1(sum[k].med)} [${f1(sum[k].min)}]`;
    console.log(`| ${mname} | ${f1(fps)} | ${Math.round(sum.rects / Math.max(1, rows.length))} | ${Math.round(sum.digits / Math.max(1, rows.length))} | ${c('png')} | ${c('dec')} | ${c('diffEnc')} | ${c('ws')} | ${c('project')} | ${c('ret')} | ${c('roundtrip')} | ${c('gapToPrevAck')} | ${c('waitBeforeCap')} | ${f1(median(lat))} (${f1(pct(lat, 95))}) |`);
    results.small[mname] = { fps, ticks: ticks.length, summary: sum, latencyMed: median(lat), latencyP95: pct(lat, 95) };
    await s.close();
  }
}

// ------------------------------------------------------------------------------------------------ (d) scroll 100px
if (scenarios.includes('scroll')) {
  results.scroll = {};
  console.log('\n## (d) scroll by 100 px (ArrowDown in the player = one `s` event of 100 px)\n');
  console.log('| page | scroll key->event at server | ->first send | ->last ack | frames | rects total | digits total | rects/s drawn (send->ack) |\n|---|---|---|---|---|---|---|---|');
  const targets = [['local long text', fx.url('/long.html')]];
  if (real) targets.push(['hacker news', 'https://news.ycombinator.com'], ['wikipedia Scratch', 'https://en.wikipedia.org/wiki/Scratch_(programming_language)']);
  for (const [name, url] of targets) {
    say('scroll', name);
    const s = await open(url);
    await waitIdle(s.live, s.rec, { quietMs: 2500 });
    const acc = [];
    for (let i = 0; i < 3; i++) {
      s.reset();
      await readWsLog(s.page);
      const tKey = now();
      await s.page.keyboard.press('ArrowDown');
      await sleep(300);
      await waitIdle(s.live, s.rec, { quietMs: 1500 });
      const rows = joinFrames(s.rec, await readWsLog(s.page));
      const ev = s.rec.events.find((e) => e.type === 's');
      const rects = rows.reduce((a, r) => a + r.rects, 0);
      const tot = rows.reduce((a, r) => a + r.roundtrip, 0);
      acc.push({ toEvent: ev?.t - tKey, toSend: rows[0]?.tSend - tKey, toAck: rows.at(-1)?.tAck - tKey, frames: rows.length, rects, digits: rows.reduce((a, r) => a + r.digits, 0), rps: (rects / tot) * 1000, rows: rows.slice(0, 6) });
    }
    const a = acc.at(-1);
    console.log(`| ${name} | ${f1(median(acc.map((x) => x.toEvent)))} | ${f1(median(acc.map((x) => x.toSend)))} | ${f1(median(acc.map((x) => x.toAck)))} | ${a.frames} | ${a.rects} | ${a.digits} | ${Math.round(median(acc.map((x) => x.rps)))} |`);
    results.scroll[name] = acc;
    table(a.rows, `scroll detail: ${name}`);
    await s.close();
  }
}

fs.writeFileSync(path.join(opt.out, `stages-${opt.set}-${Date.now()}.json`), JSON.stringify(results, null, 1));
await browser.close();
await closeBrowser();
process.exit(0);
