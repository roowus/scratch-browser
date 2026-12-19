// Browser audio side channel (optional; env AUDIO=1, see docs/audio-impl.md).
//
// One capture per LiveSession: a Playwright init script (injected into the session's browser
// context, so it survives navigations and is not subject to page CSP) patches
// HTMLMediaElement.prototype.play so every <audio>/<video> element that plays is routed through a
// page AudioContext, recorded with MediaRecorder (webm/opus, ~100 ms chunks) and shipped to the
// server through an exposeBinding callback (base64 in, no page network traffic, so the request
// policy in session.js never sees it). The server forwards the chunks to consumer WebSocket
// connections (the TurboWarp extension in scratch/audio/) which decode with WebAudio and schedule
// gapless playback.
//
// What this CANNOT capture: audio that never goes through HTMLMediaElement.play -- WebAudio-only
// games, getUserMedia streams, DRM/EME-protected media. Also nothing when the page blocks the
// patch (it cannot: the init script runs before page scripts) or when the browser cannot run
// MediaRecorder.
//
// Transport: a separate tiny HTTP + WebSocket server (default port PORT+1, env AUDIO_PORT), so
// cloud.js and the frame pipeline are not touched. Frame format (binary WebSocket messages,
// server -> consumer):
//
//     2 bytes  big-endian N = length of the JSON control line
//     N bytes  UTF-8 JSON  {"s":<seq>,"t":<page ms>,"h":0|1}
//     rest     one webm/opus chunk (h=1 marks the chunk that carries the webm header)
//
// Client -> server: small JSON text messages only ({"m":"ready"}); anything bigger is ignored.
//
// Drop policy: live audio is never queued. A chunk is dropped for a consumer whose socket has
// fallen behind (bufferedAmount over the cap, or the chunk older than maxLagMs on the wire).

import { EventEmitter } from 'node:events';
import http from 'node:http';
import { WebSocketServer } from 'ws';

export const DEFAULTS = Object.freeze({
  /** 2-byte JSON length + JSON + chunk; also the ws maxPayload both ways. */
  maxFrameBytes: 1 << 20,
  /** MediaRecorder timeslice (ms) requested in the page. */
  chunkMs: 100,
  /** A consumer whose socket buffers more than this many bytes loses chunks (live audio, never queue). */
  maxBufferedBytes: 256 * 1024,
  /** A chunk older than this (ms, wire age) is dropped for a lagging consumer. */
  maxLagMs: 500,
});

// --------------------------------------------------------------------------- framing

/** Pack one audio chunk: control line + binary payload. Returns a Buffer. */
export function frameChunk(seq, tsMs, payload, { header = 0 } = {}) {
  const ctrl = Buffer.from(JSON.stringify({ s: seq | 0, t: Math.round(tsMs), h: header ? 1 : 0 }), 'utf8');
  if (ctrl.length > 0xffff) throw new Error('control line too long');
  const body = payload instanceof Uint8Array ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength) : Buffer.alloc(0);
  const out = Buffer.allocUnsafe(2 + ctrl.length + body.length);
  out.writeUInt16BE(ctrl.length, 0);
  ctrl.copy(out, 2);
  body.copy(out, 2 + ctrl.length);
  return out;
}

/** Unpack a framed chunk. Returns { seq, ts, header, payload } or null when malformed. */
export function parseFrame(buf) {
  if (!(buf instanceof Uint8Array) || buf.length < 4) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = b.readUInt16BE(0);
  if (n < 2 || 2 + n > b.length) return null;
  let ctrl;
  try {
    ctrl = JSON.parse(b.toString('utf8', 2, 2 + n));
  } catch {
    return null;
  }
  if (ctrl === null || typeof ctrl !== 'object' || !Number.isFinite(ctrl.s) || !Number.isFinite(ctrl.t)) return null;
  return { seq: ctrl.s, ts: ctrl.t, header: ctrl.h === 1, payload: b.subarray(2 + n) };
}

// --------------------------------------------------------------------------- drop policy

