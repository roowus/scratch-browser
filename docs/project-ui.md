# Project UI: chrome bar, mouse polling, loading indicator (protocol v1.2, `scratch/browser/main.gs`)

All positions are UI px: origin top-left of the 960x720 stage, y down, one UI px = one stage unit. The bar is `BAR` = 48 high;
the page area starts at y = 48. The layout lives in ONE place, the lists `btn_x` / `btn_w` / `btn_label` (index = button id, the
`B_*` macros name them); `draw_button` and `bar_click` both read them, so drawing and hit testing cannot drift apart.

## Bar layout (buttons are y = 8 .. 40, 32 high)

| id | name | x | w | action |
|---|---|---|---|---|
| 1 | `<` back | 6 | 32 | `b` |
| 2 | `>` forward | 42 | 32 | `f` |
| 3 | reload icon | 78 | 32 | `r` |
| 4 | URL / status field | 116 | 392 | opens the `ask` prompt, then `n,<text>`; shows `st` (46 chars) |
| 5 | `Type` | 512 | 52 | `ask`, then `t,<text>` |
| 6 | `-` zoom out | 568 | 32 | next lower level, `z,<percent>` (nothing at 25) |
| 7 | `<percent>%` readout | 604 | 52 | reset to 100 (`z,100`; nothing when already 100) |
| 8 | `+` zoom in | 660 | 32 | next higher level, `z,<percent>` (nothing at 500) |
| 9 | `Small` segment | 696 | 52 | switch to Small (`x,480,336,last`); nothing if Small is active |
| 10 | `Full` segment | 752 | 52 | switch to Full (`x,960,672,last`); nothing if Full is active |
| 11 | `Normal`/`Video`/`Low` | 808 | 62 | video toggle: cycle normal -> video -> video-low -> normal, `v,<mode>` (see below) |
| 12 | `Set` | 874 | 60 | open / close the settings panel (below, protocol v1.5) |

There are no scroll buttons: the user scrolls with the arrow keys and page up / page down (which send `s` events), so the URL
field got the room. The reload button shows a drawn icon (a circular arrow: a 270-degree arc of radius 8 around the button
centre with an arrowhead, 2 px pen strokes, `draw_reload`), not the letter "R".

## Settings panel (v1.5, `draw_menu` / `menu_click`)

The **Set** button toggles a panel over the page area (420x228 at stage (270, 120), a drop edge, a dark title bar
"Settings" and a red close **X**): rows of "<label>  <value>  -  +", exactly the zoom control's grammar.

| row | label | value | `-` / `+` | sends |
|---|---|---|---|---|
| 1 | Colours | 32 / 128 / 256 | step the palette presets | `q,<colours>,<jpegQ>` |
| 2 | Quality | 40 / 70 / 85 | step the JPEG quality presets | `q,<colours>,<jpegQ>` (both, every time: one event) |
| 3 | Detail | Full / Small | step the scene-size presets (the same `x` path as the bar switch; see protocol.md "Quality settings" for why there is no 640 middle) | `x,W,H,last` |
| 4 | Zoom | `<percent>%` | NONE: a readout only (the control lives in the bar and is not duplicated) | -- (redrawn by `menu_dirty` when the bar zoom changes) |

Drawing and interaction rules: the panel is drawn ONLY when `menu_dirty` (a frame drawn underneath marks it dirty
again); a press inside the panel rect is a menu action, never a `d`/`u` to the page (mouse_poll; the click hat's
fallback applies it too when the poll missed the press); presses on the panel edge/outside it reach the page as
usual. Closing (the X, or Set again) sends the standard `x,W,H,last` resync -- one full redraw, because the panel was
stamped over the pen layer. Escape is NOT intercepted (it is forwarded to the page as a key). A quality change costs
the server one full redraw when a lossy tier is active (protocol.md "Quality settings").

