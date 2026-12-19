# What a Scratch 3D game teaches us about our renderer

Question (user): the project https://turbowarp.org/775204207?turbo ("Bob-omb Battlefield 3D 0.9.3", a full 3D game) seems to
render at full resolution in almost real time. Is our window/renderer just slower than TurboWarp can be, or can we learn
something from it?

Everything below was measured on the shared 4-core sandbox (no GPU, headless Chromium, software WebGL = SwiftShader,
load average 7 to 24 while measuring). Absolute numbers are noisy; the ratios are stable. Raw results: `tools/research/results/`.
Nothing from the project (code, assets) is copied into the repo; this is a summary in our own words.

## Verdict

1. **TurboWarp is not faster than our window.** In the same headless software-GL environment the game draws roughly
   0.4 to 0.6 frames/s (about 36,000 pen dots per frame, 56 to 74 microseconds per dot). Our renderer pays the same 56 to 70
   microseconds per pen stroke (150,000 strokes for a 75,000-run page in about 10 s). Per stroke the game is not cheaper.
   It does not look real time here because it is not real time here.
2. **The game's workload is much smaller than ours**, which is why it can look smooth on a real machine: 43,200 cells
   at most per frame (240x180 grid on a 480x360 stage, so it is NOT full resolution: every "pixel" is a 2x2 dot) and one
   pen instance per cell, against 90,000 runs = 180,000 pen instances for a busy 960x672 page of ours (4x more pixels, 4 to 5x
   more strokes per frame, and two instances per run).
3. **Most of our 6 to 10 s is a software-GL artefact, not Scratch and not our project.** In headless SwiftShader each
   instanced pen stroke costs 55 to 115 microseconds of GPU-process time regardless of size, while the VM issues all strokes in
   0.5 to 1 s. The same page with TurboWarp's own non-instanced fallback path took 1.6 s instead of 10.2 s (6.4x), and the game
   went from 0.4 to 0.6 to about 2.2 frames/s (4 to 5x). A real GPU does not have this per-instance cost. We could not measure a
   real GPU here; see "Could not measure".
4. What we can adopt regardless of hardware: skip the redundant second pen instance for 1-pixel-wide runs (84 to 89% of all
   runs on text pages; -43% strokes, pixel-identical in test, 2 to 3x faster in software GL), merge vertically identical runs
   (-28% on text pages), progressive coarse-first drawing (3.5x fewer strokes for a first pass), and chunked drawing so the UI stays alive.

## 1. How the project renders (from project.json)

Fetched via trampoline.turbowarp.org (token) then projects.scratch.mit.edu; saved under /tmp (untrusted), parsed with
`tools/research/analyze-project.py` and `dump-scripts.py` (json only, run with `python3 -I`).

| Item | Value |
|---|---|
| Targets | Stage + 5 sprites (blank, prepare, "3D engine", "obj decoder", thumbnail) |
| Blocks | 1,981 total: operator 589, data 564 (158 `item of list`, 224 `set variable`), argument reporters 555, control 109, procedures 90, sensing 41, event 10, looks 7, **pen 6**, motion 2, sound 2 |
| Pen blocks | exactly one of each: set pen size, set pen color (2 uses), pen down, pen up, erase all. No `pen stamp`, no `pen line` geometry |
| Clones / stamps | none. 7 costumes, all tiny SVG (blank costume, marker, a thumbnail); no sprite costume is ever used to draw |
| Extensions | `pen` only. No cloud variables. Music: one looping sound |
| Custom procedures | 20 definitions, 16 of them `warp` (run without screen refresh); the 4 non-warp ones are small helpers of the OBJ loader |
| Data | 20 lists: a 20,480-entry colour atlas (160x128 texels as packed RGB numbers), a z-buffer list, the model as 2,495 lines of OBJ text (571 vertices, 932 UVs, 962 triangles, 25 materials, parsed at start) |
| Stage / TurboWarp settings | 480x360, no comments at all so no `_twconfig_`: defaults (30 fps, normal pen quality, no interpolation). `?turbo` only toggles turbo mode; turbo made no measurable difference (see below) |
| TurboWarp-only feature | an argument reporter named `is compiled?` placed outside any procedure; TurboWarp's compiler fills it with true. Compiled: resolution setting 3 and bilinear texture blur ON; interpreted/Scratch: resolution 10 and blur off |

