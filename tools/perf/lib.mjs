// Shared helpers for the perf tools: instrumented session, fixture server, instrumented player page, statistics.
// Nothing in server/src is modified: we subclass BrowserSession (screenshot timing), wrap conn.send and listen to
// conn 'set'. See docs/perf.md.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { BrowserSession } from '../../server/src/session.js';
import { launchBrowser, sleep } from '../e2e/harness.mjs';

export { launchBrowser, sleep };
export const here = path.dirname(fileURLToPath(import.meta.url));
export const now = () => performance.timeOrigin + performance.now(); // wall-clock ms, sub-ms precision, same clock as Chromium's
export const BAR = 48;
export const PROJECT_ID = 1000000001;

// ------------------------------------------------------------------------------------------------ statistics
export const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : NaN);
export const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
export const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((a.length * p) / 100))] : NaN);
export const f1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : '-');

// ------------------------------------------------------------------------------------------------ fixtures
export function startFixtures(dir = path.join(here, 'fixtures')) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      const file = path.join(dir, p === '/' ? 'flat.html' : p);
      if (!file.startsWith(dir) || !fs.existsSync(file)) {
        res.writeHead(404).end('nf');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(fs.readFileSync(file));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, url: (p) => `http://127.0.0.1:${srv.address().port}${p}`, close: () => srv.close() }));
  });
}

// ------------------------------------------------------------------------------------------------ payload statistics
/** {groups, rects} of a frame payload (docs/protocol.md). */
export function payloadStats(p) {
  let i = 10;
  let groups = 0;
  let rects = 0;
  while (i < p.length) {
    const n = Number(p.slice(i + 12, i + 17));
    groups++;
    rects += n;
    i += 17 + n * 12;
  }
  return { groups, rects };
}

// ------------------------------------------------------------------------------------------------ instrumented session
/** BrowserSession whose screenshot() is split into the page.screenshot call and the sharp decode, with timestamps. */
export class TimedSession extends BrowserSession {
  constructor(opts, rec) {
    super(opts);
    this.rec = rec;
    this.on('dirty', () => rec.dirty.push(now()));
  }

  async screenshot() {
    const page = this.page;
    const t0 = now();
    const png = await page.screenshot({ type: 'png', timeout: 5000, animations: 'allow', caret: 'hide' });
    const t1 = now();
    const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const t2 = now();
    const rgb = new Uint8Array(data.buffer, data.byteOffset, data.length);
    this.rec.caps.push({ t0, t1, t2, pngBytes: png.length });
    if (this.rec.keepShots && this.rec.shots.length < this.rec.keepShots) this.rec.shots.push(rgb);
    return { W: info.width, H: info.height, rgb };
  }
}

export function newRec() {
  return { dirty: [], caps: [], shots: [], keepShots: 0, frames: [], acks: [], events: [], t0: now() };
}

/** Wrap the cloud connection so every f0/seq send and every ack/event is timestamped into rec. */
export function instrumentConn(conn, rec) {
  const send = conn.send.bind(conn);
  conn.send = (updates) => {
    const t = now();
    const pairs = Array.isArray(updates) ? updates : Object.entries(updates);
    const f0 = pairs.find(([n]) => n === '☁ f0');
    const seq = pairs.find(([n]) => n === '☁ seq');
    if (f0 && seq && Number(seq[1]) > 0) {
      const s = payloadStats(String(f0[1]));
      if (process.env.PLOG) console.error('[send]', seq[1], String(f0[1]).length, new Error().stack.split('\n')[2].trim().slice(0, 90));
      rec.frames.push({ seq: Number(seq[1]), tSend: t, digits: String(f0[1]).length, ...s, capIdx: rec.caps.length - 1, clear: String(f0[1])[9] === '1' });
    }
    return send(updates);
  };
  conn.on('set', (name, value) => {
    if (name !== '☁ ev') return;
    const t = now();
    for (const m of String(value).matchAll(/(?:^|¦)(\d+),(\w+)(?:,([^¦]*))?/g)) {
      const id = Number(m[1]);
      if (!rec.seenIds) rec.seenIds = new Set();
      if (rec.seenIds.has(id)) continue;
      rec.seenIds.add(id);
      if (m[2] === 'a') rec.acks.push({ seq: Number(m[3]), t });
      else rec.events.push({ type: m[2], arg: m[3], t });
    }
  });
}

