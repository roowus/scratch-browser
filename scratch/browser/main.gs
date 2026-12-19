costumes "blank.svg";
%include lib/font
%include lib/demo-frames

# =====================================================================================================
# scratch-browser client for docs/protocol.md (wire protocol v1). One sprite does everything.
#
# SCREEN LAYOUT (all in "UI px": origin top-left of the stage, y down, one UI px = one stage unit):
#     y = 0 .. BAR          chrome bar (buttons, URL/status field)
#     y = BAR .. STAGE_H    PAGE AREA. The server's scene (viewport) of W x H scene px maps to this area:
#                           scene (0,0) is UI (0,BAR); H = (STAGE_H - BAR) / k. The server must render a viewport
#                           of exactly the W,H we announce in the `h` / `x` events; H does NOT include the bar.
# scene px -> stage units: k = STAGE_W / W  (k = 1 in full mode, 2 in small-screen mode with SMALL_W = 480).
# Threads: (A) render loop = the ONLY thing that touches the pen (also polls the mouse, the keys and animates the loading bar);
#          (B) "click" handler (chrome bar buttons, plus a fallback for page clicks the poll missed); (C) ask loop; (D) key hats.
# Bar layout, hit areas, mouse polling and the loading indicator are described in docs/project-ui.md.
# =====================================================================================================

# ---------------------------------------- TUNABLES (edit here) ----------------------------------------
# (assigned in a proc because goboscript `var` initialisers cannot be negative; `tunables` runs first on green flag)
proc tunables {
    STAGE_W = 960;          # must match goboscript.toml
    STAGE_H = 720;
    BAR = 48;               # chrome bar height
    delete key_dn;          # key states (see key_names): nothing is held on a fresh run
    repeat length key_names {
        add 0 to key_dn;
    }
    # Pen calibration, see docs/calibration.md ("TL;DR"). For 1-pixel-high runs these give mean error 0.69/255, max 3.
    OX = 0;                 # scene px, no offsets needed once the pen size is trimmed
    OY = 0;
    SZ = -0.016;            # pen size trim in scene px: size = (h + SZ) * k. NEVER exactly 1 or 3 stage units (Scratch shifts those by 0.5)
    EXTR = 0.02;            # scene px: right end of a run is the last pixel's centre + EXTR
    FULL_W = 960;           # scene width in "full" mode  (k = 1)
    SMALL_W = 480;          # scene width in "small screen" mode (k = 2)
    DEMO_W = 240;           # scene width of the demo tour (docs/demo-mode.md), k = 4; scene_h = 672 / 4 = 168
    SCROLL_STEP = 100;      # scene px per arrow key press / scroll button
    PAGE_STEP = 0.85;       # fraction of the scene height for page up / page down
    ACK_COALESCE = 1;       # 1: a new ack replaces a trailing ack in the event list
    HELLO_RETRY = 3;        # s, resend `h` until the first frame arrives
    KEEPALIVE_SECS = 10;    # s without a frame -> keep-alive `h` forever (reconnect after sleep / server restart)
    MISMATCH_SECS = 2;      # s of wrong-size frames before the project re-requests its size
    FALLBACK_SECS = 6;      # s without a frame -> "open in TurboWarp" screen
    tw_link = "turbowarp.org/1452639247";   # the real project: the fallback screen sends people to TurboWarp
    tw_link_full = "turbowarp.org/1452639247";
                                            # the PLAIN project link (the Scratch instruction screen +
                                            # its copy_link list monitor): a visitor who opens it
                                            # auto-claims via the bridge on TurboWarp's default cloud
                                            # and receives the keyed cloud-host link there
    MOVE_MIN = 2;           # scene px: a mouse move is sent (`m`) when x or y differs by this much from the last position sent
    MOVE_PERIOD = 0.06;     # s: at most one `m` per this long
    HAT_GRACE = 0.25;       # s: a hat click this much newer than the last press the poll saw was missed by the poll, see mouse_poll
    LOAD_PERIOD = 0.1;      # s: loading bar / spinner redraw interval (~10 fps)
    LOAD_Y = 42;            # loading bar: UI px, 4 px high (rows 42..45), 2 px of margin above the page area (see draw_loading)
    LOAD_H = 4;
    LOAD_SEG = 240;         # width of the indeterminate segment
    LOAD_STEP = 48;         # px the indeterminate segment moves per redraw
    C_BAR = 0xD0D4DA;
    C_BTN = 0xF4F5F7;
    C_FIELD = 0xFFFFFF;
    C_ACTIVE = 0x2B2F36;    # active segment of the Small/Full switch (and its outline)
    C_TRACK = 0xB4BAC4;     # loading bar track
    C_PROG = 0x1F6FEB;      # loading bar progress / moving segment
    C_FALLBACK = 0xFFFFFF;
    # Settings menu (v1.5): a panel drawn over the page area (docs/protocol.md "Quality settings"). Rows of
    # "<label>  <value>  -  +" like the zoom control; closed with the X (Escape is forwarded to the page as a key).
    MENU_X = 270;
    MENU_Y = 120;
    MENU_W = 420;
    MENU_H = 316;           # 40 title + 6 rows x 44 + 12 margin (Colours, Quality, Detail, Video, Zoom, Audio)
    MENU_ROW = 44;          # row pitch (each row's controls are 36 high)
    MENU_LBL_X = 16;        # label offset inside the panel
    MENU_VAL_X = 130;       # value pill offset inside the panel, 130 wide
    MENU_MIN_X = 300;       # "-" button offset, 36 wide
    MENU_PLUS_X = 344;      # "+" button offset, 36 wide
    MENU_XBTN = 28;         # the close X: 28x28 at (MENU_W - 36, 6)
    C_XCLOSE = 0xC04040;
}
# ------------------------------------------------------------------------------------------------------

# Buttons in the bar (UI px): ONE source of truth for drawing (draw_button) and hit testing (bar_click). Index = button id.
# The URL field is 4 and takes the whole middle. There is no Small | Full switch and no Video toggle in the bar any
# more: the settings panel owns both (Detail row / Video row). There are no scroll buttons: the user scrolls with
# the arrow keys / page up / page down (s events). Hit area of a button: its x range [btn_x, btn_x + btn_w) and the
# WHOLE bar height (y < BAR); gaps hit nothing.
%define B_BACK 1
%define B_FWD 2
%define B_RELOAD 3
%define B_FIELD 4
%define B_TYPE 5
%define B_ZOUT 6
%define B_ZPCT 7
%define B_ZIN 8
%define B_GEAR 9
list btn_x = [6, 42, 78, 116, 702, 760, 796, 852, 890];
list btn_w = [32, 32, 32, 578, 52, 32, 52, 32, 60];
list btn_label = ["<", ">", "", "", "Type", "-", "", "+", ""];   # the last is the settings button: a drawn gear icon (draw_gear), no text
list zoom_lv = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500];   # Chrome's zoom levels
var ZOOM_100 = 8;           # index of 100 in zoom_lv
var BTN_Y = 8;
var BTN_H = 32;

# Upstream event queue. Forwarded keys are the `KEY(...)` hats at the bottom of this file.
var evid = 0;               # NOT reset on green flag: the server ignores ids <= the highest it has seen
list evq;                   # rolling list of the last 8 events
var last_is_ack = 0;
var last_written = 0;      # (read of `ev` so goboscript keeps the variable)
list evk_q;                # rolling list of the last 8 KEY events (kd / ku), written to the cloud variable `evk`
var last_writtenk = 0;     # (read of `evk` so goboscript keeps the variable)
list copy_link;            # the instruction screen's list: on the Scratch build its MONITOR (added by
                           # the bake, visible at the bottom) shows the full TurboWarp link as
                           # selectable, copyable DOM text; on TurboWarp the claim paths rebuild it

# Key tracking (key_poll): every key we can send kd / ku for, with its state, parallel lists.
#   0 = up (nothing sent for the current press), 1 = down, kd sent (a ku will follow),
#   2 = the current press is handled another way (Shift held -> one k press, Ctrl held -> ignored): no kd, no ku.
# "shift" has no hat of its own but is tracked, so a game can use it as a key (hold Shift to run).
list key_names = ["shift", "space", "enter", "backspace", "escape", "left arrow", "right arrow", "home", "end", "delete",
    "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z",
    "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
    "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/", "`",
    "!", "@", "#", "$", "%", "^", "&", "*", "(", ")", "_", "+", "{", "}", "|", ":", "\"", "<", ">", "?", "~"];
list key_dn;
var ki = 0;                # result of key_find

var mismatch_t = 0;         # timer() when frames of the WRONG size started arriving (0 = none), see the watchdog in the main loop
var scene_w = 960;          # requested scene size
var scene_h = 672;
var k = 1;                  # stage units per scene px, requested
var cur_w = 960;            # scene size of the last frame drawn (what the user sees); used for input conversion
var cur_h = 672;
var cur_k = 1;
var last = 0;               # last seq drawn
var RING_K = 3;             # ring slots: cloud variables f0..f{RING_K-1} (stage.gs), announced to the server in `h`. docs/protocol.md "Ring buffer"
var fdata = "";             # the slot (payload) being drawn, see load_slot
var target = 0;             # seq seen at the top of the loop
var got_frame = 0;
var last_frame_t = 0;       # timer() when the last frame was drawn (keep-alive)
var tw_ok = 0;
var fallback = 0;
var fb_st = "";             # the status line already drawn on the fallback screen (it updates live)
var my_link = "";           # the personal link the server minted for us (☁ link, docs/claiming.md); a cloud
                            # value AND this copy survive reconnects and green flags, so it keeps showing
var my_l2 = "";             # the mint's SECOND link (☁ l2, docs/claiming.md "The two links"): the TurboWarp
                            # share link with the token in the hostname. Listed in the monitor BEFORE the
                            # mirror link; empty (or "0") when no wildcard base is configured or on Scratch
var chrome_dirty = 1;
var field_dirty = 0;
var shown_st = 0;
var hello_t = 0;
var ask_req = 0;
var jump = 0;
var zoom_i = 8;             # index into zoom_lv; the project starts at 100 (the server resets zoom on `h`)
var zoom_pct = 100;
var zoom_dirty = 0;         # set by the click thread, the render loop repaints the readout
var sw_dirty = 0;           # 1 when the scene size changed while the menu is CLOSED: the Detail readout repaints on open
var video_mode = 0;         # video mode (docs/video-mode.md): 0 = normal, 1 = video (JPEG + posterise), 2 = video-low (half-res).
                            # The control is the settings panel's Video row (the bar has no Video button any more).
# settings menu (v1.5): state. The quality settings are the PROJECT's copy of what it last sent (`q`); the server keeps
# them per session and applies them to the lossy video tiers.
list col_lv = [32, 128, 256];       # posterise colour presets (the flat palette size, docs/protocol.md "Quality settings")
list q_lv = [40, 70, 85];           # JPEG quality presets
var colours_i = 3;                  # index into col_lv (256 = full colour; the onflag assignment is the real init)
var jpegq_i = 2;                    # index into q_lv (70)
# DETAIL row: the scene widths the project can switch to LIVE (k = STAGE_W / W; a true stage-resolution change needs a
# different BUILD, see docs/project-ui.md). 480 = Small (k = 2), 960 = Full (k = 1). Middle sizes between them were
# MEASURED AND REJECTED: k = 1.5 (640x448) leaves 25% of stage pixels badly wrong (the 1.48-unit pen cannot evenly
# cover a 1.5-unit scene grid; same failure as the k = 4/3 and 2/3 of docs/calibration.md) -- e2e "detail middle".
list det_lv = [480, 960];
var det_i = 2;                      # index into det_lv (Full)
var detail_manual = 0;              # 1 once the user picked a Detail size by hand (project-side note only: the server
                                    # detects a manual pick from the `x` event itself, no protocol field needed)
