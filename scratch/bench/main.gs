costumes "blank.svg";
%include lib/font

# =====================================================================================================
# Pen speed benchmark. Runs by itself on green flag (the TurboWarp packager starts it automatically), draws the results
# as text on the stage and writes them to the stage variables bench_status / bench_report for the page. See docs/bench.md.
#
#   (a) dots     goto + pen down + pen up                  (1 pen instance)      ramp N per frame until < 20 fps
#   (b) runs     goto, pen down, goto, pen up              (2 pen instances)     same ramp, "our primitive", 1 px run
#   (c) decode   an 80,000-run synthetic f0 payload through the same decoder as scratch/browser (draw_frame):
#                decode only (no pen calls), then decode + draw
#   (d) game     36,000 dots per frame (erase_all first) for up to 100 frames: what the 3D game asks of the pen per frame
#   (e) math     the arithmetic of such a frame (z-buffer / texture list lookups, no pen): the game's CPU cost
#
# Timing: the VM clock (timer()) only advances once per frame, so durations use days_since_2000() (real time, sub-microsecond
# in a double) and frames are counted by loop iterations (one non-warp loop iteration is one frame because every iteration draws).
# Procedures that span frames are `nowarp`; the heavy kernels are warp procs (one call = one uninterrupted burst, like the game).
# Only blocks that exist in plain Scratch, plus the `is turbowarp?` / `is compiled?` reporters.
# =====================================================================================================

%define NOW() (days_since_2000() * 86400)

# ---------------------------------------- TUNABLES ----------------------------------------
# (no trailing comments on %define lines: the comment would become part of the macro body)
# LEVEL_S / LEVEL_MIN_FRAMES / LEVEL_MAX_S: one ramp level lasts LEVEL_S seconds and at least LEVEL_MIN_FRAMES frames, at most LEVEL_MAX_S
# MIN_FPS: a level is "sustainable" at or above this frame rate; the ramp stops at the first level below it
# RAMP_START / RAMP_GROWTH: strokes per frame at the first level, and the factor between levels
# RAMP_STRIKES: consecutive levels below MIN_FPS that end the ramp (after at least RAMP_MIN_LEVELS levels, for the cost fit); WARMUP_S: unmeasured warm-up before it
# RAMP_MAX_N / RAMP_MAX_S: ceiling (a GPU faster than this cannot be told apart) and time limit of one ramp
# GAME_DOTS / GAME_FRAMES / GAME_MAX_S: the 3D game draws about 35,800 dots a frame; (d) stops after 100 frames or 8 s
# PAYLOAD_*: one chunk is 5 groups of 125 runs; 128 chunks = 640 groups = 80,000 runs = about 970,000 digits (the protocol maximum is 1,000,000)
# REF_STROKES: strokes/second of the server's software-GL Chromium, for the comparison line
%define STAGE_W 960
%define STAGE_H 720
%define STAGE_TEXT "960x720"
%define GAME_DOTS_TEXT "36000"
%define LEVEL_S 0.25
%define LEVEL_MIN_FRAMES 3
%define LEVEL_MAX_S 1.2
%define MIN_FPS 20
%define MIN_FPS_TEXT "20"
%define RAMP_START 60
%define RAMP_GROWTH 1.5
%define RAMP_STRIKES 3
%define RAMP_MIN_LEVELS 5
%define WARMUP_S 0.6
%define RAMP_MAX_N 3000000
%define RAMP_MAX_S 12
%define GAME_DOTS 36000
%define GAME_FRAMES 100
%define GAME_MAX_S 8
%define MATH_MIN_S 1.2
%define PAYLOAD_RUNS_PER_GROUP 125
%define PAYLOAD_CHUNKS 128
%define REF_STROKES 30000
# ------------------------------------------------------------------------------------------

