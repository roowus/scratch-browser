#!/usr/bin/env node
// Micro-benchmark of the project's draw loop on IDENTICAL content (rows 0..ROWS of the local text fixture, real runs from a
// real screenshot). A synthetic server sends the same frame repeatedly; we timestamp (inside the player page) the frame
// arrival and the ack write, and force a GL drain at the ack (readPixels) so software-GL backlog is counted separately:
//   interp = recv -> ack write (the Scratch interpreter: decode + pen blocks as far as they run on the main thread)
//   drain  = time readPixels blocks right after the ack (rasterisation still queued in the GPU process)
// Each variant is a different .sb3 (tools/perf/variants.mjs). Rounds are interleaved (A B C A B C ...) because this machine
// is shared and its speed drifts by more than 2x; compare variants only within a round.
//
// usage: node tools/perf/bench-draw.mjs [--rows 60] [--frames 6] [--rounds 3] [--variants all|a,b,c]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { startCloudServer } from '../../server/src/cloud.js';
import { BrowserSession, closeBrowser, getBrowser } from '../../server/src/session.js';
import { diffToRuns, fullFrameRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';
import { BAR, cpuProbe, f1, here, launchBrowser, loadavg, median, openPlayer, payloadStats, readStageRgb, readWsLog, sleep, startFixtures } from './lib.mjs';
import { DRAW_VARIANTS, buildVariant } from './variants.mjs';

const { values: opt } = parseArgs({
  options: {
    rows: { type: 'string', default: '60' },
    frames: { type: 'string', default: '6' },
    rounds: { type: 'string', default: '3' },
    variants: { type: 'string', default: 'all' },
    page: { type: 'string', default: '/long.html' },
    nopen: { type: 'boolean', default: false }, // remove pen_down: measures the interpreter cost of the motion/decode blocks without any GL work
    out: { type: 'string', default: path.join(here, 'results') },
  },
});
const W = 960;
const H = 672;
const ROWS = Number(opt.rows);

// ---- identical content: real screenshot of the fixture, first ROWS rows, as full-frame runs
const fx = await startFixtures();
const sess = new BrowserSession({ allowPrivateNetworks: true });
await sess.start({ W, H });
await sess.navigate(fx.url(opt.page));
await sleep(1500);
const shot = await sess.screenshot();
await sess.close();
await closeBrowser();
fx.close();
const sub = shot.rgb.subarray(0, W * ROWS * 3); // the frames are a ROWS-high scene (W x ROWS), k = 1, drawn at the top of the page area
const expected = Buffer.from(sub);
const runsAll = fullFrameRuns(sub, W, ROWS);
const contentRuns = runsAll;
const payloadClear = encodeFrames({ W, H: ROWS, runs: contentRuns, clear: true })[0];
const payloadPlain = encodeFrames({ W, H: ROWS, runs: contentRuns, clear: false })[0];
// background-skip prototype: flags bit1 = "clear to colour", 8 digits of colour follow the 10-digit header; runs of that colour are omitted
const dominant = (() => {
  const c = new Map();
  for (const r of runsAll) c.set(r.rgb, (c.get(r.rgb) ?? 0) + 1);
  return [...c].sort((a, b) => b[1] - a[1])[0];
})();
const bgRuns = runsAll.filter((r) => r.rgb !== dominant[0]);
const bgPayloadBody = encodeFrames({ W, H: ROWS, runs: bgRuns, clear: true })[0];
const payloadBgSkip = bgPayloadBody.slice(0, 9) + '3' + String(dominant[0]).padStart(8, '0') + bgPayloadBody.slice(10);
console.log(`content: a ${W}x${ROWS} scene cut from the top of ${opt.page}: ${contentRuns.length} runs (${payloadStats(payloadClear).groups} colours, ${payloadClear.length} digits); dominant colour #${dominant[0].toString(16)} accounts for ${dominant[1]} of ${runsAll.length} runs; without it ${bgRuns.length} runs (${payloadBgSkip.length} digits)`);
console.log(`machine: load ${loadavg().map((v) => v.toFixed(1)).join(' ')}, cpu probe ${cpuProbe().ms.toFixed(0)} ms`);

// ---- variants
const names = opt.variants === 'all' ? [...Object.keys(DRAW_VARIANTS), ...(opt.nopen ? [] : ['bg skip (clear to colour)'])] : opt.variants.split(',');
const BGSKIP = 'bg skip (clear to colour)';
const BG_PATCH = (m) => {
  // flags bit1 -> after the usual erase/chrome, fill the PAGE AREA with the colour in the 8 digits after the header using one fat line
  let t = m.replace('        local i = 11;', '        local i = 11;\n        if flags >= 2 {\n            local bgc = f0[11] & f0[12] & f0[13] & f0[14] & f0[15] & f0[16] & f0[17] & f0[18];\n            i = 19;\n            set_pen_color bgc;\n            set_pen_size fh * cur_k + 0.01;\n            goto 0 - STAGE_W, STAGE_H / 2 - BAR - fh * cur_k / 2;\n            pen_down;\n            goto STAGE_W, STAGE_H / 2 - BAR - fh * cur_k / 2;\n            pen_up;\n        }');
  t = t.replace('        if flags % 2 == 1 {', '        if flags % 2 == 1 {'); // bit0 stays "erase + chrome"
  if (t === m) throw new Error('bg patch did not apply');
  return t;
};
const noPen = (m) => (opt.nopen ? m.replace(/^\s*pen_down;\n/gm, '') : m);
const sb3Of = (n) => (n === BGSKIP ? buildVariant({ draw: BG_PATCH }) : buildVariant({ draw: (m) => noPen(DRAW_VARIANTS[n](m)) }));
const sb3 = Object.fromEntries(names.map((n) => [n, sb3Of(n)]));

async function measure(browser, name) {
  let conn;
  let seq = 0;
  let acked = 0;
  const seen = new Set();
  const server = await startCloudServer({
    port: 0,
    onConnection: (c) => {
      conn = c;
      c.on('ready', () => c.send([['☁ f0', '0'], ['☁ seq', '0'], ['☁ ev', ''], ['☁ st', 'bench']]));
      c.on('set', (nm, v) => {
        if (nm !== '☁ ev') return;
        for (const m of String(v).matchAll(/(?:^|¦)(\d+),(\w+)(?:,([^¦]*))?/g)) {
          const id = Number(m[1]);
          if (seen.has(id)) continue;
          seen.add(id);
          if (m[2] === 'a') acked = Math.max(acked, Number(m[3]));
        }
      });
    },
  });
  const player = await openPlayer(browser, sb3[name], server.port);
  const send = (p) => {
    seq++;
    conn.send([['☁ f0', p], ['☁ seq', seq]]);
    return seq;
  };
  const waitAck = async (n) => {
    const t0 = Date.now();
    while (acked < n && Date.now() - t0 < 120000) await sleep(20);
  };
  // wait for hello (conn exists once the project connected; h event arrives a moment later)
  const t0 = Date.now();
  while (!seen.size && Date.now() - t0 < 60000) await sleep(100);
  await sleep(500);
  await player.page.evaluate(() => (window.__drainOn = true));
  await readWsLog(player.page);
  // frame 1: clear + content; this is also the accuracy check (bg skip sends the shorter payload)
  const first = name === BGSKIP ? payloadBgSkip : payloadClear;
  const s1 = send(first);
  await waitAck(s1);
  await sleep(800);
  const stage = await readStageRgb(player.canvas);
  const page = stage.data.subarray(BAR * W * 3, (BAR + ROWS) * W * 3);
  let sum = 0;
  let exact = 0;
  for (let i = 0; i < expected.length; i += 3) {
    const d = Math.abs(page[i] - expected[i]) + Math.abs(page[i + 1] - expected[i + 1]) + Math.abs(page[i + 2] - expected[i + 2]);
    sum += d;
    if (d === 0) exact++;
  }
  const stageCopy = Buffer.from(page);
  // timing frames: the same content again (plain, no clear)
  const times = [];
  for (let f = 0; f < Number(opt.frames) + 1; f++) {
    await readWsLog(player.page);
    const s = send(name === BGSKIP ? payloadBgSkip : payloadPlain);
    await waitAck(s);
    await sleep(150);
    const log = await readWsLog(player.page);
    const rcv = log.find((m) => m.d === 'i' && m.seq === s);
    const out = log.find((m) => m.d === 'o' && m.ack >= s);
    if (f > 0 && rcv && out) times.push({ interp: out.t - rcv.t, drain: out.drain });
    await sleep(100);
  }
  await player.context.close();
  await server.close();
  const rects = name === BGSKIP ? bgRuns.length : contentRuns.length;
  return { name, rects, interp: median(times.map((t) => t.interp)), drain: median(times.map((t) => t.drain)), mae: sum / expected.length, exactPct: (100 * exact) / (expected.length / 3), stage: stageCopy };
}

const browser = await launchBrowser();
const rounds = [];
const baseStage = {};
for (let r = 0; r < Number(opt.rounds); r++) {
  const round = {};
  const order = [...names.slice(r % names.length), ...names.slice(0, r % names.length)]; // rotate so no variant is always first
  for (const n of order) {
    console.error(`round ${r + 1} ${n}`);
    const m = await measure(browser, n);
    if (n === 'base') baseStage.b ??= m.stage;
    m.sameAsBase = baseStage.b ? Buffer.compare(baseStage.b, m.stage) === 0 : null;
    delete m.stage;
    round[n] = m;
    console.error('  ', JSON.stringify({ interp: +m.interp.toFixed(1), drain: +m.drain.toFixed(1), same: m.sameAsBase, mae: +m.mae.toFixed(3) }));
  }
  rounds.push(round);
}
console.log('\n| variant | rects/frame | interpreter ms (recv->ack) | GL drain ms | total ms | us per rect (total) | vs base (same round, median of ratios) | pixels identical to base | mean abs err vs screenshot | exact px % |\n|---|---|---|---|---|---|---|---|---|---|');
for (const n of names) {
  const ms = rounds.map((r) => r[n]);
  const tot = ms.map((m) => m.interp + m.drain);
  const ratios = rounds.map((r) => (r[n].interp + r[n].drain) / (r.base ? r.base.interp + r.base.drain : NaN));
  const ratiosI = rounds.map((r) => r[n].interp / r.base.interp);
  console.log(`| ${n} | ${ms[0].rects} | ${f1(median(ms.map((m) => m.interp)))} | ${f1(median(ms.map((m) => m.drain)))} | ${f1(median(tot))} | ${f1((median(tot) * 1000) / ms[0].rects)} | ${Number.isFinite(median(ratios)) ? median(ratios).toFixed(2) + 'x' : '-'} (interp only ${median(ratiosI).toFixed(2)}x) | ${ms.every((m) => m.sameAsBase) ? 'yes' : ms.map((m) => (m.sameAsBase ? 'y' : 'NO')).join('/')} | ${f1(median(ms.map((m) => m.mae)) )} | ${median(ms.map((m) => m.exactPct)).toFixed(2)} |`);
}
fs.writeFileSync(path.join(opt.out, `draw-${Date.now()}.json`), JSON.stringify({ args: opt, load: loadavg(), rounds }, null, 1));
await browser.close();
process.exit(0);
