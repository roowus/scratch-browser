// Frame payload encoder, see docs/protocol.md "Frame payload".
//
//   frame  := ver(1) W(4) H(4) flags(1)  group*
//   group  := rgb(8) h(4) n(5)  rect{n}
//   rect   := x(4) y(4) w(4)
//
// BENCHMARK (tools/bench-codec.mjs; 1280x720, node 26, best of N, diff = diffToRuns, enc = encodeFrames)
//   scene                              runs    colours  diff ms  enc ms   digits      payloads
//   flat -> text page (first paint)    125484  123      13.6     51.9     1,507,936   2
//   text page, 1 line edit             44      1        1.0      0.1      555         1
//   text page scrolled 11px            190290  122      9.9      41.4     2,285,618   3
//   gradient -> shifted 40px           184320  65280    9.0      52.3     3,321,640   4
//   full frame (null prev), text page  216222  124      7.6      31.5     2,596,836   3
//   full frame (null prev), gradient   183600  65025    6.3      46.3     3,308,665   4
//   noise -> noise (worst case)        921600  896806   102      779      26,305,172  27
// The diff core is ~8 ms even for noise; the rest of the worst-case "diff" time is allocating and
// garbage-collecting 920k run objects. Noise encode time is dominated by 900k distinct colour groups.
// Cost per run is 12 digits plus 17 per colour group, so noisy/gradient content is mostly group headers.

export const PROTOCOL_VERSION = 1;
// One cloud variable value per frame. 1,000,000 was the old value (a scroll at 960x672 splits
// into 3 payloads and the project draws each as it arrives: the visible "bands"). The real
// TurboWarp player accepts far bigger values (verified up to 3,000,000 digits, one WebSocket
// message, stage drawn: tools/e2e/payload.test.mjs), and 3M is one whole-page update at any
// realistic scene size, so one logical update = one frame = drawn atomically.
export const MAX_PAYLOAD_DIGITS = 3_000_000;
export const MAX_DIMENSION = 9999;
export const MAX_GROUP_RECTS = 99999;
export const MAX_RGB = 0xffffff;
export const FLAG_CLEAR = 1;
// PROPOSAL (docs/high-motion.md, "frame groups", not yet in docs/protocol.md): bit1 (value 2)
// on the LAST payload of one logical update means "draw now". A project that knows the bit
// defers drawing every payload of the batch until it arrives, so an update that still splits
// never shows its earlier frames as a partial repaint (bands). Servers that do not set it and
// projects that ignore it behave exactly as today.
export const FLAG_BATCH_END = 2;
// NEWEST-FRAME-WINS (docs/pipeline.md "Newest-frame-wins", docs/video-mode.md): bit2 (value 4)
// means "this frame alone reproduces the complete picture": every scene pixel is covered by its
// runs, so the project may draw it WITHOUT the frames before it. When several frames are waiting
// (they arrived faster than the render loop draws), the project peeks at the NEWEST one and, if
// it carries this bit, acks the whole backlog and draws only that frame -- the user's "finish
// drawing the current frame, then skip straight to the newest complete frame". The flags field
// is ONE digit, so the bit reuses the value freed when the old stage-hint/adopt bit (also 4) was
// removed; the worst combination clear|batch|selfContained = 7 still fits one digit (8/9 unused).
export const FLAG_SELFCONTAINED = 4;
export const FLAG_KNOWN = FLAG_CLEAR | FLAG_BATCH_END | FLAG_SELFCONTAINED;
export const HEADER_DIGITS = 10;
export const GROUP_HEADER_DIGITS = 17; // rgb(8) h(4) n(5)
export const RECT_DIGITS = 12; // x(4) y(4) w(4)

// "0000".."9999": avoids padStart() allocations in the hot loop.
const P4 = new Array(10000);
for (let i = 0; i < 10000; i++) P4[i] = String(i).padStart(4, '0');

/**
 * Encode runs into one or more complete frame payloads (strings of digits).
 *
 * Runs are grouped BY COLOUR (one group per colour, in order of first appearance; runs inside
 * a group keep their input order). Groups above 99999 rects are split into several groups, and
 * the result is split into several payloads so that none exceeds `maxDigits`. Every payload is a
 * complete valid frame; only the first one carries the clear flag.
 *
 * With `endOfBatch` (frame-group proposal, FLAG_BATCH_END) the LAST payload emitted also carries
 * flags bit1 ("this was the last frame of the update; draw now"). Projects that ignore bit1 are
 * unaffected; `refdecode` accepts and ignores it.
 *
 * With `selfContained` (newest-frame-wins, FLAG_SELFCONTAINED) the payload is marked "this frame
 * alone reproduces the complete picture" (flags bit2). The bit is only truthful on a SINGLE-payload
 * encode -- a full capture that split is not reproducible from one frame -- so the codec sets it
 * only when exactly one payload came out (also on the header-only clear payload: the complete
 * picture is the blank one). Callers pass it for captures whose runs cover the whole scene: every
 * video-tier frame and a normal-mode full.
 *
 * An empty `runs` with `clear=false` returns `[]` (nothing to send); with `clear=true` it returns
 * a single header-only payload.
 *
 * @param {{W:number,H:number,runs:{x:number,y:number,w:number,rgb:number}[],clear?:boolean,maxDigits?:number,endOfBatch?:boolean,selfContained?:boolean}} o
 * @returns {string[]}
 * @throws {RangeError} on invalid sizes, runs outside the scene, w<1, rgb out of range
 */