list menu_label = ["Colours", "Quality", "Detail", "Video", "Zoom", "Audio"];
var menu_open = 0;          # 1 while the settings panel is up
var menu_dirty = 0;         # the panel is redrawn only when this is set (like the chrome bar)
var menu_mx0 = 0;           # the panel's rectangle in SCENE px (clip window while the menu is open)
var menu_mx1 = 0;
var menu_my0 = 0;
var menu_my1 = 0;
var run_w = 0;              # the clipped width of the run currently being drawn
var menu_in = 0;            # result of menu_hit
var audio_on = 0;           # the Audio setting: 0 = off, 1 = on (the extension connects on au,1)
var audio_ext = 0;          # 1 while the Browser Audio extension is loaded (it asserts this every poll; read-only for the project)
var mry = 0;                # y of the menu row being drawn / hit-tested
# mouse polling (mouse_poll)
var m_down = 0;             # mouse_down() at the previous poll
var m_page = 0;             # 1 while the current press started on the page: its d/m/u are sent, wherever the pointer goes
var m_sx = 0;               # last scene position sent (d, m or u)
var m_sy = 0;
var m_t = 0;                # timer() of the last `m`
var press_t = 0;            # timer() when the poll last saw a press edge
var hat_pending = 0;        # the click hat saw a page click the poll may have missed
var hat_t = 0;
var hat_ux = 0;
var hat_uy = 0;
var pos_x = 0;              # result of scene_pos
var pos_y = 0;
# loading indicator
var ld_on = 0;              # 1 while st starts with "loading "
var ld_pct = 0;             # percentage from "loading 40% ...", -1 = unknown (indeterminate)
var ld_t = 0;               # timer() of the last redraw (0 = redraw now)
var ld_tick = 0;            # animation phase
# Demo mode (docs/demo-mode.md): a canned, self-contained tour for scratch.mit.edu, where the cloud variables
# can never reach a companion server (Scratch's cloud is numeric-only). demo_mode = 1 while the tour player owns the
# screen; demo_frames / demo_url live in demo-frames.gs (generated by tools/demo/gen.mjs).
var demo_mode = 0;
var demo_i = 0;             # the frame being shown (1-based index into demo_frames)
var demo_go = 0;             # set by the click hat / the space key: advance the tour
var demo_st = "";           # the fake page's URL shown in the field (the cloud variable `st` is never written)

# ---- Scratch-cloud claim bridge (docs/scratch-bridge.md) ---------------------------------------------
# On PLAIN TurboWarp (tw_ok == 1, no cloud_host) the cloud variables reach TurboWarp's DEFAULT
# cloud for Scratch-id projects (clouddata.turbowarp.org), where the BRIDGE on the server's VPS
# listens. The project writes ONE encoded claim request to `cq` and polls `cr` for the answer; the
# links that come back land in the `copy_link` list monitor. On scratch.mit.edu (tw_ok == 0) the
# cloud can never reach anything useful, so there is NO claiming at all: the instruction screen
# (draw_scratch_instructions) points visitors at the PLAIN TurboWarp link instead (opening it
# auto-claims through the bridge there).
# Everything crossing the cloud is DIGITS ONLY: every symbol of a message is a 2-digit code
# (server/src/scratch-bridge-codec.js is the contract; the constants below are encode("...") of
# the message keywords, generated from that table). Scratch's 10-cloud-variable cap: this uses
# the last two slots (stage.gs), so the ring must stay at RING_K = 3.
list symtab = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z", "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "/", "?", ":", "=", "&", "-", "%", "_", "+", "~", ","];
var cq_state = 0;           # 0 fresh attempt, 1 waiting for the bridge, 2 links shown, 3 busy
var cq_shown = 0;           # 1 once draw_scratch_screen took over the stage DURING THIS RUN
                            #   (cq_state survives a green flag, so this run flag -- not the state
                            #   alone -- tells the render loop the claim screen owns the stage)
var cq_nonce = 0;           # the 8-digit nonce of the current attempt (10000000..99999999)
var cq_cnt = 0;             # nonce entropy: bumped on every retry so a new attempt differs
var cq_t = 0;               # timer() of the last cq write (the project re-asks every ~3 s)
var cq_n = 0;               # cq writes in the current attempt; > 10 regenerates the nonce
var cq_seen = "";           # the raw `cr` value already handled (the poll reads changes)
var cq_echo = 0;            # (read of `cq` so goboscript keeps the cloud variable)
var cr_kw = "";             # parsed answer keyword: "link" / "mirror" / "busy"
var cr_free = "0";          # parsed busy answer counts (the server's slot state when it refused
var cr_cap = "0";           #   the mint: "0/2 sessions free"). "0" for the legacy 26-digit busy
                            #   answer, which carries no counts (the screen falls back to the
                            #   old generic busy wording then).
var cr_nonce = "";          # parsed answer nonce
var cr_part = 0;            # parsed part / total of the answer's chunking
var cr_total = 0;
var cr_pay = "";            # decoded payload of the chunk being handled
var cr_kind = "";           # the answer kind currently being collected ("link" / "mirror")
var cr_link_done = 0;       # 1 once the TurboWarp-link answer completed (it can never complete twice,
                            # so a replayed / stale answer can never add a second copy)
var cr_mirror_done = 0;     # same for the mirror answer
var link_tw = "";           # the decoded TurboWarp link ("" until its answer completed)
var link_mirror = "";       # the decoded mirror link ("" until its answer completed)
var mon_vis = 0;            # the copy_link monitor's visibility as WE think it is (1 shown, 0
                            # hidden): `show list` / `hide list` are not readable, so the render
                            # loop hides once when a frame proves we are connected (see monitor_hide)
list cr_chunks;             # the collected chunks of the answer kind being assembled
var dec_src = "";           # the digit string dec_pairs reads (cr, or a joined payload)
var dec_out = "";           # dec_pairs result
var scr_join = "";          # assembled payload digits before the final decode

# ----------------------------------------------- events ------------------------------------------------
proc push_event item, is_ack {
    if tw_ok == 1 {
        evid++;
        if $is_ack == 1 and last_is_ack == 1 and ACK_COALESCE == 1 and length evq > 0 {
            delete evq[length evq];
        }
        add evid & "," & $item to evq;
        last_is_ack = $is_ack;
        if length evq > 8 {
            delete evq[1];
        }
        local s = "";
        local j = 1;
        repeat length evq {
            if j > 1 {
                s &= "¦";
            }
            s &= evq[j];
            j++;
        }
        ev = s;
        last_written = ev;
    }
}

proc send_event item {
    push_event $item, 0;
}

# Key events (kd / ku) go to their OWN rolling list and cloud variable `evk`, ids from the same `evid` sequence:
# TurboWarp sends only the newest value of a variable, so a burst of mouse / ack / status events in `ev` would drop the
# oldest entry of that list -- which must never be a `ku` (a key left stuck down is as bad as a stuck mouse button).
# Two lists, each keeping its own last 8 events, can only lose a `ku` when more than 8 KEY events happen between two
# sends (about 50 ms): holding two or three keys is far below that.
proc key_push item {
    if tw_ok == 1 {
        evid++;
        add evid & "," & $item to evk_q;
        if length evk_q > 8 {
            delete evk_q[1];
        }
        local s = "";
        local j = 1;
        repeat length evk_q {
            if j > 1 {
                s &= "¦";
            }
            s &= evk_q[j];
            j++;
        }
        evk = s;
        last_writtenk = evk;
    }
}

proc send_hello {
    # The zoom rides ON the hello (atomic: no ordering race between h and z, and a reconnect restores the user's zoom in one
    # step). A restart resets zoom to 100 (onflag), a keep-alive re-announces the current one, so the server never has to guess.
    send_event "h,1," & scene_w & "," & scene_h & "," & RING_K & "," & zoom_pct;
    hello_t = timer();
}

proc set_scene w {
    scene_w = $w;
    k = STAGE_W / scene_w;
    scene_h = floor((STAGE_H - BAR) / k);
}

proc scroll dy {
    send_event "s," & floor(cur_w / 2) & "," & floor(cur_h / 2) & "," & $dy;
}

# ------------------------------------------------ drawing ----------------------------------------------
# Filled pill/rect in UI px. The pen has round end caps, so with h < w the ends are rounded (that is the look we want).
proc fill x, y, w, h, color {
    set_pen_color $color;
    set_pen_size $h;
    goto $x + $h / 2 - STAGE_W / 2, STAGE_H / 2 - $y - $h / 2;
    pen_down;
    goto $x + $w - $h / 2 - STAGE_W / 2, STAGE_H / 2 - $y - $h / 2;
    pen_up;
}

# Rectangle with BEVELED corners (user feedback: the settings panel must not look like a pill/cylinder; the plain `fill`
# draws one stroke as tall as the shape, so a tall panel gets semicircular ends). Drawn as three horizontal bands with
# the corner rows inset by the bevel size r; every endpoint is inset by half its own pen size so the round caps do not
# bulge past the shape. r = 0 or a small shape falls back to the plain fill.
proc fill_bevel x, y, w, h, color, r, roundbottom {
    # Rectangle with ROUNDED corners (user feedback: uniform rounding on all four corners, no drop shadow, a drawn
    # border instead). Built from thin horizontal bands (4 px): each band is inset by the CIRCULAR corner amount
    # inset = r - sqrt(r^2 - d^2) where d is the band's distance from the band's nearest rounded edge — so the corners
    # are quarter-circles, not straight chamfers. `roundbottom = 0` rounds only the top (the panel's title strip).
    # A tiny shape or r = 0 is one plain band.
    set_pen_color $color;
    pen_up;
    local bh = 4;
    local rows = floor(($h - 1) / bh) + 1;
    local i = 0;
    local top = 0;
    local size = 0;
    local inset = 0;
    local dtop = 0;
    local dbot = 0;
    repeat rows {
        top = $y + i * bh;
        size = bh;
        if top + size > $y + $h {
            size = $y + $h - top;
        }
        dtop = top - $y;                    # distance from the top edge
        dbot = $y + $h - top - size;        # distance from the bottom edge
        inset = 0;
        if dtop < $r {
            inset = $r - sqrt($r * $r - ($r - dtop) * ($r - dtop));
        }
        if $roundbottom == 1 and dbot < $r {
            inset = $r - sqrt($r * $r - ($r - dbot) * ($r - dbot));
        }
        set_pen_size size;
        goto $x + inset + size / 2 - STAGE_W / 2, STAGE_H / 2 - top - size / 2;
        pen_down;
        goto $x + $w - inset - size / 2 - STAGE_W / 2, STAGE_H / 2 - top - size / 2;
        pen_up;
        i += 1;
    }
}

# Stamp text with 8x16 glyph costumes (scaled by sz, 1 or 2). x,y = top-left of the first cell, UI px.
# lit = 1: light text (the glyphs are black; brightness +100 turns the stamp white), for the active segment of the switch.
proc text x, y, str, sz, maxc, lit {
    local s = $str;
    local n = length s;
    if n > $maxc {
        n = $maxc;
    }
    local cw = 8 * $sz;
    local cx = $x + cw / 2 - STAGE_W / 2;
    local cy = STAGE_H / 2 - $y - 8 * $sz;
    local ch = "";
    local i = 1;
    set_size 100 * $sz;
    if $lit == 1 {
        set_brightness_effect 100;
    }
    repeat n {
        ch = s[i];
        if ch != " " {
            switch_costume "?";     # unknown characters show "?" (switch_costume to an unknown name does nothing)
            switch_costume ch;
            goto cx, cy;
            stamp;
        }
        cx += cw;
        i++;
    }
    if $lit == 1 {
        clear_graphic_effects;
    }
}

proc text_center y, str, sz {
    text (STAGE_W - length $str * 8 * $sz) / 2, $y, $str, $sz, 200, 0;
}

