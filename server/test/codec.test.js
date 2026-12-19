import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrames, MAX_PAYLOAD_DIGITS, MAX_GROUP_RECTS, FLAG_CLEAR, FLAG_BATCH_END, FLAG_SELFCONTAINED } from '../src/codec.js';
import { decodeFrame, rasterise, applyFrame } from '../src/refdecode.js';
import { diffToRuns, fullFrameRuns } from '../src/diff.js';

// Same helpers as diff.test.js (not imported: importing a test file would re-run its tests).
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


/** Encode -> decode -> apply every payload in order on top of `prev`. */
function roundTrip(prev, next, W, H, { clear = false, maxDigits } = {}) {
  const runs = clear || prev === null ? fullFrameRuns(next, W, H) : diffToRuns(prev, next, W, H);
  const payloads = encodeFrames({ W, H, runs, clear, maxDigits });
  let img = prev;
  payloads.forEach((p, i) => {
    assert.match(p, /^[0-9]+$/);
    assert.ok(p.length <= (maxDigits ?? MAX_PAYLOAD_DIGITS));
    const f = decodeFrame(p);
    assert.equal(f.W, W);
    assert.equal(f.H, H);
    assert.equal(f.flags, i === 0 && clear ? 1 : 0);
    img = applyFrame(f, img);
  });
  return { img, payloads };
}

test('round trip: random previous/next pairs reproduce next exactly', () => {
  const rnd = prng(42);
  for (let iter = 0; iter < 150; iter++) {
    const W = 1 + (rnd() * 60 | 0);
    const H = 1 + (rnd() * 30 | 0);
    const prev = randomImage(rnd, W, H, 1 + (rnd() * 6 | 0));
    const next = mutate(rnd, prev, W, H, rnd() * rnd());
    const { img } = roundTrip(prev, next, W, H);
    assert.deepEqual(img, next);
  }
});

test('round trip: first frame (null prev) and clear frame onto a different picture', () => {
  const rnd = prng(7);
  for (let iter = 0; iter < 50; iter++) {
    const W = 1 + (rnd() * 50 | 0);
    const H = 1 + (rnd() * 20 | 0);
    const next = randomImage(rnd, W, H, 1 + (rnd() * 8 | 0));
    const other = randomImage(rnd, W, H, 3);
    assert.deepEqual(roundTrip(null, next, W, H).img, next);
    assert.deepEqual(roundTrip(other, next, W, H, { clear: true }).img, next);
  }
});

test('round trip with tiny maxDigits forces payload splitting, each payload valid', () => {
  const rnd = prng(99);
  for (const maxDigits of [39, 40, 51, 52, 100, 333]) {
    const W = 37, H = 11;
    const prev = randomImage(rnd, W, H, 5);
    const next = mutate(rnd, prev, W, H, 0.4);
    const { img, payloads } = roundTrip(prev, next, W, H, { maxDigits });
    assert.deepEqual(img, next);
    assert.ok(payloads.length > 1, `maxDigits ${maxDigits} should split`);
    // clear flag only on first payload
    const c = roundTrip(prev, next, W, H, { clear: true, maxDigits });
    assert.deepEqual(c.img, next);
    assert.equal(c.payloads[0][9], '1');
    for (const p of c.payloads.slice(1)) assert.equal(p[9], '0');
  }
});

test('maxDigits below the minimum for one rect is rejected', () => {
  assert.throws(() => encodeFrames({ W: 5, H: 5, runs: [], maxDigits: 38 }), RangeError);
});

test('exact wire format of a small frame', () => {
  const runs = [
    { x: 1, y: 2, w: 3, rgb: 255 },
    { x: 0, y: 0, w: 10, rgb: 16777215 },
    { x: 5, y: 3, w: 1, rgb: 255 },
  ];
  const [p, ...rest] = encodeFrames({ W: 10, H: 4, runs, clear: true });
  assert.equal(rest.length, 0);
  assert.equal(
    p,
    '1' + '0010' + '0004' + '1' +
      '00000255' + '0001' + '00002' + '000100020003' + '000500030001' +
      '16777215' + '0001' + '00001' + '000000000010',
  );
});

