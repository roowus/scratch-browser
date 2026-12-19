// Regression tests found by the latency investigation (docs/latency-findings.md). Same style as live.test.js: a real cloud
// server and WebSocket client, a fake BrowserSession whose screenshots we can delay, hang or reorder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { LiveSession } from '../src/live.js';
import { decodeFrame } from '../src/refdecode.js';

const W = 64;
const H = 48;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.W = 0;
    this.H = 0;
    this.shots = 0;
    this.hangShots = 0; // the next N screenshots never return (a lost CDP reply)
    this.shotDelayMs = 0;
  }
  async start({ W, H }) {
    this.W = W;
    this.H = H;
  }
  async resize(W, H) {
    this.W = W;
    this.H = H;
  }
  async screenshot() {
    this.shots++;
    if (this.hangShots > 0) {
      this.hangShots--;
      return new Promise(() => {});
    }
    const [w, h] = [this.W, this.H]; // size at the moment the screenshot is TAKEN
    if (this.shotDelayMs) await sleep(this.shotDelayMs);
    return { W: w, H: h, rgb: new Uint8Array(w * h * 3).fill(255) };
  }
  async navigate() {
    return { ok: true };
  }
  async close() {
    this.emit('close');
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
  const frames = [];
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
  const until = async (cond, ms = 3000) => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
      await sleep(10);
    }
  };
  return { fake, live: () => live, server, ws, frames, send, until };
}

async function teardown(t) {
  t.live()?.close();
  t.ws.close();
  await t.server.close();
}

test('a screenshot whose reply is lost does not freeze the session: the capture times out and is retried', async () => {
  // Found with a real Chromium: a CDP Page.captureScreenshot issued while the page reloads / re-navigates to the same URL never
  // returns. LiveSession awaited it forever (`capturing` stayed true), so no later change, click or Small/Full toggle was ever
  // drawn again: the project kept showing the old picture.
  const t = await setup({ captureTimeoutMs: 150 });
  try {
    t.fake.hangShots = 1;
    t.send(`h,1,${W},${H}`);
    await t.until(() => t.frames.length === 1, 3000);
    assert.equal(decodeFrame(t.frames[0].payload).W, W);
    assert.ok(t.fake.shots >= 2, 'the lost screenshot was retried');
    // and it keeps working afterwards: a resize is answered at the new size
    t.send('a,1');
    t.send('x,32,24');
    await t.until(() => t.frames.length === 2, 3000);
    assert.equal(decodeFrame(t.frames[1].payload).W, 32);
  } finally {
    await teardown(t);
  }
});

test('Small then Full again while a slow capture of the old picture is in flight: the project ends up at the size it asked for last', async () => {
  // Real-world order of events found by tools/live/latency-stress.mjs (pre-fix server, 8% of double clicks with a slow screenshot):
  //  1. a capture of the 64x48 page is in flight (slow host),
  //  2. `x,32,24` (Small): the viewport is resized, the old-size screenshot then comes back and was ADOPTED (W := 64),
  //  3. `x,64,48` (Full again) looked like an echo of the size we "have" and was ignored, so the viewport stayed 32x24,
  //  4. the next screenshot was 32x24, was adopted too: the project asked for Full and got the Small picture, for good.
  const t = await setup();
  try {
    t.fake.shotDelayMs = 300;
    t.send(`h,1,${W},${H}`);
    await t.until(() => t.frames.length === 1, 3000);
    let acked = 0;
    const ackTimer = setInterval(() => {
      const last = t.frames.at(-1);
      if (last && last.seq > acked) t.send(`a,${(acked = last.seq)}`);
    }, 20);
    try {
      await sleep(400);
      t.fake.emit('dirty'); // a capture of the 64x48 picture starts (takes 300 ms)...
      await sleep(80);
      t.send('x,32,24'); // ...the user clicks Small, the resize completes while it runs...
      await sleep(330); // ...the old-size screenshot comes back...
      t.send('x,64,48'); // ...and the user clicks Full again
      await sleep(1500);
    } finally {
      clearInterval(ackTimer);
    }
    const sizes = t.frames.map((f) => decodeFrame(f.payload).W);
    assert.equal(sizes.at(-1), 64, `the last frame must be at the size asked for last (Full = 64), got ${sizes}`);
    assert.equal(t.live().W, 64);
    assert.equal(t.fake.W, 64, 'the viewport must be Full as well');
  } finally {
    await teardown(t);
  }
});
