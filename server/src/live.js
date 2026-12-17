// One live browsing session: ties together a cloud connection (the Scratch project), a BrowserSession
// (headless Chromium page), the frame differ and the frame codec. See docs/protocol.md.
//
// Flow:  project --ev--> parse/dedupe --> page actions --> page 'dirty' --> screenshot --> diff vs last sent
//        --> encode --> up to K-1 frames in flight (ring of K slots) --> project draws them in order and acks (a,<seq>,
//        cumulative) --> next frame. See docs/protocol.md "Ring buffer" and docs/pipeline.md.
//
// Rules this file enforces:
//  - frame n goes into slot n mod K (variable f<n mod K>) together with seq=n in ONE WebSocket frame, slot FIRST, seq LAST;
//  - at most K-1 frames are unacked: frame m is written only once acked >= m-(K-1), so a slot is never overwritten before the
//    project drew it (K = 1, an old project without a ring: window 1, slot f0, exactly the old "one frame in flight");
//  - capture is PIPELINED: a screenshot may be taken and diffed while frames are in flight. The diff is against what we last
//    SENT (`sent`), never against what is on screen, and a new capture only starts when nothing is waiting in `queue`, so a
//    slow project never causes a backlog: changes made while it is busy are coalesced into the next capture;
//  - `h` is idempotent; ids restarting from 1 (project restarted) reset the de-duplicator.

import { BrowserSession } from './session.js';
import { diffToRuns, fullFrameRuns } from './diff.js';
import { encodeFrames } from './codec.js';
import { EventDeduper, parseUpstream } from './events.js';

const noop = () => {};
const SETTLE_MIN_DELTA = 62; // per channel, 0..255
const MAX_RING = 7; // cloud variables are limited to 10 per project: f0..f{K-1} + seq + ev + st

export class LiveSession {
  /**
   * @param conn  a CloudConnection (server/src/cloud.js)
   * @param opts  { startUrl, sessionOptions, makeSession, ackTimeoutMs, settleMs, log }
   *   settleMs: once the page has been idle this long, redraw the pixels touched since the last settle once more
   *   (0 disables). One pen pass covers 99.2% of a pixel, so ~0.8% of the old colour would otherwise remain.
   *   maxWindow: most frames we leave unacked whatever ring the project announces (default: K-1; 1 = never pipeline)
   *   speculate: also capture while the window is full (default false, see #pump)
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
    this.speculate = opts.speculate ?? false; // capture even when the window is full (the diff then waits, stale, for the next ack)
    this.maxWindow = Math.max(1, opts.maxWindow ?? MAX_RING); // cap on unacked frames, whatever the project's ring (1 = no pipelining)
    this.K = 1; // ring slots the project has (its `h` event says; a project that does not say has only f0)
    this.seq = 0; // last frame number written
    this.acked = 0; // highest cumulative ack (the project drew every frame up to here)
    this.queue = []; // payloads waiting for their turn (a diff split over several frames)
    this.fullQueued = 0; // how many of the payloads in `queue` belong to a full (clear) capture
    this.fullEndSeq = 0; // seq of the last payload of the most recently WRITTEN full capture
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
    this.stats = { frames: 0, digits: 0, captures: 0, maxInFlight: 0 };

    conn.on('ready', () => conn.send([['☁ f0', '0'], ['☁ seq', '0'], ['☁ ev', ''], ['☁ st', 'waiting for the project...']]));
    conn.on('set', (name, value) => name === '☁ ev' && this.#onEvents(value));
    conn.on('close', () => this.close());
  }

  /** Unacked frames (0 = idle). */
  get inFlight() {
    return this.seq - this.acked;
  }

  /** Most unacked frames we allow: K-1 with a ring (a slot is only reused after its frame was drawn), 1 without. */
  get window() {
    return Math.max(1, Math.min(this.maxWindow, this.K - 1));
  }

  #hasRoom() {
    return this.seq - this.acked < this.window;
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

