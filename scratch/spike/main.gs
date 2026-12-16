costumes "blank.svg";

var last = 0;

# Payload layout (all digits):
#   header : mode(1) W(4) H(4) ox(2) oy(2) k(4)      -> 17 digits; W,H = scene size in scene pixels,
#            ox/oy = pen offset in tenths of a scene pixel (+50 bias), k = pen units per scene pixel * 1000
#   record : x(4) y(4) w(4) h(4) rgb(8)              -> 24 digits, x/y are top-left in screen pixels
# mode 0 = decode only (no pen calls), 1 = pen line, tips on the rect edges, 2 = pen line overshooting by half the height
proc render {
    local mode = f0[1];
    local sw = f0[2] & f0[3] & f0[4] & f0[5];
    local sh = f0[6] & f0[7] & f0[8] & f0[9];
    local ox = ((f0[10] & f0[11]) - 50) / 10;
    local oy = ((f0[12] & f0[13]) - 50) / 10;
    local k = (f0[14] & f0[15] & f0[16] & f0[17]) / 1000;
    local i = 18;
    local n = length f0;
    local x = 0;
    local y = 0;
    local w = 0;
    local h = 0;
    local c = 0;
    local r = 0;
    local cy = 0;
    local x0 = 0;
    local x1 = 0;
    until i > n {
        x = f0[i] & f0[i + 1] & f0[i + 2] & f0[i + 3];
        y = f0[i + 4] & f0[i + 5] & f0[i + 6] & f0[i + 7];
        w = f0[i + 8] & f0[i + 9] & f0[i + 10] & f0[i + 11];
        h = f0[i + 12] & f0[i + 13] & f0[i + 14] & f0[i + 15];
        c = f0[i + 16] & f0[i + 17] & f0[i + 18] & f0[i + 19] & f0[i + 20] & f0[i + 21] & f0[i + 22] & f0[i + 23];
        i += 24;
        if mode > 0 {
            r = h / 2;
            cy = (sh / 2 - y - r + oy) * k;
            x0 = (x - sw / 2 + r + ox) * k;
            x1 = (x - sw / 2 + w - r + ox) * k;
            if mode == 2 {
                x0 = (x - sw / 2 + ox) * k;
                x1 = (x - sw / 2 + w + ox) * k;
            }
            set_pen_color c;
            set_pen_size h * k;
            goto x0, cy;
            pen_down;
            goto x1, cy;
            pen_up;
        }
    }
}

onflag {
    hide;
    erase_all;
    pen_up;
    last = 0;
    rep = "hello";
    # goboscript deletes variables that are never READ, which silently drops write-only cloud vars.
    # This read keeps `rep` declared. It never fires.
    if rep == "\u0000never" {
        say "unreachable";
    }
    forever {
        if seq != last {
            last = seq;
            reset_timer;
            render;
            rep = last & "," & (timer() * 1000);
        }
    }
}
