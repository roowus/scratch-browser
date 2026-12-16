import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { LiveSession } from '../src/live.js';
import { applyFrame, decodeFrame } from '../src/refdecode.js';

const W = 64;
const H = 48;

/** Stand-in for BrowserSession: a canned picture we can change, and a log of what the project asked for. */
class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.W = 0;
    this.H = 0;
    this.calls = [];
    this.img = null;
    this.shots = 0;
  }
  async start({ W, H }) {
    this.W = W;
    this.H = H;
    this.img = solid(W, H, [255, 255, 255]);
  }
  async resize(W, H) {
    this.stale = this.staleAfterResize ? { W: this.W, H: this.H, rgb: Uint8Array.from(this.img), left: this.staleAfterResize } : null;
    this.W = W;
    this.H = H;
    this.img = solid(W, H, [255, 255, 255]);
    this.calls.push(['resize', W, H]);
  }
  async screenshot() {
    this.shots++;
    if (this.stale && this.stale.left > 0) {
      this.stale.left--; // the compositor still hands out the picture of the OLD size
      return { W: this.stale.W, H: this.stale.H, rgb: this.stale.rgb };
    }
    return { W: this.W, H: this.H, rgb: Uint8Array.from(this.img) };
  }
  async navigate(t) { this.calls.push(['navigate', t]); return { ok: true }; }
  async click(x, y) { this.calls.push(['click', x, y]); }
  async scroll(x, y, dy) { this.calls.push(['scroll', x, y, dy]); }
  async press(k) { this.calls.push(['press', k]); }
  async type(t) { this.calls.push(['type', t]); }
  async back() { this.calls.push(['back']); }
  async close() { this.emit('close'); }
  paint(x0, y0, w, h, [r, g, b]) {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) this.img.set([r, g, b], (y * this.W + x) * 3);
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
  const statuses = [];
  ws.on('message', (data) => {
    let f0 = null;
    let seq = null;
    for (const line of data.toString().split('\n')) {
      const m = JSON.parse(line);
      if (m.name === '☁ f0') f0 = m.value;
      if (m.name === '☁ seq') seq = m.value;
      if (m.name === '☁ st') statuses.push(m.value);
    }
    if (seq !== null && Number(seq) > 0) frames.push({ payload: f0, seq: Number(seq) });
  });
  ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 't' }) + '\n');
  let evId = 0;
  const events = [];
  const send = (...evs) => {
    // like the Scratch client: the whole rolling list (last 8) every time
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
  return { fake, live: () => live, server, ws, frames, statuses, send, sleep, until, resetIds: () => { evId = 0; events.length = 0; } };
}

async function teardown(t) {
  t.ws.close();
  await t.server.close();
}

test('hello produces a full frame that reproduces the page exactly', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  const frame = decodeFrame(t.frames[0].payload);
  assert.equal(frame.W, W);
  assert.equal(frame.H, H);
  assert.equal(frame.flags & 1, 1, 'first frame clears');
  assert.deepEqual(applyFrame(frame, null), solid(W, H, [255, 255, 255]));
  await teardown(t);
});

test('repeated hello while the first frame is outstanding is ignored', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send(`h,1,${W},${H}`);
  t.send(`h,1,${W},${H}`);
  await t.sleep(150);
  assert.equal(t.frames.length, 1, 'no extra frames');
  await teardown(t);
});

test('only changed pixels are sent after the ack, and nothing is sent before it', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  let screen = applyFrame(decodeFrame(t.frames[0].payload), null);

  t.fake.paint(10, 10, 5, 3, [200, 0, 0]);
  t.fake.emit('dirty');
  await t.sleep(150);
  assert.equal(t.frames.length, 1, 'must wait for the ack (one frame in flight)');
  assert.equal(t.fake.shots, 1, 'must not even screenshot while a frame is unacked');

  t.send('a,1');
  await t.until(() => t.frames.length === 2);
  const diff = decodeFrame(t.frames[1].payload);
  assert.equal(diff.flags & 1, 0, 'incremental frame does not clear');
  assert.equal(diff.rects.length, 3, '3 rows of one run each');
  screen = applyFrame(diff, screen);
  assert.deepEqual(screen, t.fake.img);
  await teardown(t);
});

