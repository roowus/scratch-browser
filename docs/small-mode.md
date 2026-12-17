# Small mode (k = 2): click registration and burn-in — diagnosis

Diagnosis only (probe scripts in `tools/probe-small/`, artefacts in `/tmp/probe-small/`).
Tree diagnosed: commit `8f46f87` (Protocol v1.3) + in-flight edits to `server/src/session.js`.
All numbers measured with the real TurboWarp player (`openPlayer`) and the current-tree
`LiveSession` on ephemeral ports; scene 480x336 drawn at k=2 on a 960x720 stage.

## 1. Bar-button clicks in small view: NO hit-test or mapping bug in the current tree

`tools/probe-small/probe-clicks.mjs` clicks every bar button at its full-mode BTN x
(cx = btn_x + btn_w/2, y = 24) in BOTH modes and records the FakeServer events:

| click (full-mode coords) | full mode | small mode |
|---|---|---|
| back 22 / fwd 58 / reload 94 | b / f / r | b / f / r |
| zout 720 / zpct 767 / zin 814 | z 90 / z 100 / z 110 | identical |
| field 374 / type 668 | ask box opens (no event until Enter) | identical |
| Small 870 (inactive) | x,480,336 | (active: nothing — correct) |
| Full 926 (inactive) | (active: nothing — correct) | x,960,672 |

No stray `d`/`u`/`c` accompanies any bar click. Page-area clicks in small mode map exactly
`d = floor(stage_x/2), floor((stage_y-48)/2)` at corners, centre, right/bottom edges and
scene-px boundaries (odd stage coordinates included). The drawn bar is 1:1 stage px in both
modes (pill samples at the BTN coordinates are the button colours), and `bar_click`'s hit test
(`scratch/browser/main.gs`) uses UI px only — the k=2 mapping (`scene_pos`) is correctly applied
only to page clicks. **Conclusion: the reported mis-registration is already fixed by the v1.3
bar rework (v1.2 had scroll buttons and a different toggle at x 822). No patch needed.**

Residual races (both modes, not small-specific, TurboWarp-level — not fixable in project code):
- Two clicks that land inside one Scratch VM tick can coalesce: the FIRST click is dropped and
  only the second position fires (reproduced: Small+back with zero gap lost the `x` 3/3 runs;
  10 back-to-back zoom-in clicks produced 1 `z`). Human click rates (>100 ms apart) are safe;
  the risk window grows while the pen is busy drawing a large frame.
- Pointer at stage x = 0 exactly: TurboWarp does not start the click hat (known, documented in main.gs).

## 2. Burn-in in small mode: measured

`tools/probe-small/probe-burnin.mjs` (burnin methodology: fresh-B vs after A→B, page area rows 48+;
B = example.com, A = news.ycombinator.com):

| mode | settleMs | mean err | bad(>8) % | max delta |
|---|---|---|---|---|
| full (k=1) | 600 (default) | 0.001 | 0 | 0 |
| full (k=1) | 0 (off) | 0.083 | 0 | 0 |
| small (k=2) | 600 (default) | 0.242 | 0.196 (1266 px) | 18 |
| small (k=2) | 0 (off) | 0.550 | 0.091 (584 px) | 34 |

Findings (`tools/probe-small/analyze.mjs`, `probe-passes.mjs`):
- The settle pass DOES run in small mode (log `settle: N runs`, 2–3 passes observed) and helps:
  peak residue 34 → 18/255. But it also spreads faint residue (0.091% → 0.196% of pixels >8,
  edge bleed of the large refine runs, docs: a repaint bleeds ~2% into the next row).
- Residue is parity-uniform across the 2x2 blocks — NOT a block-edge effect.
- Decisive: switching Full→Small after A→B (two more full passes + settles) leaves
  **exactly 0 residue**. So k=2 residue is a per-pass COVERAGE problem: one k=2 pen pass leaves
  ~7% of the old colour (vs ~0.8% at k=1, docs/perf.md), and one settle pass cannot compound
  enough. It is not a systematic geometry bias (more passes converge to 0), and the settle's
  touched map does not miss pixels.

## 3. Patch: repeat the settle pass in small mode

File `server/src/live.js` (owner applies; NOT edited by this diagnosis).

1. Constructor (after `this.settleTimer = null;`, ~line 78), add:
   ```js
   this.settlePasses = 0; // consecutive refine passes over the same touched set (k=2 needs 2, docs/small-mode.md)
   ```
2. `#clearSettle()`: add `this.settlePasses = 0;` next to `this.touchedAny = false;`.
3. `#capture()`: after `this.#markTouched(runs, full, prevPicture, shot.rgb);` add `this.settlePasses = 0;`.
4. `#buildRefine()`: after `if (!runs.length) return;` (the line follows `touched.fill(0);`), insert:
   ```js
   // k = 2 (Small) pen passes cover ~93% of a pixel, not the ~99.2% of k = 1, so one settle pass
   // leaves a faint ghost of the old colour (max 18/255 on 0.196% of pixels; two more passes = 0,
   // docs/small-mode.md). Re-mark the same runs so the next idle pass redraws them once more,
   // at most twice; a fresh capture resets the counter, so real changes always win.
   if (this.base && this.base.W / Math.max(1, this.W) >= 2 && this.settlePasses < 2) {
     for (const r of runs) {
       const base = r.y * this.W + r.x;
       for (let i = 0; i < r.w; i++) touched[base + i] = 1;
     }
     this.touchedAny = true;
     this.settlePasses++;
   }
   ```
   `touched` is the destructured `const { W, H, sent, touched } = this;` at the top of the proc.
   The re-mark runs after `touched.fill(0)`, so the next `#scheduleSettle` tick rebuilds the same
   runs from `this.sent` (always consistent) and sends them again; the cap (2) and the resets in
   `#clearSettle` / `#capture` guarantee termination and that live changes pre-empt repeats.

Client-side alternative (not recommended first): per-k pen calibration in `scratch/browser/main.gs`
(`SZ`/`EXTR` tuned for k=2 so one pass covers fully) — riskier: it changes stroke geometry and can
increase edge bleed; the server-side repeat is measured-effective and idempotent.
