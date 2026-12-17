# Wire protocol v1

Single source of truth for the Scratch project (`scratch/browser`) and the server (`server/`).
If you change something here, change both sides and the tests.

Transport: the Scratch/TurboWarp cloud-variable WebSocket protocol (see `server/src/cloud.js`). Every cloud variable
value we send is a **string**. The server has one private session per connection.

## Cloud variables (declared in `stage.gs`)

| Variable | Direction | Content |
|---|---|---|
| `☁ f0`, `☁ f1`, `☁ f2` | server -> project | the K = 3 frame slots: frame `n` is written to `f<n mod 3>` (digits only, see "Frame payload") |
| `☁ seq` | server -> project | frame number, integer >= 1, increments by 1 per frame |
| `☁ ev` | project -> server | upstream event list (see "Upstream events") |
| `☁ evk` | project -> server | KEY events only (kd / ku), same format as `ev` (see "Key input") |
| `☁ st` | server -> project | status text for the UI (page title / URL / "loading...") |

A slot variable and `☁ seq` are always sent in the SAME WebSocket frame, the slot FIRST and `☁ seq` LAST (`CloudConnection.send` does this).
The client applies all updates of one WebSocket frame in a single task, so the project never sees a new `seq` with an old slot.
The project polls `seq` in a `forever` loop and draws when it changes. Six cloud variables are used (`f0 f1 f2 seq ev st`); Scratch allows 10,
so the ring could grow to K = 7.

## Ring buffer: up to K-1 frames in flight (K = 3)

Why: a project only sees the variables' CURRENT values when it polls, and TurboWarp sends at most one upstream write per ~50 ms and drops
the ones in between, so with a single slot and a single frame in flight the whole loop (server capture -> write -> draw -> ack ->
next capture) is serialised on an ack round trip. Slots let the server write the next frame before the previous one was acked, without
ever overwriting one the project has not read yet. Lossless by construction; measured and argued in `docs/perf.md` section 3 and `docs/pipeline.md`.

`K` is the number of slot variables the PROJECT has. It announces it in its hello (`h,1,W,H,K`, see below); a project that sends no
`K` (an older build) has K = 1 = only `f0`, and then everything below degenerates to the old "one frame in flight, slot f0".

1. **Write.** Frame `n` (n = 1, 2, 3, ..., counted per session, +1 per payload) is written to slot variable `f<n mod K>` together with `seq = n`,
   in ONE WebSocket frame, slot value first, `seq` last.
2. **Window.** Let `acked` be the highest cumulative ack received (`a,N` means "every frame up to N is drawn"; 0 after a hello). The server writes
   frame `m` only if `acked >= m - (K-1)`, i.e. **at most K-1 frames are unacked**. Writing `m` overwrites the slot of frame `m-K`, which is
   therefore always one the project has finished with (K-1 is one frame more conservative than strictly needed: `acked >= m-K` would
   already be safe). With K = 1 the window is 1: today's rule.
3. **Project.** When `seq != last`: `jump = seq - last`. If `1 <= jump <= K-1` it processes EVERY frame `last+1 .. seq`, in order, reading
   slot `i mod K` for frame `i` at the moment it draws it, and acks cumulatively (`a,<i>`; it may ack after every frame or after the batch,
   the event list coalesces a trailing ack so the newest replaces the older one).
4. **Resync.** If `jump > K-1` the frames in between are gone (a server that broke the window, a lost write) and a diff cannot be applied out of
   order: the project draws NOTHING, sets `last = seq`, acks `seq` (so the server does not wait for frames nobody will draw) and sends
   `x,W,H,last`. The server answers with a FULL frame (`flags` bit0), see `x` below.
5. **seq going back.** `seq < last` means the server counts from 0 again (it restarted, or this is a project restart whose `last` was taken
   from the old run): the project sets `last = 0` (and treats the picture as not yet received), then follows the rules above, so frames
   `1..` are drawn from the start. On a project restart a ring server writes `seq = 0` first (before frame 1).
6. **Ack timeout.** If the oldest unacked frame is not acked within `ackTimeoutMs` (30 s; any ack progress restarts the clock) the server
   gives up on everything in flight (`acked := seq`), drops what it had queued and sends a full frame (the project sees a jump and
   resyncs if it is more than K-1 behind, else it simply draws the stale diffs and then the full frame, which clears).
