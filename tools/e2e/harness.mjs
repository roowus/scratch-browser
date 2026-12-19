// Test harness for the scratch/browser e2e test:
//  * FakeServer: a cloud server (server/src/cloud.js) that speaks docs/protocol.md with its OWN minimal encoder/decoder
//    (deliberately independent of server/src/codec.js so the two implementations can be cross-checked),
//  * openPlayer: loads an .sb3 in the REAL turbowarp.org player (mocked fake Scratch project id, the only way TurboWarp
//    connects cloud variables; technique copied from tools/spike/run.mjs),
//  * raster helpers and pixel comparison.
import { chromium } from 'playwright';
import sharp from 'sharp';
import { startCloudServer } from '../../server/src/cloud.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n, w) => String(n).padStart(w, '0');

// ---------------------------------------------------------------------------------------------- encoder
/** groups: [{rgb, h, rects:[{x,y,w}]}] -> payload string (docs/protocol.md "Frame payload").
 *  `sc` sets flags bit2 (value 4, FLAG_SELFCONTAINED): the frame alone reproduces the complete picture
 *  (docs/pipeline.md "Newest-frame-wins"). */
export function encodeFrame({ W, H, clear = false, sc = false, groups }) {
  const out = ['1', pad(W, 4), pad(H, 4), String((clear ? 1 : 0) | (sc ? 4 : 0))];
  for (const g of groups) {
    for (let i = 0; i < g.rects.length || i === 0; i += 99999) {
      const chunk = g.rects.slice(i, i + 99999);
      if (chunk.length === 0) break;
      out.push(pad(g.rgb, 8), pad(g.h ?? 1, 4), pad(chunk.length, 5));
      for (const r of chunk) out.push(pad(r.x, 4), pad(r.y, 4), pad(r.w, 4));
    }
  }
  return out.join('');
}

/** Horizontal runs of the pixels that differ between `prev` (or everything if null) and `cur`, grouped by colour. */
export function diffToGroups(cur, prev, W, H) {
  const byColour = new Map();
  const rgbAt = (b, p) => (b[p * 3] << 16) | (b[p * 3 + 1] << 8) | b[p * 3 + 2];
  for (let y = 0; y < H; y++) {
    let x = 0;
    while (x < W) {
      const p = y * W + x;
      if (prev && rgbAt(prev, p) === rgbAt(cur, p)) {
        x++;
        continue;
      }
      const c = rgbAt(cur, p);
      let e = x + 1;
      while (e < W && rgbAt(cur, y * W + e) === c && !(prev && rgbAt(prev, y * W + e) === c)) e++;
      if (!byColour.has(c)) byColour.set(c, []);
      byColour.get(c).push({ x, y, w: e - x });
      x = e;
    }
  }
  return [...byColour].map(([rgb, rects]) => ({ rgb, h: 1, rects }));
}

// ---------------------------------------------------------------------------------------------- rasters
export function blank(W, H, rgb = 0xffffff) {
  const b = Buffer.alloc(W * H * 3);
  fillRect(b, W, H, 0, 0, W, H, rgb);
  return b;
}
export function fillRect(b, W, H, x, y, w, h, rgb) {
  for (let yy = Math.max(0, y); yy < Math.min(H, y + h); yy++)
    for (let xx = Math.max(0, x); xx < Math.min(W, x + w); xx++) {
      const o = (yy * W + xx) * 3;
      b[o] = (rgb >> 16) & 255;
      b[o + 1] = (rgb >> 8) & 255;
      b[o + 2] = rgb & 255;
    }
}
/** A page-like test scene: flat blocks, vertical stripes, 1px lines and a 1px border on the very edge. */
export function makeScene(W, H) {
  const b = blank(W, H, 0xf5f5f0);
  const sx = W / 960;
  const sy = H / 672;
  const R = (x, y, w, h, c) => fillRect(b, W, H, Math.round(x * sx), Math.round(y * sy), Math.max(1, Math.round(w * sx)), Math.max(1, Math.round(h * sy)), c);
  R(0, 0, 960, 60, 0x1a3c6e); // header
  R(40, 100, 280, 180, 0xe04040);
  R(360, 100, 280, 180, 0x40a040);
  R(680, 100, 240, 180, 0x4060e0);
  for (let i = 0; i < 40; i++) R(40 + i * 8, 320, 4, 120, i % 2 ? 0x202020 : 0xf0c000); // stripes
  for (let i = 0; i < 12; i++) R(40, 470 + i * 14, 400 + ((i * 53) % 300), 6, 0x303030 + i * 0x101010); // "text lines"
  R(600, 470, 320, 160, 0x80d0d0);
  R(610, 480, 1, 140, 0x000000); // 1px vertical line
  R(620, 500, 100, 1, 0x000000); // 1px horizontal line
  R(0, 0, 960, 1, 0xff00ff); // top edge
  R(0, 671, 960, 1, 0xff00ff); // bottom edge
  R(0, 0, 1, 672, 0x00a0a0); // left edge
  R(959, 0, 1, 672, 0x00a0a0); // right edge
  return b;
}

