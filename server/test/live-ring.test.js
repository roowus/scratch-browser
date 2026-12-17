// Ring-buffer pipelining (docs/protocol.md "Ring buffer", docs/pipeline.md): K slots f0..f{K-1}, at most K-1 frames unacked,
// frame n in slot n mod K, every seq processed in order, resync on a jump larger than K-1. Same style as live.test.js: a real cloud
// server and WebSocket client, a fake BrowserSession. `ProjectModel` is a faithful model of the Scratch project's loop (main.gs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { LiveSession } from '../src/live.js';
import { applyFrame, decodeFrame } from '../src/refdecode.js';

const W = 64;
const H = 48;
const K = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.W = 0;
    this.H = 0;
    this.shots = 0;
    this.shotDelayMs = 0;
    this.img = null;
  }
  async start({ W, H }) {
    this.W = W;
    this.H = H;
    this.img = new Uint8Array(W * H * 3).fill(255);
  }
  async resize(W, H) {
    this.W = W;
    this.H = H;
    this.img = new Uint8Array(W * H * 3).fill(255);
  }
  async screenshot() {
    this.shots++;
    const copy = Uint8Array.from(this.img);
    if (this.shotDelayMs) await sleep(this.shotDelayMs);
    return { W: this.W, H: this.H, rgb: copy };
  }
  async navigate() {
    return { ok: true };
  }
  async close() {
    this.emit('close');
  }
  paint(x0, y0, w, h, [r, g, b]) {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) this.img.set([r, g, b], (y * this.W + x) * 3);
  }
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
  const vars = new Map(); // what the project's cloud variables hold right now
  const msgs = []; // every downstream message: { writes: [[name, value]...], t }
  const frames = []; // {slot, seq, payload}: messages that wrote a slot together with seq
  const seqWrites = []; // every value ever written to seq
  ws.on('message', (data) => {
    const writes = [];
    for (const line of data.toString().split('\n')) {
      if (!line) continue;
      const m = JSON.parse(line);
      writes.push([m.name, m.value]);
      vars.set(m.name, m.value);
      if (m.name === '☁ seq') seqWrites.push(Number(m.value));
    }
    msgs.push({ writes, t: Date.now() });
    const slot = writes.find(([n]) => /^☁ f\d$/.test(n));
    const seq = writes.find(([n]) => n === '☁ seq');
    if (slot && seq && Number(seq[1]) > 0) {
      // the contract: slot FIRST, seq LAST in the same WebSocket frame
      assert.ok(writes.findIndex(([n]) => n === slot[0]) < writes.findIndex(([n]) => n === '☁ seq'), 'slot written before seq');
      frames.push({ slot: Number(slot[0].slice(3)), seq: Number(seq[1]), payload: slot[1] });
    }
  });
  ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 't' }) + '\n');
  let evId = 0;
  const events = [];
  const send = (...evs) => {
    for (const e of evs) events.push(`${++evId},${e}`);
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: events.slice(-8).join('¦') }) + '\n');
  };
  const until = async (cond, ms = 3000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
      await sleep(10);
    }
  };
  return { fake, live: () => live, server, ws, vars, frames, msgs, seqWrites, send, until, resetIds: () => { evId = 0; events.length = 0; } };
}

async function teardown(t) {
  t.live()?.close();
  t.ws.close();
  await t.server.close();
}

/**
 * The project's render loop (scratch/browser/main.gs), as a model: every `tickMs` it reads `seq`; frames last+1..seq are drawn in
 * order from slot n mod K as the variables hold them AT THAT MOMENT; a jump larger than K-1 is a resync (no drawing, ack, `x`).
 * Each frame is acked `ackDelayMs` after it was drawn (the upstream throttle), cumulatively.
 */
