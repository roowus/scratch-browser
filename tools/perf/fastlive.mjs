// Prototype of an improved server loop, NOT used by the product (server/src/live.js is untouched). It exists to measure what each
// proposed change is worth against the real Scratch project in the real TurboWarp player:
//   dirty    'poll' = BrowserSession's own 250 ms DOM-mutation poll (today)   |   'push' = MutationObserver + rAF -> binding, no polling
//   capture  'pw'   = page.screenshot (today)   |   'cdp' = CDP Page.captureScreenshot png optimizeForSpeed
//   pipeline false  = capture only after the ack (today)   |   true = capture + diff + encode while the previous frame is in flight
//   K        number of ring slots (1 = today's protocol with the unmodified project); the window of unacked frames is K
// Only what the benchmark needs is implemented (hello, acks, resync): no input events.
import sharp from 'sharp';
import { diffToRuns, fullFrameRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';
import { TimedSession, newRec, now, payloadStats } from './lib.mjs';

const PUSH_DIRTY = `(() => {
  let q = false;
  const kick = () => { if (!q) { q = true; requestAnimationFrame(() => { q = false; window.__sbPush && window.__sbPush(); }); } };
  new MutationObserver(kick).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  addEventListener('scroll', kick, true);
  addEventListener('load', kick);
})();`;

export class FastLive {
  constructor(conn, { startUrl, K = 1, dirty = 'poll', capture = 'pw', pipeline = false, rec = newRec(), sessionOptions = {} }) {
    Object.assign(this, { conn, startUrl, K, dirtyMode: dirty, captureMode: capture, pipeline, rec, sessionOptions });
    this.session = null;
    this.W = 960;
    this.H = 672;
    this.seq = 0;
    this.acked = 0;
    this.sent = null; // what the project will show once everything sent has been drawn
    this.queue = [];
    this.prepared = null; // { payloads, rgb, runs, full, t } captured but not yet committed
    this.capturing = false;
    this.needCapture = false;
    this.started = false;
    this.seenIds = new Set();
    this.frameLog = [];
    conn.on('ready', () => conn.send([['☁ f0', '0'], ['☁ seq', '0'], ['☁ ev', ''], ['☁ st', 'perf']]));
    conn.on('set', (n, v) => n === '☁ ev' && this.#onEvents(String(v)));
  }

  #onEvents(value) {
    for (const m of value.matchAll(/(?:^|¦)(\d+),(\w+)(?:,([^¦]*))?/g)) {
      const id = Number(m[1]);
      if (id < (this.maxId ?? 0) - 100) this.seenIds.clear();
      if (this.seenIds.has(id)) continue;
      this.seenIds.add(id);
      this.maxId = Math.max(this.maxId ?? 0, id);
      if (m[2] === 'a') this.#onAck(Number(m[3]));
      else if (m[2] === 'h') this.#start(...String(m[3]).split(',').slice(1).map(Number));
      else if (m[2] === 'x') {
        this.sent = null;
        this.prepared = null;
        this.queue = [];
        this.needCapture = true;
        this.#pump();
      }
    }
  }

  async #start(W, H) {
    if (this.started) return;
    this.started = true;
    this.W = W;
    this.H = H;
    this.session = new TimedSession({ allowPrivateNetworks: true, ...(this.dirtyMode === 'push' ? { pollMs: 0 } : {}), ...this.sessionOptions }, this.rec);
    this.session.screenshot = this.#screenshot.bind(this);
    await this.session.start({ W, H });
    this.cdp = await this.session.page.context().newCDPSession(this.session.page);
    if (this.dirtyMode === 'push') {
      await this.session.page.exposeFunction('__sbPush', () => this.#onDirty());
      await this.session.page.addInitScript(PUSH_DIRTY);
    }
    this.session.on('dirty', () => this.#onDirty());
    await this.session.navigate(this.startUrl);
    this.needCapture = true;
    this.#pump();
  }

  #onDirty() {
    this.rec.dirty.push(now());
    this.needCapture = true;
    this.#pump();
  }

  async #screenshot() {
    const t0 = now();
    let png;
    if (this.captureMode === 'cdp') {
      const r = await this.cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, captureBeyondViewport: false, fromSurface: true });
      png = Buffer.from(r.data, 'base64');
    } else png = await this.session.page.screenshot({ type: 'png', timeout: 5000, animations: 'allow', caret: 'hide' });
    const t1 = now();
    const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const t2 = now();
    this.rec.caps.push({ t0, t1, t2, pngBytes: png.length });
    return { W: info.width, H: info.height, rgb: new Uint8Array(data.buffer, data.byteOffset, data.length) };
  }

  #onAck(seq) {
    if (seq > this.acked) {
      const t = now();
      for (const f of this.frameLog) if (f.seq <= seq && !f.tAck) f.tAck = t;
      this.acked = seq;
      this.#pump();
    }
  }

  get #room() {
    return this.seq - this.acked < this.K;
  }

  #sendNext() {
    const payload = this.queue.shift();
    this.seq++;
    const slot = this.K === 1 ? 0 : this.seq % this.K;
    this.frameLog.push({ seq: this.seq, tSend: now(), digits: payload.length, ...payloadStats(payload), capIdx: this.rec.caps.length - 1 });
    this.conn.send([[`☁ f${slot}`, payload], ['☁ seq', this.seq]]);
  }

  #commit(p) {
    this.queue.push(...p.payloads);
    this.sent = p.rgb;
  }

  #pump() {
    if (!this.started || !this.session) return;
    while (this.#room && this.queue.length) this.#sendNext();
    if (this.#room && !this.queue.length && this.prepared) {
      this.#commit(this.prepared);
      this.prepared = null;
      this.needCapture = true; // pipelined: start the next capture right away
      return this.#pump();
    }
    const mayCapture = this.pipeline ? !this.prepared && this.queue.length === 0 : this.#room && !this.queue.length;
    if (this.needCapture && !this.capturing && mayCapture) void this.#capture();
  }

  async #capture() {
    this.capturing = true;
    this.needCapture = false;
    try {
      const shot = await this.session.screenshot();
      const full = !this.sent || this.sent.length !== shot.rgb.length;
      const runs = full ? fullFrameRuns(shot.rgb, shot.W, shot.H) : diffToRuns(this.sent, shot.rgb, shot.W, shot.H);
      if (full || runs.length) {
        const payloads = encodeFrames({ W: shot.W, H: shot.H, runs, clear: full });
        const p = { payloads, rgb: shot.rgb };
        if (this.#room && !this.queue.length) this.#commit(p);
        else this.prepared = p;
      }
    } catch (e) {
      console.error('capture failed', e.message.split('\n')[0]);
    } finally {
      this.capturing = false;
      this.#pump();
    }
  }

  close() {
    this.session?.close('done').catch?.(() => {});
    this.conn.close?.();
  }
}
