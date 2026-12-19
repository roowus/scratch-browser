# Where the time goes, and what would make it faster

Question: is this the best refresh rate we can hit? Short answer: **no**. For small updates (typing, a counter, a spinner, a
caret) the loop runs at about **4 updates/s** today, and the limit is not the Scratch side. The two biggest causes are the
250 ms change-detection poll and the cost of a screenshot. Both can be fixed without losing any pixel accuracy. For big changes
(first paint, navigation, scroll) the time is spent drawing pen strokes (over 90% of it in software WebGL on this machine), so the
lever there is the number of strokes, and the cheap wins are already in `main`.

Everything below was measured with tools in `tools/perf/` (nothing in `server/src` or `scratch/browser` was edited; prototypes live
in `tools/perf/`). Commands to reproduce are at the end.

## How to read the numbers (important)

* Machine: 4 cores, no GPU (software WebGL), **shared with other jobs**. The load average was 4 to 25 during these runs and a fixed CPU probe
  took 180 to 1000 ms, so absolute times wobble by 2 to 5x between runs. Tables show the **median, with `[min]` (best case, closest to an
  idle box) where it matters**. Variants that must be compared with each other were run **interleaved** (A B C A B C) and only compared
  within the same session. Treat ratios as meaningful, absolutes as pessimistic.
* All runs used `STEALTH=0` (stock Playwright). The real loop is the real `LiveSession`, the real project (`scratch/browser`, snapshot of
  4f573b9 in `tools/perf/project-base` for the protocol prototypes) and the real turbowarp.org player.
* "Software WebGL": the pen strokes are rasterised on the CPU by SwiftShader in the GPU process, asynchronously. The Scratch interpreter
  returns long before the pixels exist; the main thread then blocks (we measure this as a "GL drain"). A user with a real GPU will see
  a much smaller draw cost, which makes everything *except* drawing (detection, capture, protocol) matter even more for real users.

## 1. Per-stage latency of the real loop

Stages: **png** = `page.screenshot` (Chromium capture + PNG encode + transfer), **decode** = sharp PNG to RGB, **diff+enc** = `diffToRuns` +
`encodeFrames` (time between capture end and the WebSocket send), **ws** = server `send` to the player page receiving it, **project** = frame
received to the ack being written (poll wait + decode + pen calls on the main thread, plus the 50 ms upstream throttle if it applies),
**ack ret** = page writes the ack to the server receives it, **send->ack** = their sum. All ms, measured by timestamps taken in the server
(wrapping `conn.send`, subclassing `BrowserSession.screenshot`) and in the player page (a `WebSocket` wrapper added as an init script).

### (c) Sustained small update (counter + square changing every 100 ms, ~400 rects/frame), real `LiveSession`, load about 6

| detection mode | acked frames/s | png | decode | diff+enc | ws | project | ack ret | send->ack | ack->ack | idle before capture |
|---|---|---|---|---|---|---|---|---|---|---|
| default (`pollMs` 250, DOM mutations) | **4.0** | 97 [30] | 12.8 [5.0] | 2.3 [0.8] | 7.6 [0.7] | 2.9 [0.8] | 0.6 | 11.4 [2.7] | 255 [89] | **126** |
| `pollMs` 50 | **6.8** | 69 [28] | 12.3 [5.1] | 2.0 [0.8] | 10.5 [0.6] | 2.6 [0.6] | 0.6 | 14.0 [1.7] | 117 [51] | 0.1 |
| `pollAlways`, poll 20 ms | 5.2 | 120 [36] | 15.0 [6.1] | 2.0 [0.9] | 18.3 [1.1] | 2.2 [0.7] | 0.7 | 21.7 [3.0] | 158 [63] | 0.1 |

Reading it:

* **The cap is the server side, not the ack path.** For small frames the project needs 3 ms to draw and the
  whole send->ack trip is **11 ms median, 2.7 ms best**. The 50 ms upstream throttle almost never delays an ack because acks are normally 117 ms apart or more (51 ms at best).
  So the "one frame in flight + 50 ms throttle caps it at ~15 fps" statement is true as a ceiling but is **not what limits us today**.
