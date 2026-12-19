// TurboWarp custom extension: "Browser Audio" for the Scratch Browser project.
//
// UNSANDBOXED only (like the pixel pipeline, it never WORKS on scratch.mit.edu; it works in the
// packaged player -- the sb3's extensionURLs load unsandboxed there -- and in TurboWarp Desktop).
// Developed from the feasibility draft in tools/research/audio/audio-extension.js.
// Loaded SANDBOXED (scratch.mit.edu, the sandboxed editor), it registers a graceful no-op instead
// of throwing: a throw inside TurboWarp's sandbox crashes the whole GUI ("page has crashed").
//
// The extension opens its OWN WebSocket to the server's audio side channel (server/src/audio.js,
// separate port, default ws://127.0.0.1:9081/audio) and the server pushes webm/opus chunks. Each
// binary WebSocket frame is:
//
//     2 bytes  big-endian N = length of the JSON control line
//     N bytes  UTF-8 JSON  {"s":<seq>,"t":<page ms>,"h":0|1}   (h=1: chunk carries the webm header)
//     rest     one webm/opus chunk
//
// A chunk with h=0 is decoded by PREPENDING the first chunk ever received on the connection (the
// webm header): decodeAudioData(header + chunk) yields exactly that chunk's PCM. Chunks are then
// scheduled gaplessly on an AudioBufferSourceNode chain driven by the AudioContext clock; if the
// chain falls behind (a late chunk), the play head jumps to now instead of accumulating silence.
//
// Blocks:
//   connect audio [URL]      open the side channel (empty URL: derive from this page's origin,
//                            port + 1)
//   stop audio               close the side channel and stop playback
//   volume [P] %
//   (reporter) is playing    connected and chunks are arriving
//   (reporter) chunks dropped   chunks the server skipped because WE lagged (plus local decode skips)
//
// SELF-TRIGGER (the primary path; the blocks are for MANUAL use in the editor). Goboscript CANNOT
// emit calls to extension blocks ("unrecognized procedure" -- the same finding as the clipboard
// extension), so a project could never start audio by calling `connect audio`. Instead the
// extension watches the project's own upstream event list `☁ ev` through the VM and reacts to the
// proposed audio events `au,1[,port]` (on) / `au,0` (off) -- see docs/audio-impl.md, "Self-trigger
// protocol (proposed)". It polls ~120 ms (AudioWatcher: pure, unit-tested in Node), keeps the
// highest event id it processed (the project restarts ids at 1 on the green flag, which it
// detects), connects/disconnects on the state edges, re-connects by itself when the socket dies
// (rate limited to 1/s), and re-asserts the stage variable `audio_ext = 1` every poll so the
// project knows the extension is loaded. The project therefore needs ZERO extension calls.
// window.__sbAudioStats mirrors the connection state for debugging / tests.
//
// Because that connect runs from a TIMER, its AudioContext would be created without a user gesture
// (autoplay policy: born suspended, timer-driven resume() refused -- silent output). The context is
// therefore created/resumed on the first real pointerdown/keydown instead; see start().
//
// Limitations (docs/audio-impl.md): only audio that goes through HTMLMediaElement (audio/video
// elements) is captured server-side; WebAudio-only games are silent.