/**
 * Per-consumer drop decision (live audio: never queue). Pure apart from the clock, which the
 * caller passes in so tests stay deterministic.
 */
export class DropPolicy {
  constructor({ maxBufferedBytes = DEFAULTS.maxBufferedBytes, maxLagMs = DEFAULTS.maxLagMs } = {}) {
    this.maxBufferedBytes = maxBufferedBytes;
    this.maxLagMs = maxLagMs;
    this.dropped = 0;
    this.sent = 0;
  }

  /**
   * Should this chunk go to this consumer? `recvT` is when the server received the chunk,
   * `bufferedAmount` the consumer socket's unsent backlog, `now` the current time.
   */
  decide(recvT, bufferedAmount, now = Date.now()) {
    const drop =
      !Number.isFinite(recvT) ||
      now - recvT > this.maxLagMs || // sat in a queue somewhere: too old to be worth playing
      (bufferedAmount | 0) > this.maxBufferedBytes; // the socket itself is behind
    if (drop) this.dropped++;
    else this.sent++;
    return drop ? 'drop' : 'send';
  }
}

// --------------------------------------------------------------------------- hub + server

/**
 * Routes chunks from capture sources to consumer WebSockets. One source per live session
 * (`addSource(id)`), consumers choose a source with /audio?session=<id> or get the most recently
 * active one. Emits 'consumer' (ws) / 'close' for the server's bookkeeping and tests.
 */
export class AudioHub extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.sources = new Map(); // id -> { header: Buffer|null, consumers: Set<ws>, policy: DropPolicy, lastPush: number }
    this.lastSourceId = null;
    this.maxFrameBytes = opts.maxFrameBytes ?? DEFAULTS.maxFrameBytes;
  }

  source(id) {
    return this.sources.get(id) ?? null;
  }

  /** Register a capture source. Returns { push(seq, ts, chunk, isFirst), close() }. */
  addSource(id) {
    const src = { id, header: null, consumers: new Set(), policy: new DropPolicy(), lastPush: 0 };
    // Kept on the source itself so the page binding (which only knows the session id) can reach it.
    src.push = (seq, ts, chunk, isFirst = false) => this.#push(src, seq, ts, chunk, isFirst);
    this.sources.set(id, src);
    this.lastSourceId = id;
    return { push: src.push, close: () => this.removeSource(id) };
  }

  removeSource(id) {
    const src = this.sources.get(id);
    if (!src) return;
    this.sources.delete(id);
    for (const ws of src.consumers) {
      try {
        ws.close(1000, 'audio session ended');
      } catch {
        /* already gone */
      }
    }
    src.consumers.clear();
  }

  /** The source a consumer at `url` should hear: ?session=<id>, else the most recently active capture. */
  route(url) {
    let want = null;
    try {
      want = new URL(url, 'http://x').searchParams.get('session');
    } catch {
      want = null;
    }
    if (want && this.sources.has(want)) return this.sources.get(want);
    if (want) return null; // the caller asked for a specific session and there is none (yet): do not play someone else's audio
    if (this.lastSourceId && this.sources.has(this.lastSourceId)) return this.sources.get(this.lastSourceId);
    return null;
  }

  /** A new consumer WebSocket. Sends the stored webm header first, if one was captured. */
  addConsumer(url, ws) {
    const src = this.route(url);
    if (!src) {
      try {
        ws.close(4004, 'no audio session');
      } catch {
        /* ignore */
      }
      return null;
    }
    src.consumers.add(ws);
    if (src.header) this.#send(src, ws, { seq: -1, ts: Date.now(), header: true, chunk: src.header });
    return src;
  }

  removeConsumer(ws, src = null) {
    for (const s of src ? [src] : this.sources.values()) s.consumers.delete(ws);
  }

  #push(src, seq, ts, chunk, isFirst) {
    if (!Buffer.isBuffer(chunk) || chunk.length === 0 || chunk.length > this.maxFrameBytes) return false;
    src.lastPush = Date.now();
    if (isFirst) src.header = Buffer.from(chunk); // every future consumer needs it to decode
    for (const ws of src.consumers) this.#send(src, ws, { seq, ts: ts || src.lastPush, header: isFirst, chunk });
    return true;
  }

  #send(src, ws, { seq, ts, header, chunk }) {
    if (ws.readyState !== ws.OPEN) return;
    const decision = src.policy.decide(ts, ws.bufferedAmount ?? 0);
    if (decision === 'drop') return; // live audio: skip, never queue
    try {
      ws.send(frameChunk(seq, ts, chunk, { header }));
    } catch {
      /* 'close' follows */
    }
  }
}

