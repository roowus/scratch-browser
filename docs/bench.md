# Pen speed test: how fast is drawing on YOUR machine?

Question this answers: the TurboWarp 3D game (project 775204207) renders and does heavy math in real time on a normal
computer. Is our slowness an optimization problem on our side, or is TurboWarp inherently faster than what we have?

All our measurements so far were made on the server, in headless Chromium with **software** WebGL (no GPU, about 30,000
pen strokes per second; the game reaches about 0.5 frames per second there, see `research-3d-game.md`). But the drawing
happens in **your** browser on **your** GPU, which we cannot measure from the server. This page measures it, in one click,
with the same pen blocks and the same decoder our player uses.

## How to run it

1. Open **https://rewver.tail208cbf.ts.net:9080/bench**
   (or, over an SSH tunnel `ssh -L 9080:127.0.0.1:9080 <server>`, **http://127.0.0.1:9080/bench**).
2. It starts by itself (no click needed, it is a TurboWarp page). Keep the tab **in front and visible** until the bottom
   bar says "Done" (about 40 to 60 seconds). Do not resize the window or open DevTools meanwhile.
3. Click **Copy results** and paste the text into the chat. (If copying is blocked, the text box that opens can be
   selected by hand. A screenshot of the stage also works, but the text has more detail.)
4. Optional but useful: run it twice (the second run has warm caches), and once in a second browser if you have one.

The page does not use the server's WebSocket. It works even if the cloud connection fails, and it never touches the browser
the server drives. The server only has to be up to hand out the page (`scripts/run-local.sh` builds it into `player/bench.html`;
restart the server after updating so it knows the `/bench` route).

## What it measures

Everything runs in one TurboWarp project (`scratch/bench`): 960x720 stage, **normal pen** (not high quality), sprite fencing
off, 60 fps, turbo off, exactly like the real player. Durations use real time (`days since 2000`), because the VM clock
`timer()` only advances once per frame; frames are counted per loop iteration. A "stroke" is one pen instance (what the GPU
draws: one instanced quad).

| Test | What it does | Result |
|---|---|---|
| (a) dots | `go to`, `pen down`, `pen up` N times per frame (one pen instance each). N grows by 1.5x every 0.25 s until the frame rate stays below 20 fps. | **max sustainable strokes/second** (best N x fps at 20 fps or more), plus a fit of the cost per extra stroke (us) and the fixed cost per frame (ms) |
| (b) our primitive | `go to`, `pen down`, `go to`, `pen up`: a 1 px run, two pen instances. Same ramp. | max sustainable **runs/second** (x2 = pen instances/s) |
| (c) real workload | A synthetic f0 payload of 80,000 runs (about 970,000 digits, 640 colour groups, 55% 1 px runs) run through the **same decoder as `draw_frame`** in `scratch/browser/main.gs` (positional digit extraction, colour groups, second pen instance skipped for runs as wide as tall). First decode only (all the work, no pen calls), then decode + draw, one whole payload per frame for a few frames. | seconds per payload: **decode only**, **decode + draw**, and the difference (**draw part**), plus runs/second |
| (d) game load | 36,000 dots per frame (`erase all`, then `set pen color`, `go to`, `pen down`, `pen up` per dot) for up to 100 frames or 8 s. That is what the 3D game asks of the pen each frame. | **frames/second** of that load, and dots/second |
| (e) math | The arithmetic of such a frame without any pen: perspective divide, z-buffer list test, atlas lookup, colour unpacking, for 36,000 cells. | **ms per frame** of pure CPU work |

The last stage line compares (a) with the server's 30,000 strokes/s. The copied text adds a "browser" block (GPU name, CPU
threads, screen/window size, refresh rate seen by `requestAnimationFrame`, whether the tab was ever hidden, battery state). If the GPU line says **SOFTWARE RENDERING** (SwiftShader, llvmpipe, "Basic Render"), your
browser is not using a GPU at all and the numbers are comparable to the server's: turn on hardware acceleration
(`chrome://gpu`) and repeat.

## How to read the result

Our frames and the game's frames in the same units:

* The game: about 36,000 strokes per frame (one instance each), at 30 fps = 1.1 million strokes/s.
* A busy page of ours (full redraw): 75,000 to 90,000 runs, about 85,000 to 100,000 pen instances after the "skip the second
  instance for 1 px runs" optimization. Normal frames only redraw the pixels that changed, usually far less.