export function encodeFrames({ W, H, runs, clear = false, maxDigits = MAX_PAYLOAD_DIGITS, endOfBatch = false, selfContained = false }) {
  if (!Number.isInteger(W) || !Number.isInteger(H) || W < 1 || H < 1 || W > MAX_DIMENSION || H > MAX_DIMENSION) {
    throw new RangeError(`scene size must be 1..${MAX_DIMENSION}, got ${W}x${H}`);
  }
  if (!Number.isInteger(maxDigits) || maxDigits < HEADER_DIGITS + GROUP_HEADER_DIGITS + RECT_DIGITS) {
    throw new RangeError(`maxDigits too small: ${maxDigits}`);
  }
  if (!Array.isArray(runs)) throw new RangeError('runs must be an array');

  const count = runs.length;
  // Pass 1: validate, assign each distinct colour a group id (first-appearance order).
  const gidOf = new Map();
  const gid = new Int32Array(count);
  const groupColours = [];
  for (let k = 0; k < count; k++) {
    const r = runs[k];
    const { x, y, w, rgb } = r;
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(w) || !Number.isInteger(rgb)) {
      throw new RangeError(`run ${k}: x,y,w,rgb must be integers`);
    }
    if (w < 1 || x < 0 || y < 0 || x + w > W || y >= H) {
      throw new RangeError(`run ${k}: rect (${x},${y},${w}) outside ${W}x${H} scene`);
    }
    if (rgb < 0 || rgb > MAX_RGB) throw new RangeError(`run ${k}: rgb ${rgb} out of range`);
    let g = gidOf.get(rgb);
    if (g === undefined) {
      g = groupColours.length;
      gidOf.set(rgb, g);
      groupColours.push(rgb);
    }
    gid[k] = g;
  }

  if (count === 0)
    return clear
      ? [header(W, H, FLAG_CLEAR | (endOfBatch ? FLAG_BATCH_END : 0) | (selfContained ? FLAG_SELFCONTAINED : 0))]
      : [];

  // Pass 2: counting sort of run indices by group id (stable => scanline order kept inside a group).
  const G = groupColours.length;
  const start = new Int32Array(G + 1);
  for (let k = 0; k < count; k++) start[gid[k] + 1]++;
  for (let g = 0; g < G; g++) start[g + 1] += start[g];
  const fill = start.slice(0, G);
  const order = new Int32Array(count);
  for (let k = 0; k < count; k++) order[fill[gid[k]]++] = k;

  // Pass 3: emit, packing groups into payloads.
  const payloads = [];
  let parts = [header(W, H, clear ? FLAG_CLEAR : 0)];
  let len = HEADER_DIGITS;
  const flush = () => {
    payloads.push(parts.join(''));
    parts = [header(W, H, 0)];
    len = HEADER_DIGITS;
  };

  for (let g = 0; g < G; g++) {
    const rgbStr = String(groupColours[g]).padStart(8, '0');
    let pos = start[g];
    const end = start[g + 1];
    while (pos < end) {
      let fit = Math.floor((maxDigits - len - GROUP_HEADER_DIGITS) / RECT_DIGITS);
      if (fit < 1) {
        flush(); // not even one rect fits in the current payload
        fit = Math.floor((maxDigits - len - GROUP_HEADER_DIGITS) / RECT_DIGITS);
      }
      const n = Math.min(fit, MAX_GROUP_RECTS, end - pos);
      const buf = new Array(n + 1);
      buf[0] = rgbStr + '0001' + String(n).padStart(5, '0');
      for (let j = 0; j < n; j++) {
        const r = runs[order[pos + j]];
        buf[j + 1] = P4[r.x] + P4[r.y] + P4[r.w];
      }
      parts.push(buf.join(''));
      len += GROUP_HEADER_DIGITS + n * RECT_DIGITS;
      pos += n;
    }
  }
  // The self-contained marker is only truthful when the whole picture fits ONE payload: no flush so far
  // means the final push below is the one and only payload.
  const single = payloads.length === 0;
  if (endOfBatch) parts[0] = withFlag(parts[0], FLAG_BATCH_END);
  if (selfContained && single) parts[0] = withFlag(parts[0], FLAG_SELFCONTAINED);
  payloads.push(parts.join(''));
  return payloads;
}

/** flags live in header digit 10 (index 9): OR `flag` into an existing header string. */
function withFlag(hdr, flag) {
  return hdr.slice(0, 9) + String(Number(hdr[9]) | flag);
}

function header(W, H, flags) {
  return `1${P4[W]}${P4[H]}${flags}`;
}
