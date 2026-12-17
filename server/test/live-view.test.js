// LiveSession: events d / m / u / z, the scene-size meaning of x, resolution and zoom changes as full frames, and the races around
// them (docs/view-model.md "rapid switching", docs/view-integration.md). Fake session, real cloud server and WebSocket.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { LiveSession } from '../src/live.js';
import { applyFrame, decodeFrame } from '../src/refdecode.js';

const W = 64;
const H = 48;
const colourOf = (zoom) => (zoom === 1 ? [255, 255, 255] : [Math.round(zoom * 100) % 256, 128, 200]);

/** Stand-in for BrowserSession with the view model: the picture's colour says which zoom it shows. */
class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.W = 0;
    this.H = 0;
    this.zoom = 1;
    this.base = null;
    this.calls = [];
    this.shotDelay = 0;
    this.staleSized = 0; // the next N screenshots after a view change are still the old SIZE
    this.mouseDelay = 0;
    this.navDelay = 0;
    this.oldSize = null;
  }
  fill() {
    this.img = new Uint8Array(this.W * this.H * 3);
    for (let i = 0; i < this.W * this.H; i++) this.img.set(colourOf(this.zoom), i * 3);
  }
  async start({ W, H }) {
    this.W = W;
    this.H = H;
    this.base = { W, H };
    this.fill();
  }
  async setView({ W, H, base, zoom }) {
    this.calls.push(['setView', W, H, base?.W, base?.H, zoom]);
    this.oldSize = this.staleSized ? { W: this.W, H: this.H, left: this.staleSized } : null;
    this.W = W;
    this.H = H;
    if (base) this.base = base;
    if (zoom !== undefined) this.zoom = zoom;
    await new Promise((r) => setTimeout(r, 5));
    this.fill();
    return {};
  }
  async screenshot() {
    const snap = { W: this.W, H: this.H, rgb: Uint8Array.from(this.img) }; // the picture at the moment the screenshot is TAKEN
    if (this.oldSize?.left > 0) {
      this.oldSize.left--;
      const o = this.oldSize;
      return { W: o.W, H: o.H, rgb: new Uint8Array(o.W * o.H * 3).fill(255) };
    }
    if (this.shotDelay) await new Promise((r) => setTimeout(r, this.shotDelay));
    return snap;
  }
  async navigate(t) {
    this.calls.push(['navigate-start', t, Date.now()]);
    await new Promise((r) => setTimeout(r, this.navDelay));
    this.calls.push(['navigate', t, Date.now()]);
    return { ok: true };
  }
  async mouseDown(x, y) { await this.#m('down', x, y); }
  async mouseMove(x, y) { await this.#m('move', x, y); }
  async mouseUp(x, y) { await this.#m('up', x, y); }
  async #m(kind, x, y) {
    this.calls.push([kind, x, y, Date.now()]);
    if (this.mouseDelay) await new Promise((r) => setTimeout(r, this.mouseDelay));
  }
  async keyDown(k) { this.calls.push(['keyDown', k, Date.now()]); }
  async keyUp(k) { this.calls.push(['keyUp', k, Date.now()]); }
  async click(x, y) { this.calls.push(['click', x, y]); }
  async scroll(x, y, dy) { this.calls.push(['scroll', x, y, dy]); }
  async close() { this.emit('close'); }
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
  const frames = []; // decoded {seq, W, H, flags, payload}
  const slots = {};
  const seqs = []; // every seq value written to the project, including the 0 that announces a restart
  let evId = 0;
  const events = [];
  const kevents = []; // the project's second upstream variable carries ONLY kd / ku (v1.3), ids from the same sequence
  let autoAck = false;
  const send = (...evs) => {
    for (const e of evs) events.push(`${++evId},${e}`);
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: events.slice(-8).join('¦') }) + '\n');
  };
  const sendk = (...evs) => {
    for (const e of evs) kevents.push(`${++evId},${e}`);
    ws.send(JSON.stringify({ method: 'set', name: '☁ evk', value: kevents.slice(-8).join('¦') }) + '\n');
  };
  const rewritek = () => ws.send(JSON.stringify({ method: 'set', name: '☁ evk', value: kevents.slice(-8).join('¦') }) + '\n'); // the SAME snapshot again
  ws.on('message', (data) => {
    let seq = null;
    const upd = {};
    for (const line of data.toString().split('\n')) {
      const m = JSON.parse(line);
      if (/^☁ f\d$/.test(m.name)) upd[m.name] = m.value;
      if (m.name === '☁ seq') seq = Number(m.value);
    }
    if (seq !== null) seqs.push(seq);
    if (seq !== null && seq > 0) {
      const payload = Object.values(upd)[0];
      const f = decodeFrame(payload);
      frames.push({ seq, W: f.W, H: f.H, flags: f.flags, payload });
      if (autoAck) send(`a,${seq}`);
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
  return {
    fake, live: () => live, server, ws, frames, seqs, send, sendk, rewritek, sleep, until, slots,
    autoAck: (v = true) => { autoAck = v; },
    // green flag: the project counts ids from 1 again and BOTH rolling lists are emptied (onflag deletes evq and evk_q)
    resetIds: () => { evId = 0; events.length = 0; kevents.length = 0; },
  };
}

async function teardown(t) {
  t.ws.close();
  await t.server.close();
}

/** A model project: applies every frame in order (clear on flags bit0) and returns what is on its screen. */
function screenOf(frames) {
  let screen = null;
  for (const f of frames) screen = applyFrame(decodeFrame(f.payload), f.flags & 1 ? null : screen);
  return screen;
}

test('z changes the zoom: the session gets setView with base / zoom, the answer is a full frame at the SAME size', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1', 'z,150');
  await t.until(() => t.frames.length === 2);
  assert.deepEqual(t.fake.calls.find((c) => c[0] === 'setView'), ['setView', W, H, W, H, 1.5]);
  const f = t.frames[1];
  assert.deepEqual([f.W, f.H, f.flags & 1], [W, H, 1]);
  assert.deepEqual(applyFrame(decodeFrame(f.payload), null), (() => { const a = new Uint8Array(W * H * 3); for (let i = 0; i < W * H; i++) a.set(colourOf(1.5), i * 3); return a; })());
  // a second z with the same percent is not a change: no setView, no frame
  t.send('a,2', 'z,150');
  await t.sleep(300);
  assert.equal(t.fake.calls.filter((c) => c[0] === 'setView').length, 1);
  assert.equal(t.frames.length, 2);
  await teardown(t);
});

test('x,W,H is the scene size: the base stays the size of the hello and the zoom is kept', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1', 'z,200');
  await t.until(() => t.frames.length === 2);
  t.send('a,2', 'x,32,24');
  await t.until(() => t.frames.length === 3);
  assert.deepEqual(t.fake.calls.filter((c) => c[0] === 'setView')[1], ['setView', 32, 24, W, H, 2]);
  assert.deepEqual([t.frames[2].W, t.frames[2].H, t.frames[2].flags & 1], [32, 24, 1]);
  t.send('a,3', 'x,64,48');
  await t.until(() => t.frames.length === 4);
  assert.deepEqual(t.fake.calls.filter((c) => c[0] === 'setView')[2], ['setView', W, H, W, H, 2]);
  await teardown(t);
});

