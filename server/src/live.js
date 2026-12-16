// One live browsing session: ties together a cloud connection (the Scratch project), a BrowserSession
// (headless Chromium page), the frame differ and the frame codec. See docs/protocol.md.
//
// Flow:  project --ev--> parse/dedupe --> page actions --> page 'dirty' --> screenshot --> diff vs last sent
//        --> encode --> ONE frame in flight --> project draws it and acks (a,<seq>) --> next frame / re-capture
//
// Rules this file enforces (see "One frame in flight" in docs/protocol.md):
//  - never write frame N+1 before frame N was acked (the project would only see the latest f0 and lose pixels);
//  - while a frame is unacked we do not even screenshot: the next capture is diffed against what we last SENT, so
//    stale intermediate states are skipped for free (coalescing);
//  - `h` is idempotent; ids restarting from 1 (project restarted) reset the de-duplicator.

import { BrowserSession } from './session.js';
import { diffToRuns, fullFrameRuns } from './diff.js';
import { encodeFrames } from './codec.js';
import { EventDeduper, parseUpstream } from './events.js';

const noop = () => {};
const SETTLE_MIN_DELTA = 62; // per channel, 0..255

export class LiveSession {
  /**
   * @param conn  a CloudConnection (server/src/cloud.js)
   * @param opts  { startUrl, sessionOptions, makeSession, ackTimeoutMs, settleMs, log }
   *   settleMs: once the page has been idle this long, redraw the pixels touched since the last settle once more
   *   (0 disables). One pen pass covers 99.2% of a pixel, so ~0.8% of the old colour would otherwise remain.
   */
  constructor(conn, opts = {}) {
    this.conn = conn;
    this.startUrl = opts.startUrl ?? null;
    this.sessionOptions = opts.sessionOptions ?? {};
    this.makeSession = opts.makeSession ?? ((o) => new BrowserSession(o));
    this.ackTimeoutMs = opts.ackTimeoutMs ?? 30_000;
    this.captureTimeoutMs = opts.captureTimeoutMs ?? 8_000; // a lost screenshot reply must not freeze the session
    this.captureFailures = 0;
    this.settleMs = opts.settleMs ?? 600;
    this.log = opts.log ?? noop;

    this.deduper = new EventDeduper();
    this.session = null;
    this.W = 0;
    this.H = 0;
    this.seq = 0; // last frame number written
    this.inFlight = 0; // seq of the unacked frame, 0 = none
    this.queue = []; // payloads waiting for their turn (a diff split over several frames)
    this.sent = null; // RGB the project has (or will have once the queue is drained)
    this.forceFull = true;
    this.lastFullAt = 0;
    this.sizeMismatches = 0;
    this.laterTimers = new Set();
    this.needCapture = false;
    this.capturing = false;
    this.closed = false;
    this.started = false;
    this.ackTimer = null;
    // settle pass state: which pixels were drawn since the last settle, and the (current-truth) payloads still to send
    this.touched = null; // Uint8Array(W*H)
    this.touchedAny = false;
    this.refineQueue = [];
    this.settleTimer = null;
    this.chain = Promise.resolve();
    this.resizeChain = Promise.resolve(); // resizes run in order among themselves but never wait behind a slow navigation
    this.stats = { frames: 0, digits: 0, captures: 0 };

    conn.on('ready', () => conn.send([['☁ f0', '0'], ['☁ seq', '0'], ['☁ ev', ''], ['☁ st', 'waiting for the project...']]));
    conn.on('set', (name, value) => name === '☁ ev' && this.#onEvents(value));
    conn.on('close', () => this.close());
  }

  // ------------------------------------------------------------------ upstream events

  #onEvents(value) {
    if (this.closed) return;
    const parsed = parseUpstream(value);
    const maxId = parsed.events.reduce((m, e) => Math.max(m, e.id), 0);
    // Snapshots only ever grow in id. A snapshot whose highest id is LOWER than what we have processed means the
    // project restarted (ids count from 1 again), so forget the old ids.
    if (maxId > 0 && maxId < this.deduper.highest) this.deduper.reset();
    for (const ev of this.deduper.filter(parsed)) {
      if (ev.type === 'a') this.#onAck(Number(ev.args[0])); // never queue acks behind slow page actions
      else if (ev.type === 'x' && this.started) this.resizeChain = this.resizeChain.then(() => this.#handle(ev)).catch((e) => this.log('event error', ev.type, e?.message)); // not behind a navigation
      else this.chain = this.chain.then(() => this.#handle(ev)).catch((e) => this.log('event error', ev.type, e?.message));
    }
  }

  #onAck(seq) {
    if (this.inFlight && seq >= this.inFlight) {
      this.inFlight = 0;
      clearTimeout(this.ackTimer);
      this.#pump();
    }
  }

  async #handle(ev) {
    if (this.closed) return;
    const a = ev.args;
    switch (ev.type) {
      case 'h':
        return this.#hello(Number(a[0]), Number(a[1]), Number(a[2]));
      case 'x': {
        const W = Number(a[0]);
        const H = Number(a[1]);
        // The project also sends `x` when it notices a seq jump. If the size is unchanged and we queued a full frame a moment
        // ago, that request is just an echo of the same event: do not start another full repaint.
        if (W === this.W && H === this.H && (this.forceFull || Date.now() - this.lastFullAt < 3000)) return;
        return this.#resize(W, H, true);
      }
      case 'n': {
        const r = await this.session?.navigate(String(a[0]));
        if (r && !r.ok) this.#status(`cannot open: ${r.error ?? 'blocked'}`);
        return;
      }
      case 'c':
        return this.session?.click(a[0], a[1]);
      case 's':
        return this.session?.scroll(a[0], a[1], a[2]);
      case 'k': {
        const key = String(a[0]);
        // The project sends "A" when Shift was held. BrowserSession.press() lower-cases letters (it maps Scratch key names), so
        // capitals go through type(), which is case-sensitive and still fires keydown/keypress/keyup for that character.
        if (/^[A-Z]$/.test(key)) return this.session?.type(key);
        return this.session?.press(key);
      }
      case 't':
        return this.session?.type(String(a[0]));
      case 'b':
        return this.session?.back();
      case 'f':
        return this.session?.forward();
      case 'r':
        return this.session?.reload();
      default:
        this.log('ignoring event', ev.type);
    }
  }

