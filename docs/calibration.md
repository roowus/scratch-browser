# Pen calibration (spike findings)

Owner: the calibration work in `tools/spike/` and `scratch/spike/`. Numbers come from the real turbowarp.org player,
headless Chromium (software WebGL), reading the raw WebGL buffer and comparing with a reference raster.

## TL;DR - what scratch/browser should do

For every 1-pixel-high run (`h = 1`), with `k` = stage units per scene pixel (`stage width / W`):

```
cy = (H/2 - y - 0.5) * k              # pen y, centre of the pixel row
x0 = (x - W/2 + 0.5) * k              # left end  = centre of the first pixel
x1 = (x - W/2 + w - 0.5 + 0.02) * k   # right end = centre of the last pixel, plus 0.02 scene px
set pen size to (1 - 0.016) * k       # trimmed: NOT exactly 1 scene pixel
set pen colour; goto x0,cy; pen down; goto x1,cy; pen up
```

- **No `ox`/`oy` offsets at all (0, 0)**, for every `k` tested. The offsets in the old spike were an artefact (see "The rule").
- **Pen size trim `sz = -0.016` scene px** (size = `(h + sz) * k`). Valid range is narrow: -0.016 .. -0.018 is the sweet spot,
  -0.014 and above leak, -0.02 and below lose a bit of coverage.
- **Right end `extR = +0.02`**, left end `extL = 0`. Any value 0.01 .. 0.04 gives the same pixels (output is quantised).
- **Disable sprite fencing** in the project (`no_sprite_fencing = true` in `goboscript.toml`). With fencing on, the sprite is
  clamped to the stage and the first pixel column (x = 0) and the top row (y = 0) are not drawn correctly. This was the
  largest single error in the old numbers (it was the whole of `badPct` ~0.2%).
- **1 pass** is enough (max error 3/255); **2 passes** give max error 1/255 at about 0.6x the draw speed.
- `k` must reach the project with enough precision: the spike header now carries `k * 1,000,000` (7 digits). With 3 decimals
  `k = 2/3` becomes 0.667 and the far edge drifts by 0.24 px. Prefer computing `k` inside the project from the stage width
  and `W`, not from the payload.

## Accuracy (B drawn over a different scene A, measured against B only)

Scene: random 1px runs (`--scene runs`, seed 1 then seed 2), about 16 runs per row, 8000 rects at 480x360 (32000 at 960x720).
`mean` is mean absolute error per channel in 0..255. `end` is the same restricted to the first and last pixel of every run,
`bad` = % of pixels with any channel error > 32, `exact` = % pixels identical.

Config (a) 480x360 shown 1:1, no HQ pen, all variants with sprite fencing disabled (`1:0:-0.5` is what the spike used before):

| variant (ox, oy, ext, sz, passes) | mean | end | max | bad % | exact % |
|---|---|---|---|---|---|
| old: ox 0, oy -0.5, ext 0, sz 0, 1 pass | 1.78 | 9.68 | 59 | 1.69 | 3.8 |
| ox -0.5, oy -0.5 (correct for size 1), ext 0 | 1.17 | 2.19 | 14 | 0 | 2.1 |
| **recommended**: 0, 0, extR 0.02, sz -0.016, 1 pass | **0.69** | 0.49 | **3** | 0 | 8.8 |
| same, 2 passes | **0.28** | 0.28 | **1** | 0 | 42.9 |
| (for reference) recommended, same scene redrawn (old metric) | 0.29 | 0.29 | 1 | 0 | 43.5 |

The old method with fencing ON measured 2.0 mean / 1.8% bad on this metric; with fencing on and `ox=oy=-0.5`, column 0 had a mean error of 123/255
(not drawn) and the top row was wrong as well.

The recommended single pass leaves the pen at 253/255 coverage (0.992), so 0.8% of scene A shows through everywhere: that is
the entire 0.69 (about 0.8% of the average |A-B| of 85). Two passes bring coverage to 0.99994; the remaining 0.28 is
premultiplied-alpha rounding (+-1 level). Same numbers hold for long runs (1500 rects: 0.71 mean, max 3).

The five requested configurations with the recommended parameters (`1:0:0:0:1:0.02:-0.016`, B over A):

| config | stage / display | k | pen | mean | end | max | bad % | within +-2 % |
|---|---|---|---|---|---|---|---|---|
| (a) | 480x360 / 480x360 | 1 | normal | 0.69 | 0.49 | 3 | 0 | 98.0 |
| (b) | 480x360 / 480x360 | 1 | HQ | 0.69 | 0.49 | 3 | 0 | 98.0 |
| (c) | 480x360 / 960x720 | 0.5 | HQ | 0.70 | 0.50 | 3 | 0 | 98.0 |
| (d) | 960x720 / 960x720 | 1 | HQ | 0.70 | 0.50 | 3 | 0 | 98.0 |
| (e) | 960x720 / 480x360 | 2 | HQ | 0.69 | 0.49 | 3 | 0 | 98.0 |

