// Benchmark diff + encode on synthetic 1280x720 frames.
//   node tools/bench-codec.mjs
import { diffToRuns, fullFrameRuns } from '../server/src/diff.js';
import { encodeFrames } from '../server/src/codec.js';

const W = 1280, H = 720;

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** White page with dark "text" (short black/grey strokes in lines) and a few coloured blocks. */
function textPage(seed, scrollY = 0) {
  const rnd = prng(seed);
  const img = new Uint8Array(W * H * 3).fill(255);
  for (let line = 0; line < 60; line++) {
    const y0 = 20 + line * 11 - scrollY;
    let x = 40;
    while (x < W - 60) {
      const wordLen = 15 + (rnd() * 50 | 0);
      for (let k = 0; k < wordLen; k++) {
        if (rnd() < 0.6) {
          const g = rnd() < 0.5 ? 0 : 60 + (rnd() * 120 | 0); // antialiased grey
          for (let yy = 0; yy < 7; yy++) {
            if (rnd() < 0.6) {
              const y = y0 + yy;
              if (y < 0 || y >= H) continue;
              const i = (y * W + x + k) * 3;
              img[i] = img[i + 1] = img[i + 2] = g;
            }
          }
        }
      }
      x += wordLen + 8;
    }
  }
  for (let b = 0; b < 4; b++) {
    for (let y = 100 + b * 120; y < 160 + b * 120; y++) {
      if (y - scrollY < 0 || y - scrollY >= H) continue;
      img.fill(40 + b * 50, (y * W + 700) * 3, (y * W + 1000) * 3);
    }
  }
  return img;
}

function gradient(shift = 0) {
  const img = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      img[i] = ((x + shift) * 255 / W) | 0;
      img[i + 1] = (y * 255 / H) | 0;
      img[i + 2] = 128;
    }
  }
  return img;
}

function noise(seed) {
  const rnd = prng(seed);
  const img = new Uint8Array(W * H * 3);
  for (let i = 0; i < img.length; i++) img[i] = rnd() * 256;
  return img;
}

const flat = new Uint8Array(W * H * 3).fill(255);
const scenes = [
  ['flat -> text page (first paint)', flat, textPage(1)],
  ['text page, 1 line edit', textPage(1), (() => { const i = textPage(1); i.fill(0, (300 * W + 100) * 3, (300 * W + 400) * 3); return i; })()],
  ['text page scrolled 11px', textPage(1), textPage(1, 11)],
  ['gradient -> gradient shifted 40px', gradient(0), gradient(40)],
  ['full frame (null prev), text page', null, textPage(2)],
  ['full frame (null prev), gradient', null, gradient(0)],
  ['noise -> noise (worst case)', noise(1), noise(2)],
];

function time(fn, reps = 5) {
  fn(); // warm up
  let best = Infinity, out;
  for (let i = 0; i < reps; i++) {
    const t = performance.now();
    out = fn();
    best = Math.min(best, performance.now() - t);
  }
  return { ms: best, out };
}

const rows = [];
for (const [name, prev, next] of scenes) {
  const d = time(() => diffToRuns(prev, next, W, H));
  const e = time(() => encodeFrames({ W, H, runs: d.out }), 3);
  const digits = e.out.reduce((s, p) => s + p.length, 0);
  const groups = new Set(d.out.map((r) => r.rgb)).size;
  rows.push({ scene: name, runs: d.out.length, colours: groups, 'diff ms': +d.ms.toFixed(1), 'encode ms': +e.ms.toFixed(1), digits, payloads: e.out.length });
}
console.table(rows);