test('h resets the zoom to 100 and defines the base; a project restart at the same size still re-applies the view', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1', 'z,300');
  await t.until(() => t.frames.length === 2);
  t.send('a,2');
  await t.sleep(50);
  t.resetIds(); // green flag: the project restarts at Full and its hello carries zoom 100
  t.send(`h,1,${W},${H},1,100`);
  await t.until(() => t.frames.length === 3);
  const last = t.fake.calls.filter((c) => c[0] === 'setView').pop();
  assert.deepEqual(last, ['setView', W, H, W, H, 1], 'zoom back to 100 via the hello');
  assert.deepEqual([t.frames[2].seq, t.frames[2].flags & 1], [1, 1]);
  assert.deepEqual(applyFrame(decodeFrame(t.frames[2].payload), null), (() => { const a = new Uint8Array(W * H * 3).fill(255); return a; })());
  await teardown(t);
});

test('a screenshot of the OLD zoom with the very same size, still in flight when the zoom changes, is never sent', async () => {
  const t = await setup();
  t.autoAck();
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  await t.sleep(100);
  t.fake.shotDelay = 300;
  t.fake.emit('dirty'); // capture of the zoom-100 picture starts (and takes 300 ms)
  await t.sleep(100);
  t.send('z,150'); // the zoom changes while it is in flight; the size stays W x H so no size check can catch it
  await t.sleep(900);
  const fulls = t.frames.filter((f) => f.flags & 1);
  assert.equal(fulls.length, 2, 'the first picture and exactly one full frame for the zoom change');
  assert.deepEqual([...applyFrame(decodeFrame(fulls[1].payload), null).slice(0, 3)], colourOf(1.5), 'the full frame already shows the new zoom (not the stale capture)');
  const lastFull = fulls.pop();
  assert.ok(lastFull && t.frames.indexOf(lastFull) >= 1, 'a full frame followed the zoom change');
  // what the project shows at the end is the zoom-150 picture, and the stale zoom-100 picture never overwrote it
  const screen = screenOf(t.frames);
  assert.deepEqual([...screen.slice(0, 3)], colourOf(1.5));
  const after = t.frames.slice(t.frames.indexOf(lastFull) + 1);
  for (const f of after) assert.equal(f.flags & 1, 0, 'no further picture after the final one (nothing changed)');
  assert.deepEqual(screen, t.fake.img);
  await teardown(t);
});