  async #hello(ver, W, H) {
    if (ver !== 1) return this.#status(`unsupported protocol version ${ver}`);
    // The project re-sends `h` every ~3 s until it got a frame: ignore repeats while our first frame is outstanding.
    if (this.started && W === this.W && H === this.H && (this.seq === 0 || this.inFlight)) return;
    const restart = this.started && this.seq > 0 && !this.inFlight;
    if (restart) {
      // Project restarted (green flag again): it counts frames from 0 and has an empty pen layer.
      this.seq = 0;
      this.inFlight = 0;
      this.queue = [];
      this.#clearSettle();
      clearTimeout(this.ackTimer);
    }
    await this.#resize(W, H, true);
  }

  async #resize(W, H, full) {
    if (!(W > 0 && H > 0)) return;
    if (!this.session) {
      this.session = this.makeSession(this.sessionOptions);
      this.session.on('dirty', () => {
        this.needCapture = true;
        this.#pump();
      });
      this.session.on('status', (s) => this.#status(s));
      this.session.on('close', () => this.close());
      await this.session.start({ W, H });
      this.W = this.session.W || W;
      this.H = this.session.H || H;
      this.started = true;
      if (this.startUrl) this.session.navigate(this.startUrl).catch(noop);
    } else if (W !== this.W || H !== this.H) {
      await this.session.resize(W, H);
      this.W = this.session.W || W;
      this.H = this.session.H || H;
    }
    // Drop what has not been written yet, but do NOT forget the frame that is already in flight (a resize used to zero
    // `inFlight` and write the next frame at once: the project then saw a seq jump, asked for yet another full frame, and
    // a toggle turned into a storm of full repaints in which stale old-size frames could land after the switch).
    // The full frame at the new size simply waits for the ack of the one in flight (or the ack timeout).
    this.queue = [];
    this.#clearSettle();
    if (full) this.forceFull = true;
    this.sizeMismatches = 0;
    this.needCapture = true;
    this.#pump();
    // A resize changes no DOM, so nothing tells us when the page has finished reflowing: look again a moment later.
    this.#captureSoon(150);
    this.#captureSoon(600);
  }

  #status(text) {
    if (!this.closed) this.conn.send([['☁ st', String(text).slice(0, 200)]]);
  }

  // ------------------------------------------------------------------ downstream frames

  #pump() {
    if (this.closed || !this.started || this.inFlight) return;
    if (this.queue.length) return this.#sendNext(this.queue.shift());
    if (this.needCapture && !this.capturing) return void this.#capture(); // real changes always pre-empt the settle pass
    if (this.capturing) return;
    if (this.refineQueue.length) return this.#sendNext(this.refineQueue.shift());
    this.#scheduleSettle();
  }

  // ------------------------------------------------------------------ settle pass

  /** Ask for another capture in `ms` (cleared on close). */
  #captureSoon(ms) {
    const t = setTimeout(() => {
      this.laterTimers.delete(t);
      if (this.closed) return;
      this.needCapture = true;
      this.#pump();
    }, ms);
    this.laterTimers.add(t);
  }

  /** Remember which pixels need a second pass. A pen pass leaves ~0.8% of the OLD colour behind, so only pixels whose colour
   *  changed by a lot matter: below SETTLE_MIN_DELTA per channel the ghost is under half a brightness level (docs/perf.md). */
  #markTouched(runs, full, prev, next) {
    if (this.settleMs <= 0) return;
    const n = this.W * this.H;
    if (!this.touched || this.touched.length !== n) this.touched = new Uint8Array(n);
    if (full || !prev) {
      this.touched.fill(1);
      this.touchedAny = true;
      return;
    }
    const t = this.touched;
    for (const r of runs) {
      const base = r.y * this.W + r.x;
      for (let i = 0; i < r.w; i++) {
        const p = (base + i) * 3;
        const d = Math.max(Math.abs(prev[p] - next[p]), Math.abs(prev[p + 1] - next[p + 1]), Math.abs(prev[p + 2] - next[p + 2]));
        if (d >= SETTLE_MIN_DELTA) {
          t[base + i] = 1;
          this.touchedAny = true;
        }
      }
    }
  }

  #clearSettle() {
    clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.refineQueue = [];
    this.touched?.fill(0);
    this.touchedAny = false;
  }

  #scheduleSettle() {
    if (this.settleMs <= 0 || !this.touchedAny || this.settleTimer) return;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (this.closed || this.inFlight || this.queue.length || this.needCapture || this.capturing) return;
      this.#buildRefine();
      this.#pump();
    }, this.settleMs);
  }

  /** Runs of the CURRENT truth (`this.sent`) for every pixel touched since the last settle. Drawing any subset of these is
   *  always consistent with `sent`, so the pass can be abandoned part-way when the page changes. */
  #buildRefine() {
    const { W, H, sent, touched } = this;
    this.touchedAny = false;
    if (!sent || !touched) return;
    const runs = [];
    for (let y = 0; y < H; y++) {
      let x = 0;
      while (x < W) {
        let p = y * W + x;
        if (!touched[p]) {
          x++;
          continue;
        }
        const r = sent[p * 3];
        const g = sent[p * 3 + 1];
        const b = sent[p * 3 + 2];
        let x2 = x + 1;
        while (x2 < W) {
          p = y * W + x2;
          if (!touched[p] || sent[p * 3] !== r || sent[p * 3 + 1] !== g || sent[p * 3 + 2] !== b) break;
          x2++;
        }
        runs.push({ x, y, w: x2 - x, rgb: (r << 16) | (g << 8) | b });
        x = x2;
      }
    }
    touched.fill(0);
    if (!runs.length) return;
    this.refineQueue = encodeFrames({ W, H, runs, clear: false });
    this.log(`settle: ${runs.length} runs -> ${this.refineQueue.length} frame(s)`);
  }

  // ------------------------------------------------------------------ capture

  async #capture() {
    this.capturing = true;
    this.needCapture = false;
    try {
      let timer;
      const shot = await Promise.race([
        this.session.screenshot(),
        new Promise((_, rej) => (timer = setTimeout(() => rej(new Error(`screenshot timed out after ${this.captureTimeoutMs} ms`)), this.captureTimeoutMs))),
      ]).finally(() => clearTimeout(timer));
      this.captureFailures = 0;
      this.stats.captures++;
      if (shot.W !== this.W || shot.H !== this.H) {
        // The page is not (yet) the size the project asked for: right after a resize the compositor can hand back a frame of the
        // OLD size. The project's request is the truth, never the screenshot. Adopting the screenshot's size used to send a
        // small-mode picture to a project that had just switched to full mode ("the window is zoomed in"), and nothing
        // triggered another capture, because resizing a window changes no DOM. So: discard it and look again shortly.
        this.sizeMismatches++;
        this.log(`screenshot is ${shot.W}x${shot.H}, expected ${this.W}x${this.H}: retry ${this.sizeMismatches}`);
        if (this.sizeMismatches === 4 || this.sizeMismatches === 20) await this.session.resize(this.W, this.H); // nudge it
        this.#captureSoon(this.sizeMismatches <= 60 ? 80 : 1000); // never give up: nothing else would ask again
        return;
      }
      this.sizeMismatches = 0;
      const full = this.forceFull || !this.sent || this.sent.length !== shot.rgb.length;
      const runs = full ? fullFrameRuns(shot.rgb, this.W, this.H) : diffToRuns(this.sent, shot.rgb, this.W, this.H);
      if (full || runs.length) {
        const payloads = encodeFrames({ W: this.W, H: this.H, runs, clear: full });
        this.queue.push(...payloads);
        if (full) this.lastFullAt = Date.now();
        const prevPicture = this.sent;
        this.sent = shot.rgb;
        this.forceFull = false;
        this.refineQueue = []; // anything unsent was drawn from the previous picture: stale now
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
        this.#markTouched(runs, full, prevPicture, shot.rgb);
        this.log(`capture: ${full ? 'full' : 'diff'} ${runs.length} runs -> ${payloads.length} frame(s)`);
      }
    } catch (e) {
      this.log('capture failed', e?.message);
      // Nothing else would ask again (a lost screenshot changes no DOM): retry, backing off so a dead page cannot spin.
      if (++this.captureFailures <= 20) this.#captureSoon(Math.min(2000, 100 * this.captureFailures));
    } finally {
      this.capturing = false;
      this.#pump();
    }
  }

  #sendNext(payload) {
    clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.seq++;
    this.inFlight = this.seq;
    this.stats.frames++;
    this.stats.digits += payload.length;
    this.conn.send([['☁ f0', payload], ['☁ seq', this.seq]]); // f0 first, seq LAST, one WebSocket frame
    clearTimeout(this.ackTimer);
    this.ackTimer = setTimeout(() => {
      // The project never acked (stalled, throttled, or lost). Start over with a full frame.
      this.log(`no ack for frame ${this.inFlight}, resending a full frame`);
      this.inFlight = 0;
      this.queue = [];
      this.#clearSettle();
      this.forceFull = true;
      this.needCapture = true;
      this.#pump();
    }, this.ackTimeoutMs);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.ackTimer);
    clearTimeout(this.settleTimer);
    for (const t of this.laterTimers) clearTimeout(t);
    this.session?.close('connection closed').catch?.(noop);
    this.conn.close?.();
  }
}