* With the default 250 ms poll the loop sits idle for **126 ms of every 255 ms cycle** waiting for the next poll tick (the mutation counter is only
  looked at when the poll fires). That alone is the 4 fps. `pollMs: 50` gives 6.8 fps (+70%), no code change.
* The rest of the cycle is capture (png + decode, 80 ms median under this load, 33 ms best case).
* Best case per stage (the `[min]` values) adds up to a ~36 ms cycle, i.e. about 28 fps is possible on a quiet box with this loop if detection
  and capture are fixed and capture is overlapped.

### (a) First full paint (load 5 to 9; the project draws a 960 x 672 scene)

| page | runs in the paint | first blank frame sent | the page's big frame: png / decode / diff+enc / ws / project (interpreter) | then the player main thread is blocked by GL for | big frame send -> everything visible |
|---|---|---|---|---|---|
| local flat | 3.9k diff, 5.2k full | +0.4 s after hello | 184 / 21 / 21 / 153 / 17 | about 1 s | about 1.5 s |
| Hacker News | 80.5k + 7.9k (2 payloads) | +0.26 s | 462 / 32 / 236 / 410 / 219 | **5.5 s** | **about 6.1 s** (about 14k rects/s) |
| Wikipedia "Scratch" | 77.2k + 23.6k | +1.2 s | 1030 / 14 / 66 / 142 / 276 | 3.1 s | about 3.6 s |
| example.com (45k runs) | 45.1k | +1.7 s | 374 / 61 / 265 / 227 / 891 | 6.9 s | about 8 s |

* The interpreter takes 0.2 s for 80k rects (2.7 us/rect). The **GL drain takes 3 to 7 s** (30 to 150 us/stroke, SwiftShader) and is what the user waits for.
  Server stages (capture, diff, encode, send) together are 0.3 to 0.9 s and are not the cap.
* `diffToRuns` + `encodeFrames` on an 89k-run frame: 7 to 130 ms diff and 35 to 300 ms encode depending on load (offline: 7 + 35 ms on a good run).
* Since the settle pass (60d1c1a) **every large change is drawn twice**: the 5 frames of the Hacker News paint above are blank, 80k+8k, then the same 80k+9k
  again as the settle pass. Time to "settled" is therefore about 2x the time to "first picture".

### (b) Click that navigates

| page | click -> event at server | -> DOMContentLoaded | -> first capture | -> first new-page send | -> first ack | -> last ack (settled) | frames / rects |
|---|---|---|---|---|---|---|---|
| local flat -> long text | 16 | 516 | 72 | 852 | 1106 | 9145 | 4 / 177k |
| Hacker News -> "new" | 35 | 523 | 110 | 642 | 784 | 15551 | 5 / 176k |

The click itself costs 16 to 35 ms upstream. The first picture of the new page is on the wire 0.6 to 0.9 s after the click and fully drawn after 3 to 6 s;
the second pass (settle) is the other half of the "settled" figure.

### (d) Scroll by 100 px (ArrowDown in the player)

| page | key -> event at server | -> first send | -> last ack | frames | rects total | rects/s drawn |
|---|---|---|---|---|---|---|
| local long text | 26 | 304 | 7183 | 4 | 164k (2 x 82k) | 28k |
| Hacker News | 34 | 578 | 12022 | 4 | 177k (2 x 88k) | 29k |

One scroll step is **one capture** (verified in the live log: the smooth-scroll animation does not cause a second capture) that changes 82k to 89k runs, because text
that moves one row changes almost every glyph pixel. It is then drawn a second time by the settle pass. A scroll step costs about 3 s of drawing here
(software GL); nothing on the server side of it is slow (event 26 to 34 ms, first send within 0.3 to 0.6 s).

Runs/s drawn by the project: **8k to 29k rects/s** here depending on machine load (14k to 28k at load below 9), i.e. 30 to 190 us per stroke, of which the
interpreter is 1.4 to 6 us.

## 2. Screenshot alternatives (960 x 672, load 8, 20 interleaved reps, pixel exactness against the current Playwright PNG)

