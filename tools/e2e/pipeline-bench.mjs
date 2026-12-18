#!/usr/bin/env node
// Pipeline benchmark: the REAL LiveSession (server/src/live.js of a source tree) + the REAL Scratch project of the same tree in the
// REAL turbowarp.org player. Only the browser session is a synthetic page with zero or fixed capture time, so the number you read is
// the PIPELINE (capture -> diff -> encode -> cloud write -> project draws -> ack -> next frame), not Chromium's screenshot speed.
//
//   node tools/e2e/pipeline-bench.mjs [--roots .,/tmp/ring-before] [--scenarios stream,first] [--reps 2] [--seconds 10] [--tick 20] [--shot 5]
//
// `--roots` takes source trees (each needs server/src/live.js and scratch/browser). Make a baseline with
//   git archive <rev> server scratch | tar -x -C /tmp/ring-before && ln -s $PWD/server/node_modules /tmp/ring-before/server/node_modules
// Scenarios:
//   stream  a small change every --tick ms (a striped box moves, ~20 rects) for --seconds; reports acked frames/s and change -> acked latency
//   first   one big first paint (--runs runs, several frames); reports hello -> last frame acked
// Every run also compares the final stage with the server's last picture (mean abs error; the pen's own error is ~0.4).
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { startCloudServer } from '../../server/src/cloud.js';
import { applyFrame, decodeFrame } from '../../server/src/refdecode.js';
import { buildBrowserProject } from './sb3.mjs';
import { diffStats, fillRect, launchBrowser, makeScene, openPlayer, readStage, sleep } from './harness.mjs';

const { values: opt } = parseArgs({
  options: {
    roots: { type: 'string', default: '.' },
    scenarios: { type: 'string', default: 'stream,first' },
    reps: { type: 'string', default: '2' },
    seconds: { type: 'string', default: '10' },
    tick: { type: 'string', default: '20' },
    shot: { type: 'string', default: '5' },
    runs: { type: 'string', default: '160000' },
    rows: { type: 'string', default: '3' },
    live: { type: 'string', default: '{}' }, // extra LiveSession options as JSON, e.g. '{"speculate":true}'
  },
});
const BAR = 48;
const W = 960;
const H = 672;
const STRIPES = [0xd04040, 0x40a040, 0x4060d0, 0xe0b000, 0x202020, 0x9040c0];
const VER_Y = 640; // a strip of 24 bit-pixels that carries the "version" of the picture, so a frame can be mapped to the change it shows
const now = () => performance.timeOrigin + performance.now();
const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : NaN);
const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((a.length * p) / 100))] : NaN);
const f1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : '-');

class SyntheticSession extends EventEmitter {
  constructor(base, shotMs) {
    super();
    Object.assign(this, { W, H, shotMs, img: Uint8Array.from(base), shots: 0 });
  }
  async start() {}
  async resize() {}
  async screenshot() {
    this.shots++;
    const copy = Uint8Array.from(this.img);
    if (this.shotMs) await sleep(this.shotMs); // capture time; the picture is the one at the START of the capture
    return { W, H, rgb: copy };
  }
  async navigate() {
    return { ok: true };
  }
  async close() {}
  setVersion(v, rows) {
    const b = this.img;
    fillRect(b, W, H, 0, 90, W, 300, 0xf5f5f0); // erase the box area
    const x = 40 + ((v * 7) % 600);
    const y = 100 + ((v * 3) % 200);
    for (let s = 0; s < STRIPES.length; s++) fillRect(b, W, H, x + s * 20, y, 20, rows, STRIPES[s]);
    for (let i = 0; i < 24; i++) fillRect(b, W, H, i * 4, VER_Y, 4, 1, (v >> i) & 1 ? 0x000000 : 0xffffff);
  }
}
const readVersion = (rgb) => {
  let v = 0;
  for (let i = 0; i < 24; i++) if (rgb[(VER_Y * W + i * 4) * 3] === 0) v |= 1 << i;
  return v;
};

/** A busy page-like picture of roughly `runs` horizontal runs (alternating colours, deterministic). */
function bigPage(runs) {
  const b = makeScene(W, H);
  const perRow = Math.ceil(runs / (H - 2));
  let c = 1;
  for (let y = 1; y < H - 1; y++)
    for (let i = 0; i < perRow; i++) {
      c = (c * 1103515245 + 12345) >>> 0;
      const x0 = Math.floor((i * (W - 2)) / perRow) + 1;
      const w = Math.max(1, Math.floor((W - 2) / perRow) - 1);
      fillRect(b, W, H, x0, y, w, 1, 0x101010 + (c & 0x7f7f7f) * (i % 2 ? 1 : 0) + (i % 2 ? 0 : 0xf0f0f0 - (c & 0x0f0f0f)));
    }
  return b;
}

