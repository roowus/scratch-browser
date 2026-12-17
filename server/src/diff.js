// Pixel diffing: turn two frames into horizontal runs of constant colour.
//
// Image format: RGB `Uint8Array` (or Buffer) of length W*H*3, row-major, top-left origin,
// 3 bytes per pixel (R,G,B). With sharp: `await img.removeAlpha().raw().toBuffer()`.
//
// A run is `{x, y, w, rgb}`: `w` pixels starting at (x,y) in row y, all of colour `rgb`
// (24-bit integer, R*65536 + G*256 + B). Runs are returned row by row, left to right, and
// never overlap. `diffToRuns` returns runs that cover EXACTLY the changed pixels (a pixel
// that is identical in prev and next is never inside a run); a changed span holding several
// colours is split into one run per colour.

function checkArgs(next, W, H, what) {
  if (!Number.isInteger(W) || !Number.isInteger(H) || W < 1 || H < 1) {
    throw new RangeError(`bad size ${W}x${H}`);
  }
  if (!(next instanceof Uint8Array) || next.length !== W * H * 3) {
    throw new RangeError(`${what} must be a Uint8Array of ${W}*${H}*3 bytes`);
  }
}

/**
 * Changed pixels of `next` relative to `prev` as runs. `prev` may be null/undefined
 * (first frame: every pixel is "changed").
 * @param {Uint8Array|null} prev RGB W*H*3
 * @param {Uint8Array} next RGB W*H*3
 * @returns {{x:number,y:number,w:number,rgb:number}[]}
 */
export function diffToRuns(prev, next, W, H) {
  checkArgs(next, W, H, 'next');
  if (prev == null) return fullFrameRuns(next, W, H);
  checkArgs(prev, W, H, 'prev');

  const runs = [];
  const stride = W * 3;
  for (let y = 0; y < H; y++) {
    const row = y * stride;
    // Fast path: identical rows are skipped with a native memcmp.
    if (
      Buffer.compare(
        Buffer.from(prev.buffer, prev.byteOffset + row, stride),
        Buffer.from(next.buffer, next.byteOffset + row, stride),
      ) === 0
    ) {
      continue;
    }
    let x = 0;
    let i = row;
    while (x < W) {
      // skip unchanged pixels
      const r = next[i], g = next[i + 1], b = next[i + 2];
      if (r === prev[i] && g === prev[i + 1] && b === prev[i + 2]) {
        x++;
        i += 3;
        continue;
      }
      // start of a changed run of colour (r,g,b); extend while the pixel is changed AND equal
      const start = x;
      x++;
      i += 3;
      while (
        x < W &&
        next[i] === r && next[i + 1] === g && next[i + 2] === b &&
        (prev[i] !== r || prev[i + 1] !== g || prev[i + 2] !== b)
      ) {
        x++;
        i += 3;
      }
      runs.push({ x: start, y, w: x - start, rgb: (r << 16) | (g << 8) | b });
    }
  }
  return runs;
}

/**
 * A COPY of `img` moved by (dx, dy): the pixel at scene position (x, y) becomes the source
 * pixel at (x - dx, y - dy) (content moved right/down for positive dx/dy). Pixels with no
 * source (the revealed strip; `y - dy` or `x - dx` outside the scene) are left BLACK, which is
 * part of the contract with `diffShiftedRuns`: that function treats a sourceless base pixel as
 * black, so drawing `diffShiftedRuns(prev, next, W, H, dx, dy)` on top of `shiftImage(prev, ...)`
 * reproduces `next` exactly.
 * @param {Uint8Array} img RGB W*H*3
 * @returns {Uint8Array} new buffer, W*H*3
 */
export function shiftImage(img, W, H, dx, dy) {
  checkArgs(img, W, H, 'img');
  const out = new Uint8Array(W * H * 3);
  const stride = W * 3;
  for (let y = 0; y < H; y++) {
    const ys = y - dy;
    if (ys < 0 || ys >= H) continue;
    for (let x = 0; x < W; x++) {
      const xs = x - dx;
      if (xs < 0 || xs >= W) continue;
      const s = ys * stride + xs * 3;
      const d = y * stride + x * 3;
      out[d] = img[s];
      out[d + 1] = img[s + 1];
      out[d + 2] = img[s + 2];
    }
  }
  return out;
}

