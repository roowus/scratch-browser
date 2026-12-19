// The idle repair (REPAIR_MS, docs/perf.md "Idle repair"): after the pipeline has been idle for a
// while, the current picture is re-sent over every pixel that changed since the LAST repair -- a
// safety net for ghost edges the 300 ms settle pass missed (it only revisits recently-touched
// pixels, and a newer capture drops unsent settle frames wholesale). The client treats the repair
// frame like any other frame: no protocol change, the ring window is respected, nothing clears.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { LiveSession } from '../src/live.js';
import { applyFrame, decodeFrame } from '../src/refdecode.js';

const W = 64;
const H = 48;

/** Stand-in for BrowserSession: a canned picture we can change (same shape as live.test.js's). */
class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.W = 0;
    this.H = 0;
    this.img = null;
    this.shots = 0;
  }
  async start({ W, H }) {
    this.W = W;
    this.H = H;
    this.img = solid(W, H, [255, 255, 255]);
  }
  async resize(W, H) {
    this.W = W;
    this.H = H;
    this.img = solid(W, H, [255, 255, 255]);
  }
  async screenshot() {
    this.shots++;
    return { W: this.W, H: this.H, rgb: Uint8Array.from(this.img) };
  }
  async navigate() { return { ok: true }; }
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
  ws.on('message', (data) => {
    let f0 = null;
    let seq = null;
    for (const line of data.toString().split('\n')) {
      const m = JSON.parse(line);
      if (m.name === '☁ f0') f0 = m.value;
      if (m.name === '☁ seq') seq = m.value;
    }
    if (seq !== null && Number(seq) > 0) frames.push({ payload: f0, seq: Number(seq) });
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
  return { fake, live: () => live, server, ws, frames, send, sleep, until };
}

async function teardown(t) {
  t.ws.close();
  await t.server.close();
}

test('idle repair: after diffs for region A then region B, the idle pass re-sends the union with the current values', async () => {
  const t = await setup({ settleMs: 0, repairMs: 150 });
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1); // full frame
  let screen = applyFrame(decodeFrame(t.frames[0].payload), null);
  t.send('a,1');

  t.fake.paint(2, 2, 4, 3, [10, 20, 30]); // region A (rows 2..4)
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 2);
  screen = applyFrame(decodeFrame(t.frames[1].payload), screen);
  t.send('a,2');

  t.fake.paint(40, 40, 3, 2, [200, 0, 0]); // region B (rows 40..41), later and far away
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 3);
  screen = applyFrame(decodeFrame(t.frames[2].payload), screen);
  t.send('a,3');

  // idle: the repair covers BOTH regions (the union since the last repair), with the CURRENT truth
  await t.until(() => t.frames.length === 4, 2000);
  const rep = decodeFrame(t.frames[3].payload);
  assert.equal(rep.flags & 1, 0, 'the repair is a normal frame, it does not clear');
  const rows = new Set(rep.rects.map((r) => r.y));
  for (let y = 2; y <= 4; y++) assert.ok(rows.has(y), `region A row ${y} is re-sent`);
  for (let y = 40; y <= 41; y++) assert.ok(rows.has(y), `region B row ${y} is re-sent`);
  assert.ok(rep.rects.every((r) => rows.has(r.y)), 'no rows outside the union region');
  assert.ok(rep.rects.some((r) => r.rgb === 0x0a141e), 'region A pixels carry the current colour');
  assert.ok(rep.rects.some((r) => r.rgb === 0xc80000), 'region B pixels carry the current colour');
  screen = applyFrame(rep, screen);
  assert.deepEqual(screen, t.fake.img);

  // one repair coalesces everything: after it, idle produces no more frames (no loop)
  t.send('a,4');
  await t.sleep(500);
  assert.equal(t.frames.length, 4, 'the tracker is cleared: no second repair over the same region');
  await teardown(t);
});

test('REPAIR_MS=0 disables the idle repair', async () => {
  const t = await setup({ settleMs: 0, repairMs: 0 });
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  t.fake.paint(2, 2, 4, 3, [10, 20, 30]);
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 2);
  t.send('a,2');
  await t.sleep(600);
  assert.equal(t.frames.length, 2, 'no repair frame ever');
  await teardown(t);
});

test('a region over ~60% of the frame is repaired by ONE whole frame, not a huge region pass', async () => {
  const t = await setup({ settleMs: 0, repairMs: 150 });
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  let screen = applyFrame(decodeFrame(t.frames[0].payload), null);
  t.send('a,1');

  t.fake.paint(4, 0, 50, 42, [0, 90, 0]); // 2100 px of 3072 (~68%): over the cap
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 2);
  screen = applyFrame(decodeFrame(t.frames[1].payload), screen);
  t.send('a,2');

  await t.until(() => t.frames.length === 3, 2000);
  const rep = decodeFrame(t.frames[2].payload);
  assert.equal(rep.flags & 1, 0, 'still a normal frame (no resync/x), just whole');
  assert.deepEqual(applyFrame(rep, screen), t.fake.img, 'the whole current picture');
  assert.ok(rep.rects.some((r) => r.y === 47), 'even untouched rows are in it (whole frame, not the region)');
  t.send('a,3');
  await t.sleep(500);
  assert.equal(t.frames.length, 3, 'and it does not repeat');
  await teardown(t);
});

test('the repair never runs while frames are flowing: it waits for true idle', async () => {
  const t = await setup({ settleMs: 0, repairMs: 120 });
  t.send(`h,1,${W},${H}`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  t.fake.paint(2, 2, 4, 3, [10, 20, 30]);
  t.fake.emit('dirty');
  await t.until(() => t.frames.length === 2);
  // never ack frame 2: nothing is idle, so no repair frame may be written behind it
  await t.sleep(500);
  assert.equal(t.frames.length, 2, 'no repair while a frame is unacked');
  t.send('a,2');
  await t.until(() => t.frames.length === 3, 2000); // the ack opens the idle window, the repair follows
  assert.equal(decodeFrame(t.frames[2].payload).flags & 1, 0);
  await teardown(t);
});