async function runOnce(browser, root, scenario) {
  const abs = path.resolve(root);
  const { LiveSession } = await import(pathToFileURL(path.join(abs, 'server/src/live.js')).href);
  const sb3 = await buildBrowserProject({ projectDirOverride: path.join(abs, 'scratch/browser') });
  const base = scenario === 'first' ? bigPage(Number(opt.runs)) : makeScene(W, H);
  const fake = new SyntheticSession(base, Number(opt.shot));
  const rec = { sends: [], acks: [], ackMsgs: 0, sentPic: null, verBySeq: new Map(), tHello: 0 };
  let live;
  let conn;
  const server = await startCloudServer({
    port: 0,
    onConnection: (c) => {
      conn = c;
      const send = c.send.bind(c);
      c.send = (updates) => {
        const pairs = Array.isArray(updates) ? updates : Object.entries(updates);
        const f = pairs.find(([n]) => /^☁ f\d$/.test(n));
        const s = pairs.find(([n]) => n === '☁ seq');
        if (f && s && Number(s[1]) > 0) {
          const frame = decodeFrame(String(f[1]));
          rec.sentPic = applyFrame(frame, frame.flags & 1 ? null : rec.sentPic);
          rec.sends.push({ seq: Number(s[1]), t: now(), digits: String(f[1]).length, full: !!(frame.flags & 1), ver: readVersion(rec.sentPic) });
        }
        return send(updates);
      };
      c.on('set', (name, value) => {
        if (name !== '☁ ev') return;
        const t = now();
        for (const m of String(value).matchAll(/(?:^|¦)(\d+),(\w+)(?:,([^¦]*))?/g)) {
          const id = Number(m[1]);
          rec.seen ??= new Set();
          if (rec.seen.has(id)) continue;
          rec.seen.add(id);
          if (m[2] === 'h') rec.tHello ||= t;
          if (m[2] === 'a') {
            rec.acks.push({ seq: Number(m[3].split(',')[0]), t });
            rec.ackMsgs++;
          }
        }
      });
      live = new LiveSession(c, { makeSession: () => fake, settleMs: 0, ackTimeoutMs: 60000, ...JSON.parse(opt.live) });
    },
  });
  const player = await openPlayer(browser, sb3, server.port);
  try {
    const ackedSeq = () => rec.acks.reduce((m, a) => Math.max(m, a.seq), 0);
    const waitFor = async (pred, ms, what) => {
      const t0 = Date.now();
      while (!pred()) {
        if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`);
        await sleep(20);
      }
    };
    const res = { root, scenario };
    if (scenario === 'first') {
      await waitFor(() => rec.sends.length > 0 && ackedSeq() >= rec.sends.at(-1).seq && !live.queue.length && !live.capturing, 180000, 'first paint');
      const n = rec.sends.length;
      res.frames = n;
      res.digits = rec.sends.reduce((a, s) => a + s.digits, 0);
      const lastAck = rec.acks.find((a) => a.seq >= rec.sends.at(-1).seq);
      res.firstSendToLastAck = lastAck.t - rec.sends[0].t;
      res.helloToLastAck = lastAck.t - rec.tHello;
      res.sendGaps = rec.sends.map((s) => Math.round(s.t - rec.sends[0].t)).join('/');
      await sleep(1500);
    } else {
      await waitFor(() => rec.sends.length > 0 && ackedSeq() >= rec.sends[0].seq, 120000, 'first frame');
      await sleep(1500);
      // "Visible" = the stage canvas shows the change: a rAF loop in the player page reads the version strip back (readPixels also
      // waits for the pen's GL work, so this is the moment a user could see it), same probe for every tree.
      await player.page.evaluate(([y0, n]) => {
        const c = document.querySelector('canvas');
        const gl = c.getContext('webgl2') || c.getContext('webgl');
        const buf = new Uint8Array(4 * 4 * n);
        const vis = (window.__vis = []);
        let last = -1;
        const loop = () => {
          const y = Math.floor((c.height * y0) / 720);
          gl.readPixels(0, c.height - 1 - y, c.width / 960 * 4 * n, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
          let ver = 0;
          for (let i = 0; i < n; i++) if (buf[(Math.round(c.width / 960 * (i * 4 + 2))) * 4] < 128) ver |= 1 << i;
          if (ver !== last) vis.push({ t: performance.timeOrigin + performance.now(), ver });
          last = ver;
          requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
      }, [BAR + VER_Y, 24]);
      const tPaint = new Map();
      let v = 0;
      const T0 = now();
      const iv = setInterval(() => {
        v++;
        fake.setVersion(v, Number(opt.rows));
        tPaint.set(v, now());
        fake.emit('dirty');
      }, Number(opt.tick));
      await sleep(Number(opt.seconds) * 1000);
      clearInterval(iv);
      const T1 = now();
      await waitFor(() => ackedSeq() >= rec.sends.at(-1).seq && !live.queue.length && !live.capturing && !live.needCapture, 30000, 'drain');
      const frames = rec.sends.filter((s) => s.t >= T0 && s.t <= T1);
      res.fps = frames.filter((s) => rec.acks.some((a) => a.seq >= s.seq && a.t <= T1 + 1000)).length / ((T1 - T0) / 1000);
      res.changesPerSec = 1000 / Number(opt.tick);
      res.ackMsgsPerFrame = rec.acks.filter((a) => a.t >= T0 && a.t <= T1).length / Math.max(1, frames.length);
      const visLog = await player.page.evaluate(() => window.__vis);
      const lat = [];
      for (const [ver, tp] of tPaint) {
        const e = visLog.find((q) => q.ver >= ver && q.ver <= v && q.t >= tp);
        if (e) lat.push(e.t - tp);
      }
      res.visibleVersions = new Set(visLog.filter((q) => q.t >= T0).map((q) => q.ver)).size;
      res.latMed = median(lat);
      res.latP95 = pct(lat, 95);
      res.coverage = new Set(rec.sends.filter((s) => s.t >= T0).map((s) => s.ver)).size / Math.max(1, v);
      await sleep(800);
    }
    const stage = await readStage(player.canvas);
    const page = stage.data.subarray(BAR * W * 3);
    res.mae = diffStats(page, fake.img).mae;
    res.captures = fake.shots;
    return res;
  } finally {
    live?.close();
    await player.context.close();
    await server.close();
  }
}

const browser = await launchBrowser();
const roots = opt.roots.split(',');
const scenarios = opt.scenarios.split(',');
const all = [];
for (let rep = 0; rep < Number(opt.reps); rep++)
  for (const sc of scenarios)
    for (const root of roots) {
      console.error(`rep ${rep + 1} ${sc} ${root}`);
      try {
        const r = await runOnce(browser, root, sc);
        console.error('  ', JSON.stringify(r));
        all.push(r);
      } catch (e) {
        console.error('   FAILED', e.message);
      }
    }
console.log(`\nlive options ${opt.live}, shot delay ${opt.shot} ms, tick ${opt.tick} ms, ${opt.seconds} s, rows ${opt.rows}`);
for (const sc of scenarios) {
  console.log(`\n### ${sc}`);
  if (sc === 'stream') console.log('| tree | acked frames/s (median) | changes/s offered | change -> visible ms median | p95 | ack msgs per frame | final mae |\n|---|---|---|---|---|---|---|');
  else console.log('| tree | frames | first send -> last ack ms | hello -> last ack ms | send times (ms from first) | final mae |\n|---|---|---|---|---|---|');
  for (const root of roots) {
    const rs = all.filter((r) => r.root === root && r.scenario === sc);
    if (!rs.length) continue;
    if (sc === 'stream') console.log(`| ${root} | ${f1(median(rs.map((r) => r.fps)))} (${rs.map((r) => f1(r.fps)).join(', ')}) | ${rs[0].changesPerSec} | ${f1(median(rs.map((r) => r.latMed)))} | ${f1(median(rs.map((r) => r.latP95)))} | ${f1(median(rs.map((r) => r.ackMsgsPerFrame)))} | ${f1(median(rs.map((r) => r.mae)))} |`);
    else console.log(`| ${root} | ${rs[0].frames} | ${f1(median(rs.map((r) => r.firstSendToLastAck)))} (${rs.map((r) => f1(r.firstSendToLastAck)).join(', ')}) | ${f1(median(rs.map((r) => r.helloToLastAck)))} | ${rs[0].sendGaps} | ${f1(median(rs.map((r) => r.mae)))} |`);
  }
}
await browser.close();
process.exit(0);