class ProjectModel {
  constructor(t, { tickMs = 25, ackDelayMs = 60, K: ringK = K } = {}) {
    Object.assign(this, { t, tickMs, ackDelayMs, K: ringK, last: 0, raster: null, resyncs: 0, drawn: [], timers: [] });
    this.timers.push(setInterval(() => this.tick(), tickMs));
  }
  tick() {
    const seq = Number(this.t.vars.get('☁ seq') ?? 0);
    if (seq === this.last) return;
    if (seq < this.last) this.last = 0; // the server counts again from 0
    const jump = seq - this.last;
    if (jump >= 1 && jump < this.K) {
      for (let i = 0; i < jump; i++) {
        this.last++;
        const payload = this.t.vars.get(`☁ f${this.last % this.K}`);
        const frame = decodeFrame(payload);
        this.raster = applyFrame(frame, frame.flags & 1 ? null : this.raster);
        this.drawn.push(this.last);
        this.ack(this.last);
      }
    } else if (jump >= this.K) {
      this.resyncs++;
      this.last = seq;
      this.ack(seq);
      this.t.send(`x,${W},${H},${this.last}`);
    }
  }
  ack(n) {
    this.timers.push(setTimeout(() => this.t.send(`a,${n}`), this.ackDelayMs));
  }
  stop() {
    for (const x of this.timers) {
      clearInterval(x);
      clearTimeout(x);
    }
  }
}

const hello = (t) => t.send(`h,1,${W},${H},${K}`);

test('K=3: frame n goes to slot n mod 3 and at most K-1 = 2 frames are ever unacked', async () => {
  const t = await setup();
  hello(t);
  await t.until(() => t.frames.length === 1);
  assert.equal(t.frames[0].seq, 1);
  assert.equal(t.frames[0].slot, 1, 'frame 1 lives in f1');
  assert.equal(t.live().K, 3);
  assert.equal(t.live().window, 2);

  // frame 1 is unacked: there is room for ONE more, so the next change is captured and written at once, without waiting
  t.fake.paint(1, 1, 3, 1, [255, 0, 0]);
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 2);
  assert.equal(t.frames[1].slot, 2);
  assert.equal(t.frames[1].seq, 2);
  const shotsBefore = t.fake.shots;

  // two frames unacked = the window is full: nothing is written, and (coalescing) no screenshot is even taken
  t.fake.paint(2, 2, 3, 1, [0, 255, 0]);
  t.fake.emit('dirty');
  await sleep(200);
  assert.equal(t.frames.length, 2, 'window full: frame 3 must wait');
  assert.equal(t.fake.shots, shotsBefore, 'no capture while the window is full (it could not be sent anyway)');

  // a,1 frees one slot: frame 3 (acked >= 3-2) goes into f0, carrying BOTH changes made while it waited
  t.send('a,1');
  await t.until(() => t.frames.length === 3);
  assert.equal(t.frames[2].slot, 0);
  assert.equal(t.frames[2].seq, 3);
  const f3 = decodeFrame(t.frames[2].payload);
  assert.equal(f3.rects.length, 1, 'only the change made after frame 2 was captured (the diff is against what was SENT)');

  // a cumulative ack frees several at once
  t.fake.paint(5, 5, 2, 1, [0, 0, 255]);
  t.fake.emit('dirty');
  await sleep(150);
  assert.equal(t.frames.length, 3, 'frames 2 and 3 are unacked: full');
  t.send('a,3');
  await t.until(() => t.frames.length === 4);
  assert.equal(t.frames[3].slot, 1);
  assert.equal(t.live().stats.maxInFlight, 2, 'never more than K-1 unacked');
  // replaying every frame in order reproduces the page exactly
  let screen = null;
  for (const f of t.frames) {
    const fr = decodeFrame(f.payload);
    screen = applyFrame(fr, fr.flags & 1 ? null : screen);
  }
  assert.deepEqual(screen, t.fake.img);
  await teardown(t);
});

test('slot rotation: the slot written is always seq mod K, over many frames', async () => {
  const t = await setup();
  const model = new ProjectModel(t, { tickMs: 15, ackDelayMs: 10 });
  try {
    hello(t);
    await t.until(() => t.frames.length === 1);
    for (let i = 1; i <= 20; i++) {
      t.fake.paint(i, 3, 1, 1, [i * 10, 0, 0]);
      t.fake.emit('dirty');
      await sleep(40);
    }
    await t.until(() => model.raster && Buffer.compare(Buffer.from(model.raster), Buffer.from(t.fake.img)) === 0, 4000);
    assert.ok(t.frames.length >= 15);
    t.frames.forEach((f, i) => {
      assert.equal(f.seq, i + 1, 'seq increments by one');
      assert.equal(f.slot, f.seq % K);
    });
  } finally {
    model.stop();
    await teardown(t);
  }
});