# One button (index into btn_x). The pill fill covers whatever text was there before, so this is also the redraw path
# for a changed label / status text. Never repaints the bar background (a repaint bleeds ~2% of the bar colour into the
# first page row every time, which would slowly eat the top row of the page).
proc draw_button i {
    local lab = btn_label[$i];
    local fillc = C_BTN;
    if $i == B_FIELD {
        fill btn_x[$i], BTN_Y, btn_w[$i], BTN_H, C_FIELD;
        if st == 0 {
            lab = "connecting...";
        } else {
            lab = st;
        }
        if ld_on == 1 {
            # moving "loading" cue: three dots that run along, in front of the status text (see draw_loading)
            local ph = ld_tick % 4;
            if ph == 0 {
                lab = ".   " & lab;
            } elif ph == 1 {
                lab = "..  " & lab;
            } elif ph == 2 {
                lab = "... " & lab;
            } else {
                lab = " .. " & lab;
            }
        }
        text btn_x[$i] + 12, BTN_Y + 8, lab, 1, floor((btn_w[$i] - 24) / 8), 0;
    } else {
        fill btn_x[$i], BTN_Y, btn_w[$i], BTN_H, fillc;
        if $i == B_ZPCT {
            lab = zoom_pct & "%";
        }
        if $i == B_RELOAD {
            draw_reload;            # a circular-arrow icon instead of the letter "R"
        } elif $i == B_GEAR {
            draw_gear;              # a gear icon instead of the word "Set" (user feedback)
        }
        text btn_x[$i] + (btn_w[$i] - length lab * 8) / 2, BTN_Y + 8, lab, 1, 20, 0;
    }
}

# The reload icon: a circular arrow drawn with the same pen strokes as everything else on the bar (2 px line).
# A 270-degree arc of radius 8 around the button centre (94, 24), gap on the right side, plus an arrowhead where
# the arc ends. Pure pen strokes over the button pill that draw_button just filled; the pen colour / size are set
# again by the next fill, so nothing leaks.
proc icon_goto ux, uy {
    goto $ux - STAGE_W / 2, STAGE_H / 2 - $uy;
}

proc draw_reload {
    set_pen_color 0x202020;
    set_pen_size 2;
    pen_up;
    icon_goto 98.0, 30.9;       # 60 degrees, arc start
    pen_down;
    icon_goto 94.0, 32.0;       # 90
    icon_goto 90.0, 30.9;       # 120
    icon_goto 87.1, 28.0;       # 150
    icon_goto 86.0, 24.0;       # 180
    icon_goto 87.1, 20.0;       # 210
    icon_goto 90.0, 17.1;       # 240
    icon_goto 94.0, 16.0;       # 270
    icon_goto 98.0, 17.1;       # 300
    icon_goto 100.9, 20.0;      # 330, arc end
    icon_goto 103.4, 24.3;      # arrow tip, along the direction of travel
    pen_up;
    icon_goto 104.0, 19.3;      # the two barbs, drawn back through the tip
    pen_down;
    icon_goto 103.4, 24.3;
    icon_goto 98.8, 22.3;
    pen_up;
}

# The gear icon for the settings button (user feedback: a real icon, not the word "Set"). Same technique as the reload
# icon: pen strokes over the button pill, 2 px line. An 8-tooth gear: an octagon-approximated circle of radius 7, eight
# radial teeth from radius 7 out to 10 at every 45 degrees, and a centre hole stamped in the button colour.
proc icon_goto ux, uy {
    goto $ux - STAGE_W / 2, STAGE_H / 2 - $uy;
}

proc draw_gear {
    local cx = btn_x[B_GEAR] + btn_w[B_GEAR] / 2;
    local cy = BTN_Y + BTN_H / 2;
    set_pen_color 0x202020;
    set_pen_size 2;
    pen_up;
    # the ring: a 16-gon approximation of a radius-7 circle
    local a = 0;
    repeat 16 {
        icon_goto cx + 7 * cos(a * 22.5), cy + 7 * sin(a * 22.5);
        if a == 0 {
            pen_down;
        }
        a++;
    }
    pen_up;
    # eight teeth: radial strokes from r = 6.5 out to r = 10.5
    a = 0;
    repeat 8 {
        icon_goto cx + 6.5 * cos(a * 45), cy + 6.5 * sin(a * 45);
        pen_down;
        icon_goto cx + 10.5 * cos(a * 45), cy + 10.5 * sin(a * 45);
        pen_up;
        a++;
    }
    # the centre hole: a dot in the button's own colour
    set_pen_color C_BTN;
    set_pen_size 5;
    icon_goto cx, cy;
    pen_down;
    pen_up;
}

# Loading indicator (docs/protocol.md "Status"): while st starts with "loading " a 4 px progress bar sits at the bottom of the
# chrome bar (rows LOAD_Y .. LOAD_Y + LOAD_H - 1 = 42..45; strokes feather ~12% into the next row, and the page starts at row 48, so the
# margin keeps every stroke away from it) and the URL field shows running dots. "loading 40% url" fills the bar to 40%, otherwise a LOAD_SEG wide segment runs left to
# right and wraps. Redrawn from the render loop every LOAD_PERIOD (about 10 fps): track + segment (2 strokes) + the field (one pill
# and ~50 glyph stamps). Cleared by clear_loading as soon as the status no longer starts with "loading ".
proc draw_loading {
    ld_tick++;
    fill -10, LOAD_Y, STAGE_W + 20, LOAD_H, C_TRACK;      # starts and ends off stage so the screen edges are square
    if ld_pct >= 0 {
        local pw = STAGE_W * ld_pct / 100 + 10;
        if pw < LOAD_H + 10 {
            pw = LOAD_H + 10;
        }
        fill -10, LOAD_Y, pw, LOAD_H, C_PROG;
    } else {
        local sx = (ld_tick * LOAD_STEP) % (STAGE_W + LOAD_SEG) - LOAD_SEG;
        local ex = sx + LOAD_SEG;
        if sx < 0 {
            sx = 0;
        }
        if ex > STAGE_W {
            ex = STAGE_W;
        }
        if ex - sx >= LOAD_H {
            fill sx, LOAD_Y, ex - sx, LOAD_H, C_PROG;
        }
    }
    draw_button B_FIELD;
}

proc clear_loading {
    fill -10, LOAD_Y - 1, STAGE_W + 20, LOAD_H + 2, C_BAR;       # one row more than the bar on each side (strokes feather ~12% into the next row), still ending 1 px above the page: a stroke ending exactly at y = BAR bleeds into page row 0
    draw_button B_FIELD;
}

proc draw_chrome {
    chrome_dirty = 0;
    field_dirty = 0;
    fill -60, 0, STAGE_W + 120, BAR, C_BAR;
    local i = 1;
    repeat length btn_x {
        draw_button i;
        i++;
    }
    ld_t = 0;               # a loading bar in progress is drawn again right away
}

# The TurboWarp fallback screen: running in TurboWarp but no frame arrived. This screen is COMMON at
# launch (sessions are limited, the server may be restarting), so it speaks to a normal user: what
# happened, that it retries by itself, and what to do if it does not clear. The server's own status
# line ("server full (4/4 sessions in use)", "loading 40% ...") is shown live at the bottom -- it is
# the one thing that tells busy and broken apart. (The scratch.mit.edu counterpart is the static
# instruction screen, draw_scratch_instructions: Scratch's cloud reaches nothing useful, so there
# the project simply points visitors at the plain TurboWarp link.)
proc show_fallback {
    fallback = 1;
    erase_all;
    fill -60, 0, STAGE_W + 120, STAGE_H, C_FALLBACK;
    text_center 210, "Connecting to the browser server...", 2;
    text_center 290, "This usually takes less than a minute.", 1;
    text_center 325, "Still here? All the sessions are probably busy right now --", 1;
    text_center 360, "wait a couple of minutes and reload the page.", 1;
    fb_st = "";
    draw_fb_status;
}

# The live status line at the bottom of the fallback screen: the server's own words (☁ st) -- "server full (4/4
# sessions in use)", "loading 40% ...", "browser session ended; reconnecting...". Hidden while st only carries the
# idle greeting, which says nothing a user can act on. Fills its band first: a previous line has to be erased.
proc draw_fb_status {
    fill -10, 418, STAGE_W + 20, 44, C_FALLBACK;
    if not (st == "" or st == "0" or st == "waiting for the project...") {
        text_center 440, st, 1;
    }
    draw_claim_lines;
}

# The claim lines UNDER the live status on the (TurboWarp) fallback screen, docs/claiming.md "Claim from
# within the project": the hint appears while the server's own status says every slot is taken, and the
# personal link (☁ link, copied into my_link) shows once one was minted -- the cloud value and this copy
# both survive reconnects and green flags, so a link claimed earlier keeps being offered. Fills its band
# first: previous lines have to be erased. While a link is on screen the URL field shows it too (the
# server answers the `c` event on ☁ st as well), for the moments the project is already connected.
# PEN shows the MIRROR link only, deliberately (docs/claiming.md "The two links"): the TurboWarp link
# (☁ l2) is hundreds of characters -- unreadable and uncopyable as a pen line; the copy_link monitor
# lists both, selectable (the render loop's link/l2 watcher rebuilds it).
proc draw_claim_lines {
    if tw_ok == 1 and demo_mode == 0 {      # the Scratch instructions screen and the demo tour own their own pixels
        fill -10, 466, STAGE_W + 20, 78, C_FALLBACK;
        if "full" in st or "busy" in st {
            text_center 488, "press C to claim a session", 1;
        }
        if my_link != "" and my_link != "0" {
            text 12, 520, "your link: " & my_link, 1, 116, 0;
        }
    }
}

# ------------------------------------------ demo mode (docs/demo-mode.md) --------------------------------
# On scratch.mit.edu ($tw_is_turbowarp = 0) the cloud variables cannot reach a companion server: Scratch's cloud is
# 256-digit numeric variables on Scratch's own servers only, so browsing is impossible there. Instead of the old
# "open in TurboWarp" screen the project plays a canned tour (demo-frames.gs, generated by tools/demo/gen.mjs with
# the production encoder): each frame is decoded and drawn by the SAME draw_frame that renders live frames, and the
# URL field shows the fake page's URL. Space or a click advances; the tour loops. The last screen is drawn in code
# so it can carry the live link (tw_link). Everything here is inert in TurboWarp: the tour is entered only when
# tw_ok == 0, or through the "demo" broadcast, which exists ONLY so the e2e test can force the tour inside TurboWarp
# (tw_ok == 1 there) and screenshot it.
proc demo_field {
    # The URL field showing the fake page's URL: a copy of draw_button B_FIELD reading demo_st, so the demo never
    # writes the cloud variable `st` (on scratch.mit.edu that write would go nowhere; keep the demo off the cloud).
    fill btn_x[B_FIELD], BTN_Y, btn_w[B_FIELD], BTN_H, C_FIELD;
    text btn_x[B_FIELD] + 12, BTN_Y + 8, demo_st, 1, floor((btn_w[B_FIELD] - 24) / 8), 0;
}

proc demo_wait {
    # A click that landed while the previous frame was still drawing has already set demo_go: it counts now.
    until demo_go == 1 {
        wait 0.05;
    }
    demo_go = 0;
}

# The end card, drawn in code (a frame payload cannot contain the live link variable).
proc demo_cta {
    erase_all;
    fill -60, 0, STAGE_W + 120, STAGE_H, C_FALLBACK;
    text_center 210, "This was a recording.", 2;
    text_center 280, "The real browser needs TurboWarp and a", 1;
    text_center 306, "companion server on your computer.", 1;
    text_center 356, "Open it in TurboWarp:", 1;
    text_center 396, tw_link, 2;
}

proc demo_run {
    demo_mode = 1;
    fallback = 1;       # also silences the main render loop's drawing: on the "demo" broadcast seam the loop runs
                        # alongside (TurboWarp), and fallback = 1 keeps it off the screen (see mouse_poll / onflag)
    monitor_hide;       # the tour owns every pixel: no claim monitor on top of it
    set_scene DEMO_W;
    cur_w = scene_w;
    cur_h = scene_h;
    cur_k = k;
    mismatch_t = 0;
    demo_i = 1;
    forever {
        demo_st = demo_url[demo_i];
        fdata = demo_frames[demo_i];
        draw_frame;     # a full frame with the clear flag: erase_all + draw_chrome + the whole page
        demo_field;
        demo_wait;
        demo_i++;
        if demo_i > length demo_frames {
            demo_cta;
            demo_wait;
            demo_i = 1;     # the tour loops until the tab is closed
        }
    }
}

