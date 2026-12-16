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