test('stale screenshots of the old size after a resolution change are discarded; the new size follows (with zoom active)', async () => {
  const t = await setup();
  t.fake.staleSized = 3;
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1', 'z,125');
  await t.until(() => t.frames.length === 2);
  t.send('a,2', 'x,32,24');
  await t.until(() => t.frames.length === 3, 5000);
  assert.deepEqual([t.frames[2].W, t.frames[2].H, t.frames[2].flags & 1], [32, 24, 1]);
  await t.sleep(400);
  for (const f of t.frames.slice(2)) assert.equal(f.W, 32, 'no frame of the old size after the switch');
  assert.deepEqual(screenOf(t.frames), t.fake.img);
  await teardown(t);
});

test('rapid switching: 40 quick resolution and zoom toggles never leave a wrong-size or wrong-zoom picture on the project', async () => {
  const t = await setup();
  t.autoAck();
  t.fake.staleSized = 2;
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length >= 1);
  for (let i = 0; i < 40; i++) {
    if (i % 2) t.send(i % 4 === 1 ? 'x,32,24' : 'x,64,48');
    else t.send(`z,${[100, 150, 50, 200][(i / 2) % 4]}`);
    if (i % 5 === 0) await t.sleep(20);
  }
  // last events: i = 38 -> z,50 ... i = 39 -> x,64,48 (i%4==3)
  await t.sleep(800);
  const sizes = new Set(t.frames.map((f) => `${f.W}x${f.H}`));
  assert.ok([...sizes].every((s) => s === '64x48' || s === '32x24'), [...sizes].join(','));
  const live = t.live();
  assert.deepEqual([live.W, live.H], [t.fake.W, t.fake.H]);
  const last = t.frames[t.frames.length - 1];
  assert.deepEqual([last.W, last.H], [t.fake.W, t.fake.H]);
  const screen = screenOf(t.frames);
  assert.deepEqual(screen, t.fake.img, 'the project ends with the final view');
  assert.equal(live.inFlight, 0);
  await teardown(t);
});

test('d / m / u reach the session in order with their coordinates; c still clicks', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  t.send('d,10,11', 'm,12,13');
  t.send('u,14,15');
  await t.until(() => t.fake.calls.some((c) => c[0] === 'up'));
  assert.deepEqual(t.fake.calls.filter((c) => ['down', 'move', 'up'].includes(c[0])).map((c) => c.slice(0, 3)), [['down', 10, 11], ['move', 12, 13], ['up', 14, 15]]);
  t.send('c,3,4'); // legacy click (its own ordered chain, like s / k / t)
  await t.until(() => t.fake.calls.some((c) => c[0] === 'click'));
  assert.deepEqual(t.fake.calls.find((c) => c[0] === 'click'), ['click', 3, 4]);
  await teardown(t);
});

test('mouse events do not wait behind a slow navigation, and a backlog of moves is coalesced to the newest position', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  t.fake.navDelay = 600;
  t.fake.mouseDelay = 60;
  t.send('n,example.com');
  await t.sleep(30);
  const t0 = Date.now();
  t.send('d,1,1');
  for (let i = 0; i < 12; i++) t.send(`m,${i + 2},5`);
  t.send('u,20,5');
  await t.until(() => t.fake.calls.some((c) => c[0] === 'up'));
  assert.ok(Date.now() - t0 < 500, 'the drag was not queued behind the navigation');
  assert.ok(!t.fake.calls.some((c) => c[0] === 'navigate'), 'navigation still running');
  const kinds = t.fake.calls.filter((c) => ['down', 'move', 'up'].includes(c[0]));
  assert.equal(kinds[0][0], 'down');
  assert.equal(kinds[kinds.length - 1][0], 'up');
  assert.ok(kinds.length < 12, `moves were coalesced (${kinds.length} calls)`);
  const moves = kinds.filter((c) => c[0] === 'move');
  assert.equal(moves[moves.length - 1][1], 13, 'the newest move is never dropped');
  for (let i = 1; i < moves.length; i++) assert.ok(moves[i][1] > moves[i - 1][1], 'moves stay in order');
  await teardown(t);
});