# Test-only seam (docs/demo-mode.md): the e2e runs in TurboWarp where $tw_is_turbowarp is true, so it triggers the
# tour with vm.runtime.startHats("eventwhenbroadcastreceived", {NAME: "demo"}). Nothing else ever broadcasts "demo".
on "demo" {
    if tw_ok == 1 {
        demo_run;
    }
}

# ------------------- scratch.mit.edu instruction screen (docs/scratch-bridge.md) -----------------------
# On Scratch the cloud variables can never reach the browser server (Scratch's clouddata is
# numeric-only and goes nowhere useful), and claiming through the bridge was DROPPED (it needed a
# Scratch account on the server side and fought Scratch's anti-bot the whole way). The screen is
# therefore a plain pointer: the PLAIN TurboWarp link (no cloud host) lives in the `copy_link`
# list monitor (the ONE selectable, copyable text place on the Scratch player), so a visitor
# copies it, opens it, and the bridge auto-claims a session for them there.

proc draw_scratch_instructions {
    erase_all;
    fill -60, 0, STAGE_W + 120, STAGE_H, C_FALLBACK;
    text_center 150, "Run the browser on TurboWarp", 2;
    text_center 210, "Copy the link below, then open it in", 1;
    text_center 234, "your browser.", 1;
    # the copy_link monitor sits at the bottom left (y 276..352, injected by the bake): leave its band clear
    text_center 372, "The browser will start there - it claims", 1;
    text_center 396, "a session automatically.", 1;
    text_center 430, "Sound works there too.", 1;
}

# ------------------- plain-TurboWarp claim screen (docs/scratch-bridge.md) -----------------------------
# On PLAIN TurboWarp (no cloud_host) the claim thread talks to the bridge through TurboWarp's
# default cloud; when the bridge ANSWERS, this screen takes over the stage and the two personal
# links appear in the `copy_link` list monitor. Never drawn on Scratch (no claiming there) and
# never on a cloud_host TurboWarp (that visitor is already connected to our server).

proc draw_scratch_screen {
    cq_shown = 1;           # this call means the bridge ANSWERED and the claim screen took over the
                            # stage: the render loop must not paint the fallback over it (cq_state
                            # alone cannot tell this -- it survives a green flag)
    erase_all;
    fill -60, 0, STAGE_W + 120, STAGE_H, C_FALLBACK;
    text_center 150, "Get a browser session", 2;
    if cq_state == 1 {
        text_center 250, "claiming a session for you...", 1;
        text_center 300, "your links will appear in the list below.", 1;
        text_center 340, "nothing happening? reload in a minute.", 1;
    } elif cq_state == 2 {
        text_center 250, "your links are in the list - open one", 2;
        text_center 310, "the first opens the browser on turbowarp;", 1;
        text_center 335, "the second is the same session in the browser window.", 1;
    } elif cq_state == 3 {
        # The server told us the slot counts with the busy answer ("0/2 sessions free"): say them
        # and give the estimated wait (the mint refusal's own retry hint, ~30 s). The legacy
        # 26-digit busy answer carries no counts -- keep the old generic wording for it.
        if cr_cap + 0 > 0 {
            text_center 250, cr_free & "/" & cr_cap & " sessions free", 2;
            text_center 310, "try again in ~30 s.", 1;
            text_center 340, "reload the page (or click) to try again.", 1;
        } else {
            text_center 250, "all sessions are busy - try later", 2;
            text_center 310, "reload the page (or click) to try again.", 1;
        }
    } else {
        text_center 250, "claiming a session for you...", 1;
    }
}

# Every symbol is a 2-digit code (10..83) into symtab. dec_pairs decodes digits [from..to] of
# dec_src into dec_out; an out-of-table code contributes nothing (the bridge never sends one).
# An ODD tail (a range that runs off the end of dec_src) contributes nothing either: its last
# "pair" would read dec_src[i + 1] = "" which casts to 0 -- code d * 10 + 0 can still land IN the
# table (e.g. "1" + "" -> 10 = "a") and silently invent a phantom character. Only complete pairs
# whose second digit really exists are decoded.
proc dec_pairs a, b {
    dec_out = "";
    local i = $a;
    repeat floor(($b - $a + 1) / 2) {
        if not (dec_src[i + 1] == "") {
            local code = dec_src[i] * 10 + dec_src[i + 1];
            if code >= 10 and code <= 83 {
                dec_out &= symtab[code - 9];
            }
        }
        i += 2;
    }
}

# Encode the 8-digit nonce into digit pairs (a digit d is code d + 62: the digits sit at table
# index 52..61, after a..z and A..Z) and write the claim request: encode("claim," + nonce). The
# only cloud write the project makes in scratch mode, paced to ~1 per 3 s by the claim loop.
proc cq_send {
    local out = "122110182283";        # encode("claim,") (scratch-bridge-codec.js)
    local i = 1;
    repeat 8 {
        local code = cq_nonce[i] + 62;
        out &= floor(code / 10) & code - floor(code / 10) * 10;
        i++;
    }
    cq = out;
    cq_echo = cq;                      # the read keeps goboscript from dropping `cq`
}

# The copy_link monitor's VISIBILITY, switched at runtime (goboscript compiles `show <list>;` /
# `hide <list>;` to the data_showlist / data_hidelist blocks). The monitor SHOWS while the claim
# screen owns the stage -- waiting, claiming, busy, and once the links arrived (it is the one
# selectable, copyable text place) -- and HIDES the moment browsing actually starts (a frame
# proves the server connected; the render loop calls monitor_hide once then). mon_vis mirrors the
# real visibility because it cannot be read back: every caller switches through these two procs.
proc monitor_show {
    show copy_link;
    mon_vis = 1;
}

proc monitor_hide {
    hide copy_link;
    mon_vis = 0;
}

# The ONLY writer of the copy_link monitor (the render loop's ☁ link watcher is gated to TurboWarp).
# The list is never appended to: it is DELETED and rebuilt from the arguments in one thread step (no
# yield in between, so no other thread can interleave a delete or an add). An empty $item2 adds one
# item. This is what keeps the monitor intentional at all times: one status item while claiming or
# busy, exactly the two links on success, never junk, never a stale mix. Writing it also SHOWS the
# monitor: everything we ever write here is meant to be seen (waiting / claiming / busy / links);
# the connected state hides it elsewhere (monitor_hide from the render loop).
proc cq_show_list item1, item2 {
    monitor_show;
    delete copy_link;
    add $item1 to copy_link;
    if $item2 != "" {
        add $item2 to copy_link;
    }
}

# A fresh attempt: new nonce (8 RANDOM digits, no zero lead), the monitor reset, and the current
# `cr` marked seen so a stale answer from another visitor is ignored.
# The nonce must be random() per session -- the old timer-derived formula COLLIDED: every fresh page
# runs its first claim at timer ~= FALLBACK_SECS, so every visitor's first "random" nonce was the
# same few values (100139xx...) and the bridge's one-claim-per-nonce dedupe silently ATE the claims
# of everyone who loaded the page after someone else (verified live 2026-12: a second visitor sat on
# "claiming..." forever while the bridge logged "already answered"). random() is Math.random per
# session on both Scratch and TurboWarp, so two visitors collide with probability ~1e-8.
proc cq_restart {
    cq_cnt++;
    cq_nonce = random(1, 9);
    repeat 7 {
        cq_nonce &= random(0, 9);
    }
    cr_kind = "";
    cr_link_done = 0;
    cr_mirror_done = 0;
    link_tw = "";
    link_mirror = "";
    delete cr_chunks;
    cq_seen = cr;
    cq_n = 0;
    cq_t = 0;
    cq_state = 1;
    cq_show_list "claiming a session...", "";
    cq_send;
}

# One parsed `cr` message (cr_kw / cr_nonce / cr_part / cr_total / cr_pay set by the poll).
proc cr_handle {
    if cr_nonce == cq_nonce and cq_state == 1 {
        if cr_kw == "busy" {
            cq_state = 3;
            # The busy answer carries the server's own counts ("0/2 sessions free", from the mint
            # refusal) when it is the 36-digit shape; the legacy 26-digit one leaves cr_cap = 0 and
            # the screen keeps the generic wording. The ~30 s retry hint is the server's own pacing
            # wisdom (a slot frees when someone leaves; the project re-asks on a click anyway).
            if cr_cap + 0 > 0 {
                cq_show_list cr_free & "/" & cr_cap & " sessions free - try again in ~30 s", "";
            } else {
                cq_show_list "all sessions are busy - try later", "";
            }
            draw_scratch_screen;
        } else {
            # Each answer kind collects separately: a new kind (link -> mirror) starts a fresh list.
            if cr_kw != cr_kind {
                cr_kind = cr_kw;
                delete cr_chunks;
            }
            # A kind that already completed is DONE: a replayed or duplicated answer for the same
            # kind is dropped here, so nothing can ever be added twice.
            local collecting = 0;
            if cr_kw == "link" and cr_link_done == 0 {
                collecting = 1;
            }
            if cr_kw == "mirror" and cr_mirror_done == 0 {
                collecting = 1;
            }
            if collecting == 1 {
                # Chunks arrive IN ORDER (the bridge paces every write), so ONLY the next expected
                # part is accepted -- a duplicate or out-of-order chunk is dropped, never appended.
                # A fresh part 1 RESETS the collection ("last part 1 wins"): junk `cr` writes are a
                # documented reality of a public cloud variable (docs/scratch-bridge.md "Trust"), and
                # a junk part 1 that slipped in before the bridge's real one must not poison the
                # assembled link -- the bridge's own part 1 (it paces its writes, so it comes later)
                # starts the kind over. Each chunk arrives DECODED (cr_pay), so completing is a plain
                # text join.
                if cr_part == 1 {
                    delete cr_chunks;
                }
                if cr_part == length cr_chunks + 1 {
                    add cr_pay to cr_chunks;
                    if length cr_chunks == cr_total {
                        scr_join = "";
                        local i = 1;
                        repeat cr_total {
                            scr_join &= cr_chunks[i];
                            i++;
                        }
                        # An empty assembly (an empty payload chunk for our nonce, written by a troll)
                        # must not consume the kind's one completion: only a real link marks it done.
                        if scr_join != "" {
                            if cr_kw == "link" {
                                cr_link_done = 1;
                                link_tw = scr_join;
                            } else {
                                cr_mirror_done = 1;
                                link_mirror = scr_join;
                            }
                        }
                    }
                }
            }
            # The monitor is REBUILT from state after every completion -- TurboWarp link first,
            # mirror second -- and only when a link actually exists (the "claiming..." stub stays
            # untouched while nothing has arrived yet).
            if link_tw != "" {
                cq_show_list link_tw, link_mirror;
            } elif link_mirror != "" {
                cq_show_list link_mirror, "";
            }
            # Both kinds done? The bridge writes the TurboWarp link FIRST, then the mirror, so
            # the screen shows success only when BOTH links are decoded.
            if link_tw != "" and link_mirror != "" {
                cq_state = 2;
                draw_scratch_screen;
            }
        }
    }
}

