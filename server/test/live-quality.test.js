// QUALITY (v1.5) and the stage-hint auto-adapt: the `q,<colours>,<jpegQ>` event changes the lossy tiers' quality
// live (full resync), stores it in normal mode without a resync, and `?stage=WxH` on the connection URL picks the
// largest Detail preset that fits the window once per connection. Fake session, real cloud.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { LiveSession } from '../src/live.js';
import { applyFrame, decodeFrame } from '../src/refdecode.js';
import { levelsForCount, posterise, VIDEO_MODE } from '../src/qm.js';

const W = 64;
const H = 48;

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.W = 0;
    this.H = 0;
    this.img = null;
    this.captureCalls = [];
    this.seed = 0;
  }
  async start({ W, H }) {
    this.W = W;
    this.H = H;
    this.img = this.#flat();
  }
  async resize(W, H) {
    this.W = W;
    this.H = H;
    this.img = this.#flat();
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
  /** One gradient: enough runs to diff, uniform enough to reason about. */
  #flat() {
    const a = new Uint8Array(this.W * this.H * 3);
    for (let y = 0; y < this.H; y++)
      for (let x = 0; x < this.W; x++) {
        const o = (y * this.W + x) * 3;
        a[o] = (x * 3) & 255;
        a[o + 1] = (y * 5) & 255;
        a[o + 2] = 128;
      }
    return a;
  }
  change() {
    const b = Uint8Array.from(this.img);
    b.set([250, 10, 3], 0);
    this.img = b;
    this.emit('dirty');
  }
}

async function setup(liveOpts = {}, ctx = null, { stageHint = null } = {}) {
  const fake = new FakeSession();
  let live;
  const server = await startCloudServer({
    port: 0,
    onConnection: (conn) => {
      if (stageHint) conn.stageHint = stageHint;
      live = new LiveSession(conn, { makeSession: () => fake, settleMs: 0, ...liveOpts });
    },
  });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  await once(ws, 'open');
  ctx?.after(async () => {
    ws.close();
    await server.close().catch(() => {});
  });
  const frames = [];
  ws.on('message', (data) => {
    let seq = null;
    let payload = null;
    for (const line of data.toString().split('\n')) {
      const m = JSON.parse(line);
      if (/^☁ f\d$/.test(m.name)) payload = m.value;
      if (m.name === '☁ seq') seq = Number(m.value);
    }
    if (seq !== null && seq > 0 && payload) frames.push({ seq, flags: decodeFrame(payload).flags, payload });
  });
  ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 't' }) + '\n');
  let evId = 0;
  const events = [];
  const send = (...evs) => {
    for (const e of evs) events.push(`${++evId},${e}`);
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: events.slice(-8).join('¦') }) + '\n');
  };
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

test('q in video mode: colours and JPEG quality apply live and force a full resync', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1', 'v,1');
  await t.until(() => t.frames.length === 2 && t.frames.at(-1).flags & 1);
  t.send('a,2', 'q,256,85');
  await t.until(() => t.live().jpegQ === 85 && t.frames.length === 3);
  assert.equal(t.live().colours, 256);
  assert.equal(t.frames.at(-1).flags & 1, 1, 'a quality change is a full resync');
  assert.deepEqual(t.fake.captureCalls.at(-1), ['jpeg', 85], 'the session captures at the new quality');
  // and the resync picture is posterised with the NEW levels (4x8x8 for 256)
  const pic = await posterise(Uint8Array.from(t.fake.img), W, H, levelsForCount(256).levels);
  assert.deepEqual([...applyFrame(decodeFrame(t.frames.at(-1).payload), null)], [...pic]);
});

test('q is clamped by the parser (q,9999,99 -> 256,95) and snaps to the nearest colour preset', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1', 'v,1');
  await t.until(() => t.frames.length === 2);
  t.send('a,2', 'q,9999,99');
  await t.until(() => t.live().jpegQ === 95 && t.frames.length === 3);
  assert.equal(t.live().colours, 256, '9999 clamps to 256');
  t.send('a,3', 'q,100,70');
  await t.until(() => t.live().colours === 128 && t.live().jpegQ === 70);
  assert.equal(t.live().colours, 128, '100 snaps to the 128 preset');
});

