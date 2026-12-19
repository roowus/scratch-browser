// Shared helpers for the view-model experiments: browser launch (same driver/stealth path as production), local fixture
// server, pixel statistics.
import http from 'node:http';
import { createRequire } from 'node:module';
const sharp = createRequire(new URL('../../server/package.json', import.meta.url))('sharp');
import { launchBrowser, LAUNCH_OPTIONS } from '../../server/src/session.js';

export { sharp };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One shared Chromium started exactly like production (patchright + stealth args), but without the per-context proxy. */
export async function launch() {
  return launchBrowser({ ...LAUNCH_OPTIONS, proxy: undefined });
}

/** A context + page like BrowserSession.start() creates (viewport WxH, deviceScaleFactor 1). */
export async function newPage(browser, { W = 960, H = 672, screen = { width: 1920, height: 1080 } } = {}) {
  const context = await browser.newContext({ viewport: { width: W, height: H }, screen, deviceScaleFactor: 1, serviceWorkers: 'block', permissions: [] });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  return { context, page, cdp };
}

export function median(a) {
  const s = [...a].sort((x, y) => x - y);
  const n = s.length;
  return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN;
}

export async function decode(png) {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { W: info.width, H: info.height, rgb: new Uint8Array(data.buffer, data.byteOffset, data.length) };
}

// ---- fixtures --------------------------------------------------------------------------------------------------------------

export const SMALL_TEXT = `<!doctype html><meta charset=utf-8><title>small text</title>
<body style="margin:8px;background:#fff;color:#222;font:11px/1.35 Arial,Helvetica,sans-serif">
<h1 style="font:bold 18px Arial">Small text fixture</h1>
${Array.from({ length: 14 }, (_, i) => `<p style="max-width:520px">Paragraph ${i + 1}. The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. <a href="#" style="color:#00e">A link</a>, <b>bold words</b>, <i>italic words</i>, <code style="font:10px monospace">mono 0123456789 {}[]()</code>. Sphinx of black quartz, judge my vow.</p>`).join('\n')}
<table border=1 cellspacing=0 cellpadding=2 style="font-size:9px;border-color:#999"><tr>${Array.from({ length: 12 }, (_, i) => `<td>c${i}</td>`).join('')}</tr><tr>${Array.from({ length: 12 }, (_, i) => `<td>${i * 137}</td>`).join('')}</tr></table>
</body>`;

/** The zoom probe: reports everything a page can see about its viewport. Breakpoints at 300..1200 step 100. */
export const ZOOM_PROBE = `<!doctype html><meta charset=utf-8><title>probe</title>
<style>
body{margin:0;font:16px Arial}
#ruler{position:absolute;left:0;top:0;width:100px;height:10px;background:#f0f}
#grid{position:absolute;left:0;top:20px}
@media (min-width:600px){#bp{background:#0a0}}
</style>
<div id=ruler></div><p id=bp style="margin:30px 0 0 0">breakpoint</p>
<script>
window.probe=()=>{
  const bps={};for(let w=300;w<=1500;w+=100)bps[w]=matchMedia('(min-width:'+w+'px)').matches;
  const r=document.getElementById('ruler').getBoundingClientRect();
  const vv=window.visualViewport;
  return {innerWidth,innerHeight,outerWidth,outerHeight,dpr:devicePixelRatio,clientWidth:document.documentElement.clientWidth,clientHeight:document.documentElement.clientHeight,
    screenW:screen.width,screenH:screen.height,availW:screen.availWidth,vv:vv&&{w:vv.width,h:vv.height,scale:vv.scale,offL:vv.offsetLeft,pageL:vv.pageLeft},
    rulerCssW:r.width,fontPx:getComputedStyle(document.body).fontSize,bps,
    mqResolution:{dppx1:matchMedia('(min-resolution:1dppx)').matches,dppx2:matchMedia('(min-resolution:2dppx)').matches},
    mqDeviceWidth:matchMedia('(min-device-width:'+screen.width+'px)').matches};
};
</script>`;

/** A grid of 20x20 CSS px buttons, each a unique colour (index encoded in RGB), recording clicks. */
export function gridPage(cols, rows, cell = 20) {
  return `<!doctype html><meta charset=utf-8><title>grid</title>
<body style="margin:0;background:#000">
<div id=g style="position:absolute;left:0;top:0;width:${cols * cell}px;height:${rows * cell}px"></div>
<script>
const cols=${cols},rows=${rows},cell=${cell};window.clicks=[];
const g=document.getElementById('g');
for(let i=0;i<cols*rows;i++){const b=document.createElement('div');const id=i+1;
  b.dataset.id=id;b.style.cssText='position:absolute;left:'+(i%cols)*cell+'px;top:'+Math.floor(i/cols)*cell+'px;width:'+cell+'px;height:'+cell+'px;background:rgb('+((id>>8)&255)+','+(id&255)+',128)';g.appendChild(b);}
addEventListener('click',e=>{const t=e.target.dataset&&e.target.dataset.id;clicks.push({id:t?+t:0,cx:e.clientX,cy:e.clientY});},true);
addEventListener('wheel',()=>{},{passive:true});
</script>
<div style="height:20000px"></div>`;
}

export async function startFixtures(extra = {}) {
  const pages = { '/small': SMALL_TEXT, '/probe': ZOOM_PROBE, '/tall': `<!doctype html><body style="margin:0"><div style="height:30000px;background:linear-gradient(#fff,#000)">tall</div>`, ...extra };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = pages[u.pathname];
    const m = /^\/grid-(\d+)-(\d+)$/.exec(u.pathname);
    if (m) body = gridPage(+m[1], +m[2]);
    if (body == null) { res.writeHead(404); return res.end('nope'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(typeof body === 'function' ? body() : body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}