Capture + sharp decode in ms (p25 of 20 reps; `[min]` in brackets); sizes in KB:

| page | Playwright PNG (today) | CDP PNG | **CDP PNG `optimizeForSpeed`** | CDP JPEG q100 | CDP WebP q100 | pixels identical to today's |
|---|---|---|---|---|---|---|
| Hacker News | 88 [63] / 159 KB | 75 | **42 [30]** / 196 KB | 55 (but 19% exact) | 165 | PNG, WebP: 100%; **JPEG: 19% exact, mean err 2.6** |
| local long text | 67 [58] | 63 | **39 [28]** | 56 (4% exact, err 3.2) | 138 | PNG, WebP: 100% |
| Wikipedia "Scratch" | 72 [63] | 63 | **41 [29]** | 58 (44% exact) | 192 | 99.95 to 100% (the page animates) |
| example.com | 45 [40] | 50 | **34 [24]** | 49 (87% exact) | 130 | 100% |
| local flat | 34 [28] | 31 | 29 [25] | 49 | 91 | 100% |
| local counter | 37 [32] | 32 | 29 [21] | 48 | 99 | 100% |

* `optimizeForSpeed` (a faster, larger PNG: 1.2x the bytes) makes the capture **1.2x (flat page) to 2.1x (Hacker News) faster** with identical pixels. Raw sharp
  decode is 5 to 8 ms at this size and is not worth optimising.
* **JPEG is not usable**: 4:2:0 chroma subsampling alters 1.5% (flat page) to 96% (text page) of the pixels, and (counter 1234 -> 1235) the diff of the true 342 runs becomes
  **1498 runs at q100 (4.4x) and 3343 at q90 (9.8x)**, digits 3.9x / 10x larger, 5.8 / 9.1% of all pixels wrong. Its decode is also slower than PNG's here (22 to 28 ms).
* **WebP q100 is lossless in Chromium** (100.00% exact, same 342-run diff, 2.3 to 4.5x smaller than PNG) but is **2 to 3x slower** end to end. Only interesting if the
  link between capture and server were slow, which it is not (same process tree).
* **`Page.startScreencast` (lossless PNG) is usable**: frames are 100% pixel-identical to `captureScreenshot` png. On the counter page changing 10x/s it delivered
  10.2 frames/s with **21 ms median (p95 40 ms) from the change to the frame arriving**, i.e. it is change detection and capture in one. On a page that changes every
  frame it sustained **32 frames/s versus 18 frames/s** for back-to-back `captureScreenshot` optimizeForSpeed calls (both including the decode). JPEG screencast has
  the same lossy problem as above (94% exact).

Pick: **CDP `Page.captureScreenshot` `{format:'png', optimizeForSpeed:true}`** now; **screencast** later if more than ~18 fps is wanted.

## 3. Decoupling the downstream rate from acks: the ring buffer ("protocol C")

### The rules

Variables: `f0 .. f{K-1}` (K slots, one payload each), `seq`, `ev`, `st`. Cloud variables are limited to 10, so K <= 7. The server and project agree on K (see
"hello" below). Frame numbers `n = 1, 2, 3, ...` as today.

1. **Write.** Frame `n` goes into slot `n mod K` and `seq = n`, in ONE WebSocket frame, slot variable first and `seq` last (as `CloudConnection.send` already does).
2. **Server window.** Let `A` be the highest cumulative ack received (`A = 0` after a hello / resync). The server may write frame `n` only if `n - A <= K`, i.e. at most
   **K unacked frames in flight**. Why this is exactly lossless: writing `n` overwrites the slot of frame `n - K`; the project acks `i` only after it has finished drawing (and
   therefore reading) frame `i`; so `A >= n - K` means that slot is free. (K = 1 gives today's rule. The "K-1" in the question is a conservative margin; the proof needs K, and
   the benchmark below confirms K is safe: see the negative control.)
3. **Project.** When `seq != last`: `target = seq`, `jump = target - last`. If `1 <= jump <= K`: for `i = last+1 .. target` in order, copy slot `i mod K` into a local string and draw it;
   then `last = target` and push ONE cumulative ack `a,<last>` (the existing 8-event list with ack coalescing is fine: a later ack replaces an earlier one, and acks are cumulative).