// ------------------------------------------------------------------------------------------------ player page
async function mockScratchProject(context, sb3) {
  const cors = { 'access-control-allow-origin': '*' };
  await context.route('https://trampoline.turbowarp.org/api/projects/*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify({
        id: PROJECT_ID, title: 'perf', description: '', instructions: '', visibility: 'visible', public: true, comments_allowed: true, is_published: true,
        author: { id: 1, username: 'tester', scratchteam: false, history: { joined: '2020-01-01T00:00:00.000Z' }, profile: { id: null, images: {} } },
        image: '', images: {},
        history: { created: '2020-01-01T00:00:00.000Z', modified: '2020-01-01T00:00:00.000Z', shared: '2020-01-01T00:00:00.000Z' },
        stats: { views: 0, loves: 0, favorites: 0, remixes: 0 }, remix: { parent: null, root: null }, project_token: 'faketoken',
      }),
    }),
  );
  await context.route('https://projects.scratch.mit.edu/*', (route) => route.fulfill({ status: 200, contentType: 'application/octet-stream', headers: cors, body: sb3 }));
}

// Runs in the player page before anything else: timestamps every WebSocket message in and out.
const WS_HOOK = `(() => {
  const now = () => performance.timeOrigin + performance.now();
  const log = (window.__wsLog = []);
  window.__raf = 0;
  (function rafLoop() { window.__raf++; requestAnimationFrame(rafLoop); })();
  const stalls = (window.__stalls = []);
  let lastTick = performance.now();
  setInterval(() => {
    const n = performance.now();
    if (n - lastTick > 80) stalls.push({ tEnd: performance.timeOrigin + n, gap: n - lastTick });
    lastTick = n;
  }, 16);
  const OrigWS = window.WebSocket;
  window.WebSocket = class extends OrigWS {
    constructor(...a) {
      super(...a);
      this.addEventListener('message', (e) => {
        const d = typeof e.data === 'string' ? e.data : '';
        const seqs = [...d.matchAll(/"name":"☁ seq","value":"(\\d+)"/g)].map((m) => Number(m[1]));
        log.push({ d: 'i', t: now(), n: d.length, seq: seqs.length ? Math.max(...seqs) : 0 });
      });
    }
    send(d) {
      if (typeof d === 'string') {
        let ack = 0;
        for (const m of d.matchAll(/,a,(\\d+)/g)) ack = Math.max(ack, Number(m[1]));
        const t = now();
        let drain = 0;
        if (ack && window.__drainOn) {
          const c = document.querySelector('canvas');
          const gl = c && (c.getContext('webgl2') || c.getContext('webgl'));
          if (gl) {
            const t1 = performance.now();
            gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
            drain = performance.now() - t1;
          }
        }
        log.push({ d: 'o', t, n: d.length, ack, drain, ev: d.length < 300 ? d : '' });
      }
      return super.send(d);
    }
  };
})();`;

export async function openPlayer(browser, sb3, cloudPort, { stageW = 960, stageH = 720, start = true, extraInit = '' } = {}) {
  const context = await browser.newContext({ viewport: { width: stageW, height: stageH + 60 } });
  await mockScratchProject(context, sb3);
  await context.addInitScript(() => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      if (typeof type === 'string' && type.startsWith('webgl')) attrs = { ...attrs, preserveDrawingBuffer: true };
      return orig.call(this, type, attrs);
    };
  });
  await context.addInitScript(WS_HOOK);
  if (extraInit) await context.addInitScript(extraInit);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`https://turbowarp.org/${PROJECT_ID}/embed?cloud_host=ws://127.0.0.1:${cloudPort}`, { waitUntil: 'load' });
  const canvas = page.locator('canvas').first();
  await canvas.waitFor({ state: 'visible', timeout: 60000 });
  for (let i = 0; i < 3; i++) {
    const box = await canvas.boundingBox();
    if (Math.round(box.width) === stageW && Math.round(box.height) === stageH) break;
    const vp = page.viewportSize();
    await page.setViewportSize({ width: vp.width + (stageW - Math.round(box.width)), height: vp.height + (stageH - Math.round(box.height)) });
    await sleep(500);
  }
  if (start) await page.locator('[class*=green-flag_green-flag_]').first().click();
  return { context, page, canvas, errors };
}

