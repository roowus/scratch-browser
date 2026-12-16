#!/usr/bin/env node
// Generate the decode benchmark project (goboscript) and build it into an .sb3.
// usage: node gen.mjs <stub|vm> <outdir> <out.sb3>
//   stub: pen/goto calls replaced by arithmetic into `acc` (pure interpreter cost, transfers to any machine)
//   vm  : real `goto` (pen UP, sprite hidden) + real set_pen_color / set_pen_size, but NO pen_down: VM + sprite cost, no GL work
// Each variant decodes one cloud payload (d0 = format F0, d1 = F1, d3 = F3, see formats.mjs) and must produce the same checksum.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const [flavor = 'stub', outDir = '/tmp/research-scratch-opt/proj', out = '/tmp/research-scratch-opt/bench.sb3'] = process.argv.slice(2);
const PEN = flavor === 'pen';
const VM = flavor === 'vm' || PEN;

/** letters a..b of `src`, relative to position variable `p`, joined with & */
const abs = (src, a, b) => Array.from({ length: b - a + 1 }, (_, k) => `${src}[${a + k}]`).join(' & ');
const letters = (src, p, a, b) => Array.from({ length: b - a + 1 }, (_, k) => `${src}[${p}${a + k ? ' + ' + (a + k) : ''}]`).join(' & ');

/** statements that "draw" a run (x, y, w are variable names). hoist: per-group constants kk, gy0, gx0, gx1 */
function emit(V, { hoist, gh }) {
  const { x, y, w, r, cy, kk, gy0, gx0, gx1, ytop } = V;
  const cyE = hoist ? `${gy0} - ${y} * ${kk}` : `${ytop} - (${y} + ${r} - OY) * cur_k`;
  const g1 = hoist ? `${x} * ${kk} + ${gx0}` : `(${x} + ${r} + OX) * cur_k - STAGE_W / 2`;
  const g2 = hoist ? `(${x} + ${w}) * ${kk} + ${gx1}` : `(${x} + ${w} - ${r} + OX + EXTR) * cur_k - STAGE_W / 2`;
  return PEN
    ? `${cy} = ${cyE};\n goto ${g1}, ${cy};\n pen_down;\n if ${w} != ${gh} { goto ${g2}, ${cy}; }\n pen_up;`
    : VM
    ? `${cy} = ${cyE};\n goto ${g1}, ${cy};\n if ${w} != ${gh} { goto ${g2}, ${cy}; }`
    : `${cy} = ${cyE};\n acc += ${g1} + ${cy};\n if ${w} != ${gh} { acc += ${g2}; }`;
}

const NAMES = ['x', 'y', 'w', 'r', 'cy', 'kk', 'gy0', 'gx0', 'gx1', 'ytop', 'gh'];
const globalsUsed = new Set();
const mkNames = (global) => Object.fromEntries(NAMES.map((n) => [n, global ? `G_${n}` : n]));

/**
 * Grouped decoder, F0 (rect = 4+4+4 digits) or F1 (3+3+3).
 * o: fmt, num (+0 on x,y,w), hoist, parse ('join'|'joinall'|'dig'), loop ('repeat'|'until'), call (null|'args3'|'args5'|'glob'), glob (all work vars global)
 */