4. **Skipped seq.** If `jump > K` or `jump < 1` (a server that broke the window, a restart, or a lost write) the intermediate frames are gone and diffs cannot be applied:
   the project must NOT draw diffs it knows are incomplete. It sets `last = target`, sends `x` (resync), and the server answers with a full frame (`flags` bit0). On `x` the server sets `A = seq`
   (everything written is dead) and clears its queue. (The prototype draws the newest slot first and then sends `x`; skipping the draw is cleaner.)
5. **Ack frequency.** Acks may be sent once per batch. Because upstream writes are throttled to one per ~50 ms and a later write replaces an earlier one, at most 20 ack messages/s reach the
   server, each releasing every frame drawn so far. Protocol ceiling = `K` frames per ack round trip, so `min(20 x K, project loop rate x frames per iteration)` instead of `<= 20`.
6. **Hello / resize / ack timeout:** as today, plus: reset `A = seq = 0` on a project restart (new `h` after frames were acked), and on the ack timeout resend a full frame.
7. **Big diffs** that are split into several payloads simply occupy several slots (memory: K x 1 MB strings, negligible).

### Measured: frames/s of a synthetic stream of small diffs, zero server production time (protocol ceiling), real project + real player

`tools/perf/ring-bench.mjs`: ~23 rects/frame, 150 frames, 3 interleaved reps, player main loop at 17 to 21 Hz (rAF) because the box is overloaded. Patched project = `ringVariant(K)` in `tools/perf/variants.mjs`.

| variant | frames/s median [min..max] | frames drawn per upstream ack message | final stage pixels identical to today's? | mean abs err vs server raster |
|---|---|---|---|---|
| today (1 slot, window 1) | 11.6 [9.3..14.2] | 1.0 | reference | 0.4 |
| ring K=2, window 2 | 15.3 [14.9..18.7] | 1.8 | **yes (3/3)** | 0.4 |
| ring K=4, window 4 | 19.6 [15.3..22.7] | 2.3 | **yes (3/3)** | 0.4 |
| (earlier run, 213 rects/frame) K=3, window 3 | 9.3 [3.9..15.2] vs 6.4 for today | 2.8 | yes (3/3) | 0.4 |

Negative controls (the rule matters): today's project with window 2 loses frames (45 to 48 resync events per 100 frames, final pixels differ in 3/3 runs); the K=2 ring project with window 3
(= K+1) also overruns (22 to 31 resyncs, pixels differ). K=2, 3, 4 with window K: **0 resyncs, 27/27 runs bit-identical** to the single-slot run.

Interpretation: the ring helps (1.3x to 1.7x here), but this box cannot show its full effect: the player renders at ~20 Hz because of the CPU starvation, so each project loop iteration
is 50 ms, and the throttle was never the binding limit. On a normal machine (60 Hz loop, throttle 50 ms) the limits are about 20 fps for K=1 and about 20 x K up to the loop rate for K >= 2.

### Does it matter yet? End to end with a faster server (prototype loop in `tools/perf/fastlive.mjs`, counter page changing every 50 ms, real project and player)

Each step adds one change; "acked frames/s" is what the project actually draws. Loaded box (load 6 to 9, capture about 105 to 185 ms), 2 to 4 reps each:

| config | acked frames/s | change -> visible median |
|---|---|---|
| A today (poll 250, serial, Playwright PNG) | 3.4 / 4.0 / 3.9 | 170 to 370 ms |
| B + push-based change detection (MutationObserver + rAF) | 4.1 | 365 ms |
| C + CDP PNG optimizeForSpeed | 5.3 / 7.7 / 7.9 | 200 to 300 ms |
| D + pipelined capture (capture and diff while the previous frame is in flight) | 3.2 to 9.2 (see the note below) | 250 to 370 ms (one run 690) |
| E/F + ring K=2 / K=3 | 7.7 to 9.7 | 330 to 510 ms |