# Parse the raw `cr` value positionally (docs/scratch-bridge.md "Message framing"): the first 10
# digits identify the keyword ("link," / "busy," / the "mirro" head of "mirror,"), then the fixed
# offsets per kind, then the payload digits to the end. The "," separators are VALIDATED at their
# fixed positions (each is code 83): anyone can write junk into `cr`, and a value that does not
# match the framing EXACTLY must be ignored, never half-decoded into a phantom link.
proc cr_parse {
    local head = cr[1] & cr[2] & cr[3] & cr[4] & cr[5] & cr[6] & cr[7] & cr[8] & cr[9] & cr[10];
    cr_kw = "";
    cr_nonce = "";
    cr_part = 0;
    cr_total = 0;
    cr_pay = "";
    dec_src = cr;
    if head == "2118232083" and length cr >= 37 {           # encode("link,")
        dec_pairs 27, 28;                                   # the "," after the nonce
        if dec_out == "," {
            dec_pairs 31, 32;                               # the "," after the part
            if dec_out == "," {
                dec_pairs 35, 36;                           # the "," after the total
                if dec_out == "," {
                    dec_pairs 11, 26;
                    cr_nonce = dec_out;
                    dec_pairs 29, 30;
                    cr_part = dec_out + 0;
                    dec_pairs 33, 34;
                    cr_total = dec_out + 0;
                    cr_kw = "link";
                    dec_src = cr;
                    dec_pairs 37, length cr;
                    cr_pay = dec_out;
                }
            }
        }
    } elif head == "1130283483" and length cr == 26 {       # encode("busy,") - legacy, no counts
        dec_pairs 11, 26;
        cr_nonce = dec_out;
        cr_free = "0";
        cr_cap = "0";
        cr_kw = "busy";
    } elif head == "1130283483" and length cr == 36 {       # encode("busy," + nonce + ",f,c,")
        # The busy answer WITH the server's slot counts -- the same framing as a link answer
        # (keyword + nonce + three 1-digit fields, comma-validated). A value that does not match
        # EXACTLY is ignored (junk `cr` writes are a documented reality), never half-parsed.
        dec_pairs 27, 28;                                   # the "," after the nonce
        if dec_out == "," {
            dec_pairs 29, 30;
            cr_free = dec_out;                              # free slots when the mint was refused (0)
            dec_pairs 31, 32;
            if dec_out == "," {
                dec_pairs 33, 34;
                cr_cap = dec_out;                           # the server's slot capacity (e.g. 2)
                dec_pairs 35, 36;
                if dec_out == "," {
                    dec_pairs 11, 26;
                    cr_nonce = dec_out;
                    cr_kw = "busy";
                } else {
                    cr_cap = "0";
                }
            }
        }
    } elif head == "2218272724" and length cr >= 41 {       # encode("mirro") - head of "mirror,"
        dec_pairs 31, 32;
        if dec_out == "," {
            dec_pairs 35, 36;
            if dec_out == "," {
                dec_pairs 39, 40;
                if dec_out == "," {
                    dec_pairs 15, 30;
                    cr_nonce = dec_out;
                    dec_pairs 33, 34;
                    cr_part = dec_out + 0;
                    dec_pairs 37, 38;
                    cr_total = dec_out + 0;
                    cr_kw = "mirror";
                    dec_src = cr;
                    dec_pairs 41, length cr;
                    cr_pay = dec_out;
                }
            }
        }
    }
    if cr_kw != "" {
        cr_handle;
    }
}

# The claim loop's per-pass step (runs ONLY on scratch.mit.edu; see the second onflag thread).
proc scratch_claim {
    if cq_state == 0 {
        cq_restart;                        # fresh page load
    } elif cq_state == 3 {
        if mouse_down() {
            cq_state = 0;                  # a click on the busy screen retries
        }
    }
    cq_echo = cq;                          # the read keeps goboscript from dropping `cq`
    if cq_state == 1 {
        # Change detection MUST compare as STRINGS (the "x" & prefix makes both operands non-numeric).
        # A bare `cr == cq_seen` goes through Scratch's NUMERIC comparison: two long digit strings
        # (the 256-digit link chunks differ only at digit 29) parse to the SAME double -- chunk 2
        # then looks "unchanged" and is silently skipped, so the multi-chunk TurboWarp link never
        # assembles (verified live 2026-12; the mirror, a different length, always got through).
        if not ("x" & cr == "x" & cq_seen) {
            cq_seen = cr;
            cr_parse;                      # -> cr_handle on a well-formed message
        }
        if timer() - cq_t > 3 {
            cq_t = timer();
            cq_n++;
            if cq_n > 10 {
                cq_restart;                # ~30 s without an answer: escape a stuck nonce
            } else {
                cq_send;
            }
        }
    }
}

# Frame n lives in slot n mod RING_K (one cloud variable per slot). Copy it into fdata (strings are immutable: this is a
# reference, not a copy of the digits). Every slot variable must be READ here or goboscript deletes it. Add a branch per slot
# when RING_K grows (and a `cloud f<n>;` in stage.gs; the project may have at most 10 cloud variables: RING_K <= 7).
proc load_slot n {
    local slot = $n % RING_K;
    if slot == 1 {
        fdata = f1;
    } elif slot == 2 {
        fdata = f2;
    } else {
        fdata = f0;
    }
}

# Decode and draw the frame in fdata (docs/protocol.md "Frame payload"). Pure positional digit extraction.
proc draw_frame {
    local n = length fdata;
    local ver = fdata[1];
    local fw = (fdata[2] & fdata[3] & fdata[4] & fdata[5]) + 0;
    local fh = (fdata[6] & fdata[7] & fdata[8] & fdata[9]) + 0;
    local flags = fdata[10];
    if ver == 1 and fw > 0 and fh > 0 {
        cur_w = fw;
        cur_h = fh;
        cur_k = STAGE_W / fw;
        # flags bit2 (value 4) = FLAG_SELFCONTAINED (docs/protocol.md "Frame payload"): this frame alone reproduces the
        # complete picture. It needs no draw-time handling here -- its runs are drawn like any other frame's -- the
        # RENDER LOOP reads it (fdata[10] > 3) to skip a backlog of waiting frames straight to the newest one. The old
        # stage-hint/adopt logic that used to live at this spot was removed with the auto policy it served
        # (docs/protocol.md "Quality settings (v1.5)": only a project `x` event changes the scene size).
        # A frame whose size is not the size we asked for (a stale frame from before a Small/Full switch, or a server race)
        # starts a timer; the main loop re-asks if it persists. A frame of the right size clears it.
        if fw != scene_w {
            if mismatch_t == 0 {
                mismatch_t = timer() + 0.001;
            }
        } else {
            mismatch_t = 0;
        }
        if flags % 2 == 1 {
            erase_all;
            draw_chrome;        # chrome FIRST so that the page, drawn after, wins any anti-aliasing at the bar edge
        }
        local i = 11;
        local c = 0;
        local gh = 0;
        local cnt = 0;
        local r = 0;
        local x = 0;
        local y = 0;
        local w = 0;
        local cy = 0;
        local ytop = STAGE_H / 2 - BAR;
        local kk = cur_k;
        local gy0 = 0;
        local gx0 = 0;
        local gx1 = 0;
        until i > n {
            # Digits are read with ARITHMETIC (fdata[i] * 1000 + fdata[i + 1] * 100 ...), not by joining characters into a string and
            # parsing it: 2.5 to 3.5x cheaper per rect in the compiled VM, identical result (docs/scratch-optimization.md).
            # The colour stays a joined string because set_pen_color takes it as is.
            c = fdata[i] & fdata[i + 1] & fdata[i + 2] & fdata[i + 3] & fdata[i + 4] & fdata[i + 5] & fdata[i + 6] & fdata[i + 7];
            gh = fdata[i + 8] * 1000 + fdata[i + 9] * 100 + fdata[i + 10] * 10 + fdata[i + 11];
            cnt = fdata[i + 12] * 10000 + fdata[i + 13] * 1000 + fdata[i + 14] * 100 + fdata[i + 15] * 10 + fdata[i + 16];
            i += 17;
            r = gh / 2;
            # the settings panel in scene px (for clipping while it is open): stage px / k, page-area y (minus the bar)
            menu_mx0 = floor(MENU_X / kk);
            menu_mx1 = ceil((MENU_X + MENU_W) / kk);
            menu_my0 = floor((MENU_Y - BAR) / kk);
            menu_my1 = ceil((MENU_Y + MENU_H - BAR) / kk);
            # per-group constants hoisted out of the per-run loop
            gy0 = ytop - (r - OY) * kk;
            gx0 = (r + OX) * kk - STAGE_W / 2;
            gx1 = (OX - r + EXTR) * kk - STAGE_W / 2;
            set_pen_color c;
            set_pen_size (gh + SZ) * kk;
            repeat cnt {
                x = fdata[i + 0] * 1000 + fdata[i + 1] * 100 + fdata[i + 2] * 10 + fdata[i + 3];
                y = fdata[i + 4] * 1000 + fdata[i + 5] * 100 + fdata[i + 6] * 10 + fdata[i + 7];
                w = fdata[i + 8] * 1000 + fdata[i + 9] * 100 + fdata[i + 10] * 10 + fdata[i + 11];
                i += 12;
                cy = gy0 - y * kk;
                # While the settings panel is open the covered runs are NOT drawn at all (user request: don't even attempt
                # to draw under the panel). A run straddling a panel edge is drawn clipped to its visible part(s). When the
                # panel closes, menu_close asks for a full frame (the pixels under it are stale by then).
                if menu_open == 1 and y >= menu_my0 and y < menu_my1 and x < menu_mx1 and x + w > menu_mx0 {
                    # the left part (up to the panel)
                    if x < menu_mx0 {
                        run_w = menu_mx0 - x;
                        goto x * kk + gx0, cy;
                        pen_down;
                        if run_w != gh {
                            goto (x + run_w) * kk + gx1, cy;
                        }
                        pen_up;
                    }
                    # the right part (after the panel)
                    if x + w > menu_mx1 {
                        run_w = x + w - menu_mx1;
                        goto menu_mx1 * kk + gx0, cy;
                        pen_down;
                        if run_w != gh {
                            goto (menu_mx1 + run_w) * kk + gx1, cy;
                        }
                        pen_up;
                    }
                } else {
                    goto x * kk + gx0, cy;
                    pen_down;
                    # A run exactly as wide as it is tall (84-89% of runs on text pages are 1 px wide) is just the dot drawn by
                    # pen_down: skip the second pen instance. Same pixels, ~40% fewer strokes (docs/research-3d-game.md).
                    if w != gh {
                        goto (x + w) * kk + gx1, cy;
                    }
                    pen_up;
                }
            }
        }
    }
}

