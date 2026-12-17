# Big updates: scrolls and video (why they band, and what to do about it)

The user report: scrolling or a full-screen video drops the refresh rate a lot, and you can SEE
the page being refreshed progressively ("bands" sweeping in). Small changes are invisible they
are so fast; big ones are ugly. This file measures why, and evaluates the fixes. The user's
machine draws ~28M pen strokes/s (a whole 80k-run page ≈ 20 ms), so drawing is NOT their limit;
the limits are diff size, payload splitting, transfer and the draw-as-you-arrive behaviour.

Everything here was measured on the real capture -> diff -> encode path (Playwright + sharp +
`server/src/diff.js` + `server/src/codec.js`, 960x672) on the shared 4-core box, with:

    node tools/high-motion/scroll-bench.mjs --scrolls 100,500 [--url https://news.ycombinator.com] [--seconds 6]
    node tools/high-motion/scroll-e2e.mjs 1000000      # real LiveSession, 1M vs 3M payload budget
    node tools/high-motion/payload-acceptance.mjs      # real TurboWarp player, one 4M-digit payload

## 1. Why a scroll bands

A scroll changes ~every pixel (text that moves one row changes almost every glyph pixel), so in
run terms a scroll is a near-full repaint — there is no server-side-only way around that, because
the runs must cover exactly the pixels that changed and the pen layer cannot be moved:

| update (960x672) | runs | digits | payloads @1M (old) | payloads @3M (new) |
|---|---|---|---|---|
| local text fixture, scroll 100 px | 71.0k | 860k | 1 | 1 |
| Hacker News, scroll 100 px | 62.8k | 760k | 1 | 1 |
| local text fixture, scroll 500 px | 68.0k | 823k | 1 | 1 |
| Hacker News, scroll 500 px | 54.1k | 656k | 1 | 1 |
| whole-page change through the real `LiveSession` incl. the settle pass (tools/high-motion/scroll-e2e.mjs) | — | 3.42M | **4 frames** | **2 frames** |
| video-like canvas (full-coverage animation), one update | 437k | 5.27M | **6** | **2** |

The pages the user actually scrolls (docs/perf.md measured 82k–89k runs per scroll step, ~2M
digits with the settle pass) sit right at the old 1,000,000-digit budget: one logical update
becomes 2–3+ frames, each drawn the moment it arrives → the visible sweep. The settle pass then
draws the whole thing again (another 2–3 frames).

## 2. A. Smaller diffs for scroll: `diffShiftedRuns` (measured; needs a project-side shift op)

`server/src/diff.js` now has `diffShiftedRuns(prev, next, W, H, dx, dy)` (plus `shiftImage`):
the same run decomposition as `diffToRuns`, but each scene pixel is compared against
`prev[y-dy][x-dx]` instead of `prev[y][x]` (sourceless pixels are compared against black, which
is what `shiftImage` fills; the pair is rasterise-exact — drawing the runs on
`shiftImage(prev, ...)` reproduces `next` exactly, verified by tests). `live.js` does NOT use it;
the existing `diffToRuns` API is untouched.

| scroll (960x672) | plain diff | shifted diff | saving |
|---|---|---|---|
| local fixture, 100 px | 860k digits | 161k digits (12.8k runs) | **5.3x** |
| Hacker News, 100 px | 760k digits | 144k digits (11.5k runs) | **5.3x** |
| local fixture, 500 px | 823k digits | 667k digits (54.9k runs) | 1.2x |
| Hacker News, 500 px | 656k digits | 670k digits (55.3k runs) | none |

Reading it: scroll compensation removes everything that merely MOVED and leaves the newly
revealed strip plus the anti-aliasing seam. That is a real 5x for a one-notch scroll — but it is
worthless without a receiver that can shift its own canvas, and the Scratch pen layer cannot be
blitted or copied (no pen "draw image" block). So this is a **protocol proposal**, not a win
today: it would need a new event or header field ("the base picture moved by dy") and a project
change, e.g. a `flags` bit that tells the project to erase only the revealed strip after shifting
— which Scratch cannot express. Honest conclusion: **park it**; the payable versions are B and C
below. (Colour-quantised frames would shrink any big diff by ~2x in digits but are lossy; not
pursued — same receiver-side problem, plus it breaks the "exact pixels" guarantee of every other
change.)

## 3. B. One frame per update: raise `MAX_PAYLOAD_DIGITS` 1M -> 3M (implemented, measured)

`server/src/codec.js` now defaults to 3,000,000 digits per payload; `LiveSession` accepts
`{ maxPayloadDigits }` and otherwise follows the codec constant. Verified against the REAL
turbowarp.org player (tools/high-motion/payload-acceptance.mjs): ONE WebSocket message with a
**4,004,801-digit** cloud value — the player accepted it, drew the picture pixel-exact
(mean abs err 0.635, 0% bad pixels) and acked it in 178 ms on software WebGL. 3M is therefore
conservative; it holds any whole-page update at 960x672 (~4M worst-case text-like, measured
scrolls 0.7–1.7M digits per capture).

Measured through the real `LiveSession` (40 ms synthetic capture, ring K=3, client acks like the
real project): one scroll + settle = 3.42M digits -> **4 frames at the 1M budget, 2 at 3M**
(one diff frame + one settle frame), server-side dirty -> last frame written ~500 ms either way.
Frames per update halve; a scroll that fits one frame is ATOMIC by construction — nothing can
draw half of it.

## 4. C. Frame groups: atomic even when a batch still splits (server side implemented, opt-in)

If an update does not fit one payload (video), the project still draws each frame as it arrives.
Server side, `encodeFrames` now accepts `endOfBatch`: the LAST payload of a logical update is
emitted with `flags` bit1 (value 2, `FLAG_BATCH_END`); `refdecode` accepts flags up to 3 and
ignores bit1 (no raster effect). `LiveSession({ frameGroups: true })` sets it on every capture
and settle batch; default OFF, so the wire is unchanged for the current project (tests assert
this).

Project change to specify (not implemented; one small branch in `main.gs`):

* `draw_frame` gains a mode that, on a payload WITHOUT bit1, stashes the payload into a list
  instead of drawing; on the first payload WITH bit1 it draws the stash first, then that frame
  (order preserved), then acks up to its seq. `last`/ack semantics, resync and the window rules
  are unchanged; a stash of at most K-1 = 2 payloads of 3M digits is 6 MB of strings, fine.
* Effect: any update becomes atomic whatever its size — no bands ever, at the cost of drawing
  nothing until the last payload of the batch arrives (for a 2-payload video frame that is the
  transfer of the second half, ~100 ms on a 16 Mbit link, against seeing a half-drawn picture).

## 5. D. Video

A playing video changes a large area at the video's frame rate. Measured on a full-coverage
960x672 canvas animation (worst case; real video has flat areas and fewer colours per frame):
one update is ~437k runs / 5.27M digits. On this box the loop is capture-bound:
**5.5 updates/s** end to end (capture 40 ms-class + diff + encode, shared cores). At the user's
28M strokes/s the 437k strokes draw in ~16 ms — transfer dominates: 5.27M digits ≈ 1.57 MB raw,
~450 KB on the wire at the measured 3.5x deflate ≈ 230 ms at 16 Mbit → roughly **3–4 fps
sustainable on a 16 Mbit link**, each update split 6 payloads @1M (6 bands) or 2 @3M (one seam).
With B (+C when implemented): the user sees a steady 3–4 fps of atomic frames instead of a
6-band sweep per frame; with screencast capture (docs/capture-and-compression.md) instead of
polled screenshots the capture ceiling roughly doubles (32 vs 18 fps capture on a static-ish
page), so a real cap is the link, not the server.

## 6. Recommendation

1. Ship B (3M default payload budget): one line of protocol-constant change, verified accepted by
   the real player, halves the frames of every big update and makes ordinary scrolls atomic.
2. Implement the C project branch and turn `frameGroups: true` on: makes every remaining
   multi-payload update (video, huge first paints) atomic — bands gone in all cases.
3. Park the shifted diff (A) and quantised colour until there is a project-side mechanism that
   can use them; measured here so the idea is not re-tried blind.

## Tests

`server/test/high-motion.test.js` (9 tests): shifted-diff exactness (runs drawn on
`shiftImage(prev)` == next, for dx/dy combinations including 100/500 px scrolls, noise seams,
out-of-scene shifts), exact changed-set coverage, digit-savings, fallback rules; one-payload
scroll at the default budget; `FLAG_BATCH_END` on the last payload only (clear/batch
combination, group-rect splitting, refdecode acceptance, raster semantics); `LiveSession`
splitting at `maxPayloadDigits` with the batch bit on the last frame, and the unchanged wire
without `frameGroups`.