With capture at about 100 ms the loop is **capture-bound at about 9 to 10 fps** and D/E/F cannot beat that: the ring only pays off once the capture drops below the ~50 ms ack
round trip (screenshot < 50 ms, as in the best-case column, or via screencast). Note the order: **fix detection and capture first, then pipeline, then the ring**.
(A few, 3 of about 20, pipelined or ring runs reported no frames at all; the same configurations then ran 4 of 4 times in a row, so I attribute them to the harness starting the player on an
overloaded box, but did not prove it. The prototype is not production code.)

## 4. Draw-side micro-benchmarks and server-side wins on identical content

`tools/perf/bench-draw.mjs`: a 960 x 200 scene cut from the text fixture (28.8k runs, 2.3k colours), sent repeatedly to project variants; times taken in the player page, GL
drain forced with `readPixels` at the ack. Rounds interleaved and rotated.

| variant (vs the 4f573b9 draw loop) | interpreter ms / 28.8k rects (3 to 4 rounds, range) | GL drain ms (software GL) | pixels identical |
|---|---|---|---|
| base | 129 to 165 (pens on) | 2500 to 3700 | reference |
| second `goto` -> `change x by` | 39 to 103 | 2870 to 5640 | yes |
| second `goto` -> `set x` | 40 to 77 | 1670 to 2270 | yes |
| constants hoisted out of the loop | 123 to 147 | 2890 to 4730 | yes |
| numeric digit parsing (x*1000 + ...) instead of `&` | 58 to 132 | 2730 to 3110 | yes |
| decode only, no pen blocks (upper bound for interpreter wins) | 66 to 79 | about 3 | n/a |
| same variants with `pen_down` removed (interpreter only, no GL) | 20 to 140 for ALL variants, no ordering | 1 to 3 | n/a |

* **Interpreter-side micro-optimisations cannot be told apart from noise** (the same variant varies 3 to 4x between rounds on this shared box), and the decode alone already costs about
  as much as everything else the interpreter does. The whole interpreter is 1.4 to 6 us/rect against **50 to 190 us/rect of software GL**: under 5% of the draw time here, so even a perfect
  interpreter win is under 5% at best. Do not spend time here. (The real win in this area is already committed: 7ce3fde skips the second move for runs as wide as tall, about 40% fewer strokes, which
  matches the strokes-not-interpretation conclusion.) On a real GPU the interpreter share is larger and `set x` / numeric parse may then show up; re-measure there before changing anything.
* **Skip the dominant background colour on full paints** (`flags` bit1 + 8 digits, project fills the page area with one fat pen stroke `size = H*k + 0.01`, no other change to the draw loop;
  prototype verified): fewer runs only by the dominant colour's *run* count, not its pixel share, because text pages are mostly many tiny anti-aliased runs:

| page | runs | dominant colour (pixel share) | runs saved | digits saved | mean abs err vs screenshot after drawing |
|---|---|---|---|---|---|
| local flat | 5168 | #fff (99%) | 25% | 21% | n/a |
| local long text | 88.7k | #f6f6ef (75%) | 14% | 13% | 0.293 with and without |
| Hacker News | 89.2k | #f6f6ef (68%) | 12% | 11% | - |
| Wikipedia | 107.5k | #fff (65%) | 10.5% | 9% | - |
| Wikipedia "Cat" (images) | 135.5k | #fff (73%) | 9% | 7% | - |

  Same pixels quality-wise (error 0.293 both) on light backgrounds; on dark backgrounds it is *more* accurate (the 0.8% white show-through of a 99.2% stroke over an erased layer disappears).
  Measured on the 28.8k-run scene: 2.56 s vs 2.67 s total draw for 13% fewer strokes (noise-limited, the direction is right). Worth doing, but it is a 10 to 15% item, not a 2x item.
* **Not pursued, measured and rejected:** lossy run merging (merge neighbours within t per channel): 0 to 10% fewer runs at t = 3 (0.1% on the text pages), 0.2 to 13% at t = 4, 4 to 22% at t = 8 (errors up to t levels),
  nothing for the effort. Half-resolution first pass (k = 2): still **65% of the runs** (47% on an image page) because anti-aliased text does not get simpler when halved, so progressive refinement
  saves little time-to-first-picture and then costs a full second paint. Merging identical vertical runs (h > 1) is not calibrated (as instructed).