test('changes that happen while a frame is unacked are coalesced into one frame', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  let screen = applyFrame(decodeFrame(t.frames[0].payload), null);

  for (const [x, c] of [[1, [255, 0, 0]], [2, [0, 255, 0]], [3, [0, 0, 255]]]) {
    t.fake.paint(x, 5, 1, 1, c);
    t.fake.emit('dirty');
  }
  t.fake.paint(1, 5, 1, 1, [9, 9, 9]); // final state of pixel (1,5) differs from the first change
  t.fake.emit('dirty');
  await t.sleep(100);
  t.send('a,1');
  await t.until(() => t.frames.length === 2);
  await t.sleep(150);
  assert.equal(t.frames.length, 2, 'exactly one frame for all the intermediate states');
  screen = applyFrame(decodeFrame(t.frames[1].payload), screen);
  assert.deepEqual(screen, t.fake.img);
  await teardown(t);
});

test('input events reach the page once each, in order, even when snapshots repeat', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('c,10,20', 's,5,6,100', 'k,enter', 't,hello, world', 'n,example.com', 'b');
  t.send('c,11,21'); // the rolling list still contains the previous 6 events
  await t.until(() => t.fake.calls.length >= 7);
  assert.deepEqual(t.fake.calls.filter((c) => c[0] !== 'resize'), [
    ['click', 10, 20],
    ['scroll', 5, 6, 100],
    ['press', 'enter'],
    ['type', 'hello, world'], // commas inside the last argument survive
    ['navigate', 'example.com'],
    ['back'],
    ['click', 11, 21],
  ]);
  await teardown(t);
});

test('Shift+letter arrives as a capital and is typed, other keys are pressed', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('k,a', 'k,A', 'k,!', 'k,.', 'k,enter');
  await t.until(() => t.fake.calls.filter((c) => c[0] !== 'resize').length >= 5);
  assert.deepEqual(t.fake.calls.filter((c) => c[0] !== 'resize'), [
    ['press', 'a'],
    ['type', 'A'], // capital: typed, so the case survives
    ['press', '!'],
    ['press', '.'],
    ['press', 'enter'],
  ]);
  await teardown(t);
});

test('a restarted project (ids start from 1 again) gets seq 1 and a full frame', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  t.send('c,1,1', 'c,2,2', 'c,3,3');
  await t.sleep(100);
  t.fake.paint(0, 0, 4, 4, [1, 2, 3]);

  t.resetIds(); // green flag clicked again: counting restarts
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 2);
  assert.equal(t.frames[1].seq, 1, 'frame numbering restarts so the fresh project (last = 0) draws it');
  const frame = decodeFrame(t.frames[1].payload);
  assert.equal(frame.flags & 1, 1, 'full frame with clear');
  assert.deepEqual(applyFrame(frame, null), t.fake.img);
  await teardown(t);
});

test('an unacked frame is resent as a full frame after the ack timeout', async () => {
  const t = await setup({ ackTimeoutMs: 200 });
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  await t.until(() => t.frames.length === 2, 2000);
  assert.equal(decodeFrame(t.frames[1].payload).flags & 1, 1);
  assert.equal(t.frames[1].seq, 2);
  await teardown(t);
});

test('resize (x event) changes the viewport and sends a full frame at the new size', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  t.send('x,32,24');
  await t.until(() => t.frames.length === 2);
  const f = decodeFrame(t.frames[1].payload);
  assert.equal(f.W, 32);
  assert.equal(f.H, 24);
  assert.equal(f.flags & 1, 1);
  await teardown(t);
});

test('page status text is forwarded to the project', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.fake.emit('status', 'Example Domain - https://example.com/');
  await t.until(() => t.statuses.includes('Example Domain - https://example.com/'));
  await teardown(t);
});

