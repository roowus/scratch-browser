// Video mode: the lossy capture tier for heavy pages (docs/video-mode.md, docs/protocol.md "Video mode (v1.4)").
//
// Heavy content (a 30 fps <canvas> "video", a busy 3D scene) makes the lossless path produce ~500k pen strokes
// per frame; the real player draws ~50k strokes/s, so a lossless video frame takes ~10 s. The binding cost is
// STROKES, not digits. JPEG capture alone is not enough (its grain shatters the long background runs and the
// grain differs every frame); posterising the decoded JPEG to a coarse colour grid first collapses the grain into
// flat runs. The measured recipe (tools/qm/measure.mjs) is:
//
//   video      : CDP JPEG q70 at native resolution + posterise to 128 colours  (~17k strokes / ~208k digits)
//   video-low  : half-resolution JPEG q70 + posterise to 128 colours           (~12k strokes / ~150k digits)
//
// This module holds the two primitives both the server and the tests use: `posterise` (the RGB transform applied
// to the captured picture BEFORE diffing) and `captureFormatFor` (the per-mode capture/transform spec).

/** Posterise to 128 colours: 4x8x4 levels per channel (2 extra levels on green, the eye's favourite). */
export const POSTERISE_128 = [6, 5, 6];
/** Posterise to 64 colours: 4x4x4 levels per channel. */
export const POSTERISE_64 = [6, 6, 6];

/**
 * QUALITY (v1.5): the wire representation is a FLAT COLOUR COUNT (`q,<count>,<jpegQ>`, 8..256), mapped to per-channel
 * power-of-two levels by this table (green always gets the most levels). A count that is not in the table snaps to the
 * NEAREST entry. 256 = 4x8x8 (the finest the bit-mask posterise can express under 256 without starving green).
 */
export const QUALITY_PRESETS = [
  { count: 8, levels: [7, 7, 7] }, //   2x 2x 2
  { count: 16, levels: [7, 6, 7] }, //  2x 4x 2
  { count: 32, levels: [7, 5, 7] }, //  2x 8x 2
  { count: 64, levels: [6, 6, 6] }, //  4x 4x 4
  { count: 128, levels: [6, 5, 6] }, // 4x 8x 4
  { count: 256, levels: [6, 5, 5] }, // 4x 8x 8
];

/** JPEG quality range of the `q` event's second argument (events.js clamps into it before we see it). */
export const JPEG_Q_MIN = 30;
export const JPEG_Q_MAX = 95;
export const clampJpegQ = (q) => Math.min(JPEG_Q_MAX, Math.max(JPEG_Q_MIN, Math.round(Number(q))));

/** Map a flat colour count (already clamped to 8..256) to its per-channel levels. */
export function levelsForCount(count) {
  const c = Math.min(256, Math.max(8, Math.round(Number(count))));
  let best = QUALITY_PRESETS[0];
  for (const p of QUALITY_PRESETS) {
    if (Math.abs(p.count - c) < Math.abs(best.count - c)) best = p;
  }
  return { count: best.count, levels: best.levels };
}

/** Upstream `v,<mode>` values (docs/protocol.md "Video mode (v1.4)"). */
export const VIDEO_MODE = { NORMAL: 0, VIDEO: 1, VIDEO_LOW: 2 };

const clampMode = (mode) => {
  const m = Math.round(Number(mode));
  return m === VIDEO_MODE.VIDEO || m === VIDEO_MODE.VIDEO_LOW ? m : VIDEO_MODE.NORMAL;
};

/**
 * Snap every channel of an RGB picture onto a coarse grid (mid-step rounding): `levels` is the number of
 * low bits to DROP per channel, `[dr, dg, db]`. Default 4x8x4 (128 colours). The transform is:
 *  * deterministic (same input -> same output);
 *  * idempotent (posterising an already-posterised picture changes nothing — the dropped bits are already zero);
 *  * run-preserving (it collapses JPEG grain into flat plateaus, so the diff has far fewer, far longer runs).
 *
 * One pass over the buffer, no allocations beyond the output; W,H are only used to validate the length.
 * @param {Uint8Array} rgb RGB, length W*H*3
 * @param {number} W
 * @param {number} H
 * @param {number[]} [levels] bits to drop per channel [dr, dg, db] (default POSTERISE_128)
 * @returns {Uint8Array} a new buffer of the same length
 */
export function posterise(rgb, W, H, levels = POSTERISE_128) {
  if (!(rgb instanceof Uint8Array) || rgb.length !== W * H * 3) {
    throw new RangeError(`rgb must be a Uint8Array of ${W}*${H}*3 bytes`);
  }
  const [dr, dg, db] = levels;
  const r0 = (1 << (dr - 1));
  const g0 = (1 << (dg - 1));
  const b0 = (1 << (db - 1));
  const rMask = ~((1 << dr) - 1) & 0xff;
  const gMask = ~((1 << dg) - 1) & 0xff;
  const bMask = ~((1 << db) - 1) & 0xff;
  const out = new Uint8Array(rgb.length);
  const n = rgb.length;
  for (let i = 0; i < n; i += 3) {
    // mid-step rounding then mask the low bits: (v + half) & ~(2^d - 1), clamped to 255
    const r = rgb[i] + r0;
    const g = rgb[i + 1] + g0;
    const b = rgb[i + 2] + b0;
    out[i] = r > 255 ? 255 : r & rMask;
    out[i + 1] = g > 255 ? 255 : g & gMask;
    out[i + 2] = b > 255 ? 255 : b & bMask;
  }
  return out;
}

/**
 * The capture/transform spec for a `v,<mode>` value. `mode` is normalised (anything not 1 or 2 is 0).
 * @returns {{mode:number, name:string, format:'png'|'jpeg', quality:number|undefined, half:boolean,
 *            posterise:number[]|null, levels:number[]|null}}
 *   format/quality -> the BrowserSession `captureFormat` option (both the screencast and captureScreenshot paths);
 *   half           -> the half-resolution tier (the PROJECT asks for the base/2 scene size via `x`, docs/video-mode.md);
 *   posterise/levels -> the frameTransform the LiveSession applies before diffing (null = identity).
 */
export function captureFormatFor(mode) {
  const m = clampMode(mode);
  if (m === VIDEO_MODE.VIDEO) {
    return { mode: m, name: 'video', format: 'jpeg', quality: 70, half: false, posterise: POSTERISE_128, levels: POSTERISE_128 };
  }
  if (m === VIDEO_MODE.VIDEO_LOW) {
    return { mode: m, name: 'video-low', format: 'jpeg', quality: 70, half: true, posterise: POSTERISE_128, levels: POSTERISE_128 };
  }
  return { mode: VIDEO_MODE.NORMAL, name: 'normal', format: 'png', quality: undefined, half: false, posterise: null, levels: null };
}

/** True when the mode needs a lossy capture tier (jpeg + posterise). */
export const isVideoMode = (mode) => clampMode(mode) !== VIDEO_MODE.NORMAL;