# ------------------------------------------ thread A: render loop ---------------------------------------
onflag {
    tunables;
    hide;
    pen_up;
    erase_all;
    mon_vis = 0;
    monitor_hide;           # a previous run may have left the claim monitor visible: hidden until
                            # something owns it again (the Scratch branch below, or the claim
                            # thread's first cq_show_list)
    cq_shown = 0;           # a fresh run: the claim screen has NOT taken over the stage yet
    tw_ok = $tw_is_turbowarp;
    fallback = 0;
    got_frame = 0;
    chrome_dirty = 1;
    shown_st = 0;
    field_dirty = 0;
    delete evq;
    delete evk_q;
    last_is_ack = 0;
    zoom_i = ZOOM_100;      # a restart resets the zoom: the `h` below makes the server go back to 100 as well
    zoom_pct = 100;
    zoom_dirty = 0;
    sw_dirty = 0;
    video_mode = 0;         # a restart goes back to normal mode (the server resets its own video mode on a restarted `h`)
    menu_open = 0;          # the settings panel starts closed; the quality settings go back to the v1.4 recipe
    menu_dirty = 0;
    audio_on = 0;           # a restart starts with audio off (the extension sees au,0 and stops)
    colours_i = 3;          # 256 colours = full (no posterise in normal mode)
    jpegq_i = 2;            # JPEG q70
    det_i = 2;              # Full
    detail_manual = 0;
    m_down = 0;
    m_page = 0;
    m_sx = -1000;
    m_sy = -1000;
    m_t = 0;
    press_t = -10;
    hat_pending = 0;
    demo_mode = 0;
    demo_go = 0;
    ld_on = 0;
    ld_pct = -1;
    ld_t = 0;
    ld_tick = 0;
    set_scene FULL_W;
    cur_w = scene_w;
    cur_h = scene_h;
    cur_k = k;
    last = seq;                     # ignore a frame left over from an earlier run; the server answers our hello
    reset_timer;
    if tw_ok == 0 {
        # scratch.mit.edu: NO claiming at all (the bridge path was dropped -- Scratch's cloud can
        # never reach the server, and the bridge no longer keeps a Scratch session). The
        # instruction screen owns the stage and the copy_link monitor carries the PLAIN TurboWarp
        # link as selectable DOM text: copy, open, and the bridge auto-claims there.
        fallback = 1;
        delete copy_link;
        add tw_link_full to copy_link;
        monitor_show;           # the bake also ships the monitor visible; keep the runtime state in step
        draw_scratch_instructions;
    }
    send_hello;
    forever {
        if seq != last {
            target = seq;
            if target < last {
                # The server counts again from 0: it restarted (or we did: `last` was taken from the old run's seq). Nothing is
                # lost, there is just nothing before frame 1. With no frame yet, the hello-retry timer asks the server again.
                last = 0;
                got_frame = 0;
            }
            jump = target - last;
            if jump >= 1 {
                # NEWEST-FRAME-WINS (docs/pipeline.md): peek at the NEWEST waiting frame FIRST. Its slot still holds it
                # (frame n lives in slot n mod RING_K until frame n+RING_K is written, and nothing beyond seq exists). If it
                # is self-contained (flags bit2, docs/protocol.md "Frame payload" -- every video-tier frame, and a
                # single-payload full capture in any mode), it can be drawn WITHOUT the frames before it: ack the whole
                # backlog (cumulative, one event -- this opens the server's window at once, and `fdata` keeps a reference to
                # the payload while later writes reuse the slots), then draw ONLY the newest frame. The user's ask: "finish
                # drawing the current frame, then skip straight to the newest complete frame" -- no stale backlog replayed,
                # and no `x` resync either, because nothing is missing.
                load_slot target;
                if fdata[10] > 3 {
                    last = target;
                    got_frame = 1;
                    last_frame_t = timer();
                    push_event "a," & last, 1;
                    if fallback == 1 {
                        fallback = 0;
                        erase_all;
                        draw_chrome;
                    }
                    draw_frame;
                    if menu_open == 1 {
                        menu_dirty = 1;     # the frame drew underneath the panel: repaint the panel on top
                    }
                } elif jump < RING_K {
                    # Diffs must be applied in order: draw EVERY frame from last+1 to seq. Slot n mod RING_K still holds
                    # frame n (the server writes frame m only after frame m-(RING_K-1) was acked). Ack each one (cumulative,
                    # the newest ack replaces an older one in the event list), so a long batch frees window while it draws.
                    if fallback == 1 {
                        fallback = 0;
                        erase_all;
                        draw_chrome;
                    }
                    repeat jump {
                        last++;
                        load_slot last;
                        got_frame = 1;
                        last_frame_t = timer();
                        draw_frame;
                        push_event "a," & last, 1;
                    }
                    if menu_open == 1 {
                        menu_dirty = 1;     # the frame drew underneath the panel: repaint the panel on top
                    }
                } else {
                    # More than RING_K-1 frames behind AND the newest frame is a diff: the slots of the in-between frames are
                    # overwritten and diffs cannot be applied out of order, so draw NOTHING, skip to the newest seq, ack it
                    # (the server must not wait for frames nobody will draw) and ask for a full frame. `last` in the event
                    # tells the server which frames we have consumed.
                    last = target;
                    push_event "a," & last, 1;
                    send_event "x," & scene_w & "," & scene_h & "," & last;
                }
            }
        }
        # Self-heal: the picture on screen is not the size we asked for and has been that way for MISMATCH_SECS. Ask again.
        # (The server ignores a repeat while it is already sending that size, so this cannot start a storm.)
        if mismatch_t > 0 {
            if timer() - mismatch_t > MISMATCH_SECS {
                send_event "x," & scene_w & "," & scene_h & "," & last;
                mismatch_t = timer() + 0.001;
            }
        }
        if got_frame == 1 and timer() - last_frame_t > KEEPALIVE_SECS {
            # Frames WERE flowing and stopped: the socket died in the background (mobile sleep, server restart, network blip)
            # and TurboWarp silently reconnected to a fresh session. Re-hello forever until frames flow again (docs/protocol.md
            # makes `h` idempotent: a healthy server ignores a repeat, a fresh session answers with a full frame). send_hello
            # re-announces the zoom when it is not 100 (a fresh session would otherwise lose it).
            send_hello;
            last_frame_t = timer();
        }
        if got_frame == 0 {
            if timer() - hello_t > HELLO_RETRY {
                send_hello;
                if zoom_pct != 100 {
                    send_event "z," & zoom_pct;     # `h` resets the zoom on the server
                }
            }
            if tw_ok == 0 or timer() > FALLBACK_SECS {
                # On Scratch the instruction screen owns the stage (fallback was set to 1 at the
                # flag). On TurboWarp the fallback appears after FALLBACK_SECS -- UNLESS the bridge
                # has already ANSWERED the early claim during THIS RUN (cq_shown): then the claim
                # screen owns the stage and must not be painted over. (cq_state alone cannot tell:
                # it survives a green flag -- a reloaded plain-TurboWarp page with links from the
                # previous run must still get its fallback screen.)
                if fallback == 0 and not (tw_ok == 1 and cq_shown == 1) {
                    show_fallback;
                }
            }
        }
        if st != shown_st {
            shown_st = st;
            field_dirty = 1;
            parse_loading;
        }
        if tw_ok == 1 and fallback == 1 and fb_st != st {
            # TurboWarp only: without a server (Scratch screen, tw_ok == 0) the status never says anything,
            # and draw_fb_status's band fill (y 418..462) would erase the bottom instruction line (y 415..431).
            fb_st = st;
            draw_fb_status;         # the server said something new while we wait ("server full", "loading 40% ...")
        }
        if tw_ok == 1 and (link != my_link or l2 != my_l2) {
            my_link = link;         # the server minted (or refreshed) our personal link (☁ link, docs/claiming.md)
                                    # TurboWarp ONLY: on scratch.mit.edu ☁ link never carries anything (it stays
                                    # "0"), and this delete + add would clobber the instruction screen's
                                    # monitor contents (the full link the visitor is meant to copy).
            my_l2 = l2;             # the mint's SECOND link (☁ l2), the TurboWarp share link -- the same
                                    # claimLinks frame carries both; TurboWarp applies one frame in one
                                    # task, so both are fresh here
            if (my_link != "" and my_link != "0") or (my_l2 != "" and my_l2 != "0") {
                delete copy_link;
                if my_l2 != "" and my_l2 != "0" {
                    add my_l2 to copy_link;     # the TurboWarp link FIRST (user order: [TurboWarp, mirror])
                }
                if my_link != "" and my_link != "0" {
                    add my_link to copy_link;   # then the mirror link; the `copy_link` list monitor (visible
                                                # on the Scratch build) is DOM text: the one place a visitor
                                                # can select and copy the minted links
                }
                if fallback == 1 {
                    draw_claim_lines;   # show the link under the status (when connected, the URL field shows st instead)
                }
            }
        }
        if got_frame == 1 and mon_vis == 1 {
            # Browsing has started (a frame proves the server connected us): the claim monitor's
            # job is done -- hide it (user request: the copy_link monitor must not sit on the stage
            # while the browser is in use; it comes back with the next claim screen, cq_show_list).
            monitor_hide;
        }
        mouse_poll;
        key_poll;
        if fallback == 0 {
            if chrome_dirty == 1 {
                draw_chrome;
            } else {
                if ld_on == 1 {
                    if timer() - ld_t >= LOAD_PERIOD {
                        ld_t = timer();
                        field_dirty = 0;
                        draw_loading;
                    }
                }
                if field_dirty == 1 {
                    field_dirty = 0;
                    draw_button B_FIELD;
                }
                if zoom_dirty == 1 {
                    zoom_dirty = 0;
                    draw_button B_ZPCT;
                }
                if menu_open == 1 and menu_dirty == 1 {
                    menu_dirty = 0;
                    draw_menu;
                }
            }
        }
    }
}

# Does the status start with "loading "? (docs/protocol.md "Status"; `loading 40% https://...` carries a percentage.)
# Runs only when st changed. Turning it off erases the bar at once; turning it on is drawn by the next loop pass.
proc parse_loading {
    local was = ld_on;
    ld_on = 0;
    ld_pct = -1;
    local head = st[1] & st[2] & st[3] & st[4] & st[5] & st[6] & st[7] & st[8];
    if head == "loading " {
        ld_on = 1;
        local j = 9;
        local v = 0;
        until not (st[j] >= 0 and st[j] <= 9) or j > 12 {
            v = v * 10 + st[j];
            j++;
        }
        if j > 9 and st[j] == "%" {
            ld_pct = v;
            if ld_pct > 100 {
                ld_pct = 100;
            }
        }
        ld_t = 0;
    }
    if was == 1 and ld_on == 0 {
        if fallback == 0 {
            clear_loading;
        }
    }
}

# ------------------------------------------ mouse: polled in the render loop ----------------------------
# Page input (docs/protocol.md "Mouse input (v1.2)"). A hat like "when stage clicked" cannot see a drag, so the render loop
# polls mouse_down() / mouse_x() / mouse_y() once per pass (the loop runs many passes per frame when idle, and at least one between
# two frames of a stream) and finds the edges itself:
#   press edge   on the page  -> `d,x,y`, remembers m_page = 1;  on the bar -> nothing (bar_click in the click thread handles it)
#   release edge, m_page = 1  -> `u,x,y` (wherever the pointer is now: clamped into the scene, so a drag that left the page area
#                                or the stage still ends with its `u`)
#   otherwise, when the position (scene px) differs by >= MOVE_MIN in x or y from the last one sent (d/m/u) and MOVE_PERIOD has
#   passed since the last `m`: `m,x,y`. While a page press is held (clamped, so the drag keeps going outside the page) and also
#   with no button down while the pointer is inside the page area (hover). Only the newest position is ever sent.
# No `m` is sent while a frame is being drawn simply because this runs on the same thread, between frames.
# A press AND release that both happen between two polls (the loop was busy drawing a big frame) is invisible to the poll, so the
# click hat (thread B) also notes the click (hat_pending). If the poll did not see a press edge within HAT_GRACE of the hat, the
# whole click is sent now as `d` + `u` at the hat's position. TurboWarp quirk: the pointer at stage x = 0 exactly (the leftmost
# column) does not start the click hat, but mouse_down() still reports it.
# Scene px of a UI position, clamped into the frame on screen (uses what the user sees: cur_w / cur_h / cur_k).
proc scene_pos ux, uy {
    pos_x = floor($ux / cur_k);
    pos_y = floor(($uy - BAR) / cur_k);
    if pos_x < 0 {
        pos_x = 0;
    }
    if pos_y < 0 {
        pos_y = 0;
    }
    if pos_x >= cur_w {
        pos_x = cur_w - 1;
    }
    if pos_y >= cur_h {
        pos_y = cur_h - 1;
    }
}

proc send_mouse type, ux, uy {
    scene_pos $ux, $uy;
    send_event $type & "," & pos_x & "," & pos_y;
    m_sx = pos_x;
    m_sy = pos_y;
}

