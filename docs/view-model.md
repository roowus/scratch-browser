# View model: resolution ("Small") and zoom as separate controls

Status: measured and prototyped, NOT yet wired into `session.js` / `live.js` (other agents own them). The pure model is in
`server/src/view.js` (unit tests: `server/test/view.test.js`), the browser side prototype in `tools/viewproto/`
(`view-controller.mjs`, integration test `node --test tools/viewproto/test/`, experiment scripts `run-*.mjs`, raw output and
images in `tools/viewproto/out/`). Chromium 160 (patchright, stealth launch path of `launchBrowser`), software GL, 4 shared cores.

## The model

| symbol | meaning |
|---|---|
| scene `W x H` | pixels the screenshot must have; what the codec gets; the project draws it with k = base/scene |
| base `BW x BH` | the Full-mode scene (960x672 at start); defines the layout size at zoom 100 % |
| r = BW / W | resolution divisor: 1 Full, 2 Small, 1.5, 3, 4 ... FEWER PIXELS of the SAME page |
| Z | browser zoom factor (Chrome levels 25 33 50 67 75 80 90 100 110 125 150 175 200 250 300 400 500 %, exact factors incl. 1/3 and 2/3) |
| d = Z / r | `deviceScaleFactor` |

```
layout viewport (CSS px) = ceil(W*r/Z) x ceil(H*r/Z)           Emulation.setDeviceMetricsOverride width,height
deviceScaleFactor        = Z / r
screenWidth/Height       = the identity's window.screen         (MUST be sent, see "Findings 1")
screenshot               = round32(layout * d) device px  >= scene; the top-left W x H are the scene
scene pixel (sx,sy)      -> CSS point floor((sx+0.5)*r/Z), floor((sy+0.5)*r/Z)      (WHOLE CSS px, see c)
scroll N scene px        -> wheel deltaY = N*r/Z CSS px
```

`computeView({scene, base, zoom, screen})` returns all of it (`layout`, `deviceScaleFactor`, `override` = the CDP params, `cssPerScenePx`,
`device`, `crop`, `clip`, `clamped`, `key`); `sceneToCss`, `scrollSceneToCss`, `nextZoom`, `snapZoom`, `sceneForDivisor`, `sameView`,
`ZOOM_LEVELS` are the rest of the module.

### Rounding rules (all verified against Chromium, see `server/test/view.test.js` and `tools/viewproto/probe4.mjs`)

1. **Layout = ceil**, with a relative 1e-9 guard against float noise (so `960/0.8` stays 1200). The layout is never smaller than
   BW/Z, so the scene is always fully covered; it is at most 1 CSS px larger. CDP wants integer width/height, so 672/5 = 134.4 cannot be
   expressed: 135 is used and the extra 0.6 CSS px are cut off (below).
2. **Chromium paints `round(fround(layout * fround(d)))` device px** (single precision, round half up; 206/206 combinations, double
   precision and ceil/floor each fail 10-35 %). `deviceExtent()` implements it. `computeView` bumps the layout by one if that came out below the scene.
3. **Exact scene size**: if `device == scene` nothing is needed (that is the case for every preset zoom except 90, 110(w), 125(h), 175(w), 250(h),
   500(h) with 960x672). Otherwise `Page.captureScreenshot` gets `clip {x:0,y:0,width:W/d,height:H/d,scale:1}`: Chromium then returns exactly
   W x H (measured: 192x135 @5 with clip 192x134.4 -> 960x672). Crop in Node (top-left W x H) when no clip is possible (screencast).
4. **Clicks use whole CSS pixels** (rule c below). **Wheel is not rounded.**
5. Limits (`VIEW_LIMITS`): zoom 0.25..5; scene 16..9999 per side (codec limit 9999; the session still clamps to 160x120..1920x1080);
   layout >= 64x48 and <= 8192 per side; d in 0.05..8; r in 0.25..16. When a limit bites, **zoom is adjusted** (the upper bound wins) and
   `clamped` says so; the scene is never changed by zoom limits. Garbage zoom (NaN, <= 0, strings) means 1; garbage scene throws `RangeError`.
6. `nextZoom(z, +1|-1|'in'|'out')` returns the next Chrome preset strictly above/below (1e-4 tolerance), stays at 25 %/500 %.

## Findings

### 1. How a CDP override coexists with Playwright's own viewport (the part that surprised me)

Measured with `probe1-3.mjs`, patchright 1.66 / Chromium 160:

