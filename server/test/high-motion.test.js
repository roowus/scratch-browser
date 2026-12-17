import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { LiveSession } from '../src/live.js';
import { diffToRuns, diffShiftedRuns, fullFrameRuns, shiftImage } from '../src/diff.js';
import { encodeFrames, MAX_PAYLOAD_DIGITS, FLAG_CLEAR, FLAG_BATCH_END, MAX_GROUP_RECTS } from '../src/codec.js';
import { applyFrame, decodeFrame } from '../src/refdecode.js';

const W = 320;
const H = 240;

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

/** A text-page-like image: many short horizontal runs (1-3 px) out of a modest palette, like anti-aliased text. */
function textLikeImage(rnd, w, h, colours = 60) {
  const pal = [];
  for (let i = 0; i < colours; i++) {
    const v = (rnd() * 256) | 0;
    pal.push([(v * 3) % 256, (v * 7) % 256, (v * 11) % 256]);
  }
  const img = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      const len = Math.min(w - x, 1 + ((rnd() * 3) | 0));
      const c = pal[(rnd() * pal.length) | 0];
      for (let k = 0; k < len; k++, x++) img.set(c, (y * w + x) * 3);
    }
  }
  return img;
}

/** Runs must reproduce `next` exactly when drawn (in order) on top of `base`. */
function expectExact(runs, base, next, w, h, what) {
  const drawn = base ? Uint8Array.from(base) : new Uint8Array(w * h * 3);
  let last = -1;
  for (const r of runs) {
    assert.ok(r.w >= 1 && r.x >= 0 && r.x + r.w <= w && r.y >= 0 && r.y < h, `${what}: run in scene`);
    assert.ok(r.y * w + r.x > last, `${what}: scanline order`);
    last = r.y * w + r.x + r.w - 1;
    for (let k = 0; k < r.w; k++) {
      const p = (r.y * w + r.x + k) * 3;
      drawn[p] = (r.rgb >> 16) & 255;
      drawn[p + 1] = (r.rgb >> 8) & 255;
      drawn[p + 2] = r.rgb & 255;
    }
  }
  assert.deepEqual([...drawn], [...next], `${what}: runs drawn on the base reproduce next`);
}

// ------------------------------------------------------------------ shifted diff (A)

test('shiftImage moves content; sourceless pixels are left black', () => {
  const img = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) img.set([x & 255, y & 255, 7], (y * W + x) * 3);
  const at = (b, x, y) => [...b.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
  // dy = -100 (a downward scroll): next[y] comes from prev[y + 100]; the revealed strip is at the BOTTOM
  const s = shiftImage(img, W, H, 0, -100);
  assert.deepEqual(at(s, 5, 0), at(img, 5, 100), 'row y came from y+100');
  assert.deepEqual(at(s, 5, H - 1), [0, 0, 0], 'bottom strip has no source');
  const sx = shiftImage(img, W, H, 7, 0);
  assert.deepEqual(at(sx, 7, 5), at(img, 0, 5), 'dx shifts columns');
  assert.deepEqual(at(sx, 6, 5), [0, 0, 0], 'revealed column has no source');
});

test('shifted scroll diff is EXACT: runs drawn on the shifted previous picture reproduce next', () => {
  for (const seed of [1, 2, 3]) {
    const rnd = prng(seed);
    const prev = textLikeImage(rnd, W, H);
    for (const [dx, dy] of [[0, -100], [0, -500], [0, -1], [0, 100], [7, -40], [-9, 30], [0, 0], [0, H], [0, -H]]) {
      const next = shiftImage(prev, W, H, dx, dy);
      // a page is never a perfect shift: perturb pixels to simulate AA seams and real changes
      if (seed === 3 && dy === -100) {
        for (let i = 0; i < 500; i++) next.set([rnd() * 256 | 0, rnd() * 256 | 0, rnd() * 256 | 0], (((rnd() * H) | 0) * W + ((rnd() * W) | 0)) * 3);
      }
      const runs = diffShiftedRuns(prev, next, W, H, dx, dy);
      expectExact(runs, shiftImage(prev, W, H, dx, dy), next, W, H, `dx=${dx} dy=${dy} seed=${seed}`);
      // ... and they are a valid payload (refdecode accepts it; batch/clear bits are orthogonal)
      for (const p of encodeFrames({ W, H, runs, endOfBatch: true, maxDigits: 50_000 })) decodeFrame(p);
    }
  }
});