7. **Server pipelining.** While frames are in flight the server may capture and diff the next screenshot against what it LAST SENT (`sent`), and it
   does, as long as the window has room. A capture only starts when nothing is waiting to be written, so a slow project never causes a
   backlog: changes made while it is busy are folded into one diff. See `docs/pipeline.md`.
8. **Big diffs** split over several payloads simply occupy consecutive slots (each payload is one frame with its own seq).
9. **Resize** (`x` with a new size) does not forget frames in flight: the full frame at the new size is written, after them, as soon as the
   window has room (a resize used to be answered at once, overwriting an undrawn slot and causing a storm of resyncs).

NOTE goboscript deletes variables that are never READ, which silently drops write-only cloud variables.
Every cloud variable must be read somewhere in the project (a dummy read is fine). See `scratch/spike/main.gs`.

## Frame payload (`☁ f0`..`☁ f2`)

Digits only (`0-9`), no separators. All numbers are zero-padded decimal with fixed width.

```
frame  := header group*
header := ver(1) W(4) H(4) flags(1)                       = 10 digits
group  := rgb(8) h(4) n(5) rect{n}
rect   := x(4) y(4) w(4)                                  = 12 digits
```

- `ver` = `1`.
- `W`,`H` = scene size in scene pixels (the size of the picture the server rendered). Max 9999.
- `flags`: bit0 (value 1) = "clear first": project does `erase all` before drawing. bit2 (value 4) = "the SERVER chose
  this scene size" (stage-hint auto-adapt, see "Quality settings (v1.5)"): on a FULL frame only, the project adopts
  the size as its own requested size. bit1 (value 2) is reserved by the frame-group proposal (docs/high-motion.md).
  All other bits must be 0.
- `rgb` = 24-bit colour as a decimal integer, `0..16777215` (`R*65536 + G*256 + B`), 8 digits.
- A group draws `n` rectangles of height `h` (scene pixels) in colour `rgb`. v1 servers only emit `h = 1` (horizontal runs);
  the field exists so large flat areas can later be drawn with a thicker pen.
- `x`,`y` = top-left of the rect in scene pixels (origin top-left, y down). `w` = width in scene pixels, >= 1.
- `n` <= 99999. A server splits bigger groups into several groups with the same colour.
- Groups are drawn in order; rects within a group in order. Later draws overwrite earlier ones.
- The pen layer persists between frames, so a frame only needs to contain the pixels that CHANGED
  (the server diffs against what it last sent) unless `flags` bit0 is set.
- A payload must not exceed `MAX_PAYLOAD_DIGITS` (1,000,000). The server splits a bigger update into several
  consecutive frames (each is a complete, valid frame; each gets its own `seq`).
- Maximum draw order matters at run boundaries (pen end caps blend slightly into neighbours), so the server must keep
  the order: for a given frame, emit groups in the order produced by `encodeFrame` and do not reorder afterwards.

Decoding in Scratch is positional: after the 10-digit header, read `rgb(8) h(4) n(5)`, then `n` times `x(4) y(4) w(4)`.
The loop ends when the read position passes the length of the slot's payload.

## Coordinates and scale (project side)

The project maps scene pixels to pen units with the calibration from `docs/calibration.md`. For a run (`h = 1`) at scene
position `x`,`y`, width `w`, with `k` = stage units per scene pixel (`stage width / W`):

```
pen_y  = (page_top - (y + 0.5)) * k                # centre of the pixel row; page_top = STAGE_H/2 - BAR (see below)
left   = (x + 0.5) * k - STAGE_W/2                 # centre of the first pixel
right  = (x + w - 0.5 + 0.02) * k - STAGE_W/2      # centre of the last pixel + 0.02 scene px
pen size = (h - 0.016) * k                         # trimmed: never exactly 1 or 3 stage units (Scratch shifts those by 0.5)
```

No ox/oy offsets are needed. The project MUST have sprite fencing disabled (`no_sprite_fencing = true`), otherwise column 0 and the top row
are not drawn. One draw pass gives mean error 0.69/255 (max 3). `h > 1` groups are not calibrated (round pen ends leave the corners
uncovered), so servers must keep emitting `h = 1` until that is solved. Choose scene sizes so that `k` is a multiple of 0.25
(`k = 2/3` and `4/3` are measurably worse for reasons not understood). High-quality pen must be OFF: with it on, any window scale that is not an exact integer gives scan lines and old content burning through (measured: 10% of pixels off at 1.18x, `tools/live/burnin.mjs`). With the normal pen the pen layer is the stage's own pixel grid and the player scales the finished picture. `k = 1` and `k = 2` (small mode) are the supported scales.
Calibration values live as variables at the top of the project (`proc tunables` in `scratch/browser/main.gs`).

