#!/usr/bin/env node
// Latency stress test for the Small/Full toggle. A REAL LiveSession + headless Chromium + the REAL project in the real
// turbowarp.org player, with a delay proxy (tools/live/delayproxy.mjs) between the player and the cloud server, so every
// event (x, a, h ...) and every frame has a realistic one-way delay, jitter and the odd stall.
//
// After each scenario the stage is left to settle and then three things are checked:
//   1. pixels   : what the stage shows vs what the server believes it sent (live.sent; small mode = 2x nearest-neighbour upscale)
//   2. scale    : the size the PROJECT asked for (read from the Small/Full button label it drew, compared with templates learnt
//                 at start-up) vs the size the server renders (live.W) vs the size of the last frame header written
//   3. liveness : nothing left in flight / queued, and the server is not waiting for an ack
// Every failure is printed with a timeline of the click / upstream event / frame header / server log lines around it and
// a stage-vs-believed comparison image is written to --out.
//
// usage: node tools/live/latency-stress.mjs [--latencies 0,80,200] [--rounds 3] [--pages fixture,hn] [--scenarios all]
//          [--out /tmp/latency-stress] [--server-src server/src] [--project-dir scratch/browser] [--quiet 2200]
//   --shot-delay N adds N ms (x0.5..1.5) between the moment a screenshot is taken and the moment the server gets it, which
//   widens the window in which a Small/Full click lands while a capture is in flight (a slow or busy server host).
//   --down-kbps N limits the server->player link to N KiB/s (a full 960x672 frame is ~8 MB of digits!).
//   latency N means N ms one-way each direction, +/- N/2 jitter, and a 300 ms stall every ~4 s on average (N = 0: pass-through).
//   --server-src / --project-dir let you run a different checkout (e.g. `git archive HEAD` of the server and project) as a
//   positive control: the pre-fix server is expected to fail under latency.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { startDelayProxy } from './delayproxy.mjs';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { crop, diffStats, launchBrowser, openPlayer, readStage, sleep } from '../e2e/harness.mjs';
import { makeComparison } from '../demo/compare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const { values: opt } = parseArgs({
  options: {
    latencies: { type: 'string', default: '0,80,200' },
    rounds: { type: 'string', default: '3' },
    pages: { type: 'string', default: 'fixture,hn' },
    scenarios: { type: 'string', default: 'all' },
    out: { type: 'string', default: '/tmp/latency-stress' },
    'server-src': { type: 'string', default: path.join(repo, 'server/src') },
    'project-dir': { type: 'string' },
    quiet: { type: 'string', default: '2200' },
    verbose: { type: 'boolean', default: false },
    'bad-pct': { type: 'string', default: '1.0' },
    'down-kbps': { type: 'string', default: '0' }, // server -> player bandwidth, KiB/s (0 = unlimited)
    'stall-ms': { type: 'string', default: '300' },
    'shot-delay': { type: 'string', default: '0' }, // extra ms between taking a screenshot and handing it back (slow encode/decode on a busy host)
    'ack-timeout': { type: 'string' }, // LiveSession ackTimeoutMs override
  },
});
fs.mkdirSync(opt.out, { recursive: true });
const srcDir = path.resolve(opt['server-src']);
const imp = (f) => import(pathToFileURL(path.join(srcDir, f)).href);
const { startCloudServer } = await imp('cloud.js');
const { LiveSession } = await imp('live.js');
const { closeBrowser } = await imp('session.js');
const { parseUpstream } = await imp('events.js');

const BAR = 48;
const TOGGLE = [862, 24];
const t0 = performance.now();
const now = () => performance.now() - t0;
const stamp = (t = now()) => `${(t / 1000).toFixed(2).padStart(7)}s`;

