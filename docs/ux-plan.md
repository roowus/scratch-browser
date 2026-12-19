# User-experience improvements (user feedback, 2026-12-16)

Queued until the two pipeline agents (ring-buffer frames in live.js/main.gs, screencast+compression in session.js/cloud.js) finish,
because these touch the same files. The parser half (`m` event) is already in `server/src/events.js`.

## 1. Loading indicator
Real browsers show that something is happening. Today the only sign is the status text ("loading https://...").
- Project: a thin bar under the chrome bar, drawn with the pen: an indeterminate moving segment (redrawn at ~10 fps, a few strokes)
  while the status starts with "loading", cleared when it ends. Also dim/animate the URL field text, e.g. "loading..." with dots.
- Server: BrowserSession already emits 'status' with `loading <url>...`; add an explicit signal (status prefix or a tiny extra
  field) and, if cheap, a rough determinate progress from CDP network events (finished/total requests) so the bar can fill.
- The bar must not trigger page re-captures (it lives in the chrome area, not the page area).

## 2. Hover (mouse move)
Hover styles, menus and tooltips never fire because the server only ever gets clicks.
- Protocol: new upstream event `m,x,y` (scene px, page area only). Parser + tests: done (server/src/events.js).
- Project: while the mouse is over the page area and its position changed by >= 3 px, send `m` at most every ~80 ms (only the
  last position matters; the rolling event list already coalesces). Do not send while a big frame is drawing.
- Server: `BrowserSession.mouseMove(x, y)` (page.mouse.move) and, IMPORTANT, mark the page dirty afterwards: hover effects usually
  change CSS only, not the DOM, so the mutation counter that drives change detection does not see them (screencast mode would).
- Limits: Scratch cannot change the mouse cursor shape, so pointer/text cursors will not show. Possible later: a small marker.

## 3. Small / Full toggle is ambiguous
The single button says "Small" or "Full": is that the current state or what a click does?
- Replace it with a two-segment switch `[ Small | Full ]` where the ACTIVE segment is filled and the other is outlined, so the
  state is visible at a glance, and clicking the inactive segment switches. Keep the hit area generous.
- Add the same state cue to the status/tooltip text. Tests: e2e checks the drawn state for both modes and that clicking the active
  segment does nothing (no needless full repaint).

## 4. Small = same layout, lower resolution (not a zoom); Zoom like Chrome (user request)
Today "Small" resizes the server's browser window to 480x336 so the page lays out for a phone and the project draws it 2x: that is a
ZOOM of a mobile layout. Wanted: SMALL keeps the 960x672 layout and captures it at 480x336 (project draws 2x: softer, same page, far
fewer strokes), and a separate Chrome-style ZOOM (layout viewport = base / Z, text reflows, breakpoints change).
Model (verified by the prototype agent, docs/view-model.md when it lands): scene W,H = what the screenshot must be; base BW,BH = Full
scene size; r = BW / W; CDP Emulation.setDeviceMetricsOverride width=BW/Z, height=BH/Z, deviceScaleFactor=Z/r; click scene px (sx,sy)
-> CSS px (sx*r/Z, sy*r/Z). Project: zoom buttons (-, level, +, reset) in the chrome bar and a `z,<percent>` upstream event; the
`x,W,H` event keeps meaning "scene size" so the project's Small/Full code does not change, only the server's interpretation.

## 5. Click and drag (user report)
The project only sends `c,x,y` (a finished click), so nothing that needs the button held can work: text selection, sliders,
scrollbars, drag and drop, canvas apps and games.
- Events: `d,x,y` (button down), `m,x,y` (moved; already in the parser, shared with hover), `u,x,y` (button up). Parser + tests done.
- Project: poll `mouse_down()` every frame in the main loop (edge-detect press and release); send `d` on press, `m` while held and
  moved >= 2 px (rate limited ~every 60 ms, only the last position matters), `u` on release. A short click with no movement may
  still be sent as `c` to keep the old path, but then `d` must not also be sent: decide one path (prefer d/u for everything).
  The click on the chrome bar is handled by the project itself and never sent.
- Server: `session.mouseDown/mouseMove/mouseUp`. Safety: a `d` while a button is already down releases first; auto-release after
  ~5 s without events (a lost `u` must never leave the button stuck); `mouse.move(..., {steps})` to interpolate long jumps so page
  drag handlers see continuous motion; two `d` within ~400 ms and ~4 px => clickCount 2 so real double clicks work. Mark the page dirty
  after each (hover/drag effects often change CSS only, not the DOM).
- Upstream throttle: TurboWarp writes ~every 50 ms, intermediate values are dropped, but the rolling event list keeps the last 8
  events, so a drag of ~15-20 position updates per second is the ceiling: fine for selection and sliders, coarse for fast gestures.