* **Settle pass (new since 60d1c1a) restricted to pixels that need it**: a one-pass pixel keeps 0.8% of its old colour, which is under half a level whenever the old and new colours differ by less
  than 62 in every channel, so those pixels need no second pass (residual error mean 0.11 to 0.21 levels, max 0.49, i.e. below rounding). On real scroll steps that skips **14% (local text), 22% (Hacker News),
  28% (Wikipedia) of the settle strokes**; skipping at a threshold of 96 saves 25 to 52% but leaves up to 0.77 levels. `tools/perf/settle-analysis.mjs`.
* **Idle repair (`REPAIR_MS`, default 3000; 0 = off, `server/src/live.js`)**: the settle pass clears its `touched` map every time it runs, so it only ever revisits the pixels of the MOST RECENT
  captures -- pixels touched longer ago keep whatever ghost their one settle pass left, and a newer capture drops unsent settle frames wholesale (`#capture` empties `refineQueue`). Over a long
  visit those ghosts accumulate. The idle repair keeps a second tracker that is only cleared by a repair itself: per changed row, the x interval that changed (widened, never narrowed), plus the
  region's pixel count. Once the pipeline has been idle for `REPAIR_MS` (measured from the last frame written; skipped while anything is in flight, queued or capturing), the CURRENT picture
  (`sent`) is re-encoded over that region and sent as ordinary frames through the settle queue -- the client draws them as a normal frame, no protocol change. Two caps: one pass coalesces
  everything marked since the last repair, and when the marked region exceeds ~60% of the frame the whole picture goes out once instead (a region pass that size costs more than a full frame
  and would repeat after every idle). A full frame (first paint, resync, resize) also clears the tracker: it re-drew everything at the current truth. Cost: one extra encode+draw pass over the
  changed region per idle period -- a few ms on the server for a typing-sized region (the same diff-to-runs work a small capture does); zero while the page stays static afterwards, since the
  tracker is empty until something changes again.

## 5. Quality guardrail (mean absolute error per channel, 0 to 255, against the server's screenshot)