// ---------------------------------------------------------------------------------------------- fixture pages
// A responsive page (different layout below 600 px: Small mode is a real reflow, not just a scaling), long enough to be a
// "big page", plus /slow whose big image arrives 900 ms late (the page is still drawing while the user clicks).
function fixtureHtml(title, slow) {
  const blocks = [];
  for (let i = 0; i < 60; i++) {
    const hue = (i * 37) % 360;
    blocks.push(`<section style="background:hsl(${hue} 70% 85%)"><h2>${title} ${i}</h2><p>${'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(4)}</p><div class="chips">${[0, 1, 2, 3, 4, 5].map((j) => `<i style="background:hsl(${(hue + j * 40) % 360} 80% 50%)"></i>`).join('')}</div></section>`);
  }
  return `<!doctype html><meta charset=utf-8><title>${title}</title><style>
body{margin:0;font:14px/1.4 sans-serif;background:#fff;color:#111}
header{background:#1a3c6e;color:#fff;padding:14px 20px;font-size:22px}
main{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;padding:8px}
section{padding:10px;border:1px solid #333}.chips i{display:inline-block;width:40px;height:20px;margin-right:4px}
@media (max-width:600px){main{grid-template-columns:1fr}header{font-size:14px;background:#a02020}}
</style><header>${title} - ${slow ? 'slow image' : 'static'}</header>${slow ? '<img src="/big.svg" width="100%" height="500">' : ''}<main>${blocks.join('')}</main>`;
}
const bigSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="500"><defs><linearGradient id="g"><stop offset="0" stop-color="#f33"/><stop offset="1" stop-color="#36f"/></linearGradient></defs><rect width="1200" height="500" fill="url(#g)"/><circle cx="300" cy="250" r="180" fill="#fc0"/></svg>`;
// /anim: something on the page changes all the time (ticker, spinner), like an ad, a video or a live blog. The server is then
// capturing continuously, so a Small/Full click always lands while a screenshot is in flight.
const animHtml = `<!doctype html><meta charset=utf-8><title>Anim</title><style>body{margin:0;font:16px sans-serif}
#bar{height:30px;background:#c33;position:relative;overflow:hidden}#dot{position:absolute;top:4px;width:22px;height:22px;background:#fff;border-radius:50%}
#t{font-size:40px;padding:10px}.g{height:300px;background:#fc0}@media(max-width:600px){#bar{background:#33c}}</style>
<div id=bar><div id=dot></div></div><div id=t></div><div class=g></div><div class=g style="background:#9c9"></div>
<script>let n=0;setInterval(()=>{if(document.documentElement.dataset.freeze)return;n++;dot.style.left=(n*7%innerWidth)+'px';t.textContent='tick '+n+' w='+innerWidth},50)</script>`;
const fixtureServer = http.createServer((req, res) => {
  if (req.url.startsWith('/anim')) return (res.writeHead(200, { 'content-type': 'text/html' }), res.end(animHtml));
  if (req.url.startsWith('/big.svg')) return setTimeout(() => (res.writeHead(200, { 'content-type': 'image/svg+xml' }), res.end(bigSvg)), 900);
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(fixtureHtml(req.url.startsWith('/slow') ? 'Slow' : 'Fixture', req.url.startsWith('/slow')));
});
await new Promise((r) => fixtureServer.listen(0, '127.0.0.1', r));
const FIX = `http://127.0.0.1:${fixtureServer.address().port}`;
const PAGES = {
  fixture: `${FIX}/`,
  slow: `${FIX}/slow`,
  anim: `${FIX}/anim`,
  hn: 'https://news.ycombinator.com/',
  hnnew: 'https://news.ycombinator.com/newest',
};

// ---------------------------------------------------------------------------------------------- the project
const projectDir = opt['project-dir'] ? path.resolve(opt['project-dir']) : undefined;
const sb3 = buildBrowserProject({ projectDirOverride: projectDir });
const browser = await launchBrowser();

// ---------------------------------------------------------------------------------------------- one run per latency
const results = []; // {latency, scenario, round, page, ok, problems:[], ...}