var tw = 0;                  # 1 in TurboWarp
var compiled = 0;            # 1 when TurboWarp compiled the project to JavaScript (0 = interpreter)
list lines;                  # the report, one entry per text line
var detail = 0;             # extra lines for the copied report only
var fs = 0;                 # result of fmt_*
var padded = 0;             # result of pad
var kept = 0;
var status = 0;

# time_frames results
var m_frames = 0;
var m_secs = 0;
var m_tsecs = 0;             # same interval according to timer() (cross-check only)

# ramp results
var r_best = 0;              # best sustainable strokes/second
var r_best_n = 0;
var r_best_fps = 0;
var r_levels = 0;
var r_below = 0;             # 1 = even the first level ran below MIN_FPS (the figure is for that first level)
var r_us = 0;                # fitted microseconds per extra stroke (0 = not measurable)
var r_over_ms = 0;           # fitted fixed milliseconds per frame
var r_capped = 0;            # 1 = stopped at the ceiling, not because frames dropped
var a_best = 0;
var a_n = 0;
var a_fps = 0;
var a_capped = 0;
var a_below = 0;
var a_us = 0;
var a_over = 0;
var b_best = 0;
var b_n = 0;
var b_fps = 0;
var b_capped = 0;
var b_below = 0;
var b_us = 0;
var b_over = 0;

# (c)
var payload = 0;
var chunk = 0;
var payload_runs = 0;
var payload_digits = 0;
var c_build = 0;
var c_frames = 0;
var c_dec = 0;
var c_all = 0;

# (d)
var d_frames = 0;
var d_secs = 0;
var d_fps = 0;

# (e)
var e_ms = 0;
var e_calls = 0;
list lv_n;                   # ramp levels: strokes per frame
list lv_t;                   # ramp levels: seconds per frame
list zbuf;
list atlas;
var sink = 0;

# ----------------------------------------------- formatting --------------------------------------------
proc pad v, w {
    padded = "" & $v;
    until length padded >= $w {
        padded = "0" & padded;
    }
}

proc fmt_int v {
    local n = floor($v);
    local part = 0;
    fs = "";
    until n < 1000 {
        part = n % 1000;
        pad part, 3;
        fs = "," & padded & fs;
        n = floor(n / 1000);
    }
    fs = n & fs;
}

proc fmt_d1 v {
    fs = round($v * 10) / 10;
}

proc fmt_d2 v {
    fs = round($v * 100) / 100;
}

proc put s {
    add $s to lines;
}

# ------------------------------------------------ text ------------------------------------------------
# Stamp 8x16 glyph costumes scaled by sz. x,y = top-left of the first cell in stage px, y down.
proc text x, y, str, sz {
    local s = $str;
    local n = length s;
    local cw = 8 * $sz;
    local cx = $x + cw / 2 - STAGE_W / 2;
    local cy = STAGE_H / 2 - $y - 8 * $sz;
    local ch = "";
    local i = 1;
    set_size 100 * $sz;
    repeat n {
        ch = s[i];
        if ch != " " {
            switch_costume "?";
            switch_costume ch;
            goto cx, cy;
            stamp;
        }
        cx += cw;
        i++;
    }
}

# Draw the whole report (list `lines`, then the live status line at the bottom). One line is 28 stage px at 2x.
proc render {
    erase_all;
    local i = 1;
    local y = 10;
    pen_up;
    repeat length lines {
        text 12, y, lines[i], 2;
        y += 28;
        i++;
    }
    if status != "" {
        text 12, 688, status, 2;
    }
}

# Show `status` and give the renderer a moment to put the text on screen before the next test floods the pen layer.
nowarp proc show_status s {
    status = $s;
    bench_status = $s;
    render;
    wait 0.35;
}

# ------------------------------------------------ kernels -----------------------------------------------
# One pen instance per stroke.
proc dots n, off {
    local i = $off;
    repeat $n {
        goto (i * 37) % STAGE_W - STAGE_W / 2, (i * 11) % STAGE_H - STAGE_H / 2;
        pen_down;
        pen_up;
        i++;
    }
}

