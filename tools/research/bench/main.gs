costumes "blank.svg", "sq.svg";

# Pen-primitive micro benchmark (see docs/research-3d-game.md). Each variant draws N strokes per frame, FRAMES frames, and
# the harness (tools/research/measure-bench.mjs) times the frames from outside via the GL probe.
#   0 baseline: only goto (pen up), same arithmetic         -> pure VM cost, no pen work
#   1 our primitive: goto, pen down, goto, pen up (6 px run) -> 2 pen instances per stroke
#   2 dot: goto, pen down, pen up                            -> 1 instance
#   3 polyline: pen stays down, one goto per stroke          -> 1 instance, no pen up/down blocks
#   4 big dot (size 24): like 2 but fills 24x24                -> fill cost of a larger primitive
#   5 dot + new colour every stroke                          -> cost of set pen colour
#   6 stamp of a 24x24 costume (no pen)                      -> alternative primitive
var N = 20000;
var FRAMES = 6;
var vr = 0;
var i = 0;
var x = 0;
var y = 0;
var f = 0;
var col = 0;

proc run_variant v {
    erase_all;
    pen_up;
    set_pen_size 3;
    set_pen_color 0x2060c0;
    if $v == 4 {
        set_pen_size 24;
    }
    if $v == 6 {
        switch_costume "sq";
        show;
    } else {
        switch_costume "blank";
        hide;
    }
    goto -450, 300;
    if $v == 3 {
        pen_down;
    }
    i = 0;
    repeat N {
        x = (i % 180) * 5 - 450;
        y = 300 - floor(i / 180) % 600;
        if $v == 0 {
            goto x, y;
        } elif $v == 1 {
            goto x, y;
            pen_down;
            goto x + 6, y;
            pen_up;
        } elif $v == 2 or $v == 4 {
            goto x, y;
            pen_down;
            pen_up;
        } elif $v == 3 {
            goto x, y;
        } elif $v == 6 {
            goto x, y;
            stamp;
        } elif $v == 5 {
            col = (i * 2654435) % 16777216;
            set_pen_color col;
            goto x, y;
            pen_down;
            pen_up;
        }
        i += 1;
    }
    pen_up;
    hide;
}

onflag {
    hide;
    vr = 0;
    repeat 7 {
        f = 0;
        repeat FRAMES {
            run_variant vr;
            f += 1;
        }
        vr += 1;
        wait 6;
    }
    erase_all;
}
