// Builds prototype variants of the Scratch project by textual patching of tools/perf/project-base (a snapshot of
// scratch/browser at commit 4f573b9). Nothing here touches scratch/browser. Every patch asserts that it applied.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { here } from './lib.mjs';

const BASE = path.join(here, 'project-base');

function sub(text, from, to, what) {
  if (!text.includes(from)) throw new Error(`variant patch "${what}" did not apply`);
  return text.replace(from, to);
}

// The draw loop body as it is in the base project (one rect).
const RECT_BASE = `                cy = ytop - (y + r - OY) * cur_k;
                goto (x + r + OX) * cur_k - STAGE_W / 2, cy;
                pen_down;
                goto (x + w - r + OX + EXTR) * cur_k - STAGE_W / 2, cy;
                pen_up;`;

/** Micro-benchmark variants of the per-rect code. All must give pixel-identical results (checked by bench-draw). */
export const DRAW_VARIANTS = {
  base: (m) => m,
  // second goto replaced by a relative move: the far end is x + w - r + EXTR  =  start + (w - 1) + EXTR  (r = 0.5)
  'change x by': (m) =>
    sub(m, RECT_BASE, `                cy = ytop - (y + r - OY) * cur_k;
                goto (x + r + OX) * cur_k - STAGE_W / 2, cy;
                pen_down;
                change_x (w - 2 * r + EXTR) * cur_k;
                pen_up;`, 'change x'),
  // second goto replaced by set x (y is unchanged)
  'set x': (m) =>
    sub(m, RECT_BASE, `                cy = ytop - (y + r - OY) * cur_k;
                goto (x + r + OX) * cur_k - STAGE_W / 2, cy;
                pen_down;
                set_x (x + w - r + OX + EXTR) * cur_k - STAGE_W / 2;
                pen_up;`, 'set x'),
  // constants folded out of the loop: kx0 = (r + OX) * cur_k - STAGE_W/2, kx1 = (OX + EXTR - r) * cur_k - STAGE_W/2
  'hoisted constants': (m) => {
    let t = sub(m, '        until i > n {', '        local kx0 = (r + OX) * cur_k - STAGE_W / 2;\n        local kx1 = (OX + EXTR - r) * cur_k - STAGE_W / 2;\n        until i > n {', 'hoist decl');
    t = sub(t, '            r = gh / 2;', '            r = gh / 2;\n            kx0 = (r + OX) * cur_k - STAGE_W / 2;\n            kx1 = (OX + EXTR - r) * cur_k - STAGE_W / 2;', 'hoist per group');
    return sub(t, RECT_BASE, `                cy = ytop - (y + r - OY) * cur_k;
                goto x * cur_k + kx0, cy;
                pen_down;
                goto (x + w) * cur_k + kx1, cy;
                pen_up;`, 'hoist body');
  },
  'hoisted + set x': (m) => {
    let t = sub(m, '        until i > n {', '        local kx0 = (r + OX) * cur_k - STAGE_W / 2;\n        local kx1 = (OX + EXTR - r) * cur_k - STAGE_W / 2;\n        until i > n {', 'hoist decl');
    t = sub(t, '            r = gh / 2;', '            r = gh / 2;\n            kx0 = (r + OX) * cur_k - STAGE_W / 2;\n            kx1 = (OX + EXTR - r) * cur_k - STAGE_W / 2;', 'hoist per group');
    return sub(t, RECT_BASE, `                cy = ytop - (y + r - OY) * cur_k;
                goto x * cur_k + kx0, cy;
                pen_down;
                set_x (x + w) * cur_k + kx1;
                pen_up;`, 'hoist set x');
  },
  // numeric digit parsing instead of string concatenation
  'numeric parse': (m) => {
    let t = sub(m, '                x = f0[i] & f0[i + 1] & f0[i + 2] & f0[i + 3];', '                x = f0[i] * 1000 + f0[i + 1] * 100 + f0[i + 2] * 10 + f0[i + 3];', 'np x');
    t = sub(t, '                y = f0[i + 4] & f0[i + 5] & f0[i + 6] & f0[i + 7];', '                y = f0[i + 4] * 1000 + f0[i + 5] * 100 + f0[i + 6] * 10 + f0[i + 7];', 'np y');
    return sub(t, '                w = f0[i + 8] & f0[i + 9] & f0[i + 10] & f0[i + 11];', '                w = f0[i + 8] * 1000 + f0[i + 9] * 100 + f0[i + 10] * 10 + f0[i + 11];', 'np w');
  },
  // upper bound for any interpreter-side win: decode everything, issue no pen / motion blocks at all
  'decode only (no pen)': (m) =>
    sub(m, RECT_BASE, `                cy = ytop - (y + r - OY) * cur_k;
                cy += (x + w) * cur_k;`, 'decode only'),
};

