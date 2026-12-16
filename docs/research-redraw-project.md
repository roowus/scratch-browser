# A second fast project: a Scratch editor that redraws the whole screen with the high-quality pen

Companion to `docs/research-3d-game.md` (same method, same instrumentation, same sandbox: 4 cores shared with other work, headless
Chromium, software WebGL, so absolute numbers are noisy and ratios are what counts). Raw results: `tools/research/results/rd-*.json`.
Project: https://turbowarp.org/1367127226?hqpen ("Scratch 3 Emulator", a Scratch editor and block runtime written in Scratch). Fetched through
trampoline.turbowarp.org plus token, parsed as data only (`python3 -I`, `tools/research/analyze-project.py`, `dump-scripts.py`).
Nothing is copied into the repo; this is a summary in our own words.

## Verdict

* It looks fast because it draws **about 5,500 pen strokes for a complete full-screen redraw** (measured 5,526 to 7,348 per frame),
  using thick vector primitives, not because the pen or the player is faster. Our busy 960x672 page needs 150,000 to 215,000 pen
  instances; the 3D game 36,000; this editor 5,500. Per stroke it costs the same as everything else in this environment
  (53 to 117 us instanced, 15 to 19 us non-instanced), so a full redraw takes 0.5 to 0.65 s here (instanced) and about 0.1 s
  (non-instanced) in software GL, and is VM-bound on a real GPU.
* It does redraw everything every frame, with HQ pen, and that is why it has no burn-in or scan lines. This is only an option for us for
  small regions or flat, vector-like content, never for a whole text page.

## 1. What it renders and how

| Item | Value |
|---|---|
| Targets | Stage + 7 sprites (`editor` 7,813 blocks, `renderer` 4,216, `runner` 2,697, `save & load`, `editor ask`, `project border`, `blank`) |
| Blocks | 15,031 total: operator 4,870, data 3,972, argument reporters 1,848, procedures 1,501, control 1,366, motion 437, **pen 402**, sensing 309, looks 144, music 16 |
| Pen blocks | set size 98 (+1 change), set colour 103 (+13 colour-parameter blocks, used for transparency), pen down 84, pen up 81, clear 4, **stamp 5** |
| Clones | 3 `create clone` sites. One clone is a one-frame helper that probes `touching colour` to detect the editor's theme; the others belong to the emulated runtime (`runner`), not to drawing |
| Costumes | 383 (371 SVG, 12 PNG): UI icons, characters and the emulated project's own sprites. They are stamped only for user-costume thumbnails and for emoji-like `@` glyphs in text (4 stamp sites in `renderer`); everything else on screen is pen |
| Extensions | `pen`, `music`. No cloud variables, no pen+ |
| TurboWarp settings | only `{"hq":true}` in the `_twconfig_` comment: HQ pen on, everything else default (30 fps, 480x360, no interpolation, no turbo). `?hqpen` only forces the same setting from the URL |
| Procedures | all `renderer` procedures except `get color theme` are `warp` (run without screen refresh) |

Frame loop. A script on the `editor` sprite does `forever { broadcast "render editor" }`; the `renderer` sprite's handler does:
`if REDRAW = 1 { erase all }`, then draws dots (the grid), all blocks, palette, sidebar, dragged blocks, menus. The UI input loop sets
`REDRAW = 1` on every frame unless the user toggled "lag mode" (key L), in which case it is set only when something changes (scroll,
drag, hover, animation). So in the normal mode the pen layer is **erased and fully redrawn every frame**; there is no caching of
unchanged regions and no tiles. In lag mode the dirty flag is still whole-screen: it clears and redraws everything, never a region.
Lag mode also drops the semi-transparent effects.

Why a full redraw is cheap: it never draws per pixel. Primitives, as found in the code:

1. **Screen-sized fills with one stroke.** The background is one `pen down; change y by -360` with pen size = stage width: a single
   thick vertical line covers the entire screen (2 pen instances: dot + line). Side panels and the palette likewise: one stroke with a
   pen size of 34 to 205 units.
2. **Rectangles as thick strokes plus corner patching.** A rect is one thick centre line whose pen size is the smaller side, then a few
   concentric rectangle outlines of geometrically shrinking pen size (factors 0.0732 and 0.1464) to square off the round caps. Roughly 6 to 25
   instances per rect, independent of its area. This is the same "round caps leave the corners uncovered" problem we have in `design-notes.md`;
   they solved it by nesting, we have so far not.
3. **Triangles** (block notches): outline plus nested shrinking outlines towards the incircle, again independent of area.
4. **Text as a vector stroke font**: glyphs are polylines in a list (2,168 numbers); one `pen down`, then one `go to` per vertex, so about
   one instance per vertex (5 to 15 per glyph). This is the dominant cost of the 5,500.