# Our primitive: two pen instances per run (a 1 px run).
proc runs n, off {
    local i = $off;
    local x = 0;
    local y = 0;
    repeat $n {
        x = (i * 37) % 958 - STAGE_W / 2;
        y = (i * 11) % STAGE_H - STAGE_H / 2;
        goto x, y;
        pen_down;
        goto x + 1, y;
        pen_up;
        i++;
    }
}

# What one frame of the 3D game does to the pen: clear, then per fragment colour + go to + pen down + pen up.
proc game_frame off {
    erase_all;
    local i = $off;
    repeat GAME_DOTS {
        set_pen_color (i * 7919) % 16777216;
        goto (i * 37) % STAGE_W - STAGE_W / 2, (i * 11) % STAGE_H - STAGE_H / 2;
        pen_down;
        pen_up;
        i++;
    }
}

# The arithmetic of such a frame, no pen: perspective divide, texel address, z-buffer test, atlas fetch, colour unpack.
proc math_cells {
    local i = 0;
    local z = 0;
    local u = 0;
    local v = 0;
    local idx = 0;
    local t = 0;
    local r = 0;
    local g = 0;
    local b = 0;
    local col = 0;
    local acc = 0;
    repeat GAME_DOTS {
        z = 1 / (1 + (i % 97) / 13);
        u = floor((i * 0.37 + z * 211) % 160);
        v = floor((i * 0.11 + z * 97) % 128);
        idx = v * 160 + u + 1;
        if z > zbuf[idx] {
            zbuf[idx] = z;
            t = atlas[idx];
            r = floor(t / 65536) % 256;
            g = floor(t / 256) % 256;
            b = t % 256;
            col = (r * 0.9) * 65536 + (g * 0.9) * 256 + b * 0.9;
            acc += col;
        }
        i++;
    }
    sink = acc;
}

proc math_burst k {
    repeat $k {
        math_cells;
    }
}

proc stroke_frame mode, n, off {
    if $mode == 1 {
        dots $n, $off;
    } elif $mode == 2 {
        runs $n, $off;
    } elif $mode == 4 {
        draw_payload 0;
    } else {
        game_frame $off;
    }
}

# ------------------------------------------------ measuring ---------------------------------------------
# Run stroke_frame once per frame. Frame 0 is a warm-up and is not counted. Timestamps are taken at the START of an
# iteration, so m_frames whole iterations (each ends with one frame yield) lie between t0 and the final timestamp.
# Stops when (frames >= min_frames and secs >= min_secs) or (secs >= max_secs and frames >= 2).
nowarp proc time_frames mode, n, min_frames, min_secs, max_secs {
    local frames = -1;
    local t0 = 0;
    local tt0 = 0;
    local now = 0;
    local secs = 0;
    local finished = 0;
    until finished == 1 {
        now = NOW();
        if frames == 0 {
            t0 = now;
            tt0 = timer();
        }
        secs = now - t0;
        if frames >= $min_frames and secs >= $min_secs {
            finished = 1;
        } elif frames >= 2 and secs >= $max_secs {
            finished = 1;
        } else {
            stroke_frame $mode, $n, frames * 7919 + 13;
            frames++;
        }
    }
    m_frames = frames;
    m_secs = secs;
    m_tsecs = timer() - tt0;
}