test('groups are by colour in order of first appearance, runs keep scanline order', () => {
  const runs = [
    { x: 0, y: 0, w: 1, rgb: 5 },
    { x: 1, y: 0, w: 1, rgb: 3 },
    { x: 2, y: 0, w: 1, rgb: 5 },
    { x: 0, y: 1, w: 1, rgb: 3 },
  ];
  const f = decodeFrame(encodeFrames({ W: 3, H: 2, runs })[0]);
  assert.deepEqual(f.rects.map((r) => [r.rgb, r.x, r.y]), [[5, 0, 0], [5, 2, 0], [3, 1, 0], [3, 0, 1]]);
});

test('same input gives byte-identical output', () => {
  const rnd = prng(3);
  const W = 64, H = 32;
  const prev = randomImage(rnd, W, H, 6);
  const next = mutate(rnd, prev, W, H, 0.3);
  const a = encodeFrames({ W, H, runs: diffToRuns(prev, next, W, H), maxDigits: 500 });
  const b = encodeFrames({ W, H, runs: diffToRuns(prev, next, W, H), maxDigits: 500 });
  assert.deepEqual(a, b);
});

test('edge: 1x1 scene', () => {
  const prev = Uint8Array.from([0, 0, 0]);
  const next = Uint8Array.from([255, 255, 255]);
  assert.deepEqual(roundTrip(prev, next, 1, 1).img, next);
  assert.deepEqual(roundTrip(null, prev, 1, 1).img, prev);
});

test('edge: W=9999 rows, single colour rows, w == W', () => {
  const W = 9999, H = 3;
  const next = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * 3; i++) next[i] = i % 3 === 0 ? 255 : 0; // row 0 all red
  next.fill(255, W * 3 * 2); // row 2 all white; row 1 black
  const { img, payloads } = roundTrip(null, next, W, H);
  assert.deepEqual(img, next);
  const f = decodeFrame(payloads[0]);
  assert.equal(f.W, 9999);
  assert.deepEqual(f.rects.map((r) => r.w), [W, W, W]);
});

test('edge: H=9999 tall scene', () => {
  const W = 2, H = 9999;
  const rnd = prng(8);
  const next = randomImage(rnd, W, H, 3);
  assert.deepEqual(roundTrip(null, next, W, H).img, next);
});

test('edge: rgb 0 and 16777215', () => {
  const runs = [
    { x: 0, y: 0, w: 2, rgb: 0 },
    { x: 2, y: 0, w: 2, rgb: 16777215 },
  ];
  const f = decodeFrame(encodeFrames({ W: 4, H: 1, runs })[0]);
  assert.deepEqual(f.rects.map((r) => r.rgb), [0, 16777215]);
});

test('edge: more than 99999 runs of one colour split into several groups', () => {
  const W = 1000, H = 300;
  const runs = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x += 2) runs.push({ x, y, w: 1, rgb: 0x123456 });
  assert.ok(runs.length > MAX_GROUP_RECTS);
  const payloads = encodeFrames({ W, H, runs, maxDigits: 1_000_000 });
  // 150000 * 12 + groups ~ 1.8M digits -> two payloads at a 1M budget (the 3M default fits it in one)
  assert.equal(payloads.length, 2);
  assert.equal(encodeFrames({ W, H, runs }).length, 1); // the default 3M budget holds this whole scene
  const rects = payloads.flatMap((p) => decodeFrame(p).rects);
  assert.equal(rects.length, runs.length);
  rects.forEach((r, i) => assert.deepEqual([r.x, r.y, r.w], [runs[i].x, runs[i].y, 1]));
  // group n field never exceeds 99999
  for (const p of payloads) {
    let pos = 10;
    while (pos < p.length) {
      const n = Number(p.slice(pos + 12, pos + 17));
      assert.ok(n >= 1 && n <= MAX_GROUP_RECTS);
      pos += 17 + n * 12;
    }
    assert.equal(pos, p.length);
  }
  assert.deepEqual(
    rasterise(rects, W, H).slice(0, 9),
    Uint8Array.from([0x12, 0x34, 0x56, 0, 0, 0, 0x12, 0x34, 0x56]),
  );
});