proc mouse_poll {
    local now = 0;
    if mouse_down() {
        now = 1;
    }
    local ux = mouse_x() + STAGE_W / 2;
    local uy = STAGE_H / 2 - mouse_y();
    if fallback == 1 {
        m_page = 0;
        hat_pending = 0;
    } else {
        if now == 1 and m_down == 0 {
            press_t = timer();
            m_page = 0;
            menu_hit ux, uy;    # menu_in: is the press on the settings panel?
            if menu_open == 1 and menu_in == 1 {
                # A press on the settings panel is a menu action, never a page click (and never a d to the page).
                menu_click ux, uy;
            } elif uy >= BAR {
                m_page = 1;
                send_mouse "d", ux, uy;
                m_t = timer();
            }
        } elif now == 0 and m_down == 1 {
            if m_page == 1 {
                send_mouse "u", ux, uy;
                m_page = 0;
            }
        } else {
            local want = 0;
            if m_page == 1 {
                want = 1;
            } elif now == 0 and uy >= BAR and ux > 0 and ux < STAGE_W and uy < STAGE_H {
                want = 1;       # hover; the edges of the stage are where TurboWarp clamps a pointer that has left it
                menu_hit ux, uy;
                if menu_open == 1 and menu_in == 1 {
                    want = 0;   # the pointer is over the panel: the page must not see hovers through it
                }
            }
            if want == 1 {
                scene_pos ux, uy;
                if timer() - m_t >= MOVE_PERIOD {
                    if abs(pos_x - m_sx) >= MOVE_MIN or abs(pos_y - m_sy) >= MOVE_MIN {
                        send_mouse "m", ux, uy;
                        m_t = timer();
                    }
                }
            }
        }
        if hat_pending == 1 {
            hat_pending = 0;
            if hat_t - press_t > HAT_GRACE {
                menu_hit hat_ux, hat_uy;
                if menu_open == 1 and menu_in == 1 {
                    menu_click hat_ux, hat_uy;  # a press the poll missed, on the panel: it is a menu action
                } else {
                    send_mouse "d", hat_ux, hat_uy;
                    send_mouse "u", hat_ux, hat_uy;
                }
                press_t = hat_t;
            }
        }
    }
    m_down = now;
}

# ------------------------------------------ settings menu (v1.5) -----------------------------------------
# A panel drawn over the page area with the pen + the bitmap font (docs/protocol.md "Quality settings"). Rows of
# "<label>  <value>  -  +": Colours (the posterise palette: 32 / 128 / 256), Quality (JPEG 40 / 70 / 85), Detail (the
# scene size presets -- the old bar's Small | Full switch lives here now), Video (normal / video / video-low, the old
# bar's Video button), Zoom (steppers of its own, the same zoom_to pipeline as the bar's zoom group). A quality change
# sends `q,<colours>,<jpegQ>`; it costs the server one full redraw
# (the picture on the canvas was posterised with the old levels). The panel is drawn ONLY when dirty, never per pass,
# so it cannot slow the render loop; while it is open, a drawn frame marks it dirty again (the frame drew underneath).
# Closing (the X, or the Set button again) needs a full frame to restore the page pixels the panel covered.

proc menu_send_q {
    local c = col_lv[colours_i] + 0;
    local j = q_lv[jpegq_i] + 0;
    send_event "q," & c & "," & j;
}

proc menu_close {
    menu_open = 0;
    # The panel was stamped over the page with the pen: those page pixels are gone. The standard resync (`x`, exactly
    # what a seq jump uses) asks the server for a full frame; the echo rules ignore it when one is already on its way.
    send_event "x," & scene_w & "," & scene_h & "," & last;
}

# Is the point inside the panel? (result in menu_in)
proc menu_hit ux, uy {
    menu_in = 0;
    if $ux >= MENU_X and $ux < MENU_X + MENU_W and $uy >= MENU_Y and $uy < MENU_Y + MENU_H {
        menu_in = 1;
    }
}

# One row of the panel: "<label>  <value pill>  -  +". Zoom (k = 5) has steppers of its own now
# (user request: the row steps the same zoom levels as the bar through the SAME zoom_to pipeline,
# see menu_step 5), so it draws and behaves like every other row. Audio (k = 6) is Off / On:
# - sets Off, + sets On, clicking the value pill toggles.
proc menu_draw_row k {
    mry = MENU_Y + 48 + ($k - 1) * MENU_ROW;
    text MENU_X + MENU_LBL_X, mry + 10, menu_label[$k], 1, 20, 0;
    fill MENU_X + MENU_VAL_X, mry, 130, 36, C_FIELD;
    local v = "";
    if $k == 1 {
        v = col_lv[colours_i] + 0;
    } elif $k == 2 {
        v = q_lv[jpegq_i] + 0;
    } elif $k == 3 {
        v = "Full";
        if det_lv[det_i] + 0 != FULL_W {
            v = "Small";
        }
    } elif $k == 4 {
        v = "Normal";
        if video_mode == 1 {
            v = "Video";
        } elif video_mode == 2 {
            v = "Low";
        }
    } elif $k == 6 {
        # The audio itself is played by the Browser Audio custom extension (docs/audio-impl.md): it can only exist
        # in TurboWarp / the packaged player, NEVER on scratch.mit.edu. The extension asserts the stage variable
        # `audio_ext = 1` every poll (see audio-extension.js), so 0 means it is not running -- say so instead of
        # letting the user toggle a setting that cannot do anything.
        if audio_ext == 1 {
            v = "Off";
            if audio_on == 1 {
                v = "On";
            }
        } else {
            v = "No ext";
            if audio_on == 1 {
                v = "On (no ext)";
            }
        }
    } else {
        v = zoom_pct & "%";
    }
    text MENU_X + MENU_VAL_X + (130 - length v * 8) / 2, mry + 10, v, 1, 20, 0;
    fill MENU_X + MENU_MIN_X, mry, 36, 36, C_BTN;
    text MENU_X + MENU_MIN_X + (36 - 8) / 2, mry + 10, "-", 1, 4, 0;
    fill MENU_X + MENU_PLUS_X, mry, 36, 36, C_BTN;
    text MENU_X + MENU_PLUS_X + (36 - 8) / 2, mry + 10, "+", 1, 4, 0;
}

proc draw_menu {
    menu_dirty = 0;
    # a 2 px border all around (a slightly larger dark rounded rect UNDER the panel) instead of a drop shadow
    fill_bevel MENU_X - 3, MENU_Y - 3, MENU_W + 6, MENU_H + 6, 0x202020, 12, 1;
    fill_bevel MENU_X, MENU_Y, MENU_W, MENU_H, C_FIELD, 10, 1;
    fill_bevel MENU_X, MENU_Y, MENU_W, 40, C_ACTIVE, 10, 0;
    text MENU_X + (MENU_W - length "Settings" * 8) / 2, MENU_Y + 12, "Settings", 1, 20, 1;
    fill MENU_X + MENU_W - 36, MENU_Y + 6, MENU_XBTN, MENU_XBTN, C_XCLOSE;
    text MENU_X + MENU_W - 36 + 10, MENU_Y + 12, "X", 1, 4, 1;
    menu_draw_row 1;
    menu_draw_row 2;
    menu_draw_row 3;
    menu_draw_row 4;
    menu_draw_row 5;
    menu_draw_row 6;
}

# A press inside the panel (menu_hit first). Every action repaints the row (menu_dirty), so the press can land on the
# press edge (mouse_poll) OR come from the click hat's fallback (a press the poll missed) -- never both: the hat
# fallback only fires when the poll saw no press edge within HAT_GRACE.
proc menu_click ux, uy {
    # the X closes
    if $ux >= MENU_X + MENU_W - 36 and $ux < MENU_X + MENU_W - 8 and $uy >= MENU_Y + 6 and $uy < MENU_Y + 6 + MENU_XBTN {
        menu_close;
    } else {
        mry = MENU_Y + 48;
        local k = 1;
        repeat 6 {
            if $uy >= mry and $uy < mry + 36 {
                if $ux >= MENU_X + MENU_MIN_X and $ux < MENU_X + MENU_MIN_X + 36 {
                    menu_step k, 0 - 1;
                } elif $ux >= MENU_X + MENU_PLUS_X and $ux < MENU_X + MENU_PLUS_X + 36 {
                    menu_step k, 1;
                } elif $ux >= MENU_X + MENU_VAL_X and $ux < MENU_X + MENU_VAL_X + 130 and k < 3 {
                    # click the VALUE: type the number directly (the ask box cannot be pre-filled, so the prompt
                    # names the setting and its allowed range; empty answer = keep the current value)
                    menu_edit k;
                } elif $ux >= MENU_X + MENU_VAL_X and $ux < MENU_X + MENU_VAL_X + 130 and k == 6 {
                    menu_step 6, 1;     # the Audio value pill is a toggle
                }
            }
            mry += MENU_ROW;
            k++;
        }
    }
}

# Direct edit of a value (user request: click the number and type it). The ask box cannot be pre-filled, so the
# prompt names the setting and its range; the answer is snapped to the NEAREST allowed level and applied (empty =
# unchanged). Lives in the click thread (ask blocks), like the URL field's flow; the render loop keeps drawing.
proc menu_edit k {
    ask_req = 1;
    if $k == 1 {
        ask "Colours (one of " & col_lv[1] & ".." & col_lv[length col_lv] & "):";
    } else {
        ask "JPEG quality (one of " & q_lv[1] & ".." & q_lv[length q_lv] & "):";
    }
    if answer() != "" {
        # snap to the nearest allowed level (levels are ascending; a linear scan)
        local best = 1;
        local bestd = 999999;
        local lv = col_lv;
        if $k == 2 {
            lv = q_lv;
        }
        local i = 1;
        repeat length lv {
            local d = answer() + 0 - (lv[i] + 0);
            if d < 0 {
                d = 0 - d;
            }
            if d < bestd {
                bestd = d;
                best = i;
            }
            i++;
        }
        if $k == 1 {
            colours_i = best;
        } else {
            jpegq_i = best;
        }
        menu_send_q;
        menu_dirty = 1;
    }
    ask_req = 0;
}

# Step row `k` by `d` (+1 / -1) and send the setting. Rows 1 and 2 both re-send the WHOLE quality setting
# (`q,<colours>,<jpegQ>`), which is one event, applied atomically server-side. Row 3 steps the Detail (scene size)
# presets through the same `x` path as before; row 4 steps the video mode through the same `v` path as before.
proc menu_step k, d {
    if $k == 1 {
        local old_c = colours_i;
        colours_i += $d;
        if colours_i < 1 {
            colours_i = 1;
        }
        if colours_i > length col_lv {
            colours_i = length col_lv;
        }
        if colours_i != old_c {
            menu_send_q;
            menu_dirty = 1;
        }
    } elif $k == 2 {
        local old_q = jpegq_i;
        jpegq_i += $d;
        if jpegq_i < 1 {
            jpegq_i = 1;
        }
        if jpegq_i > length q_lv {
            jpegq_i = length q_lv;
        }
        if jpegq_i != old_q {
            menu_send_q;
            menu_dirty = 1;
        }
    } elif $k == 3 {
        # Detail: step through the scene-size presets (the same `x` path as the old bar switch). The server's
        # auto-adapt stops acting once the user has picked a Detail row by hand (docs/protocol.md "Quality settings").
        detail_manual = 1;
        local old_i = det_i;
        det_i += $d;
        if det_i < 1 {
            det_i = 1;
        }
        if det_i > length det_lv {
            det_i = length det_lv;
        }
        if det_i != old_i {
            set_scene det_lv[det_i] + 0;
            menu_dirty = 1;
            send_event "x," & scene_w & "," & scene_h & "," & last;
        }
    } elif $k == 4 {
        # Video (docs/video-mode.md): the - / + both cycle one way through normal -> video -> video-low -> normal,
        # wrapping at the ends -- the same single button the bar used to have, just stepped from a panel row.
        local m = video_mode + $d;
        if m > 2 {
            m = 0;
        }
        if m < 0 {
            m = 2;
        }
        video_set m;
    } elif $k == 5 {
        # Zoom: the same pipeline as the bar's - / + (zoom_to sends `z` and repaints the readouts).
        if $d < 0 and zoom_i > 1 {
            zoom_to zoom_i - 1;
        }
        if $d > 0 and zoom_i < length zoom_lv {
            zoom_to zoom_i + 1;
        }
    } elif $k == 6 {
        # Audio (docs/audio-impl.md): Off/On; the Browser Audio extension (baked into the packaged player) watches
        # the event list for au,1 / au,0 and connects to the server's /audio side channel by itself.
        # - = Off, + = On (a no-op when it is already there: the extension only acts on state edges).
        local old_a = audio_on;
        if $d < 0 {
            audio_on = 0;
        } else {
            audio_on = 1;
        }
        if audio_on != old_a {
            send_event "au," & audio_on;
            menu_dirty = 1;
        }
    }
}


