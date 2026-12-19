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

## Running on turbowarp.org by Scratch ID (the `?extension=` link, and its limit)

The share links minted by the claim system point at turbowarp.org **by ID**
(`turbowarp.org/1452639247?cloud_host=...`), and a project saved on scratch.mit.edu cannot carry
custom extensions (Scratch's editor strips them on save) — so such a link loads the project
extension-less: no AudioContext, no tab-audio indicator, the settings panel says "No ext". The
server therefore serves the extension files itself at `/ext/audio-extension.js` and
`/ext/clipboard-extension.js` (GET + HEAD, `text/javascript`, `Access-Control-Allow-Origin: *`;
server/src/ext.js, served by the player handler — deploy/Dockerfile bakes them into the image),
and every minted TurboWarp link (`☁ l2`) appends TurboWarp's `extension=` URL parameter **once per
extension URL** (docs/claiming.md "TurboWarp link syntax, and the sandbox caveat (measured)").

The measured limit: TurboWarp loads URL-parameter extensions UNSANDBOXED only from
`https://extensions.turbowarp.org/` or `http://localhost:8000/` — everything else runs in the
sandbox with no prompt and no opt-in, where `Scratch.extensions.unsandboxed` is false and there is
no VM access. Both extensions refuse the sandbox and throw, so on turbowarp.org by-id the audio
extension does not load today (console error; the project runs on, settings panel still "No ext").
Unsandboxed audio therefore still requires the packaged player or TurboWarp Desktop. If TurboWarp
widens the rule (or a self-built TurboWarp adds our domain to `isTrustedExtension`), the existing
links start working unchanged — the serving side is ready.

## Self-trigger protocol (proposed rows for `docs/protocol.md` — the extension now needs NO block calls)

**The problem:** goboscript CANNOT emit calls to extension blocks (verified: `error: unrecognized
procedure` for any extension opcode — the same finding the clipboard extension hit,
`docs/clipboard.md`). So a project could never start audio by running `connect audio`: the blocks
were dead on arrival. **The fix (the clipboard pattern):** the extension is SELF-TRIGGERING — it
watches the project's own upstream event list `☁ ev` through the VM (the same variable the server
reads; `lookupVariableByNameAndType`, ~120 ms poll) and reacts to the audio events below. The
project side needs ZERO extension calls: it just puts an event on its existing rolling list.

### New upstream event: `au`