(function (Scratch) {
  'use strict';

  const EXT_ID = 'scratch-browser-audio'; // the extension's own id, mirrored to window for diagnostics

  /**
   * Pure gapless-chunk scheduler, split out so it can be unit-tested in Node (the tests require
   * this file as a module; in the browser `module` does not exist and the export is skipped).
   * The caller supplies the clock and the "play this buffer at time t" primitive.
   */
  class Scheduler {
    /**
     * @param deps { now(): seconds on the audio clock; play(buffer, when): called for every chunk;
     *               minLead: seconds of head start before the first chunk (0.06) }
     */
    constructor({ now, play, minLead = 0.06, maxAhead = 1 } = {}) {
      if (typeof now !== 'function' || typeof play !== 'function') throw new Error('Scheduler needs now() and play()');
      this.now = now;
      this.play = play;
      this.minLead = minLead;
      this.maxAhead = maxAhead;
      this.head = -1; // audio-clock time the next chunk starts at (-1: nothing scheduled yet)
    }

    reset() {
      this.head = -1;
    }

    /** Schedule one decoded chunk. Returns the time it will start at. */
    push(buffer) {
      const now = this.now();
      // Drift correction: a chunk that arrives late must not push silence into the chain, and a
      // head that ran far ahead (clock hiccup, burst) is pulled back so volume changes apply sooner.
      if (this.head < now + this.minLead || this.head > now + this.maxAhead) this.head = now + this.minLead;
      const when = this.head;
      this.play(buffer, when);
      this.head = when + buffer.duration;
      return when;
    }

    /** Seconds of buffered audio still to be played (0 when idle). */
    get buffered() {
      return this.head < 0 ? 0 : Math.max(0, this.head - this.now());
    }
  }

  /** Parse one server frame: 2-byte BE JSON length + JSON + chunk bytes. Returns null when malformed. */
  function parseFrame(data) {
    let b;
    if (data instanceof ArrayBuffer) b = new Uint8Array(data);
    else if (data && data.buffer instanceof ArrayBuffer) b = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else return null;
    if (b.length < 4) return null;
    const n = (b[0] << 8) | b[1];
    if (n < 2 || 2 + n > b.length) return null;
    let ctrl;
    try {
      ctrl = JSON.parse(new TextDecoder().decode(b.subarray(2, 2 + n)));
    } catch {
      return null;
    }
    if (!ctrl || typeof ctrl !== 'object' || typeof ctrl.s !== 'number' || typeof ctrl.t !== 'number') return null;
    return { seq: ctrl.s, ts: ctrl.t, header: ctrl.h === 1, chunk: b.slice(2 + n) };
  }

  // ----------------------------------------------------------------- self-trigger (the primary path)

  const EV_SEPARATOR = '¦'; // U+00A6, the rolling-list separator of docs/protocol.md "Upstream events"

  /**
   * Pure watcher for the audio events in the project's `☁ ev` rolling list. `read()` supplies the
   * current list ("id,type,args¦..."), `act(on, port)` is called on every audio state EDGE (on:
   * boolean, port: number|null -- absent/invalid port means "derive it from the page origin").
   * Stateless about the VM, so it is unit-tested in Node with a fake. Keeps the highest event id
   * it processed; a list whose ids went BACKWARDS (the project restarts ids at 1 on the green
   * flag) is treated as a restart and re-processed from scratch.
   */
  class AudioWatcher {
    constructor({ read, act } = {}) {
      if (typeof read !== 'function' || typeof act !== 'function') throw new Error('AudioWatcher needs read() and act()');
      this.read = read;
      this.act = act;
      this.lastId = 0;
      this.on = false;
      this.port = null;
    }

    tick() {
      let v;
      try {
        v = String(this.read() ?? '');
      } catch {
        return null;
      }
      if (!v) return null;
      // A project restart ships a list of NEW small ids: start over so its `au` is seen again.
      let maxId = 0;
      for (const raw of v.split(EV_SEPARATOR)) {
        const id = Number(raw.slice(0, Math.max(raw.indexOf(','), 0)));
        if (Number.isSafeInteger(id) && id > maxId) maxId = id;
      }
      if (maxId > 0 && maxId < this.lastId) this.lastId = 0;
      let applied = null;
      for (const raw of v.split(EV_SEPARATOR)) {
        const c1 = raw.indexOf(',');
        if (c1 < 0) continue;
        const id = Number(raw.slice(0, c1));
        if (!Number.isSafeInteger(id) || id <= this.lastId) continue;
        this.lastId = id;
        const rest = raw.slice(c1 + 1);
        const c2 = rest.indexOf(',');
        const type = c2 < 0 ? rest : rest.slice(0, c2);
        if (type !== 'au') continue;
        const args = c2 < 0 ? [] : rest.slice(c2 + 1).split(',');
        const on = args[0] === '1';
        const portRaw = Number(args[1]);
        const port = Number.isSafeInteger(portRaw) && portRaw >= 1 && portRaw <= 65535 ? portRaw : null;
        if (on !== this.on || (on && port !== this.port)) {
          this.on = on;
          this.port = on ? port : null;
          applied = { on: this.on, port: this.port };
        }
      }
      if (applied) this.act(applied.on, applied.port);
      return applied;
    }
  }

  /** Read the cloud variable `☁ ev` from the stage, or '' when it is not there (no vm / old project). */
  function readEv(vm) {
    try {
      const stage = vm?.runtime?.getTargetForStage?.();
      const v = stage?.lookupVariableByNameAndType?.('☁ ev', '');
      return v ? String(v.value ?? '') : '';
    } catch {
      return '';
    }
  }

  class BrowserAudio {
    constructor() {
      this.ws = null;
      this.ctx = null; // AudioContext -- created on the first user gesture or on connect, whichever comes first (see start())
      this.gain = null;
      this.scheduler = null;
      this.header = null; // Uint8Array: the webm header chunk this connection started with
      this.connected = false;
      this.lastChunkAt = 0;
      this.dropped = 0;
      this.decodeFailures = 0;
      // Self-trigger state (see the header): the VM to read `☁ ev` from, the watcher, its poll
      // timer, and cumulative counters mirrored to window.__sbAudioStats for debugging / tests.
      this.vm = null;
      this.watcher = null;
      this.timer = null;
      this.lastConnectAt = 0;
      this.chunks = 0; // frames received, cumulative (never reset by a reconnect)
      this.scheduled = 0; // buffers pushed into the scheduler, cumulative
      this.reconnects = 0;
      // True when this instance was registered SANDBOXED (TurboWarp's sandbox worker): it is a
      // graceful no-op then -- start()/connect() return immediately, so nothing touches the
      // network or the DOM and the GUI stays stable. See the dispatch at the bottom.
      this.sandboxed = false;
    }

    getInfo() {
      return {
        id: 'scratchbrowseraudio',
        name: 'Browser Audio',
        color1: '#cf4333',
        color2: '#b23527',
        color3: '#8f2a20',
        blocks: [
          {
            opcode: 'connect',
            blockType: Scratch.BlockType.COMMAND,
            text: 'connect audio [URL]',
            arguments: { URL: { type: Scratch.ArgumentType.STRING, defaultValue: '' } },
          },
          { opcode: 'stop', blockType: Scratch.BlockType.COMMAND, text: 'stop audio' },
          {
            opcode: 'setVolume',
            blockType: Scratch.BlockType.COMMAND,
            text: 'volume [P] %',
            arguments: { P: { type: Scratch.ArgumentType.NUMBER, defaultValue: 100 } },
          },
          { opcode: 'isPlaying', blockType: Scratch.BlockType.BOOLEAN, text: 'is playing?' },
          { opcode: 'chunksDropped', blockType: Scratch.BlockType.NUMBER, text: 'chunks dropped' },
        ],
      };
    }

    /** ws URL for an empty argument: this page's origin with the port bumped by one. */
    defaultUrl() {
      try {
        const u = new URL(window.location.href);
        if (u.protocol === 'file:') return 'ws://127.0.0.1:9081/audio'; // a file:// player cannot derive a host
        u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
        u.pathname = '/audio';   // SAME port as the server (the /audio path is routed on the main port)
        u.search = '';
        return u.toString();
      } catch {
        return 'ws://127.0.0.1:9081/audio';
      }
    }

    /** ws URL for an EXPLICIT side-channel port (from the `au` event): this page's origin, that port. */
    urlForPort(port) {
      const p = Number(port);
      if (!Number.isSafeInteger(p) || p < 1 || p > 65535) return this.defaultUrl();
      try {
        const u = new URL(window.location.href);
        if (u.protocol === 'file:') return `ws://127.0.0.1:${p}/audio`;
        u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
        u.port = String(p);
        u.pathname = '/audio';
        u.search = '';
        return u.toString();
      } catch {
        return `ws://127.0.0.1:${p}/audio`;
      }
    }

    context() {
      if (!this.ctx) {
        this.ctx = new AudioContext();
        this.gain = this.ctx.createGain();
        this.gain.gain.value = this.volume ?? 1;
        this.gain.connect(this.ctx.destination);
      }
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return this.ctx;
    }

    connect({ URL }) {
      if (this.sandboxed) return; // the sandboxed no-op: never touch the network or the AudioContext
      // A RUNNING context survives the stop(false) below on purpose: it was created/resumed under a
      // real user gesture (see the gesture listeners in start()), and a fresh context -- created
      // HERE, from a timer -- would start suspended again and be silent until the next click.
      const keep = this.ctx && this.ctx.state === 'running' ? { ctx: this.ctx, gain: this.gain } : null;
      if (keep) {
        this.ctx = null; // detach first: stop(false) closes whatever ctx it finds
        this.gain = null;
      }
      this.stop(false);
      if (keep) {
        this.ctx = keep.ctx;
        this.gain = keep.gain;
      }
      const url = String(URL ?? '').trim() || this.defaultUrl();
      this.connected = true;
      this.dropped = 0;
      this.decodeFailures = 0;
      this.lastChunkAt = 0;
      this.header = null;
      const ctx = this.context();
      this.scheduler = new Scheduler({
        now: () => ctx.currentTime,
        play: (buffer, when) => {
          const src = ctx.createBufferSource();
          src.buffer = buffer;
          src.connect(this.gain);
          src.start(when);
        },
      });
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        try {
          ws.send('{"m":"ready"}');
        } catch {
          /* ignore */
        }
      };
      ws.onmessage = (msg) => this.onFrame(msg.data);
      ws.onclose = () => {
        this.connected = false;
        if (this.ws === ws) this.ws = null;
      };
      ws.onerror = () => {};
      this.ws = ws;
    }

    /** One binary frame from the server. Exposed for tests via the module export below. */
    onFrame(data) {
      const frame = parseFrame(data);
      if (!frame || !frame.chunk.length) return;
      this.chunks++;
      this.pushStats();
      if (frame.seq < 0) {
        // Server resends the stored webm header to a consumer that joined mid-stream (seq -1):
        // keep it for decoding only, do not play it (its samples are already in the past).
        this.header = frame.chunk;
        return;
      }
      // A resent header (the hub replays it to late joiners) may arrive without the h flag: sniff the EBML magic
      // (every webm file and header cluster starts 1A 45 DF A3; media chunks start with cluster/block elements) and
      // store it instead of "decoding" it, which only counts a failure.
      if (frame.chunk[0] === 0x1a && frame.chunk[1] === 0x45 && frame.chunk[2] === 0xdf && frame.chunk[3] === 0xa3) {
        this.header = frame.chunk;
        return;
      }
      if (frame.header || this.header === null) this.header = frame.chunk;
      if (this.lastChunkAt && Date.now() - frame.t > 800) this.dropped++; // stale on arrival
      this.lastChunkAt = Date.now();
      // The decodable blob: header + chunk, except the header chunk itself (it already is
      // complete). decodeAudioData DETACHES the blob's buffer, so an h=1 chunk is decoded as a
      // copy -- its original stays intact as this.header for the later chunks.
      const blob = frame.header ? new Uint8Array(frame.chunk) : concat(this.header, frame.chunk);
      this.context().decodeAudioData(blob.buffer).then(
        (buf) => {
          if (!this.scheduler || !buf.length) return;
          this.scheduled++;
          this.pushStats();
          this.scheduler.push(buf);
        },
        () => this.decodeFailures++,
      );
    }

    isPlaying() {
      return !!this.ws && this.ws.readyState === 1 && !!this.lastChunkAt && Date.now() - this.lastChunkAt < 1000;
    }

    chunksDropped() {
      return this.dropped + this.decodeFailures;
    }

    setVolume({ P }) {
      this.volume = Math.min(1, Math.max(0, Number(P) / 100 || 0));
      if (this.gain) this.gain.gain.value = this.volume;
    }

    stop(clearConnected = true) {
      if (this.ws) {
        const ws = this.ws;
        this.ws = null;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }
      if (clearConnected) this.connected = false;
      this.scheduler = null;
      this.header = null;
      this.lastChunkAt = 0;
      if (this.ctx) {
        this.ctx.close().catch(() => {});
        this.ctx = null;
        this.gain = null;
      }
      this.pushStats();
    }

    // -------------------------------------------------------------- self-trigger (see the header)
    /**
     * Poll `☁ ev` for the audio events and keep the connection alive. Called once on register
     * (primary path: the project needs ZERO extension calls -- goboscript cannot emit them).
     */
    start(vm) {
      if (this.sandboxed) return; // the sandboxed no-op: no watcher, no timers, no gesture listeners
      if (this.timer) return;
      this.vm = vm ?? this.vm ?? (typeof Scratch !== 'undefined' ? Scratch.vm : null);
      this.watcher = new AudioWatcher({
        read: () => readEv(this.vm),
        act: (on, port) => this.auto(on, port),
      });
      this.timer = setInterval(() => this.beat(), 120);
      // Anchor the AudioContext to a real user gesture (autoplay policy). The watcher's connect()
      // runs from a TIMER -- there is no gesture in its call stack -- so in browsers that enforce
      // the policy (desktop Chrome without a prior interaction grant) the context it creates is
      // born "suspended" and the resume() attempts from timers/WS events are refused: chunks still
      // decode and schedule, but onto a frozen clock -- nothing is ever heard. The click that
      // turned audio on WAS a real gesture, but it is >= 120 ms in the past by the time the watcher
      // fires. So create the context on the FIRST pointerdown/keydown (a real gesture: born
      // running), and resume a suspended one on later gestures. The listeners stay for the page's
      // lifetime and are no-ops once the context exists and runs. connect() deliberately keeps a
      // RUNNING context instead of closing it (see there).
      if (typeof window !== 'undefined' && window.addEventListener) {
        const gesture = () => {
          try {
            this.context(); // creates the context (born running under a gesture) or resumes it
          } catch {
            /* never break the page's own event handling */
          }
        };
        window.addEventListener('pointerdown', gesture, { capture: true, passive: true });
        window.addEventListener('keydown', gesture, { capture: true });
      }
      this.beat();
    }

    /** One watcher poll: apply the `au` state, resurrect a dead socket, keep `audio_ext` at 1. */
    beat() {
      // Re-assert the presence flag every poll: goboscript initialises variables on the green flag,
      // so the extension keeps `audio_ext` at 1 while it is loaded (the clipboard pattern).
      try {
        const stage = this.vm?.runtime?.getTargetForStage?.();
        const v = stage?.lookupVariableByNameAndType?.('audio_ext', '');
        if (v) v.value = 1;
      } catch {
        /* no vm / no variable: fine */
      }
      // Retry a suspended context on every poll as well (onFrame retries per chunk, but only while
      // chunks arrive): browsers that enforce the autoplay policy need a resume whose call stack
      // carries a user gesture -- the gesture listeners in start() provide that; this poller
      // catches the remaining window (a click while chunks are still being scheduled, etc.).
      if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      this.watcher.tick();
      this.reconnectIfDead();
      this.pushStats();
    }

    /** The watcher's action: the audio state edge. */
    auto(on, port) {
      this.lastConnectAt = Date.now();
      if (on) this.connect({ URL: this.urlForPort(port) });
      else this.stop();
    }

    /** The watcher only fires on edges: if the socket DIED while on, reconnect (at most 1/s). */
    reconnectIfDead() {
      if (!this.watcher || !this.watcher.on) return;
      const open = this.ws && this.ws.readyState === 1;
      if (open || Date.now() - this.lastConnectAt < 1000) return;
      this.reconnects++;
      this.auto(true, this.watcher.port);
    }

    /** Mirror the connection state to window.__sbAudioStats (debugging / tests). */
    pushStats() {
      try {
        window.__sbAudioStats = {
          on: !!(this.watcher && this.watcher.on),
          ws: this.ws ? this.ws.readyState : 0,
          url: this.ws ? this.ws.url ?? '' : '',
          chunks: this.chunks,
          scheduled: this.scheduled,
          dropped: this.dropped,
          decodeFailures: this.decodeFailures,
          reconnects: this.reconnects,
        };
      } catch {
        /* no window (never in the browser): ignore */
      }
    }
  }

  const concat = (a, b) => {
    if (!a || !a.length) return b;
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  };

  // Environments, in order:
  //  - TurboWarp unsandboxed (the packaged player, Desktop): register the extension and start
  //    the self-trigger;
  //  - a SANDBOXED browser (scratch.mit.edu, the TurboWarp sandboxed editor, a ?extension= URL
  //    without the unsandboxed permission): register a graceful NO-OP -- getInfo keeps the GUI
  //    stable (a THROWING extension here crashes TurboWarp's React tree: "Script error." ->
  //    "page has crashed"), while start()/connect() see this.sandboxed and do nothing;
  //  - Node (the unit tests): export the pure parts on the CommonJS module.
  if (Scratch && Scratch.extensions && Scratch.extensions.unsandboxed) {
    const ext = new BrowserAudio();
    Scratch.extensions.register(ext);
    ext.start(Scratch.vm); // the self-trigger: watch `☁ ev` (the primary path), keep `audio_ext` = 1
    try {
      window.__sbAudioExtensionLoaded = true; // probe for the packaging checks / debugging
    } catch {
      /* ignore */
    }
  } else if (typeof window !== 'undefined' && typeof document !== 'undefined' && Scratch && Scratch.extensions) {
    // Sandbox: a stable, silent no-op. __sbAudioExtensionLoaded stays FALSE (it must mean
    // "actually unsandboxed and running"); __sbAudioSandboxed marks this mode for diagnostics.
    const ext = new BrowserAudio();
    ext.sandboxed = true;
    Scratch.extensions.register(ext);
    try {
      window.__sbAudioSandboxed = true;
      window.__sbAudioExtensionId = EXT_ID;
    } catch {
      /* ignore */
    }
  } else if (typeof module === 'object' && module && typeof module.exports !== 'undefined') {
    module.exports = { Scheduler, parseFrame, AudioWatcher, readEv, EV_SEPARATOR };
  }
})(typeof Scratch !== 'undefined' ? Scratch : globalThis.Scratch);