Render loop (`3D: cycle`, repeated forever, each call is one frame, no caching between frames):

1. `erase all` (pen layer cleared every frame), read keys (WASD, Q/E) and mouse (camera angles), integrate velocity.
2. For each of the 962 triangles: transform the 3 vertices (rotation by camera angles), clip against the near plane (a
   triangle can split in two), perspective-project, optionally back-face cull (cross-product sign, per-triangle flag), and
   early-out when the triangle's y range is entirely off screen.
3. Scanline rasteriser: walk y in steps of the "resolution" (2 stage px when compiled, so 180 rows), find the x span
   from the three edges with perspective-correct 1/z, u/z, v/z interpolation, clamp to the stage, and step x in the same increments.
4. Per cell: compute 1/z, look up the **z-buffer list**; only if it is nearer, fetch the texel from the atlas list (optionally 4
   texels bilinear-blended with per-channel unpack arithmetic), skip colour 0xFFFFFF (cut-out transparency), write z,
   and draw: `go to x,y; set pen colour; pen down; pen up` with pen size = cell x 1.414 (the cell diagonal, so neighbouring
   round dots overlap and leave no gaps).

So: a software z-buffered, perspective-correct textured triangle rasteriser, drawing **one pen dot per visible fragment**, at a
reduced internal resolution (one cell = 2x2 stage pixels when compiled, 5.5x5.5 when not; a slider on the stage changes it). The
z-test is done in a list before drawing, so only fragments that pass the test become strokes (some overdraw remains because
triangles are not depth sorted). The game never moves a sprite to draw: the "3D engine" sprite is hidden and sized to 1,000,000%
(presumably the known trick to switch off sprite fencing). Typical view here: 35,843 strokes per frame (83% of the 43,200 cell
maximum); looking at the sky: about 1,500. Per-stroke work in the VM is large (about 150 blocks of arithmetic, double with blur),
but that is compiled JavaScript.

## 2. The game, measured live (`tools/research/measure-tw-3d.mjs`, `gl-probe.js`)

An init script wraps every WebGL call (draw calls with and without a framebuffer bound, instance counts, buffer
uploads, clears) and records main-thread stalls. Key fact first: **TurboWarp's pen batches strokes**. `pen down` / `go to` only
append 10 floats to a CPU buffer; the pen layer is drawn with `drawArraysInstanced`, one instance per stroke, at most 16,380 instances
per draw call, and the batch is flushed when something else needs the GL context. So draw calls per frame are tiny
and "pen strokes per second" must be counted as instances.

| Variant (3 / 2 / 2 / 3 runs, 20 s each after 12 s warm-up) | strokes/s (median) | pen frames/s | seconds/frame | us per stroke |
|---|---|---|---|---|
| `/775204207?turbo` | 13,600 (12.8k to 23.1k) | 0.38 | 2.6 | 74 |
| `/775204207` (no turbo) | 16,900 | 0.47 | 2.1 | 59 |
| `/775204207/embed` | 17,800 | 0.50 | 2.0 | 56 |
| `?turbo`, instancing hidden from the page (see section 4) | 77,500 (34.8k to 88.4k) | 2.16 | 0.46 | 13 |

* Strokes per pen frame: exactly 35,843 in every run (static camera). That is 3 instanced pen draw calls of at most 16,380 instances
  and about 5 draws to the screen per redraw: roughly 8 GL draw calls per frame, about 1.4 MB of
  vertex data uploaded per frame, under 1 ms per second spent inside GL calls on the JS side. The project's own `FPS:` monitor
  read 2 in the screenshot.
* Turbo mode vs not vs embed: differences are inside the run-to-run noise (0.36 to 0.64 frames/s), as already noted for our
  project in `design-notes.md`.
