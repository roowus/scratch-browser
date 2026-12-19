// QUALITY (v1.5) and the scene-size rules: the `q,<colours>,<jpegQ>` event changes the lossy tiers' quality
// live (full resync) and stores it in normal mode without a resync. The scene size NEVER changes by itself:
// a `?stage=WxH` on the connection URL must be ignored (the old stage-hint auto-adapt is gone). Fake session, real cloud.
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

async function setup(liveOpts = {}, ctx = null, { url = '' } = {}) {
  const fake = new FakeSession();
  let live;
  const server = await startCloudServer({
    port: 0,
    onConnection: (conn) => {
      live = new LiveSession(conn, { makeSession: () => fake, settleMs: 0, ...liveOpts });
    },
  });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}${url}`);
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

test('q in normal mode applies live: a lower Colours posterises (with a resync), 256 = full colour', async (ctx) => {
  const t = await setup({ log: (...a) => console.log('[live]', ...a) }, ctx);
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1);
  const n = t.frames.length;
  t.send('a,1', 'q,32,40');
  // the resync is a full (clear) frame; later diffs may follow, so look for ANY full frame after n
  await t.until(() => t.frames.slice(n).some((f) => f.flags & 1), 4000);
  assert.deepEqual(t.live().colours, 32, 'the setting applied');
  // the accumulated picture IS the posterised page
  let pic = null;
  for (const f of t.frames) pic = applyFrame(decodeFrame(f.payload), pic);
  const want = posterise(Uint8Array.from(t.fake.img), W, H, levelsForCount(32).levels);
  assert.deepEqual([...pic], [...want], 'the picture carries 32-colour content in normal mode');
  t.send('a,99999', 'v,1');
  await t.until(() => t.fake.captureCalls.at(-1) && t.fake.captureCalls.at(-1)[0] === 'jpeg', 4000);
  assert.deepEqual(t.fake.captureCalls.at(-1), ['jpeg', 40], 'the quality rides the mode switch too');
  // back to 256: full colour, no transform. Sample the frame count BEFORE the send: the server writes the resync
  // within milliseconds of setting colours, so sampling after would race the frame and never see it.
  const n2 = t.frames.length;
  t.send('a,99999', 'q,256');
  await t.until(() => t.live().colours === 256, 4000);
  await t.until(() => t.frames.slice(n2).some((f) => f.flags & 1), 4000);
  await t.sleep(200);
  pic = null;
  for (const f of t.frames) pic = applyFrame(decodeFrame(f.payload), pic);
  // tolerance: the jpeg-phase frames leave rounding in the ACCUMULATED history, but the final full frame repainted
  // everything at full colour, so the mean error must be tiny
  let sum = 0;
  for (let i = 0; i < pic.length; i++) sum += Math.abs(pic[i] - t.fake.img[i]);
  const mae = sum / pic.length;
  // The dominant check is that the resync fires and repaints at the new quality (MAE far below the posterised
  // picture's ~8-30). The residue is the accumulated jpeg-era rounding of earlier frames in this synthetic history.
  assert.ok(mae < 10, `256 colours restores (nearly) the full picture (MAE ${mae.toFixed(3)})`);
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

// ---------------------------------------------------------------- the scene size is the project's, always

test('a ?stage=WxH connection URL changes nothing: the scene is exactly what the project asked for', async (ctx) => {
  // The old stage-hint auto-adapt shrank the scene to the largest preset that fits the window. Removed: only the
  // project's own `x` events (Detail row, Small|Full switch) may change the scene size.
  const t = await setup({}, ctx, { url: '/?stage=1920x1080' });
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1, 4000);
  await t.sleep(300); // the old auto-adapt fired within this window (and its watchdog re-asked 2 s later)
  t.fake.change();
  await t.until(() => t.frames.length > 1, 4000); // frames keep flowing at the ASKED-for size
  await t.sleep(200);
  assert.equal(t.live().W, W, 'no auto-adapt: the scene stayed at the size the project requested');
  assert.equal(t.live().H, H);
  // bit2 (value 4) is FLAG_SELFCONTAINED now (docs/pipeline.md): full captures carry it. The old adopt flag
  // (bit3, value 8) must never be sent.
  assert.ok(t.frames.every((f) => f.flags <= 7 && !(f.flags & 8)), 'no adopt flag was ever sent');
});
