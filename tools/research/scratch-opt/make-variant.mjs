#!/usr/bin/env node
// Copy scratch/browser to a temp dir, replace the per-rect decode in draw_frame by the "fast" version
// (digit arithmetic instead of `&` joins + hoisted per-group constants; SAME wire format F0), and build an .sb3.
// usage: node make-variant.mjs <out.sb3> [fast|base]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '../../../scratch/browser');
const [out, which = 'fast'] = process.argv.slice(2);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'variant-'));
fs.cpSync(src, dir, { recursive: true });
let m = fs.readFileSync(path.join(dir, 'main.gs'), 'utf8');
if (which === 'fast') {
  const a = m.indexOf('        local i = 11;');
  const b = m.indexOf('# ------------------------------------------ thread A');
  if (a < 0 || b < 0) throw new Error('draw_frame layout changed, patch does not apply');
  const D = (s, k) => `f0[i + ${k}] * 1000 + f0[i + ${k + 1}] * 100 + f0[i + ${k + 2}] * 10 + f0[i + ${k + 3}]`;
  const fast = `        local i = 11;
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
            c = f0[i] & f0[i + 1] & f0[i + 2] & f0[i + 3] & f0[i + 4] & f0[i + 5] & f0[i + 6] & f0[i + 7];
            gh = f0[i + 8] * 1000 + f0[i + 9] * 100 + f0[i + 10] * 10 + f0[i + 11];
            cnt = f0[i + 12] * 10000 + f0[i + 13] * 1000 + f0[i + 14] * 100 + f0[i + 15] * 10 + f0[i + 16];
            i += 17;
            r = gh / 2;
            gy0 = ytop - (r - OY) * kk;
            gx0 = (r + OX) * kk - STAGE_W / 2;
            gx1 = (OX - r + EXTR) * kk - STAGE_W / 2;
            set_pen_color c;
            set_pen_size (gh + SZ) * kk;
            repeat cnt {
                x = ${D('x', 0)};
                y = ${D('y', 4)};
                w = ${D('w', 8)};
                i += 12;
                cy = gy0 - y * kk;
                goto x * kk + gx0, cy;
                pen_down;
                if w != gh {
                    goto (x + w) * kk + gx1, cy;
                }
                pen_up;
            }
        }
    }
}

`;
  m = m.slice(0, a) + fast + m.slice(b);
}
fs.writeFileSync(path.join(dir, 'main.gs'), m);
execFileSync('goboscript', ['build', '-i', dir, '-o', out], { stdio: 'inherit' });
fs.rmSync(dir, { recursive: true, force: true });
console.log('built', out, which);