* To redraw a busy page in 100 ms you need about 1 million strokes/s; in 250 ms, 400,000/s.

Decision guide for **(a)** (and (b) for our primitive):

| (a) strokes/s | Meaning |
|---|---|
| above about 600,000 | Drawing is **not** the bottleneck on your machine. A full page draws in well under 0.2 s. The slowness you see is in the server/pipeline (capture, diff/encode, the cloud variable write throttle of about 50 ms per `f0`, WebSocket), and that is where to optimize. |
| 100,000 to 600,000 | Drawing is noticeable for big redraws (0.2 to 1 s for a full page) but fine for typical small diffs. Both sides matter; fewer strokes (merging runs, coarse-first) helps directly. |
| below 100,000 | The pen is the bottleneck. Optimization on our side (fewer strokes, chunking) pays off linearly. |
| about 30,000 and the GPU line says software | Your browser has no hardware acceleration: this is the same as the server. |

Then:

* **Compare (d) with the real game.** Open `https://turbowarp.org/775204207` on the same machine. If it runs smoothly there
  and (d) shows 30 fps or more, then TurboWarp is not special: it simply asks for 36,000 strokes a frame and your GPU does
  that easily, which is exactly what (a) says. If the game is smooth but (d) is slow, tell us: something is wrong with the test.
* **(e) vs (d):** (e) is the game's CPU math alone. If (e) in ms is close to the whole frame time of (d) (1000 / fps), the
  machine is CPU-bound (compiled JavaScript speed), not pen-bound. If (e) is a few ms and (d) is much slower, the pen is the cost.
* **(c) vs (b):** "decode + draw" runs/s should be close to (b)'s runs/s. If decode only is a large share of the total
  (say over 30%), the decoder (digit extraction) is worth optimizing, not just the pen. If decode is a few percent, ignore it.
* "compiled: yes" must be shown. "compiled: no" means the project ran in the (about 10x slower) interpreter and the numbers
  say nothing about TurboWarp.
* "cost per extra stroke" and "fixed per frame" separate two things the 20 fps rule mixes: a fixed per-frame cost (compositing,
  display) and a per-stroke cost (the GPU). The per-stroke figure is the one that decides how long a redraw takes.

## What can make your numbers misleading

* **Background tab / hidden window:** the browser throttles timers and `requestAnimationFrame`; everything slows down. The result
  says how long the tab was hidden (more than half a second marks it invalid). Repeat with the tab in front.
* **Battery saver / power saver / Chrome "Energy saver" / laptop on battery:** caps the frame rate (often to 30 fps) and the GPU
  clocks. The ramp still stops at 20 fps but you get lower numbers. Plug in and disable power saving for a fair run.
* **Vsync and refresh rate:** the project runs at 60 fps (frame time floor 16.7 ms). Below that frame time, strokes/s only
  grows with N, which the ramp handles; but (c) "decode + draw" can never be below one frame (16.7 ms) and a 30 Hz or 144 Hz display
  or variable refresh may quantize the fps readings by a few percent.
* **Two GPUs (laptops):** the browser may be on the integrated one. Check the GPU line; set the browser to the fast GPU in the OS.
* **Remote desktop / VM / Chrome Remote Desktop:** a software or virtual GPU. The GPU line usually shows it.
* **Other load:** a video call, a build, many tabs, extensions, DevTools open. Close them, repeat the run.
* **First run:** shader compilation and JIT warm-up. The test warms up for 0.6 s, but a second run is still the better number.
* **Window or browser zoom:** the pen layer is always 960x720; scaling it to a big or zoomed window is extra compositing work
  that also exists for the real player. Use the same window size you use for the player.
* **Pen batching:** TurboWarp only queues strokes while the script runs; the GPU draws them afterwards. That is why (c) draws
  one payload per frame for several frames (a single call would only time the queueing), and why the ramp counts whole frames.
* The test content is synthetic (random positions, repeated chunks), so cache effects of real pages are not captured.

## How to copy the result back

"Copy results" produces plain text: the report lines, then `--- browser ---` (GPU, cores, screen, refresh rate, hidden time,
battery), then `--- raw ---`: one `DATA key=value ...` line and per-level detail lines (the ramp, so we can see where the curve
bends). Paste all of it. The `DATA` line looks like

