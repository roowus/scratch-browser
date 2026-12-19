#!/usr/bin/env node
// Push-based capture (Page.startScreencast) versus the current default (50 ms poll of a DOM-mutation counter + CDP captureScreenshot).
// For every scenario the same consumer runs on top of BrowserSession, exactly like LiveSession does: on 'dirty' -> screenshot() -> diffToRuns
// -> encodeFrames, one capture at a time, coalescing changes that happen meanwhile.
//
//   node tools/perf2/capture-bench.mjs [--reps 3] [--seconds 6] [--scenarios counter50,counter100,typing,spinner,load] [--modes poll,screencast]
//
// Modes: poll = default (pollMs 50, debounce 40), pollAlways = default + pollAlways (so CSS animations are seen at all), screencast.
// Metrics: change-to-capture latency (change time stamped by the page / by the driver, capture time = screenshot() resolved + diff + encode
// done), updates/s (distinct states captured per second), CPU = node + whole Chromium tree, in % of one core, over the measurement window.
import sharp from 'sharp';
void sharp;
import { BrowserSession, launchBrowser } from '../../server/src/session.js';
import { diffToRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';
import { cpuTicks, f0, f1, loadavg, markerAt, median, now, pct, sleep, startFixtures } from './lib.mjs';

const arg = (n, d) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : d);
const reps = Number(arg('reps', 3));
const secs = Number(arg('seconds', 6));
const scenarios = arg('scenarios', 'idle,counter50,counter100,typing,spinner,load').split(',');
const modes = arg('modes', 'poll,screencast').split(',');
const W = 960, H = 672;
const MODE_OPTS = {
  poll: {},
  pollAlways: { pollAlways: true },
  screencast: { screencast: true },
  sc33: { screencast: true, screencastMinFrameMs: 33 },
  sc50: { screencast: true, screencastMinFrameMs: 50 },
};

const fx = await startFixtures();
const browser = await launchBrowser();

/** A consumer that mimics LiveSession's capture loop. Calls onShot({t, W, rgb, frame, marker}) after diff+encode. */
function consumer(session, onShot) {
  let need = false, busy = false, sent = null, stopped = false;
  session.on('dirty', () => { need = true; pump(); });
  async function pump() {
    if (busy || !need || stopped) return;
    busy = true; need = false;
    try {
      const t0 = now();
      const shot = await session.screenshot();
      const t1 = now();
      const runs = diffToRuns(sent, shot.rgb, shot.W, shot.H);
      if (runs.length) encodeFrames({ W: shot.W, H: shot.H, runs, clear: !sent });
      const t2 = now();
      if (runs.length || !sent) onShot({ tDone: t2, tShot: t1, tStart: t0, W: shot.W, marker: markerAt(shot.rgb, shot.W), runs: runs.length, frame: shot.frame, rgb: shot.rgb });
      sent = shot.rgb;
    } catch { /* closing */ } finally { busy = false; if (need) pump(); }
  }
  return { stop: () => { stopped = true; }, kick: () => { need = true; pump(); } };
}

async function openSession(mode) {
  const s = new BrowserSession({ browser, allowPrivateNetworks: true, ...MODE_OPTS[mode] });
  await s.start({ W, H });
  return s;
}

async function run(scenario, mode) {
  const s = await openSession(mode);
  const out = { lat: [], updates: 0, cpu: NaN, captures: 0, cap: [], post: [] };
  try {
    if (scenario === 'load') return await runLoad(s, mode, out);
    const base = scenario === 'typing' ? '/typing' : scenario === 'spinner' ? '/spinner' : '/counter';
    const ms = scenario === 'counter50' ? 50 : scenario === 'idle' ? 1e9 : 100;
    await s.navigate(fx.url(`${base}?ms=${ms}`));
    await sleep(800);
    const seen = new Map(); // marker id -> capture done time
    const c = consumer(s, (r) => { out.captures++; out.cap.push(r.tShot - r.tStart); out.post.push(r.tDone - r.tShot); if (r.marker && !seen.has(r.marker)) seen.set(r.marker, r.tDone); });
    c.kick();
    await sleep(500);
    seen.clear(); out.captures = 0;
    const cpu0 = cpuTicks(); const t0 = now();
    let typed = new Map();
    if (scenario === 'typing') {
      // one key press every 120 ms; latency = press call start -> capture done that shows that many characters
      let n = 0;
      while (now() - t0 < secs * 1000) {
        const tPress = now();
        n++;
        typed.set(n, tPress);
        await s.press('x');
        await sleep(Math.max(0, 120 - (now() - tPress)));
      }
      await sleep(400);
    } else {
      await sleep(secs * 1000);
    }
    const t1 = now();
    const cpu1 = cpuTicks();
    c.stop();
    const dur = (t1 - t0) / 1000;
    out.cpu = ((cpu1.node + cpu1.tree - cpu0.node - cpu0.tree) / 100 / dur) * 100;
    out.cpuNode = ((cpu1.node - cpu0.node) / 100 / dur) * 100;
    out.updates = [...seen.keys()].filter((k) => seen.get(k) >= t0 && seen.get(k) <= t1).length / dur;
    out.captures /= dur;
    if (scenario === 'typing') {
      for (const [id, tp] of typed) if (seen.has(id)) out.lat.push(seen.get(id) - tp);
      out.updates = typed.size ? [...typed.keys()].filter((id) => seen.has(id)).length / dur : 0;
    } else if (scenario !== 'spinner') {
      const tt = await s.page.evaluate(() => window.__t, undefined, { isolatedContext: false });
      for (const [id, td] of seen) if (tt[id] !== undefined && td >= t0) out.lat.push(td - tt[id]);
    } else {
      out.updates = out.captures; // no marker in a spinner: every capture is a distinct picture
    }
    return out;
  } finally {
    await s.close();
  }
}