/**
 * Start the audio side server (separate port, so cloud.js stays untouched).
 * Resolves to { port, hub, close() }.
 */
/** Attach the audio hub to an EXISTING http server at the /audio path (the preferred mode: no second port to juggle;
 *  the extension just connects to its own origin + /audio). Returns a detach() that removes the upgrade listener. */
export function attachAudioHub(httpServer, { hub = new AudioHub() } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: DEFAULTS.maxFrameBytes });
  const route = (req, socket, head) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path !== '/audio') return false;
    wss.handleUpgrade(req, socket, head, (ws) => hub.addConsumer(req.url, ws));
    return true;
  };
  httpServer.on('upgrade', (req, socket, head) => {
    // Do NOT destroy unhandled sockets: the cloud server's own upgrade listener runs for the same event
    // (Node calls every listener), and a destroy here killed every cloud connection the moment AUDIO=1
    // moved the hub onto the main port ("closed after 0 frames"). A path we do not own is someone else's.
    try {
      route(req, socket, head);
    } catch {
      /* socket errors surface on 'close' */
    }
  });
  return { wss, hub, detach: () => httpServer.off('upgrade', route) };
}

export function startAudioServer({ port = 9081, host = '127.0.0.1', hub = new AudioHub() } = {}) {
  return new Promise((resolve, reject) => {
    const httpServer = http.createServer((req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' });
      res.end('This is the scratch-browser audio side channel (WebSocket /audio).\n');
    });
    const wss = new WebSocketServer({ server: httpServer, maxPayload: DEFAULTS.maxFrameBytes });
    httpServer.once('error', reject);
    httpServer.once('listening', () => {
      httpServer.on('error', (err) => console.error(`[audio] http server error: ${err?.message ?? err}`));
      wss.on('error', (err) => console.error(`[audio] websocket server error: ${err?.message ?? err}`));
      wss.on('connection', (ws, req) => {
        const path = (req.url ?? '/audio').split('?')[0];
        if (path !== '/audio') {
          try {
            ws.close(4004, 'unknown path');
          } catch {
            /* ignore */
          }
          return;
        }
        if (!hub.addConsumer(req.url, ws)) return;
        ws.on('close', () => hub.removeConsumer(ws));
        ws.on('error', () => {});
        ws.on('message', (data, isBinary) => {
          if (isBinary) return; // consumers only send control lines
          if (data.length > 4096) return ws.close(4005, 'control line too long');
          // {"m":"ready"} / {"m":"stop"} / future controls; nothing needs a reply yet.
        });
      });
      resolve({ port: httpServer.address().port, hub, httpServer, wss, close: () => new Promise((res) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => httpServer.close(() => res()));
      }) });
    });
    httpServer.listen(port, host);
  });
}

// --------------------------------------------------------------------------- capture

/**
 * The capture script. Installed in the page in TWO ways, whichever works:
 *  - as a Playwright init script (runs before any page script -- but under the stealth driver
 *    (patchright) init scripts are stripped, ALL of them, session.js's own counter included);
 *  - re-installed and re-invoked by a Node-side timer through page.evaluate (~every second), which
 *    works under every driver. The first second of audio after a navigation can be missed this way.
 * The script defines window.__sbAudioTap (idempotent) and calls it. Tapping: patch
 * HTMLMediaElement.play so every playing element joins one page AudioContext
 * (MediaElementSource -> MediaStreamDestination), recorded by MediaRecorder (webm/opus, 100 ms),
 * shipped through the `sbAudioChunk` binding (base64; no page network traffic, so the request
 * policy in session.js never sees it). bindReady() reports whether the binding exists.
 */