test('kd / ku reach the session in order, mixed with the mouse events, and never wait behind a navigation', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  t.fake.navDelay = 600;
  t.send('n,example.com');
  await t.sleep(30);
  const t0 = Date.now();
  t.sendk('kd,left arrow', 'kd,space'); // two keys down at once, like a game
  t.send('d,1,1');
  t.sendk('ku,left arrow');
  t.send('u,2,2');
  await t.until(() => t.fake.calls.some((c) => c[0] === 'keyUp'));
  assert.ok(Date.now() - t0 < 500, 'the keys were not queued behind the navigation');
  assert.ok(!t.fake.calls.some((c) => c[0] === 'navigate'), 'navigation still running');
  await t.until(() => t.fake.calls.some((c) => c[0] === 'up'));
  const kinds = t.fake.calls.filter((c) => ['keyDown', 'keyUp', 'down', 'up'].includes(c[0])).map((c) => c[0]);
  assert.deepEqual(kinds, ['keyDown', 'keyDown', 'down', 'keyUp', 'up'], 'keys and mouse stay in order within themselves');
  const keys = t.fake.calls.filter((c) => c[0] === 'keyDown' || c[0] === 'keyUp').map((c) => `${c[0]} ${c[1]}`);
  assert.deepEqual(keys, ['keyDown left arrow', 'keyDown space', 'keyUp left arrow']);
  await teardown(t);
});

test('kd / ku arrive from the evk variable; a stale evk snapshot (no new key events) is not a restart and dedupes', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  t.sendk('kd,a');
  await t.until(() => t.fake.calls.some((c) => c[0] === 'keyDown'));
  assert.deepEqual(t.fake.calls.find((c) => c[0] === 'keyDown').slice(0, 2), ['keyDown', 'a']);
  // more `ev` traffic raises the global highest id far above evk's newest; a repeated evk snapshot then carries only
  // old ids, which must be read as "no news" (dedupe), never as "the ids went back to 1" (a project restart)
  t.send('a,1', 'b', 'f', 'r', 'k,x', 't,hello', 'n,example.com', 'z,150');
  await t.sleep(150);
  t.sendk('ku,a'); // evk's own newest id is now well below ev's
  await t.until(() => t.fake.calls.some((c) => c[0] === 'keyUp'));
  assert.deepEqual(t.fake.calls.find((c) => c[0] === 'keyUp').slice(0, 2), ['keyUp', 'a']);
  await t.sleep(200);
  t.rewritek(); // the same snapshot again: deduped, no second keyUp
  await t.sleep(250);
  assert.equal(t.fake.calls.filter((c) => c[0] === 'keyUp').length, 1);
  await teardown(t);
});

test('a project restart (ids back to 1) is detected; the first write of the new run goes through on both variables', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  t.sendk('kd,q'); // some key traffic on evk first
  await t.until(() => t.fake.calls.some((c) => c[0] === 'keyDown'));
  t.send('a,1', 'b', 'f');
  await t.sleep(100);
  t.resetIds(); // green flag again: ids count from 1, the hello comes first (like the real project)
  t.send(`h,1,${W},${H},1,100`); // the restart hello: zoom 100, must be treated as a restart (full frame, seq restart)
  await t.until(() => t.frames.filter((f) => f.flags & 1).length === 2, 6000);
  t.sendk('kd,a'); // the first key event of the new run, id 2 now: must arrive exactly once
  await t.until(() => t.fake.calls.filter((c) => c[0] === 'keyDown').length === 2);
  await t.sleep(300);
  assert.equal(t.fake.calls.filter((c) => c[0] === 'keyDown' && c[1] === 'a').length, 1, 'no replay of old or duplicate kd');
  await teardown(t);
});

test('a z / x request never waits behind a slow navigation either', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  t.fake.navDelay = 800;
  t.send('n,example.com');
  await t.sleep(30);
  t.send('a,1', 'z,200');
  await t.until(() => t.fake.calls.some((c) => c[0] === 'setView'), 500);
  assert.ok(!t.fake.calls.some((c) => c[0] === 'navigate'));
  await teardown(t);
});