test('a slow project (draws every 40 ms, acks 80 ms late) never loses a frame while the page changes constantly', async () => {
  const t = await setup();
  const model = new ProjectModel(t, { tickMs: 40, ackDelayMs: 80 });
  try {
    hello(t);
    await t.until(() => t.frames.length === 1);
    let n = 0;
    const iv = setInterval(() => {
      n++;
      t.fake.paint((n * 5) % 56, (n * 3) % 40, 4, 3, [(n * 37) & 255, (n * 91) & 255, (n * 13) & 255]);
      t.fake.paint((n * 11) % 60, (n * 7) % 44, 2, 2, [n & 255, 255 - (n & 255), 128]);
      t.fake.emit('dirty');
    }, 7);
    await t.until(() => model.drawn.length >= 14 && n >= 100, 30000); // by state, not by time: a loaded box stretches every timer
    clearInterval(iv);
    await t.until(() => model.raster && Buffer.compare(Buffer.from(model.raster), Buffer.from(t.fake.img)) === 0, 20000);
    assert.equal(model.resyncs, 0, 'the project never saw a seq jump larger than K-1');
    assert.equal(t.live().stats.maxInFlight, 2, 'the window was actually used');
    assert.ok(model.drawn.length > 10);
    assert.deepEqual(model.drawn, model.drawn.map((_, i) => i + 1), 'the project drew every seq 1, 2, 3, ... in order');
    assert.ok(t.live().stats.frames < n, 'changes were coalesced, not queued one by one');
  } finally {
    model.stop();
    await teardown(t);
  }
});

test('negative control: a server that leaves K+1 frames unacked is caught by the project (seq jump larger than K-1 -> resync)', async () => {
  const t = await setup();
  const model = new ProjectModel(t, { tickMs: 60, ackDelayMs: 150 });
  try {
    hello(t);
    await t.until(() => t.frames.length === 1);
    Object.defineProperty(t.live(), 'window', { get: () => K + 1 }); // break the rule on purpose
    let n = 0;
    const iv = setInterval(() => {
      n++;
      t.fake.paint((n * 5) % 56, (n * 3) % 40, 4, 3, [(n * 37) & 255, (n * 91) & 255, 5]);
      t.fake.emit('dirty');
    }, 5);
    await sleep(1500);
    clearInterval(iv);
    assert.ok(t.live().stats.maxInFlight >= K + 1, 'the window really was overrun');
    assert.ok(model.resyncs > 0, 'the project noticed (the slots of the skipped frames are gone)');
  } finally {
    model.stop();
    await teardown(t);
  }
});

test('a seq jump larger than K-1 is answered with ONE full frame, and a full frame that is still on its way is not repeated', async () => {
  const t = await setup();
  hello(t);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  await sleep(50);
  const base = t.frames.length;
  // the project skipped frames: it consumed up to seq 1 and says so; the full frame it got (seq 1) is behind it -> send a new one
  t.send(`x,${W},${H},1`);
  await t.until(() => t.frames.length === base + 1);
  assert.equal(decodeFrame(t.frames.at(-1).payload).flags & 1, 1);
  assert.equal(t.frames.at(-1).seq, 2);
  // an echo: the project saw a jump BEFORE the new full frame (seq 2) was written, i.e. `last` < 2 -> do not repeat it
  t.send(`x,${W},${H},1`, `x,${W},${H},1`);
  await sleep(250);
  assert.equal(t.frames.length, base + 1, 'echoes of the same resync start no further repaint');
  // ... but if the project consumed seq 2 (the new full frame) and is STILL wrong, it asks again: that must be honoured
  t.send('a,2');
  t.send(`x,${W},${H},2`);
  await t.until(() => t.frames.length === base + 2);
  assert.equal(t.frames.at(-1).seq, 3);
  await teardown(t);
});