test('more than 99999 runs in one group with a huge maxDigits yields groups of <= 99999', () => {
  const W = 1000, H = 300;
  const runs = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x += 2) runs.push({ x, y, w: 1, rgb: 1 });
  const payloads = encodeFrames({ W, H, runs, maxDigits: 10_000_000 });
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].slice(10 + 12, 10 + 17), '99999');
  assert.equal(decodeFrame(payloads[0]).rects.length, runs.length);
});

test('empty runs: nothing to send, unless clear', () => {
  assert.deepEqual(encodeFrames({ W: 5, H: 5, runs: [] }), []);
  assert.deepEqual(encodeFrames({ W: 5, H: 5, runs: [], clear: true }), ['1000500051']);
  assert.deepEqual(decodeFrame('1000500051'), { W: 5, H: 5, flags: 1, rects: [] });
});

test('encoder validation throws RangeError', () => {
  const ok = { x: 0, y: 0, w: 1, rgb: 0 };
  const enc = (o) => () => encodeFrames({ W: 10, H: 10, runs: [ok], ...o });
  assert.throws(enc({ W: 0 }), RangeError);
  assert.throws(enc({ H: 10000 }), RangeError);
  assert.throws(enc({ W: 1.5 }), RangeError);
  assert.throws(enc({ runs: [{ ...ok, w: 0 }] }), RangeError);
  assert.throws(enc({ runs: [{ ...ok, x: -1 }] }), RangeError);
  assert.throws(enc({ runs: [{ ...ok, x: 9, w: 2 }] }), RangeError);
  assert.throws(enc({ runs: [{ ...ok, y: 10 }] }), RangeError);
  assert.throws(enc({ runs: [{ ...ok, rgb: 16777216 }] }), RangeError);
  assert.throws(enc({ runs: [{ ...ok, rgb: -1 }] }), RangeError);
  assert.throws(enc({ runs: [{ ...ok, rgb: 1.5 }] }), RangeError);
  assert.throws(enc({ runs: [{ ...ok, x: NaN }] }), RangeError);
  assert.doesNotThrow(enc({ W: 9999, H: 9999 }));
});

test('decoder rejects malformed payloads', () => {
  const good = encodeFrames({ W: 10, H: 4, runs: [{ x: 1, y: 2, w: 3, rgb: 255 }] })[0];
  assert.doesNotThrow(() => decodeFrame(good));
  const bad = {
    'empty': '',
    'wrong version': '2' + good.slice(1),
    'truncated header': good.slice(0, 9),
    'truncated group header': good.slice(0, 20),
    'truncated rect': good.slice(0, -1),
    'trailing garbage': good + '1',
    'non-digit': good.slice(0, 30) + 'x' + good.slice(31),
    'separator': good.slice(0, 30) + ',' + good.slice(31),
    'zero W': '1000000041',
    'unknown flag': good.slice(0, 9) + '8' + good.slice(10), // bit0 (clear), bit1 (batch end) and bit2 (self-contained) are known: bit3 (8/9) is not
    'rect outside (x+w)': good.slice(0, -12) + '000900020003',
    'rect outside (y)': good.slice(0, -12) + '000100040003',
    'w = 0': good.slice(0, -12) + '000100020000',
    'rgb too big': good.slice(0, 10) + '16777216' + good.slice(18),
    'n = 0': good.slice(0, 10) + '00000255' + '0001' + '00000',
    'h = 0': good.slice(0, 18) + '0000' + good.slice(22),
    'n larger than data': good.slice(0, 22) + '00002' + good.slice(27),
  };
  for (const [name, s] of Object.entries(bad)) assert.throws(() => decodeFrame(s), Error, name);
  assert.throws(() => decodeFrame(null));
});

test('rasterise copies base and paints in order (later overwrites earlier)', () => {
  const base = new Uint8Array(4 * 1 * 3);
  const out = rasterise(
    [
      { x: 0, y: 0, w: 3, h: 1, rgb: 0x0000ff },
      { x: 1, y: 0, w: 1, h: 1, rgb: 0x00ff00 },
    ],
    4, 1, base,
  );
  assert.deepEqual([...out], [0, 0, 255, 0, 255, 0, 0, 0, 255, 0, 0, 0]);
  assert.deepEqual([...base], new Array(12).fill(0));
});