The project has a fixed-height **chrome bar** (`BAR` = 48 stage units) at the top of the stage for the URL field and buttons.
The server's scene (`W` x `H`) is the page area BELOW the bar, so the vertical mapping is
`page_top = STAGE_H/2 - BAR` above. At the default stage 960x720 and k=1 the scene is 960 x 672;
in small-screen mode (k=2) it is 480 x 336. Click coordinates sent upstream are scene pixels relative to the page area
(a click on the bar is handled by the project itself and never sent).

## Upstream events (`☁ ev`)

TurboWarp throttles outgoing cloud sends to roughly one per 50 ms and **drops intermediate values**. So the project never
sends "one event per write". It keeps a rolling list of its most recent events and writes the whole list every time:

```
ev    := ""  |  event ( "¦" event )*              (U+00A6 "broken bar" is the event separator)
event := id "," type ( "," arg )*
```

- `id` = increasing integer per session, starting at 1. The server remembers the highest id it processed and ignores
  events with `id <=` that. The project keeps the last 8 events (oldest dropped); a write is a snapshot of that list.
- The last argument of an event may contain any characters except `¦` (URLs, typed text). Splitting: first split on `¦`,
  then split each event on the first (type-count) commas only, so the final argument keeps its commas.
- Coordinates are scene pixels of the page area (project converts from stage units: `x = floor((mouse_x + STAGE_W/2) / k)`, `y = floor(((STAGE_H/2 - BAR) - mouse_y) / k)`). TurboWarp reports no click at stage x = 0 exactly; ignore that edge.
- Keys forwarded as `k`: a-z, 0-9, space, enter, backspace, escape, left/right arrow, home, end, delete. Up/down arrow and page up/down are turned into `s` (scroll) events by the project.

| type | args | meaning |
|---|---|---|
| `h` | `ver`,`W`,`H`,`K`,`zoom` | hello / (re)configure. First event after start. The project re-sends `h` every ~3 s until it has received a frame, and event ids restart at 1 when the green flag is clicked again, so the server must treat `h` as IDEMPOTENT: a repeated identical `h` while a frame is outstanding is ignored, and a new `h` after frames were already acked resets the event de-duplicator (`EventDeduper.reset()`), (re)sizes the viewport `W x H` and sends a full frame (`flags` bit0), numbering again from 1 (after `seq = 0` for a ring project). `ver` = 1. `K` = ring slots the project has (1..7; optional, missing = 1), see "Ring buffer" |
| `a` | `seq` | cumulative ack: every frame up to `seq` is drawn. The server keeps at most K-1 frames unacked (see "Ring buffer") |
| `n` | `url` | navigate to `url` (server normalises: adds `https://` if no scheme, or does a search for non-URL text) |
| `c` | `x`,`y` | click at scene pixel (x,y). LEGACY: the project now sends `d` + `u` instead; the server still accepts `c` (= `d` then `u` at once) |
| `d` | `x`,`y` | mouse button DOWN at scene pixel (x,y) of the page area (see "Mouse input") |
| `m` | `x`,`y` | mouse MOVED to scene pixel (x,y); hovers, and drags while a button is down |
| `u` | `x`,`y` | mouse button UP at scene pixel (x,y) |
| `z` | `percent` | page zoom, Chrome-style: 25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500 (see "View: resolution and zoom") |
| `v` | `mode` | video mode (v1.4): 0 = normal, 1 = video (JPEG + posterise, same scene size), 2 = video-low (half-res + posterise). Sent by the project when the user toggles. See "Video mode (v1.4)" |
| `q` | `colours`,`jpegQ` | quality settings (v1.5): the posterise palette size (8..256, see "Quality settings (v1.5)") and the JPEG capture quality (30..95). Sent by the settings menu; both arguments are clamped into range, never dropped. See "Quality settings (v1.5)" |
| `s` | `x`,`y`,`dy` | scroll wheel at (x,y), `dy` pixels (positive = down) |
| `k` | `key` | key PRESS (down+up at once); `key` is a Scratch key name (`a`, `enter`, `backspace`, `up arrow`, `space`, ...). Only used when a held key cannot express the press (see "Key input") |
| `kd` | `key` | key DOWN (held); games hold keys (Right + Space) |
| `ku` | `key` | key UP (release of a held key) |
| `t` | `text` | type this text into the focused element (from `ask`) |
| `b` | | back |
| `f` | | forward |
| `r` | | reload |
| `x` | `W`,`H`,`last` | resize the viewport (quality / full-screen change) OR resync after the project noticed a `seq` jump larger than K-1 or a wrong-size picture (it sends its current W,H); server sends a full frame. `last` (optional) = the highest seq the project has consumed: if the size is unchanged and a full frame is already queued, or was written with a seq `> last`, the request is an echo and is ignored (that frame is still on its way); a full frame with seq `<= last` was consumed or skipped and is sent again. Without `last` (older project) an echo is a full frame queued within the last 3 s |

