# Mobile: the browser project on a phone or tablet

Desk research (sources and verbatim excerpts in `tools/research/mobile/sources.md`); no real
device was tested, so the performance numbers are estimates. Existing docs it builds on:
`docs/protocol.md`, `docs/project-ui.md`, `docs/bench.md`.

## Verdict up front

It works today, badly. Taps and drags already work because TurboWarp maps touch to the mouse
blocks. What breaks the experience on a phone: (1) no scroll gesture — one-finger drag is a
page mouse drag and touch has no wheel; (2) the chrome bar is unusably small; (3) on iOS,
backgrounding the browser kills the WebSocket and our project never re-hellos, so the screen
goes dead forever; (4) typing (`ask`) is best-effort on iOS.

## 1. Touch input works through the mouse blocks

TurboWarp's stage (`scratch-gui/src/containers/stage.jsx`) binds `touchstart` to the same
handler as `mousedown` and `touchmove`/`touchend` to the same handlers as
`mousemove`/`mouseup`, posting the usual `mouse` io data (`isDown`, x, y) to the VM. So:

- `mouse down?` is true while a finger is down; `mouse x` / `mouse y` follow the finger while
  dragging. Our `mouse_poll` loop (`docs/project-ui.md`) needs no change: `d`/`m`/`u` events
  are produced by touch exactly as by a mouse.
- Click hats fire on touch, with the same x = 0 edge case as the mouse.
- The `touchmove` listener is on `document` with coordinates relative to the canvas, so a drag
  keeps reporting outside the stage — same as our current clamped drags.
- `touchstart` calls `e.preventDefault()` (no page scroll-dragging) and blurs the active
  element — touching the stage closes the on-screen keyboard if an `ask` is open.
- Hover never happens: no `m` without a button on touch. Pages that need hover degrade.
- No wheel events exist on touch. Our `^`/`v` buttons still scroll, but there is no gesture.

Multi-touch is invisible to a project: the gui always reports `touches[0]`, and lifting the
first finger sends mouse-up even with a second finger still down. Two-finger gestures (pinch,
two-finger scroll) are therefore NOT implementable with standard blocks (section 5).

Long-press does nothing harmful: no context menu on the canvas, and the gui's 400 ms press
timer only matters for draggable sprites (we have none).

## 2. Keyboard and `ask`

Key hats (`k` events, arrow-key scroll shortcuts) need real key events: on a touch-only
device none ever fire. The on-screen keyboard does not produce VM key events.

