// LiveSession video mode (docs/video-mode.md, docs/protocol.md "Video mode (v1.4)"): the `v,<mode>` event switches the
// capture tier (JPEG + posterise), the transform is applied BEFORE the diff and stored in `sent`, and a mode switch forces
// a full resync with the queue drained. Quality only ever changes by a user event -- no auto policy. Fake session, real cloud.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { LiveSession } from '../src/live.js';
import { applyFrame, decodeFrame, rasterise } from '../src/refdecode.js';
import { levelsForCount, posterise, VIDEO_MODE } from '../src/qm.js';
import { diffToRuns } from '../src/diff.js';
import { encodeFrames } from '../src/codec.js';

const W = 64;
const H = 48;

/** Stand-in for BrowserSession: a controllable picture, a log of setCaptureFormat, and the screencast format it is "in". */
class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.W = 0;
    this.H = 0;
    this.img = null;
    this.captureCalls = []; // [format, quality] per setCaptureFormat
    this.seed = 0;
  }
  async start({ W, H }) {
    this.W = W;
    this.H = H;
    this.img = this.#noise(); // start heavy: many runs, so a diff produces many strokes
  }
  async resize(W, H) {
    this.W = W;
    this.H = H;
    this.img = this.#noise();
  }
  async setView({ W, H }) {
    return this.resize(W, H);
  }
  async setCaptureFormat(format, quality) {
    this.captureCalls.push([format, quality]);
    return true;
  }
  async screenshot() {
    return { W: this.W, H: this.H, rgb: Uint8Array.from(this.img) };
  }
  async navigate() {
    return { ok: true };
  }
  async close() {
    this.emit('close');
  }
  /** Every pixel a different colour: W*H runs (the heavy "video" case). `seed` makes each call a DIFFERENT picture. */
  #noise() {
    const a = new Uint8Array(this.W * this.H * 3);
    for (let y = 0; y < this.H; y++) for (let x = 0; x < this.W; x++) {
      const o = (y * this.W + x) * 3;
      a[o] = (x * 7 + y + this.seed) & 255;
      a[o + 1] = (x + y * 13 + this.seed * 3) & 255;
      a[o + 2] = (x * 3 + y * 5 + this.seed * 5) & 255;
    }
    return a;
  }
  noise() {
    this.seed++;
    this.img = this.#noise();
  }
  /** One changed pixel: a 1-run diff (the light case). */
  dot() {
    const b = Uint8Array.from(this.img);
    b.set([1, 2, 3], 0);
    this.img = b;
  }
}

async function setup(liveOpts = {}, ctx = null) {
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
  // Always release the socket and the server, even when an assertion fails (a leaked handle would hang the runner).
  ctx?.after(async () => {
    ws.close();
    await server.close().catch(() => {});
  });
  const frames = []; // {seq, W, H, flags, payload}
  let evId = 0;
  const events = [];
  const send = (...evs) => {
    for (const e of evs) events.push(`${++evId},${e}`);
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: events.slice(-8).join('¦') }) + '\n');
  };
  ws.on('message', (data) => {
    let seq = null;
    let payload = null;
    for (const line of data.toString().split('\n')) {
      const m = JSON.parse(line);
      if (/^☁ f\d$/.test(m.name)) payload = m.value;
      if (m.name === '☁ seq') seq = Number(m.value);
    }
    if (seq !== null && seq > 0 && payload) {
      const f = decodeFrame(payload);
      frames.push({ seq, W: f.W, H: f.H, flags: f.flags, payload });
    }
  });
  ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 't' }) + '\n');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (cond, ms = 4000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
      await sleep(10);
    }
  };
  return { fake, live: () => live, server, ws, frames, send, sleep, until };
}

async function teardown(t) {
  t.ws.close();
  await t.server.close();
}

function screenOf(frames) {
  let screen = null;
  for (const f of frames) screen = applyFrame(decodeFrame(f.payload), f.flags & 1 ? null : screen);
  return screen;
}

test('v,1 switches to JPEG q70, sets the posterise transform and forces a full resync frame', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  await t.sleep(80);
  const before = t.frames.length;
  t.send('v,1');
  await t.until(() => t.frames.length === before + 1);
  assert.equal(t.frames.at(-1).flags & 1, 1, 'a mode switch forces a full (clear) frame');
  assert.deepEqual(t.fake.captureCalls.at(-1), ['jpeg', 70], 'the session was switched to JPEG q70');
  assert.equal(t.live().videoMode, VIDEO_MODE.VIDEO);
  assert.equal(typeof t.live().frameTransform, 'function');
});

test('in video mode the transform runs before the diff and `sent` stores the posterised picture (diff vs what was drawn)', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  const before = t.frames.length;
  t.send('a,99999', 'v,1'); // ack everything and switch
  await t.until(() => t.live().videoMode === VIDEO_MODE.VIDEO && t.frames.length > before && t.frames.at(-1).flags & 1, 4000);
  const full = t.frames.at(-1);
  // the full frame reproduces the posterised picture, not the raw one (the session default is 256 colours -> [6,5,5])
  assert.deepEqual([...applyFrame(decodeFrame(full.payload), null)], [...posterise(t.fake.img, W, H, levelsForCount(256).levels)]);
  assert.deepEqual([...t.live().sent], [...posterise(t.fake.img, W, H, levelsForCount(256).levels)], 'sent is the transformed picture');
  // a change now diffs against the transformed `sent` and still lands exactly on the posterised picture
  const n = t.frames.length;
  t.send('a,99999');
  t.fake.noise(); // a whole new heavy picture
  t.fake.emit('dirty');
  await t.until(() => t.frames.length > n);
  assert.deepEqual(screenOf(t.frames), posterise(t.fake.img, W, H, levelsForCount(256).levels), 'the project ends on exactly the transformed picture');
});