async function runLatency(latency) {
  const timeline = [];
  const note = (kind, text) => {
    timeline.push({ t: now(), kind, text });
    if (opt.verbose) console.log(stamp(), kind.padEnd(6), text);
  };
  let live;
  let lastFrame = null;
  let lastEvent = null;
  let quietAt = now();
  let highest = 0;
  const server = await startCloudServer({
    port: 0,
    onConnection: (conn) => {
      const origSend = conn.send.bind(conn);
      conn.send = (updates) => {
        const f0 = [...updates].find?.(([n]) => /^☁ f\d$/.test(n));
        const seq = [...updates].find?.(([n]) => n === '☁ seq');
        if (f0 && f0[1].length >= 10 && f0[1][0] === '1') {
          const p = f0[1];
          lastFrame = { seq: Number(seq?.[1]), W: Number(p.slice(1, 5)), H: Number(p.slice(5, 9)), flags: Number(p[9]), digits: p.length };
          note('frame', `seq=${lastFrame.seq} ${lastFrame.W}x${lastFrame.H} flags=${lastFrame.flags} digits=${lastFrame.digits}`);
          quietAt = now();
        }
        return origSend(updates);
      };
      conn.on('set', (name, value) => {
        if (name !== '☁ ev') return;
        const { events } = parseUpstream(value);
        const maxId = events.reduce((m, e) => Math.max(m, e.id), 0);
        if (maxId > 0 && maxId < highest) highest = 0;
        for (const e of events) {
          if (e.id <= highest) continue;
          highest = e.id;
          lastEvent = e;
          quietAt = now();
          note('ev', `#${e.id} ${e.type}${e.args.length ? ',' + e.args.join(',') : ''}`);
        }
      });
      live = new LiveSession(conn, {
        sessionOptions: { allowPrivateNetworks: true },
        ...(opt['ack-timeout'] ? { ackTimeoutMs: Number(opt['ack-timeout']) } : {}),
        log: (...a) => note('server', a.join(' ')),
      });
    },
  });
  const proxy = await startDelayProxy({
    targetPort: server.port,
    latencyMs: latency,
    jitterMs: latency / 2,
    stallMs: latency > 0 ? Number(opt['stall-ms']) : 0,
    downKBps: Number(opt['down-kbps']),
    stallEveryMs: 4000,
  });
  const { context, page, canvas, errors } = await openPlayer(browser, sb3, proxy.port);

  // ---- helpers
  const click = async (x, y) => {
    const box = await canvas.boundingBox();
    note('click', `(${x},${y})${x === TOGGLE[0] && y === TOGGLE[1] ? ' TOGGLE' : ''}`);
    quietAt = now();
    await page.mouse.click(box.x + x, box.y + y);
  };
  const toggle = () => click(...TOGGLE);

  /** Wait until nothing was sent or received for `quiet` ms and the server has nothing queued or in flight. */
  async function settled(quiet = Number(opt.quiet), limit = 60000) {
    const deadline = now() + limit;
    while (now() < deadline) {
      await sleep(100);
      const busy = live.inFlight || live.queue.length || live.capturing || live.needCapture || live.refineQueue.length;
      if (busy) quietAt = now();
      else if (live.stats.frames > 0 && now() - quietAt > quiet) return true;
    }
    return false;
  }

  const labelRegion = (stage) => cropRect(stage, 822, 8, 80, 32);
  function cropRect(stage, x, y, w, h) {
    const out = new Uint8Array(w * h * 3);
    for (let r = 0; r < h; r++) out.set(stage.data.subarray(((y + r) * stage.W + x) * 3, ((y + r) * stage.W + x + w) * 3), r * w * 3);
    return out;
  }
  const mad = (a, b) => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
    return s / a.length;
  };
  const templates = {};
  /** 'full' = the project asks for the 960 scene (its button says "Small"), 'small' = 480 scene (button says "Full"). */
  const projectMode = (stage) => {
    const r = labelRegion(stage);
    const dF = mad(r, templates.full);
    const dS = mad(r, templates.small);
    return { mode: dF <= dS ? 'full' : 'small', dF, dS };
  };
  const serverMode = () => (live.W >= 900 ? 'full' : 'small');

  /** Fraction of aligned 2x2 blocks of the drawn page area that are uniform (1.0 = drawn at k=2, text pages at k=1 are lower). */
  function blockiness(drawn, W, H) {
    let uni = 0;
    let n = 0;
    for (let y = 0; y + 1 < H; y += 2)
      for (let x = 0; x + 1 < W; x += 2) {
        const o = (y * W + x) * 3;
        const o2 = o + W * 3;
        n++;
        let same = true;
        for (let c = 0; c < 3 && same; c++) same = drawn[o + c] === drawn[o + 3 + c] && drawn[o + c] === drawn[o2 + c] && drawn[o + c] === drawn[o2 + 3 + c];
        if (same) uni++;
      }
    return uni / n;
  }

  let step = 0;
  let lastNav = null;
  let navCount = 0;
  async function check(label, ctx) {
    const idx0 = timeline.length;
    // an animated page never goes quiet: freeze it for the check, and let it run again afterwards
    // (patchright evaluates in an isolated world, so the page is steered through a DOM attribute, which both worlds share)
    const anim = async (on) => {
      for (let i = 0; i < 25; i++) {
        const pg = live.session.page;
        const r = await pg.evaluate((o) => (document.getElementById('t') ? (o ? delete document.documentElement.dataset.freeze : (document.documentElement.dataset.freeze = '1'), 'ok') : 'none'), on).catch(() => 'err');
        if (r === 'ok' || lastNav !== 'anim') return; // the anim page is still loading: wait for it
        await sleep(200);
      }
    };
    await anim(false);
    const ok = await settled();
    await sleep(500); // the project may still be drawing the last frame
    const stage = await readStage(canvas);
    const W = live.W;
    const H = live.H;
    const f = Math.max(1, Math.round(stage.W / W));
    const problems = [];
    const state = () => `inFlight=${live.inFlight} queue=${live.queue.length} refine=${live.refineQueue.length} capturing=${live.capturing} needCapture=${live.needCapture} forceFull=${live.forceFull} mismatches=${live.sizeMismatches} seq=${live.seq} W=${live.W}`;
    if (!ok) problems.push(`did not settle in 60 s: ${state()}; page url ${live.session.page.url()}`);
    if (live.inFlight) problems.push(`server still waits for ack of frame ${live.inFlight}`);
    const pm = projectMode(stage);
    const sm = serverMode();
    if (pm.mode !== sm) problems.push(`SCENE SIZE: project asked for ${pm.mode} (label diffs full=${pm.dF.toFixed(1)} small=${pm.dS.toFixed(1)}) but server renders ${W}x${H} (${sm})`);
    if (lastFrame && (lastFrame.W !== W || lastFrame.H !== H)) problems.push(`last frame header ${lastFrame.W}x${lastFrame.H} != server scene ${W}x${H}`);
    const drawn = crop(stage.data, stage.W, BAR, H * f);
    let believed = live.sent;
    const believed0 = believed; // scene-sized, before any 2x upscale
    let st = { mae: NaN, badPct: NaN };
    if (!believed || believed.length !== W * H * 3) {
      problems.push('server has no picture of the current size');
    } else {
      if (f > 1) {
        const up = new Uint8Array(W * f * H * f * 3);
        for (let y = 0; y < H * f; y++)
          for (let x = 0; x < W * f; x++) {
            const src = (Math.floor(y / f) * W + Math.floor(x / f)) * 3;
            up.set(believed.subarray(src, src + 3), (y * W * f + x) * 3);
          }
        believed = up;
      }
      st = diffStats(drawn, believed);
      if (st.badPct > Number(opt['bad-pct'])) problems.push(`PIXELS: ${st.badPct.toFixed(2)}% of the page area differs from what the server sent (mean ${st.mae.toFixed(2)})`);
    }
    // ground truth: a fresh screenshot of the page NOW must equal what the server believes it sent (catches a server that settled
    // on a stale or half-reflowed capture, which the stage-vs-belief comparison above cannot see)
    let truthBad = NaN;
    try {
      const truth = await Promise.race([live.session.screenshot(), sleep(15000).then(() => { throw new Error('screenshot hung (> 15 s)'); })]);
      if (truth.W !== W || truth.H !== H) problems.push(`STALE BELIEF: the page is ${truth.W}x${truth.H} but the server scene is ${W}x${H}`);
      else if (believed0 && believed0.length === truth.rgb.length) {
        truthBad = diffStats(truth.rgb, believed0).badPct;
        if (truthBad > Number(opt['bad-pct'])) problems.push(`STALE BELIEF: ${truthBad.toFixed(2)}% of a fresh screenshot differs from what the server sent`);
      }
    } catch (e) {
      problems.push(`ground-truth screenshot failed: ${e.message}`);
    }
    const blocky = blockiness(drawn, W * f, H * f);
    step++;
    const rec = {
      latency, step, label, ...ctx, ok: problems.length === 0, problems, serverScene: `${W}x${H}`, projectMode: pm.mode, bad: st.badPct, truthBad, mae: st.mae,
      blocky, lastFrame: lastFrame && `${lastFrame.seq}:${lastFrame.W}x${lastFrame.H}f${lastFrame.flags}`, lastEvent: lastEvent && `#${lastEvent.id} ${lastEvent.type},${lastEvent.args}`,
    };
    results.push(rec);
    console.log(`${stamp()} lat=${String(latency).padStart(3)} ${label.padEnd(34)} server=${W}x${H} project=${pm.mode} bad=${Number.isNaN(st.badPct) ? '  n/a' : st.badPct.toFixed(2)}% ${rec.ok ? 'ok' : 'FAIL'}`);
    if (!rec.ok) {
      for (const p of problems) console.log(`      ! ${p}`);
      const tag = `L${latency}-${String(step).padStart(3, '0')}-${label.replace(/\W+/g, '_')}`;
      const lines = timeline.slice(Math.max(0, idx0 - 60)).map((e) => `${stamp(e.t)} ${e.kind.padEnd(6)} ${e.text}`);
      fs.writeFileSync(path.join(opt.out, `${tag}.timeline.txt`), `${label}\n${problems.join('\n')}\n\n${lines.join('\n')}\n`);
      for (const l of lines.slice(-40)) console.log('        ' + l);
      if (believed && believed.length === W * f * H * f * 3) {
        const raw = (b) => sharp(Buffer.from(b.buffer, b.byteOffset, b.length), { raw: { width: W * f, height: H * f, channels: 3 } }).png().toBuffer();
        await makeComparison(await raw(believed), await raw(drawn), path.join(opt.out, tag)).catch(() => {});
      }
      await fs.promises.writeFile(path.join(opt.out, `${tag}-stage.png`), stage.png);
    }
    await anim(true);
    return rec;
  }

  // ---- screenshot tracing (the session object exists once the project's first `h` arrived)
  const hookScreenshots = () => {
    const sess = live.session;
    const orig = sess.screenshot.bind(sess);
    let n = 0;
    sess.screenshot = async () => {
      const id = ++n;
      const t = now();
      const watchdog = setTimeout(() => note('server', `screenshot #${id} STILL RUNNING after 3 s`), 3000);
      try {
        const r = await orig();
        if (Number(opt['shot-delay'])) await sleep(Number(opt['shot-delay']) * (0.5 + Math.random()));
        if (now() - t > 1500) note('server', `screenshot #${id} took ${(now() - t).toFixed(0)} ms`);
        return r;
      } finally {
        clearTimeout(watchdog);
      }
    };
  };

  // ---- start up and learn the label templates
  await settled(2500, 120000);
  hookScreenshots();
  await sleep(800);
  templates.full = labelRegion(await readStage(canvas)); // at start the project is in full mode and shows "Small"
  await toggle();
  await settled(2500);
  await sleep(500);
  templates.small = labelRegion(await readStage(canvas));
  await toggle();
  await settled(2500);
  if (mad(templates.full, templates.small) < 5) throw new Error('could not learn the Small/Full label templates');

  const goto = async (name) => {
    note('nav', name);
    lastNav = name;
    // cache-buster: navigating to the URL the page is already on makes Chromium treat it as a reload, and a CDP screenshot issued
    // during that hangs forever (see docs/latency-findings.md, "capture hang"); that is a different bug, so keep it out of here.
    const u = PAGES[name] + (PAGES[name].includes('?') ? '&' : '?') + `r=${++navCount}`;
    live.session.navigate(u).catch(() => {});
    quietAt = now();
  };
  const pages = opt.pages.split(',');
  const other = (p) => (p === pages[0] ? pages[1] ?? pages[0] : pages[0]);
  const rnd = (a, b) => a + Math.random() * (b - a);

  const SCENARIOS = {
    // one click with the page settled, 4 times (Small, Full, Small, Full)
    single: async (page0, round) => {
      for (let i = 0; i < 4; i++) {
        await toggle();
        await check(`single click #${i + 1}`, { scenario: 'single', round, page: page0 });
      }
    },
    // two clicks (Small->Full or Full->Small and back), gap 40..250 ms
    double: async (page0, round) => {
      for (let i = 0; i < 2; i++) {
        await toggle();
        await sleep(rnd(40, 250));
        await toggle();
        await check(`double click #${i + 1}`, { scenario: 'double', round, page: page0 });
      }
    },
    // three clicks in a row, 40..150 ms apart: net effect is one toggle
    triple: async (page0, round) => {
      for (let i = 0; i < 2; i++) {
        await toggle();
        await sleep(rnd(40, 150));
        await toggle();
        await sleep(rnd(40, 150));
        await toggle();
        await check(`triple click #${i + 1}`, { scenario: 'triple', round, page: page0 });
      }
    },
    // navigate to another big page and click a bit later, while it is still drawing
    drawing: async (page0, round) => {
      for (const delay of [150, 500, 1200]) {
        await goto(other(page0));
        await sleep(delay);
        await toggle();
        await check(`toggle ${delay} ms after navigating`, { scenario: 'drawing', round, page: page0 });
      }
    },
    // slow page: its big image arrives 900 ms after the DOM; click Small/Full right in the middle of that
    slowpage: async (page0, round) => {
      for (const delay of [300, 900, 1100]) {
        await goto('slow');
        await sleep(delay);
        await toggle();
        await sleep(rnd(100, 400));
        await toggle();
        await check(`slow page, 2 toggles from +${delay} ms`, { scenario: 'slowpage', round, page: 'slow' });
      }
    },
    // click immediately after navigating, then again once the first frame is out
    afternav: async (page0, round) => {
      for (let i = 0; i < 2; i++) {
        await goto(other(page0));
        await toggle();
        await sleep(rnd(200, 800));
        await toggle();
        await check(`toggle at nav + toggle again #${i + 1}`, { scenario: 'afternav', round, page: page0 });
      }
    },
    // random bursts: 5 toggles with random gaps, sometimes a page click or navigation in between
    random: async (page0, round) => {
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 5; j++) {
          const r = Math.random();
          if (r < 0.12) await goto(other(page0));
          else if (r < 0.25) await click(rnd(100, 800), rnd(100, 600));
          else await toggle();
          await sleep(rnd(30, 700));
        }
        await check(`random burst #${i + 1}`, { scenario: 'random', round, page: page0 });
      }
    },
  };
  const wanted = opt.scenarios === 'all' ? Object.keys(SCENARIOS) : opt.scenarios.split(',');
  for (let round = 1; round <= Number(opt.rounds); round++) {
    const p = pages[(round - 1) % pages.length];
    await goto(p);
    await check(`round ${round} load ${p}`, { scenario: 'load', round, page: p });
    for (const s of wanted) {
      await SCENARIOS[s](p, round);
      await goto(p);
      await settled(Number(opt.quiet), 8000); // (an animated page never goes quiet: do not wait for it)
    }
  }
  fs.writeFileSync(path.join(opt.out, `timeline-L${latency}.txt`), timeline.map((e) => `${stamp(e.t)} ${e.kind.padEnd(6)} ${e.text}`).join('\n') + '\n');
  const lines = timeline.filter((e) => e.kind === 'server' && /no ack|screenshot is/.test(e.text)).length;
  console.log(`${stamp()} lat=${latency} done: proxy ${JSON.stringify(proxy.stats)}, server log lines about ack timeouts / wrong-size screenshots: ${lines}, page errors: ${errors.length}`);
  await context.close();
  live?.close();
  await proxy.close();
  await server.close();
}