// NEWEST-FRAME-WINS (docs/pipeline.md): FLAG_SELFCONTAINED marks a payload the project may draw WITHOUT the
// frames before it (every video-tier frame, and a single-payload full capture in any mode).
test('selfContained marks a single-payload encode with flags bit2; the marker combines with clear and batch end', () => {
  const runs = [{ x: 0, y: 0, w: 2, rgb: 1 }, { x: 1, y: 1, w: 1, rgb: 2 }];
  // a video-tier frame: full coverage WITHOUT erasing (no clear bit), self-contained marker only
  const [video] = encodeFrames({ W: 3, H: 2, runs, selfContained: true });
  assert.equal(decodeFrame(video).flags, FLAG_SELFCONTAINED);
  // a full (clear) capture: both bits
  const [resync] = encodeFrames({ W: 3, H: 2, runs, clear: true, selfContained: true });
  assert.equal(decodeFrame(resync).flags, FLAG_CLEAR | FLAG_SELFCONTAINED);
  // the header-only clear payload (the complete picture is the blank one) is marked too
  const [blank] = encodeFrames({ W: 5, H: 5, runs: [], clear: true, selfContained: true });
  assert.equal(decodeFrame(blank).flags, FLAG_CLEAR | FLAG_SELFCONTAINED);
  // frame groups: batch end on the same single payload
  const [both] = encodeFrames({ W: 3, H: 2, runs, clear: true, endOfBatch: true, selfContained: true });
  assert.equal(decodeFrame(both).flags, FLAG_CLEAR | FLAG_BATCH_END | FLAG_SELFCONTAINED);
  // default off: the wire is unchanged for callers that do not ask
  assert.equal(decodeFrame(encodeFrames({ W: 3, H: 2, runs })[0]).flags, 0);
  assert.equal(decodeFrame(encodeFrames({ W: 3, H: 2, runs, clear: true })[0]).flags, FLAG_CLEAR);
});

test('selfContained is never marked on a split encode: no single payload reproduces the picture', () => {
  const rnd = prng(11);
  const W = 37, H = 11;
  const prev = randomImage(rnd, W, H, 5);
  const next = mutate(rnd, prev, W, H, 0.9);
  const payloads = encodeFrames({ W, H, runs: fullFrameRuns(next, W, H), clear: true, maxDigits: 200, selfContained: true });
  assert.ok(payloads.length > 1, 'the test needs a split');
  for (const p of payloads) assert.equal(decodeFrame(p).flags & FLAG_SELFCONTAINED, 0, 'a split full is not self-contained');
  assert.equal(decodeFrame(payloads[0]).flags & FLAG_CLEAR, FLAG_CLEAR, 'the clear bit is still on the first payload');
});

test('refdecode accepts flags up to 7 (bit2 = self-contained) and still rejects 8/9', () => {
  const runs = [{ x: 1, y: 2, w: 3, rgb: 255 }];
  for (const flags of ['0', '1', '2', '3', '4', '5', '6', '7']) {
    const f = decodeFrame('100100004' + flags + '00000255' + '0001' + '00001' + '000100020003');
    assert.equal(f.flags, Number(flags));
  }
  for (const flags of ['8', '9']) {
    assert.throws(() => decodeFrame('100100004' + flags + '00000255' + '0001' + '00001' + '000100020003'), /unknown flags/, flags);
  }
});

test('a self-contained video-style frame reproduces the whole picture on top of an UNRELATED base (skipped intermediates)', () => {
  const rnd = prng(12);
  const W = 40, H = 30;
  const pic = randomImage(rnd, W, H, 10);
  const junk = randomImage(rnd, W, H, 10); // what a backlog of skipped diffs would have left on screen
  const payloads = encodeFrames({ W, H, runs: fullFrameRuns(pic, W, H), selfContained: true });
  assert.equal(payloads.length, 1);
  const drawn = applyFrame(decodeFrame(payloads[0]), junk); // no clear bit: paints over the junk, covers every pixel
  assert.deepEqual([...drawn], [...pic]);
});
