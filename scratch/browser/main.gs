costumes "blank.svg";
%include lib/font

# =====================================================================================================
# scratch-browser client for docs/protocol.md (wire protocol v1). One sprite does everything.
#
# SCREEN LAYOUT (all in "UI px": origin top-left of the stage, y down, one UI px = one stage unit):
#     y = 0 .. BAR          chrome bar (buttons, URL/status field)
#     y = BAR .. STAGE_H    PAGE AREA. The server's scene (viewport) of W x H scene px maps to this area:
#                           scene (0,0) is UI (0,BAR); H = (STAGE_H - BAR) / k. The server must render a viewport
#                           of exactly the W,H we announce in the `h` / `x` events; H does NOT include the bar.
# scene px -> stage units: k = STAGE_W / W  (k = 1 in full mode, 2 in small-screen mode with SMALL_W = 480).
# Threads: (A) render loop = the ONLY thing that touches the pen; (B) "click" handler; (C) ask loop; (D) key hats.
# =====================================================================================================

# ---------------------------------------- TUNABLES (edit here) ----------------------------------------
# (assigned in a proc because goboscript `var` initialisers cannot be negative; `tunables` runs first on green flag)
proc tunables {
    STAGE_W = 960;          # must match goboscript.toml
    STAGE_H = 720;
    BAR = 48;               # chrome bar height
    # Pen calibration, see docs/calibration.md ("TL;DR"). For 1-pixel-high runs these give mean error 0.69/255, max 3.
    OX = 0;                 # scene px, no offsets needed once the pen size is trimmed
    OY = 0;
    SZ = -0.016;            # pen size trim in scene px: size = (h + SZ) * k. NEVER exactly 1 or 3 stage units (Scratch shifts those by 0.5)
    EXTR = 0.02;            # scene px: right end of a run is the last pixel's centre + EXTR
    FULL_W = 960;           # scene width in "full" mode  (k = 1)
    SMALL_W = 480;          # scene width in "small screen" mode (k = 2)
    SCROLL_STEP = 100;      # scene px per arrow key press / scroll button
    PAGE_STEP = 0.85;       # fraction of the scene height for page up / page down
    ACK_COALESCE = 1;       # 1: a new ack replaces a trailing ack in the event list
    HELLO_RETRY = 3;        # s, resend `h` until the first frame arrives
    MISMATCH_SECS = 2;      # s of wrong-size frames before the project re-requests its size
    FALLBACK_SECS = 6;      # s without a frame -> "open in TurboWarp" screen
    tw_link = "turbowarp.org/<this project's id>";   # the owner edits this to the real link
    C_BAR = 0xD0D4DA;
    C_BTN = 0xF4F5F7;
    C_FIELD = 0xFFFFFF;
    C_FALLBACK = 0xFFFFFF;
}
# ------------------------------------------------------------------------------------------------------

# Buttons in the bar (UI px). 1 back, 2 forward, 3 reload, 4 URL/status field, 5 type text, 6 scroll up, 7 scroll down, 8 size toggle
list btn_x = [6, 50, 94, 140, 666, 734, 778, 822];
list btn_w = [40, 40, 40, 520, 64, 40, 40, 80];
list btn_label = ["<", ">", "R", "", "Type", "^", "v", ""];
var BTN_Y = 8;
var BTN_H = 32;

# Upstream event queue. Forwarded keys are the `KEY(...)` hats at the bottom of this file.
var evid = 0;               # NOT reset on green flag: the server ignores ids <= the highest it has seen
list evq;                   # rolling list of the last 8 events
var last_is_ack = 0;
var last_written = 0;      # (read of `ev` so goboscript keeps the variable)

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
var tw_ok = 0;
var fallback = 0;
var chrome_dirty = 1;
var field_dirty = 0;
var shown_st = 0;
var hello_t = 0;
var ask_req = 0;
var jump = 0;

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