* Playwright's context `viewport` and `page.setViewportSize` are themselves `Emulation.setDeviceMetricsOverride` calls on Playwright's own CDP
  session (plus `Browser.setWindowBounds`). Our `context.newCDPSession(page)` is a second session. Chromium keeps one emulation state per
  page but **each session also keeps its own copy**:
  * the renderer uses whatever was sent last... except that **once our override exists, `page.setViewportSize` stops changing the layout**
    (`innerWidth` stays) in 4 of 5 attempts, and in one case (`override 500x400@1`, then pw 700x450) the layout WAS changed while the
    screenshot kept the other size. So two writers = undefined behaviour. Pick one authority.
  * **A screenshot is sized by the CALLING session's own deviceScaleFactor** (the layout viewport comes from the page state). A
    `page.screenshot()` (Playwright's session, DSF 1) after our override at d=2 returns the layout size (520x410) instead of device size (1040x820).
    So the existing `page.screenshot` fallback in `#captureShot` returns a wrong-size picture as soon as d != 1 and must be changed (below).
  * after `Emulation.clearDeviceMetricsOverride` the viewport falls back to the window (968x670), not to Playwright's last override.
  * **detaching a session that set an override clears the override for everybody** until the next navigation re-applies a session's own copy
    (reload / goto kept ours, never Playwright's, in the runs). `#restartScreencast` detaches a dead `#sc`: harmless as long as that session never
    sent an override (it must not), but any code that detaches `#cdp` must re-apply the view.
* **An override without `screenWidth/screenHeight` resets `window.screen` to 800x600** (Playwright's default), although the context was created
  with the stealth profile's screen (`screen 1920x1080` -> `800x600`). That is a fingerprint break. `computeView({screen})` puts the screen in
  `override`; sending it keeps `screen.width/height/availWidth` at the identity's values at every zoom.

Decision: **our `#cdp` session is the single authority**. Order inside one apply: `page.setViewportSize(layout)` first (only to keep
Playwright's bookkeeping, window bounds and `page.viewportSize()` equal to the layout), then `Emulation.setDeviceMetricsOverride(view.override)` on `#cdp`,
last. Never call `setViewportSize` after it from anywhere else. Cost: apply = 33 ms median with, 34 ms without `setViewportSize` (no reason to drop it).
Screenshots are taken on `#cdp` (the session holding the override) with the clip from the view.

### a. Text quality: Chrome rendering at d = 1/r versus r=1 rendered and downscaled in Node

Pages: news.ycombinator.com, en.wikipedia.org/wiki/Typography (live, 2026-12-16), a local 9-11 px text fixture. Medians of 3 repeats for time; metrics from the last
repeat. `native` = Chrome at deviceScaleFactor 1/r (same 960x672 layout); `box` = full-res screenshot averaged over r x r blocks (exact box filter, JS);
`lanczos3` = sharp. MAD = mean absolute difference per channel (0..255). Gradient = mean |dx|+|dy| of luma (higher = crisper).
Raw data: `tools/viewproto/out/quality-results.json`; crops (native | box | lanczos3, 3x nearest-neighbour, magenta separators): `out/crop-<page>-r<r>.png`.

| page, r | MAD native-box | MAD native-lanczos | gradient native / box / lanczos / (full r=1) | runs native / box / lanczos / (full) | codec digits k native / box / lanczos | colours native / box / lanczos |
|---|---|---|---|---|---|---|
| hn, 2 | 3.7 | 4.3 | 15.5 / 17.3 / 17.7 / (15.3) | 27.6k / 29.0k / 55.8k / (84.5k) | 385 / 495 / 994 | 3.2k / 8.6k / 19.0k |
| hn, 4 | 3.9 | 4.5 | 15.4 / 16.1 / 16.7 | 7.9k / 9.8k / 17.3k | 135 / 200 / 307 | 2.3k / 4.8k / 5.9k |
| wiki, 2 | 5.3 | 6.0 | 27.4 / 27.4 / 27.3 / (22.1) | 41.5k / 40.1k / 66.0k / (118k) | 596 / 657 / 1159 | 5.8k / 10.3k / 21.6k |
| wiki, 4 | 6.6 | 6.8 | 20.7 / 24.2 / 22.9 | 11.6k / 13.2k / 21.1k | 203 / 269 / 398 | 3.7k / 6.5k / 8.5k |
| small fixture, 2 | 4.0 | 4.0 | 15.2 / 17.2 / 15.9 / (16.2) | 23.0k / 25.5k / 43.4k / (76.7k) | 302 / 383 / 660 | 1.6k / 4.5k / 8.2k |
| small fixture, 4 | 5.1 | 5.1 | 17.5 / 16.6 / 16.5 | 9.2k / 8.6k / 13.2k | 128 / 155 / 226 | 1.1k / 3.0k / 4.0k |

Time per picture (capture + PNG decode; downscale on top for the Node variants), ms, medians of 3:

| page, r=2 | native capture+decode | full capture+decode | + box (JS, unoptimised) | + lanczos3 (sharp) |
|---|---|---|---|---|
| hn | 45 | 54 | +20 | +6 |
| wiki | 50 | 61 | +18 | +7 |
| small | 51 | 52 | +22 | +8 |

Verdict. The two are visually near-identical at r=2 (MAD 1.5-2.5 % of full scale). By eye, the native picture has slightly heavier, more
"snapped" glyphs with uneven letter spacing, the box picture has truer proportions and is a touch lighter; gradient says box is 0-13 % crisper on small text
(native is softer on hn, equal on wiki r=2). lanczos3 rings (halos), which shows as 2x more runs and 2-5x more colours: it is clearly the worst for this codec
and should not be used. **Native (Chrome at d = 1/r) is the better choice for the pipeline**: capture+decode 2-18 % faster and 30-45 % cheaper once the Node downscale is added, 9-22 % fewer codec digits and
1.8-2.9x fewer colour groups than box (anti-aliasing at half scale produces fewer distinct greys; run counts are about equal, +-10 %), and 2.8-3.3x fewer runs than the full-resolution picture, which is the point of
Small. Text legibility is a wash. Box-downscaling is only preferable for (i) the screencast mode (see d), (ii) pages that must keep `devicePixelRatio` = 1
(at native r=2 the page sees `devicePixelRatio` 0.5: canvas/WebGL content that sizes itself by dpr renders at half resolution, and 0.5 is an unusual value for a fingerprint).
Caveat: 3 repeats, one capture per repeat, live pages change between runs only by clock text.

### b. Zoom correctness (r=1; `tools/viewproto/run-bcd.mjs b`, test "layout viewport is BASE / Z ...")

| Z | layout (innerWidth x innerHeight) | devicePixelRatio | `min-width` breakpoints (300..1500 step 100) true up to | `min-resolution: 2dppx` |
|---|---|---|---|---|
| 0.5 | 1920 x 1344 | 0.5 | all (1500) | false |
| 1 | 960 x 672 | 1 | 900 | false |
| 1.5 | 640 x 448 | 1.5 | 600 | false |
| 2 | 480 x 336 | 2 | 400 | true |

Also verified for r=2 (test): same `innerWidth/Height` and breakpoints as r=1, `devicePixelRatio` = Z/r, `rulerCssW` (a 100 px box) 100 at every Z, font-size 16 px at every Z,
`visualViewport` width/height = layout size, `scale` 1, `document.documentElement.clientWidth` = layout.
Versus real Chrome zoom (cannot be driven headless; this is from Chrome's documented behaviour, not measured here):
equivalent: `innerWidth/innerHeight` = window/Z, `clientWidth`, `devicePixelRatio` = native*Z (float32 values like 1.100000023841858 are identical), width and resolution media queries,
reflow and responsive breakpoints, CSS px sizes, `visualViewport.scale` = 1 (zoom is not pinch zoom), `resize` event. NOT equivalent:
`outerWidth/Height` (here they follow the override: 1928/968/648/500 for innerWidth 1920/960/640/480; real Chrome leaves them alone), `screen.*` and
`(min-device-width)` queries (constant identity screen here; unverified what a real Chrome reports at zoom), per-origin zoom persistence, Ctrl+wheel/Ctrl+/- are not forwarded
(a zoom control must be a project button), no zoom indicator, text autosizing is off in both. CSS `zoom` on `<html>` is NOT an alternative: media queries do not change.

### c. Click mapping and scrolling

Fixture `/grid-60-40`: 2400 buttons of 20x20 CSS px, each a unique colour (index in RGB) so the picture itself says which element is
visible at scene pixel (sx,sy); the click is sent, `click` events record which element received it (`tools/viewproto/run-bcd.mjs c`).

* Rule A, the geometric centre `((sx+0.5)*r/Z)`: 952 / 1022 correct. Rule B, `sx*r/Z`: 995 / 1022. **Chromium quantises the hit-test point of a
  CDP mouse event to whole CSS px, rounding UP: at every zoom x in (19, 20] hits the element at 20, x = 19 hits 19** (`probe6/7.mjs`; `elementFromPoint(19.5)`
  also says the element at 20; the DOM event's `clientX` is the floor, so it looks right and is not). A fractional click therefore lands in the neighbour about once in five
  at 100 % (this is also why the old code, integers only, never saw it).
* **Rule: send the whole CSS px that contains the pixel centre, `floor((sx+0.5)*r/Z)` (clamped into the layout)**: 1022 / 1022, and 1080 / 1080 on the
  full matrix r in {1, 1.5, 2, 4} x Z in {0.25, 0.5, 0.9, 1, 1.1, 1.5, 1.75, 2, 3, 5} plus odd scenes 481x337, 333x211, 641x449 at Z in {0.9, 1.1, 1.75, 2.5, 5}
  (40 samples per combination were skipped when the picture pixel was an anti-aliased blend and the target is ambiguous; e.g. 40 of 1120). Same rule for the pointer
  position of `s` (move before wheel). Consequence: at zoom > 1 several scene pixels map to one CSS px (d scene px per CSS px) and elements whose edges are not on
  whole CSS px cannot be hit with sub-CSS-px precision.
* **Wheel**: `deltaY` is in CSS px at every zoom (`wheel(100)` scrolled 100 CSS px at Z = 0.5, 1, 2, 5, i.e. 50 / 100 / 200 / 500 on-screen px). The rule for "scroll by a fixed
  on-screen distance D scene px" is `D * r / Z` CSS px; measured result 100 scene px for 100 requested in all six combinations tried (Z 0.5/1/2/5, r 1/2). `scrollSceneToCss`.
  The project sends `dy` in scene px, so the server must convert; with the current server (no conversion) Small scrolls half as far on screen as Full only because
  the page is shown at 2x.

### d. resize() interaction, rapid switching

* Same-size zoom changes cannot be caught by the existing "screenshot size != requested size -> discard" rule (docs/latency-findings.md): Full at 100 % and Full at 200 % are
  both 960x672. The picture can be the right size and the wrong zoom, and since a resize changes no DOM nothing triggers another capture. Needed: a **view generation
  counter** bumped synchronously at the start of every apply, checked after the CDP reply and after the decode (`ViewController.screenshotOnce` throws `StaleCapture`), plus the
  existing exact-size check (which still catches the d-dependent size errors). The latest request wins and requests that arrive while one is applying are coalesced.
* After the override, `apply` waits until the page reports the new `innerWidth/Height` and `devicePixelRatio` and has painted two frames (about 33 ms median).
  An experiment WITHOUT that wait (override then screenshot at once on the same session, 60 switches) was never stale (CDP ordering holds), so on this host
  the wait is insurance for the compositor/other-session cases, not a measured necessity.
* Rapid sequences (`rapid()` in `checks.mjs`, content check = a 100x50 CSS px marker must measure 100d x 50d device px): 40 requests awaited -> 41 screenshots, 0 bad; 40 fire-and-forget
  with a screenshot every other call -> 23 screenshots, 0 bad, 31 applies, 17 coalesced, 0 stale retries. Test: 30-request runs of both kinds. All r in {1, 1.5, 2, 3, 4} x all 17 zoom levels (+1.05, 3.3) give exactly the scene size (also 481x337, 333x211, 641x449).
* **Screencast mode** (`Page.startScreencast`, another agent's work in `session.js`): measured with `probe4.mjs`/`probe8.mjs` that frames are sized
  in **layout CSS px, not device px**, scaled down to fit maxWidth/maxHeight: override 873x611@1.1 (device 960x672) gave 873x611 frames; 1920x1344@0.5 gave 1543x1080 (fit
  into 1920x1080); the same with the override on the screencast session itself. So with r != 1 or Z != 1 the frames neither have the scene size nor the extra detail of
  Z > 1 (a 200 % zoom would be an upscaled 480x336). The current size check in `#onFrame` would drop every frame. What is needed: either (1) screencast only while the
  view is identity (r = 1, Z = 1) and poll with `captureScreenshot` otherwise (simplest, safe), or (2) start the screencast with `maxWidth/maxHeight` = scene and verify
  exactness (NOT measured), accepting that zoom > 1 gains no resolution. Also restart the screencast on every view change (its frame size is fixed at start) and keep the override off the `#sc` session.

## session.js patch outline (for the parent to integrate; I did not touch the file)

1. `import { computeView, sceneToCss, scrollSceneToCss } from './view.js';` New fields `#view`, `#viewGen = 0`, `#base`, `#zoom = 1`, `#screen`
   (= `identity.screen` / `profile.screen`, keep `{W,H}`), `#applying`, `#target`.
2. `start()`: after `newPage`, `this.#cdp ??= await this.#context.newCDPSession(page)`; `#base = {W,H}`; first view = `computeView({scene:{W,H}, base, zoom:1, screen})` applied with `#applyView`
   (idempotent at start, it also puts the screen into the override so later switches never fall back to 800x600).
3. `async setView({W, H, base, zoom})` (new; `resize(W,H)` becomes `setView({W,H,base:this.#base,zoom:this.#zoom})`, and `#base` follows the largest scene asked for, i.e. the `h` size):
   `const v = computeView({scene:{W,H}, base:base ?? this.#base, zoom: zoom ?? this.#zoom, screen:this.#screen}); this.#latest = null; this.#viewGen++; this.W = v.scene.W; this.H = v.scene.H; this.#view = v;`
   then run the coalescing `#applyView` from `tools/viewproto/view-controller.mjs` (`_run`/`_settle`): `page.setViewportSize({width:v.layout.W,height:v.layout.H})`,
   `#cdp.send('Emulation.setDeviceMetricsOverride', v.override)`, wait for `innerWidth/innerHeight/devicePixelRatio` (`isolatedContext` is fine for those) + 2 rAF, `#markDirty()`.
   Return `v` (`v.zoom`, `v.clamped` tell the caller what happened, `v.layout` for status).
4. `#captureShot()`: `Page.captureScreenshot` with `...(v.clip ? {clip: v.clip} : {})`; `const gen = this.#viewGen` before, after the reply AND after `decodePng`, `if (gen !== this.#viewGen) throw stale` (callers retry);
   keep the exact-size check (`decoded.W/H` vs `this.W/H`). **Fallback `page.screenshot` must change**: it is sized by Playwright's session (DSF 1) and yields the layout size
   when d != 1; use `page.screenshot({scale:'css'})` and `sharp(png).resize(v.scene.W, v.scene.H, {fit:'fill'})` there (a degraded picture beats a frozen session), or simply retry the CDP call once.
5. `click(x,y)` / `scroll(x,y,dy)`: scene coordinates in, `sceneToCss(x,y,this.#view)` (integers) for `page.mouse.click/move`, `scrollSceneToCss(dy,this.#view)` for the wheel
   (then `clamp(.., ±LIMITS.maxWheel)` in CSS px). The existing `clamp(toInt(x), 0, this.W-1)` is replaced by the clamping inside `sceneToCss`.
6. Anywhere `#cdp` is detached/recreated, call `#applyView(this.#view)` again. Never call `page.setViewportSize` except inside `#applyView`.
7. Screencast: see d (identity only, restart on view change).
8. `live.js` side (not mine): a new upstream event for zoom (e.g. `z,<percent>`), `x,W,H` keeps meaning "scene size" and the server passes the Full size as `base`; `nextZoom` gives the steps; the
   reply to a zoom change must force a full frame like `x` does (the size stays the same, so the "size unchanged and a full frame is queued" echo test needs the zoom in its key: `view.key`).

## Risks and open points

* Hit-testing quantisation (c) limits click precision at high zoom to 1 CSS px; fine for links/buttons.
* d = 0.5 is visible to pages (`devicePixelRatio` 0.5). Pages that size canvases by dpr (games) render at half the pixels, which is what Small wants anyway; a page that refuses to
  run at dpr < 1 would need the Node-downscale variant (`sharp.resize` kernel `mitchell`/box, never lanczos).
* Large layouts at low zoom (25 % = 3840x2688 CSS px) cost layout time on heavy pages; not measured beyond the fixtures (the whole click matrix incl. Z = 0.25 ran at ~15-20 ms per click+capture).
* `outerWidth/outerHeight` and `screen` differ from a real zoomed Chrome (b).
* The preset layout is `ceil`; real Chrome may floor (`innerWidth` 872 vs 873 at 110 %): at most 1 CSS px, unverified against a real Chrome.
* Not tested: `Page.startScreencast` with maxWidth/maxHeight equal to the scene; a headed Chrome; mobile emulation (`mobile:false` throughout).
* Machine load was ~10 while measuring (two other agents): absolute ms are inflated, ratios between variants are the useful part.