* The screenshot confirms it renders: textured walls, sky, the blur on, resolution slider at 3.

## 3. Our renderer, same instrumentation (`tools/research/measure-ours.mjs`)

Real `scratch/browser` project in the real turbowarp.org player via `tools/e2e/harness.mjs` (FakeServer, 960x672 scene,
HQ pen off), synthetic "busy page" frames of 75,000 runs. Time is measured to the moment the GPU has finished (a `readPixels`
sync after the ack); the ack alone is misleading, see section 4. 6 samples (3 runs x 2 rounds):

| Frame | runs | pen strokes | project acked | pixels complete (instanced) | pixels complete (non-instanced) |
|---|---|---|---|---|---|
| full page, 48 colours | 75,414 | 150,846 (2 per run) | 0.5 to 1.2 s | **10.2 s** (8.4 to 12.0) | **1.6 s** (1.55 to 1.65) |
| full page, 800 colours | 75,463 | 150,944 | 0.9 s | 12.6 s | 1.5 s |
| 12,000-run diff | 12,153 | 24,306 | 0.1 to 0.5 s | 2.2 s | 0.5 s |
| 1,200-run diff | 1,241 | 2,482 | 0.07 to 0.3 s | 0.35 s | 0.35 s (round-trip bound) |

Per stroke: 68 microseconds instanced, 10.7 non-instanced. The project issues one `set pen colour` per colour group and
the cost is independent of the number of groups (48 vs 800 colours: no difference).

**Per-stroke comparison.** Game 56 to 74 us/stroke vs ours 68 us/stroke (both instanced, same sandbox): the same. The
difference is the amount of work: 36,000 strokes (game, ceiling 43,200) vs 150,000 to 183,000 strokes for one busy page
(HN: 91,614 runs = 183,228 strokes). Ratio 4 to 5x, which matches the frame time ratio (game 2.0 to 2.6 s vs ours 8 to 12 s).

Primitive micro-benchmark (`tools/research/bench`, 20,000 iterations per frame, median of steady-state frames; inst = instanced
as shipped, non-inst = instancing hidden):

| Primitive | VM blocks | pen instances | us/iteration inst | us/iteration non-inst |
|---|---|---|---|---|
| goto only (no pen) | 1 | 0 | 3.5 | 2.3 |
| **our run**: goto, down, goto, up | 4 | 2 | 191 | 21.5 |
| dot: goto, down, up | 3 | 1 | 74 | 6.9 |
| pen stays down, goto only | 1 | 1 | 63 | 10 |
| dot, pen size 24 | 3 | 1 | 52 | 4.5 |
| dot with a new colour each time | 4 | 1 | 57 | 8.6 |
| stamp of a 24x24 costume | 3 | (sprite draw) | 155 | 131 |

(Expect +/-30% noise.) The cost is **per pen instance** (about 55 to 95 us) and does not depend on pen size or on changing
colour; a `go to` costs about 2 us of VM time; a stamp is 2 to 20x worse than the pen.

## 4. Why: software WebGL is slow per instance (`gl-instancing-bench.mjs`, `profile-bench.mjs`)

* In the project the JS side finishes quickly: acks arrive after 0.5 to 1.2 s and GL calls account for 3 to 22 ms of JS time.
  Yet the pixels complete after about 10 s, and the page's main thread is unresponsive in between (heartbeat gaps of up to 12 s
  with almost no recorded long task): the renderer is blocked behind the GPU process, whose backlog (150,000 instances) it cannot outrun.
  After the stall a `readPixels` sync returns in 1 to 24 ms, i.e. the GPU is already idle. **Timing from the ack, or from JS
  timestamps around GL calls, under-reports the real draw time by 10x** with software GL; always sync with `readPixels`.
* Pure WebGL, no Scratch (60,000 small quads, SwiftShader, 3 repetitions): instanced 3 px quads **58 us each**, instanced 24 px quads
  114 us, the same quads as plain triangles in 16,380-quad batches **6.2 us** and **21 us**, 100 quads per call 54 us vs 9.5 us. So
  per-instance work in SwiftShader is 6 to 9x more expensive than the same geometry without instancing, for tiny quads.
