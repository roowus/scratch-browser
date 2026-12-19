# Push-based capture (screencast) and WebSocket compression

Two opt-in server features, both lossless, both measured on this 4-core box (shared with other jobs: load average 2 to 7 during the runs, so
absolute numbers are pessimistic and noisy; every number is a median, the capture table of 3 interleaved repetitions). Tools are in
`tools/perf2/`, raw output in `tools/perf2/results/`.

## 1. Screencast capture (`SCREENCAST=1`, `new BrowserSession({ screencast: true })`)

Today `BrowserSession` polls a DOM-mutation counter every 50 ms, debounces 40 ms, then takes a CDP `captureScreenshot`. In screencast mode
Chromium pushes every lossless PNG frame it composites (`Page.startScreencast`, frames acked at once with `Page.screencastFrameAck`).

* The session keeps the newest frame (bytes only; decoded with sharp on demand, once per frame). `screenshot()` returns it with the same
  `{W, H, rgb}` shape (plus `frame`, a counter). `latestFrame()` returns it or `null`; `frameCount` is the counter.
* `'dirty'` is emitted when a NEW frame differs from the previous one (byte comparison of the PNG): no polling, no debounce. Polling is
  not armed in this mode (unless the screencast could not start: then it falls back to polling + screenshots, and the watchdog retries).
* Size discipline: a frame counts only if its PNG header size equals the current viewport (read without decoding). `resize()` forgets the
  newest frame first, and `screenshot()` after a resize waits for a frame of the new size (Chromium sends old-size frames and transient
  odd ones, for example 161x113 for a 161x121 viewport, which are dropped). An old-size frame is never returned.
* Lost-reply discipline (docs/latency-findings.md Result 2): if no frame of the right size arrives within `screencastWaitMs` (3 s),
  `screenshot()` falls back to `captureScreenshot` (which has its own 3 s timeout and Playwright fallback) and restarts the screencast.
  A static page legitimately sends no frames, so this only applies while there is NO valid frame (start, resize, restart).
* Watchdog (every 2 s, `screencastWatchdogMs`): if the DOM changed but no frame arrived, take a real capture and compare it with the newest
  frame; a difference restarts the screencast and emits `dirty`.
* `close()` clears timers, releases waiting `screenshot()` calls (they reject with "session closed") and stops the screencast.
* `screencastMinFrameMs` (env `SCREENCAST_MIN_MS`, default 0): acks are delayed so frames come at most this often. Chromium sends the next frame only after the ack.

Pixel identity: frames are byte-identical to `captureScreenshot` after decoding (test: 4 pages x sizes incl. 161x121, 333x200, 800x600; cross-site
navigation, reload, back). Tests: `server/test/session-screencast.test.js` (8 tests).

### Measured (`node tools/perf2/capture-bench.mjs --reps 3 --seconds 6`; 960x672; same consumer as LiveSession: dirty -> screenshot -> diff -> encode)

Latency = page changed (time stamped in the page) -> capture decoded, diffed and encoded. CPU = node + the whole Chromium tree, % of one core.

| scenario | mode | updates/s captured | change -> capture ms, median [p95] | CPU % |
|---|---|---|---|---|
| idle page | poll (today) / screencast | 0 / 0 | - | 6 / **1** |
| counter every 50 ms | poll / **screencast** | 17.5 / **20.0** (the page does 20) | 68 [105] / **47 [86]** | 112 / 107 |
| counter every 100 ms | poll / **screencast** | 9.5 / 10.0 | 121 [174] / **48 [81]** | 103 / **53** |
| typing (key press -> capture) | poll / **screencast** | 7.8 / 7.8 | 108 [138] / **54 [95]** | 96 / **48** |
| page load (navigate -> first picture of the new page) | poll / screencast | 1.9 / 2.0 captures | 141 / **109**; last change 258 / 231 | 52 / 39 |
| CSS spinner (no DOM mutations) | poll | **0 (never seen)** | - | 32 |
| | poll + `pollAlways` | 17.3 | - | 106 |
| | screencast / `SCREENCAST_MIN_MS` 33 / 50 | 59 / 30 / 20 | - | **239** / 160 / 123 |