5. **Dots, hairlines and circles** as `pen down; pen up` with a chosen pen size (0, 1, 3, 20...) and rounded ends from the pen itself.
6. **Transparency** through the pen colour parameter (a translucent sidebar), costing nothing extra per stroke.
7. Stamps: only for thumbnails and emoji.
8. The project is **resolution independent**: it measures the real stage size at start (it walks a sprite until it touches the stage edge)
   and lays out in stage units. Pen coordinates are the same however many screen pixels the HQ pen layer has, so strokes per frame do not grow with resolution.

## 2. Settings, and the HQ pen question

`hq: true` matters to this project: strokes are vectors, so on a big or high-DPI window the pen layer is rendered at screen
resolution and thick edges and the stroke font stay crisp. Measured pen layer size (read from the framebuffer viewport): 480x360 for
a 480-pixel-wide stage, 960x720 at device pixel ratio 2, **1371x1028** in a 1440x1080 embed. The stroke count is the same in all three (5,526
at 480x360 and 960x720, 6,198 at 1371x1028 where a few more elements fit).

Burn-in and scan lines (`design-notes.md`) need old pen content that is only partly covered by new content. This project avoids both
because it erases the whole layer and redraws everything each frame: nothing old is left to show through, and its strokes are
thick (never a 1-pixel-high line whose edge pixels are only partly covered). It is therefore not a recipe for our "redraw only
changed rows" scheme, only an alternative to it:

* A full HQ redraw per frame for a **whole page**: not viable. Even with the best plan we found (below) a page is 60,000 instances, 11 times this editor.
* **Sub-regions**: viable in principle, with this project's techniques: cover the region with one opaque stroke in its background colour, then draw its
  content on top. The only remaining problem is the one-screen-pixel antialiased border of the region, which blends with old content on HQ at a non-integer scale.
  Choosing region edges where old and new colours are identical (page background, between blocks), or overlapping by a pixel
  onto flat colour, hides it. This is a proposal, not measured: we did not build an HQ variant of our project here. In software GL a
  big HQ layer also costs fill rate: the same ~6,000-stroke redraw takes about 0.1 s at 480x360 but 0.6 to 0.95 s at 1371x1028 when non-instanced
  (the pixels covered by the thick strokes grow with the screen), while instanced runs are dominated by the per-instance cost anyway (see below).

## 3. Measured live (`measure-tw-3d.mjs`, `gl-probe.js`)

Same probe as for the game. Player page 1000x800 unless noted, 15 s windows after a 12 s warm-up, green flag clicked, 3 runs
(2 for the big window). "Drag" holds the mouse button and moves it in circles over the stage. Strokes are instances for the instanced path and
vertices/6 for the non-instanced path (instancing hidden from the page, test only, see the game note).

| Case | pen layer | strokes per frame | full redraws/s | ms per redraw | strokes/s | us per stroke |
|---|---|---|---|---|---|---|
| idle, instanced (as shipped) | 480x360 | 5,526 | 2.0 (1.5 to 3.0) | 503 | 11,000 | 91 (60 to 117) |
| idle, non-instanced | 480x360 | 5,527 | 9.5 (7.7 to 14.0) | 106 | 52,000 | 19 |
| drag, instanced | 480x360 | 5,900 to 6,100 | 1.5 (1.5 to 3.1) | 659 | 9,600 | 104 (53 to 106) |
| drag, non-instanced | 480x360 | 5,916 | 10.9 (6.1 to 12.3) | 91 | 67,000 | 15 (13 to 27) |
| drag, instanced | 1371x1028 | 6,200 | 1.05 | 950 | 6,400 | 155 |
| drag, non-instanced | 1371x1028 | 5,970 | 1.6 | 626 | 9,700 | 103 |
| idle, instanced, device pixel ratio 2 | 960x720 | 5,526 | 1.85 | 540 | 10,200 | 98 |

* GL work per frame: one batch of 5,500 instances (the batch limit is 16,380), so one instanced pen draw plus a few composite draws
  (about 3 draws into the pen layer and 5 to the screen per redraw); 0.2 to 0.7 MB/s of vertex data; under 5 ms/s inside GL calls on the JS side.
* Per-stroke cost is again the same as ours and the game's: instanced 56 to 104 us here, 68 us for our full page, 56 to 74 us for the game.
  Non-instanced 15 to 19 us here, 10.7 us for ours, 13 us for the game (this project spends more VM time per stroke: path maths, list lookups).
