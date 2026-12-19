#!/usr/bin/env node
// Generate micro-benchmark projects (goboscript) for: key dispatch alternatives, warp vs non-warp, proc call overhead, idle loop rate.
// usage: node gen-micro.mjs <outdir> <out.sb3>    results are reported through the cloud variable `res` (see run-micro.mjs)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const [outDir = '/tmp/research-scratch-opt/proj-micro', out = '/tmp/research-scratch-opt/micro.sb3', hatsN = '0'] = process.argv.slice(2);

// the same key names the real project forwards (letters, digits, punctuation, specials): 100 of them
const keys = ['up arrow', 'down arrow', 'left arrow', 'right arrow', 'space', 'enter', 'backspace', 'escape', 'page up', 'page down', 'home', 'end', 'delete',
  ...'abcdefghijklmnopqrstuvwxyz', ...'0123456789', ...'-=[]\;\',./`', ...'!@#$%^&*()', ...'_+{}|:"<>?~'];
const q = (s) => JSON.stringify(s);
const NK = keys.length;

const chain = (v) => keys.map((k, i) => `${i ? 'elif' : 'if'} ${v} == ${q(k)} { acc += ${i + 1}; }`).join('\n ');
// numeric if chain on the key INDEX (what a hat could pass instead of a name)
const nchain = (v) => keys.map((k, i) => `${i ? 'elif' : 'if'} ${v} == ${i + 1} { acc += ${i + 1}; }`).join('\n ');
// binary search over the index with numeric compares
function bsearch(v, lo, hi, ind = ' ') {
  if (lo === hi) return `${ind}acc += ${lo};`;
  const mid = (lo + hi) >> 1;
  return `${ind}if ${v} <= ${mid} {\n${bsearch(v, lo, mid, ind + ' ')}\n${ind}} else {\n${bsearch(v, mid + 1, hi, ind + ' ')}\n${ind}}`;
}

const N = 1_000_000;
const tests = [
  // [name, proc body per iteration (idx in 1..NK cycling, nm = key name)]
  ['loop floor (idx, name fetch)', 'nm = keys[idx];'],
  ['elif chain, string ==, 100 names (avg position 50)', `nm = keys[idx];\n ${chain('nm')}`],
  ['elif chain, string ==, first name only (best case)', `nm = keys[1];\n ${chain('nm')}`],
  ['elif chain, string ==, last name only (worst case)', `nm = keys[${NK}];\n ${chain('nm')}`],
  ['list index-of (item # of name in keys)', `nm = keys[idx];\n found = nm in keys;\n acc += found;`],
  ['elif chain, numeric ==, 100 indexes (avg 50)', `${nchain('idx')}`],
  ['binary search on index, 7 numeric compares', `${bsearch('idx', 1, NK)}`],
  ['table lookup list[idx] (arithmetic dispatch)', `acc += tbl[idx];`],
  ['8-way elif chain like on_key (7 string ==)', `nm = keys[idx];\n if nm == "up arrow" { acc += 1; } elif nm == "down arrow" { acc += 2; } elif nm == "page up" { acc += 3; } elif nm == "page down" { acc += 4; } elif nm == "shift" { acc += 5; } elif nm == "control" { acc += 6; } else { acc += 7; }`],
];

const procs = tests.map(([, body], k) => `proc t${k + 1} {\n idx = 1;\n repeat ${N} {\n ${body}\n idx += 1;\n if idx > ${NK} { idx = 1; }\n }\n}`).join('\n');
const dispatch = tests.map((_, k) => `${k ? 'elif' : 'if'} $t == ${k + 1} { t${k + 1}; }`).join('\n ');
const names = JSON.stringify(tests.map(([n]) => n));

