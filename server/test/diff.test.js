import test from 'node:test';
import assert from 'node:assert/strict';
import { diffToRuns, fullFrameRuns } from '../src/diff.js';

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

/** Random RGB image drawn from a small palette (`colours` distinct colours), in horizontal strips. */
function randomImage(rnd, W, H, colours = 4) {
  const pal = [];
  for (let i = 0; i < colours; i++) pal.push([rnd() * 256 | 0, rnd() * 256 | 0, rnd() * 256 | 0]);
  const img = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    let x = 0;
    while (x < W) {
      const len = 1 + (rnd() * Math.min(W, 12) | 0);
      const c = pal[rnd() * pal.length | 0];
      for (let k = 0; k < len && x < W; k++, x++) img.set(c, (y * W + x) * 3);
    }
  }
  return img;
}

/** Copy of `img` with a random fraction of pixels re-coloured (from a tiny palette, so merges happen). */
function mutate(rnd, img, W, H, fraction) {
  const out = Uint8Array.from(img);
  for (let p = 0; p < W * H; p++) {
    if (rnd() < fraction) {
      const v = rnd() < 0.5 ? 255 : (rnd() * 3 | 0) * 100;
      out[p * 3] = v;
      out[p * 3 + 1] = rnd() < 0.5 ? v : 7;
      out[p * 3 + 2] = 255 - v;
    }
  }
  return out;
}

const px = (img, W, x, y) => (img[(y * W + x) * 3] << 16) | (img[(y * W + x) * 3 + 1] << 8) | img[(y * W + x) * 3 + 2];

function checkRuns(prev, next, W, H, runs) {
  // runs: scanline order, no overlap, constant colour, cover exactly the changed pixels
  const covered = new Uint8Array(W * H);
  let last = -1;
  for (const r of runs) {
    assert.ok(r.w >= 1 && r.x >= 0 && r.x + r.w <= W && r.y >= 0 && r.y < H);
    assert.ok(r.y * W + r.x > last, 'scanline order');
    last = r.y * W + r.x + r.w - 1;
    for (let k = 0; k < r.w; k++) {
      assert.equal(px(next, W, r.x + k, r.y), r.rgb, 'constant colour');
      covered[r.y * W + r.x + k] = 1;
    }
  }
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const changed = prev === null || px(prev, W, x, y) !== px(next, W, x, y);
      assert.equal(covered[y * W + x] === 1, changed, `pixel ${x},${y}`);
    }
  }
}

test('diffToRuns covers exactly the changed pixels (random pairs)', () => {
  const rnd = prng(1234);
  for (let iter = 0; iter < 200; iter++) {
    const W = 1 + (rnd() * 40 | 0);
    const H = 1 + (rnd() * 20 | 0);
    const prev = randomImage(rnd, W, H, 1 + (rnd() * 5 | 0));
    const next = mutate(rnd, prev, W, H, rnd());
    checkRuns(prev, next, W, H, diffToRuns(prev, next, W, H));
  }
});

test('identical frames give no runs; null prev gives the full frame', () => {
  const rnd = prng(5);
  const img = randomImage(rnd, 30, 10);
  assert.deepEqual(diffToRuns(img, Uint8Array.from(img), 30, 10), []);
  checkRuns(null, img, 30, 10, diffToRuns(null, img, 30, 10));
  assert.deepEqual(diffToRuns(null, img, 30, 10), fullFrameRuns(img, 30, 10));
});

test('a changed span with several colours is split per colour', () => {
  const W = 6;
  const prev = new Uint8Array(W * 3);
  const next = Uint8Array.from([1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 0, 0, 0, 3, 3, 3]);
  assert.deepEqual(diffToRuns(prev, next, W, 1), [
    { x: 0, y: 0, w: 2, rgb: 0x010101 },
    { x: 2, y: 0, w: 2, rgb: 0x020202 },
    { x: 5, y: 0, w: 1, rgb: 0x030303 },
  ]);
});

test('unchanged pixels of the same colour are not included in runs', () => {
  const W = 5;
  const prev = Uint8Array.from([0, 0, 0, 9, 9, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const next = new Uint8Array(W * 3).fill(9);
  next.set([9, 9, 9], 3);
  assert.deepEqual(diffToRuns(prev, next, W, 1), [
    { x: 0, y: 0, w: 1, rgb: 0x090909 },
    { x: 2, y: 0, w: 3, rgb: 0x090909 },
  ]);
});

test('colour extremes', () => {
  const next = Uint8Array.from([255, 255, 255, 0, 0, 0, 255, 0, 0]);
  const runs = fullFrameRuns(next, 3, 1);
  assert.deepEqual(runs.map((r) => r.rgb), [16777215, 0, 0xff0000]);
});

test('fullFrameRuns merges equal colours along rows only', () => {
  const next = new Uint8Array(4 * 2 * 3).fill(7);
  assert.deepEqual(fullFrameRuns(next, 4, 2), [
    { x: 0, y: 0, w: 4, rgb: 0x070707 },
    { x: 0, y: 1, w: 4, rgb: 0x070707 },
  ]);
});

test('works on Buffers with a byteOffset', () => {
  const W = 4, H = 2;
  const big = Buffer.alloc(100);
  const a = big.subarray(5, 5 + W * H * 3);
  const b = Buffer.alloc(W * H * 3);
  b.set([1, 2, 3], 3 * 5);
  assert.deepEqual(diffToRuns(a, b, W, H), [{ x: 1, y: 1, w: 1, rgb: 0x010203 }]);
});

test('rejects wrong buffer sizes', () => {
  assert.throws(() => diffToRuns(null, new Uint8Array(5), 2, 2), RangeError);
  assert.throws(() => diffToRuns(new Uint8Array(3), new Uint8Array(12), 2, 2), RangeError);
  assert.throws(() => fullFrameRuns(new Uint8Array(12), 0, 4), RangeError);
});