test('an old project (no K in its hello) keeps the one-frame window and writes only f0', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  assert.equal(t.live().K, 1);
  t.fake.paint(1, 1, 2, 1, [9, 9, 9]);
  t.fake.emit('dirty');
  await sleep(200);
  assert.equal(t.frames.length, 1, 'no second frame before the ack');
  t.send('a,1');
  await t.until(() => t.frames.length === 2);
  assert.deepEqual(t.frames.map((f) => f.slot), [0, 0]);
  assert.equal(t.live().stats.maxInFlight, 1);
  await teardown(t);
});

test('resize with frames in flight: the full frame at the new size waits for room, after the old frames, and old frames are not forgotten', async () => {
  const t = await setup();
  hello(t);
  await t.until(() => t.frames.length === 1);
  t.fake.paint(1, 1, 2, 1, [9, 9, 9]);
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 2); // window full (frames 1 and 2 unacked)
  t.send('x,32,24');
  await sleep(300);
  assert.equal(t.frames.length, 2, 'the new-size frame must not overwrite a slot that was not drawn yet');
  assert.equal(t.live().inFlight, 2, 'in-flight frames are not forgotten by the resize');
  t.send('a,1');
  await t.until(() => t.frames.length === 3);
  const f = decodeFrame(t.frames[2].payload);
  assert.equal(f.W, 32);
  assert.equal(f.flags & 1, 1);
  assert.equal(t.frames[2].seq, 3);
  await teardown(t);
});

test('ack timeout with frames in flight: everything unacked is given up and ONE full frame follows', async () => {
  const t = await setup({ ackTimeoutMs: 250 });
  hello(t);
  await t.until(() => t.frames.length === 1);
  t.fake.paint(1, 1, 2, 1, [9, 9, 9]);
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 2);
  await t.until(() => t.frames.length === 3, 2000);
  const f = decodeFrame(t.frames[2].payload);
  assert.equal(f.flags & 1, 1, 'a full frame');
  assert.equal(t.frames[2].seq, 3);
  assert.equal(t.frames[2].slot, 0);
  await sleep(100);
  assert.equal(t.frames.length, 3);
  await teardown(t);
});

test('ack progress restarts the ack timeout: a slow but live project is not reset', async () => {
  const t = await setup({ ackTimeoutMs: 300 });
  hello(t);
  await t.until(() => t.frames.length === 1);
  t.fake.paint(1, 1, 2, 1, [9, 9, 9]);
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 2);
  await sleep(200);
  t.send('a,1'); // frame 2 is still unacked, but the project is alive: its timeout starts again (it would have fired at 300 ms)
  await sleep(200);
  assert.equal(t.frames.length, 2, 'not reset yet');
  await t.until(() => t.frames.length === 3, 1500);
  assert.equal(decodeFrame(t.frames[2].payload).flags & 1, 1, 'and when it does expire, a full frame follows');
  await teardown(t);
});

test('restart of the project (green flag, ring project): numbering starts again and the project is told seq=0 first', async () => {
  const t = await setup();
  hello(t);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  await sleep(50);
  t.resetIds();
  t.send(`h,1,${W},${H},${K}`);
  await t.until(() => t.frames.length === 2);
  assert.equal(t.frames[1].seq, 1, 'the fresh project (last = 0) gets seq 1');
  assert.equal(t.frames[1].slot, 1);
  assert.deepEqual(t.seqWrites.slice(0, 3), [0, 1, 0], 'seq: initial 0, frame 1, then 0 again on the restart (before the next frame 1)');
  assert.equal(t.seqWrites.at(-1), 1);
  assert.equal(decodeFrame(t.frames[1].payload).flags & 1, 1);
  await teardown(t);
});

test('a hello that announces more slots than the cloud allows is clamped, an invalid K is dropped as a whole', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},abc`);
  await sleep(150);
  assert.equal(t.frames.length, 0, 'an unparsable K drops the whole hello');
  t.send(`h,1,${W},${H},99`);
  await t.until(() => t.frames.length === 1);
  assert.equal(t.live().K, 6, 'f0..f5 + seq + ev + evk + st = 10 cloud variables (v1.3 added evk)');
  assert.equal(t.frames[0].slot, 1);
  await teardown(t);
});