const callTests = `
proc inl { repeat ${N} { acc += idx; idx += 1; } }
proc leaf a { acc += $a; }
proc c_warp1 { repeat ${N} { leaf idx; idx += 1; } }
nowarp proc leafnw a { acc += $a; }
proc c_nowarp1 { repeat ${N} { leafnw idx; idx += 1; } }
proc leaf3 a, b, c { acc += $a + $b + $c; }
proc c_warp3 { repeat ${N} { leaf3 idx, 2, 3; idx += 1; } }
proc leafg { acc += gidx; }
proc c_glob { repeat ${N} { gidx = idx; leafg; idx += 1; } }
proc leafl a { local t = $a * 2; acc += t; }
proc c_local { repeat ${N} { leafl idx; idx += 1; } }
nowarp proc nw_loop { repeat ${N / 10} { acc += idx; idx += 1; } }
proc ctests t {
 idx = 1;
 if $t == 1 { inl; } elif $t == 2 { c_warp1; } elif $t == 3 { c_nowarp1; } elif $t == 4 { c_warp3; } elif $t == 5 { c_glob; } elif $t == 6 { c_local; }
}
`;
const callNames = ['inline loop body (floor)', 'call warp proc, 1 arg', 'call nowarp proc from warp loop (inherits warp)', 'call warp proc, 3 args', 'globals instead of args', 'call proc with a local variable'];

const hats = Array.from({ length: +hatsN }, (_, i) => `onkey ${q(keys[i % NK])} { hits += 1; }`).join('\n');

const main = `costumes "blank.svg";
var acc = 0;
var idx = 1;
var gidx = 0;
var nm = "";
var found = 0;
var report = "";
var t0 = 0;
var hits = 0;
var iter = 0;
var junk = 0;
var ti = 0;
list keys = [${keys.map(q).join(', ')}];
list tbl = [${keys.map((k, i) => i + 1).join(', ')}];
${procs}
${callTests}
proc runt t {
 acc = 0;
 idx = 1;
 t0 = days_since_2000();
 if $t > 0 { ${dispatch} }
 report &= $t & "," & ((days_since_2000() - t0) * 86400) & ";";
}
proc runc t {
 acc = 0;
 idx = 1;
 t0 = days_since_2000();
 ctests $t;
 report &= "c" & $t & "," & ((days_since_2000() - t0) * 86400) & ";";
}
onflag {
 hide;
 pen_up;
 report = "";
 wait_until go == 1;
 junk = res;
 repeat rounds {
 ti = 1;
 repeat ${tests.length} { runt ti; ti += 1; }
 ti = 1;
 repeat 6 { runc ti; ti += 1; }
 }
 # non-warp loop (yields every iteration; nothing requested a redraw, so the sequencer keeps stepping within the frame)
 acc = 0; idx = 1;
 t0 = days_since_2000();
 repeat ${N / 10} { acc += idx; idx += 1; }
 report &= "nw_hat_loop," & ((days_since_2000() - t0) * 86400) & ";";
 acc = 0; idx = 1;
 t0 = days_since_2000();
 nw_loop;
 report &= "nw_proc_loop," & ((days_since_2000() - t0) * 86400) & ";";
 # idle polling loop: iterations in 1 s
 iter = 0;
 t0 = days_since_2000();
 until (days_since_2000() - t0) * 86400 > 1 { iter += 1; }
 report &= "idle_iters_per_s," & iter & ";";
 # non-warp loop WITH a redraw each iteration (visible sprite moves): expect one iteration per frame
 show;
 t0 = days_since_2000();
 repeat 30 { change_x 1; }
 report &= "redraw_30_iters_sec," & ((days_since_2000() - t0) * 86400) & ";";
 hide;
 res = report;
}
${hats}
`;
const stage = `costumes "blank.svg";
cloud go;
cloud res;
cloud rounds;
`;
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'main.gs'), main);
fs.writeFileSync(path.join(outDir, 'stage.gs'), stage);
fs.copyFileSync(path.join(here, '../../../scratch/browser/blank.svg'), path.join(outDir, 'blank.svg'));
fs.writeFileSync(path.join(outDir, 'goboscript.toml'), 'frame_rate = 30\nno_miscellaneous_limits = true\nno_sprite_fencing = true\nframe_interpolation = false\nhigh_quality_pen = false\nstage_width = 960\nstage_height = 720\n');
fs.writeFileSync(path.join(outDir, 'names.json'), JSON.stringify({ tests: JSON.parse(names), calls: callNames, N }));
execFileSync('goboscript', ['build', '-i', outDir, '-o', out], { stdio: 'inherit' });
console.log('built', out);
