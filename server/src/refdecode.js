// Reference decoder for the frame payload (docs/protocol.md). It is written POSITIONALLY on
// purpose, the same way the Scratch project decodes: fixed-width digit fields read by index,
// loop until the read position passes the end of the string. Used by tests and tools only.

const MAX_RGB = 0xffffff;

/** Read `width` digits at `pos` as an integer (like `join` of letters of `f0`). */
function field(str, pos, width, what) {
  if (pos + width > str.length) throw new Error(`truncated payload: ${what} at ${pos}`);
  let v = 0;
  for (let i = 0; i < width; i++) {
    const d = str.charCodeAt(pos + i) - 48;
    if (d < 0 || d > 9) throw new Error(`non-digit in ${what} at ${pos + i}`);
    v = v * 10 + d;
  }
  return v;
}

/**
 * @param {string} str payload
 * @returns {{W:number,H:number,flags:number,rects:{x:number,y:number,w:number,h:number,rgb:number}[]}}
 * @throws {Error} on any malformed input (bad version/flags/size, truncated, out-of-scene
 *   rect, w<1, h<1, n<1, rgb out of range, non-digit characters)
 */
export function decodeFrame(str) {
  if (typeof str !== 'string') throw new Error('payload must be a string');
  const ver = field(str, 0, 1, 'version');
  if (ver !== 1) throw new Error(`unsupported version ${ver}`);
  const W = field(str, 1, 4, 'W');
  const H = field(str, 5, 4, 'H');
  const flags = field(str, 9, 1, 'flags');
  if (W < 1 || H < 1) throw new Error(`bad scene size ${W}x${H}`);
  // bit0 = clear; bit1 = batch end (frame-group proposal), no drawing effect; bit2 = "adopt this scene size"
  // (stage-hint auto-adapt, docs/protocol.md "Quality settings"), also no drawing effect for the reference decoder.
  if (flags > 7) throw new Error(`unknown flags ${flags}`);

  const rects = [];
  let pos = 10;
  while (pos < str.length) {
    const rgb = field(str, pos, 8, 'rgb');
    const h = field(str, pos + 8, 4, 'h');
    const n = field(str, pos + 12, 5, 'n');
    pos += 17;
    if (rgb > MAX_RGB) throw new Error(`rgb ${rgb} out of range`);
    if (h < 1) throw new Error('group height must be >= 1');
    if (n < 1) throw new Error('empty group');
    for (let i = 0; i < n; i++) {
      const x = field(str, pos, 4, 'x');
      const y = field(str, pos + 4, 4, 'y');
      const w = field(str, pos + 8, 4, 'w');
      pos += 12;
      if (w < 1) throw new Error('rect width must be >= 1');
      if (x + w > W || y + h > H) throw new Error(`rect (${x},${y},${w},${h}) outside ${W}x${H} scene`);
      rects.push({ x, y, w, h, rgb });
    }
  }
  return { W, H, flags, rects };
}

/**
 * Paint decoded rects (in order) onto a COPY of `base` (RGB Uint8Array W*H*3; null = black)
 * and return the copy. Ignores the clear flag; see `applyFrame`.
 */
export function rasterise(frameRects, W, H, base = null) {
  const out = base ? Uint8Array.from(base) : new Uint8Array(W * H * 3);
  if (out.length !== W * H * 3) throw new RangeError('base has wrong size');
  for (const { x, y, w, h, rgb } of frameRects) {
    const r = (rgb >> 16) & 255, g = (rgb >> 8) & 255, b = rgb & 255;
    for (let yy = y; yy < y + h; yy++) {
      let i = (yy * W + x) * 3;
      for (let xx = 0; xx < w; xx++, i += 3) {
        out[i] = r;
        out[i + 1] = g;
        out[i + 2] = b;
      }
    }
  }
  return out;
}

/** Apply a decoded frame like the project does: clear flag erases (to black here), then paint. */
export function applyFrame(frame, base = null) {
  return rasterise(frame.rects, frame.W, frame.H, frame.flags & 1 ? null : base);
}