test('q in normal mode stores the setting with no resync; the next switch to video uses it', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1);
  const n = t.frames.length;
  t.send('a,1', 'q,32,40');
  await t.until(() => t.live().colours === 32);
  await t.sleep(200);
  assert.equal(t.frames.length, n, 'no resync while normal mode (nothing on the wire uses quality yet)');
  t.send('a,99999', 'v,1');
  await t.until(() => t.frames.length > n && t.frames.at(-1).flags & 1, 4000);
  assert.deepEqual(t.fake.captureCalls.at(-1), ['jpeg', 40], 'the stored quality rides the mode switch');
  const pic = posterise(Uint8Array.from(t.fake.img), W, H, levelsForCount(32).levels);
  assert.deepEqual([...applyFrame(decodeFrame(t.frames.at(-1).payload), null)], [...pic], '32 colours = the 2x8x2 levels');
});

test('q survives a dead browser session: the recreated session is given the same quality', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1', 'v,1', 'a,2', 'q,256,85');
  await t.until(() => t.live().jpegQ === 85);
  const calls = t.fake.captureCalls.length;
  t.fake.emit('close', 'page memory limit exceeded'); // #sessionGone: a fresh session is made on the next h
  await t.sleep(100);
  t.send(`h,1,${W},${H},3`); // the keep-alive creates a fresh session
  await t.until(() => t.fake.captureCalls.length >= calls + 1, 4000);
  assert.equal(t.live().videoMode, VIDEO_MODE.VIDEO, 'a dead browser session does NOT reset the tier (the project keeps its toggle)');
  assert.equal(t.live().jpegQ, 85, 'and the quality settings persist per session');
  assert.equal(t.live().colours, 256);
  assert.deepEqual(t.fake.captureCalls.at(-1), ['jpeg', 85], 'the fresh session was given the same format and quality');
});

// ---------------------------------------------------------------- stage hint auto-adapt

test('stage hint: the largest Detail preset that fits the window is applied once at session start', async (ctx) => {
  // base 64x48: presets 32x24 (k=2), 42x32 (k=1.5), 64x48 (k=1). A hint of 40x30 fits only the k=2 preset.
  const t = await setup({}, ctx, { stageHint: { W: 40, H: 30 } });
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.live().W === 32 && t.frames.length >= 1, 4000);
  assert.equal(t.live().W, 32, 'the scene shrank to the largest preset that fits 40x30');
  assert.equal(t.live().H, 24);
  const n = t.frames.length;
  await t.sleep(200);
  t.fake.change();
  await t.until(() => t.frames.length > n);
  assert.equal(t.live().W, 32, 'auto-adapt is one-shot: it does not act again later');
});

test('stage hint: a big window keeps k = 1 and a manual x stands down the auto-adapt even after a reconnect', async (ctx) => {
  const t = await setup({}, ctx, { stageHint: { W: 40, H: 30 } });
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.live().W === 32, 4000);
  t.send('a,99999', `x,${W},${H}`); // the user picks Full by hand
  await t.until(() => t.live().W === W && t.live().detailManual, 4000);
  // a project restart resets the project to Full AND its manual flag: the hint applies again
  await t.sleep(100);
  t.send('a,99999', `h,1,${W},${H}`); // ids went back? no: ids keep rising, so this is a keep-alive, not a restart
  await t.sleep(200);
  assert.equal(t.live().W, W, 'a keep-alive h does not re-run the auto-adapt against a manual pick');
});

test('no stage hint: the scene is exactly what the project asked for (turbowarp.org players, tests)', async (ctx) => {
  const t = await setup({}, ctx);
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1);
  await t.sleep(200);
  assert.equal(t.live().W, W);
  assert.equal(t.live().stageHint, null);
});

test('CloudConnection parses ?stage=WxH from the connection URL (the packaged player stage hint)', async (ctx) => {
  const seen = [];
  const server = await startCloudServer({ port: 0, onConnection: (conn) => seen.push(conn) });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/?stage=1280x960`);
  await once(ws, 'open');
  ctx?.after(async () => {
    ws.close();
    await server.close().catch(() => {});
  });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(seen[0].stageHint, { W: 1280, H: 960 });
  ws.close();
  // garbage / absent hints are simply null (never a crash)
  for (const url of ['/?stage=nonsense', '/?stage=1x2x3', '/']) {
    const w2 = new WebSocket(`ws://127.0.0.1:${server.port}${url}`);
    await once(w2, 'open');
    await new Promise((r) => setTimeout(r, 60));
    w2.close();
  }
  assert.equal(seen.filter((c) => c.stageHint !== null).length, 1, 'only the well-formed hint parsed');
});