/**
 * Changed pixels of `next` relative to `prev` SHIFTED by (dx, dy), as runs (same shape and
 * order as `diffToRuns`). A scene pixel (x, y) counts as UNCHANGED when `next[y][x]` equals
 * `prev[y - dy][x - dx]`; a pixel whose source lies outside the scene (the revealed strip) is
 * compared against BLACK, exactly what `shiftImage(prev, ...)` puts there.
 *
 * This is the scroll-compensation primitive: on a scroll by `dy` rows (content moves up,
 * so `dy` is NEGATIVE here for a downward scroll — `next[y] == prev[y - dy]`), a static page
 * satisfies `next == shiftImage(prev, W, H, 0, dy)` almost everywhere and the runs shrink from
 * "the whole page" (every pixel's colour changes) to just the newly revealed strip and the
 * anti-aliasing seam. The receiver must hold the SHIFTED picture as its base: drawing these
 * runs on top of `shiftImage(prev, ...)` gives exactly `next` (rasterise-exact, same guarantee
 * as `diffToRuns` against an unshifted base), while drawing them on top of the UNSHIFTED
 * previous picture would NOT give `next` — pixels that moved without changing colour are not
 * in the runs. So this alone is not enough for a receiver that cannot move its canvas (the
 * Scratch pen layer cannot be blitted); it needs a project-side shift op, i.e. it is a
 * protocol proposal (see docs/high-motion.md), not something `live.js` can use by itself.
 *
 * `prev` may be null/undefined (same as `diffToRuns`: every pixel changed). Non-integer dx/dy throw.
 * @param {Uint8Array|null} prev RGB W*H*3
 * @param {Uint8Array} next RGB W*H*3
 * @param {number} dx content shift, scene pixels (any integer)
 * @param {number} dy content shift, scene pixels (a downward scroll by s pixels is dy = -s)
 */
export function diffShiftedRuns(prev, next, W, H, dx, dy) {
  if (!Number.isInteger(dx) || !Number.isInteger(dy)) throw new RangeError('dx/dy must be integers');
  checkArgs(next, W, H, 'next');
  if (prev == null || (dx === 0 && dy === 0)) return diffToRuns(prev, next, W, H);
  checkArgs(prev, W, H, 'prev');

  const runs = [];
  const stride = W * 3;
  const prevBuf = Buffer.from(prev.buffer, prev.byteOffset, prev.length);
  const nextBuf = Buffer.from(next.buffer, next.byteOffset, next.length);
  // Is the shifted base pixel (the one `next[y][x]` is compared against) equal to (r,g,b)?
  // Out-of-scene source = black, matching shiftImage's fill.
  const baseIs = (x, y, r, g, b) => {
    const ys = y - dy;
    const xs = x - dx;
    if (ys < 0 || ys >= H || xs < 0 || xs >= W) return r === 0 && g === 0 && b === 0;
    const j = ys * stride + xs * 3;
    return prev[j] === r && prev[j + 1] === g && prev[j + 2] === b;
  };
  for (let y = 0; y < H; y++) {
    const ys = y - dy;
    if (dx === 0 && ys >= 0 && ys < H) {
      // Fast path (the scroll case): whole-row compare against the shifted source row.
      const src = ys * stride;
      if (Buffer.compare(prevBuf.subarray(src, src + stride), nextBuf.subarray(y * stride, y * stride + stride)) === 0) continue;
    }
    let x = 0;
    let i = y * stride;
    while (x < W) {
      const r = next[i], g = next[i + 1], b = next[i + 2];
      if (baseIs(x, y, r, g, b)) {
        x++;
        i += 3;
        continue;
      }
      // Start of a changed run of colour (r,g,b): extend while the pixel is changed AND equal.
      const start = x;
      x++;
      i += 3;
      while (x < W && next[i] === r && next[i + 1] === g && next[i + 2] === b && !baseIs(x, y, r, g, b)) {
        x++;
        i += 3;
      }
      runs.push({ x: start, y, w: x - start, rgb: (r << 16) | (g << 8) | b });
    }
  }
  return runs;
}

/**
 * Every pixel of `next` as runs of equal colour (used for the first frame / clear).
 * @param {Uint8Array} next RGB W*H*3
 */
export function fullFrameRuns(next, W, H) {
  checkArgs(next, W, H, 'next');
  const runs = [];
  const stride = W * 3;
  for (let y = 0; y < H; y++) {
    let x = 0;
    let i = y * stride;
    while (x < W) {
      const r = next[i], g = next[i + 1], b = next[i + 2];
      const start = x;
      x++;
      i += 3;
      while (x < W && next[i] === r && next[i + 1] === g && next[i + 2] === b) {
        x++;
        i += 3;
      }
      runs.push({ x: start, y, w: x - start, rgb: (r << 16) | (g << 8) | b });
    }
  }
  return runs;
}