test('shifted diff covers exactly the pixels that differ from the shifted base', () => {
  const rnd = prng(9);
  const prev = textLikeImage(rnd, W, H);
  const next = shiftImage(prev, W, H, 0, -100);
  for (let i = 0; i < 2000; i++) next.set([1, 2, 3], (((rnd() * H) | 0) * W + ((rnd() * W) | 0)) * 3);
  const runs = diffShiftedRuns(prev, next, W, H, 0, -100);
  const base = shiftImage(prev, W, H, 0, -100);
  const covered = new Uint8Array(W * H);
  for (const r of runs) for (let k = 0; k < r.w; k++) covered[r.y * W + r.x + k] = 1;
  for (let p = 0; p < W * H; p++) {
    const changed = next[p * 3] !== base[p * 3] || next[p * 3 + 1] !== base[p * 3 + 1] || next[p * 3 + 2] !== base[p * 3 + 2];
    assert.equal(!!covered[p], changed, `pixel ${p}: covered iff changed`);
  }
});

test('a 100 px and a 500 px scroll: the shifted diff is far smaller than the plain diff', () => {
  const rnd = prng(42);
  const prev = textLikeImage(rnd, W, H);
  for (const dy of [-100, -500]) {
    const next = shiftImage(prev, W, H, 0, dy);
    const plain = diffToRuns(prev, next, W, H);
    const shifted = diffShiftedRuns(prev, next, W, H, 0, dy);
    assert.ok(shifted.length < plain.length / 10, `dy=${dy}: ${shifted.length} runs vs ${plain.length}`);
  }
});

test('diffShiftedRuns with null prev or zero shift falls back to diffToRuns; bad dx/dy throw', () => {
  const rnd = prng(5);
  const prev = textLikeImage(rnd, W, H);
  const next = textLikeImage(rnd, W, H);
  assert.deepEqual(diffShiftedRuns(null, next, W, H, 0, -100), fullFrameRuns(next, W, H));
  assert.deepEqual(diffShiftedRuns(prev, next, W, H, 0, 0), diffToRuns(prev, next, W, H));
  assert.throws(() => diffShiftedRuns(prev, next, W, H, 1.5, 0), /integers/);
  assert.throws(() => diffShiftedRuns(prev, next, W, H, 0, 1.5), /integers/);
});

// ------------------------------------------------------------------ payload budget (B)

test('a whole-page scroll diff fits in ONE payload at the default budget (the old one split it)', () => {
  const rnd = prng(77);
  const prev = textLikeImage(rnd, W, H);
  const next = shiftImage(prev, W, H, 0, -100); // ~every pixel differs
  const runs = diffToRuns(prev, next, W, H);
  const payloads = encodeFrames({ W, H, runs }); // default MAX_PAYLOAD_DIGITS
  assert.equal(payloads.length, 1, 'one frame per scroll at the new budget');
  assert.ok(payloads[0].length <= MAX_PAYLOAD_DIGITS);
  const oldBudget = encodeFrames({ W, H, runs, maxDigits: 100_000 });
  assert.ok(oldBudget.length > 1, 'a small budget splits the same update');
});

test('endOfBatch sets FLAG_BATCH_END on the last payload only, and refdecode accepts it', () => {
  const rnd = prng(11);
  const img = textLikeImage(rnd, W, H);
  const runs = fullFrameRuns(img, W, H);
  for (const maxDigits of [MAX_PAYLOAD_DIGITS, 5000, 39]) { // 39 = exactly one rect per payload
    const payloads = encodeFrames({ W, H, runs, clear: true, endOfBatch: true, maxDigits });
    assert.ok(payloads.length >= 1);
    for (let i = 0; i < payloads.length; i++) {
      const f = decodeFrame(payloads[i]); // must not throw: bit1 is known
      assert.equal(f.flags & FLAG_BATCH_END, i === payloads.length - 1 ? FLAG_BATCH_END : 0, `payload ${i}/${payloads.length} batch bit`);
      assert.equal(f.flags & FLAG_CLEAR, i === 0 ? FLAG_CLEAR : 0, `payload ${i} clear bit`);
    }
    // drawing every payload of the batch from black is still exact (the batch bit has no raster effect)
    let base = null;
    for (const p of payloads) base = applyFrame(decodeFrame(p), base);
    assert.deepEqual([...base], [...img]);
  }
  // no endOfBatch: no bit1 anywhere (wire unchanged for old projects)
  for (const p of encodeFrames({ W, H, runs, clear: true, maxDigits: 5000 })) assert.equal(decodeFrame(p).flags & FLAG_BATCH_END, 0);
  // an empty clear frame carries the batch bit too; an empty diff still sends nothing
  const lone = encodeFrames({ W, H, runs: [], clear: true, endOfBatch: true });
  assert.equal(lone.length, 1);
  assert.equal(decodeFrame(lone[0]).flags, FLAG_CLEAR | FLAG_BATCH_END);
  assert.deepEqual(encodeFrames({ W, H, runs: [], endOfBatch: true }), []);
  // group-rect splitting still applies inside a batch (99999 rects per group)
  const many = Array.from({ length: MAX_GROUP_RECTS + 5 }, (_, i) => ({ x: i % W, y: i % H, w: 1, rgb: i % 0xffffff }));
  const big = encodeFrames({ W, H, runs: many, endOfBatch: true });
  assert.ok(decodeFrame(big[big.length - 1]).flags & FLAG_BATCH_END);
});