Unknown event types are ignored (and logged). Malformed events must never crash the session.

## Mouse input (v1.2)

The project polls `mouse_down()` and the mouse position every frame (a hat like "when stage clicked" cannot see a drag), finds
the press and release edges and sends:
- `d,x,y` on press, `u,x,y` on release, and `m,x,y` whenever the position changed by >= 2 scene px since the last one sent (while
  over the page area; also with no button down, so pages see hover). Rate limit: at most one `m` per ~60 ms; only the LAST position
  matters (the rolling event list already coalesces). Do not send `m` while a big frame is being drawn.
- A press or release on the chrome bar is handled by the project itself and is never sent. A press that started on the page and
  moves out over the bar keeps being sent (clamped to y = 0) until release, so drags never lose their `u`.
- Server: `d` -> mouse down, `m` -> mouse move (with the button state implied by the last d/u), `u` -> mouse up. Interpolate long jumps
  with intermediate moves (`steps`) while a button is down so page drag handlers see continuous motion. Two `d` within ~400 ms and
  ~4 px of each other use clickCount 2 (real double click). Safety: a `d` while a button is already down releases first; a button held
  more than ~5 s without any `m`/`d`/`u` is released (a lost `u` must never leave it stuck); on resize, navigation or close, release.
  After every mouse event the server marks the page dirty (hover and drag effects often change CSS only, not the DOM).
- Coordinates are scene pixels of the page area; the server maps them to CSS px with `floor((s + 0.5) * r / Z)` (docs/view-model.md).

## View: resolution and zoom (v1.2)