* The gain is real: change-to-capture roughly halves (a 50 ms poll + 40 ms debounce + 45 to 75 ms screenshot becomes about 30 ms for the frame to
  arrive + 10 ms decode), idle CPU drops from 6% to 1%, typing is 2x faster. One frame arrives per change (30 ms after the page's timer).
* It also sees what polling never sees: CSS animations, canvas, video (the spinner row). That is the cost: an endless animation costs
  60 frames/s of PNG encode + decode (239% of a core, and a stream of diffs over your link). `SCREENCAST_MIN_MS=33` or `50` caps it
  (the project cannot draw faster than about 20 per second anyway). Honest caveat: in the benchmark the capped modes looked slightly slower for isolated changes
  (counter 100 ms: 48 ms uncapped, 54 at 33, 74 at 50; typing: 54 / 57 / 72), but that part ran at load 6 to 7 and the single-change probe (`probe-frames.mjs`) shows the same
  ~30 ms tick -> frame with 0 and with 50, so I could not separate the cap from noise. 33 is the safer value; not re-measured on a quiet box.
* Full 4-session test (`membench.mjs`, page repainting every 400 ms): screencast delivered about 1.6x more frames than polling (543/566 vs 278/349 per 40 s
  over 4 sessions) with the server's node process at 80% vs 50% of a core and RSS 511/517 vs 475/473 MB (median of the 2nd half).

Reproduce: `node tools/perf2/capture-bench.mjs [--reps 3] [--modes poll,screencast,sc33,sc50]`, `node tools/perf2/probe-frames.mjs [minFrameMs]`.

### Decision

Default stays OFF (`SCREENCAST=1` to enable), because turning it on changes behaviour beyond latency: animated pages start to stream (CPU and bytes on the user's link),
and the new path has only been exercised by its own tests plus the suite, not by weeks of real browsing. Recommendation: enable it (with `SCREENCAST_MIN_MS=33`)
when the user wants lower latency; the numbers above are clear for pages that change on events.

## 2. WebSocket compression (`WS_DEFLATE=1`, `startCloudServer({ perMessageDeflate: true | {...} })`)

Real frames, `tools/perf2/frames.mjs`: Hacker News, a Wikipedia article and the local text fixture rendered at 960x672 with `BrowserSession`, diffed with
`diff.js`, encoded with `codec.js`, wrapped exactly as `CloudConnection.send` does. A full frame is 1.0 to 1.5 MB (one 977 KB message plus the rest), a
scroll step is the same, a small diff (counter, caret) is 8 to 15 KB.

Digits do NOT compress as well as one might hope: the alphabet alone is worth 2.4x (log2 10 = 3.3 bits per character), deflate finds little else because x, y, w
and the colour are close to random. Measured: **3.1x at level 1 with the default 32 KB window, 3.5x with a 1 KB window, 3.8x at level 6, 4.1x at level 6 with a small window.**

| 977 KB full message (HN; Wikipedia and the fixture within 2%) | KB (ratio) | CPU ms (node, loaded box) |
|---|---|---|
| level 1, window 32 KB | 312 (3.13x) | 10 to 14 |
| level 1, window 1 KB (**chosen**) | 281 (3.48x) | 12 to 14 |
| level 3, window 1 KB | 274 (3.57x) | 14 |
| level 6, window 1 KB | 239 (4.09x) | 30 |
| level 6, window 32 KB | 255 (3.84x) | 53 to 68 |
| level 9, window 32 KB | 250 (3.90x) | 500 |
| huffman only (level 1) | 323 (3.03x) | 8 |

Small diffs (8 to 15 KB): 3.1 to 3.6x. All frames of the three pages together: 15.0 MB -> 4.8 MB (L1, default window), 3.95 MB (L6). Keeping the compression
context between messages ("takeover") gains nothing (4817 vs 4820 KB): consecutive frames are far apart in the stream. The browser's inflate is native (1.2 ms per message in Node).

### On a throttled link (`tools/perf2/netbench.mjs`: real `cloud.js`, `tools/live/delayproxy.mjs --down-kbps`, +30 ms, ws client offering deflate like a browser; time from `send()` to the whole 977 KB message received)

| link | off | default (L1, 1 KB window) | L6 |
|---|---|---|---|
| unlimited | 36 ms | 55 to 116 ms (compress + JS inflate in the test client) | 76 to 113 |
| 2000 KB/s (16 Mbit) | 521 ms | **202** | 193 |
| 500 KB/s (4 Mbit) | 1985 ms | **617** | 585 |
| 150 KB/s (1.2 Mbit) | 6545 ms | **1934** | 1674 |

Wire bytes for the 11-message sequence: HN 4161 -> 1210 KB, Wikipedia 6595 -> 1911 KB, fixture 4265 -> 1226 KB. Break-even: compression pays on any link slower than about
10 MB/s; level 6 beats level 1 only below roughly 1 MB/s and costs 3 to 5x the CPU, so level 1 is the default.

### Memory safety design and test

* `serverNoContextTakeover: true`: each message gets its own compressor, freed right after (no per-connection allocation that persists, nothing to fragment). `clientNoContextTakeover: true` likewise for the tiny upstream events.
* `serverMaxWindowBits: 10`: 11% better ratio on this data and a smaller compressor. It is negotiated (`server_max_window_bits=10`); Chromium (the real TurboWarp player) accepts it.
* `concurrencyLimit: 2`: at most 2 zlib jobs run at once (ws uses libuv's thread pool, the rest queue). `threshold: 1024`: small messages are sent as they are.
* A compressed upstream message that inflates past `maxPayload` (1 MiB) is refused with close code 1009 (test: no decompression bomb).
* 4 concurrent real sessions, 40 s, 2 repetitions (`membench.mjs`, the real `server/src/index.js`, page repainting nearly everything every 400 ms): server node RSS, median of the 2nd half,
  **off 475 / 473 MB, WS_DEFLATE 483 / 508 MB**, peak 513 / 527 vs 530 / 541, after close 421 / 521 vs 462 / 486. Both settle around 500 MB (frame buffers and sharp dominate) and do not grow with compression; the difference is within the run-to-run noise (+/- 30 MB).
  Node CPU 47 / 56% -> 78 / 78% of a core (compressing 280 MB of text in 40 s, about 15 ms per MB plus the extra frames the faster link allows).
* Real player: `node tools/perf2/e2e-deflate.mjs` runs turbowarp.org + `scratch/browser` against the real server in 4 configurations. All connect, negotiate `permessage-deflate` when on, and draw
  the same picture (stage vs the server's belief: mean error 0.03, 0.00% bad pixels): server wrote 2178 KB with compression off and 622 KB with it on (3.5x), same 5 frames.

### Decision

`WS_DEFLATE` stays opt-in in code (the production server is running, the user decides when to restart), but **turn it on** for anyone who is not on the same machine: 3.4x fewer bytes,
a full frame arrives 2.5 to 3.4x sooner on 2 MB/s down to 150 KB/s links, no measurable RSS effect with the settings above, about 15 ms CPU per MB on a loaded core.
On a loopback or LAN link it only adds 20 to 60 ms per full frame, so leave it off there.

## Tools

| file | what |
|---|---|
| `tools/perf2/capture-bench.mjs` | poll vs screencast: latency, updates/s, CPU, per scenario |
| `tools/perf2/probe.mjs`, `probe-frames.mjs` | how Chromium's screencast behaves (first frame, sizes during resize, frames per change) |
| `tools/perf2/frames.mjs` | renders HN / Wikipedia / local fixture and captures the real wire messages (cached in `/tmp/perf2-frames`) |
| `tools/perf2/compress-bench.mjs`, `zstrat.mjs` | bytes and CPU per message, zlib level/window/strategy sweep |
| `tools/perf2/netbench.mjs` | throttled link with the delay proxy |
| `tools/perf2/membench.mjs` | 4 concurrent sessions against `server/src/index.js`, RSS and CPU |
| `tools/perf2/e2e-deflate.mjs` | real TurboWarp player against the real server with compression / screencast on |