* TurboWarp's pen has a non-instanced fallback (used only when neither WebGL2 nor `ANGLE_instanced_arrays` exists). We force it **in test
  only** with an init script (`tools/research/no-instancing.js`) that hides WebGL2 and that extension. Result: identical pixels
  (mean error 0 against the instanced render), full page 10.2 s to 1.6 s, game 0.4 to 2.2 frames/s. With it the VM becomes the
  limit again: about 9 to 14 us per run for decoding digits plus pen blocks (61,000 to 75,000 runs acked after 0.65 to 0.95 s).
* A CPU profile of the main thread (`profile-bench.mjs`) shows 64% of its time in native code outside JavaScript (waiting), 13% in
  clock reads (`timeElapsed`, `now`, the loop's stuck check) and only a few percent in the pen's JS.

Consequence for the question "our window or our workload": on real hardware instancing is nearly free, so the pen cost per stroke
there is a different, much smaller number that we have not measured. The environment (software GL) is what makes 25 to 40k strokes/s;
the game suffers equally in it.

## 5. What to borrow, ranked (gain for OUR workload, cost)

Page data (`tools/research/runs-analysis.mjs`, 960x672 screenshots):

| Page | colours | runs | pen instances now | merged vertically | 2x2 coarse + merged |
|---|---|---|---|---|---|
| Hacker News | 3,751 | 91,614 | 183,228 | 132,078 (-28%) | 52,526 (-71%) |
| Wikipedia article | 5,298 | 75,547 | 151,094 | 106,478 (-30%) | 45,652 (-70%) |
| example.com | 2,732 | 45,142 | 90,284 | 59,260 (-34%) | 24,558 (-73%) |

1. **Do not draw the second instance of a run that is as wide as it is tall** (`if w != h { goto end }`). `pen down` already
   draws a dot, and a zero-length line draws the same disc again. On text pages 84 to 89% of runs are exactly 1 pixel wide
   (anti-aliased glyphs), 3 to 4% are 2 wide. Tested (`tools/research/variant-dot`, a copy of `scratch/browser` with that one
   change, on a real Wikipedia screenshot, 61,281 runs, 8,031 colours): strokes 122,580 to 69,770 (-43%); stage pixels
   identical (mean error 0.096/255, 0% of pixels off by more than 32); full page 8.2 to 13.1 s down to 3.7 to 4.4 s with instancing
   (2 to 3x); with non-instanced pen 1.6 s to 1.0 to 1.8 s (VM bound, little change). Expected gain for us: -43% strokes and 2 to 3x on software GL.
   Cost: none in quality, one `if` per run. Cheapest, safest change.
2. **Merge vertically identical runs into taller runs and draw each as one thick stroke** (the protocol's `h` already allows it): -28 to -34% runs on
   text pages (more on flat/graphical pages). Exact colours. The cost is the round caps: a thick stroke leaves its corners
   uncovered, see `design-notes.md`; solve with a slightly longer stroke plus patch dots for the corners, or only merge when h
   is at most about 3 and the neighbours are the same colour. A big flat banner of 200x100 pixels becomes 2 instances instead of 200.
3. **Progressive, coarse-first drawing** (what the game does with its resolution slider): quantise the page to 2x2 cells with
   a dot of size 2 x 1.414 (the cell diagonal, so there are no gaps), draw that first, then refine. First picture after about 30%
   of the time (HN: 183,000 to 52,000 instances); text is blurry until refined; the total work is about 1.3x if everything
   is refined. Best for page loads and big scrolls; static pages settle in the end. Also gives the "low quality" setting
   the user asked for. Lossy colour quantisation, by contrast, buys almost nothing (4 bits per channel: -5% runs).
4. **Frame budgeting**: draw in slices (say 8,000 to 15,000 runs, and stop between colour groups when the budget of about 100 ms
   is used), in a non-warp loop so TurboWarp yields between slices, and take the newest queued frame between slices
   (drop a stale frame instead of finishing it). It does not reduce total GPU time, but it keeps clicks and keys serviced:
   today a 10 s page blocks the whole project (and in software GL the whole renderer) in a single warp procedure. A
   single warp loop is the fastest way to draw; budgeting costs some throughput (one redraw request per slice).
5. **Do not use**: stamps (131 to 155 us each, no better than the pen), clones, lossy colour quantisation, pen lines for flat
   fill below a few rows tall (the round caps eat the gain).

What changes by environment (not a project change): for anything we run headless (tests, perf tools, a hosted player in a
container), hide instancing as described in section 4: 6x on a full page, bit-identical output, and the VM becomes the visible
bottleneck, which is what we want to optimise. Keep it OFF the user's real browser; we cannot and need not change it there.

## 6. What is NOT possible for us

* A TurboWarp extension (a custom JS extension, e.g. a block "draw this frame payload" that paints runs directly into the pen
  layer or uploads a whole decoded image into the pen texture) could remove both the VM decode cost and most of the per-stroke
  GPU cost, because a texture upload does not depend on the number of runs. But it cannot be uploaded to scratch.mit.edu (Scratch
  loads no custom extensions); it only works in TurboWarp when the user loads the extension explicitly, or in a packaged or
  self-hosted player where we control the code. Our project already needs TurboWarp (960x720 stage, TurboWarp cloud
  variables), so a packaged/hosted player is a decision about distribution, not a technical blocker; it is only available if
  the user's goal allows leaving "just open a link on turbowarp.org". The same applies to patching the pen renderer (for example
  forcing the non-instanced path) in software-GL setups.
* The game's trick of lowering quality automatically depends on TurboWarp's `is compiled?` reporter, which exists only in
  TurboWarp. We can use it, since we already need TurboWarp, but it detects compiled-vs-interpreted, not the GPU.
* Nothing in a project can make instanced pen drawing cheaper in software GL; only fewer strokes, or a different renderer, can.
* High quality pen is already switched off for burn-in reasons (see `design-notes.md`), so more real pixels on a big window
  need a bigger stage, which increases strokes again.

## 7. Could not measure

* A real GPU / real desktop browser: all numbers above are headless software GL under heavy shared load. The statement that real
  hardware makes instancing nearly free is expected, not measured; the ratio of VM time to GL time there is unknown. The cheapest
  way to settle it: ask the user to run the project on their machine with the draw time (timer from receipt of a frame until
  the last run is issued, plus whether the stage looks complete) reported upstream, as the old spike did with `rep`.
* The game's behaviour at other camera views (the stroke count varies from 1,500 to 36,000), with blur off, in non-compiled mode,
  and interactive input latency. The game's own VM-only frame time was not isolated; only its total (GL included).
* The reason of the 10 s main-thread stall is inferred (renderer blocked behind the GPU process), not traced inside Chromium.

## 8. Reproduce

```
export PATH=$HOME/.local/opt/node/bin:$HOME/.local/opt/goboscript:$PATH LD_LIBRARY_PATH=$HOME/.local/opt/chromium-libs/usr/lib/x86_64-linux-gnu
cd tools/research
python3 -I analyze-project.py project.json         # section 1 (project.json fetched into its own /tmp directory first)
python3 -I dump-scripts.py project.json "3D engine"
node measure-tw-3d.mjs --url 'https://turbowarp.org/775204207?turbo' [--noinst]   # section 2
node measure-ours.mjs --rounds 2 --runs 75000 [--noinst] [--project variant-dot] [--scene 'shot:https://...']   # section 3
goboscript build -i bench -o /tmp/bench.sb3 && node measure-bench.mjs /tmp/bench.sb3 [--noinst]
node gl-instancing-bench.mjs --n 60000                # section 4 pure WebGL
node runs-analysis.mjs                                # section 5 page statistics
```
`gl-probe.js` is the shared init script (draw calls, instances, stalls, GPU sync). `no-instancing.js` is for experiments only.