function grouped(name, o) {
  const real = o.fmt === 'F1' ? 'd1' : 'd0';
  const src = o.copy ? 'sc' : real;
  const D = o.fmt === 'F1' ? 3 : 4;
  const RW = 3 * D;
  const G = !!(o.call || o.glob);
  const V = mkNames(G);
  const plus = o.num ? ' + 0' : '';
  const sc = 10 ** D;
  let parse;
  if (o.parse === 'joinall') {
    parse = `s = (${letters(src, 'i', 0, RW - 1)})${plus};\n ${V.x} = floor(s / ${sc * sc});\n ${V.y} = floor(s / ${sc}) % ${sc};\n ${V.w} = s % ${sc};`;
  } else if (o.parse === 'dig') {
    const num = (a) => Array.from({ length: D }, (_, k) => `${src}[i + ${a + k}] * ${10 ** (D - 1 - k)}`).join(' + ');
    parse = `${V.x} = ${num(0)};\n ${V.y} = ${num(D)};\n ${V.w} = ${num(2 * D)};`;
  } else {
    parse = `${V.x} = (${letters(src, 'i', 0, D - 1)})${plus};\n ${V.y} = (${letters(src, 'i', D, 2 * D - 1)})${plus};\n ${V.w} = (${letters(src, 'i', 2 * D, 3 * D - 1)})${plus};`;
  }
  let body;
  if (o.call === 'args3') body = `draw_a3 ${V.x}, ${V.y}, ${V.w};`;
  else if (o.call === 'args5') body = `draw_a5 ${V.x}, ${V.y}, ${V.w}, ${V.r}, ${V.gh};`;
  else if (o.call === 'glob') body = `draw_g;`;
  else body = emit(V, { hoist: o.hoist, gh: V.gh });
  if (o.lenevery) body = `n = length ${real};\n ${body}`;
  const rectLoop = o.loop === 'until'
    ? `end = i + cnt * ${RW};\n until i >= end {\n ${parse}\n i += ${RW};\n ${body}\n }`
    : `repeat cnt {\n ${parse}\n i += ${RW};\n ${body}\n }`;
  const loc = (n) => (G ? '' : `local ${n} = 0;\n`);
  const hoistLines = o.hoist ? `${V.kk} = cur_k;\n ${V.gy0} = ${V.ytop} - (${V.r} - OY) * cur_k;\n ${V.gx0} = (${V.r} + OX) * cur_k - STAGE_W / 2;\n ${V.gx1} = (OX - ${V.r} + EXTR) * cur_k - STAGE_W / 2;` : '';
  const penG = VM ? `set_pen_color c;\n set_pen_size (${V.gh} + SZ) * cur_k;` : `pc = c;\n ps = (${V.gh} + SZ) * cur_k;`;
  if (G) for (const n of NAMES) globalsUsed.add(`G_${n}`);
  return `proc v_${name} {
 local n = length ${real};
 ${o.copy ? `local sc = ${real};` : ''}
 local i = 11;
 local c = 0;
 local cnt = 0;
 local s = 0;
 local end = 0;
 ${NAMES.filter((n) => !['x', 'y', 'w', ...(G ? NAMES : [])].includes(n) || (!G && ['x', 'y', 'w'].includes(n))).map(loc).join(' ')}
 ${G ? `${V.ytop} = STAGE_H / 2 - BAR;` : `${V.ytop} = STAGE_H / 2 - BAR;`}
 until i > n {
 c = ${'(' + letters(src, 'i', 0, 7) + ')'};
 ${V.gh} = (${letters(src, 'i', 8, 11)}) + 0;
 cnt = (${letters(src, 'i', 12, 16)}) + 0;
 i += 17;
 ${V.r} = ${V.gh} / 2;
 ${penG}
 ${hoistLines}
 ${rectLoop}
 }
}
`;
}

/** Palette stream decoder F3 (row-major, implicit x, y; see formats.mjs). */
function stream(name, o) {
  const V = mkNames(false);
  const plus = o.num ? ' + 0' : '';
  const body = emit(V, { hoist: o.hoist, gh: 1 });
  const dg = (a, n) => Array.from({ length: n }, (_, k) => `d3[i + ${a + k}] * ${10 ** (n - 1 - k)}`).join(' + ');
  const ciE = o.dig ? dg(0, 4) : `(${letters('d3', 'i', 0, 3)})${plus}`;
  const wE = o.dig ? dg(4, 3) : `(${letters('d3', 'i', 4, 6)})${plus}`;
  const skE = o.dig ? dg(4, 6) : `(${letters('d3', 'i', 4, 9)}) + 0`;
  return `proc v_${name} {
 local n = length d3;
 local np = (${abs('d3', 11, 15)}) + 0;
 local i = 16;
 local pos = 0;
 local ci = 0;
 local x = 0;
 local y = 0;
 local w = 0;
 local cy = 0;
 local ytop = STAGE_H / 2 - BAR;
 local r = 0.5;
 local kk = cur_k;
 local gy0 = ytop - (r - OY) * cur_k;
 local gx0 = (r + OX) * cur_k - STAGE_W / 2;
 local gx1 = (OX - r + EXTR) * cur_k - STAGE_W / 2;
 local WW = (${abs('d3', 2, 5)}) + 0;
 delete pal;
 repeat np {
 add (${letters('d3', 'i', 0, 7)}) to pal;
 i += 8;
 }
 until i > n {
 ci = ${ciE};
 if ci == 0 {
 pos += ${skE};
 i += 10;
 } else {
 w = ${wE};
 i += 7;
 y = floor(pos / WW);
 x = pos - y * WW;
 ${VM ? 'set_pen_color pal[ci];' : 'pc = pal[ci];'}
 ${body}
 pos += w;
 }
 }
}
`;
}

// ----------------------------------------------------------------------------------------------- variants
const VARIANTS = [
  ['floor', null],
  ['cur', () => grouped('cur', { fmt: 'F0' })],
  ['cur2', () => grouped('cur2', { fmt: 'F0' })],
  ['num', () => grouped('num', { fmt: 'F0', num: true })],
  ['hoist', () => grouped('hoist', { fmt: 'F0', hoist: true })],
  ['numhoist', () => grouped('numhoist', { fmt: 'F0', num: true, hoist: true })],
  ['joinall', () => grouped('joinall', { fmt: 'F0', num: true, hoist: true, parse: 'joinall' })],
  ['dig', () => grouped('dig', { fmt: 'F0', num: true, hoist: true, parse: 'dig' })],
  ['copy', () => grouped('copy', { fmt: 'F0', num: true, hoist: true, copy: true })],
  ['lenevery', () => grouped('lenevery', { fmt: 'F0', num: true, hoist: true, lenevery: true })],
  ['until', () => grouped('until', { fmt: 'F0', num: true, hoist: true, loop: 'until' })],
  ['globals', () => grouped('globals', { fmt: 'F0', num: true, hoist: true, glob: true })],
  ['pargs3', () => grouped('pargs3', { fmt: 'F0', num: true, hoist: true, call: 'args3' })],
  ['pargs5', () => grouped('pargs5', { fmt: 'F0', num: true, hoist: true, call: 'args5' })],
  ['pglob', () => grouped('pglob', { fmt: 'F0', num: true, hoist: true, call: 'glob' })],
  ['f1', () => grouped('f1', { fmt: 'F1', num: true, hoist: true })],
  ['f1joinall', () => grouped('f1joinall', { fmt: 'F1', num: true, hoist: true, parse: 'joinall' })],
  ['f3', () => stream('f3', { num: true, hoist: true })],
  ['f1dig', () => grouped('f1dig', { fmt: 'F1', hoist: true, parse: 'dig' })],
  ['f3dig', () => stream('f3dig', { hoist: true, dig: true })],
  ['f3plain', () => stream('f3plain', {})],
];

