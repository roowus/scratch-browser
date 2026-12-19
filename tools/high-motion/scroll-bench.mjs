// Measurement for docs/high-motion.md: digits/frame, payloads/update and (for the video page)
// sustainable updates/s on the real capture -> diff -> encode path, for a 100 px / 500 px scroll
// and a video-like canvas page. Offline (no Scratch project): what is measured is DIFF SIZE and
// SPLIT, which is what the project then draws payload by payload (the bands).
//
//   node tools/high-motion/scroll-bench.mjs [--url ...] [--seconds 8] [--viewport 960x672]
import path from 'node:path';
import http from 'node:http';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { diffToRuns, diffShiftedRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';

const { values: opt } = parseArgs({
  options: {
    url: { type: 'string', default: 'fixture' },
    seconds: { type: 'string', default: '0' },
    viewport: { type: 'string', default: '960x672' },
    scrolls: { type: 'string', default: '100,500' },
  },
});
const [VW, VH] = opt.viewport.split('x').map(Number);
const ROOT = path.resolve('tools/perf/fixtures');
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/video')) {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><style>body{margin:0;background:#000}canvas{display:block}</style>
<canvas id=c width=${VW} height=${VH}></canvas><script>
const ctx = c.getContext('2d'); let t = 0;
function frame() {
  t++;
  const g = ctx.createLinearGradient(0, 0, ${VW}, ${VH});
  g.addColorStop(0, 'hsl(' + (t * 7 % 360) + ',80%,50%)'); g.addColorStop(1, 'hsl(' + (t * 13 % 360) + ',80%,30%)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, ${VW}, ${VH});
  for (let i = 0; i < 40; i++) { ctx.fillStyle = 'hsl(' + ((t * 31 + i * 40) % 360) + ',70%,45%)';
    ctx.fillRect((i * 97 + t * (i % 7 + 1) * 9) % ${VW}, (i * 53 + t * (i % 5 + 1) * 7) % ${VH}, 60, 40); }
  ctx.font = '30px Verdana'; ctx.fillStyle = '#fff'; ctx.fillText('VIDEO ' + t, 20, 40);
  requestAnimationFrame(frame);
}
frame();
</script>`);
    return;
  }
  const name = req.url === '/' ? '/long.html' : req.url.split('?')[0];
  fs.readFile(ROOT + name, (e, d) => {
    if (e) { res.statusCode = 404; res.end('no'); return; }
    res.setHeader('content-type', 'text/html');
    res.end(d);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: VW, height: VH } });
const toRGB = async (buf) => sharp(buf).removeAlpha().raw().toBuffer();
const shot = async () => toRGB(await page.screenshot({ type: 'png' }));

const report = (label, prev, next, dy = 0) => {
  const runs = diffToRuns(prev, next, VW, VH);
  const shifted = dy ? diffShiftedRuns(prev, next, VW, VH, 0, -dy) : null;
  const row = (name, rr) => {
    const pay1M = encodeFrames({ W: VW, H: VH, runs: rr, maxDigits: 1_000_000 });
    const pay3M = encodeFrames({ W: VW, H: VH, runs: rr, maxDigits: 3_000_000 });
    const dig = (ps) => ps.reduce((n, p) => n + p.length, 0);
    console.log(`  ${name}: runs=${rr.length} digits=${dig(pay1M)} | payloads @1M=${pay1M.length} @3M=${pay3M.length}`);
    return dig(pay1M);
  };
  console.log(label);
  row('plain diff (today)', runs);
  if (shifted) row('shifted diff (dy=' + dy + ')', shifted);
};

if (opt.seconds > 0) {
  // ---- video page: sustainable updates/s end to end on the server side
  await page.goto(`http://127.0.0.1:${port}/video.html`);
  await new Promise((r) => setTimeout(r, 500));
  let prev = await shot();
  let frames = 0, digits = 0, runsTotal = 0, maxPay1 = 0, maxPay3 = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < opt.seconds * 1000) {
    const next = await shot();
    const runs = diffToRuns(prev, next, VW, VH);
    if (runs.length) {
      const pay = encodeFrames({ W: VW, H: VH, runs });
      frames++; digits += pay.reduce((n, p) => n + p.length, 0); runsTotal += runs.length;
      maxPay1 = Math.max(maxPay1, encodeFrames({ W: VW, H: VH, runs, maxDigits: 1_000_000 }).length);
      maxPay3 = Math.max(maxPay3, pay.length);
      prev = next;
    }
  }
  const s = opt.seconds;
  console.log(`video page (${s}s): ${frames} updates = ${(frames / s).toFixed(1)}/s, median-free digits/update=${(digits / Math.max(1, frames)) | 0}, runs/update=${(runsTotal / Math.max(1, frames)) | 0}, max payloads/update @1M=${maxPay1} @3M=${maxPay3}`);
} else {
  // ---- scroll measurement on a real page
  await page.goto(opt.url === 'fixture' ? `http://127.0.0.1:${port}/long.html` : opt.url, { waitUntil: 'networkidle' }).catch(() => {});
  await new Promise((r) => setTimeout(r, 700));
  let prev = await shot();
  for (const dy of opt.scrolls.split(',').map(Number)) {
    await page.evaluate((d) => { window.scrollBy({ top: d, behavior: 'instant' }); }, dy);
    await new Promise((r) => setTimeout(r, 300));
    const next = await shot();
    report(`scroll ${dy}px on ${opt.url === 'fixture' ? 'local fixture' : opt.url}`, prev, next, dy);
    prev = next;
  }
}
await browser.close();
server.close();