* Frame time here is 0.5 to 0.65 s instanced, 0.09 to 0.1 s non-instanced: the project is not real time in this sandbox either; it runs at
  its design speed on hardware where instancing is free. The difference to our renderer is purely the number of strokes per frame (27 to 39
  times fewer for the whole screen).

Cannot be measured here without a real GPU: how much of the ~100 ms non-instanced redraw is VM time versus GL time (we could only
bound it: the VM never needs more than that), HQ fill-rate cost on real hardware, and input latency.

## 4. What we can borrow, ranked

Page statistics (`tools/research/runs-analysis.mjs`, 960x672 screenshots; the pages differ a little between loads):

| Page | runs | instances now | background colour: share of pixels / of runs | **plan**: background by one stroke, its runs skipped, remaining runs merged vertically, 1x1 as one dot |
|---|---|---|---|---|
| Hacker News | 85,476 | 170,952 | 68% / 12% | **62,285 (-64%)** |
| Wikipedia article | 107,346 | 214,692 | 65% / 10% | **81,147 (-62%)** |
| example.com | 45,142 | 90,284 | 94% / 15% | **29,742 (-67%)** |

1. **Paint the page background with one huge stroke and send only the non-background runs** (this project's first move; also item 1 in the
   speed queue of `design-notes.md`). It covers 65 to 94% of the pixels for 10 to 15% of the runs. Needs a way to pick the background colour (the
   colour to paint first is just a pen colour; erase-to-colour is not required). No quality cost. Combined with the 1-wide-dot rule and vertical merging
   from the game note the whole plan removes 62 to 67% of the instances on text pages. Remaining 60,000 to 80,000 instances are mostly anti-aliased text pixels.
2. **Draw large flat rectangles (buttons, banners, images with flat areas, table cells) as a thick stroke plus nested corner strokes** like `fill rect`: 6 to 25
   instances regardless of area. The server needs a rect detector (maximal rectangles of one colour, area above about 100 px); expect a few percent
   to tens of percent of the remaining instances on UI-heavy pages, little on text. The nested-outline corner patching is the known solution to the
   round-cap problem and could also make our "merge vertical runs" idea (-28%) correct. Cost: corners can be off by a fraction of a pixel unless the
   schedule is tuned (we have a calibration framework in `docs/calibration.md`).
3. **Vector text instead of per-pixel text** is where the editor saves most, but we cannot do it: we show arbitrary web pages, and the text there is
   already rasterised; we do not know the glyph outlines. Only possible for our own chrome (URL bar, buttons, status text), where a stroke font
   would replace the bitmap-font runs: small gain, but it makes the chrome resolution independent.
4. **Region repaints with HQ** (section 2): a way to get real extra pixels on large windows without a bigger stage, only if region borders are hidden
   as described. Cost: complexity and the edge risk. Untested.
5. **Lag-mode style dirty flag**: this project has a user-visible switch between "redraw every frame" and "redraw on change". Our
   protocol already sends only changed pixels; nothing to borrow except showing the user a quality/speed toggle.

## 5. What is not possible for us

* This project needs nothing exotic: standard pen, music, no custom extension, so everything it does is allowed on scratch.mit.edu as far as the pen goes.
  What we cannot copy is its input: it redraws from its own data model (vector shapes), while we receive pixels. Anything that would give us the
  model of the page (the page's boxes and text) is a server-side feature: the server could send "fill rect x,y,w,h colour" records next to pixel runs
  (a new protocol record type), and that is allowed on Scratch because the project would implement it with pen blocks only.
* Anything that needs a TurboWarp extension (a bulk "draw rects" or "put image" block) cannot be uploaded to scratch.mit.edu; it works only in a packaged
  or self-hosted TurboWarp player (see `research-3d-game.md`, section 6).
* HQ pen itself and a bigger stage are TurboWarp features (`hq` in `_twconfig_`); we already depend on TurboWarp for our 960x720 stage and cloud variables.
* Software GL speed is not something a project can change; see the game note for the instancing finding (6x on a full page when instancing is hidden, test environments only).

## 6. Reproduce

```
cd tools/research   # PATH and LD_LIBRARY_PATH as in research-3d-game.md section 8
python3 -I analyze-project.py project.json; python3 -I dump-scripts.py project.json renderer
node measure-tw-3d.mjs --url 'https://turbowarp.org/1367127226?hqpen' [--drag] [--noinst] [--dpr 2]
node measure-tw-3d.mjs --url 'https://turbowarp.org/1367127226/embed?hqpen' --drag --w 1440 --h 1080
node runs-analysis.mjs        # page statistics and the combined plan
```