const parts = VARIANTS.map(([, f]) => (f ? f() : ''));
const V = mkNames(true);
const drawProcs = (() => {
  // a warp proc with 3 / 5 args, and one using only globals; state shared via G_* globals
  const hoist = true;
  const a3 = emit({ ...V, x: 'x', y: 'y', w: 'w' }, { hoist, gh: V.gh });
  const a5 = emit({ ...V, x: 'x', y: 'y', w: 'w', gh: 'gh' }, { hoist, gh: 'gh' });
  const g = emit({ ...V }, { hoist, gh: V.gh });
  return `proc draw_a3 x, y, w {\n ${a3.replace(/\bx\b/g, '$x').replace(/\by\b/g, '$y').replace(/\bw\b/g, '$w')}\n}\nproc draw_a5 x, y, w, r, gh {\n ${a5.replace(/\bx\b/g, '$x').replace(/\by\b/g, '$y').replace(/\bw\b/g, '$w').replace(/\bgh\b/g, '$gh').replace(/(?<![\w$])r\b/g, '$r')}\n}\nproc draw_g {\n ${g}\n}\n`;
})();

const ids = VARIANTS.map(([n]) => n);
const dispatch = ids.map((n, k) => `${k ? 'elif' : 'if'} $v == ${k + 1} { ${n === 'floor' ? 'v_floor;' : `v_${n};`} }`).join('\n ');

const globalsDecl = [...globalsUsed].map((n) => `var ${n} = 0;`).join('\n') + '\nvar G_gx = 0;\nvar G_gy = 0;\nvar G_gw = 0;';

const main = `costumes "blank.svg";
var acc = 0;
var pc = 0;
var ps = 0;
var report = "";
var t0 = 0;
var t1 = 0;
var STAGE_W = 960;
var STAGE_H = 720;
var BAR = 48;
var OX = 0;
var OY = 0;
var SZ = 0;
var EXTR = 0;
var cur_k = 1;
var junk = 0;
var rep = 0;
var ti = 0;
var rnd = 0;
list pal;
${globalsDecl}

# the loop floor: same iteration count and cursor arithmetic, no decoding (so decode cost = variant - floor)
proc v_floor {
 local i = 11;
 local c = 0;
 local cnt = 0;
 cnt = 87000;
 repeat cnt {
 i += 12;
 acc += 1;
 }
}
${parts.join('\n')}
${drawProcs}
proc bench v, nrep {
 acc = 0;
 t0 = days_since_2000();
 repeat $nrep {
 ${dispatch}
 }
 t1 = days_since_2000();
 report &= $v & "," & ((t1 - t0) * 86400) & "," & acc & ";";
}

onflag {
 hide;
 pen_up;
 STAGE_W = 960;
 STAGE_H = 720;
 BAR = 48;
 OX = 0;
 OY = 0;
 SZ = -0.016;
 EXTR = 0.02;
 cur_k = 1;
 report = "";
 wait_until go == 1;
 junk = res;
 rnd = 0;
 repeat rounds {
 ti = 0;
 repeat ${ids.length} {
 rep = (ti + rnd * 4) % ${ids.length} + 1;
 bench rep, reps;
 ti += 1;
 }
 rnd += 1;
 }
 res = report;
}
`;

const stage = `costumes "blank.svg";
cloud d0;
cloud d1;
cloud d3;
cloud go;
cloud res;
cloud rounds;
cloud reps;
`;
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'main.gs'), main);
fs.writeFileSync(path.join(outDir, 'stage.gs'), stage);
fs.copyFileSync(path.join(here, '../../../scratch/browser/blank.svg'), path.join(outDir, 'blank.svg'));
fs.writeFileSync(path.join(outDir, 'goboscript.toml'), 'frame_rate = 60\nno_miscellaneous_limits = true\nno_sprite_fencing = true\nframe_interpolation = false\nhigh_quality_pen = false\nstage_width = 960\nstage_height = 720\n');
fs.writeFileSync(path.join(outDir, 'variants.json'), JSON.stringify(ids));
execFileSync('goboscript', ['build', '-i', outDir, '-o', out], { stdio: 'inherit' });
console.log('built', out, ids.length, 'variants');