# Auto-ramp N strokes per frame until the frame rate stays below MIN_FPS for RAMP_STRIKES levels in a row (one slow level
# can be a hiccup; the first frames after page load are slow anyway, so a short warm-up at the first level comes first); keep the best sustainable strokes/second. Also fits frame time = overhead + N * cost per stroke over the levels
# that were slower than the 60 fps frame pacing, which separates "the GPU is slow" from "every frame has a fixed cost".
nowarp proc ramp mode, label {
    local n = RAMP_START;
    local fr = 0;
    local sps = 0;
    local finished = 0;
    local strikes = 0;
    local t_start = NOW();
    local first_sps = 0;
    local first_fps = 0;
    r_best = 0;
    r_best_n = 0;
    r_best_fps = 0;
    r_levels = 0;
    r_capped = 0;
    r_below = 0;
    r_us = 0;
    r_over_ms = 0;
    delete lv_n;
    delete lv_t;
    erase_all;
    set_pen_size 2;
    set_pen_color 0x225599;
    time_frames $mode, n, LEVEL_MIN_FRAMES, WARMUP_S, WARMUP_S;
    until finished == 1 {
        time_frames $mode, n, LEVEL_MIN_FRAMES, LEVEL_S, LEVEL_MAX_S;
        fr = m_frames / m_secs;
        sps = n * m_frames / m_secs;
        r_levels++;
        add n to lv_n;
        add m_secs / m_frames to lv_t;
        if r_levels == 1 {
            first_sps = sps;
            first_fps = fr;
        }
        detail &= "¦detail " & $label & " level " & r_levels & ": N=" & n & "/frame, " & round(fr * 10) / 10 & " fps, " & round(sps) & " strokes/s, timer() says " & round(m_tsecs * 1000) / 1000 & " s vs " & round(m_secs * 1000) / 1000 & " s";
        if fr >= MIN_FPS {
            strikes = 0;
            if sps > r_best {
                r_best = sps;
                r_best_n = n;
                r_best_fps = fr;
            }
        } else {
            strikes++;
            if strikes >= RAMP_STRIKES and r_levels >= RAMP_MIN_LEVELS {
                finished = 1;
            }
        }
        if n >= RAMP_MAX_N or NOW() - t_start > RAMP_MAX_S {
            if finished == 0 {
                r_capped = 1;
            }
            finished = 1;
        }
        n = floor(n * RAMP_GROWTH) + 1;
    }
    if r_best == 0 {
        r_best = first_sps;
        r_best_n = RAMP_START;
        r_best_fps = first_fps;
        r_below = 1;
    }
    # cost per stroke: least-squares line  frame time = overhead + N * cost  over the levels slower than 20 ms (faster ones
    # sit on the 60 fps frame pacing floor and say nothing about the cost); needs at least 2 such levels
    local cnt = 0;
    local sx = 0;
    local sy = 0;
    local sxx = 0;
    local sxy = 0;
    local slope = 0;
    local j = 1;
    repeat length lv_t {
        if lv_t[j] >= 0.02 {
            cnt++;
            sx += lv_n[j];
            sy += lv_t[j];
            sxx += lv_n[j] * lv_n[j];
            sxy += lv_n[j] * lv_t[j];
        }
        j++;
    }
    if cnt >= 2 {
        slope = (cnt * sxy - sx * sy) / (cnt * sxx - sx * sx);
        if slope > 0 {
            r_us = slope * 1000000;
            r_over_ms = (sy - slope * sx) / cnt * 1000;
            if r_over_ms < 0 {
                r_over_ms = 0;
            }
        }
    }
}

# ------------------------------------------------ (c) payload ---------------------------------------------
# One chunk = 5 groups of 125 runs in the protocol's f0 format (docs/protocol.md "Frame payload"):
#   group := rgb(8) h(4) n(5) rect{n}      rect := x(4) y(4) w(4)
# 55% of the runs are 1 px wide (like text pages), the rest 2..40 px. Heights 1,1,1,2,3.
proc build_chunk {
    chunk = "";
    local g = 1;
    local gh = 1;
    local k = 0;
    local x = 0;
    local y = 0;
    local w = 0;
    repeat 5 {
        gh = 1;
        if g == 4 {
            gh = 2;
        }
        if g == 5 {
            gh = 3;
        }
        pad random(0, 16777215), 8;
        chunk &= padded;
        pad gh, 4;
        chunk &= padded;
        pad PAYLOAD_RUNS_PER_GROUP, 5;
        chunk &= padded;
        k = 0;
        repeat PAYLOAD_RUNS_PER_GROUP {
            w = 1;
            if random(1, 100) > 55 {
                w = random(2, 40);
            }
            x = random(0, STAGE_W - w);
            y = random(0, STAGE_H - gh);
            pad x, 4;
            chunk &= padded;
            pad y, 4;
            chunk &= padded;
            pad w, 4;
            chunk &= padded;
            k++;
        }
        g++;
    }
}