export const readWsLog = (page) => page.evaluate(() => window.__wsLog.splice(0));

/** Pixels of the stage (RGB) as the player drew them. */
export async function readStageRgb(canvas) {
  const dataUrl = await canvas.evaluate((c) => c.toDataURL('image/png'));
  const png = Buffer.from(dataUrl.split(',')[1], 'base64');
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, W: info.width, H: info.height };
}

/** Join the server records and the page's WebSocket log into one row per frame (all times are absolute ms). */
export function joinFrames(rec, wsLog) {
  const recvBySeq = new Map();
  for (const m of wsLog) if (m.d === 'i' && m.seq > 0 && !recvBySeq.has(m.seq)) recvBySeq.set(m.seq, m.t);
  const outs = wsLog.filter((m) => m.d === 'o');
  const rows = [];
  let prevAck = null;
  let prevCap = -2;
  for (const f of rec.frames) {
    const firstOfCapture = f.capIdx !== prevCap;
    prevCap = f.capIdx;
    const cap = rec.caps[f.capIdx];
    const tRecv = recvBySeq.get(f.seq);
    const out = outs.find((o) => o.ack >= f.seq);
    const ack = rec.acks.find((a) => a.seq >= f.seq);
    const prevOut = out ? [...outs].reverse().find((o) => o.t < out.t) : null;
    rows.push({
      seq: f.seq, rects: f.rects, digits: f.digits, clear: f.clear,
      tSend: f.tSend, tRecv, tOut: out?.t, tAck: ack?.t,
      png: cap ? cap.t1 - cap.t0 : NaN,
      dec: cap ? cap.t2 - cap.t1 : NaN,
      diffEnc: cap && firstOfCapture && f.tSend > cap.t2 ? f.tSend - cap.t2 : NaN, // only for the first frame of a capture (the others waited for an ack)
      capEnd: cap?.t2,
      ws: tRecv ? tRecv - f.tSend : NaN,
      project: tRecv && out ? out.t - tRecv : NaN,
      ret: out && ack ? ack.t - out.t : NaN,
      roundtrip: ack ? ack.t - f.tSend : NaN,
      gapToPrevAck: prevAck && ack ? ack.t - prevAck : NaN,
      sinceLastUpstream: prevOut && out ? out.t - prevOut.t : NaN,
      waitBeforeCap: cap && prevAck ? cap.t0 - prevAck : NaN,
    });
    if (ack) prevAck = ack.t;
  }
  return rows;
}

/** Wait until the live session is idle (nothing in flight, nothing queued) for `quietMs`. */
export async function waitIdle(live, rec, { quietMs = 1500, timeoutMs = 120000, minFrames = 0 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastCount = -1;
  let quiet = Date.now();
  while (Date.now() < deadline) {
    await sleep(100);
    const c = rec.frames.length + rec.caps.length;
    if (c !== lastCount || live.inFlight || live.queue.length || live.capturing) {
      lastCount = c;
      quiet = Date.now();
    } else if (Date.now() - quiet > quietMs && rec.frames.length >= minFrames) return true;
  }
  return false;
}

/** ms the page needs to execute all pending WebGL work (software GL queues pen draws; readPixels blocks until done). */
export const gpuBacklog = (canvas) =>
  canvas.evaluate((c) => {
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    const t = performance.now();
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    return performance.now() - t;
  });
export { loadavg } from 'node:os';

export const readStalls = (page) => page.evaluate(() => window.__stalls.splice(0));
/** Machine speed probe: ms for a fixed CPU loop (compare between runs; ~25 ms on an idle machine of this class). */
export function cpuProbe() {
  const t = performance.now();
  let x = 0;
  for (let i = 0; i < 4e7; i++) x = (x + i * 7) % 1000003;
  return { ms: performance.now() - t, x };
}