Additional HQ configs, same parameters: k = 0.75 (480x360 -> 640x480): 0.70 mean, max 3. k = 1.5 (960x720 -> 640x480): 0.70, max 3.
k = 3 (960x720 -> 320x240): 0.70, max 3. Two passes at (c) and (e): mean 0.28, max 1.

**Not supported**: k = 2/3 (480x360 -> 720x540) and k = 4/3 (960x720 -> 720x540): mean 2.6 / 1.6, max 28 / 22, even with exact k.
Cause not understood (the pen layer seems to be rendered at a resolution that does not divide evenly into the canvas).
Choose scene size so that `k` is a multiple of 0.25. Without HQ pen only k = 1 is meaningful (the pen layer is 480x360 and is
upscaled, error 42/255 when displayed bigger).

## The rule behind the offsets

Measured with `--scene probe` (a single 1px dot, black on white; the harness reports the centroid of the drawn dot relative to
the intended pixel centre, with `ox = oy = 0` and pen size exactly 1 scene pixel):

| config | k | pen diameter (stage units) | centroid offset |
|---|---|---|---|
| 480x360 1:1 (HQ or not) | 1 | 1 | dx +0.5, dy -0.5 scene px (right and up) |
| 960x720 1:1 HQ | 1 | 1 | +0.5, -0.5 |
| 480x360 -> 960x720 HQ | 0.5 | 0.5 | 0, 0 |
| 960x720 -> 480x360 HQ | 2 | 2 | 0, 0 |
| 960x720 -> 320x240 HQ | 3 | 3 | +0.175, -0.175 (= 0.5 stage units / 3) |
| 480x360 -> 640x480, 960x720 -> 640x480 HQ | 0.75, 1.5 | 0.75, 1.5 | 0, 0 |

Further probes at k = 1 with the pen size changed (via `sz`): diameter 0.99, 1.01, 2 -> offset 0 (the earlier "ox -0.5, oy -0.5"
then shifts the line by half a pixel the wrong way); diameter 3 -> offset +0.5 again.

**Rule: Scratch's pen shifts a line by (+0.5, +0.5) stage units (right and up) if and only if its diameter is exactly 1 or 3
stage units** (this is scratch-render's "Scratch 2 compatibility" hack for odd widths; the shift is in stage units, so in scene
pixels it is `0.5 / k`). It is not about parity in general (diameter 1.5 or 0.5 is not shifted) and it is not about the HQ setting.
So the old observation "oy = -0.5 at 1:1, about 0 at 2x" was just `d == 1` versus `d != 1`.

Consequences:

- If you draw with pen size exactly `h * k` you need `ox = oy = -0.5 / k` (scene px) when `h*k` is 1 or 3, else 0. For `h = 1`
  that is: k = 1 -> -0.5 / -0.5, k = 3 -> -0.167 / -0.167, everything else 0. This depends on the **height of the rect**, so a future
  `h > 1` group at `k = 1` needs a different offset for h = 1, 2, 3, 4.
- Floating point equality is fragile in Scratch (`h * k` could be 0.99999999). The recommended trick, a pen size trimmed by -0.016
  scene px, makes the diameter never equal 1 or 3, so the offset is always 0 and the rule disappears.
- The old "x offset barely matters" was wrong: the 0.5 px x shift was hidden because round caps blend into the neighbour.

## Why the trim and the right-end extension

Probe coverage profiles (white background, black 20px run; value = coverage), k = 1, ox = oy = 0 unless stated:

| size / ext | run ends (first pixel / last pixel) | pixel just outside | rows above/below | centre row |
|---|---|---|---|---|
| size 1 shifted and compensated (`ox=oy=-0.5`) | 1.00 / 1.00 | 0.03 / 0.02 | 0.012 | 1.00 |
| size 0.99 (sz -0.01) | 1.00 / 1.00 | 0.03 / 0.02 | 0.008 | 0.996 |
| size 0.984 (sz -0.016) | 1.00 / 0.96 | 0 / 0 | 0 | 0.992 |
| size 0.984, extR +0.02 (inferred from the scene metric, not probed) | 1.00 / 1.00 | 0 / 0 | 0 | 0.992 |