// ---------------------------------------------------------------------------------------------- upstream decoding
const ARGC = { h: 5, a: 1, n: 1, c: 2, d: 2, m: 2, u: 2, z: 1, v: 1, q: 2, s: 3, k: 1, kd: 1, ku: 1, t: 1, b: 0, f: 0, r: 0, x: 3 }; // h: ver,W,H,K,zoom  v: mode  q: colours,jpegQ  x: W,H,last (an old project sends fewer)
/** Parse an `in` value (docs/protocol.md "Upstream events"): "id,type,arg...¦id,type..." */
export function parseIn(value) {
  const out = [];
  for (const raw of value.split('¦')) {
    if (raw === '') continue;
    const m = /^(\d+),([^,]*)(?:,(.*))?$/s.exec(raw);
    if (!m) {
      out.push({ id: NaN, type: '?', args: [], raw });
      continue;
    }
    const n = ARGC[m[2]] ?? 0;
    const args = [];
    let rest = m[3];
    for (let i = 0; i < n; i++) {
      if (rest === undefined) break;
      if (i === n - 1) {
        args.push(rest);
        rest = undefined;
      } else {
        const j = rest.indexOf(',');
        args.push(j < 0 ? rest : rest.slice(0, j));
        rest = j < 0 ? undefined : rest.slice(j + 1);
      }
    }
    out.push({ id: Number(m[1]), type: m[2], args, raw });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- fake server
/** Speaks the ring-buffer protocol (docs/protocol.md): K slots announced by the project's `h`, at most K-1 frames unacked, frame n in slot n mod K. */
export class FakeServer {
  constructor({ autoFrame = true, sceneFn = makeScene } = {}) {
    this.autoFrame = autoFrame; // answer h / x with a full frame
    this.sceneFn = sceneFn;
    this.events = []; // deduplicated, in order
    this.rawWrites = []; // every raw value written to `in`
    this.highest = 0;
    this.evHigh = 0; // highest event id seen (restart detection: the project counts from 1 again on green flag)
    this.gotHello = false;
    this.seq = 0;
    this.acked = 0;
    this.K = 1; // ring slots, from the project's hello
    this.maxUnacked = 0; // most frames ever unacked at once
    this.conn = null;
    this.connections = 0;
    this.viewport = null;
    this.sent = null; // raster the client currently shows
    this.sentFrames = [];
    this.zoom = 100; // page zoom as the server would have it: `z` sets it, `h` resets it
    this.mouse = { down: false, x: -1, y: -1 }; // button state implied by the last d/u (what a real server tracks)
  }
  async start() {
    this.cloud = await startCloudServer({ port: 0, onConnection: (c) => this.#onConnection(c) });
    this.port = this.cloud.port;
  }
  async stop() {
    await this.cloud?.close();
  }
  #onConnection(conn) {
    this.conn = conn;
    this.connections++;
    conn.on('ready', () => conn.send([['☁ f0', '0'], ['☁ seq', '0'], ['☁ ev', ''], ['☁ evk', ''], ['☁ st', '0']]));
    conn.on('set', (name, value) => {
      if (name !== '☁ ev' && name !== '☁ evk') return;
      this.rawWrites.push(`${name === '☁ evk' ? 'k:' : ''}${value}`);
      for (const ev of parseIn(value)) {
        if (!(ev.id > this.highest)) continue; // dedupe by id (one global id sequence across both variables)
        this.highest = ev.id;
        this.events.push(ev);
        this.#handle(ev);
      }
    });
  }
  #handle(ev) {
    this.evHigh = Math.max(this.evHigh, ev.id); // every event: restart detection compares against the highest seen
    if (ev.type === 'a') this.acked = Math.max(this.acked, Number(ev.args[0]));
    if (ev.type === 'z') this.zoom = Number(ev.args[0]);
    if (ev.type === 'd' || ev.type === 'm' || ev.type === 'u') {
      this.mouse = { down: ev.type === 'd' ? true : ev.type === 'u' ? false : this.mouse.down, x: Number(ev.args[0]), y: Number(ev.args[1]) };
    }
    if (ev.type === 'h') {
      // docs/protocol.md: a repeat hello on a healthy session is a KEEP-ALIVE (the project re-hellos every 10 s when frames
      // stop): ignore it unless the ids went back to 1 (a project restart) or this is the first hello on this connection.
      const restarted = ev.id <= this.evHigh;
      this.gotHello = true;
      this.zoom = Number(ev.args[4] ?? 100); // the hello carries the zoom; a restart sends 100
      this.mouse.down = false;
    }
    if (ev.type === 'h' || ev.type === 'x') {
      const [W, H] = ev.type === 'h' ? ev.args.slice(1, 3).map(Number) : ev.args.slice(0, 2).map(Number);
      if (ev.type === 'h') this.K = Number(ev.args[3] ?? 1);
      this.viewport = { W, H };
      if (this.autoFrame) this.sendFull().catch(() => {});
    }
  }
  /** `st` status text; a navigation in progress starts with "loading " (docs/protocol.md "Status", LOADING SIGNAL). */
  setStatus(text) {
    this.conn.send([['☁ st', text]]);
  }
  /** Loading status: `loading <url>` or, with a percentage, `loading <pct>% <url>`. */
  setLoading(url, pct) {
    this.setStatus(pct === undefined ? `loading ${url}` : `loading ${pct}% ${url}`);
  }
  /** Events received since `cursor` (default: since the last nextEvent consumption point), optionally of some types. */
  eventsSince(cursor, ...types) {
    return this.events.slice(cursor).filter((e) => types.length === 0 || types.includes(e.type));
  }
  /** Frames we may have unacked: K-1 with a ring, 1 without. */
  get window() {
    return Math.max(1, this.K - 1);
  }
  /**
   * Send `raster` (W*H*3) as a frame; `clear` => full frame with flag bit0, otherwise only changed pixels.
   * `sc` => full coverage WITHOUT erasing, marked flags bit2 (self-contained, docs/pipeline.md): the video-tier
   * frame shape the newest-frame-wins skip needs. Before writing it waits for room in the window (`waitRoom`; not
   * when `seq` is forced, which simulates a broken server), after writing it waits for the ack of that frame
   * (`waitAck`, default; false = pipelined).
   */
  async sendRaster(raster, { W, H, clear = false, sc = false, waitAck = true, waitRoom = true, seq } = {}) {
    if (waitRoom && seq === undefined) await this.waitFor(() => this.seq - this.acked < this.window, 20000, 'room in the window');
    W ??= this.viewport.W;
    H ??= this.viewport.H;
    const prev = clear || sc ? null : this.sent;
    const payload = encodeFrame({ W, H, clear, sc, groups: diffToGroups(raster, prev, W, H) });
    if (payload.length > 1_000_000) throw new Error(`payload too big: ${payload.length}`);
    const mySeq = seq ?? ++this.seq;
    this.seq = mySeq;
    this.sent = Buffer.from(raster);
    this.sentFrames.push({ seq: mySeq, digits: payload.length, clear, sc });
    this.conn.send([[`☁ f${this.K > 1 ? mySeq % this.K : 0}`, payload], ['☁ seq', mySeq]]);
    this.maxUnacked = Math.max(this.maxUnacked, mySeq - this.acked);
    if (waitAck) await this.waitFor(() => this.acked >= mySeq, 20000, `ack of seq ${mySeq}`);
    return mySeq;
  }
  sendFull() {
    const { W, H } = this.viewport;
    return this.sendRaster(this.sceneFn(W, H), { W, H, clear: true, sc: true });
  }
  /**
   * Write TWO self-contained frames in ONE WebSocket message, both slots first and `seq` last: TurboWarp applies
   * all updates of one message in a single task, so the project sees ONE atomic seq jump of 2 with both slots
   * valid. This is the deterministic way to hand it a backlog of video-style frames (a real server writes them one
   * message apart, and the project's ~30 Hz loop sees the same jump whenever a poll lands between two writes).
   */
  async sendRasterPair(rasterB, rasterC, { W, H } = {}) {
    W ??= this.viewport.W;
    H ??= this.viewport.H;
    const pB = encodeFrame({ W, H, sc: true, groups: diffToGroups(rasterB, null, W, H) });
    const pC = encodeFrame({ W, H, sc: true, groups: diffToGroups(rasterC, null, W, H) });
    if (pB.length > 1_000_000 || pC.length > 1_000_000) throw new Error('payload too big');
    const seqB = this.seq + 1;
    const seqC = this.seq + 2;
    this.seq = seqC;
    this.sent = Buffer.from(rasterC);
    this.sentFrames.push({ seq: seqB, digits: pB.length, clear: false, sc: true });
    this.sentFrames.push({ seq: seqC, digits: pC.length, clear: false, sc: true });
    this.conn.send([
      [`☁ f${this.K > 1 ? seqB % this.K : 0}`, pB],
      [`☁ f${this.K > 1 ? seqC % this.K : 0}`, pC],
      ['☁ seq', seqC],
    ]);
    this.maxUnacked = Math.max(this.maxUnacked, seqC - this.acked);
    return seqC;
  }
  async waitFor(pred, timeoutMs = 10000, what = 'condition') {
    const t0 = Date.now();
    while (!pred()) {
      if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${what}`);
      await sleep(20);
    }
  }
  /** Wait for the first not-yet-consumed event matching `pred`; consumed events are skipped by later calls. */
  async nextEvent(pred, timeoutMs = 10000) {
    this.cursor ??= 0;
    let found;
    await this.waitFor(() => {
      for (let i = this.cursor; i < this.events.length; i++) {
        if (pred(this.events[i])) {
          found = this.events[i];
          this.cursor = i + 1;
          return true;
        }
      }
      return false;
    }, timeoutMs, 'upstream event');
    return found;
  }
}

// ---------------------------------------------------------------------------------------------- player
export const PROJECT_ID = 1000000001;

async function mockScratchProject(context, sb3) {
  const cors = { 'access-control-allow-origin': '*' };
  await context.route('https://trampoline.turbowarp.org/api/projects/*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify({
        id: PROJECT_ID, title: 'E2E', description: '', instructions: '', visibility: 'visible', public: true,
        comments_allowed: true, is_published: true,
        author: { id: 1, username: 'tester', scratchteam: false, history: { joined: '2020-01-01T00:00:00.000Z' }, profile: { id: null, images: {} } },
        image: '', images: {},
        history: { created: '2020-01-01T00:00:00.000Z', modified: '2020-01-01T00:00:00.000Z', shared: '2020-01-01T00:00:00.000Z' },
        stats: { views: 0, loves: 0, favorites: 0, remixes: 0 }, remix: { parent: null, root: null },
        project_token: 'faketoken',
      }),
    }),
  );
  await context.route('https://projects.scratch.mit.edu/*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/octet-stream', headers: cors, body: sb3 }),
  );
}

export async function launchBrowser() {
  return chromium.launch({
    headless: !process.env.HEADED,
    // Chromium >= 142 gates localhost access behind a permission prompt; there is nobody to click it here.
    args: ['--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,PrivateNetworkAccessPermissionPrompt'],
  });
}

/** Open the project; the stage canvas ends up exactly stageW x stageH CSS px. Returns {context,page,canvas,errors}. */
export async function openPlayer(browser, sb3, cloudPort, { stageW = 960, stageH = 720, start = true } = {}) {
  const context = await browser.newContext({ viewport: { width: stageW, height: stageH + 60 } });
  await mockScratchProject(context, sb3);
  // Keep the WebGL drawing buffer readable so we can compare the exact pixels the pen produced.
  await context.addInitScript(() => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      if (typeof type === 'string' && type.startsWith('webgl')) attrs = { ...attrs, preserveDrawingBuffer: true };
      return orig.call(this, type, attrs);
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (process.env.DEBUG) console.log('[page]', m.type(), m.text().slice(0, 200));
    if (m.type() === 'error') errors.push(m.text().slice(0, 200));
  });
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

/** RGB pixels of the stage canvas, via toDataURL (exact WebGL buffer, not a resampled screenshot). */
export async function readStage(canvas) {
  const dataUrl = await canvas.evaluate((c) => c.toDataURL('image/png'));
  const png = Buffer.from(dataUrl.split(',')[1], 'base64');
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, W: info.width, H: info.height, png };
}

/** Crop rows [y0, y0+h) of an RGB buffer. */
export const crop = (buf, W, y0, h) => buf.subarray(y0 * W * 3, (y0 + h) * W * 3);

/** Mean abs error and share of badly wrong pixels between two same-size RGB buffers. */
export function diffStats(a, b) {
  let sum = 0;
  let bad = 0;
  const n = a.length / 3;
  for (let p = 0; p < n; p++) {
    let m = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a[p * 3 + c] - b[p * 3 + c]);
      sum += d;
      if (d > m) m = d;
    }
    if (m > 32) bad++;
  }
  return { mae: sum / (n * 3), badPct: (100 * bad) / n };
}