Two independent controls, both implemented on the server with Emulation.setDeviceMetricsOverride (server/src/view.js,
docs/view-model.md):
- RESOLUTION (the project's Small/Full switch): the project asks for a scene size with `x,W,H`. Full = the size sent in `h`
  (the "base", 960x672 at k=1). Small = W,H = base / 2 (480x336) and the project draws it 2x. The page LAYOUT stays the base layout:
  Small is the same page at lower resolution, NOT a zoom (it used to resize the browser window to 480x336, giving a mobile layout).
- ZOOM: `z,<percent>`. The layout viewport becomes base / Z CSS px (text reflows, responsive breakpoints change, like Chrome's
  Ctrl+/Ctrl-) while the screenshot stays exactly the scene size. Zoom is NOT reset by `h`: it persists across reconnects (the server remembers it per project); the project re-announces it after `h` when it is not 100, and a project restart goes back to 100.
- Order and races: the server applies a view change atomically (see docs/view-model.md: generation counter, never trust a screenshot of
  the wrong size, a same-size zoom change must not be mistaken for a stale capture). Any change of resolution or zoom produces a full frame
  (flags bit0). Scroll deltas `s,x,y,dy` stay in scene px and are converted with scrollSceneToCss.
- Project UI: Small/Full is a two-segment switch with the ACTIVE size filled (clicking the active segment does nothing), and a zoom
  group `-` `<percent>` `+` (click the percent to reset to 100).

## Key input (v1.3)

A plain key press sends `kd,<key>` on the down edge and `ku,<key>` on the up edge, so a game can hold SEVERAL keys at once.
Key events travel in `☁ evk` (a separate rolling list of 8) so a burst of mouse/ack events in `ev` can never evict a `ku` and
leave a key stuck down; ids are one global sequence across `ev` and `evk`, and the server de-duplicates across both.
- `key` vocabulary = Scratch key names; SHIFT is tracked as its own key (`kd,shift`). The project polls `key_pressed()` for every
  tracked key each pass; the hats and the poll share the edge state so each press yields exactly one kd and one ku.
- Shift-held letter/symbol presses still send one `k,<produced character>` (the produced-character rule of v1.2), not kd/ku of the
  bare key; Ctrl-held presses are ignored; up arrow / down arrow / page up / page down remain SCROLL (`s`) only.
- Server: `kd` while already down is a no-op, `ku` releases only a held key, and ALL held keys are released on resize, navigation
  and session close (a lost `ku` must not stick). No hold timeout: long holds are the point. kd/ku run on the same queue as the
  mouse events (never behind a slow navigation).
- `k` remains valid (= down+up at once) for callers that do not track releases.

## Video mode (v1.4)

Heavy content (video, a 3D `<canvas>`, big scrolly pages) makes the lossless path produce ~500k pen strokes per frame
(the real player draws ~50k strokes/s, so a lossless video frame takes ~10 s). The stroke count, not the digit count, is
the binding constraint. Video mode is a lossy capture tier that targets strokes: measured and argued in
`docs/video-mode.md`. It changes NOTHING in the wire format — payloads are still digit frames (`ver` stays 1) — only how
the server produces them.

- `v,<mode>` (upstream) picks the tier:
  - **0 = normal**: today's lossless PNG path (identity transform).
  - **1 = video**: CDP JPEG q70 capture + posterise to 128 colours (4x8x4 levels) before diffing. The SAME scene size as
    normal; ~17k strokes / ~208k digits per frame (~3 updates/s), text still readable.
  - **2 = video-low**: half-resolution (base/2) JPEG q70 + posterise. ~12k strokes / ~150k digits (~4.3 updates/s);
    blurry text. This is the ONLY tier that changes the scene size, and it does so through the EXISTING `x` path: the
    project switches to the Small resolution (like the Small switch) and sends `x,480,336,last`; the server does NOT
    have a second scaling path.
- A mode change is a FULL-FRAME RESYNC (`flags` bit0): the receiver's canvas holds a picture made of the old mode's
  pixels, so the new mode's diff is only valid against a picture encoded the same way. The server drains the send queue
  and waits for the in-flight frames to be acked before capturing, so no pre-switch diff mixes with the post-switch
  picture. The cost is one full redraw (~0.5-3 s); switches are hysteresis-bounded (below) so a page cannot flap.
- The project UI is a **Video** toggle button (label shows the current mode: `Normal` / `Video` / `Low`; the pill is
  filled dark while a lossy tier is on). One tap cycles normal -> video -> video-low -> normal and sends `v,<mode>`.
- **Auto** (server option, off by default): switch video ON after 3 consecutive frames whose stroke count exceeds ~60k,
  OFF after 10 s of frames under ~10k strokes (hysteresis). The estimate is free (the run count of the diff just
  computed). A manual `v` disables auto for the session. When auto switches, the server sends the project a status hint
  with the `st` convention (see "Status"), so the user sees why the picture softened.
- The server remembers the mode per project; a project restart (a restarted `h`) resets it to normal (the project's
  onflag resets its toggle too).

## Quality settings (v1.5)

The user's feedback on video mode: the frame rate is good, the colour is bad. Both knobs of the lossy recipe are now
USER settings, chosen in the project's settings menu and carried to the server with ONE upstream event:

    q,<colours>,<jpegQ>

- `colours` = the FLAT posterise palette size, 8..256. The wire representation is this one flat count; the server maps
  it to per-channel power-of-two levels (the bit-mask posterise of server/src/qm.js) by snapping to the NEAREST entry
  of `QUALITY_PRESETS`: 8 = 2x2x2, 16 = 2x4x2, 32 = 2x8x2, 64 = 4x4x4, 128 = 4x8x4 (the v1.4 recipe), 256 = 4x8x8.
  Green always gets the most levels. (A per-channel-levels wire format was rejected: one flat count is what a menu
  shows, and 216 = 6x6x6 is not expressible by the bit-mask posterise.)
- `jpegQ` = the JPEG capture quality, 30..95. Defaults: 128 colours, q70 (exactly the v1.4 recipe).
- Both arguments are CLAMPED by the event parser (events.js), never dropped; `q,<colours>` (no quality) keeps the
  current jpegQ. A repeated identical `q` does nothing.
- Applying: the server stores the pair on the LiveSession (persisted per session: it survives a dead browser session
  and a project restart; a NEW connection starts at the defaults) and pushes it into the lossy tiers via
  setCaptureFormat + the frameTransform. In NORMAL mode (PNG, identity transform) the settings are stored but unused
  and NO resync is sent.
- A `q` change WHILE A LOSSY TIER IS ACTIVE costs ONE FULL REDRAW (like a `v` change): the canvas holds a picture
  posterised with the OLD levels, so the diff is only valid after a FLAG_CLEAR resync. The menu should send `q` once
  per adjustment, not continuously.
- The settings menu (project UI): the bar's **Set** button opens a panel over the page area with rows of
  "<label>  <value>  -  +": **Colours** (32 / 128 / 256), **Quality** (JPEG 40 / 70 / 85), **Detail** (Small / Full),
  **Zoom** (a readout only -- the zoom control stays in the bar and is NOT duplicated). The panel is drawn with the
  pen + bitmap font, ONLY when dirty (it never runs per render pass and cannot slow the loop); a drawn frame marks it
  dirty again so it repaints over the page. A press on the panel is a menu action and is never forwarded to the page.
  Closing (the red X, or Set again) asks for the page back with the standard `x` resync -- one full redraw, the same
  cost as opening it was: the panel was stamped over the pen layer with the pen. Escape is NOT intercepted (it is a
  page key).

- **DETAIL / stage resolution (v1.5).** The Detail row chooses the SCENE size the project requests live (the same `x`
  path as the bar's Small | Full switch, which remain as shortcuts): 960x672 (k = 1) and 480x336 (k = 2). Sizes
  between them were MEASURED AND REJECTED: k = 1.5 (640x448) leaves ~25% of stage pixels badly wrong (the trimmed
  pen cannot evenly cover a 1.5-unit scene grid; the same failure class as k = 4/3 and 2/3, docs/calibration.md), so
  only k = 1 and k = 2 ship. A TRUE resolution increase (more pixels than the k = 1 scene) is NOT a live setting: it
  needs a different BUILD with a bigger stage (e.g. 1280x960), which is one command --
  `node tools/e2e/sb3.mjs --stage=1280x960 out.sb3` (rewrites STAGE_W / STAGE_H / FULL_W and goboscript.toml; the bar
  layout keeps its 960-space pixel positions and must be re-laid-out by hand for a shipped variant). The e2e suite
  verifies a 1280x960 build draws its 1280x912 scene pixel-perfect (MAE 0.4).

- **STAGE HINT / auto-adapt to the window (v1.5).** The project cannot sense the player's window or fullscreen size;
  the PACKAGED PLAYER page can. With `node tools/package/package.mjs --stage-hint`, the page's WebSocket constructor
  is wrapped so every cloud connection URL carries `?stage=<canvas CSS W>x<H>`, and the page reloads itself (once,
  debounced 2 s) when fullscreen mode is entered or left -- a WebSocket URL can only change on a (re)connect. The
  server reads the hint once per connection at upgrade time (CloudConnection.stageHint; absent or malformed = no
  hint). LiveSession then applies it ONCE per connection, before the user picks anything: the largest supported k
  preset (1, 2) whose scene fits the window becomes the scene size, sent as a full frame with flags bit2 ("adopt this
  size") so the project takes it as its own requested size instead of asking for the old one back with its
  wrong-size watchdog. A manual size pick by the project (any `x` event) makes detailManual: the hint never acts
  again for this connection; a project restart or a fresh browser session re-applies it. On turbowarp.org (no hint)
  nothing changes.

## Status (`☁ st`)

LOADING SIGNAL (v1.2): while a navigation is in progress the status text STARTS WITH `loading ` (for example `loading https://x.org/...`).
The project shows a progress bar on the bottom edge of the chrome bar (inside the 48 px bar, so page geometry does not change) and a
moving "loading" indication in the URL field for as long as the status starts with `loading `, and clears it as soon as it does not.
An optional percentage may follow as `loading 40% https://...`; the project fills the bar to that percentage if present, otherwise
animates an indeterminate segment.

Free text, <= 200 characters, shown by the project in its status bar: `"<title> - <url>"` or `"loading <url>..."`.

VIDEO-MODE HINT (v1.4): when the AUTO video-mode policy switches a tier on or off by itself (not a user toggle, which
the project already knows about), the server prefixes the status with `"video mode on - "` or `"video mode off - "` so
the user sees why the picture softened or sharpened. The project only special-cases the `"loading "` prefix; the hint is
plain text in the URL field and is replaced by the next page status.