/** Ring-buffer variant with K slots f0..f{K-1} (see docs/perf.md "Protocol C"). */
export function ringVariant(K, { windowCheck = true } = {}) {
  return (m, stage) => {
    let main = m;
    main = main.replaceAll('f0[', 'fdata[').replaceAll('length f0', 'length fdata');
    main = sub(main, 'var last = 0;', `var last = 0;\nvar fdata = "";\nvar target = 0;\nvar RING_K = ${K};`, 'ring vars');
    main = sub(main, `        if seq != last {
            jump = seq - last;
            last = seq;
            if fallback == 1 {
                fallback = 0;
                erase_all;
                draw_chrome;
            }
            got_frame = 1;
            draw_frame;
            push_event "a," & last, 1;
            # Frames are incremental, so a skipped seq means pixels were lost: ask for a full frame.
            if jump > 1 and jump < 100000 {
                send_event "x," & scene_w & "," & scene_h;
            }
        }`, `        if seq != last {
            target = seq;
            jump = target - last;
            if fallback == 1 {
                fallback = 0;
                erase_all;
                draw_chrome;
            }
            got_frame = 1;
            if jump > RING_K or jump < 1 {
                # The server overran the window (or restarted): only the newest slot is intact. Draw it, ask for a full frame.
                last = target;
                load_slot last;
                draw_frame;
                push_event "a," & last, 1;
                send_event "x," & scene_w & "," & scene_h;
            } else {
                repeat jump {
                    last++;
                    load_slot last;
                    draw_frame;
                }
                push_event "a," & last, 1;
            }
        }`, 'ring loop');
    let slots = '';
    for (let s = 0; s < K; s++) slots += `${s === 0 ? '    if' : '    elif'} slot == ${s} {\n        fdata = f${s};\n    }\n`;
    main = sub(main, '# Decode and draw the frame in f0', `proc load_slot n {\n    local slot = $n % RING_K;\n${slots.replace(/^    /gm, '    ')}}\n\n# Decode and draw the frame in f0`, 'load_slot');
    let st = stage;
    const decl = Array.from({ length: K - 1 }, (_, i) => `cloud f${i + 1};`).join('\n');
    if (K > 1) st = sub(st, 'cloud f0;', `cloud f0;\n${decl}`, 'stage slots');
    return { main, stage: st };
  };
}

export function buildVariant({ draw = (m) => m, ring = null, extra = null } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-variant-'));
  fs.cpSync(BASE, tmp, { recursive: true });
  let main = fs.readFileSync(path.join(tmp, 'main.gs'), 'utf8');
  let stage = fs.readFileSync(path.join(tmp, 'stage.gs'), 'utf8');
  main = draw(main);
  if (ring) ({ main, stage } = ring(main, stage));
  if (extra) ({ main, stage } = extra(main, stage));
  fs.writeFileSync(path.join(tmp, 'main.gs'), main);
  fs.writeFileSync(path.join(tmp, 'stage.gs'), stage);
  try {
    return buildBrowserProject({ projectDirOverride: tmp });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
