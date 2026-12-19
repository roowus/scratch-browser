# Research: browser audio (research-audio.md)

Can the Scratch Browser play page audio (YouTube, videos, page sounds)? Prototype in
`tools/research/audio/audio-extension.js`. Sources are linked; fetched 2026-12-16.

## Verdict

**Feasible with a TurboWarp custom extension; impossible without one.** The custom extension
route is cheap (bandwidth is noise next to the pixel stream) and fits our deployment: the project
already only works in the packaged player / TurboWarp, never on scratch.mit.edu. The unsolved half
is server-side: getting the audio *out* of headless Chromium, not the transport or the playback.

## 1. What Scratch / TurboWarp can play, and the hard limit

- Vanilla blocks: `start sound` plays pre-imported sound assets only. There is no block that
  creates a sound from data at runtime. The **Music** extension (note/tempo/drum) is MIDI-like —
  fine for melodies, useless for speech or video. The built-in **Text-to-Speech** extension can
  speak arbitrary text at runtime and works on TurboWarp (and scratch.mit.edu), so "read this page
  aloud" is the ONE dynamic-audio thing possible without any custom extension.
- **No custom extension => no dynamic audio.** Confirmed against the VM's design: sounds enter the
  sound bank only as sb3 assets at load time, or via the JS API (`vm.runtime.audioEngine` /
  `sprite.soundBank`) which blocks cannot reach. Prior art agrees: voice-chat projects
  (Cloudtalk 2020, "Cloud Microphone" via TurboWarp cloud) capture the *microphone into a sound
  asset in the editor/extension path* and then play it — none turn a cloud-variable string into
  audio with blocks; bobcraft03's audio-broadcast project moved to Firebase because "it is
  impossible to send audio data through scratch cloud variables" [into the VM]. hensonsoo's
  "video cloud player" streams video *pixels* through cloud variables, not sound. The
  CloudLink "Streams"/DATA_BINARY mechanism is a server-side byte stream, not block-level audio.
