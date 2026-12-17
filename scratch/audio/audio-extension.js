// TurboWarp custom extension: "Browser Audio" for the Scratch Browser project.
//
// UNSANDBOXED only (like the pixel pipeline, this never works on scratch.mit.edu; it works in the
// packaged player -- the sb3's extensionURLs load unsandboxed there -- and in TurboWarp Desktop).
// Developed from the feasibility draft in tools/research/audio/audio-extension.js.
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
// Limitations (docs/audio-impl.md): only audio that goes through HTMLMediaElement (audio/video
// elements) is captured server-side; WebAudio-only games are silent.

(function (Scratch) {
  'use strict';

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

  class BrowserAudio {
    constructor() {
      this.ws = null;
      this.ctx = null; // AudioContext, created on connect (block call = user gesture)
      this.gain = null;
      this.scheduler = null;
      this.header = null; // Uint8Array: the webm header chunk this connection started with
      this.connected = false;
      this.lastChunkAt = 0;
      this.dropped = 0;
      this.decodeFailures = 0;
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
        u.port = String((Number(u.port) || (u.protocol === 'wss:' ? 443 : 80)) + 1);
        u.pathname = '/audio';
        u.search = '';
        return u.toString();
      } catch {
        return 'ws://127.0.0.1:9081/audio';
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
      this.stop(false);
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
      if (frame.seq < 0) {
        // Server resends the stored webm header to a consumer that joined mid-stream (seq -1):
        // keep it for decoding only, do not play it (its samples are already in the past).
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
  //  - TurboWarp unsandboxed (the packaged player, Desktop): register the extension;
  //  - Node (the unit tests): export the pure parts on the CommonJS module;
  //  - anything else (scratch.mit.edu, the TurboWarp sandbox): refuse loudly.
  if (Scratch && Scratch.extensions && Scratch.extensions.unsandboxed) {
    const ext = new BrowserAudio();
    Scratch.extensions.register(ext);
    try {
      window.__sbAudioExtensionLoaded = true; // probe for the packaging checks / debugging
    } catch {
      /* ignore */
    }
  } else if (typeof module === 'object' && module && typeof module.exports !== 'undefined') {
    module.exports = { Scheduler, parseFrame };
  } else {
    throw new Error('scratch-browser-audio must run unsandboxed');
  }
})(typeof Scratch !== 'undefined' ? Scratch : globalThis.Scratch);