`ask` mostly works: TurboWarp renders the answer box into the canvas on mobile specifically so
the keyboard can open (scratch-render PR #76, v35, 2023). But it is still buggy
(TurboWarp/scratch-gui#5282, open): iOS Safari sometimes needs the box tapped (twice);
iOS Chrome may never show a keyboard. Treat mobile typing as best-effort and keep the `Type`
button (tapping the answer box is the user's recovery path).

## 3. Cloud variables and the backgrounding bug

Cloud variables are plain WebSockets and work in mobile Safari and Android Chrome. A
non-logged-in browser gets a random `playerNNNNNN` username per page load (confirmed in both
the provider and the cloud-server config); we never use it. The cloud-server's 1 MB
`maxPayload` matches our 1,000,000-digit payloads (docs.turbowarp.org mentions a 100,000-char
limit I could not find in either source; verify against the real server once — not
mobile-specific).

The real problem is iOS lifecycle. Backgrounding Safari or locking the phone pauses the page
and drops the WebSocket (a clean close, sometimes a zombie). TurboWarp auto-reconnects
(`onclose` -> randomized backoff) — but the fresh connection is a NEW server session, and:

- Our project only re-sends `h` every ~3 s **until the first frame arrives** (`got_frame = 1`
  stops it). After a reconnect it never re-hellos, so the new session never learns W/H/K and
  never starts a browser: the screen is dead until the user clicks the green flag (or reloads).
- The same trap fires on any server restart or session idle-out.

**Fix (project-side, small):** re-send `h` forever, e.g. every ~10 s (the protocol already
declares `h` idempotent: a repeated identical `h` while a frame is outstanding is ignored).
After a reconnect the server then restarts at `seq = 0`/1, the project's "seq going back"
rule (protocol.md rule 5) resets, and the full frame clears the picture. One `forever`-loop
timer; no server change.

## 4. Performance: an estimate, not a measurement

Reference points (`docs/bench.md`): the user's desktop GPU does 27.9M pen strokes/s; the
headless SwiftShader box does ~10k/s. A mid-range phone sits between, closer to the low end:
phone GPUs are roughly 1/10 to 1/50 of a desktop discrete GPU, and the Scratch compiler and
decoder run on a CPU 3-6x slower. **Estimate: ~0.3-3M strokes/s**, so a busy-page redraw
(80,000 runs) costs ~30-250 ms of phone time per frame. Since frames are diffs and the server
pipelines up to K-1 frames, everyday browsing should still feel like the server pipeline's
latency; a full redraw of a very busy page may take a visible fraction of a second. A real
number needs one run of `player/bench.html` on a phone — worth doing before promising anything.

Other mobile realities: rAF throttling and socket death in background tabs (section 3),
thermal throttling on long sessions, battery drain while streaming. WebGL itself is fine
(iOS 15+, Android Chrome); high-quality pen stays off as we already require.

## 5. Stage size, the chrome bar, and a phone layout

The player scales the 960x720 stage to fit. On a ~6-inch phone (390 CSS px wide portrait),
scale is ~0.4: the 48-unit bar is ~19 px tall and the 32-unit buttons ~13 px — far below the
~44 px touch minimum; even landscape (~0.54) gives ~17 px buttons. Unusable as-is.

The project CANNOT detect this itself: no reporter exposes viewport size, device pixel ratio,
touch capability, or `is turbowarp?`-plus-anything useful. So mobile must be **manual**: a
phone-mode toggle in the bar (or a long-press on the bar), which:

1. **Doubles the bar**: BAR 48 -> ~112, buttons 32 -> 56+, so at scale 0.4 a button is ~22 px
   (still smallish — consider 64, i.e. ~26 px, and maybe hiding zoom `-`/`+` behind a menu).
   The new BAR changes page geometry (`H = (STAGE_H - BAR) / k`), so the toggle re-sends `h`;
   the protocol already handles a resize/hello cleanly. Draw and hit-testing both read the
   same `btn_x`/`btn_w` lists, so this is data, not a rewrite.
2. **Enables a scroll gesture** (below).
3. Defaults the session to Small (k = 2): the page area renders 2x bigger on the small
   screen, and the 480x336 viewport makes most sites use their mobile layout. (With Zoom as
   the independent control it stays a resolution switch, per `docs/ux-plan.md`.)

Fullscreen helps on Android only (Element.requestFullscreen exists there; iPhone Safari has
none — the practical iPhone workaround is add-to-home-screen). Recommend documenting
"rotate landscape + fullscreen" for Android.

### Scroll gesture vs page drags

Touch drag currently IS a mouse drag to the page (selection, sliders). Proposals:

- **Chosen: scroll-mode toggle.** While on, the project maps one-finger drag delta (scene px)
  to `s,x,y,dy` events instead of `d`/`m`/`u`; optional flick = a large `dy` on release. Zero
  server change (`s` exists), the project keeps the mode flag, and the conflict is explicit:
  drag default, scroll one tap away. Phone mode can put a big "Scroll" toggle where `^`/`v`
  were.
- Scroll strip (a fixed edge zone of the page always scrolls): no mode, but wastes page width
  and only makes sense in phone mode.
- Two-finger = scroll: impossible from the project (gui reports `touches[0]` only); would
  need a TurboWarp extension or a gui patch — rejected.

## 6. Top 3 changes for mobile support

1. **Keep-alive hello**: re-send `h` every ~10 s forever (fixes the permanent dead screen
   after iOS backgrounding, server restart or session idle-out).
2. **Phone-mode toggle**: double-height bar with big buttons + scroll-mode drag (`s` events),
   and Small (k = 2) as the phone default.
3. **Measure on real hardware**: run `player/bench.html` on a mid-range phone once; if the
   stroke rate lands under ~1M/s, add stroke-count reductions (the "only matter for much
   weaker devices" ones from `docs/bench.md`).

Impossible on mobile (standard blocks): key hats without a hardware keyboard, hover, any
multi-touch gesture, true fullscreen on iPhone, and reliable `ask` typing on iOS Chrome.