test('the transform-then-diff round trip is exact: rasterise(decode(encode(diff(sent, transformed)))) == transformed', async (ctx) => {
  const a = new Uint8Array(W * H * 3);
  const b = new Uint8Array(W * H * 3);
  for (let i = 0; i < a.length; i += 3) {
    a[i] = (i * 5) & 255; a[i + 1] = (i * 3 + 7) & 255; a[i + 2] = (i * 11) & 255;
    b[i] = (i * 7 + 40) & 255; b[i + 1] = (i * 2 + 90) & 255; b[i + 2] = (i * 13 + 3) & 255;
  }
  const transformed = posterise(b, W, H);
  const sent = posterise(a, W, H);
  const runs = diffToRuns(sent, transformed, W, H);
  const payloads = encodeFrames({ W, H, runs, clear: false });
  const rects = payloads.flatMap((p) => decodeFrame(p).rects);
  const drawn = rasterise(rects, W, H, sent);
  assert.deepEqual([...drawn], [...transformed]);
});

test('a mode switch with a frame in flight waits for its ack before sending the resync frame', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1); // frame 1 is NOT acked
  t.send('v,1');
  await t.sleep(200);
  assert.equal(t.frames.length, 1, 'the resync frame must not be written while frame 1 is unacked');
  t.send('a,1');
  await t.until(() => t.frames.length === 2);
  assert.equal(t.frames[1].flags & 1, 1);
  assert.deepEqual(t.fake.captureCalls.at(-1), ['jpeg', 70]);
});

test('v,0 restores PNG + identity and forces a full resync back', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1', 'v,1');
  await t.until(() => t.live().videoMode === VIDEO_MODE.VIDEO && t.frames.length === 2);
  t.send('a,2', 'v,0');
  await t.until(() => t.live().videoMode === VIDEO_MODE.NORMAL && t.frames.length === 3);
  assert.equal(t.frames.at(-1).flags & 1, 1);
  assert.deepEqual(t.fake.captureCalls.at(-1), ['png', undefined]);
  assert.equal(t.live().frameTransform, null);
  assert.deepEqual([...applyFrame(decodeFrame(t.frames.at(-1).payload), null)], [...t.fake.img], 'back to the raw picture');
});

test('a repeated v at the current mode does nothing (no second resync)', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1', 'v,1');
  await t.until(() => t.frames.length === 2);
  const calls = t.fake.captureCalls.length;
  t.send('a,2', 'v,1', 'v,1');
  await t.sleep(250);
  assert.equal(t.frames.length, 2, 'no extra frame');
  assert.equal(t.fake.captureCalls.length, calls, 'no extra setCaptureFormat');
});

// NEWEST-FRAME-WINS (docs/pipeline.md, docs/video-mode.md): in a video tier EVERY frame is a complete picture
// (fullFrameRuns instead of a diff), so the project can skip a backlog of waiting frames straight to the newest
// one. The codec marks single-payload frames FLAG_SELFCONTAINED (flags bit2, value 4).
test('in video mode every steady-state frame is a full picture marked FLAG_SELFCONTAINED (no erase, no diff)', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,99999', 'v,1'); // switch while everything is acked: the resync is the clear frame
  // frame 1 (the normal-mode full) ALSO carries the self-contained bit now, so wait for the SECOND frame
  await t.until(() => t.frames.length >= 2 && t.frames.at(-1).flags & 1, 4000);
  assert.equal(t.frames.at(-1).flags, 1 | 4, 'the resync frame is clear AND self-contained');
  t.send('a,99999');
  const n = t.frames.length;
  t.fake.noise(); // a whole new heavy picture: the old path would send a DIFF against `sent`
  t.fake.emit('dirty');
  await t.until(() => t.frames.length > n && !(t.frames.at(-1).flags & 1), 4000);
  const f = t.frames.at(-1);
  assert.equal(f.flags & 1, 0, 'a steady-state video frame does not erase (it paints over the previous picture)');
  assert.equal(f.flags & 4, 4, 'FLAG_SELFCONTAINED: the project may skip straight to this frame');
  // the frame ALONE reproduces the whole posterised picture, even on top of an unrelated picture (the
  // intermediate frames a newest-wins skip would leave undrawn)
  const junk = new Uint8Array(W * H * 3).fill(66);
  assert.deepEqual(
    [...applyFrame(decodeFrame(f.payload), junk)],
    [...posterise(t.fake.img, W, H, levelsForCount(256).levels)],
    'the video frame is self-contained',
  );
});

test('normal mode keeps diffs: they are applied in order and never marked self-contained', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,99999');
  const n = t.frames.length;
  t.fake.dot(); // one changed pixel
  t.fake.emit('dirty');
  await t.until(() => t.frames.length > n, 4000);
  const f = t.frames.at(-1);
  assert.equal(f.flags, 0, 'a normal-mode diff carries no flags: the project must draw it in order');
  assert.ok(decodeFrame(f.payload).rects.length < 5, 'and it is a diff, not a full picture');
});