- **A custom extension CAN do it.** An *unsandboxed* extension runs as a plain `<script>` in the
  page with full access to `Scratch.vm` and browser APIs ([docs](https://docs.turbowarp.org/development/extensions/unsandboxed)).
  It can `Scratch.fetch(url)` (with TurboWarp's permission prompt), decode with Web Audio, and play
  through `vm.runtime.audioEngine.decodeSoundPlayer` or its own `AudioContext`. It can even open
  its **own WebSocket** to our server, bypassing cloud variables entirely.

## 2. Where an unsandboxed custom extension works

| Environment | Works? | Detail |
|---|---|---|
| Packaged player (`tools/package/package.mjs`) | **yes, unrestricted** | Verified in the packager bundle: generated HTML constructs the VM with `getSandboxMode: () => 'unsandboxed'` and `canLoadExtensionFromProject: () => true`, then `loadExtensionURL()`s every URL in the sb3's `extensionURLs`. So adding the extension to our packaged `browser.html` just works. |
| TurboWarp Desktop | yes | File menu → Load extension from file/folder/URL. |
| turbowarp.org web | partly | `?extension=<url>` loads it, but URL-loaded extensions run **unsandboxed only if the URL starts exactly with** `https://extensions.turbowarp.org/` or `http://localhost:8000/` ([docs](https://docs.turbowarp.org/development/extensions/unsandboxed)); anything else is downgraded to the sandbox (cross-origin iframe: no `Scratch.vm`, no access to project variables, at least 1 frame of delay per block — the cloud-stream and stream-WS blocks of the draft degrade, the one-shot "play audio from url" block still plays audio inside the iframe if CORS allows). Files/pasted JS can be forced unsandboxed. |
| scratch.mit.edu | never | No custom extensions at all. Irrelevant for us: scratch.mit.edu's cloud server is fixed (numeric values, 10 vars, no custom host), so the pixel pipeline never worked there either. |

## 3. Bandwidth and cloud-variable budget

Cloud limits: TurboWarp cloud values up to **100,000 characters** ([docs](https://docs.turbowarp.org/cloud-variables)); upstream writes throttled to ~1 per 50 ms with drops (docs/protocol.md); downstream our own server is unrestricted. Our pixel stream: full frames up to ~1.5 MB digits, small diffs 8–15 KB, animations 10–20 frames/s (docs/capture-and-compression.md).

| Stream | Cost | vs pixel stream |
|---|---|---|
| mu-law 8 kHz (voice) | 1.0 KB/s ≈ 1.4k chars/s | one 100k variable = ~100 s; trivial |
| Opus 24 kbit/s (speech) | 3 KB/s ≈ 4k chars/s | one variable = ~30 s; ~half of one small diff per second |
| Opus 96 kbit/s (music/video) | 12 KB/s ≈ 16k chars/s | ~10% of a busy pixel stream; uncompressible, but tiny |

Upstream needs **nothing**: only play/pause/mute/volume, which can ride the existing `☁ ev` event list (free). So the strain on the pixel pipeline is negligible either way: even in the shared-connection case, audio is a few small extra variable writes per second (no pen work, no draw cost — the extension decodes and plays itself), and as a separate WebSocket it does not touch the cloud loop at all.

Cloud-variable count if we used them for audio: we use 6 of 10 (`f0 f1 f2 seq ev st`); audio adds 2 (`ab` chunk + seq/timestamp) → 8/10. Fits, but unnecessary (see design).

## 4. Recommended design

**One project, one connection, plus a custom extension.** No second project, no pairing.

1. The extension (draft: `tools/research/audio/audio-extension.js`) is packaged into
   `browser.html` via the packager's `extensionURLs` (serve it from the same origin as the player
   page). It opens its **own WebSocket** to our server (e.g. `ws://host:9080/audio`) and the server
   pushes base64 Opus/PCM chunks; the extension decodes with Web Audio and schedules gap-free
   playback. Zero cloud variables, zero impact on the ring buffer, and playback survives cloud
   hiccups. A cloud-variable fallback (mode B in the draft: server writes chunks into `☁ ab`,
   extension reads project variables via `Scratch.vm`) is simple to keep for diagnostics.
2. Toggle: a block-level on/off plus a volume block; the extension stops sampling/playing when off.
3. Why not the user's two-project idea: the server gives **each WebSocket connection its own
   private browser session** (`server/src/index.js` creates a `LiveSession` per connection, no
   project-id keying — `server/src/cloud.js` treats every connection as a separate room). A second
   project would get a *second browser* and the wrong page's audio. Sharing one session across two
   projects would need a pairing design (key sessions by project id, or the pixel project displays
   a pairing code the audio project sends back). More moving parts for no benefit, since the
   extension makes the second channel unnecessary.

## 5. The actually hard part: capturing audio on the server

Chromium's CDP has no "capture tab audio as PCM" primitive (`Page.startScreencast` is video only;
the `Media` domain gives events, not samples). Options, none implemented:
- Inject JS into pages and tap `<audio>`/`<video>`/WebAudio via a script (fragile, blocked by CSP).
- `navigator.mediaDevices.getDisplayMedia({audio: true})` in the page via Puppeteer (needs
  user-gesture emulation; headless support varies).
- PulseAudio/PipeWire null-sink + `parecord` around a headed Chrome (Linux-specific, robust).
- Ship a Chrome extension for tab capture (heavier install story).

Transport and playback being cheap, that capture question is where the real effort would go.

## 6. Bottom line for the report

- Without a custom extension: impossible (only built-in TTS for reading text; Music for melodies).
- With a TurboWarp custom extension: feasible now, ~0 cloud-variable cost (side-channel WS), works
  in our packaged player and Desktop; degrades to sandboxed mode on turbowarp.org web unless the
  extension URL is `https://extensions.turbowarp.org/…` or `http://localhost:8000/…`.
- Parallel audio does not slow the frames: ≤16k chars/s vs ~1M-digit full frames and 8–15 KB diffs
  several times a second; playback lives in JS, not the pen.
