# Optimising Scratch / TurboWarp projects, and what it means for our renderer

Question (user): research how to optimise Scratch/TurboWarp projects in general, check four ideas (warp custom blocks, "making
functions into custom blocks", getting keyboard input dynamically instead of long if chains, "look at other projects"), and apply
the findings to `scratch/browser/main.gs`.

Why it matters: the pen runs on the user's GPU, which we cannot measure here (headless software WebGL, about 30k strokes/s). On a
real GPU the pen may cost about 1 us per stroke, and then the Scratch VM's own work (digit decoding, loops, `goto`) becomes a
visible share. So everything below measures the **interpreter** separately from GL: the pen calls are stubbed (CPU only), or the
GL draw calls are turned into no-ops. Those numbers transfer to the user's machine (the CPU part); the GL part does not.

Method. Real turbowarp.org player in headless Chromium, shared 4-core sandbox (load average 6 to 18 while measuring, one run
varies 2 to 3x). The VM `timer` only ticks once per frame, so the benchmark projects time themselves with `days since 2000`
(real clock, ms resolution) around whole-frame workloads (about 85,000 rects per repetition). All variants live in one project
and run interleaved, with the order rotated every round, 15 rounds (first dropped as JIT warm-up). Report: minimum and 25th
percentile (load only ever adds time), plus the median of PAIRED per-round ratios. **Noise floor:** the variant `cur2` is
byte-identical code to `cur`; its paired ratio ranged 0.31 to 2.48 (median 0.76). **Only differences bigger than about 1.5x
are real**; everything inside that band is reported as "no measurable effect". Raw results and every script:
`tools/research/scratch-opt/` (`run-all.sh` reproduces all of it). Nothing from downloaded projects was copied into the repo.

## 1. What makes TurboWarp-compiled projects fast or slow

Read from the TurboWarp VM compiler source (`src/compiler/irgen.js`, `iroptimizer.js`, `jsgen.js`) and docs.turbowarp.org
(new-compiler, warp-timer), then confirmed by the measurements below.

* **Every script becomes a JavaScript function.** Blocks are inlined: `a & b` is `a + b` on JS strings, `letter i of s` is
  `s[i - 1] || ""`, `length of s` is `s.length`, `item i of list` is `list.value[i - 1] ?? ""` when `i` is known to be a number,
  `x + y` is a JS add. There is no per-block interpreter overhead, which is the whole 10 to 100x over stock Scratch.
* **Type inference decides the cost of arithmetic.** The optimiser tracks, per script, whether a variable currently holds a
  number, a string or "unknown". Setting a variable to a number result makes later reads native JS numbers; unknown or string
  values are cast on every use (`(t = +x) === t ? t : 0`). **Every yield point throws the knowledge away** (a non-warp loop
  iteration, `wait`, a call to a yielding procedure), so inside a non-warp loop every variable is "unknown" again at the top of
  each iteration. Inside warp code the types survive across iterations. `join` always gives a string; `(a & b) + 0` is a number.
* **Comparisons:** `==` between two possible numbers goes through `compareEqual`; against a constant non-numeric string it is
  `a.toLowerCase() === "lit"` (two string allocations per compare, about 35 ns here), numeric compares are plain `===`.
  `item # of x in list` is a linear scan with the same case-insensitive compare.
* **Loops and warp ("run without screen refresh").** A warp loop is a plain JS `for`. A non-warp loop ends each iteration with
  `yield` (generator resume, 0.4 to 1.1 us here), and if anything requested a redraw in that iteration (a visible sprite moved,
  the pen drew) the sequencer stops for the frame, so it runs **one iteration per frame** (measured: 30 iterations of a moving
  sprite took 1.0 s at 30 fps). Warp is inherited: a procedure called from a warp script is compiled as warp whatever its own flag
  says. **Warp timer** (on in the editor, off in the player; `?stuck` turns it on) adds an `isStuck()` check per warp loop iteration:
  about 4 ns each here, no visible effect.
* **Procedure calls** are direct JS calls, `thread.procedures["name"](args)`, with the arguments as JS parameters; only a
  procedure that yields becomes a generator (`yield*`). Overhead measured: 6 to 7 ns per call.
* **Hat blocks.** `when key pressed` is event driven: `Keyboard.postData` emits `KEY_PRESSED`, the event extension calls
  `runtime.startHats('event_whenkeypressed', {KEY_OPTION: key})` (and once more with `any`), which scans the scripts that have
  that hat opcode. Nothing runs per frame for them. Only edge-activated hats (`when touching`, `when loudness >`, `when timer >`,
  `when <condition>`) are re-evaluated every frame. TurboWarp also tracks `lastKeyPressed` (reporter `last key pressed`, exact
  case and symbol), which `goboscript 3.2.1` cannot emit (it only knows `is TurboWarp?`, `is compiled?`, `is forkphorus?`).
* **Hot-path hygiene that the community and the source agree on:** keep state in numbers and lists, not strings; hide list monitors
  (a visible list is copied to the display every frame it changes); avoid `item # of` / `contains` on big lists inside loops;
  precompute lookup tables instead of per-element bit arithmetic; no clones for drawing; keep high quality pen off for pen-heavy
  projects (already off for us).

### Other fast projects, and what they do (downloaded as untrusted JSON, parsed with `python3 -I`, never executed)

`tools/research/scratch-opt/analyze-fast.py` summarises structure. In our own words:

| Project | What it shows |
|---|---|
| Linux 6.1 on RISC-V (`/1201938491`, TurboWarp) | 2,320-block CPU + 841-block terminal; **53 of 55 CPU procedures and all 18 terminal procedures are warp**. State lives in lists (one has 67M items, apparently RAM; several have 65,536 items, apparently lookup tables for bit operations), instruction dispatch is flat `if` chains up to 11 long. Keyboard: the `Input` sprite has **76 `when key pressed` hats, each calling one procedure with a constant** that appends to a queue list, exactly the pattern of our 81 hats. |
| Faster SHA-256 (`/611788242`) | One 984-block warp procedure, no pen, almost no string blocks (25 of 1,061): arithmetic (`mod`, `floor`, multiply) and lookups in two 65,536-item lists. |
| Quicksort benchmark (`/310372816`, by a TurboWarp author) | The same sort written twice, once as a non-warp procedure and once warp; TurboWarp's own docs quote 0.045 s for 200,000 items. All hot work is lists plus warp. |
| Bob-omb Battlefield 3D (`/775204207`, see `docs/research-3d-game.md`) | 16 of 20 procedures warp; one pen dot per fragment, z-buffer in a list, reduced internal resolution. |
| llvm2scratch (forum thread 834571) | Lookup tables for AND/OR/XOR, jump tables as procedure calls, tables generated at run time to shrink the file (0.04 s on TurboWarp). |

Common to all: **warp everywhere in hot code, numbers and lists instead of strings, tables instead of arithmetic, one hat per
input event**. None uses a "dynamic key" trick.

## 2. Measurements

### 2.1 Decode of a real frame, CPU only (the main result)

Frame: Hacker News rendered at 960x672 (85,476 runs, 3,623 colours, 1,087,313 digits in format F0 = today's protocol). Microseconds
per rect, **minimum / 25th percentile of 14 rounds**. Stub = pen and `goto` replaced by arithmetic into a variable (pure
interpreter); all variants produce the same checksum (verified, relative spread 1e-13).

| Variant | us/rect stub (min / p25) | paired ratio vs `cur` | Verdict |
|---|---|---|---|
| `floor` (same loop count, no decode) | 0.00 / 0.00 | - | the loop itself is free |
| `cur`: today's draw loop (3 joins of 4 letters, string x,y,w) | 0.44 / 0.49 | 1.0 | baseline |
| `cur2`: identical code, noise check | 0.29 / 0.38 | 0.76 | noise floor |
| `num`: `+ 0` on x, y, w | 0.23 / 0.33 | 0.74 | within noise |
| `hoist`: per-group constants precomputed (k, offsets) | 0.28 / 0.40 | 1.11 | within noise |
| `numhoist`: both | 0.29 / 0.31 | 0.88 | within noise |
| `joinall`: one join of 12 letters, then `floor` / `mod` | 0.29 / 0.37 | 0.90 | no gain |
| **`dig`: digit arithmetic, `f0[i] * 1000 + f0[i+1] * 100 + ...`** | **0.12 / 0.14** | **0.29** | **2.5 to 3.5x faster** |
| `copy`: copy the cloud string into a local first | 0.24 / 0.29 | 0.86 | no gain |
| `lenevery`: `length of` evaluated every rect | 0.25 / 0.36 | 0.73 | no cost |
| `until` instead of `repeat n` | 0.23 / 0.24 | 0.58 | within noise |
| all work variables global instead of `local` | 0.23 / 0.29 | 0.57 | within noise |
| rect drawn by a warp procedure with 3 args / 5 args / only globals | 0.24 / 0.25 / 0.24 | 0.68 / 0.93 / 0.83 | within noise |

The same on the Wikipedia article (107,346 runs): `cur` 0.33, `dig` 0.19, `f1dig` 0.12 (ratios 1.0, 0.59, 0.43). On a 100 px
scroll diff of HN (87,844 runs): `cur` 0.29, `dig` 0.11, ratio 0.47. With the warp timer on (`?stuck`): `cur` 0.32, `dig` 0.13,
same picture. **The only decode change that matters is replacing the `&` joins by digit arithmetic.** (Why: a join allocates a
string per field and then parses it; `d[i] * 1000 + ...` reads four one-character strings and multiplies, about 10 ns per digit.)

With the real `goto` and `set pen colour` (pen up, sprite hidden) and with the real `pen down` / `pen up` but the GL draw
calls turned into no-ops (`vm-hn.txt`, `pen-nogl-hn.txt`): `cur` 0.34 and 0.43 us/rect, `dig` 0.15 and 0.24, paired
ratios 0.54 and 0.46. So **the sprite move and the pen's JavaScript cost only about 0.1 us/rect on top of the decode**; the pen's
real cost is on the GPU side.

**Real project, A/B** (`ab-real.mjs`, `make-variant.mjs`): `scratch/browser` as it is, against a copy with digit arithmetic and
hoisted constants in `draw_frame` (wire format unchanged). Same frame (first 450 rows of HN, 62,693 runs), GL draw calls no-ops,
time measured inside the page from "frame message received" to "ack written" (this includes decode, `goto`, the pen's buffer
work, `erase all` and the chrome repaint), 56 frames each, interleaved:

| Build | min | p25 | median | us/run at p25 |
|---|---|---|---|---|
| current `main.gs` | 43 ms | 63 ms | 83 ms | 1.00 |
| digit arithmetic + hoisting | 30 ms | 50 ms | 59 ms | 0.79 |

That is **-21% to -30% of the whole interpreter-side frame time** for 8 changed lines. Pixels identical: stage compare of the
two builds on the same frame, 0 of 2,073,600 bytes differ (`verify-pixels.mjs`).

**What this means for a real GPU.** The whole VM side of drawing is now about 0.7 to 1.0 us per run (1 to 1.4 million runs/s), i.e.
60 to 85 ms for a Hacker News frame. If the pen costs 1 us per stroke on the user's GPU (about 1.1 strokes per run), the VM is
roughly half of the frame and the digit arithmetic buys about 13 to 20 ms of it (10 to 15% of the total); on a GPU that is
faster than that, the share is larger. This is below the 100 ms level a person notices but is free. The previous figure of
"1.4 to 6 us per rect" in `docs/perf.md` included software-GL driver time inside the same measurement; the pure interpreter is 3 to 10x lower.

### 2.2 Format changes (prototypes, not applied; formats in `tools/research/scratch-opt/formats.mjs`)

| Page | runs | F0 today (digits) | F1: 3-digit x,y,w | F2: rows inside colour groups | F3: row-major palette stream, x/y implicit |
|---|---|---|---|---|---|
| Hacker News | 85,476 | 1,087,313 | 830,885 (-24%) | 838,120 (-23%) | 627,331 (-42%) |
| Wikipedia article | 107,346 | 1,488,133 | 1,166,095 (-22%) | 1,121,122 (-25%) | 848,889 (-43%) |
| example.com | 45,142 | 588,158 | 452,732 (-23%) | 426,034 (-28%) | 337,865 (-43%) |
| HN scrolled 100 px (diff) | 87,844 | 1,111,819 | 848,287 (-24%) | 863,260 (-22%) | 786,247 (-29%) |
| HN, 300x40 box inverted (diff) | 2,310 | 38,933 | 32,003 (-18%) | 29,278 (-25%) | 21,857 (-44%) |

Decode time on HN, us/rect (stub min / vm min = real `goto` and `set pen colour`): F0 `dig` 0.12 / 0.15; **F1 `dig` 0.09 / 0.13**;
F3 `dig` 0.09 / 0.24 (F3 needs a `set pen colour` per run, 0.15 us extra, because it is no longer grouped by colour). With `&` joins:
F1 0.18 and F3 0.16 against F0 0.29 to 0.44. So **once the digit arithmetic is in, a smaller format saves another 0.03 to 0.05 us/rect
(2 to 4 ms per frame): not worth a protocol change.** F3 is worse than F1 once the pen is included. What a shorter format does buy is
payload, and `MAX_PAYLOAD_DIGITS` (1,000,000) splits Hacker News (1.09M) and Wikipedia (1.49M) into 2 frames, each costing an
ack round trip. F1 would fit HN into one payload but not Wikipedia; raising the constant would do the same with no format change
(the real player accepted the 1.49M-digit cloud values of the Wikipedia run without trouble; larger was not tried).

### 2.3 Warp, custom blocks, calls (`results/micro.txt`, 1,000,000 iterations per test, min / median ns per iteration)

| Test | ns/iter |
|---|---|
| loop body inline in a warp loop | 2 / 4 |
| call a warp procedure with 1 arg | 7 / 10 |
| call a `nowarp` procedure from a warp loop (it is compiled as warp) | 7 / 11 |
| call with 3 args / with globals instead of args / with a local variable | 6 / 12, 6 / 15, 6 / 11 |
| the same loop NOT warp (`repeat` in a hat script, nothing requests a redraw) | 360 (100x slower) |
| the same loop NOT warp inside a `nowarp` procedure | 410 |
| non-warp loop whose body moves a visible sprite, 30 iterations | 1.016 s = one iteration per frame at 30 fps |
| idle polling loop (`forever` with a counter) | 1.7 to 2.2 million iterations per second |

All 16 procedures of `scratch/browser` are warp (checked in the built project.json), so the hot path is already as fast as the VM allows.

### 2.4 Keyboard (`results/hats.txt`, `micro.txt`)

* **Idle cost of many hats: none.** Idle loop 2.25M iterations/s with 0 hats, 2.21M with 100, 2.10M with 400.
* **Cost of a key press:** `vm.postIOData` for a key that matches no hat: 2.7 us with 0 hats, 15.5 us with 100, 36.5 us with 400
  (0.09 to 0.13 us per hat scanned, press and release together). With a matching hat, including starting its thread: 4 / 10 / 30 us.
  Our 81 hats cost about 12 us per key press. Typing is at most 20 keys/s: 0.02% of one core.
* **Alternatives, per dispatch** (100 key names, average position):

  | Dispatch | ns |
  |---|---|
  | `elif` chain with string `==` (today's `on_key` is 7 compares) | 226 to 421 for 7 compares; 1,537 / 2,003 for 100; 3,115 / 3,759 for the last one |
  | `item # of name in keys` | 1,553 / 1,872 |
  | `elif` chain with numeric `==`, 100 numbers | 6 / 11 |
  | binary search on a number, 7 compares | 9 / 13 |
  | `list[idx]` lookup | 61 / 73 |

  So a long chain of **string** compares really is slow (35 ns each), and a numeric chain is nearly free; but a keypress needs one
  dispatch per human keystroke, so neither matters. And dynamic alternatives lose robustness:
  * One `when any key pressed` hat plus `key (name from a list) pressed?` can miss a quick tap: the hat's thread only runs at the
    next scheduler pass, by then the key may be up, and during a long `draw_frame` (warp, seconds on a big page) nothing runs at
    all. A per-key hat is a thread created with the key name baked in at event time. Two keys in one frame start that one hat only once
    (`restartExistingThreads` is false for key hats), so the second key is lost.
  * `last key pressed` (TurboWarp only, exact case and symbol, would remove the shift/upper logic and 80 hats) has the same
    two-keys-in-a-frame loss, and cannot be generated by goboscript 3.2.1; it would need a post-build patch of `project.json`.
  * The one famous project that forwards keys (Linux on Scratch) uses one hat per key, like we do.

## 3. Ranked recommendations for `scratch/browser/main.gs`

| # | Change | Measured gain | Risk | Effort |
|---|---|---|---|---|
| 1 | **Digit arithmetic instead of `&` joins in `draw_frame`** for `gh`, `cnt`, `x`, `y`, `w` (keep the colour as an 8-letter join). Optionally hoist `kk`, `gy0`, `gx0`, `gx1` per group (no measurable gain by itself, it keeps the inner loop short). Patch generator and exact text: `tools/research/scratch-opt/make-variant.mjs` | decode 2.5 to 3.5x faster (0.29 to 0.44 -> 0.12 us/rect); whole interpreter side of a frame -21% to -30% (43 -> 30 ms min, 63 -> 50 ms p25 for 62.7k runs); pixels identical | none: same wire format, same results | 10 lines |
| 2 | Keep everything else: all procedures warp, one hat per key, `repeat n`, `local` variables | - | - | none |
| 3 | If you ever add a branch to the per-run path, make it a numeric compare, never a string `==` (35 ns each) | avoids a possible 3 to 10x regression | none | habit |
| 4 | Protocol: raise `MAX_PAYLOAD_DIGITS` (server constant) so a Hacker News frame is one payload instead of two (saves one ack round trip) | one ack latency per big frame | low: verify the player with 1.5M to 2M digits first | 1 line + test |

Protocol/format changes (F1, F2, F3) are **not recommended for speed**: with change 1 in, F1 saves 0.03 to 0.05 us/rect and F3
costs more once `set pen colour` per run is counted. `server/src/codec.js`, `refdecode.js` and `docs/protocol.md` need no change.

Patch (the inner loop of `draw_frame`, today `x = f0[i] & f0[i + 1] & f0[i + 2] & f0[i + 3];` and so on):

```
gh  = f0[i + 8] * 1000 + f0[i + 9] * 100 + f0[i + 10] * 10 + f0[i + 11];
cnt = f0[i + 12] * 10000 + f0[i + 13] * 1000 + f0[i + 14] * 100 + f0[i + 15] * 10 + f0[i + 16];
...
x = f0[i] * 1000 + f0[i + 1] * 100 + f0[i + 2] * 10 + f0[i + 3];
y = f0[i + 4] * 1000 + f0[i + 5] * 100 + f0[i + 6] * 10 + f0[i + 7];
w = f0[i + 8] * 1000 + f0[i + 9] * 100 + f0[i + 10] * 10 + f0[i + 11];
```
(the header fields `fw`, `fh` are read once per frame and can stay as they are).

## 4. The user's four ideas

| Idea | Verdict | Evidence |
|---|---|---|
| Custom blocks with "run without screen refresh" | **Yes, essential, and already done.** 16 of 16 procedures are warp. | A non-warp loop costs 360 to 410 ns per iteration against 2 to 4 ns (100x), and one iteration per frame as soon as the pen or a visible sprite changes (30 iterations = 1.0 s). Warp also keeps variable types known to the compiler. The price is that a long warp frame blocks the thread (and the tab, in software GL) until it ends. |
| "Making functions into custom blocks" | **Irrelevant for speed.** | A call costs 6 to 7 ns; arguments, globals and locals are the same within noise; a `nowarp` procedure called from warp code is compiled as warp anyway. Useful only for readability. goboscript `local` variables are ordinary sprite variables named `proc:name`, so they are not faster than globals. |
| Keyboard input "dynamically" instead of if chains | **No for speed, no for robustness.** | 81 idle hats cost nothing (key hats are event driven); a keystroke costs about 12 us for all 81 hats and 0.2 to 0.4 us for the `elif` chain. A single `any key` hat can miss quick taps and double presses; `last key pressed` cannot be emitted by goboscript. A numeric chain would be 20x faster than the string chain but runs once per keystroke. |
| Look at other projects | **Done**, four projects plus the compiler. | They agree on: warp everywhere hot, lists and numbers not strings, lookup tables, one hat per key. The one trick none of them needed and we do need is to treat a string as a number array: digit arithmetic is the string-protocol equivalent of a lookup table. |

## 5. What does NOT matter (measured)

* `+ 0` on parsed fields, hoisting per-group constants, `repeat n` vs `until`, reading `length of` once or per rect, copying the cloud
  string into a local first, `local` vs global variables, passing a rect to a procedure as 3 or 5 arguments or through globals:
  all inside the 1.5x noise band (identical code varied 0.3x to 2.5x).
* The number of key hats (0, 100, 400): idle speed unchanged; 0.09 us per hat per key press.
* String `==` chains in `on_key`, `bar_click`'s 8 `if`s, `item # of`: not in any hot path (per click or per key).
* The warp timer (`?stuck`, which is what the TurboWarp editor uses): about 4 ns per loop iteration, no visible change in decode time.
* Smaller wire formats (F1, F2, F3), once the digit arithmetic is in: 0.03 to 0.05 us/rect.
* The sprite `goto` and the pen's JavaScript (about 0.1 us per rect). Not measured, not hot: font drawing (`switch_costume` by name over 96
  costumes) happens only for the chrome and the status field.
* The idle `forever` loop in the render thread spins (about 2 million iterations/s, a free-running poll). It is why a new frame is
  noticed within a microsecond; it also keeps a core busy while the page is static. Not changed here, but worth knowing for laptops.

## 6. Biggest surprise

The decode that earlier notes budgeted at 1.4 to 6 us per rect is **0.3 to 0.45 us** in isolation, and the whole VM side (decode,
`goto`, pen JS, erase, chrome) is about 0.7 to 1.0 us per run, so on a fast GPU a Hacker News frame is about 60 to 85 ms of VM work.
Of everything the Scratch folklore recommends (typed values, hoisting, locals, fewer joins, procedure inlining), **only removing the
string `join`s mattered** (2.5 to 3.5x on the decode); the rest sits inside the measurement noise, and the thing that is a true 100x
(warp) is already on.

## 7. Limits of these numbers

* Absolute microseconds move by up to 2x between runs on this shared machine (an earlier, busier run gave `cur` 0.62 to 0.85 where the
  final one gave 0.29 to 0.44); only same-run paired ratios are trusted. The ranking and the ratios were stable across 5 runs.
* The CPU is whatever Chromium on this box is; the user's CPU is probably faster in absolute terms and similar in ratio.
* The GL half is still unmeasured. To close it: add `days since 2000` stamps around `draw_frame` and report them upstream (as the old
  spike did), on the user's machine.

## 8. Reproduce

```
export PATH=$HOME/.local/opt/node/bin:$HOME/.local/opt/goboscript:$PATH LD_LIBRARY_PATH=$HOME/.local/opt/chromium-libs/usr/lib/x86_64-linux-gnu
tools/research/scratch-opt/run-all.sh          # everything (~40 min); "run-all.sh bench" skips capture and the micro/hat/pixel tests
node tools/research/scratch-opt/formats.mjs /tmp/research-scratch-opt/pages          # section 2.2 sizes
node tools/research/scratch-opt/summarize.mjs tools/research/scratch-opt/results/stub-hn.json cur 3   # section 2.1 table
python3 -I tools/research/scratch-opt/analyze-fast.py <downloaded project.json>      # section 1 project table
```
Files: `gen.mjs` (decode variants, three flavours: stub / vm / pen), `gen-micro.mjs` (dispatch, warp, calls, hats), `run*.mjs`
(harnesses, `player.mjs` adds query strings and init scripts to the e2e player), `ab-real.mjs` + `make-variant.mjs` (real project A/B),
`verify-pixels.mjs`, `formats.mjs` (F0/F1/F2/F3 encoders), `capture-pages.mjs`, `results/` (raw numbers).