proc build_payload {
    local t = NOW();
    build_chunk;
    local c = chunk;
    repeat 7 {
        c = c & c;
    }
    pad STAGE_W, 4;
    payload = "1" & padded;
    pad STAGE_H, 4;
    payload &= padded;
    payload &= "0" & c;
    payload_digits = length payload;
    payload_runs = 5 * PAYLOAD_RUNS_PER_GROUP * PAYLOAD_CHUNKS;
    c = "";
    chunk = "";
    c_build = NOW() - t;
}

# Same decoder as draw_frame in scratch/browser/main.gs (positional digit extraction, colour groups, "skip the second pen
# instance when the run is as wide as it is tall"). skip_pen = 1: decode and compute every coordinate but make no pen call.
proc draw_payload skip_pen {
    local n = length payload;
    local ver = payload[1];
    local fw = (payload[2] & payload[3] & payload[4] & payload[5]) + 0;
    local fh = (payload[6] & payload[7] & payload[8] & payload[9]) + 0;
    local flags = payload[10];
    local i = 11;
    local c = 0;
    local gh = 0;
    local cnt = 0;
    local r = 0;
    local x = 0;
    local y = 0;
    local w = 0;
    local cy = 0;
    local px = 0;
    local px2 = 0;
    local cur_k = STAGE_W / fw;
    local ytop = STAGE_H / 2;
    if ver == 1 and fw > 0 and fh > 0 {
        until i > n {
            c = payload[i] & payload[i + 1] & payload[i + 2] & payload[i + 3] & payload[i + 4] & payload[i + 5] & payload[i + 6] & payload[i + 7];
            gh = (payload[i + 8] & payload[i + 9] & payload[i + 10] & payload[i + 11]) + 0;
            cnt = (payload[i + 12] & payload[i + 13] & payload[i + 14] & payload[i + 15] & payload[i + 16]) + 0;
            i += 17;
            r = gh / 2;
            if $skip_pen == 0 {
                set_pen_color c;
                set_pen_size (gh - 0.016) * cur_k;
            }
            repeat cnt {
                x = payload[i] & payload[i + 1] & payload[i + 2] & payload[i + 3];
                y = payload[i + 4] & payload[i + 5] & payload[i + 6] & payload[i + 7];
                w = payload[i + 8] & payload[i + 9] & payload[i + 10] & payload[i + 11];
                i += 12;
                cy = ytop - (y + r) * cur_k;
                px = (x + r) * cur_k - STAGE_W / 2;
                px2 = (x + w - r + 0.02) * cur_k - STAGE_W / 2;
                if $skip_pen == 0 {
                    goto px, cy;
                    pen_down;
                    if w != gh {
                        goto px2, cy;
                    }
                    pen_up;
                }
            }
        }
    }
    sink = px + px2 + cy;
}

# decode only: bursts of draw_payload with no pen call (pure CPU: string indexing, arithmetic). Best of several.
proc decode_only {
    local t_all = NOW();
    local t = 0;
    local bursts = 0;
    c_dec = 1000000;
    until (bursts >= 2 and NOW() - t_all >= 1) or bursts >= 8 {
        t = NOW();
        draw_payload 1;
        t = NOW() - t;
        if t < c_dec {
            c_dec = t;
        }
        bursts++;
    }
}