Video toggle (`video_toggle`, docs/video-mode.md, protocol v1.4): a single button whose label is the CURRENT mode
(`Normal` / `Video` / `Low`); the pill is filled dark (like the active switch segment, light text) while a lossy tier is
on. One tap cycles normal -> video -> video-low -> normal. It sends `v,<mode>`: video (1) keeps the CURRENT scene size
(only the capture changes), video-low (2) switches to the Small (half-resolution) resolution through the EXISTING `x`
path, and normal (0) restores Full. The mode is sent FIRST, then the `x`, so the server updates its capture format
before it resyncs. The button repaints via `v_dirty`, the Small | Full switch via `sw_dirty`.

Hit area of a button: its x range `[x, x + w)` and the whole bar height (`y < 48`). The gaps between buttons (and x < 6, x >= 954)
hit nothing. All buttons are >= 32 px wide. Zoom levels: 25 33 50 67 75 80 90 100 110 125 150 175 200 250 300 400 500 (list
`zoom_lv`); `zoom_pct` is the readout, starts at 100 on every green flag (the `h` that follows resets the server too; a hello retry
re-sends `z` if the zoom is not 100).

Small | Full switch (`draw_switch`): one dark pill (outline) holding a light pill; the ACTIVE segment is a dark pill with light text
(brightness +100 on the black glyph stamps), the inactive one stays light with dark text. Active = Full when the requested scene
width is 960. A click on the active segment does nothing (no event, no repaint); the inactive one flips `scene_w`, repaints only the
switch and sends `x`.

Keyboard zoom is NOT implemented: the browser takes Ctrl+Plus/Minus for the whole player page, and Shift+`+`/`-`/`0` are already
forwarded to the page as the characters `+`, `_`, `)` (typing into fields), so no combination is free.

## Mouse: how the loop detects press, release and move (`mouse_poll`)

The render loop (thread A) calls `mouse_poll` once per pass (many passes per frame when idle, one between two frames while a stream
is drawn; it can never run in the middle of `draw_frame`, so no `m` is sent while a frame is drawn). It reads `mouse_down()`,
`mouse_x()`, `mouse_y()` and compares with the previous poll:

- press edge on the page (uy >= 48): `d,x,y`, `m_page = 1`. On the bar: nothing (the click hat, thread B, runs `bar_click`).
- release edge with `m_page = 1`: `u,x,y`, whatever the pointer is over now. Positions are clamped into the frame on screen
  (`cur_w` x `cur_h`), so a drag that left the page area (over the bar: y = 0) or the stage (TurboWarp clamps `mouse_x/y` to the
  stage) still ends with `u`.
- otherwise `m,x,y` when x or y differs by >= 2 scene px from the last d/m/u sent and 60 ms passed since the last `m`; while a page
  press is held (clamped) and, with no button down, while the pointer is inside the page area (hover). Presses that started on the
  bar send nothing, also when dragged over the page.
- Scene px = `floor(ux / cur_k)`, `floor((uy - 48) / cur_k)` (k = 2 in Small); zoom does not enter.
- Missed clicks: a press+release shorter than one poll (the loop was busy drawing a big frame) is invisible to the poll. The click
  hat (fires on press) records position and time (`hat_pending`); if the poll has not seen a press edge within 0.25 s of it, the
  loop sends `d` + `u` at the hat's position. Known gap: TurboWarp's hat does not fire at stage x = 0 exactly, so a press+release
  there that is faster than one poll is lost (held >= 1 frame it is found by the poll).
- The legacy `c` event is never sent.

## Loading indicator

`parse_loading` runs when `st` changes: it is on when `st` starts with `loading ` (case-insensitive, Scratch string compare); an
optional `<digits>%` right after it gives `ld_pct`, else -1. While on, every `LOAD_PERIOD` = 0.1 s the loop calls `draw_loading`:
track `-10 .. 970` x rows 42..45 (colour `C_TRACK`), then the progress (`C_PROG`): `ld_pct`% of 960, or a 240 px segment that moves 48 px
per redraw and wraps; then the URL field again with three dots running in front of the status text. When the status stops
starting with `loading `, `clear_loading` paints the strip (rows 41..46) in the bar colour and redraws the field. A full frame
(erase all + `draw_chrome`) resets the timer so the bar is back within one loop pass. Everything stays at y <= 47: a stroke ending
exactly at y = 48 would feather ~12% into page row 0 (checked by the e2e test: page area byte-identical).