for (const lat of opt.latencies.split(',').map(Number)) {
  try {
    await runLatency(lat);
  } catch (e) {
    console.log(`lat=${lat} aborted: ${e.stack}`);
    results.push({ latency: lat, ok: false, problems: [`aborted: ${e.message}`], label: 'abort' });
  }
}

// ---------------------------------------------------------------------------------------------- summary
console.log('\n=== summary (failure rate per check, after settle) ===');
for (const lat of [...new Set(results.map((r) => r.latency))]) {
  const rs = results.filter((r) => r.latency === lat);
  const bad = rs.filter((r) => !r.ok);
  const by = {};
  for (const r of rs) {
    const k = r.scenario ?? 'abort';
    by[k] ??= { n: 0, bad: 0 };
    by[k].n++;
    if (!r.ok) by[k].bad++;
  }
  console.log(`latency ${String(lat).padStart(3)} ms: ${bad.length}/${rs.length} checks failed (${((100 * bad.length) / Math.max(1, rs.length)).toFixed(1)}%)   ` + Object.entries(by).map(([k, v]) => `${k} ${v.bad}/${v.n}`).join('  '));
  const kinds = {};
  for (const r of bad) for (const p of r.problems) kinds[p.split(':')[0]] = (kinds[p.split(':')[0]] ?? 0) + 1;
  if (bad.length) console.log('    problem kinds: ' + JSON.stringify(kinds));
}
fs.writeFileSync(path.join(opt.out, 'results.json'), JSON.stringify(results, null, 1));
console.log(`details in ${opt.out}`);
await browser.close();
fixtureServer.close();
await closeBrowser();
process.exit(results.some((r) => !r.ok) ? 1 : 0);
