// One live browsing session: ties together a cloud connection (the Scratch project), a BrowserSession
// (headless Chromium page), the frame differ and the frame codec. See docs/protocol.md.
//
// Flow:  project --ev--> parse/dedupe --> page actions --> page 'dirty' --> screenshot --> diff vs last sent
//        --> encode --> up to K-1 frames in flight (ring of K slots) --> project draws them in order and acks (a,<seq>,
//        cumulative) -- unless the newest waiting frame is self-contained (docs/pipeline.md "Newest-frame-wins"): then
//        it acks the backlog and draws only that frame --> next frame. See docs/protocol.md "Ring buffer" and docs/pipeline.md.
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
import { encodeFrames, MAX_PAYLOAD_DIGITS } from './codec.js';
import { EventDeduper, parseUpstream } from './events.js';
import { captureFormatFor, isVideoMode, levelsForCount, posterise, VIDEO_MODE } from './qm.js';

const noop = () => {};
const SETTLE_MIN_DELTA = 62; // per channel, 0..255
const MAX_RING = 6; // cloud variables are limited to 10 per project: f0..f{K-1} + seq + ev + evk + st (v1.3 added evk)

export class LiveSession {
  /**
   * @param conn  a CloudConnection (server/src/cloud.js)
   * @param opts  { startUrl, sessionOptions, makeSession, ackTimeoutMs, settleMs, log, sessionId, token, abuse }
   *  sessionId      this connection's session id (index.js): used for egress marking and the abuse audit log
   *  token          the claim token the connection was admitted with (or null); only its first 6 characters are logged
   *  abuse          OPT-IN audit log writer (abuse.js createAbuseLog, env ABUSE_LOG): one line on session start/end;
   *                 null (the default) = nothing is logged. The handshake `user` reaches it via conn.
   *   settleMs: once the page has been idle this long, redraw the pixels touched since the last settle once more
   *   (0 disables). One pen pass covers 99.2% of a pixel, so ~0.8% of the old colour would otherwise remain.
   *   repairMs: once the pipeline has been idle this LONG (default 3000, 0 disables), re-send the current picture
   *   over everything that changed since the last repair (docs/perf.md "Idle repair"): the settle pass only
   *   revisits recently-touched pixels, so older ghosts would otherwise never be healed.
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
    // IDLE REPAIR (docs/perf.md "Idle repair"): once the pipeline has been idle this long, re-send the
    // current picture for every pixel that changed since the last repair (0 disables). The settle pass
    // above only revisits the pixels of the most RECENT captures; pixels touched longer ago keep
    // whatever ghost their one settle pass left, and ghosts accumulate ("disobedient pixels").
    this.repairMs = opts.repairMs ?? 3000;
    this.log = opts.log ?? noop;
    // The bare `c` claim event (docs/claiming.md "Claim from within the project"): index.js passes a
    // callback when the claim gate is on; without one a bare `c` is simply ignored. Called at once
    // (never queued behind a navigation): the ask is user-initiated and expects a prompt reply.
    this.onClaim = opts.onClaim ?? null;
    // Abuse attribution (docs/hosting.md): this connection's session id, its claim token (first 6
    // characters are logged, never the whole thing) and the opt-in ABUSE_LOG writer.
    this.sessionId = opts.sessionId ?? null;
    this.token = opts.token ?? null;
    this.abuse = opts.abuse ?? null;
    this.sessionLogged = false; // a session_end line is only written after a session_start was

    this.deduper = new EventDeduper();
    this.session = null;
    this.W = 0;
    this.H = 0;
    this.base = null; // {W,H}: the scene size of the first `h` after a project (re)start = "Full" (docs/view-model.md)
    this.zoom = 100; // percent (`z` event); each `h` carries the project's zoom so reconnects restore it
    this.viewKey = ''; // `${W}x${H}|${base}|${zoom}` of the view the session was last asked for
    this.viewGen = 0; // bumped before and after every view change: a screenshot that spans one is never used
    this.speculate = opts.speculate ?? false; // capture even when the window is full (the diff then waits, stale, for the next ack)
    this.maxWindow = Math.max(1, opts.maxWindow ?? MAX_RING); // cap on unacked frames, whatever the project's ring (1 = no pipelining)
    this.maxDigits = opts.maxPayloadDigits ?? MAX_PAYLOAD_DIGITS; // per-frame payload budget (one scroll fits ONE frame at 3M)
    this.frameGroups = opts.frameGroups ?? false; // PROPOSAL (docs/high-motion.md): mark the last payload of an update so the project can defer drawing until it (atomic updates even when a batch splits)
    // Video mode (docs/video-mode.md, docs/protocol.md "Video mode (v1.4)"): the `v,<mode>` upstream event picks a lossy
    // capture tier (JPEG + posterise). `frameTransform` is applied to the captured RGB BEFORE the diff, and `sent` stores the
    // TRANSFORMED picture (the project draws the transformed pixels, so the diff must be against what it drew). Quality
    // NEVER changes by itself: only the user's `v` and `q` events (Video button, settings menu) touch it.
    this.videoMode = VIDEO_MODE.NORMAL;
    // QUALITY (v1.5, the `q` event): the user's colour count and JPEG quality for the lossy tiers. Defaults match the
    // v1.4 recipe (128 colours, JPEG q70). Persisted per session: they survive a #sessionGone (re-applied to every
    // fresh session by #applyCaptureFormat) and a project restart; only a new connection starts at the defaults again.
    this.colours = 256; // full colour in normal mode (no posterise); the project's menu starts at 256 too
    this.jpegQ = 70;
    this.frameTransform = opts.frameTransform ?? null; // (rgb, W, H) => rgb; default identity
    this.drainFirst = false; // a mode switch waits for in-flight frames to be acked before capturing (no pre/post-switch mixing)
    this.drainTimer = null;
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
    this.settlePasses = 0; // consecutive refine passes over the same touched set (k=2 needs 2, docs/small-mode.md)
    // idle repair state (REPAIR_MS, docs/perf.md): what changed since the last repair, as a per-row
    // interval set -- repairRows[y] = 1 marks row y dirty, repairMin/Max[y] are its changed x span
    // (widened, never narrowed: the union of everything sent is what a repair re-draws). repairPixels
    // is the marked region's size, for the whole-frame cap; repairTimer arms the idle repair.
    this.repairRows = null; // Uint8Array(H)
    this.repairMin = null; // Uint16Array(H)
    this.repairMax = null; // Uint16Array(H)
    this.repairPixels = 0;
    this.repairTimer = null;
    this.chain = Promise.resolve();
    this.resizeChain = Promise.resolve(); // resizes and zoom changes run in order among themselves but never wait behind a slow navigation
    this.mouseQueue = []; // d / m / u / kd / ku in order, on their own queue (never behind a navigation); a pending `m` is replaced by a newer one
    this.mouseBusy = false;
    this.evHigh = { ev: 0, evk: 0 }; // highest event id seen per upstream variable (restart detection, see #onEvents)
    this.resetSeq = false;
    this.stats = { frames: 0, digits: 0, captures: 0, maxInFlight: 0 };

    conn.on('ready', () => {
      // The handshake carried the visitor's SELF-REPORTED TurboWarp username (cloud.js keeps it on
      // conn.user): the one identity the abuse log can name. Log the session start now, when the
      // connection is admitted and the visitor is identified. remoteIp is the ws connection's socket
      // address (cloud.js), the one client-supplied-looking field that cannot be spoofed.
      if (this.abuse) {
        this.sessionLogged = true;
        this.abuse.sessionStart({ sessionId: this.sessionId, user: conn.user, token: this.token, ip: conn.remoteIp });
      }
      conn.send([['☁ f0', '0'], ['☁ seq', '0'], ['☁ ev', ''], ['☁ evk', ''], ['☁ st', 'waiting for the project...']]);
    });
    conn.on('set', (name, value) => (name === '☁ ev' || name === '☁ evk') && this.#onEvents(value, name === '☁ evk' ? 'evk' : 'ev'));
    conn.on('close', () => this.close());
  }

  /** Unacked frames (0 = idle). */
  get inFlight() {
    return Math.max(0, this.seq - this.acked);
  }