/** Page loads: navigate() call -> first capture that shows the new page (marker) and -> last change of the next 1.5 s ("settled"). */
async function runLoad(s, mode, out) {
  const seen = new Map();
  const shots = [];
  const c = consumer(s, (r) => { shots.push(r.tDone); if (r.marker && !seen.has(r.marker)) seen.set(r.marker, r.tDone); });
  await s.navigate(fx.url('/load?id=1&chunks=1'));
  c.kick();
  await sleep(600);
  const firsts = [], lasts = [];
  const cpu0 = cpuTicks(); const tStart = now();
  for (let i = 0; i < 8; i++) {
    const id = 1000 + i * 7 + 1;
    shots.length = 0;
    const t0 = now();
    const nav = s.navigate(fx.url(`/load?id=${id}&chunks=4`));
    await sleep(1500);
    await nav;
    if (seen.has(id)) firsts.push(seen.get(id) - t0);
    if (shots.length) lasts.push(shots[shots.length - 1] - t0);
    out.captures += shots.length;
  }
  const cpu1 = cpuTicks();
  c.stop();
  out.cpu = ((cpu1.node + cpu1.tree - cpu0.node - cpu0.tree) / 100 / ((now() - tStart) / 1000)) * 100;
  out.lat = firsts; // first picture of the new page
  out.settle = lasts; // last capture that changed anything
  out.updates = out.captures / 8; // captures per navigation
  return out;
}

console.log(`machine: ${os_cpus()} cpus, load ${loadavg()}; ${W}x${H}; ${secs} s per run, ${reps} interleaved reps; medians`);
const results = {};
for (let r = 0; r < reps; r++) {
  for (const sc of scenarios) {
    for (const mode of (sc === 'spinner' ? [...modes, ...(modes.includes('poll') ? ['pollAlways'] : [])] : modes)) {
      const k = `${sc}|${mode}`;
      const res = await run(sc, mode);
      (results[k] ??= []).push(res);
      process.stderr.write(`rep ${r + 1} ${k}: updates ${f1(res.updates)}/s lat ${f0(median(res.lat))} ms cpu ${f0(res.cpu)}%  load ${loadavg()}\n`);
    }
  }
}
await browser.close();
fx.close();

function os_cpus() { return process.env.NCPU ?? '4'; }
const med = (rs, f) => median(rs.map(f));
console.log('\n| scenario | mode | updates/s (distinct states captured) | change->capture ms median [p95] | CPU % of one core (node + Chromium) | node alone % | screenshot() ms | diff+encode ms |\n|---|---|---|---|---|---|---|---|');
for (const [k, rs] of Object.entries(results)) {
  const [sc, mode] = k.split('|');
  const lats = rs.flatMap((x) => x.lat);
  const settle = sc === 'load' ? `; settled ${f0(median(rs.flatMap((x) => x.settle)))}` : '';
  console.log(`| ${sc} | ${mode} | ${f1(med(rs, (x) => x.updates))}${sc === 'load' ? ' captures/nav' : ''} | ${f0(median(lats))} [${f0(pct(lats, 95))}]${settle} | ${f0(med(rs, (x) => x.cpu))} | ${f0(med(rs, (x) => x.cpuNode ?? NaN))} | ${f1(median(rs.flatMap((x) => x.cap ?? [])))} | ${f1(median(rs.flatMap((x) => x.post ?? [])))} |`);
}
process.exit(0);
