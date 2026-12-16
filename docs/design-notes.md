# Design notes and parked ideas

Things we decided to defer. Not part of the MVP, but we should not forget them.

## Quality settings (user request)
- MVP runs at the **maximum** resolution and colour depth.
- Later: user-adjustable **resolution** (coarser logical grid) and **colour count** (palette size).
  Start as plain variables at the top of the project code that people can edit; a UI later if wanted.
- A coarser resolution can be implemented without changing the stage size: the server renders a smaller
  scene and the project scales coordinates by `k` (the spike's header already carries `k`).
  This also gives the "small screen" vs "full screen" modes.

## Draw optimisation (user request)
- Large single-colour areas: draw them with a **bigger pen size** instead of many 1px runs.
- **The pen is not square.** Pen lines have round end caps, so a thick line leaves its corners uncovered
  (and spills past its ends by half its width). Needs investigation: overdraw order, fill the corners
  with extra strokes, or use stamps of a square costume for big blocks.
- Measured in the spike: for 1px-high runs the pen is ~99% accurate (mean error ~1.3/255), but the first and
  last pixel of each run blend ~20% into the neighbouring colour because of the round caps.

## Other findings worth remembering
- Upstream cloud sends from the project are throttled by TurboWarp to about one per 50 ms, so acknowledge
  frames in batches rather than one per frame.
- Turbo mode makes no measurable difference (hot paths already run inside "run without screen refresh").
- goboscript deletes cloud variables that are never read; keep a read of every write-only variable.
- The pen's coordinate grid is offset half a pixel from the stage's pixel grid.

## Draw order: scanline vs grouped by colour (user idea)
- Today the spike draws in scanline order, and every rect does a `set pen color`, a pen-size set and two `goto`s.
- Idea: group rects by colour so each colour is set once, then draw all its rects. This also shrinks the payload
  (colour sent once per group instead of once per rect). Not measured yet: the cost of a colour switch in isolation.
- Caveat: pen round caps spill ~20% into neighbouring pixels, so the draw ORDER changes which neighbour "wins" at run
  boundaries. Re-check accuracy if we reorder.

## Full screen / resolution (measured)
- Stage 480x360 displayed at 960x720: **high-quality pen is required** to get real extra pixels
  (HQ on: mean error 1.5/255; HQ off: 42/255, the pen layer stays 480x360 and is upscaled).
- So the design is: big logical stage + HQ pen, and a scale factor `k` (pen units per scene pixel) chosen per quality
  mode. The stage size is fixed per project, but `k` can change at runtime.
- Pen offsets are NOT constant (vertical offset in scene pixels, best value): 1:1 stage -> -0.5 (HQ on or off);
  2x display with HQ -> about 0; x offset barely matters. Hypothesis: depends on pen diameter parity in stage units.
  OPEN: calibrate per (scale, pen size), or find the rule, before the real renderer.
- Turbo mode: no measurable effect.

## Speed ideas queue (ordered by expected payoff; measure each)
Measured: decoding 8k rects takes ~nothing; draw cost is the pen line itself (~25-40 us/rect in software GL).
So the lever is FEWER STROKES, not faster parsing.
1. Server: skip the dominant background colour on full paints (clear to it, then send only other pixels).
   Needs a way to clear to an arbitrary colour (e.g. a few backdrops + `switch backdrop` + `erase all`).
2. Colour-grouped payload (done in codec) -> project sets pen colour/size once per group.
3. Merge vertically identical runs into taller rects (h > 1) and draw big flat ones with a thick stroke;
   round caps leave corner gaps, so this needs patching rules. Investigate.
4. One pass instead of two once calibration finds a setting without end-pixel ghosting.
5. Micro-benchmark stroke primitives (goto x2 + pen down/up vs relative moves; set size only when changed).
6. Server: coalesce stale frames (never queue behind a slow client); coarse-first progressive refinement.
7. Scrolling: only the newly revealed strip is cheap; shifting existing pixels is not something the pen can do. Needs design.
8. Optional lossy colour merging (quality setting).
Already done: unchanged pixels are never sent (server/src/diff.js).