  /** Most unacked frames we allow: K-1 with a ring (a slot is only reused after its frame was drawn), 1 without. */
  get window() {
    return Math.max(1, Math.min(this.maxWindow, this.K - 1));
  }

  #hasRoom() {
    return this.seq - this.acked < this.window;
  }

  // ------------------------------------------------------------------ upstream events

  // Two upstream variables carry events (v1.3): `☁ ev` is everything (mouse, acks, navigation, ...) and `☁ evk`
  // holds ONLY kd / ku in their own rolling list, so a burst of other events can never evict a `ku` and stick a
  // key down (the general list would drop its oldest entry; TurboWarp sends only the newest value of a variable).
  // Event ids are one global sequence across both. Restart detection ("ids went back to 1") compares each variable
  // against its own high-water mark: a variable whose newest snapshot carries no new events sits BELOW the global
  // highest id all the time, which must not look like a restart.
  #onEvents(value, src = 'ev') {
    if (this.closed) return;
    const parsed = parseUpstream(value);
    const maxId = parsed.events.reduce((m, e) => Math.max(m, e.id), 0);
    // Snapshots only ever grow in id. A snapshot whose highest id is LOWER than what we have processed means the
    // project restarted (ids count from 1 again), so forget the old ids. The OTHER variable then also counts from 1:
    // lower its high-water mark too, or its first write of the new run would look like yet another restart.
    const restarted = maxId > 0 && maxId < this.evHigh[src];
    if (restarted) {
      this.evHigh.ev = Math.min(this.evHigh.ev, maxId);
      this.evHigh.evk = Math.min(this.evHigh.evk, maxId);
    } else {
      this.evHigh[src] = Math.max(this.evHigh[src], maxId);
    }
    if (restarted) this.deduper.reset();
    for (const ev of this.deduper.filter(parsed)) {
      if (restarted && ev.type === 'h') ev.restarted = true; // ids went back to 1: this hello is a project restart, not a keep-alive
      if (ev.type === 'a') this.#onAck(Number(ev.args[0])); // never queue acks behind slow page actions
      else if (ev.type === 'c' && ev.args.length === 0) {
        // the bare `c` claim (docs/claiming.md): an already-connected project asks for a fresh personal
        // link. Handled at once, like an ack: never queued behind a slow navigation or page action.
        if (this.onClaim) {
          try {
            this.onClaim();
          } catch (e) {
            this.log('claim error', e?.message);
          }
        }
      } else if ((ev.type === 'd' || ev.type === 'm' || ev.type === 'u' || ev.type === 'kd' || ev.type === 'ku') && this.started) this.#enqueueMouse(ev);
      else if ((ev.type === 'x' || ev.type === 'z' || ev.type === 'v' || ev.type === 'q') && this.started) this.resizeChain = this.resizeChain.then(() => this.#handle(ev)).catch((e) => this.log('event error', ev.type, e?.message)); // not behind a navigation; v/q are ordered with x/z so a mode + quality + size change applies in order
      else this.chain = this.chain.then(() => this.#handle(ev)).catch((e) => this.log('event error', ev.type, e?.message));
    }
  }

  #enqueueMouse(ev) {
    const q = this.mouseQueue;
    if (ev.type === 'm' && q.length && q[q.length - 1].type === 'm') q[q.length - 1] = ev; // only the newest position matters
    else q.push(ev);
    void this.#drainMouse();
  }

  async #drainMouse() {
    if (this.mouseBusy) return;
    this.mouseBusy = true;
    try {
      while (this.mouseQueue.length && !this.closed) {
        const ev = this.mouseQueue.shift();
        try {
          await this.#handle(ev);
        } catch (e) {
          this.log('event error', ev.type, e?.message);
        }
      }
    } finally {
      this.mouseBusy = false;
    }
  }

  /** `a,N` is CUMULATIVE: every frame up to N was drawn. */
  #onAck(n) {
    if (!(n > this.acked)) return; // stale or repeated
    this.acked = Math.min(n, this.seq); // an ack for a frame we never wrote (old numbering) cannot free more than we have written
    clearTimeout(this.ackTimer);
    this.ackTimer = null;
    if (this.inFlight) this.#armAckTimer(); // progress: give the rest a fresh timeout
    // a mode switch waited for the in-flight frames to be acked: now nothing pre-switch is left, capture the resync frame
    if (this.drainFirst && this.inFlight === 0) {
      this.drainFirst = false;
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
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
      this.drainFirst = false; // an in-flight mode switch was waiting on these frames; give up and capture now
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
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
        return this.#hello(Number(a[0]), Number(a[1]), Number(a[2]), a[3] === undefined ? 1 : Number(a[3]), ev.restarted === true, Number(a[4] ?? 0));
      case 'd':
        return this.session?.mouseDown(a[0], a[1]);
      case 'm':
        return this.session?.mouseMove(a[0], a[1]);
      case 'u':
        return this.session?.mouseUp(a[0], a[1]);
      case 'z': {
        // Chrome-style page zoom: the layout becomes base / Z while the scene (what we send) keeps its size.
        const pct = Number(a[0]);
        if (!(pct > 0) || pct === this.zoom) return;
        return this.#resize(this.W, this.H, true, { zoom: pct });
      }
      case 'v':
        // Video mode (docs/protocol.md "Video mode (v1.4)"): the user picked a lossy capture tier. The scene SIZE for the
        // half-res tier is the project's job (it reuses the `x` path, exactly like the Small switch); `v` only changes the
        // capture format + transform and forces a full resync.
        return this.#setVideoMode(Number(a[0]));
      case 'q':
        // QUALITY (v1.5): the user picked the posterise colour count and the JPEG quality (events.js clamped both).
        return this.#setQuality(a[0], a[1]);
      case 'x': {
        // `x,W,H`: the SCENE size (what the project draws). Full = the base from `h`, Small = base / 2: same layout, fewer pixels.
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
        // `c,x,y` is the LEGACY click (docs/protocol.md). A bare `c` (the claim) never reaches here --
        // #onEvents handles it at once -- and a one-argument `c` (an old malformed click, which the
        // parser used to drop) is ignored rather than clicked with an undefined coordinate.
        if (a.length !== 2) return;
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
      case 'kd':
        return this.session?.keyDown(String(a[0]));
      case 'ku':
        return this.session?.keyUp(String(a[0]));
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

  /**
   * `h` is IDEMPOTENT: the project repeats it every ~3 s until it has a frame, and every ~10 s as a keep-alive once frames stopped
   * flowing (reconnect after sleep, server restart). Only three things make it do work:
   *  - a FRESH session (nothing started yet, or the browser session is gone): start it and send a full frame, numbering from 1
   *    (the project sees seq go back and resyncs);
   *  - a project RESTART (`restarted`: the event ids went back to 1, see #onEvents): reset the numbering and send a full frame;
   *  - a different size than we have (re-configure).
   * Anything else (same size, session running, frames flowing or not) is a keep-alive and is ignored: no repaint of a static page.
   */
  async #hello(ver, W, H, K, restarted = false, zoomArg = 0) {
    if (ver !== 1) return this.#status(`unsupported protocol version ${ver}`);
    const sameSize = this.started && ((W === this.W && H === this.H) || (this.base && W === this.base.W && H === this.base.H));
    if (this.started && sameSize && !restarted) return;
    if (restarted && this.started) {
      // Project restarted (green flag again): it counts frames from 0 and has an empty pen layer.
      this.seq = 0;
      this.acked = 0;
      this.fullEndSeq = 0;
      this.#dropQueue();
      this.#clearSettle();
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
      // A restart goes back to normal video mode (the project's onflag resets its toggle too); the resize below sends the
      // full frame, so no separate resync is needed.
      if (this.videoMode !== VIDEO_MODE.NORMAL) {
        this.videoMode = VIDEO_MODE.NORMAL;
        this.frameTransform = null;
        void this.#applyCaptureFormat();
      }
      this.#seqRestart(K);
    } else if (!this.started && this.resetSeq) {
      this.resetSeq = false;
      this.#seqRestart(K);
    }
    // The ring size is the project's: it says how many slot variables (f0..) it has. Only change it when nothing is in flight.
    if (!this.started || restarted || !this.inFlight) this.K = Math.max(1, Math.min(MAX_RING, Number.isFinite(K) ? K : 1));
    // `h` defines the base (Full) size and carries the project's zoom (a restart sends 100, a keep-alive re-announces it),
    // so a reconnect restores the user's zoom atomically instead of the server guessing.
    await this.#resize(W, H, true, { base: { W, H }, zoom: zoomArg > 0 ? zoomArg : undefined });
  }

  /** The project took `last` from the cloud `seq` when it started, which still holds the old run's number. Say "0" first so a frame
   *  numbered 1 can never look like "no news" (old seq was 1). A ring project understands "seq went back" (it starts counting again); an old
   *  single-slot project would redraw its stale f0, so it is not told. */
  #seqRestart(K) {
    if (K > 1) this.conn.send([['☁ seq', '0']]);
  }

  /** The browser session died (page crash, browser gone, memory limit) but the connection is alive: forget everything that belonged
   *  to it. The project's next keep-alive `h` creates a fresh session and a full frame. */
  #sessionGone(reason) {
    this.log('browser session gone:', reason);
    this.session = null;
    this.started = false;
    this.viewGen++; // an in-flight capture of the dead page is discarded
    this.seq = 0;
    this.acked = 0;
    this.fullEndSeq = 0;
    this.sent = null;
    this.forceFull = true;
    this.resetSeq = true; // the project holds the old numbering: tell it before frame 1
    this.#dropQueue();
    this.#clearSettle();
    clearTimeout(this.ackTimer);
    this.ackTimer = null;
    this.mouseQueue.length = 0;
    this.#status('browser session ended; reconnecting...');
  }

  /** Ask the session for a view. A session without setView (old fakes) only knows window sizes. */
  async #setView(W, H, base, zoom) {
    this.viewGen++;
    try {
      if (typeof this.session.setView === 'function') await this.session.setView({ W, H, base, zoom: zoom / 100 });
      else await this.session.resize(W, H);
    } finally {
      this.viewGen++;
    }
    this.viewKey = `${W}x${H}|${base.W}x${base.H}|${zoom}`;
  }

  async #resize(W, H, full, { base, zoom } = {}) {
    if (!(W > 0 && H > 0)) return;
    if (base) this.base = base;
    if (zoom !== undefined) this.zoom = zoom;
    if (!this.session) {
      this.base ??= { W, H };
      // The browser session carries this connection's identity for egress marking (Via +
      // X-Scratch-Browser-Session, docs/hosting.md) and the opt-in per-request abuse audit
      // (user + ip reach the log lines).
      this.session = this.makeSession({
        ...this.sessionOptions,
        sessionId: this.sessionId ?? '',
        user: this.conn?.user ?? '',
        ip: this.conn?.remoteIp ?? null,
        audit: this.abuse,
      });
      this.session.on('dirty', () => {
        this.needCapture = true;
        this.#pump();
      });
      this.session.on('status', (s) => this.#status(s));
      // Policy closes (idle, lifetime) end the whole connection; a crash only ends the browser session.
      const session = this.session;
      session.on('close', (reason) => {
        if (this.session !== session) return;
        if (this.closed || /^(idle timeout|max lifetime reached|connection closed)$/.test(String(reason ?? ''))) this.close();
        else if (reason === undefined || reason === 'closed') this.close();
        else this.#sessionGone(reason);
      });
      this.viewGen++;
      await this.session.start({ W, H });
      await this.#applyCaptureFormat(); // a fresh (or recreated) session starts at png: restore the active video mode's format
      this.viewGen++;
      this.W = this.session.W || W;
      this.H = this.session.H || H;
      this.viewKey = `${W}x${H}|${this.base.W}x${this.base.H}|${this.zoom}`;
      this.started = true;
      // A fresh session starts at zoom 1: if the hello carried a different zoom, apply it now.
      if (this.zoom !== 100) await this.#setView(W, H, this.base, this.zoom);
      if (this.startUrl) this.session.navigate(this.startUrl).catch(noop);
    } else if (`${W}x${H}|${this.base.W}x${this.base.H}|${this.zoom}` !== this.viewKey || W !== this.W || H !== this.H) {
      await this.#setView(W, H, this.base, this.zoom);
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

  // ------------------------------------------------------------------ video mode (docs/video-mode.md)

  /** Push the current video mode's capture format + frame transform onto the session. In a lossy tier the USER's
   *  quality settings (`q` event) override the tier's built-in defaults; in normal mode they are simply unused. */
  async #applyCaptureFormat() {
    const spec = captureFormatFor(this.videoMode);
    if (isVideoMode(this.videoMode)) {
      spec.quality = this.jpegQ;
      // in a lossy tier the posterise is also what keeps the stroke count down, so it always applies
      spec.levels = levelsForCount(this.colours).levels;
    } else {
      // Normal mode is lossless: the user's Colours setting applies here too, but 256 = full colour = OFF
      // (the user asked for live colour control in the menu, not just for video tiers).
      spec.levels = this.colours < 256 ? levelsForCount(this.colours).levels : null;
    }
    this.frameTransform = spec.levels ? (rgb, W, H) => posterise(rgb, W, H, spec.levels) : null;
    if (typeof this.session?.setCaptureFormat === 'function') await this.session.setCaptureFormat(spec.format, spec.quality);
  }

  /**
   * QUALITY (v1.5, the `q,<colours>,<jpegQ>` event): store the user's colour count (a flat palette size, mapped to
   * per-channel levels by qm.levelsForCount) and JPEG quality. Like a mode change, a change is a FULL-FRAME RESYNC --
   * the picture on the project's canvas was posterised with the OLD levels, so a diff against it is only valid when
   * the transform is unchanged; the resync costs one full redraw. In normal mode (PNG, identity transform) nothing on
   * the wire or in the pipeline: a Colours setting below 256 posterises in normal mode too (256 = full colour = no
   * transform); jpegQ only matters in the lossy tiers (normal captures lossless PNG). Any change is a full resync.
   * jpegQ omitted (`q,<colours>` alone) keeps the current quality.
   */
  async #setQuality(colours, jpegQ) {
    const c = levelsForCount(colours).count;
    const q = jpegQ === undefined || jpegQ === null ? this.jpegQ : Math.min(95, Math.max(30, Math.round(Number(jpegQ))));
    if (c === this.colours && q === this.jpegQ) return; // idempotent (a repeated q)
    this.colours = c;
    this.jpegQ = q;
    this.log(`quality -> ${c} colours, jpeg q${q}`);
    await this.#applyCaptureFormat();
    this.#resync();
  }

  /**
   * Switch the video tier (`v,<mode>` from the project: the user's Video button). A mode change replaces `sent`
   * wholesale, so it forces a full FLAG_CLEAR resync with the send queue drained (see #resync). The scene SIZE is NOT
   * changed here: the half-res tier's size change is the project's `x` request (the same path the Small switch uses),
   * so there is no second scaling path.
   */
  async #setVideoMode(mode) {
    const spec = captureFormatFor(mode);
    if (spec.mode === this.videoMode) return; // idempotent (a repeated v)
    this.videoMode = spec.mode;
    await this.#applyCaptureFormat();
    this.#resync();
    this.log(`video mode -> ${spec.name}`);
  }

  /**
   * Force a full-frame resync: the project's canvas holds a picture made of the OLD mode's pixels, so the new mode's diff
   * is only valid against a picture encoded the same way. Drop what is queued, and (when frames are in flight) wait for them
   * to be acked before capturing, so no pre-switch diff mixes with the post-switch picture. Bounded by ackTimeoutMs so a lost
   * ack cannot wedge the session.
   */
  #resync() {
    this.forceFull = true;
    this.#dropQueue();
    this.#clearSettle();
    this.needCapture = true;
    if (this.inFlight > 0) {
      this.drainFirst = true;
      clearTimeout(this.drainTimer);
      this.drainTimer = setTimeout(() => {
        this.drainTimer = null;
        if (!this.drainFirst) return;
        this.drainFirst = false;
        this.acked = this.seq; // give up on the frames in flight: the full frame replaces all of it
        this.#pump();
      }, this.ackTimeoutMs);
      this.drainTimer.unref?.();
    } else {
      this.drainFirst = false;
      this.#pump();
    }
  }

  // ------------------------------------------------------------------ downstream frames

  #pump() {
    // 1. write what is waiting, as far as the window allows (the window opens with every ack)
    while (this.queue.length && this.#hasRoom()) this.#sendNext(this.queue.shift(), true);
    if (this.queue.length) return; // window full: nothing newer may be captured until this has gone out (no backlog)
    // 2. look at the page again, even with frames in flight (that is the pipelining): the diff is against `sent`. Only while the
    //    window has room, so the result can go out the moment it is ready: a diff captured while the window is full would sit in
    //    `queue` until the next ack and be that much staler than a capture started at the ack (measured: same frame rate, higher
    //    latency). With a one-frame window (old project) this is exactly "capture after the ack".
    if (this.needCapture && !this.capturing && !this.drainFirst && (this.#hasRoom() || this.speculate)) return void this.#capture(); // real changes always pre-empt the settle pass; drainFirst holds a mode-switch capture until in-flight frames are acked
    if (this.capturing) return;
    // 3. idle: the settle pass, then the (slower) idle repair
    while (this.refineQueue.length && this.#hasRoom()) this.#sendNext(this.refineQueue.shift(), false);
    if (this.refineQueue.length) return;
    this.#scheduleSettle();
    this.#scheduleRepair();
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

  /** Remember which pixels need a second pass, and which changed since the last repair. A pen pass leaves ~0.8% of the OLD
   *  colour behind, so only pixels whose colour changed by a lot matter: below SETTLE_MIN_DELTA per channel the ghost is under
   *  half a brightness level (docs/perf.md). Both trackers use the same delta filter. The settle `touched` map is cleared by
   *  every settle pass; the repair row intervals are only cleared by a repair itself (or a full frame, which re-drew everything
   *  at the current truth), so a repair covers ALL the accumulated ghosts, not just the recent ones. */
  #markTouched(runs, full, prev, next) {
    const settleOn = this.settleMs > 0;
    const repairOn = this.repairMs > 0;
    if (!settleOn && !repairOn) return;
    const n = this.W * this.H;
    if (settleOn) {
      if (!this.touched || this.touched.length !== n) this.touched = new Uint8Array(n);
      if (full || !prev) {
        this.touched.fill(1);
        this.touchedAny = true;
      }
    }
    if (repairOn) {
      if (!this.repairRows || this.repairRows.length !== this.H) {
        this.repairRows = new Uint8Array(this.H);
        this.repairMin = new Uint16Array(this.H);
        this.repairMax = new Uint16Array(this.H);
      }
      if (full || !prev) {
        this.repairRows.fill(0);
        this.repairPixels = 0;
      }
    }
    if (full || !prev) return;
    for (const r of runs) {
      const base = r.y * this.W + r.x;
      for (let i = 0; i < r.w; i++) {
        const p = (base + i) * 3;
        const d = Math.max(Math.abs(prev[p] - next[p]), Math.abs(prev[p + 1] - next[p + 1]), Math.abs(prev[p + 2] - next[p + 2]));
        if (d < SETTLE_MIN_DELTA) continue;
        if (settleOn && !this.touched[base + i]) {
          this.touched[base + i] = 1;
          this.touchedAny = true;
        }
        if (repairOn && !this.repairRows[r.y]) {
          // first changed pixel of the row: open its interval
          this.repairRows[r.y] = 1;
          this.repairMin[r.y] = r.x + i;
          this.repairMax[r.y] = r.x + i;
          this.repairPixels++;
        } else if (repairOn) {
          // widen the row's interval; pixels already inside it add nothing (the region, not the pixels, is tracked)
          if (r.x + i < this.repairMin[r.y]) {
            this.repairPixels += this.repairMin[r.y] - (r.x + i);
            this.repairMin[r.y] = r.x + i;
          }
          if (r.x + i > this.repairMax[r.y]) {
            this.repairPixels += (r.x + i) - this.repairMax[r.y];
            this.repairMax[r.y] = r.x + i;
          }
        }
      }
    }
  }

  #clearSettle() {
    clearTimeout(this.settleTimer);
    this.settleTimer = null;
    clearTimeout(this.repairTimer);
    this.repairTimer = null;
    this.refineQueue = [];
    this.touched?.fill(0);
    this.touchedAny = false;
    this.settlePasses = 0;
    // every caller is a full-truth reset point (restart, resync, resize, ack timeout, session gone): the
    // next frame is a full one, which re-draws everything and re-arms the repair tracker from scratch.
    this.repairRows?.fill(0);
    this.repairPixels = 0;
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
    // k = 2 (Small) pen passes cover ~93% of a pixel, not the ~99.2% of k = 1, so one settle pass leaves a faint ghost of the
    // old colour (max 18/255 on 0.196% of pixels; two more passes = 0, docs/small-mode.md). Re-mark the same runs so the next
    // idle pass redraws them once more, at most twice; a fresh capture resets the counter, so real changes always win.
    if (this.base && this.base.W / Math.max(1, this.W) >= 2 && this.settlePasses < 2) {
      for (const r of runs) {
        const o = r.y * this.W + r.x;
        for (let i = 0; i < r.w; i++) touched[o + i] = 1;
      }
      this.touchedAny = true;
      this.settlePasses++;
    }
    this.refineQueue = encodeFrames({ W, H, runs, clear: false, maxDigits: this.maxDigits, endOfBatch: this.frameGroups });
    this.log(`settle: ${runs.length} runs -> ${this.refineQueue.length} frame(s)`);
  }

  // ------------------------------------------------------------------ idle repair (REPAIR_MS)

  /** Arm the idle repair: fire once the pipeline has been quiet for REPAIR_MS. Like the settle timer,
   *  it is cleared by every frame that goes out and re-armed by the next idle #pump, so it measures
   *  idleness from the LAST frame. A pass is skipped (and re-armed later) whenever anything is still
   *  in flight, queued, capturing, or waiting to be drawn: idle = everything acked and nothing pending. */
  #scheduleRepair() {
    if (this.repairMs <= 0 || this.repairPixels === 0 || this.repairTimer) return;
    this.repairTimer = setTimeout(() => {
      this.repairTimer = null;
      if (this.closed || this.inFlight || this.queue.length || this.needCapture || this.capturing || this.refineQueue.length) return;
      this.#buildRepair();
      this.#pump();
    }, this.repairMs);
  }

  /** Re-send the CURRENT picture (`this.sent`) over the region that changed since the last repair, as
   *  ordinary frames through `refineQueue` (the ring window is respected, and a fresh capture replaces
   *  whatever is still unsent, exactly like the settle pass). One pass coalesces every idle repair: the
   *  tracker is cleared here; whatever the page does next is marked anew. When the marked region is most
   *  of the frame (the ~60% cap) a region pass would cost more than the whole picture and repeat after
   *  every idle, so the WHOLE frame goes out once instead. The client draws it as a normal frame. */
  #buildRepair() {
    const { W, H, sent } = this;
    const rows = this.repairRows;
    if (!sent || !rows || sent.length !== W * H * 3) {
      // the picture was reset (resize / resync / session gone) and not re-captured yet: nothing valid to re-send
      if (rows) rows.fill(0);
      this.repairPixels = 0;
      return;
    }
    const min = this.repairMin;
    const max = this.repairMax;
    const region = this.repairPixels;
    let runs;
    if (region > W * H * 0.6) {
      runs = fullFrameRuns(sent, W, H);
    } else {
      runs = [];
      for (let y = 0; y < H; y++) {
        if (!rows[y]) continue;
        let x = min[y];
        const xEnd = max[y];
        while (x <= xEnd) {
          let p = (y * W + x) * 3;
          const r = sent[p];
          const g = sent[p + 1];
          const b = sent[p + 2];
          const start = x;
          x++;
          while (x <= xEnd) {
            p = (y * W + x) * 3;
            if (sent[p] !== r || sent[p + 1] !== g || sent[p + 2] !== b) break;
            x++;
          }
          runs.push({ x: start, y, w: x - start, rgb: (r << 16) | (g << 8) | b });
        }
      }
    }
    rows.fill(0);
    this.repairPixels = 0;
    if (!runs.length) return;
    this.refineQueue = encodeFrames({ W, H, runs, clear: false, maxDigits: this.maxDigits, endOfBatch: this.frameGroups });
    this.log(`repair: ${region} px in ${runs.length} run(s) -> ${this.refineQueue.length} frame(s)`);
  }

  // ------------------------------------------------------------------ capture

  async #capture() {
    this.capturing = true;
    this.needCapture = false;
    const gen = this.viewGen;
    try {
      let timer;
      const shot = await Promise.race([
        this.session.screenshot(),
        new Promise((_, rej) => (timer = setTimeout(() => rej(new Error(`screenshot timed out after ${this.captureTimeoutMs} ms`)), this.captureTimeoutMs))),
      ]).finally(() => clearTimeout(timer));
      this.captureFailures = 0;
      this.stats.captures++;
      if (gen !== this.viewGen) {
        // The view (resolution / zoom) changed while this screenshot was being taken: it may show the page before the change at the
        // very same size (a zoom change keeps the scene size, so the size check below cannot catch it). Never use it.
        this.log('screenshot discarded: the view changed while it was taken');
        this.needCapture = true;
        return;
      }
      if (shot.W !== this.W || shot.H !== this.H) {
        // The page is not (yet) the size the project asked for: right after a resize the compositor can hand back a frame of the
        // OLD size. The project's request is the truth, never the screenshot. Adopting the screenshot's size used to send a
        // small-mode picture to a project that had just switched to full mode ("the window is zoomed in"), and nothing
        // triggered another capture, because resizing a window changes no DOM. So: discard it and look again shortly.
        this.sizeMismatches++;
        this.log(`screenshot is ${shot.W}x${shot.H}, expected ${this.W}x${this.H}: retry ${this.sizeMismatches}`);
        if (this.sizeMismatches === 4 || this.sizeMismatches === 20) await this.#setView(this.W, this.H, this.base ?? { W: this.W, H: this.H }, this.zoom); // nudge it
        this.#captureSoon(this.sizeMismatches <= 60 ? 80 : 1000); // never give up: nothing else would ask again
        return;
      }
      this.sizeMismatches = 0;
      // Video mode: transform the captured RGB BEFORE diffing and store the TRANSFORMED picture in `sent` (the project draws
      // the transformed pixels, so the diff must be against what it drew). Identity when no mode is active.
      const pic = this.frameTransform ? this.frameTransform(shot.rgb, this.W, this.H) : shot.rgb;
      const full = this.forceFull || !this.sent || this.sent.length !== pic.length;
      // NEWEST-FRAME-WINS (docs/pipeline.md, docs/video-mode.md): a frame the project may land on WITHOUT the frames
      // before it must be a complete picture. In the video tiers EVERY frame is one: video content changes most pixels
      // anyway, so fullFrameRuns costs about the same as the diff (measured: 147k vs 140k runs on gradient-y content),
      // and every frame can then be drawn on its own -- when frames arrive faster than the project draws, it skips the
      // backlog straight to the newest instead of replaying stale frames. Normal mode keeps diffs (they MUST be applied
      // in order) and only a real full capture is self-contained. Single-payload encodes are marked FLAG_SELFCONTAINED
      // so the project can tell; a full that split is not reproducible from one frame and is drawn in order as today.
      const whole = full || isVideoMode(this.videoMode);
      // An identical re-capture (a poll timer, a dirty mark that changed nothing) must stay a no-op: the diff path
      // produced zero runs and sent nothing, but fullFrameRuns always produces runs, so an unchanged picture has to
      // be recognised explicitly. A forced full (`full`) goes out even when the picture is unchanged.
      const unchanged =
        !full &&
        this.sent &&
        pic.length === this.sent.length &&
        Buffer.compare(
          Buffer.from(pic.buffer, pic.byteOffset, pic.byteLength),
          Buffer.from(this.sent.buffer, this.sent.byteOffset, this.sent.byteLength),
        ) === 0;
      const runs = unchanged ? [] : whole ? fullFrameRuns(pic, this.W, this.H) : diffToRuns(this.sent, pic, this.W, this.H);
      if (full || runs.length) {
        const payloads = encodeFrames({ W: this.W, H: this.H, runs, clear: full, maxDigits: this.maxDigits, endOfBatch: this.frameGroups, selfContained: whole });
        this.queue.push(...payloads); // `queue` was empty: a capture only starts when nothing is waiting
        if (full) {
          this.lastFullAt = Date.now();
          this.fullQueued = payloads.length;
        }
        const prevPicture = this.sent;
        this.sent = pic;
        this.forceFull = false;
        this.refineQueue = []; // anything unsent was drawn from the previous picture: stale now
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
        clearTimeout(this.repairTimer);
        this.repairTimer = null;
        this.#markTouched(runs, full, prevPicture, pic);
        this.settlePasses = 0;
        this.log(`capture: ${full ? 'full' : whole ? 'whole' : 'diff'} ${runs.length} runs -> ${payloads.length} frame(s)`);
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
    clearTimeout(this.repairTimer); // a frame just went out: idle (and the repair's quiet window) starts over
    this.repairTimer = null;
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
    // The abuse log's session_end only follows a session_start (a refused connection that never
    // completed its handshake logged neither).
    if (this.abuse && this.sessionLogged) this.abuse.sessionEnd({ sessionId: this.sessionId, user: this.conn?.user });
    clearTimeout(this.ackTimer);
    this.ackTimer = null;
    clearTimeout(this.settleTimer);
    clearTimeout(this.repairTimer);
    clearTimeout(this.drainTimer);
    this.drainTimer = null;
    for (const t of this.laterTimers) clearTimeout(t);
    this.session?.close('connection closed').catch?.(noop);
    this.conn.close?.();
  }
}