# decode + draw: one whole payload per frame (what our client does with each f0), for a few frames. This is a sustained
# figure: the pen only queues strokes while the script runs and the GPU works through them afterwards, so a single call
# would measure only the queueing. Seconds per payload = elapsed / frames (never below one frame time).
nowarp proc run_payload {
    show_status "running (c) building the 80,000-run payload...";
    build_payload;
    show_status "running (c) decoding it, then decoding + drawing it...";
    erase_all;
    decode_only;
    time_frames 4, 0, 3, 1.5, 6;
    c_all = m_secs / m_frames;
    c_frames = m_frames;
    if c_all < c_dec {
        c_all = c_dec;
    }
    detail &= "¦detail (c) decode only best of bursts: " & round(c_dec * 1000) & " ms; decode+draw: " & m_frames & " payloads in " & round(m_secs * 1000) & " ms (timer() says " & round(m_tsecs * 1000) & " ms); payload build " & round(c_build * 1000) & " ms";
    payload = "";
}

# ------------------------------------------------ (e) math ---------------------------------------------
nowarp proc run_math {
    show_status "running (e) the game's arithmetic without the pen...";
    delete zbuf;
    delete atlas;
    repeat 20480 {
        add 0 to zbuf;
        add (length atlas * 2654435761) % 16777216 to atlas;
    }
    math_cells;
    # one call tells how many fit in ~MATH_MIN_S; then time them as ONE uninterrupted burst (a loop that yields would be
    # paced by the frame clock and count the idle time)
    local t = NOW();
    math_cells;
    t = NOW() - t;
    e_calls = floor(MATH_MIN_S / (t + 0.000001));
    if e_calls < 1 {
        e_calls = 1;
    }
    if e_calls > 300 {
        e_calls = 300;
    }
    t = NOW();
    math_burst e_calls;
    e_ms = (NOW() - t) / e_calls * 1000;
}

# ------------------------------------------------ report ----------------------------------------------
proc describe_ramp best, n, fr, capped, below, us, over, per_extra {
    fmt_int $best;
    local line = "    " & fs & " " & $per_extra & "/s";
    fmt_int $n;
    line &= " at " & fs & "/frame, " & round($fr * 10) / 10 & " fps";
    if $capped == 1 {
        line &= " (test limit)";
    }
    if $below == 1 {
        line &= " (below " & MIN_FPS_TEXT & "!)";
    }
    put line;
    if $us > 0 {
        put "    +" & round($us * 10) / 10 & " us per extra one, " & round($over * 10) / 10 & " ms fixed/frame";
    } else {
        put "    (cost per extra one: not measurable)";
    }
}

proc build_report {
    delete lines;
    put "SCRATCH BROWSER PEN SPEED TEST";
    local s = "TurboWarp: ";
    if tw == 1 {
        s &= "yes";
    } else {
        s &= "NO (plain Scratch)";
    }
    s &= "  compiled: ";
    if compiled == 1 {
        s &= "yes";
    } else {
        s &= "no";
    }
    s &= "  stage " & STAGE_TEXT;
    put s;
    put "";

    put "(a) dots: goto, pen down, pen up";
    describe_ramp a_best, a_n, a_fps, a_capped, a_below, a_us, a_over, "strokes";
    put "(b) our runs: goto, down, goto, up";
    describe_ramp b_best, b_n, b_fps, b_capped, b_below, b_us, b_over, "runs";

    fmt_int payload_runs;
    put "(c) decode + draw of " & fs & " runs";
    fmt_d2 c_dec;
    local line = "    decode only:   " & fs & " s";
    fmt_int payload_runs / c_dec;
    put line & "  (" & fs & " runs/s)";
    fmt_d2 c_all;
    line = "    decode + draw: " & fs & " s";
    fmt_int payload_runs / c_all;
    put line & "  (" & fs & " runs/s)";
    fmt_d2 c_all - c_dec;
    put "    draw part:     " & fs & " s";

    fmt_int GAME_DOTS;
    put "(d) 3D game load: " & fs & " dots/frame";
    fmt_d1 d_fps;
    s = "    " & fs & " fps  (" & d_frames & " frames in ";
    fmt_d1 d_secs;
    s &= fs & " s)";
    put s;
    fmt_int d_fps * GAME_DOTS;
    put "    = " & fs & " dots/s";

    fmt_d1 e_ms;
    put "(e) game arithmetic only (no pen)";
    put "    " & fs & " ms per frame";
    put "";

    fmt_d1 a_best / REF_STROKES;
    put "(a) is " & fs & "x the server's software GL (30,000/s)";
    if d_fps >= 30 {
        put "The game's pen load runs at 30+ fps here.";
    } else {
        put "The game's pen load is under 30 fps here.";
    }
}

