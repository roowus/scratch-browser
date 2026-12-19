# Video mode: a lossy capture tier for heavy pages

> **NEWEST-FRAME-WINS (v1.6).** The user found the frame rate good but the picture lagging: frames that arrived faster
> than the render loop drew were replayed in order (a backlog of stale frames) instead of presenting the newest. Fix:
> in the video tiers EVERY frame is now a complete picture -- `LiveSession` sends `fullFrameRuns` of the posterised
> capture instead of a diff (on video content this costs almost the same: 147k vs 140k runs measured on gradient-y
> 960x672 content) -- and the codec marks single-payload frames `FLAG_SELFCONTAINED` (flags bit2, value 4). The
> project's render loop peeks at the NEWEST waiting frame and, when the bit is set, acks the whole backlog (one
> cumulative `a,<seq>`, pushed BEFORE drawing so the server's window opens at once) and draws only that frame -- no
> `x` resync, nothing missing. A steady-state video frame carries bit2 WITHOUT bit0: no erase, no chrome redraw; an
> unchanged picture is still not sent at all. Normal-mode diffs are never marked and keep the draw-in-order behaviour.
> Full details and the e2e evidence: docs/pipeline.md "Newest-frame-wins"; wire format: docs/protocol.md "Frame
> payload" and "Ring buffer" rule 4.

