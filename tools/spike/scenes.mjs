// Synthetic test scenes for the rendering spike: a gap-free, overlap-free partition of the
// screen into solid-colour rectangles, plus a reference rasteriser and the spike payload encoder.

/** Small deterministic PRNG so runs are reproducible. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomColour(rnd) {
  return (Math.floor(rnd() * 256) << 16) | (Math.floor(rnd() * 256) << 8) | Math.floor(rnd() * 256);
}

/** Sorted, distinct cut positions strictly inside (0, len). */
function cuts(rnd, len, count) {
  const set = new Set();
  const want = Math.min(count, len - 1);
  while (set.size < want) set.add(1 + Math.floor(rnd() * (len - 1)));
  return [0, ...[...set].sort((a, b) => a - b), len];
}

/**
 * kind 'runs'   : every rect is 1px high (what scanline run-length coding produces)
 * kind 'blocks' : jittered grid of larger rects (what a flat-colour web page looks like)
 * Returns [{x,y,w,h,rgb}]. `rects` is a target, the real count is close to it.
 */
export function makeScene(kind, W, H, rects, seed = 1) {
  const rnd = mulberry32(seed);
  const out = [];
  if (kind === 'runs') {
    const perRow = Math.max(1, Math.round(rects / H));
    for (let y = 0; y < H; y++) {
      const xs = cuts(rnd, W, perRow - 1);
      for (let i = 0; i + 1 < xs.length; i++) {
        out.push({ x: xs[i], y, w: xs[i + 1] - xs[i], h: 1, rgb: randomColour(rnd) });
      }
    }
  } else if (kind === 'blocks') {
    const cols = Math.max(1, Math.round(Math.sqrt((rects * W) / H)));
    const rowsPer = Math.max(1, Math.round(rects / cols));
    const xs = cuts(rnd, W, cols - 1);
    for (let i = 0; i + 1 < xs.length; i++) {
      const ys = cuts(rnd, H, rowsPer - 1);
      for (let j = 0; j + 1 < ys.length; j++) {
        out.push({ x: xs[i], y: ys[j], w: xs[i + 1] - xs[i], h: ys[j + 1] - ys[j], rgb: randomColour(rnd) });
      }
    }
  } else if (kind === 'probe') {
    // Calibration probe. seed 1 = A: nothing (white background). other seed = B: black runs on every 16th row
    // (y%16==8) at x = 20 (w=20), 100 (w=1), 140 (w=2), 180 (w=3); `rects` is ignored.
    if (seed !== 1) {
      for (let y = 8; y < H; y += 16) {
        for (const [x, w] of [[20, 20], [100, 1], [140, 2], [180, 3]]) out.push({ x, y, w, h: 1, rgb: 0 });
      }
    }
  } else {
    throw new Error(`unknown scene kind ${kind}`);
  }
  return out;
}

/** Reference rasteriser: RGB buffer (W*H*3) of the scene. */
export function rasterise(rects, W, H) {
  const buf = Buffer.alloc(W * H * 3);
  for (const { x, y, w, h, rgb } of rects) {
    const r = (rgb >> 16) & 255;
    const g = (rgb >> 8) & 255;
    const b = rgb & 255;
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) {
        const o = (yy * W + xx) * 3;
        buf[o] = r;
        buf[o + 1] = g;
        buf[o + 2] = b;
      }
    }
  }
  return buf;
}

const pad = (n, width) => String(n).padStart(width, '0');

/**
 * Spike payload (digits only), must stay in sync with scratch/spike/main.gs:
 *   header: mode(1) W(4) H(4) ox(4) oy(4) k(7) extL(4) extR(4) sz(4) passes(1)   = 37 digits
 *           ox, oy, extL, extR, sz in thousandths of a scene px with +5000 bias; k = pen units per scene px * 1000000
 *   record: x(4) y(4) w(4) h(4) rgb(8)                                    = 24 digits each
 */
export function encodePayload(W, H, rects, { mode = 1, ox = 0, oy = 0, k = 1, extL = 0, extR = 0, sz = 0, passes = 1 } = {}) {
  const thousandths = (v) => pad(Math.round(v * 1000) + 5000, 4);
  const parts = [String(mode), pad(W, 4), pad(H, 4), thousandths(ox), thousandths(oy), pad(Math.round(k * 1000000), 7),
    thousandths(extL), thousandths(extR), thousandths(sz), String(passes)];
  for (const { x, y, w, h, rgb } of rects) parts.push(pad(x, 4) + pad(y, 4) + pad(w, 4) + pad(h, 4) + pad(rgb, 8));
  return parts.join('');
}