proc build_data {
    # one line for the page to copy: key=value pairs
    bench_report = "";
    local i = 1;
    repeat length lines {
        bench_report &= lines[i] & "¦";
        i++;
    }
    bench_report &= "DATA tw=" & tw & " compiled=" & compiled & " stage=" & STAGE_TEXT;
    bench_report &= " a_strokes_per_s=" & round(a_best) & " a_n=" & a_n & " a_fps=" & round(a_fps * 10) / 10;
    bench_report &= " a_us_per_stroke=" & round(a_us * 10) / 10 & " a_overhead_ms=" & round(a_over * 10) / 10;
    bench_report &= " b_runs_per_s=" & round(b_best) & " b_n=" & b_n & " b_fps=" & round(b_fps * 10) / 10;
    bench_report &= " b_us_per_run=" & round(b_us * 10) / 10 & " b_overhead_ms=" & round(b_over * 10) / 10;
    bench_report &= " c_runs=" & payload_runs & " c_decode_s=" & round(c_dec * 1000) / 1000 & " c_total_s=" & round(c_all * 1000) / 1000;
    bench_report &= " d_dots_per_frame=" & GAME_DOTS_TEXT & " d_fps=" & round(d_fps * 100) / 100 & " d_frames=" & d_frames & " d_secs=" & round(d_secs * 10) / 10;
    bench_report &= " e_ms_per_frame=" & round(e_ms * 10) / 10;
    bench_report &= detail;
}

# ------------------------------------------------ main -------------------------------------------------
onflag {
    hide;
    pen_up;
    set_pen_size 2;
    erase_all;
    tw = 0;
    compiled = 0;
    if $tw_is_turbowarp {
        tw = 1;
    }
    if $tw_is_compiled {
        compiled = 1;
    }
    kept = bench_report;
    kept = bench_status;     # goboscript deletes variables that are never read; the page reads these two
    delete lines;
    detail = "";
    status = "";
    a_best = 0;
    b_best = 0;
    c_dec = 0;
    c_all = 0;
    payload_runs = 0;
    d_fps = 0;
    d_frames = 0;
    d_secs = 0;
    e_ms = 0;
    bench_report = "";
    bench_status = "starting";
    wait 0.5;

    show_status "running (a) dots, ramping up the strokes per frame...";
    ramp 1, "(a)";
    a_best = r_best;
    a_n = r_best_n;
    a_fps = r_best_fps;
    a_capped = r_capped;
    a_below = r_below;
    a_us = r_us;
    a_over = r_over_ms;

    show_status "running (b) runs of two pen instances...";
    ramp 2, "(b)";
    b_best = r_best;
    b_n = r_best_n;
    b_fps = r_best_fps;
    b_capped = r_capped;
    b_below = r_below;
    b_us = r_us;
    b_over = r_over_ms;

    run_payload;

    show_status "running (d) 36,000 dots per frame, up to 100 frames...";
    erase_all;
    set_pen_size 3;
    time_frames 3, 0, GAME_FRAMES, 0, GAME_MAX_S;
    d_frames = m_frames;
    d_secs = m_secs;
    d_fps = m_frames / m_secs;
    detail &= "¦detail (d) timer() says " & round(m_tsecs * 1000) / 1000 & " s vs " & round(m_secs * 1000) / 1000 & " s";

    run_math;

    status = "";
    build_report;
    build_data;
    render;
    bench_status = "done";
    pen_up;
}