> **QUALITY KNOBS (v1.5).** The user found the frame rate good but the colour lossy; both knobs of the recipe are now
> USER settings, chosen in the settings menu (the bar's **Set** button) and carried by the `q,<colours>,<jpegQ>`
> upstream event: `colours` is the flat posterise palette size (8..256, mapped to per-channel power-of-two levels by
> `QUALITY_PRESETS` in server/src/qm.js: 32 = 2x8x2, 128 = 4x8x4 (the default), 256 = 4x8x8; green favoured), and
> `jpegQ` is the JPEG capture quality (30..95, default 70), applied live to BOTH capture paths via setCaptureFormat
> and to the diff via the frameTransform. A `q` change in an active tier costs one full redraw (a resync, like a `v`
> change) -- the menus sends one `q` per adjustment, not a stream. In normal mode the pair is stored but unused (no
> resync). Full details: docs/protocol.md "Quality settings (v1.5)". The measured trade-off (below) still holds: the
> ONLY reason to raise the palette is visible banding; every doubling of colours multiplies strokes, and the
> draw ceiling (~50k strokes/s) is what caps the frame rate.


> **IMPLEMENTED (protocol v1.4).** Shipped as: `server/src/qm.js` (`posterise`, `captureFormatFor`),
> `server/src/session.js` (`captureFormat`/`jpegQuality` for BOTH the screencast and captureScreenshot paths;
> `setCaptureFormat()` restarts the stream), `server/src/live.js` (a `frameTransform` hook applied before the diff,
> `sent` stores the TRANSFORMED picture, a `v,<mode>` event that forces a drained full resync), the
> project's **Video row** in the settings panel (`scratch/browser/main.gs`; originally a Video toggle button in the
> chrome bar, moved into the panel), and docs/protocol.md "Video mode (v1.4)".
> Differences from the patch outline below: (1) the half-res scene size is driven by the PROJECT through the existing
> `x` path (like the Detail row / the old Small switch) — the server has no second scaling path; (2) mode 1 ("video") keeps the current scene
> size and only changes the capture format + transform; (3) the AUTO policy (below) was REMOVED: quality changes only
> when the user acts (the Video row or the settings menu's `q` event) — there is no server-side auto switching and
> no `videoAuto` option any more. The measured numbers below are unchanged.

The user reports buffering/stutter on video and 3D-heavy pages. Root cause, measured: on
content that changes every pixel (a 30 fps `<canvas>` "video", a busy 3D scene), today's
lossless path produces ~500,000 pen strokes per frame. The real player draws ~50,000 pen
strokes per second on the reference machine (see the e2e numbers below), so a lossless video
frame takes ~10 s to draw. No amount of digit compression fixes that: **the stroke count, not
the digit count, is the binding constraint**, because every run is one pen stroke in the
project. A video mode must therefore target strokes first, digits second.

All measurements: `tools/qm/measure.mjs` (offline: capture, encode, quality) and
`tools/qm/pipeline-qm.mjs` (the real LiveSession + cloud server + the real Scratch browser
project in the real turbowarp.org player, replaying captured frames). Machine: shared Linux
desktop, headless Chromium, 960x672 scene. Results in `tools/qm/results-*.txt` / `results.json`.

## Fixtures

- `canvas` — `tools/qm/fixtures/canvas.html`: 960x672 canvas at 30 fps (moving gradients,
  bouncing translucent shapes, film grain). Every pixel changes every frame: the video/3D case.
- `scroll` — `tools/qm/fixtures/scroll.html`: long text page scrolled 140 px between frames:
  large uniform areas + high-frequency edges, the other hard case.

## Offline results (median over 20 frame pairs)

Canvas (video-like):

| mode | cap ms | enc ms | dec ms | digits/frame | digits after deflate | strokes/frame | MAE | bad% | sharpness % |
|---|---|---|---|---|---|---|---|---|---|
| png960 (baseline) | 48.6 | - | 7.7 | 6,916,304 | 1,743,632 | 525,431 | 0.00 | 0.00 | 100 |
| cdp-q50 | 18.0 | - | 7.7 | 3,041,541 | 738,142 | 207,638 | 4.34 | 1.01 | 80 |
| cdp-q70 | 33.4 | - | 7.7 | 3,571,562 | 911,411 | 251,227 | 3.54 | 0.71 | 89 |
| cdp-q85 | 33.7 | - | 7.7 | 3,361,127 | 932,650 | 239,295 | 2.59 | 0.44 | 92 |
| png+sj80 | 48.6 | 8.0 | 2.4 | 3,576,340 | 970,553 | 255,688 | 2.91 | 0.55 | 90 |
| png+mj80 (mozjpeg) | 48.6 | 26.3 | 3.1 | 3,230,722 | 867,047 | 230,929 | 2.76 | 0.56 | 70 |
| halfpng x2 | 33.4 | - | 16.1 | 1,685,408 | 442,032 | 117,497 | 2.42 | 0.70 | 14 |
| halfjpeg70 x2 | 30.3 | - | 17.5 | 1,220,336 | 328,313 | 76,718 | 4.48 | 1.72 | 14 |
| cdp-q85 -> 64 colours | 33.7 | - | - | 172,724 | 49,982 | 14,339 | 46.34* | 86.89* | 267 |
| cdp-q85 -> 128 colours | 33.7 | - | - | 217,157 | 61,651 | 18,012 | 37.14* | 81.95* | 207 |
| cdp-q70 -> 128 colours | 33.4 | - | - | 207,898 | 57,084 | 17,239 | 37.21* | 81.97* | 193 |
| png+sj80 -> 128 colours | 48.6 | - | - | 220,904 | 62,545 | 18,320 | 37.16* | 81.95* | 206 |
| halfjpeg70 x2 -> 128 colours | 30.3 | - | - | 149,832 | 42,596 | 12,403 | 37.69* | 82.03* | 88 |

Scroll (text page, 140 px steps):

| mode | cap ms | enc ms | dec ms | digits/frame | digits after deflate | strokes/frame | MAE | bad% | sharpness % |
|---|---|---|---|---|---|---|---|---|---|
| png960 (baseline) | 39.1 | - | 3.0 | 1,236,360 | 316,632 | 102,709 | 0.00 | 0.00 | 100 |
| cdp-q50 | 30.2 | - | 3.0 | 3,086,428 | 787,678 | 255,342 | 12.87 | 17.06 | 95 |
| cdp-q70 | 33.3 | - | 3.0 | 3,134,590 | 789,919 | 259,177 | 9.26 | 12.80 | 100 |
| cdp-q85 | 34.2 | - | 3.0 | 3,315,606 | 825,215 | 274,477 | 6.12 | 5.17 | 101 |
| png+sj80 | 39.1 | 5.6 | 2.8 | 3,238,582 | 804,352 | 267,656 | 7.44 | 8.29 | 101 |
| png+mj80 (mozjpeg) | 39.1 | 59.6 | 6.3 | 3,185,586 | 809,989 | 263,285 | 11.08 | 13.74 | 77 |
| halfpng x2 | 28.7 | - | 14.1 | 479,501 | 122,100 | 39,619 | 42.83* | 23.74* | 11 |
| halfjpeg70 x2 | 32.7 | - | 17.5 | 1,188,043 | 294,187 | 97,681 | 49.09* | 29.74* | 11 |
| cdp-q85 -> 64 colours | 34.2 | - | - | 1,037,768 | 235,010 | 86,443 | 24.15* | 28.45* | 104 |
| cdp-q85 -> 128 colours | 34.2 | - | - | 1,182,277 | 278,235 | 98,467 | 21.05* | 28.96* | 103 |
| cdp-q70 -> 128 colours | 33.3 | - | - | 1,434,477 | 336,626 | 119,478 | 22.56* | 31.65* | 102 |
| halfjpeg70 x2 -> 128 colours | 32.7 | - | - | 1,810,416 | 420,614 | 150,802 | 57.82* | 43.84* | 14 |

(`bad%` = pixels whose summed |dR|+|dG|+|dB| exceeds 24 vs the lossless frame. For the
quantised modes (*), almost every pixel sits on its quantisation step, so bad%/MAE measure the
64-step colour grid itself, not visible damage; judge those modes by strokes and by eye. The
half-res MAE on scroll is inflated by the resampling shift of a scrolled page.)

Findings:

1. **JPEG alone is not enough.** On text/scroll, full-res JPEG is 2.5x WORSE than lossless
   (3.1-3.3M digits vs 1.24M): JPEG grain shatters the long background runs, and grain differs
   every frame. On the video canvas it helps digits but leaves 200-250k strokes. The noise must
   be removed before the diff — the colour quantise does exactly that.
2. **Quantise restores the runs.** Posterising a JPEG frame to 128 colours (4x8x4 levels per
   channel, more on green) collapses the grain into flat runs: canvas strokes drop 13x
   (239k -> 18k), digits 15x (3.4M -> 217k). The extra encoder cost is one array pass (~5 ms).
3. **Half-res capture is the strongest stroke lever but blurs text.** Native-grid diffs are
   cheap (480x336 runs are counted on a 4x smaller grid, and each run is drawn as one 2x2
   stroke): canvas 76k strokes raw, 12.4k quantised. But sharpness collapses to ~14% of
   baseline — unusable for reading text, fine for video. On scroll, half-res LOSSLESS beats
   half-res JPEG (482k vs 1,232k digits) for the same grain reason.
4. **CDP JPEG capture is cheaper than PNG capture on video** (q70 ~33 ms vs png ~49 ms; q50
   ~18 ms but visibly worse) and the JPEG encode happens inside the compositor, off our
   process. Re-encoding a lossless capture with sharp (`sj80`) costs ~8 ms extra and buys
   nothing over CDP q70; MozJPEG is slower (26-64 ms) for similar output.
5. permessage-deflate shrinks digit strings ~4x across the board — it does not change the
   ranking, and the scratch cloud link still carries every digit of every payload.

## End-to-end through the real player

`tools/qm/pipeline-qm.mjs`: the real LiveSession + cloud server + real browser project in the
real turbowarp.org player, fed precomputed canvas frames as fast as the pipeline drains
(6 s window; digits/frame = median payload digits as sent):

| mode | acked updates/s | digits/frame |
|---|---|---|
| png960 (baseline) | 0.33 | ~3,000,000 (payload cap, split) |
| cdp-q85 | 0.67 | ~3,000,000 (payload cap, split) |
| halfjpeg70 x2 | 0.50 (pessimistic: diffed on the upsampled grid; native-grid digits are ~1.2M, ~1.5/s) | ~3,000,000 |
| cdp-q85 -> 128 colours | 2.83 | 276,158 |
| halfjpeg70 x2 -> 128 colours | 4.33 | 184,789 |

The quantised modes are 4-13x faster end to end, and the two modes agree with the strokes/s
arithmetic: 2.83/s x 18k strokes ~= 50k strokes/s, 4.33/s x 12.4k ~= 54k strokes/s. That
~50k strokes/s draw ceiling is the design budget: **a mode is viable iff strokes/frame <=
~10-15k** (3-5 updates/s), or <= ~2k for a smooth-feeling 20/s (needs further work: tile-based
updates or a shift op, see docs/high-motion.md).

## Recommendation: "video mode"

Two tiers, same mechanism:

- **video (default when active): CDP JPEG q70 at native resolution + posterise to 128
  colours.** ~17k strokes / ~208k digits per video frame (~3 updates/s), text still readable,
  no upscale stage, capture is CHEAPER than today (33 vs 49 ms).
- **video-low (user opt-in): half-res (480x336) JPEG q70 +
  posterise to 128 colours, runs diffed on the native grid and drawn as 2x2 strokes
  (pen size x2, coordinates x2).** ~12k strokes / ~150k digits (~4.3 updates/s); blurry text.

Never activate on text-like content without the quantise — raw JPEG makes scroll worse.

### When it activates

Only the user, by hand (REMOVED 2026-12: the old server-side auto policy — video on after 3 consecutive frames above
~60k strokes, off after 10 s under ~10k strokes — surprised users by degrading quality without consent, and was
taken out; there is no `videoAuto` option any more):

- **User toggle**: a "video mode" switch in the project UI (or `?video=1`), carried to the
  server as a cloud variable the project writes (e.g. `☁ mode` = 1 / 2 / 0), same channel as
  the existing view requests.

### Exact knobs

- Capture: `Page.startScreencast {format: 'jpeg', quality: 70}` (or `captureScreenshot
  {format:'jpeg', quality:70}` on the polling path) — session option `captureFormat`.
  Screencast stays push-based; only the wire format changes. Half-res tier: the existing view
  model at scale 0.5 (a 480x336 view), NOT a clip hack.
- Post-decode: posterise RGB to 4x8x4 levels (mid-step rounding) before diffing. One pass,
  ~5 ms/frame at 960x672, no allocations beyond the output buffer.
- Diff/encode: unchanged (`diffToRuns` + `encodeFrames`); at half-res, W/H are 480x336 and the
  PROJECT maps rects x2 (coordinate and pen size), signalled by the mode variable.

### Patch outline (APPLIED — see the note at the top of this file for what changed from this outline)

1. `server/src/session.js`: add `captureFormat: 'png' | {jpeg: quality}` (default 'png').
   `#realShot` passes it to `Page.captureScreenshot`; `#startScreencast` passes
   `{format, quality}` to `Page.startScreencast`; screencast frames decode through the same
   sharp path. Nothing else in the session changes; `screenshot()` still returns `{W, H, rgb}`.
2. `server/src/live.js`: add `frameTransform: (rgb) => rgb` (default identity). In `#capture()`,
   apply it to `shot.rgb` BEFORE the diff and store the TRANSFORMED rgb in `this.sent` (the
   project's picture must match what was diffed against). The transform is
   `posterise128` for video mode; for the half-res tier the session view is 480x336 so no
   transform of coordinates is needed server-side. Export `posterise128` from a small shared
   module (or `diff.js`) so tests can use it.
3. Mode switch (both directions): a full-frame resync is REQUIRED, see below. Set
   `this.forceFull = true`, wait for the send queue to drain and the last frame to be acked
   (do not mix pre/post-switch frames), change the session's `captureFormat` (restart the
   screencast: `Page.stopScreencast` + `startScreencast` with the new format), then capture.
   The project watches `☁ mode` and, for the half-res tier, sets pen size x2 / coordinate scale
   x2 BEFORE it receives the resync frame.
4. Protocol: no version bump needed — payloads are unchanged digit frames. Document the mode
   variable and the x2 rect semantics for the half-res tier (a project-side change, like the
   view model's resolution handling).

### Does a mid-session switch need a full-frame resync? Yes.

- The receiver's canvas holds a picture made of the OLD mode's pixels; the new mode's diff
  (lossy/quantised/half-res) is only a valid patch against a picture encoded the same way.
  `this.sent` must be replaced wholesale, i.e. a FLAG_CLEAR full frame (up to ~1-3M digits,
  one update at the 3M budget).
- For the half-res tier additionally: the meaning of the coordinate grid changes (rects are
  2x2). Drawing a diff-frame on the old interpretation would scribble at 1x. The project must
  flip its scale BEFORE the first post-switch frame is drawn; the server therefore sends the
  mode variable first, waits for the ack (or a beat), then sends the clear frame.
- Cost of a switch: one full-frame redraw (~0.5-3 s of drawing). The user's toggles are discrete
  taps, so a marginal page cannot flap the mode.