A pen line of size 1 spills about 1.2% into the rows above and below and 2-3% beyond each end; whichever neighbour is drawn
later keeps that spill (ghosting), which in the random-scene metric is mean 1.1-1.2. Shrinking the pen by 0.016 pixel removes
the spill completely (the shader's coverage is quantised, the threshold is between -0.014 and -0.016) at a cost of 0.8% coverage,
and the last pixel of a run then reaches only 0.96 unless the right end is nudged out by 0.02.
The left end does not need it (extL > 0 re-introduces spill: 0.01 gives max error 13).

Larger extensions are much worse, as the cap is round. Spill of the colour into the neighbouring pixel (probe, size 1): ext 0.25 -> 0.46,
0.4 -> 0.64, 0.5 -> 0.76 (B-over-A mean error with ext 0.1 on an untrimmed pen: 1.9, versus 1.4 at ext 0). Ordering tricks (left-to-right so spill lands on not-yet-drawn pixels) were not needed:
with no spill there is nothing to hide, and any run drawn after its left neighbour would otherwise leak into it.
Drawing twice with the old (untrimmed) pen is bad, not good (mean 2.5 vs 1.4): the spill doubles.

## Draw cost

Time per frame = round trip minus the empty-frame round trip (the project's `timer` does not advance inside a frame, so
the project cannot time itself). This machine was heavily loaded by other jobs (load average 7-12), headless Chromium uses
software WebGL, and numbers varied by 2x between repeats, so **treat only the ratios as meaningful**:

| method | relative speed | rects/sec observed |
|---|---|---|
| decode only (mode 0, no pen calls) | 10-20x | 150k-250k |
| pen line, 1 pass (mode 1) | 1.0 | 10k-27k (480x360 8000 rects: ~27k lightly loaded; 960x720 30000 rects: 10-11k loaded) |
| pen line, size set only when `h` changes (mode 3) | ~1.1-1.3 | 14k |
| pen line, 2 passes | ~0.6 | 6.5k |
| sz/ext/offsets (any value) | same as the plain pen line | |

The trim and the extension are free; the second pass costs about 0.6x. Mode 3 (skip `set pen size` when the height is
unchanged, which is always for v1 `h = 1` runs) is the cheap win and is what the real renderer should do (set size once
per group). Real hardware GPUs were not measured; the best frame in each run was several times faster than the median,
which suggests software WebGL stalls dominate, not Scratch interpretation.

## Things that need action elsewhere

- `scratch/browser/goboscript.toml`: `no_sprite_fencing = true`. Verify it is in the project's runtime options when run in
  the real player (the harness uses the real TurboWarp player and sees it applied).
- `docs/protocol.md` "Coordinates and scale": the formula `pen_x = (x - W/2 + ox) * k`, `pen_y = (H/2 - y - h/2 + oy) * k`,
  "pen size = h * k" should become: pen size `(h - 0.016) * k`, `ox = oy = 0`, right end `+0.02` scene px, left end as is
  (the formula x0 = x + h/2, x1 = x + w - h/2 + 0.02 for `h = 1` is exactly the one at the top of this page).
  `ox`/`oy` calibration variables are no longer needed for `h = 1`.
- For `h > 1` groups (not supported by v1 servers): round caps leave the corners uncovered (a blocks scene with this method:
  mean error ~50/255), so they need a different method (not investigated).

## Uncertainty

- One scene type (random uniform colours, so |A-B| averages 85); real pages with similar adjacent colours will show less
  ghosting, but also cannot get worse than the numbers here.
- The trim threshold (-0.014 leaks, -0.016 does not) was measured in this Chromium/TurboWarp build under software GL. A GPU
  rasterizer may quantise coverage differently; re-run `--scene probe` with `sz` in -0.010..-0.020 before trusting it. -0.018 is
  a bit safer against leak and costs 0.07 mean error.
- Only integer-ish k tested (0.5, 0.75, 1, 1.5, 2, 3); k = 2/3 and 4/3 fail for unknown reasons.
- No dependence on the browser zoom / devicePixelRatio was tested (the harness uses DPR 1 and sets the canvas to the display size).
- The row-above/below and end spill observed here is for opaque colours; transparency is unused.

## How to reproduce

```
export PATH=$HOME/.local/opt/node/bin:$HOME/.local/opt/goboscript:$PATH LD_LIBRARY_PATH=$HOME/.local/opt/chromium-libs/usr/lib/x86_64-linux-gnu
# accuracy of B over A (variant = mode:ox:oy:extL:passes:extR:sz)
node tools/spike/run.mjs --size 480x360 --rects 8000 --frames 2 --modes "1:0:0:0:1:0.02:-0.016,1:0:0:0:2:0.02:-0.016"
# c) / e)
node tools/spike/run.mjs --size 480x360 --display 960x720 --hqpen --rects 32000 --frames 2 --modes "1:0:0:0:1:0.02:-0.016"
# the offset rule: dot centroid with ox = oy = 0 and pen size exactly 1 scene px
node tools/spike/run.mjs --scene probe --size 480x360 --frames 2 --modes "1:0:0"
```
