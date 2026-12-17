// Draft TurboWarp custom extension: plays browser-audio for the Scratch Browser project.
//
// SUPERSEDED: the real implementation lives in scratch/audio/audio-extension.js (with the server
// side in server/src/audio.js and docs/audio-impl.md). This draft is kept for the research record.
//
// Feasibility prototype for docs/research-audio.md. NOT installed anywhere yet. Follows the
// documented unsandboxed template (IIFE + 'use strict' + Scratch parameter, docs.turbowarp.org/
// development/extensions/unsandboxed), so it can run:
//   - packaged player (tools/package/package.mjs output runs ALL extensions unsandboxed --
//     verified: the generated player calls getSandboxMode: () => 'unsandboxed' and
//     vm.extensionManager.loadExtensionURL() for every extension URL in the sb3),
//   - TurboWarp Desktop ("Load extension from file/URL"),
//   - turbowarp.org via ?extension=<url> -- but there only extensions.turbowarp.org and
//     http://localhost:8000/ URLs run UNSANDBOXED; other URLs are downgraded to the sandbox,
//     which has no vm access (the cloud-stream blocks below would not work there).
// It never works on scratch.mit.edu, but neither does the pixel pipeline (Scratch's cloud server
// cannot be pointed at our server), so nothing is lost.
//
// The extension has full access to Scratch.vm, so the cleanest transport is its OWN WebSocket to
// our server (zero cloud variables), with the cloud-variable path as a fallback:
//   mode A (side channel): "stream from ws url" -- extension connects to ws://host:port/audio
//     and the server pushes base64 Opus/PCM chunks; no cloud variables used at all.
//   mode B (cloud fallback): server writes base64 chunks into a cloud variable; the extension
//     polls it each frame (it can read project variables directly) and queues chunks.
// Playback decodes in JS (Web Audio). For real Opus you would bundle a small decoder
// (e.g. libopus/wasm or opus-decoder npm) inside the extension file; the prototype accepts
// 16-bit little-endian PCM chunks to prove the scheduling path end to end.
//
// Blocks:
//   play audio from url [URL]          one-shot fetch + decode + play
//   stream audio from [URL]            side-channel WebSocket (mode A)
//   start cloud stream (☁ v)           cloud-variable fallback (mode B)
//   stop audio
//   volume [%]
//
// Scratch caps TurboWarp cloud values at 100,000 chars, so one variable can hold ~6 to 30 s of
// compressed audio; ~4 KB/s of chars (Opus 24 kbit/s) is noise next to the pixel stream
// (full frames ~1M digits, animation diffs 8-15 KB several times a second).

(function (Scratch) {
  'use strict';
  if (!Scratch.extensions.unsandboxed) {
    throw new Error('scratch-browser-audio must run unsandboxed');
  }

  const vm = Scratch.vm; // full VM access; we only need it for variable reads
  let ctx = null; // lazily created AudioContext (needs a user gesture to start cleanly)
  let stopFlag = false;
  let volume = 1;

  const audioCtx = () => {
    if (!ctx) ctx = new AudioContext();
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  };

  /** Decode a complete audio file (wav/mp3/ogg/...) and play it once. */
  const playBuffer = (arrayBuffer) =>
    audioCtx().decodeAudioData(arrayBuffer).then((buf) => {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const gain = ctx.createGain();
      gain.gain.value = volume;
      src.connect(gain).connect(ctx.destination);
      src.start();
      return src;
    });

  /**
   * Continuously schedule PCM chunks with Web Audio's clock (no gaps):
   * keep a play head; each chunk is appended from `playhead` onwards. If a chunk is late,
   * jump the head to now instead of letting silence accumulate.
   */
  const streamPcmChunk = (int16, sampleRate, playheadRef) => {
    const a = audioCtx();
    const buf = a.createBuffer(1, int16.length, sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < int16.length; i++) ch[i] = int16[i] / 32768;
    const src = a.createBufferSource();
    src.buffer = buf;
    const gain = a.createGain();
    gain.gain.value = volume;
    src.connect(gain).connect(a.destination);
    const head = Math.max(playheadRef.value, a.currentTime + 0.05);
    src.start(head);
    playheadRef.value = head + buf.duration;
  };

  const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const int16View = (bytes) => {
    // align: a chunk may start on an odd offset after base64 framing is stripped
    const copy = new ArrayBuffer(Math.floor(bytes.byteLength / 2) * 2);
    new Uint8Array(copy).set(bytes.subarray(0, copy.byteLength));
    return new Int16Array(copy);
  };

  /** Read the current value of a cloud variable ("☁ name") from the VM. */
  const readVar = (name) => {
    const stage = vm.runtime.getTargetForStage();
    const v = stage && stage.lookupVariableByNameAndType(name.replace(/^☁\s*/, ''), '');
    return v ? String(v.value) : '';
  };

  class BrowserAudio {
    getInfo() {
      return {
        id: 'scratchbrowseraudio',
        name: 'Browser Audio',
        blocks: [
          { opcode: 'playUrl', blockType: Scratch.BlockType.COMMAND, text: 'play audio from url [URL]', arguments: { URL: { type: Scratch.ArgumentType.STRING, defaultValue: 'https://example.com/sound.mp3' } } },
          { opcode: 'streamWs', blockType: Scratch.BlockType.COMMAND, text: 'stream audio from [URL]', arguments: { URL: { type: Scratch.ArgumentType.STRING, defaultValue: 'ws://127.0.0.1:9080/audio' } } },
          { opcode: 'startCloud', blockType: Scratch.BlockType.COMMAND, text: 'start cloud stream' },
          { opcode: 'stop', blockType: Scratch.BlockType.COMMAND, text: 'stop audio' },
          { opcode: 'setVolume', blockType: Scratch.BlockType.COMMAND, text: 'volume [P] %', arguments: { P: { type: Scratch.ArgumentType.NUMBER, defaultValue: 100 } } },
        ],
      };
    }

    async playUrl({ URL }) {
      // Scratch.fetch asks the user for permission on first use and handles TurboWarp's prompts.
      const res = await Scratch.fetch(URL);
      return playBuffer(await res.arrayBuffer());
    }

    streamWs({ URL }) {
      stopFlag = false;
      const playhead = { value: 0 };
      const ws = new WebSocket(URL); // plain browser WS; fine in a packaged player / Desktop
      ws.binaryType = 'arraybuffer';
      ws.onmessage = (msg) => {
        if (stopFlag) return ws.close();
        streamPcmChunk(new Int16Array(msg.data), 48000, playhead);
      };
      this._ws = ws;
    }

    startCloud() {
      stopFlag = false;
      const playhead = { value: 0 };
      let last = null;
      const poll = () => {
        if (stopFlag) return;
        const v = readVar('☁ ab');
        if (v && v !== last) {
          last = v; // server writes a NEW complete chunk value each time
          streamPcmChunk(int16View(b64ToBytes(v)), 48000, playhead);
        }
        setTimeout(poll, 100); // ~10 reads/s; server sends ~4 chunks/s
      };
      poll();
    }

    stop() {
      stopFlag = true;
      if (this._ws) { try { this._ws.close(); } catch { /* ignore */ } this._ws = null; }
      if (ctx) ctx.close();
      ctx = null;
    }

    setVolume({ P }) {
      volume = Math.min(1, Math.max(0, Number(P) / 100));
    }
  }

  Scratch.extensions.register(new BrowserAudio());
})(Scratch);