test('settle pass: once idle, the touched pixels are drawn a second time (current content, no clear)', async () => {
  const t = await setup({ settleMs: 120 });
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  let screen = applyFrame(decodeFrame(t.frames[0].payload), null);
  t.send('a,1');
  await t.until(() => t.frames.length === 2); // the settle pass
  const settle = decodeFrame(t.frames[1].payload);
  assert.equal(settle.flags & 1, 0, 'settle must not clear');
  assert.deepEqual(applyFrame(settle, screen), t.fake.img);

  // a small change is settled too, and only its pixels are redrawn
  t.send('a,2');
  t.fake.paint(5, 5, 4, 2, [10, 20, 30]);
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 3);
  screen = applyFrame(decodeFrame(t.frames[2].payload), applyFrame(settle, screen));
  t.send('a,3');
  await t.until(() => t.frames.length === 4);
  const settle2 = decodeFrame(t.frames[3].payload);
  assert.equal(settle2.rects.length, 2, 'two rows of one run each');
  assert.ok(settle2.rects.every((r) => r.rgb === 0x0a141e && r.w === 4));
  t.send('a,4');
  await t.sleep(400);
  assert.equal(t.frames.length, 4, 'nothing left to settle, no endless loop');
  await teardown(t);
});

test('a real change pre-empts the settle pass and stale settle frames are never drawn after it', async () => {
  const t = await setup({ settleMs: 100 });
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  await t.until(() => t.frames.length === 2); // settle frame in flight
  t.fake.paint(0, 0, 8, 8, [250, 0, 0]);
  t.fake.emit('dirty');
  t.send('a,2');
  await t.until(() => t.frames.length === 3);
  const third = decodeFrame(t.frames[2].payload);
  assert.equal(third.rects.length, 8, 'the real change (8 rows) comes next');
  assert.ok(third.rects.every((r) => r.rgb === 0xfa0000));
  await teardown(t);
});

test('a resize waits for the frame in flight instead of overtaking it, and duplicate resyncs do not repeat the repaint', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  // frame 1 is NOT acked yet when the user toggles Small mode, and the project echoes the request twice
  t.send('x,32,24');
  t.send('x,32,24', 'x,32,24');
  await t.sleep(300);
  assert.equal(t.frames.length, 1, 'must not write frame 2 before frame 1 was acked');
  t.send('a,1');
  await t.until(() => t.frames.length === 2);
  const f = decodeFrame(t.frames[1].payload);
  assert.equal(f.W, 32);
  assert.equal(f.flags & 1, 1);
  t.send('a,2');
  await t.sleep(300);
  assert.equal(t.frames.length, 2, 'the echoed resyncs must not trigger more full frames');
  await teardown(t);
});

test('settle pass ignores pixels that changed only slightly (the ghost is below half a level)', async () => {
  const t = await setup({ settleMs: 120 });
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  await t.until(() => t.frames.length === 2); // settle of the first full frame
  t.send('a,2');
  t.fake.paint(2, 2, 6, 3, [245, 245, 245]); // white -> 245: a change of 10 levels
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 3);
  t.send('a,3');
  await t.sleep(500);
  assert.equal(t.frames.length, 3, 'no settle frame for a tiny colour change');
  await teardown(t);
});

test('a stale screenshot of the old size after a resize is never sent; the right size follows', async () => {
  const t = await setup();
  t.fake.staleAfterResize = 3; // the next 3 screenshots after a resize are still the old size
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  t.send('x,32,24'); // user switches mode
  await t.until(() => t.frames.length === 2, 5000);
  const f = decodeFrame(t.frames[1].payload);
  assert.equal(f.W, 32, 'the frame must be at the size the project asked for');
  assert.equal(f.H, 24);
  assert.equal(f.flags & 1, 1);
  assert.deepEqual(applyFrame(f, null), t.fake.img);
  await t.sleep(400);
  for (const fr of t.frames.slice(1)) assert.equal(decodeFrame(fr.payload).W, 32, 'no frame at the old size after the switch');
  await teardown(t);
});
