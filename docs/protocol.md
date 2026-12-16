# Wire protocol v1

Single source of truth for the Scratch project (`scratch/browser`) and the server (`server/`).
If you change something here, change both sides and the tests.

Transport: the Scratch/TurboWarp cloud-variable WebSocket protocol (see `server/src/cloud.js`). Every cloud variable
value we send is a **string**. The server has one private session per connection.

## Cloud variables (declared in `stage.gs`)

| Variable | Direction | Content |
|---|---|---|
| `☁ f0` | server -> project | frame payload (digits only, see "Frame payload") |
| `☁ seq` | server -> project | frame number, integer >= 1, increments by 1 per frame |
| `☁ ev` | project -> server | upstream event list (see "Upstream events") |
| `☁ st` | server -> project | status text for the UI (page title / URL / "loading...") |

`☁ f0` and `☁ seq` are always sent in the SAME WebSocket frame, `☁ seq` last (`CloudConnection.send` does this).
The client applies all updates of one WebSocket frame in a single task, so the project never sees a new `seq` with old `f0`.
The project polls `seq` in a `forever` loop and draws when it changes.

**One frame in flight.** The project only ever sees the LATEST `f0` when it polls, so if the server writes frame N+1 before
the project has drawn frame N, frame N's pixels are lost (the pen layer then permanently misses them). Therefore the server
sends frame N+1 only after the project acked frame N (`a,N`). When a diff is bigger than `MAX_PAYLOAD_DIGITS` it is
split into consecutive frames, each sent only after the previous one was acked. If the project ever sees `seq` jump by
more than 1 it sends an `x` (resync) event and the server answers with a FULL frame (`flags` bit0).
The upstream throttle (~50 ms per write) therefore caps the rate at roughly 15 frames per second.

NOTE goboscript deletes variables that are never READ, which silently drops write-only cloud variables.
Every cloud variable must be read somewhere in the project (a dummy read is fine). See `scratch/spike/main.gs`.

## Frame payload (`☁ f0`)

Digits only (`0-9`), no separators. All numbers are zero-padded decimal with fixed width.

```
frame  := header group*
header := ver(1) W(4) H(4) flags(1)                       = 10 digits
group  := rgb(8) h(4) n(5) rect{n}
rect   := x(4) y(4) w(4)                                  = 12 digits
```

- `ver` = `1`.
- `W`,`H` = scene size in scene pixels (the size of the picture the server rendered). Max 9999.
- `flags`: bit0 (value 1) = "clear first": project does `erase all` before drawing. Other bits must be 0.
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
The loop ends when the read position passes `length f0`.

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
| `h` | `ver`,`W`,`H` | hello / (re)configure. First event after start. The project re-sends `h` every ~3 s until it has received a frame, and event ids restart at 1 when the green flag is clicked again, so the server must treat `h` as IDEMPOTENT: a repeated identical `h` while a frame is outstanding is ignored, and a new `h` after frames were already acked resets the event de-duplicator (`EventDeduper.reset()`), (re)sizes the viewport `W x H` and sends a full frame (`flags` bit0). `ver` = 1 |
| `a` | `seq` | cumulative ack: frame `seq` is drawn. The server keeps at most ONE unacked frame in flight (see "One frame in flight") |
| `n` | `url` | navigate to `url` (server normalises: adds `https://` if no scheme, or does a search for non-URL text) |
| `c` | `x`,`y` | click at scene pixel (x,y) |
| `s` | `x`,`y`,`dy` | scroll wheel at (x,y), `dy` pixels (positive = down) |
| `k` | `key` | key press; `key` is a Scratch key name (`a`, `enter`, `backspace`, `up arrow`, `space`, ...) |
| `t` | `text` | type this text into the focused element (from `ask`) |
| `b` | | back |
| `f` | | forward |
| `r` | | reload |
| `x` | `W`,`H` | resize the viewport (quality / full-screen change) OR resync after the project noticed a `seq` jump (it sends its current W,H); server sends a full frame |

Unknown event types are ignored (and logged). Malformed events must never crash the session.

## Status (`☁ st`)

Free text, <= 200 characters, shown by the project in its status bar: `"<title> - <url>"` or `"loading <url>..."`.