proc send_hello {
    send_event "h,1," & scene_w & "," & scene_h & "," & RING_K;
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

# Stamp text with 8x16 glyph costumes (scaled by sz, 1 or 2). x,y = top-left of the first cell, UI px.
proc text x, y, str, sz, maxc {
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
}

proc text_center y, str, sz {
    text (STAGE_W - length $str * 8 * $sz) / 2, $y, $str, $sz, 200;
}

# One button (index into btn_x). The pill fill covers whatever text was there before, so this is also the redraw path
# for a changed label / status text. Never repaints the bar background (a repaint bleeds ~2% of the bar colour into the
# first page row every time, which would slowly eat the top row of the page).
proc draw_button i {
    local lab = btn_label[$i];
    local fillc = C_BTN;
    if $i == 4 {
        fillc = C_FIELD;
    }
    fill btn_x[$i], BTN_Y, btn_w[$i], BTN_H, fillc;
    if $i == 8 {
        if scene_w == FULL_W {
            lab = "Small";
        } else {
            lab = "Full";
        }
    }
    if $i == 4 {
        if st == 0 {
            lab = "connecting...";
        } else {
            lab = st;
        }
        text btn_x[$i] + 14, BTN_Y + 8, lab, 1, floor((btn_w[$i] - 28) / 8);
    } else {
        text btn_x[$i] + (btn_w[$i] - length lab * 8) / 2, BTN_Y + 8, lab, 1, 20;
    }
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
}

# Two different problems used to share one screen, which made "it tells me to go to TurboWarp" impossible to diagnose.
#   twok == 0 : not running in TurboWarp (e.g. on scratch.mit.edu) -> tell the user to open it there.
#   twok == 1 : running in TurboWarp but no frame arrived -> the server is not reachable.
proc show_fallback twok {
    fallback = 1;
    erase_all;
    fill -60, 0, STAGE_W + 120, STAGE_H, C_FALLBACK;
    if $twok == 0 {
        text_center 250, "Open this project in TurboWarp", 2;
        text_center 310, "It needs TurboWarp cloud variables to talk to its server.", 1;
        text_center 350, tw_link, 2;
    } else {
        text_center 200, "Waiting for the browser server...", 2;
        text_center 270, "1. Is the server running? (scripts/run-local.sh)", 1;
        text_center 310, "2. If your browser asks to allow access to apps or devices", 1;
        text_center 345, "on your computer / local network, choose Allow.", 1;
        text_center 385, "3. Then reload this page. This screen retries by itself.", 1;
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

# ------------------------------------------ thread A: render loop ---------------------------------------
onflag {
    tunables;
    hide;
    pen_up;
    erase_all;
    tw_ok = $tw_is_turbowarp;
    fallback = 0;
    got_frame = 0;
    chrome_dirty = 1;
    shown_st = 0;
    field_dirty = 0;
    delete evq;
    last_is_ack = 0;
    set_scene FULL_W;
    cur_w = scene_w;
    cur_h = scene_h;
    cur_k = k;
    last = seq;                     # ignore a frame left over from an earlier run; the server answers our hello
    reset_timer;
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
            if jump >= 1 and jump < RING_K {
                # Draw EVERY frame from last+1 to seq, in order. Slot n mod RING_K still holds frame n: the server writes frame m
                # only after frame m-(RING_K-1) was acked. Ack each one (cumulative, the newest ack replaces an older one in the
                # event list), so a long batch frees window while it is still drawing.
                if fallback == 1 {
                    fallback = 0;
                    erase_all;
                    draw_chrome;
                }
                repeat jump {
                    last++;
                    load_slot last;
                    got_frame = 1;
                    draw_frame;
                    push_event "a," & last, 1;
                }
            } elif jump >= RING_K {
                # More than RING_K-1 frames behind: the slots of the in-between frames are overwritten and diffs cannot be applied
                # out of order, so draw NOTHING, skip to the newest seq, ack it (the server must not wait for frames nobody will
                # draw) and ask for a full frame. `last` in the event tells the server which frames we have consumed.
                last = target;
                push_event "a," & last, 1;
                send_event "x," & scene_w & "," & scene_h & "," & last;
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
        if got_frame == 0 {
            if timer() - hello_t > HELLO_RETRY {
                send_hello;
            }
            if tw_ok == 0 or timer() > FALLBACK_SECS {
                if fallback == 0 {
                    show_fallback tw_ok;
                }
            }
        }
        if st != shown_st {
            shown_st = st;
            field_dirty = 1;
        }
        if fallback == 0 {
            if chrome_dirty == 1 {
                draw_chrome;
            } elif field_dirty == 1 {
                field_dirty = 0;
                draw_button 4;
            }
        }
    }
}

# ------------------------------------------ thread B: mouse ---------------------------------------------
proc bar_click ux, uy {
    local i = 1;
    local hit = 0;
    if $uy >= BTN_Y and $uy < BTN_Y + BTN_H {
        repeat length btn_x {
            if $ux >= btn_x[i] and $ux < btn_x[i] + btn_w[i] {
                hit = i;
            }
            i++;
        }
    }
    if hit == 1 {
        send_event "b";
    }
    if hit == 2 {
        send_event "f";
    }
    if hit == 3 {
        send_event "r";
    }
    if hit == 4 {
        ask_req = 1;
    }
    if hit == 5 {
        ask_req = 2;
    }
    if hit == 6 {
        scroll 0 - SCROLL_STEP;
    }
    if hit == 7 {
        scroll SCROLL_STEP;
    }
    if hit == 8 {
        if scene_w == FULL_W {
            set_scene SMALL_W;
        } else {
            set_scene FULL_W;
        }
        chrome_dirty = 1;
        send_event "x," & scene_w & "," & scene_h & "," & last;
    }
}

proc page_click ux, uy {
    local sx = floor($ux / cur_k);
    local sy = floor(($uy - BAR) / cur_k);
    if sx < 0 {
        sx = 0;
    }
    if sy < 0 {
        sy = 0;
    }
    if sx >= cur_w {
        sx = cur_w - 1;
    }
    if sy >= cur_h {
        sy = cur_h - 1;
    }
    send_event "c," & sx & "," & sy;
}

on "click" {
    if fallback == 0 {
        if STAGE_H / 2 - mouse_y() < BAR {
            bar_click mouse_x() + STAGE_W / 2, STAGE_H / 2 - mouse_y();
        } else {
            page_click mouse_x() + STAGE_W / 2, STAGE_H / 2 - mouse_y();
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

# ------------------------------------------ keys (hats) -------------------------------------------------
# TurboWarp reports the character the key produced: Shift+a arrives as "A", Shift+1 as "!". A `when key pressed` hat for
# "a" matches both cases (Scratch upper-cases the argument), so letters ask `key_pressed("shift")` to send the right case;
# shifted symbols and punctuation are separate keys, so they get hats of their own. Ctrl+<key> shortcuts are not supported
# yet (no clipboard bridge), but must not type the bare letter either, so they are ignored.
# Not available through Scratch keys at all: Tab, Alt, Meta (TurboWarp drops them).
proc on_key name, upper {
    if fallback == 0 {
        if key_pressed("control") {
            # ignored on purpose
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
        } else {
            send_event "k," & $name;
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