export const CAPTURE_SCRIPT = String.raw`
(() => {
  if (window.__sbAudioTap) { window.__sbAudioTap(); return; } // already installed: just tap again
  var ctx = null, dest = null, recorder = null, seq = 0;
  var outbox = []; // chunks waiting for the Node-side poller (used when the binding is missing, e.g. patchright)
  var emit = function (bytes, isHeader) {
    var b64 = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      b64 += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 0x8000, bytes.length)));
    }
    var item = { s: seq++, t: Date.now(), b64: btoa(b64), f: !!isHeader };
    if (typeof window.sbAudioChunk === 'function') {
      try { window.sbAudioChunk(item.s, item.t, item.b64, item.f); return; } catch (e) { /* fall through */ }
    }
    outbox.push(item);
    if (outbox.length > 30) outbox.shift(); // live audio: the poller is too slow, drop the oldest
  };
  // MediaRecorder's timeslice chunks are NOT aligned to the webm structure (observed: a 1-byte
  // first chunk, later flushes splitting a Cluster id in half). A player can only decode a chunk
  // on its own by prepending the webm "header" (EBML + segment + info + tracks, everything before
  // the first Cluster) to one COMPLETE Cluster (id 1F 43 B6 75). So: buffer the beginning until
  // the first Cluster starts and send that prefix once (marked as the header), then re-chunk the
  // stream at Cluster boundaries, holding each Cluster until the next one starts (one timeslice of
  // extra latency, ~100 ms). A random 4-byte collision inside opus data can theoretically split a
  // cluster wrong once: one glitched chunk, the stream continues (documented in docs/audio-impl.md).
  var MAGIC = [0x1f, 0x43, 0xb6, 0x75];
  var headerDone = false;
  var pending = new Uint8Array(0); // everything captured but not yet sent, at a cluster boundary
  var findClusterStart = function (bytes, from) {
    outer: for (var i = from | 0; i + 4 <= bytes.length; i++) {
      for (var j = 0; j < 4; j++) if (bytes[i + j] !== MAGIC[j]) continue outer;
      return i;
    }
    return -1;
  };
  var cat = function (a, b) {
    var m = new Uint8Array(a.length + b.length);
    m.set(a, 0);
    m.set(b, a.length);
    return m;
  };
  var onData = function (e) {
    if (!e.data || !e.data.size) return;
    e.data.arrayBuffer().then(function (buf) {
      var bytes = new Uint8Array(buf);
      pending = cat(pending, bytes);
      if (!headerDone) {
        var h = findClusterStart(pending, 0);
        if (h < 0) {
          if (pending.length > 1 << 20) {
            headerDone = true; // no webm header found in 1 MB: give up and pass raw chunks through
          }
          return;
        }
        if (h > 0) emit(pending.subarray(0, h), true); // the header chunk (no samples in it)
        pending = pending.subarray(h);
        headerDone = true;
      }
      for (;;) {
        var next = findClusterStart(pending, 1); // a complete cluster ends where the next one starts
        if (next < 0) return; // hold the incomplete cluster until its end is known
        emit(pending.subarray(0, next), false);
        pending = pending.subarray(next);
      }
    }).catch(function () {});
  };
  var ensure = function () {
    if (!ctx) {
      ctx = new AudioContext();
      dest = ctx.createMediaStreamDestination();
    }
    if (ctx.state === 'suspended') ctx.resume().catch(function () {});
    return ctx;
  };
  var startRecorder = function () {
    if (recorder) return;
    try { recorder = new MediaRecorder(dest.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 96000 }); } catch (e) { return; }
    recorder.ondataavailable = onData;
    recorder.onstop = function () { recorder = null; };
    recorder.start(100);
  };
  var origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    try {
      ensure();
      if (!this.__sbAudioTapped) {
        this.__sbAudioTapped = true;
        ctx.createMediaElementSource(this).connect(dest);
      }
      startRecorder();
    } catch (e) { /* never break the page's own play() */ }
    return origPlay.call(this);
  };
  // Tap media elements that are ALREADY playing (possible when the script arrives after the page's
  // own scripts -- the polling injector): routing an element into an AudioContext mid-play works.
  window.__sbAudioTap = function () {
    var els = document.querySelectorAll('audio,video');
    var playing = false;
    for (var i = 0; i < els.length; i++) {
      if (!els[i].paused && !els[i].ended) playing = true;
    }
    if (!playing) return; // nothing plays: the play() patch handles later plays
    ensure();
    for (var j = 0; j < els.length; j++) {
      try {
        if (!els[j].__sbAudioTapped) {
          els[j].__sbAudioTapped = true;
          ctx.createMediaElementSource(els[j]).connect(dest);
        }
      } catch (e) { /* already attached to another context, or not playable: skip */ }
    }
    startRecorder();
  };
  window.__sbAudioTake = function () {
    var o = outbox;
    outbox = [];
    return o;
  };
  window.__sbAudioTap();
})();`

