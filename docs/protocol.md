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
| `☁ in` | project -> server | upstream event list (see "Upstream events") |
| `☁ st` | server -> project | status text for the UI (page title / URL / "loading...") |

`☁ f0` and `☁ seq` are always sent in the SAME WebSocket frame, `☁ seq` last (`CloudConnection.send` does this).
The client applies all updates of one WebSocket frame in a single task, so the project never sees a new `seq` with old `f0`.
The project polls `seq` in a `forever` loop and draws when it changes.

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

The project maps scene pixels to pen units: `pen_x = (x - W/2 + ox) * k`, `pen_y = (H/2 - y - h/2 + oy) * k`,
pen size = `h * k`, where `k` = stage units per scene pixel (`stage width / W`) and `ox`,`oy` are calibration offsets
(see `docs/design-notes.md`, found by `tools/spike`). Calibration values live as variables at the top of the project.

## Upstream events (`☁ in`)

TurboWarp throttles outgoing cloud sends to roughly one per 50 ms and **drops intermediate values**. So the project never
sends "one event per write". It keeps a rolling list of its most recent events and writes the whole list every time:

```
in    := ""  |  event ( "¦" event )*              (U+00A6 "broken bar" is the event separator)
event := id "," type ( "," arg )*
```

- `id` = increasing integer per session, starting at 1. The server remembers the highest id it processed and ignores
  events with `id <=` that. The project keeps the last 8 events (oldest dropped); a write is a snapshot of that list.
- The last argument of an event may contain any characters except `¦` (URLs, typed text). Splitting: first split on `¦`,
  then split each event on the first (type-count) commas only, so the final argument keeps its commas.
- Coordinates are scene pixels (project converts from stage units: `x = mouse_x / k + W/2`, `y = H/2 - mouse_y / k`).

| type | args | meaning |
|---|---|---|
| `h` | `ver`,`W`,`H` | hello / (re)configure. First event after start. Server (re)creates the page viewport `W x H` and sends a full frame (`flags` bit0). `ver` = 1 |
| `a` | `seq` | cumulative ack: all frames up to `seq` are drawn. The server keeps at most 2 unacked frames in flight |
| `n` | `url` | navigate to `url` (server normalises: adds `https://` if no scheme, or does a search for non-URL text) |
| `c` | `x`,`y` | click at scene pixel (x,y) |
| `s` | `x`,`y`,`dy` | scroll wheel at (x,y), `dy` pixels (positive = down) |
| `k` | `key` | key press; `key` is a Scratch key name (`a`, `enter`, `backspace`, `up arrow`, `space`, ...) |
| `t` | `text` | type this text into the focused element (from `ask`) |
| `b` | | back |
| `f` | | forward |
| `r` | | reload |
| `x` | `W`,`H` | resize the viewport (quality / full-screen change); server sends a full frame |

Unknown event types are ignored (and logged). Malformed events must never crash the session.

## Status (`☁ st`)

Free text, <= 200 characters, shown by the project in its status bar: `"<title> - <url>"` or `"loading <url>..."`.