```
DATA tw=1 compiled=1 stage=960x720 a_strokes_per_s=... a_n=... b_runs_per_s=... c_decode_s=... c_total_s=... d_fps=... e_ms_per_frame=...
```

## Headless numbers from the server (for comparison, software WebGL)

Measured with Playwright Chromium (SwiftShader, 4 shared cores) through `http://127.0.0.1:<port>/bench`. These are what your
numbers should be compared against, not what to expect:

Whole run: 45 to 70 s. Headless Chromium 160, SwiftShader (software WebGL), TurboWarp "compiled: yes", 4 shared cores, **while
other agents were running browsers on the same machine (load average 7 to 22)**. That makes these numbers 1.5 to 3x worse than an
idle server and noisy; nine runs, ranges:

| Test | Headless software GL |
|---|---|
| (a) dots, max at 20+ fps | 600 to 12,600 strokes/s (best quiet run: 9,800/s at 452 per frame, 21.7 fps; 11,200/s at 679 per frame but only 16 fps) |
| (b) 1 px run, 2 instances | 470 to 4,400 runs/s |
| (c) 80,000 runs, decode only | 0.04 to 0.2 s (1.5 to 2 million runs/s when not starved of CPU) |
| (c) 80,000 runs, decode + draw | 6.9 to 20 s per payload (4,000 to 11,600 runs/s) |
| (d) game load, 36,000 dots/frame | 0.2 to 0.6 fps (8,500 to 22,500 dots/s; best 44 us per dot) |
| (e) game arithmetic only | 7 to 12 ms per 36,000-cell frame |

What to take from it:

1. The test reproduces what the agents saw (the game at 0.4 to 0.6 fps, 56 to 74 us per stroke in `research-3d-game.md`), so
   it measures the right thing, and the headless box cannot say anything about a GPU.
2. In software GL the decode is under 1% of decode + draw: drawing is everything, the decoder is not the problem here.
3. The game's arithmetic is about 10 ms a frame, while its 36,000 dots cost seconds here: in software GL the pen costs two orders
   of magnitude more than the math. On a GPU that ratio is what (d) vs (e) on your machine will show.
4. Every frame also has a fixed cost of tens of milliseconds here (stage compositing in software), which is why the ramp in (a)
   can start below 20 fps when the box is busy. On a GPU it should not.
5. Decode-only speed is CPU-bound and should look similar on your machine (a faster CPU gives proportionally better numbers).

## Files

* `scratch/bench/` the goboscript project (`main.gs`, `stage.gs`, font copied from `scratch/browser`). Build:
  `goboscript build -i scratch/bench -o /tmp/bench.sb3`.
* `scripts/run-local.sh` builds and packages it (normal pen, `tools/package/package.mjs`) into `player/bench.html`.
* `server/src/player.js` serves it at `GET /bench` and injects the progress bar, the "Copy results" button and the
  browser facts; `server/test/player.test.js` covers the route.
* Only standard Scratch blocks are used, plus the `is turbowarp?` and `is compiled?` reporters, so the project also runs in
  plain Scratch (about 10x slower, and then it says "compiled: no" / "TurboWarp: NO").

## Measured on the user's machine (2026-12-16, TurboWarp, compiled, 960x720)
| Test | Result |
|---|---|
| (a) dots | 27,955,804 strokes/s (691,271 per frame at 40.4 fps) |
| (b) our runs (goto, down, goto, up) | 16,265,188 runs/s (460,847 per frame, 35.3 fps) |
| (c) 80,000 runs: decode only / decode + draw | 0.01 s (10.0M runs/s) / 0.02 s (5.0M runs/s) |
| (d) 3D game load, 36,000 dots/frame | 62.5 fps (2.25M dots/s) |
| (e) game arithmetic, no pen | 1.3 ms per frame |

Verdict: drawing is about 930x faster than the headless test server (software GL, ~30k strokes/s). A whole busy page
(80k runs) decodes and draws in ~20 ms, so the Scratch side is NOT the bottleneck on a real GPU. The time a user feels is the
pipeline around it: change detection, screenshot, diff/encode, WebSocket transfer, and the acknowledgement round trip.
Stroke-count reductions (background stroke, merged rows) only matter for much weaker devices.