# ------------------------------------------ thread B: chrome bar clicks ----------------------------------
proc zoom_to i {
    zoom_i = $i;
    zoom_pct = zoom_lv[zoom_i] + 0;     # + 0: goboscript stores list numbers as "100.0"
    zoom_dirty = 1;
    menu_dirty = 1;                     # the panel's Zoom readout follows (only redrawn while it is open)
    send_event "z," & zoom_pct;
}

proc bar_click ux {
    local i = 1;
    local hit = 0;
    repeat length btn_x {
        if $ux >= btn_x[i] and $ux < btn_x[i] + btn_w[i] {
            hit = i;
        }
        i++;
    }
    if hit == B_BACK {
        send_event "b";
    }
    if hit == B_FWD {
        send_event "f";
    }
    if hit == B_RELOAD {
        send_event "r";
    }
    if hit == B_FIELD {
        ask_req = 1;
    }
    if hit == B_TYPE {
        ask_req = 2;
    }
    if hit == B_ZOUT {
        if zoom_i > 1 {
            zoom_to zoom_i - 1;
        }
    }
    if hit == B_ZIN {
        if zoom_i < length zoom_lv {
            zoom_to zoom_i + 1;
        }
    }
    if hit == B_ZPCT {
        if zoom_i != ZOOM_100 {
            zoom_to ZOOM_100;
        }
    }
    if hit == B_GEAR {
        # The settings panel (docs/protocol.md "Quality settings"): the Set button toggles it over the page area.
        if menu_open == 1 {
            menu_close;
        } else {
            menu_open = 1;
            menu_dirty = 1;
        }
    }
}

# Video mode (docs/video-mode.md, protocol v1.4): the settings panel's Video row steps through
# normal -> video -> video-low -> normal (either direction) and sends `v,<mode>`. mode 1 (video) keeps the CURRENT
# scene size (only the capture changes). mode 2 (video-low) draws a HALF-RESOLUTION scene, which is exactly the Small
# resolution: it reuses the existing `x` path (set_scene + `x`), so there is no second scaling path on the server.
# Leaving video-low restores Full. The mode is sent FIRST, then the size, so the server updates its capture format
# before it resyncs the full frame at the new size. The panel repaints the readout (menu_dirty).
proc video_set m {
    send_event "v," & $m;
    video_mode = $m;
    if $m == 2 {
        if scene_w != SMALL_W {
            set_scene SMALL_W;
            send_event "x," & scene_w & "," & scene_h & "," & last;
        }
    } elif $m == 0 {
        if scene_w != FULL_W {
            set_scene FULL_W;
            send_event "x," & scene_w & "," & scene_h & "," & last;
        }
    }
    menu_dirty = 1;
}

# Page clicks are normally sent by mouse_poll (d + u); this hat only notes them for the case the poll missed them.
on "click" {
    if demo_mode == 1 {
        demo_go = 1;        # demo mode: any click advances the tour (docs/demo-mode.md)
    } elif fallback == 0 {
        if STAGE_H / 2 - mouse_y() < BAR {
            bar_click mouse_x() + STAGE_W / 2;
        } else {
            hat_ux = mouse_x() + STAGE_W / 2;
            hat_uy = STAGE_H / 2 - mouse_y();
            hat_t = timer();
            hat_pending = 1;
        }
    }
}

# ------------------------------------------ thread C: ask loop ------------------------------------------
# `ask` blocks its thread, so it lives alone and the render loop keeps drawing while the prompt is open.
onflag {
    ask_req = 0;
    forever {
        if ask_req == 1 {
            ask "Go to (URL or search words):";
            if answer() != "" {
                send_event "n," & answer();
            }
            ask_req = 0;
        }
        if ask_req == 2 {
            ask "Type text into the page:";
            if answer() != "" {
                send_event "t," & answer();
            }
            ask_req = 0;
        }
    }
}

# --------------------------------- thread D: the claim loop (PLAIN TurboWarp only) -----------------------
# Writes the encoded claim request to `cq`, polls `cr` for the bridge's answer, fills the copy_link
# monitor (docs/scratch-bridge.md). ONE host runs it:
#   - PLAIN TurboWarp, turbowarp.org/<id> with NO cloud_host (tw_ok == 1): there the variables
#     reach TurboWarp's DEFAULT cloud for Scratch-id projects (clouddata.turbowarp.org), which the
#     bridge listens to -- claiming a session for visitors who never leave turbowarp.org.
# On scratch.mit.edu the loop never runs: claiming was dropped there (tw_ok == 0 gets the static
# instruction screen instead), and on a cloud_host TurboWarp the cq write would go to OUR server,
# which ignores it (claiming never happens through the use interface). The gate is `got_frame == 0`
# (no server has ever sent us a frame) plus an idle st, NOT the fallback screen: the claim request
# is written the MOMENT the flag runs, not after the 6 s FALLBACK_SECS timeout -- measured live, a
# plain-TurboWarp claim used to take ~11 s end to end (6 s waiting for the fallback + ~1 s bridge
# reaction + ~4 x 1.1 s paced answer writes), and the first 6 s were pure dead waiting. A refusal
# (busy / needs a fresh session) sets st to its reason, which stops the thread; frames flowing set
# got_frame = 1, which stops it too.
onflag {
    forever {
        if tw_ok == 1 and got_frame == 0 and (st == "" or st == "0" or st == "waiting for the project...") {
            scratch_claim;
        }
        wait 0.1;
    }
}

# ------------------------------------------ keys (hats + poll) ------------------------------------------
# KEY INPUT (v1.3, docs/protocol.md "Key input"): a plain press sends `kd,<key>` and the matching `ku,<key>` when the
# key is released, so a game can hold several keys at once (Right + Space, a + d, ...). The old `k` press remains for
# the cases kd / ku cannot express (see on_key). TurboWarp reports the character the key produced: Shift+a arrives as
# "A", Shift+1 as "!". A `when key pressed` hat for "a" matches both cases (Scratch upper-cases the argument), so
# letters ask `key_pressed("shift")` for the right case; shifted symbols and punctuation are separate keys, so they
# get hats of their own. Ctrl+<key> shortcuts are not supported yet (no clipboard bridge), but must not type the bare
# letter either, so they are ignored. Not available through Scratch keys at all: Tab, Alt, Meta (TurboWarp drops them).
# Up / down arrow and page up / page down are SCROLL keys, not game keys: they send `s` events on press and nothing on
# release (unchanged from v1.2), so they are not in key_names.
#
# The hats fire on press only and cannot see a release, so the render loop's key_poll watches key_pressed() for every
# tracked key (see key_names) and finds the edges. Hat and poll share the state in key_dn (see key_mark / key_press):
# whichever sees the down edge first sends the kd, the other keeps quiet; either way exactly one kd per press.
# A press made with Shift or Ctrl held never becomes kd / ku: Shift gives the v1.2 `k,<upper>` press (so capitals and
# shifted symbols still type), Ctrl is ignored. Shift ITSELF is a tracked key (kd,shift / ku,shift), so a game sees
# Shift+1 as: kd shift, press of "!", and ku shift on release.
proc key_find name {
    ki = 0;
    local i = 1;
    repeat length key_names {
        if ki == 0 {
            if key_names[i] == $name {
                ki = i;
            }
        }
        i++;
    }
}

# The hat or the poll decided how this press is handled: record it (1 = kd sent, 2 = handled without kd / ku).
proc key_mark name, st {
    key_find $name;
    if ki > 0 {
        key_dn[ki] = $st;
    }
}

# A plain press seen by a hat: send kd unless the poll already did. (A press AND release both between two poll passes
# and before the hat runs would send nothing -- the same press a `when key pressed` hat misses today.)
proc key_press name {
    key_find $name;
    if ki > 0 {
        if key_dn[ki] == 0 {
            key_dn[ki] = 1;
            key_push "kd," & $name;
        }
    }
}

# Called once per render-loop pass. Only the release edge is the poll's alone: a lost ku would stick.
proc key_poll {
    local i = 1;
    local nm = "";
    local now = 0;
    local st = 0;
    repeat length key_names {
        nm = key_names[i];
        now = 0;
        if key_pressed(nm) {
            now = 1;
        }
        st = key_dn[i] + 0;
        if now == 1 and st == 0 {
            if fallback == 1 and demo_mode == 0 and nm == "c" {
                # CLAIM (docs/claiming.md "Claim from within the project"): on the fallback screen C asks the
                # server for a fresh personal link instead of becoming a page key. key_dn = 2 so the release
                # sends no ku, and the `c` hat's on_key does nothing on the fallback screen either -- exactly
                # one `c` event per press. The ask rides the rolling event list, so it also fires on the
                # connection that finally admits us if the server is still full right now.
                key_dn[i] = 2;
                send_event "c";
            } elif key_pressed("control") {
                key_dn[i] = 2;      # Ctrl+key is ignored, as in on_key
            } elif key_pressed("shift") and nm != "shift" {
                key_dn[i] = 2;      # a shifted press is ONE k,<upper> press from the hat, no kd / ku for the bare key
            } else {
                key_dn[i] = 1;
                key_push "kd," & nm;
            }
        } elif now == 0 and st == 1 {
            key_dn[i] = 0;
            key_push "ku," & nm;    # only after our own kd: a press the poll never saw cannot send a stray ku
        } elif now == 0 and st == 2 {
            key_dn[i] = 0;
        }
        i++;
    }
}

proc on_key name, upper {
    if demo_mode == 1 {
        if $name == "space" {
            demo_go = 1;    # demo mode: space advances the tour (docs/demo-mode.md)
        }
    } elif fallback == 0 {
        if key_pressed("control") {
            key_mark $name, 2;      # ignored on purpose, and the poll must not send kd / ku for it later
        } elif $name == "up arrow" {
            scroll 0 - SCROLL_STEP;
        } elif $name == "down arrow" {
            scroll SCROLL_STEP;
        } elif $name == "page up" {
            scroll 0 - floor(cur_h * PAGE_STEP);
        } elif $name == "page down" {
            scroll floor(cur_h * PAGE_STEP);
        } elif key_pressed("shift") {
            send_event "k," & $upper;
            key_mark $name, 2;
        } else {
            key_press $name;
        }
    }
}

%define KEY(name) onkey name { on_key name, name; }
%define LETTER(lower, upper) onkey lower { on_key lower, upper; }
KEY("up arrow")
KEY("down arrow")
KEY("left arrow")
KEY("right arrow")
KEY("space")
KEY("enter")
KEY("backspace")
KEY("escape")
KEY("page up")
KEY("page down")
KEY("home")
KEY("end")
KEY("delete")
LETTER("a", "A") LETTER("b", "B") LETTER("c", "C") LETTER("d", "D") LETTER("e", "E") LETTER("f", "F") LETTER("g", "G")
LETTER("h", "H") LETTER("i", "I") LETTER("j", "J") LETTER("k", "K") LETTER("l", "L") LETTER("m", "M") LETTER("n", "N")
LETTER("o", "O") LETTER("p", "P") LETTER("q", "Q") LETTER("r", "R") LETTER("s", "S") LETTER("t", "T") LETTER("u", "U")
LETTER("v", "V") LETTER("w", "W") LETTER("x", "X") LETTER("y", "Y") LETTER("z", "Z")
KEY("0") KEY("1") KEY("2") KEY("3") KEY("4") KEY("5") KEY("6") KEY("7") KEY("8") KEY("9")
# punctuation (US layout) and the symbols Shift produces on the number row and on the punctuation keys
KEY("-") KEY("=") KEY("[") KEY("]") KEY("\\") KEY(";") KEY("'") KEY(",") KEY(".") KEY("/") KEY("`")
KEY("!") KEY("@") KEY("#") KEY("$") KEY("%") KEY("^") KEY("&") KEY("*") KEY("(") KEY(")")
KEY("_") KEY("+") KEY("{") KEY("}") KEY("|") KEY(":") KEY("\"") KEY("<") KEY(">") KEY("?") KEY("~")
