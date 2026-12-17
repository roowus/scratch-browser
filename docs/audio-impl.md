# Browser audio: implementation (docs/audio-impl.md)

Optional feature, **OFF by default** (`AUDIO=1` to enable). Feasibility and background:
`docs/research-audio.md` (verdict: possible ONLY with a TurboWarp unsandboxed custom extension —
never on scratch.mit.edu, fine in the packaged player / TurboWarp Desktop).

## What was built (vertical slice)

```
page (<audio>/<video> plays)
  └─ init script (injected by Playwright, survives navigations, outside page CSP)
       patches HTMLMediaElement.play -> AudioContext -> MediaRecorder (webm/opus, 96 kbit/s)
       re-chunks the recorder stream at webm Cluster boundaries
       posts ~100 ms chunks as base64 through the `sbAudioChunk` binding   (no page network traffic,
                                                                        so session.js policy never sees it)
server/src/audio.js
  ├─ AudioHub: per-session sources, consumers, drop policy (live audio, never queue)
  └─ startAudioServer(): own tiny HTTP+WS server on AUDIO_PORT (default PORT+1) — cloud.js untouched
        │   binary frame: 2-byte BE JSON length, JSON {"s":seq,"t":ms,"h":0|1}, then the opus chunk
        ▼
scratch/audio/audio-extension.js  (TurboWarp unsandboxed extension, baked into the player via the
  └─ own WebSocket (block: `connect audio [URL]`, empty = this page's origin, port+1)
       decodes header+chunk with decodeAudioData, schedules gaplessly (AudioBufferSourceNode chain
       on the audio clock, drift correction: late chunk -> play head jumps to now)
```

Wiring: `server/src/index.js` imports `audio.js` ONLY when `AUDIO=1` (top-level `await import`),
wraps the session factory per connection so every LiveSession's browser page captures its own
audio, and registers that capture as a source in the hub under the connection id. The extension
connects with no `?session=` and hears the most recently started capture (fine for the local
one-user deployment); `/audio?session=<id>` selects a specific one, and an unknown id is refused
(4004) rather than playing someone else's audio. `scripts/run-local.sh` takes `AUDIO=0` (default)
/ `AUDIO=1` and packages the extension into the player with `tools/package/package.mjs --extension`
(repeatable; embeds the JS as a data: URL in the sb3's `extensionURLs`, which the packaged player
loads unsandboxed — verified: the extension registers in the generated player with no page errors).

## The capture approach, and why

Chromium/CDP has no "give me the tab audio" primitive. Options considered
(`docs/research-audio.md` §5): PulseAudio/PipeWire null sink + `parecord` around a headed browser
(Linux-only, needs a headed browser, fragile under session.js's proxying); `getDisplayMedia`
(needs gestures, headless support varies). Chosen: **in-page tap** — a capture script patches
`HTMLMediaElement.prototype.play`, routes every playing element into one `AudioContext`
(`MediaElementSourceNode` -> `MediaStreamDestination`), and records that with `MediaRecorder`.
Robust for `<video>`/`<audio>` and YouTube-style pages; nothing touches session.js (the hook is
the `makeSession` wrapper in index.js + `session.page`'s context, both public), the request policy
is bypassed legitimately (no network — the chunks ride the Playwright binding), and page CSP does
not apply.

### Injection vs the stealth driver (measured)

The stealth driver (patchright) strips **all** Playwright init scripts AND bindings — session.js's
own `__sbm` mutation counter included, so the naive init-script approach installs NOTHING in the
production default (STEALTH on). The capture script is therefore ALSO installed and DRAINED through
`page.evaluate` on a 250 ms Node-side timer (evaluate works under patchright; the script is
idempotent and buffers chunks in an in-page outbox the poller pulls — proven installing in the
stealth browser). Cost: the first ~1 s of audio after a navigation can be missed, and latency is
up to ~250 ms higher than the binding path.

### Media playback in the stealth browser (measured, pre-existing, outside this slice)

In the shared stealth browser on this machine, media playback itself never starts: a
`play()` promise stays PENDING forever — no autoplay rejection, even after a real (Playwright)
click on the element — so there is no audio to capture there yet. Capture was verified end to end
on the stock Playwright chromium, with AND without `--mute-audio` (muted OUTPUT does not stop
in-page capture: the samples flow through the WebAudio graph, the output is just silent). When the
stealth browser plays media, capture will work as is; fixing playback there belongs to session.js.

## Chunk framing and the webm subtlety

A player must decode each chunk independently (`decodeAudioData(header + chunk)`), which requires
(a) the webm "header" (EBML + segment + info + tracks — everything before the first Cluster) and
(b) chunks that start and end exactly at Cluster (id `1F 43 B6 75`) boundaries. MediaRecorder's
timeslice chunks provide NEITHER: observed on this box — a 1-byte first chunk, then flushes that
split a Cluster id in half. So the page-side script buffers the stream start until the first
Cluster begins, sends that prefix once (`h:1`), and re-chunks everything after at Cluster
boundaries, holding each Cluster until the next one starts (~100 ms extra latency; recorder
timeslice 100 ms).

The server stores the header per session and resends it (seq -1) to any consumer that connects
mid-stream. The extension decodes `header + chunk` per chunk and schedules it; `h:1` chunks after
the first are treated as fresh headers (a navigation restarts the webm stream).

## Drop policy

Live audio is never queued: the hub drops a chunk for a consumer whose socket has
`bufferedAmount` over 256 KB, or whose chunk is older than 500 ms (wire age). Consumers keep
counting locally as `chunks dropped`.

## Tests (`server/test/audio.test.js`)

- framing round trip + malformed rejection; `DropPolicy` decisions; hub routing (session select,
  default route, unknown session refused, header resend to late consumers, per-consumer drops);
- the extension's pure parts (`Scheduler` gapless chain + drift correction, its own `parseFrame`)
  run in Node by requiring `scratch/audio/audio-extension.js` directly;
- end to end against a real headless Chromium (launched by the test without `--mute-audio` and
  with `--autoplay-policy=no-user-gesture-required`): a fixture page plays a generated 440 Hz WAV
  in an `<audio>` element; a Node WebSocket consumer receives the framed chunks and ffmpeg decodes
  the last chunk to PCM with RMS > 0.05 (measured ~0.31). Skips if Chromium cannot launch or
  ffmpeg is absent (ffmpeg is only a test oracle; the extension itself decodes with WebAudio).

## What this does NOT capture (known limits)

- **WebAudio-only games**: audio synthesized without `HTMLMediaElement.play()` is silent. (A
  page could be patched further — hooking `AudioContext` constructors — but not reliably, and
  cross-origin iframes have their own contexts.)
- **DRM/EME media** (Netflix etc.): not routed through a tap-able element source.
- **Microphone/getUserMedia pages**: not captured (deliberately).
- **Cross-origin iframes**: init scripts run in them too (same patch), so iframe media IS captured.
- **Latency**: ~200-300 ms one way (recorder timeslice + cluster framing + network). Fine for
  watching; audible on interactive audio.
- One audio stream per browser session; if the browser session is relaunched (crash), the
  extension's WebSocket is closed and playback resumes only when the project runs `connect audio`
  again.
- `--mute-audio` in the production launch args (session.js) is NOT a problem (verified: muted
  output does not stop the in-page WebAudio graph); the blocker under stealth is media playback
  itself, see above.