/**
 * Turn audio capture on for one browser session. Call right after `session.start()` resolved
 * (the context exists then; the init script applies to this page and every later navigation).
 * Returns { stop() }. Never throws into the caller: capture failing must not break the session.
 */
export async function attachAudioCapture({ session, sessionId, hub, log = () => {} }) {
  const page = session.page;
  if (!page) throw new Error('session has no page (call after start())');
  hub.addSource(sessionId); // replaces any earlier capture for this session id (a relaunched browser)
  // NOTE: exposeBinding/addInitScript are NOT used here — under the stealth driver (patchright) they HANG (the calls
  // never resolve), which used to hang the whole session start: zero frames, "waiting for the browser server" forever.
  // The stealth driver also strips injected scripts anyway. The Node-side poller below is the ONLY transport: it
  // re-installs the idempotent capture script through page.evaluate every 250 ms and DRAINS the page's outbox in the
  // same call. An evaluate that races with a navigation just throws and is retried next tick.
  const tapTimer = setInterval(() => {
    void (async () => {
      const taken = await page.evaluate(
        `(() => { ${CAPTURE_SCRIPT}; return window.__sbAudioTake ? window.__sbAudioTake() : []; })()`,
      ).catch(() => null);
      const src = hub.source(sessionId);
      if (!src || !Array.isArray(taken)) return;
      for (const item of taken) {
        try {
          src.push(item.s, item.t, Buffer.from(item.b64, 'base64'), item.f);
        } catch (e) {
          log('audio chunk error', e?.message);
        }
      }
    })();
  }, 250);
  tapTimer.unref?.();
  log(`audio capture attached to session ${sessionId}`);
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(tapTimer);
    hub.removeSource(sessionId);
  };
  return { stop };
}

/**
 * Convenience used by index.js: wrap a BrowserSession constructor so that, once started, each
 * session captures audio for `sessionId` into `hub`. Returns a `makeSession(sessionOptions)`
 * function suitable for LiveSession's `makeSession` option (which calls it, then calls
 * `start()` on the result itself).
 */
export function audioCaptureMakeSession(BrowserSessionCtor, hub, sessionId, log = () => {}) {
  return (sessionOptions) => {
    const s = new BrowserSessionCtor(sessionOptions);
    const origStart = s.start.bind(s);
    s.start = async (...args) => {
      const r = await origStart(...args);
      try {
        s.audioCapture = await attachAudioCapture({ session: s, sessionId, hub, log });
      } catch (e) {
        log('audio capture attach failed:', e?.message);
      }
      return r;
    };
    const origClose = s.close.bind(s);
    s.close = async (...args) => {
      try {
        s.audioCapture?.stop();
      } catch {
        /* ignore */
      }
      return origClose(...args);
    };
    return s;
  };
}