// ------------------------------------------------------------------ live.js wiring

/** Same fake-project rig as live.test.js (single-slot: the hello carries no K). */
class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.W = 0;
    this.H = 0;
    this.img = null;
  }
  async start({ W, H }) {
    this.W = W;
    this.H = H;
    this.img = solid(W, H, [255, 255, 255]);
  }
  async resize(W2, H2) {
    this.W = W2;
    this.H = H2;
    this.img = solid(W2, H2, [255, 255, 255]);
  }
  async screenshot() {
    return { W: this.W, H: this.H, rgb: Uint8Array.from(this.img) };
  }
  async navigate() { return { ok: true }; }
  async scroll() {}
  async close() { this.emit('close'); }
  scrollImage(dy) {
    this.img = shiftImage(this.img, this.W, this.H, 0, -dy);
  }
  /** Text-like content (short colour runs), so a scroll changes ~every pixel like a real page. */
  textify() {
    let a = 12345;
    const rnd = () => (a = (a * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const img = this.img;
    for (let y = 0; y < this.H; y++) {
      let x = 0;
      while (x < this.W) {
        const len = Math.min(this.W - x, 1 + ((rnd() * 3) | 0));
        const c = [(rnd() * 256) | 0, (rnd() * 256) | 0, (rnd() * 256) | 0];
        for (let k = 0; k < len; k++, x++) img.set(c, (y * this.W + x) * 3);
      }
    }
  }
}

function solid(w, h, [r, g, b]) {
  const a = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) a.set([r, g, b], i * 3);
  return a;
}

async function setup(liveOpts = {}) {
  const fake = new FakeSession();
  let live;
  const server = await startCloudServer({
    port: 0,
    onConnection: (conn) => {
      live = new LiveSession(conn, { makeSession: () => fake, settleMs: 0, ...liveOpts });
    },
  });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  await once(ws, 'open');
  const frames = []; // {payload, seq}
  ws.on('message', (data) => {
    let payload = null;
    let seq = null;
    for (const line of data.toString().split('\n')) {
      const m = JSON.parse(line);
      if (/^☁ f\d$/.test(m.name)) payload = m.value;
      if (m.name === '☁ seq') seq = m.value;
    }
    if (seq !== null && Number(seq) > 0) frames.push({ payload, seq: Number(seq) });
  });
  ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 't' }) + '\n');
  let evId = 0;
  const events = [];
  const send = (...evs) => {
    for (const e of evs) events.push(`${++evId},${e}`);
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: events.slice(-8).join('¦') }) + '\n');
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (cond, ms = 3000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
      await sleep(10);
    }
  };
  const close = async () => {
    ws.close();
    await server.close();
  };
  return { fake, live: () => live, server, ws, frames, send, sleep, until, close };
}

test('live session: a big update splits at maxPayloadDigits, and the last frame carries the batch bit', async () => {
  const t = await setup({ maxPayloadDigits: 5000, frameGroups: true });
  try {
    t.send(`h,1,${W},${H}`);
    await t.until(() => t.frames.length === 1); // full frame
    t.send(`a,${t.frames[0].seq}`);
    t.fake.textify();
    t.fake.scrollImage(100); // a scroll-sized change: ~every pixel differs
    t.fake.emit('dirty');
    // single-slot project (K = 1): ack every frame as it arrives so the whole batch drains
    let last = 1;
    let quiet = 0;
    for (let i = 0; i < 2000 && quiet < 20; i++) {
      await t.sleep(20);
      if (t.frames.length > last) {
        last = t.frames.length;
        quiet = 0;
        t.send(`a,${t.frames[last - 1].seq}`);
      } else quiet++;
    }
    const batch = t.frames.slice(1);
    assert.ok(batch.length > 1, 'a whole-page change splits at a 5000-digit budget');
    for (let i = 0; i < batch.length; i++) {
      const f = decodeFrame(batch[i].payload);
      assert.equal(f.flags & FLAG_BATCH_END, i === batch.length - 1 ? FLAG_BATCH_END : 0, `batch frame ${i}`);
    }
  } finally {
    await t.close();
  }
});

test('live session: default budget, one payload per update, no batch bit without frameGroups', async () => {
  const t = await setup();
  try {
    t.send(`h,1,${W},${H}`);
    await t.until(() => t.frames.length === 1);
    t.send(`a,${t.frames[0].seq}`);
    t.fake.textify();
    t.fake.scrollImage(100);
    t.fake.emit('dirty');
    await t.until(() => t.frames.length > 1);
    await t.sleep(80);
    assert.equal(t.frames.length, 2, 'one diff frame at the default budget');
    assert.equal(decodeFrame(t.frames[1].payload).flags & FLAG_BATCH_END, 0, 'frameGroups off: wire unchanged');
    assert.equal(t.live().maxDigits, MAX_PAYLOAD_DIGITS);
  } finally {
    await t.close();
  }
});