| type | args | meaning |
|---|---|---|
| `au` | `on` (`,` `port`)? | audio ON/OFF for the PLAYER. `on` = `1` (the user turned the player's sound on) or `0` (off). The extension opens/closes its own WebSocket to the audio side channel when this state changes. Optional `port` = the audio side channel's TCP port (normally the cloud server's port + 1); passing it removes the "port+1" guess (behind a proxy the side channel may not be port+1). Missing/invalid port: the extension derives it from the page origin (port + 1), the old `connect audio` rule. |

Add to `EVENT_TYPES` in `server/src/events.js` (NOT done here — `server/src` is owned by another
agent; the server treats `au` as an unknown event today, which is harmless: it is logged and
ignored, and the extension does not need the server to understand it):

```js
au: [
  { name: 'on', kind: INT, min: 0, max: 1 },
  { name: 'port', kind: INT, min: 1, max: 65535, optional: true },
],
```

NOTES. A bare `a` was rejected for this on purpose: `a` is the ack event (`a,<seq>`), and `a,1,9092`
would parse as an ack whose seq is not a number — silently dropped by the validator, and a future
arity change of `a` would make it a real (wrong) ack. `au` is unambiguous. The event carries no
state the server needs; it exists so the EXTENSION can hear the user's toggle. Like every event it
travels in the rolling list (ids are one global sequence, `¦`-separated); the extension keeps the
highest id it processed and detects a project restart (ids going back to 1 after the green flag) and
re-processes the list, so the LAST `au` state in the list is the truth — a reloaded player resumes
the user's audio choice. The extension re-asserts the stage variable `audio_ext = 1` on every poll
(the `clip_ext` pattern, `docs/clipboard.md` §3) so a project can tell "extension loaded" from
"audio simply absent".

### Project patch (one paragraph, for the owning agent of `scratch/browser/*`)

Add an Audio/Sound toggle to the bar (or a setting) whose two states send `au,1` / `au,0` exactly
like the Video toggle sends `v,<mode>`: append `<next-id>,au,1[,<server-port+1>]` (or
`<next-id>,au,0`) to the rolling event list in `main.gs` and write the list — nothing else changes,
no extension block is ever called, and the server ignores the event harmlessly until it learns the
type. Initialise `audio_ext` to 0 on the green flag (the extension keeps it at 1 while loaded) and
hysteresis the toggle like the Video one. While `audio_ext = 0` (extension absent — e.g. the player
was packaged without `--extension`), the button can be hidden or shown disabled: audio cannot work
without it.

### The blocks stay, but are the SECONDARY path

`connect audio [URL]` / `stop audio` keep working (manual use in the editor, any future
toolchain that learns extension opcodes, and tests). The watcher connects on the `au` edges; when
the socket DIES while `au,1` is in force it reconnects by itself (rate limited to one attempt per
second), which also fixes the old limitation that a browser relaunch killed audio until the project
ran `connect audio` again. `window.__sbAudioStats` mirrors the state (`{on, ws, chunks, scheduled,
dropped, decodeFailures, reconnects}`) for debugging and tests. One consequence: the watcher's
connect happens WITHOUT a user gesture, so the `AudioContext` may start suspended in players that
do not allow autoplay — the packaged player is launched with autoplay allowed (the packager default
plus the fixture flag in tests), and a later real click/gesture resumes it (`context()` retries
`resume()` on every chunk); the blocks remain the gesture-backed fallback.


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

### Media playback in the stealth browser (SETTLED: it plays)

An earlier report said a `play()` promise stayed PENDING forever in the shared stealth browser — no
autoplay rejection, even after a real (Playwright) click — and later work could not reproduce it.
Settled on 2026-12-16 with `tools/audio/stealth-media-probe.mjs` (a real `BrowserSession`, stealth
on, the PRODUCTION launch args including `--mute-audio`, a fixture `<audio controls>` page, a click
through the session's own click path): a bare `page.evaluate(() => el.play())` with NO gesture
RESOLVES, the element is `paused = false`, and `currentTime` advances (verdict `PLAYS`). So the
pends-forever finding is OBSOLETE on the current patchright / Chromium 160 build: the stealth
session plays media, and in-page capture applies there unchanged. (Muted OUTPUT was never a
blocker: the samples flow through the WebAudio graph, the output is just silent.) Capture had
already been verified end to end on the stock Playwright chromium with and without `--mute-audio`.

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
- the extension's pure parts (`Scheduler` gapless chain + drift correction, its own `parseFrame`,
  the self-trigger: `AudioWatcher` on a fake `☁ ev` source — edges, no-port / bad-port fallbacks,
  the project-restart id reset — and `readEv` on a fake VM) run in Node by requiring
  `scratch/audio/audio-extension.js` directly;
- end to end against a real headless Chromium (launched by the test without `--mute-audio` and
  with `--autoplay-policy=no-user-gesture-required`): a fixture page plays a generated 440 Hz WAV
  in an `<audio>` element; a Node WebSocket consumer receives the framed chunks and ffmpeg decodes
  the last chunk to PCM with RMS > 0.05 (measured ~0.31). Skips if Chromium cannot launch or
  ffmpeg is absent (ffmpeg is only a test oracle; the extension itself decodes with WebAudio);
- the self-trigger end to end (`tools/audio/stealth-media-probe.mjs` covers the server side): a
  minimal hand-built sb3 carrying only the `☁ ev` cloud variable is packaged with
  `tools/package --extension` into the real player, loaded in headless Chromium against the audio
  side channel on an ephemeral port; the TEST plays the project's part (writes `2,au,1,<port>`
  into the VM's cloud variable — exactly what the goboscript patch will do) and asserts
  `window.__sbAudioStats`: the extension's WebSocket OPENS, chunks arrive and are decoded+scheduled
  with zero decode failures, and `au,0` closes the socket again.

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
  extension's WebSocket is closed; the watcher reconnects it automatically (<= 1/s) while `au,1` is
  in force (this used to require the project to run `connect audio` again).
- `--mute-audio` in the production launch args (session.js) is NOT a problem (verified: muted
  output does not stop the in-page WebAudio graph), and media playback in the stealth browser now
  works (measured, above) — audio capture applies to stealth sessions as is.
