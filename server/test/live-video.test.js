// LiveSession video mode (docs/video-mode.md, docs/protocol.md "Video mode (v1.4)"): the `v,<mode>` event switches the
// capture tier (JPEG + posterise), the transform is applied BEFORE the diff and stored in `sent`, a mode switch forces a
// full resync with the queue drained, and the auto policy turns video on/off with hysteresis. Fake session, real cloud.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { LiveSession } from '../src/live.js';
import { applyFrame, decodeFrame, rasterise } from '../src/refdecode.js';
import { posterise, VIDEO_MODE } from '../src/qm.js';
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
    this.img = this.#noise(); // start heavy: many runs, so the auto policy sees a video-like page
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
  const statuses = [];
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
      if (m.name === '☁ st') statuses.push(m.value);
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
  return { fake, live: () => live, server, ws, frames, statuses, send, sleep, until };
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
  // the full frame reproduces the posterised picture, not the raw one
  assert.deepEqual([...applyFrame(decodeFrame(full.payload), null)], [...posterise(t.fake.img, W, H)]);
  assert.deepEqual([...t.live().sent], [...posterise(t.fake.img, W, H)], 'sent is the transformed picture');
  // a change now diffs against the transformed `sent` and still lands exactly on the posterised picture
  const n = t.frames.length;
  t.send('a,99999');
  t.fake.noise(); // a whole new heavy picture
  t.fake.emit('dirty');
  await t.until(() => t.frames.length > n);
  assert.deepEqual(screenOf(t.frames), posterise(t.fake.img, W, H), 'the project ends on exactly the transformed picture');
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

test('auto: 3 heavy frames switch video on; staying under the low threshold for the hold time switches it off', async (ctx) => {
  const t = await setup({ videoAuto: true, videoHighStrokes: 100, videoLowStrokes: 10, videoLowHoldMs: 200 }, ctx);
  t.send(`h,1,${W},${H}`); // the full frame is already heavy (W*H runs > 100): streak 1
  await t.until(() => t.frames.length === 1);
  assert.equal(t.live().videoMode, VIDEO_MODE.NORMAL, 'one heavy frame is not enough');
  t.send('a,99999');
  // frame 2: another heavy diff
  t.fake.noise();
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 2);
  t.send('a,99999');
  // frame 3: heavy again -> 3 in a row -> video ON
  t.fake.noise();
  t.fake.emit('dirty');
  await t.until(() => t.live().videoMode === VIDEO_MODE.VIDEO && t.fake.captureCalls.at(-1)?.[0] === 'jpeg', 4000);
  assert.ok(t.statuses.some((s) => s.startsWith('video mode on - ')), `a status hint was sent: ${JSON.stringify(t.statuses)}`);
  // now light frames: below the low threshold, and after the hold time video goes OFF
  const until = Date.now() + 4000;
  while (t.live().videoMode !== VIDEO_MODE.NORMAL && Date.now() < until) {
    t.send('a,99999');
    t.fake.emit('dirty'); // nothing changed -> 0 runs -> below the low threshold
    await t.sleep(50);
  }
  assert.equal(t.live().videoMode, VIDEO_MODE.NORMAL, 'auto switched video off after the hold time under the low threshold');
  assert.deepEqual(t.fake.captureCalls.at(-1), ['png', undefined]);
});

test('a manual v disables the auto policy for the rest of the session', async (ctx) => {
  const t = await setup({ videoAuto: true, videoHighStrokes: 1, videoLowStrokes: 1, videoLowHoldMs: 50 }, ctx);
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1', 'v,0'); // the user explicitly picks normal; auto must not override it
  await t.sleep(200);
  for (let i = 0; i < 6; i++) {
    t.fake.noise();
    t.fake.emit('dirty');
    await t.sleep(40);
  }
  await t.sleep(300);
  assert.equal(t.live().videoMode, VIDEO_MODE.NORMAL, 'auto stays off after a manual choice');
});