  /** `a,N` is CUMULATIVE: every frame up to N was drawn. */
  #onAck(n) {
    if (!(n > this.acked)) return; // stale or repeated
    this.acked = Math.min(n, this.seq); // an ack for a frame we never wrote (old numbering) cannot free more than we have written
    clearTimeout(this.ackTimer);
    this.ackTimer = null;
    if (this.inFlight) this.#armAckTimer(); // progress: give the rest a fresh timeout
    this.#pump();
  }

  /** No ack for the oldest unacked frame within ackTimeoutMs: the project stalled or a write was lost. Start over with a full frame. */
  #armAckTimer() {
    if (this.ackTimer) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      if (this.closed || !this.inFlight) return;
      this.log(`no ack for frames ${this.acked + 1}..${this.seq}, resending a full frame`);
      this.acked = this.seq; // give up on what is in flight: the full frame replaces all of it
      this.#dropQueue();
      this.#clearSettle();
      this.forceFull = true;
      this.needCapture = true;
      this.#pump();
    }, this.ackTimeoutMs);
  }

  #dropQueue() {
    this.queue = [];
    this.fullQueued = 0;
  }

  async #handle(ev) {
    if (this.closed) return;
    const a = ev.args;
    switch (ev.type) {
      case 'h':
        return this.#hello(Number(a[0]), Number(a[1]), Number(a[2]), a[3] === undefined ? 1 : Number(a[3]));
      case 'x': {
        const W = Number(a[0]);
        const H = Number(a[1]);
        // The project also sends `x` when it notices a seq jump (or a wrong-size picture). If the size is unchanged and a full
        // frame is already on its way, that request is just an echo of the same event: do not start another full repaint.
        // "On its way" = not yet captured/written, or written AFTER the last frame the project says it consumed (`a[2]`). A full
        // frame the project skipped (seq <= its `last`) is gone, so that one must be sent again. Old projects send no `last`:
        // then we fall back to "a full frame was queued within the last 3 s".
        if (W === this.W && H === this.H) {
          const coming = this.forceFull || this.fullQueued > 0;
          const echo = a[2] !== undefined ? this.fullEndSeq > Number(a[2]) : Date.now() - this.lastFullAt < 3000;
          if (coming || echo) return;
        }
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

  async #hello(ver, W, H, K) {
    if (ver !== 1) return this.#status(`unsupported protocol version ${ver}`);
    // The project re-sends `h` every ~3 s until it got a frame: ignore repeats while our first frame is outstanding.
    if (this.started && W === this.W && H === this.H && (this.seq === 0 || this.inFlight)) return;
    const restart = this.started && this.seq > 0 && !this.inFlight;
    if (restart) {
      // Project restarted (green flag again): it counts frames from 0 and has an empty pen layer.
      this.seq = 0;
      this.acked = 0;
      this.fullEndSeq = 0;
      this.#dropQueue();
      this.#clearSettle();
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
      // The project took `last` from the cloud `seq` when it started, which still holds the old run's number. Say "0" first so a
      // frame numbered 1 can never look like "no news" (old seq was 1). A ring project understands "seq went back" (it starts
      // counting again); an old single-slot project would redraw its stale f0, so it is not told.
      if (K > 1) this.conn.send([['☁ seq', '0']]);
    }
    // The ring size is the project's: it says how many slot variables (f0..) it has. Only change it when nothing is in flight.
    if (!this.started || restart || !this.inFlight) this.K = Math.max(1, Math.min(MAX_RING, Number.isFinite(K) ? K : 1));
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
    // Drop what has not been written yet, but do NOT forget the frames that are already in flight (a resize used to zero
    // the in-flight state and write the next frame at once: the project then saw a seq jump, asked for yet another full
    // frame, and a toggle turned into a storm of full repaints in which stale old-size frames could land after the switch).
    // The project draws the frames in flight in order and the full frame at the new size follows them, as soon as the
    // window has room (or after the ack timeout).
    this.#dropQueue();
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
    if (this.closed || !this.started) return;
    // 1. write what is waiting, as far as the window allows (the window opens with every ack)
    while (this.queue.length && this.#hasRoom()) this.#sendNext(this.queue.shift(), true);
    if (this.queue.length) return; // window full: nothing newer may be captured until this has gone out (no backlog)
    // 2. look at the page again, even with frames in flight (that is the pipelining): the diff is against `sent`. Only while the
    //    window has room, so the result can go out the moment it is ready: a diff captured while the window is full would sit in
    //    `queue` until the next ack and be that much staler than a capture started at the ack (measured: same frame rate, higher
    //    latency). With a one-frame window (old project) this is exactly "capture after the ack".
    if (this.needCapture && !this.capturing && (this.#hasRoom() || this.speculate)) return void this.#capture(); // real changes always pre-empt the settle pass
    if (this.capturing) return;
    // 3. idle: the settle pass
    while (this.refineQueue.length && this.#hasRoom()) this.#sendNext(this.refineQueue.shift(), false);
    if (this.refineQueue.length) return;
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
      if (this.closed || this.inFlight || this.queue.length || this.needCapture || this.capturing) return; // idle = everything acked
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
        this.queue.push(...payloads); // `queue` was empty: a capture only starts when nothing is waiting
        if (full) {
          this.lastFullAt = Date.now();
          this.fullQueued = payloads.length;
        }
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

  #sendNext(payload, fromQueue) {
    clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.seq++;
    if (fromQueue && this.fullQueued > 0 && --this.fullQueued === 0) this.fullEndSeq = this.seq;
    this.stats.frames++;
    this.stats.digits += payload.length;
    this.stats.maxInFlight = Math.max(this.stats.maxInFlight, this.inFlight);
    // Frame n lives in slot n mod K until it is acked. Slot variable FIRST, seq LAST, one WebSocket frame: the project
    // applies all updates of one frame in a single task, so it never sees a new seq with an old slot.
    const slot = this.K > 1 ? this.seq % this.K : 0;
    this.conn.send([[`☁ f${slot}`, payload], ['☁ seq', this.seq]]);
    this.#armAckTimer();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.ackTimer);
    this.ackTimer = null;
    clearTimeout(this.settleTimer);
    for (const t of this.laterTimers) clearTimeout(t);
    this.session?.close('connection closed').catch?.(noop);
    this.conn.close?.();
  }
}