| change | effect on pixels |
|---|---|
| CDP `captureScreenshot` png `optimizeForSpeed` instead of Playwright png | identical pixels (100.00% exact on 5 pages; 99.95% on an animating page, which is the page itself changing between two shots) |
| `pollMs` 50, push-based dirty, pipelined capture, ring buffer K=2..4 | no pixel change: final stage bytes identical to the single-slot run in 27/27 ring runs (K=2,3,4); mean error 0.4 both (the pen's own error, calibration.md) |
| background skip | mean error 0.293 vs 0.293 (same) on light pages, lower on dark pages |
| settle restricted to |delta| >= 62 | at most 0.49 of a level left on the skipped pixels, mean 0.1 to 0.2 |
| screencast PNG | identical pixels to `captureScreenshot` |
| JPEG, WebP lossy | rejected: not lossless |

## 6. Ranked recommendations

Gains are for the small-update rate unless stated; "risk" includes the effort of getting it wrong.

| # | change | expected gain | risk | where |
|---|---|---|---|---|
| 1 | **`pollMs` 250 -> 50** (or better, push-based change detection) | small updates 4.0 -> 6.8 fps (**+70%**, measured, one constant); push removes polling entirely (a further 10 to 20% in the prototype) and its debounce | none (one `page.evaluate` per 50 ms); push: low, needs an exposed binding / console hook and care with patchright's isolated world | `session.js`: `pollMs` default; or init script `MutationObserver` + `requestAnimationFrame` -> exposed function -> `#markDirty()`; set `debounceMs` 0 to 10 for the push path |
| 2 | **CDP PNG capture with `optimizeForSpeed`** | capture + decode 1.2x to 2.1x faster (HN 88 -> 42 ms, text 67 -> 39 ms); in the loop 4.1 -> 5.3 fps (+30%) | low: identical pixels; confirm the CDP session path under patchright (screenshot errors if `captureBeyondViewport` differs) | `BrowserSession.screenshot()`: `cdp.send('Page.captureScreenshot', {format:'png', optimizeForSpeed:true, fromSurface:true, captureBeyondViewport:false})`, keep `sharp` decode; keep the current call as fallback |
| 3 | **Capture while a frame is in flight** (pipeline) | hides the ack path (3 to 55 ms) behind the capture: cycle = max(capture, ack) instead of the sum; +10 to 20% now, more once #2 is in | low to medium: diff is taken against `sent`, never against what is on screen, so staleness is bounded by one capture; the settle logic must not fire while a prepared frame exists | `live.js` `#pump`: allow `#capture()` while `inFlight`, hold the encoded payloads as `prepared`, commit (`sent = shot.rgb`, push to queue) when the window opens; see `tools/perf/fastlive.mjs` |
| 4 | **Ring buffer K = 3** (protocol C above) | removes the 20 fps ceiling of the ack throttle: ceiling 20 x K; measured 1.3x to 1.7x on a CPU-starved player; only pays once capture < ~50 ms (after #1 to #3, or screencast) | medium: both sides and the docs/tests change; lossless by construction, verified bit-exact in 27/27 runs, with negative controls | below |
| 5 | **Screencast (lossless PNG) as capture + change detection** | 32 vs 18 fps capture ceiling, 21 ms change -> frame, no polling at all, also catches CSS animation and canvas | medium: flow control (ack after processing), size changes on resize, frames only when the compositor draws (needs a periodic keyframe check), must coexist with the settle pass | `session.js`; do after #1 to #4 if > 18 fps is wanted |
| 6 | **Settle only where it matters** (|delta| >= 62) | 14 to 28% of the settle strokes (7 to 14% of total time of a big change) | low | `live.js` `#buildRefine`: keep `touched` only where `max channel |old - new| >= 62` |
| 7 | **Skip the dominant background colour on full paints** | 10 to 25% fewer strokes on full paints / navigations, exact background | low to medium: protocol flag + project fill | below |
| - | Not worth it: interpreter micro-opts, JPEG / lossy WebP, lossy colour merge, half-res first pass, smooth-scroll tricks (not an issue: one capture per scroll) | | | |

### Patch descriptions (not applied)

**#1** `session.js`: `pollMs: 50` (default in the constructor's option block). Or: in the init script that already counts mutations, call a function exposed with `page.exposeFunction('__sbPush', ...)` from a
`MutationObserver` callback coalesced with `requestAnimationFrame`, plus a `scroll` capture listener; `#markDirty()` on it. Keep a slow poll (1 s) as a safety net. Under patchright make sure the init script and the
binding live in the page's main world.

**#2** `session.js` `screenshot()`:
```js
this.#cdp ??= await this.#context.newCDPSession(page);
const r = await this.#cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: false });
const png = Buffer.from(r.data, 'base64');   // then sharp(png).removeAlpha().raw() exactly as today
```
(the existing `#cdp` is already used for `Performance.getMetrics`).

**#3** `live.js`: the capture guard changes from `if (this.needCapture && !this.capturing)` run only when `!inFlight` to "run whenever `!capturing && queue empty && no prepared payload`". `#capture` ends with
`if (windowHasRoom && !queue.length) commit(payloads, shot.rgb) else this.prepared = {payloads, rgb}`; `#onAck` commits `prepared` (if any) before pumping and immediately sets `needCapture`.
`sent` is assigned only at commit.

**#4 (protocol C)**
* `docs/protocol.md`: replace "One frame in flight" by the six rules in section 3; add `K` as the 4th argument of the `h` event (`h,1,W,H,K`, `ARGC.h = 4` in `events.js` and the harness; a missing K means 1, so old projects keep working) and clarify that `a,N` is cumulative.
* `stage.gs`: `cloud f0; cloud f1; ... cloud f{K-1};` (K = 3).
* `main.gs` (applies cleanly to 7ce3fde, `tools/perf/variants.mjs` `ringVariant`): a global `fdata`; `proc load_slot n { local slot = $n % RING_K; if slot == 0 { fdata = f0; } elif slot == 1 { fdata = f1; } ... }`; in `draw_frame` replace
  every `f0[...]` / `length f0` by `fdata`; in the render loop replace the block under `if seq != last` by `target = seq; jump = target - last; if jump > RING_K or jump < 1 { last = target; send_event "x,..."; } else { repeat jump { last++; load_slot last; draw_frame; } push_event "a," & last, 1; }`.
* `live.js`: `this.K` (from the hello, default 1), `this.acked` (max cumulative ack, replaces `inFlight`); `#pump` waits while `this.seq - this.acked >= this.K`; `#sendNext` writes `[['☁ f' + (this.seq % K), payload], ['☁ seq', this.seq]]`; `#onAck` sets `acked = max(acked, seq)`; the ack timer watches `acked < seq`;
  `x` / resize / restart set `acked = seq` and clear the queue.
* tests: add a K=3 case to the e2e test with a deliberate window overrun asserting a resync, as the negative controls in `tools/perf/ring-bench.mjs` do.

**#7** `codec.js`: `flags` bit1 = "clear to colour", followed by one `rgb(8)`; the encoder picks the colour with the most runs and omits those runs on full frames (`clear: true`). `main.gs` `draw_frame`: after `erase_all; draw_chrome` and when `flags >= 2`:
`set_pen_color bg; set_pen_size fh * cur_k + 0.01; goto -STAGE_W, ytop - fh * cur_k / 2; pen_down; goto STAGE_W, ytop - fh * cur_k / 2; pen_up;` and start the group parser at digit 19 instead of 11 (prototype: `tools/perf/bench-draw.mjs`, variant "bg skip").

## 7. Surprises

* The ack throttle is not what limits us; detection polling (126 ms of idle per 255 ms cycle) and screenshots are. The ring buffer is a ceiling-raiser, not the first fix.
* Chromium's WebP at quality 100 is lossless and 4 to 7x smaller than PNG, but 3 to 4x slower to produce.
* The screencast is faster and lower-latency than polling `captureScreenshot` and lossless in PNG mode.
* Text pages are dominated by 1 to 3 pixel anti-aliased runs: the dominant colour covers 65 to 75% of the pixels but only 10 to 15% of the runs, and half resolution still needs 65% of the runs.
* The interpreter is not the draw cost (1.4 to 6 us/rect against 50 to 190 us/rect of software GL); a real GPU will change the draw numbers a lot and nothing else.
* Every large change is now drawn twice (the settle pass), so "scroll one step" is about 164k to 177k strokes.

## Reproduce

```
export PATH=$HOME/.local/opt/node/bin:$HOME/.local/opt/goboscript:$PATH LD_LIBRARY_PATH=$HOME/.local/opt/chromium-libs/usr/lib/x86_64-linux-gnu STEALTH=0
node tools/perf/stages.mjs --scenario firstpaint,click,small,scroll --set real     # section 1 (slow: ~25 min on a loaded box); PLOG=1 prints the live log
node tools/perf/capture.mjs --reps 20 --real                                         # section 2 (also does the lossy-diff and screencast tables)
node tools/perf/screencast.mjs                                                       # screencast vs back-to-back capture ceiling
node tools/perf/ring-bench.mjs --frames 150 --reps 3 --rows 3 --variants base:1,ring:2,ring:4   # section 3 (add base:2,ringx:2 for the negative controls)
node tools/perf/loop-bench.mjs --seconds 12 --reps 3 --configs A,C,D,E,F             # section 3, end to end with the prototype loop
node tools/perf/bench-draw.mjs --rows 200 --frames 6 --rounds 3 [--nopen]            # section 4
node tools/perf/bg-analysis.mjs --real                                               # section 4: background skip, lossy merge, half-res
node tools/perf/settle-analysis.mjs --real                                           # section 4: settle pass restriction
```
Raw results (JSON) are in `tools/perf/results/`. `tools/perf/project-base` is the snapshot of `scratch/browser` (4f573b9) the prototype projects are generated from (`variants.mjs`).