test('the resize echo rule still works with the zoom: an x with the unchanged size is not a second repaint', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},1`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1', 'z,150');
  await t.until(() => t.frames.length === 2);
  t.send('x,64,48,1', 'x,64,48,1'); // the project echoes a resync request while the zoom frame (seq 2 > last 1) is on its way
  await t.sleep(300);
  assert.equal(t.frames.length, 2);
  assert.equal(t.fake.calls.filter((c) => c[0] === 'setView').length, 1);
  await teardown(t);
});

// ------------------------------------------------------------------ keep-alive hello

test('a keep-alive h (same size, continuing ids) on a healthy idle session produces no frame and no view change', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  await t.sleep(100);
  for (let i = 0; i < 3; i++) {
    t.send(`h,1,${W},${H},3`); // every ~10 s in the real project; ids keep growing
    await t.sleep(80);
  }
  await t.sleep(300);
  assert.equal(t.frames.length, 1, 'a static page is not repainted by a keep-alive');
  assert.equal(t.fake.calls.filter((c) => c[0] === 'setView').length, 0);
  assert.deepEqual(t.seqs, [0, 1], 'and the numbering is not restarted');
  // the same while the project is in Small mode and zoomed: the keep-alive carries the Full size
  t.send('z,150');
  await t.until(() => t.frames.length === 2);
  t.send('a,2', 'x,32,24');
  await t.until(() => t.frames.length === 3);
  t.send('a,3');
  const calls = t.fake.calls.length;
  t.send(`h,1,${W},${H},3`);
  await t.sleep(300);
  assert.equal(t.frames.length, 3);
  assert.equal(t.fake.calls.length, calls, 'no setView either: Small and the zoom stay');
  await teardown(t);
});

test('a keep-alive h while frames are still unacked is ignored too', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1);
  t.send(`h,1,${W},${H},3`, `h,1,${W},${H},3`);
  await t.sleep(300);
  assert.equal(t.frames.length, 1);
  await teardown(t);
});

test('a project restart (ids back to 1) is still a restart: seq from 1 again and a full frame, even with a frame unacked', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1);
  t.send('c,1,1', 'c,2,2'); // ids go up; frame 1 is never acked by the old run
  await t.sleep(50);
  t.resetIds();
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 2);
  assert.deepEqual([t.frames[1].seq, t.frames[1].flags & 1], [1, 1]);
  assert.deepEqual(t.seqs.slice(-2), [0, 1], 'announced with seq 0 first');
  await teardown(t);
});

test('when the browser session died but the connection lives, the next keep-alive h recreates it and a full frame flows', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1);
  t.send('a,1');
  await t.sleep(50);
  t.fake.emit('close', 'page crashed'); // the session is gone; the websocket is not closed
  await t.sleep(50);
  assert.equal(t.live().closed, false, 'the connection is kept');
  t.send('c,1,1'); // events without a session are harmless
  t.send(`h,1,${W},${H},3`); // the project's keep-alive (continuing ids)
  await t.until(() => t.frames.length === 2);
  assert.deepEqual([t.frames[1].seq, t.frames[1].flags & 1, t.frames[1].W], [1, 1, W]);
  assert.deepEqual(t.seqs.slice(-2), [0, 1]);
  t.send('a,1');
  await t.sleep(300);
  assert.equal(t.frames.length, 2, 'and it settles: later keep-alives do nothing');
  t.send(`h,1,${W},${H},3`);
  await t.sleep(200);
  assert.equal(t.frames.length, 2);
  await teardown(t);
});

test('a policy close (idle timeout) ends the connection; it is not recovered', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},3`);
  await t.until(() => t.frames.length === 1);
  t.fake.emit('close', 'idle timeout');
  await t.until(() => t.live().closed);
  await teardown(t);
});

test('a hello carrying the zoom restores it; a repeat hello does not repaint', async () => {
  const t = await setup();
  t.send(`h,1,${W},${H},1,250`);
  await t.until(() => t.frames.length === 1);
  const last = t.fake.calls.filter((c) => c[0] === 'setView').pop();
  assert.equal(last[5], 2.5, 'the session starts at the zoom the hello carried');
  const n = t.frames.length;
  t.send('a,1');
  await t.sleep(300);
  assert.equal(t.frames.length, n, 'a repeat h on a healthy idle session repaints nothing');
  assert.equal(t.live().zoom, 250, 'and keeps the zoom');
  await teardown(t);
});
