costumes "blank.svg";

var last = 0;

# Payload layout (all digits):
#   header : mode(1) W(4) H(4) ox(4) oy(4) k(7) extL(4) extR(4) sz(4) passes(1)   -> 37 digits
#            W,H = scene size in scene pixels; ox, oy, extL, extR, sz = thousandths of a scene pixel (+5000 bias);
#            k = pen units per scene pixel * 1000000 (3 decimals are NOT enough: k=2/3 rounded to 0.667 drifts by 0.24 px at the far edge); sz = pen size trim added to the rect height (scene px); passes = how many times each rect is drawn
#   record : x(4) y(4) w(4) h(4) rgb(8)              -> 24 digits, x/y are top-left in scene pixels
# mode 0 = decode only (no pen calls)
# mode 1 = pen line whose round-cap tips sit on the rect edges, then the left end is moved OUTWARD by extL and the right
#          end by extR (scene px, negative = inward)
# mode 3 = like mode 1, but the pen size is only set when the height changed since the previous rect (cheaper)
# mode 2 = pen line overshooting by half the height (old, ignores ext)
proc render {
    local mode = f0[1];
    local sw = f0[2] & f0[3] & f0[4] & f0[5];
    local sh = f0[6] & f0[7] & f0[8] & f0[9];
    local ox = ((f0[10] & f0[11] & f0[12] & f0[13]) - 5000) / 1000;
    local oy = ((f0[14] & f0[15] & f0[16] & f0[17]) - 5000) / 1000;
    local k = (f0[18] & f0[19] & f0[20] & f0[21] & f0[22] & f0[23] & f0[24]) / 1000000;
    local extl = ((f0[25] & f0[26] & f0[27] & f0[28]) - 5000) / 1000;
    local extr = ((f0[29] & f0[30] & f0[31] & f0[32]) - 5000) / 1000;
    local sz = ((f0[33] & f0[34] & f0[35] & f0[36]) - 5000) / 1000;
    local passes = f0[37];
    local i = 38;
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
    local lasth = -1;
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
            x0 = (x - sw / 2 + r - extl + ox) * k;
            x1 = (x - sw / 2 + w - r + extr + ox) * k;
            if mode == 2 {
                x0 = (x - sw / 2 + ox) * k;
                x1 = (x - sw / 2 + w + ox) * k;
            }
            set_pen_color c;
            if mode < 3 or h != lasth {
                set_pen_size (h + sz) * k;
                lasth = h;
            }
            repeat passes {
                goto x0, cy;
                pen_down;
                goto x1, cy;
                pen_up;
            }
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
