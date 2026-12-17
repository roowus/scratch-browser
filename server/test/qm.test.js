// Video-mode primitives (docs/video-mode.md): posterise (deterministic, idempotent, run-preserving) and the
// per-mode capture/transform spec.
import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { posterise, captureFormatFor, POSTERISE_128, POSTERISE_64, VIDEO_MODE, isVideoMode } from '../src/qm.js';
import { fullFrameRuns } from '../src/diff.js';

const W = 96;
const H = 64;

/** A noisy, gradient-y picture: the stand-in for a JPEG-decoded video frame (grain shatters the runs). */
async function noisyJpeg(w = W, h = H, quality = 70) {
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      raw[o] = (x * 2 + ((Math.random() * 30) | 0)) & 255;
      raw[o + 1] = (y * 4 + ((Math.random() * 30) | 0)) & 255;
      raw[o + 2] = ((x + y) * 2 + ((Math.random() * 30) | 0)) & 255;
    }
  }
  const jpeg = await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality }).toBuffer();
  const { data } = await sharp(jpeg).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.length);
}

test('posterise is deterministic: the same input always gives the same output', async () => {
  const rgb = await noisyJpeg();
  const a = posterise(rgb, W, H);
  const b = posterise(rgb, W, H);
  assert.deepEqual(a, b);
});

test('posterise is idempotent: posterising an already-posterised picture changes nothing', async () => {
  const rgb = await noisyJpeg();
  const once = posterise(rgb, W, H);
  const twice = posterise(once, W, H);
  assert.deepEqual(twice, once);
  // and it really did change the input (not a no-op)
  assert.notDeepEqual(once, rgb);
});

test('posterise snaps every channel onto its grid (mid-step rounding, clamped at 255)', () => {
  const rgb = new Uint8Array([0, 0, 0, 1, 1, 1, 254, 254, 254, 255, 255, 255, 128, 128, 128, 63, 64, 65]);
  const out = posterise(rgb, 2, 3, POSTERISE_64); // drop 6 bits: step 64
  // 0->0, 1->0, 254->255 (rounded up), 255->255, 128->128, 63->64 (rounded), 64->64, 65->64
  assert.deepEqual([...out], [0, 0, 0, 0, 0, 0, 255, 255, 255, 255, 255, 255, 128, 128, 128, 64, 64, 64]);
});

test('posterise collapses JPEG grain into far longer runs (the whole point of the mode)', async () => {
  const rgb = await noisyJpeg(W, H, 70);
  const before = fullFrameRuns(rgb, W, H).length;
  const after = fullFrameRuns(posterise(rgb, W, H), W, H).length;
  assert.ok(after < before / 2, `run count must drop sharply: ${before} -> ${after}`);
});

test('posterise validates its input size', () => {
  assert.throws(() => posterise(new Uint8Array(9), 2, 2), RangeError);
  assert.throws(() => posterise([1, 2, 3], 1, 1), RangeError);
});

test('captureFormatFor maps every mode to its capture/transform spec', () => {
  const normal = captureFormatFor(VIDEO_MODE.NORMAL);
  assert.deepEqual([normal.mode, normal.format, normal.half, normal.posterise], [0, 'png', false, null]);
  const video = captureFormatFor(VIDEO_MODE.VIDEO);
  assert.deepEqual([video.mode, video.format, video.quality, video.half], [1, 'jpeg', 70, false]);
  assert.deepEqual(video.posterise, POSTERISE_128, 'video posterises to 128 colours');
  const low = captureFormatFor(VIDEO_MODE.VIDEO_LOW);
  assert.deepEqual([low.mode, low.format, low.quality, low.half], [2, 'jpeg', 70, true]);
  assert.deepEqual(low.posterise, POSTERISE_128);
  // an unknown mode falls back to normal (never throws on a malformed v)
  assert.equal(captureFormatFor(9).mode, 0);
  assert.equal(captureFormatFor('x').mode, 0);
  assert.equal(isVideoMode(0), false);
  assert.equal(isVideoMode(1), true);
  assert.equal(isVideoMode(2), true);
});
