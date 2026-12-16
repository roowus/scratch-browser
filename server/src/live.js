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

export class LiveSession {
  /**
   * @param conn  a CloudConnection (server/src/cloud.js)
   * @param opts  { startUrl, sessionOptions, makeSession, ackTimeoutMs, log }
   */
  constructor(conn, opts = {}) {
    this.conn = conn;
    this.startUrl = opts.startUrl ?? null;
    this.sessionOptions = opts.sessionOptions ?? {};
    this.makeSession = opts.makeSession ?? ((o) => new BrowserSession(o));
    this.ackTimeoutMs = opts.ackTimeoutMs ?? 30_000;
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
    this.needCapture = false;
    this.capturing = false;
    this.closed = false;
    this.started = false;
    this.ackTimer = null;
    this.chain = Promise.resolve();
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
      case 'x':
        return this.#resize(Number(a[0]), Number(a[1]), true);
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
      this.queue = [];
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
    this.queue = [];
    this.inFlight = 0;
    clearTimeout(this.ackTimer);
    if (full) this.forceFull = true;
    this.needCapture = true;
    this.#pump();
  }

  #status(text) {
    if (!this.closed) this.conn.send([['☁ st', String(text).slice(0, 200)]]);
  }

  // ------------------------------------------------------------------ downstream frames

  #pump() {
    if (this.closed || !this.started || this.inFlight) return;
    if (this.queue.length) return this.#sendNext();
    if (this.needCapture && !this.capturing) void this.#capture();
  }

  async #capture() {
    this.capturing = true;
    this.needCapture = false;
    try {
      const shot = await this.session.screenshot();
      this.stats.captures++;
      if (shot.W !== this.W || shot.H !== this.H) {
        // viewport and scene disagree (resize in flight): start over at the real size next time
        this.W = shot.W;
        this.H = shot.H;
        this.forceFull = true;
      }
      const full = this.forceFull || !this.sent || this.sent.length !== shot.rgb.length;
      const runs = full ? fullFrameRuns(shot.rgb, this.W, this.H) : diffToRuns(this.sent, shot.rgb, this.W, this.H);
      if (full || runs.length) {
        const payloads = encodeFrames({ W: this.W, H: this.H, runs, clear: full });
        this.queue.push(...payloads);
        this.sent = shot.rgb;
        this.forceFull = false;
        this.log(`capture: ${full ? 'full' : 'diff'} ${runs.length} runs -> ${payloads.length} frame(s)`);
      }
    } catch (e) {
      this.log('capture failed', e?.message);
    } finally {
      this.capturing = false;
      this.#pump();
    }
  }

  #sendNext() {
    const payload = this.queue.shift();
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
      this.forceFull = true;
      this.needCapture = true;
      this.#pump();
    }, this.ackTimeoutMs);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.ackTimer);
    this.session?.close('connection closed').catch?.(noop);
    this.conn.close?.();
  }
}
