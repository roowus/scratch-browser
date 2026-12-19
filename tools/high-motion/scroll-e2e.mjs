// Server-side end-to-end scroll: real LiveSession + synthetic session; measures dirty -> last frame
// written, frames/update and payloads, with a hello of K=3 and an auto-acking client.
import { once, EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '/home/lewis/orca/workspaces/scratch-browser/manta-2/server/src/cloud.js';
import { LiveSession } from '/home/lewis/orca/workspaces/scratch-browser/manta-2/server/src/live.js';
import { shiftImage } from '/home/lewis/orca/workspaces/scratch-browser/manta-2/server/src/diff.js';

const W = 960, H = 672;
class FakeSession extends EventEmitter {
  constructor() { super(); this.W = 0; this.H = 0; }
  async start({ W, H }) { this.W = W; this.H = H; this.img = new Uint8Array(W * H * 3); this.textify(); }
  async resize(W, H) { this.W = W; this.H = H; this.img = new Uint8Array(W * H * 3); this.textify(); }
  async screenshot() { await new Promise((r) => setTimeout(r, 40)); return { W: this.W, H: this.H, rgb: Uint8Array.from(this.img) }; } // realistic capture
  async navigate() { return { ok: true }; } async scroll() {} async close() { this.emit('close'); }
  textify() {
    let a = 12345; const rnd = () => (a = (a * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const img = this.img;
    for (let y = 0; y < this.H; y++) { let x = 0; while (x < this.W) { const len = Math.min(this.W - x, 1 + ((rnd() * 3) | 0)); const c = [(rnd() * 256) | 0, (rnd() * 256) | 0, (rnd() * 256) | 0]; for (let k = 0; k < len; k++, x++) img.set(c, (y * this.W + x) * 3); } }
  }
  scrollImage(dy) { this.img = shiftImage(this.img, this.W, this.H, 0, -dy); }
}
const budget = Number(process.argv[2] ?? 1_000_000);
const settle = process.argv[3] === 'settle';
const fake = new FakeSession();
let live;
const server = await startCloudServer({ port: 0, onConnection: (conn) => { live = new LiveSession(conn, { makeSession: () => fake, settleMs: 600, maxPayloadDigits: budget, log: (m) => console.error('[live]', m) }); } });
const ws = new WebSocket('ws://127.0.0.1:' + server.port);
await once(ws, 'open');
const frames = []; // {seq, digits, t}
let evId = 0; const events = [];
ws.on('message', (d) => {
  let p = null, s = null;
  for (const line of d.toString().split('\n')) {
    const m = JSON.parse(line);
    if (/^☁ f\d$/.test(m.name)) p = m.value;
    if (m.name === '☁ seq') s = m.value;
  }
  if (s !== null && Number(s) > 0) frames.push({ seq: Number(s), digits: p.length, t: performance.now() });
});
ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 't' }) + '\n');
const send = (...evs) => { for (const e of evs) events.push(`${++evId},${e}`); ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: events.slice(-8).join('¦') }) + '\n'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
send('h,1,960,672,3');
for (let i = 0; i < 300 && frames.length < 1; i++) await sleep(20);
send('a,' + frames[frames.length - 1].seq);
await sleep(300); send('a,' + frames[frames.length - 1].seq);
await sleep(400); // let the settle pass run
await sleep(700); send('a,' + frames[frames.length - 1].seq);
const before = frames.length;
const t0 = performance.now();
fake.scrollImage(100);
fake.emit('dirty');
// auto-ack like the project (fast player): ack everything written
let last = 0;
for (let i = 0; i < 4000; i++) {
  await sleep(5);
  if (frames.length !== last) { last = frames.length; send('a,' + frames[last - 1].seq); }
  const idle = performance.now() - t0;
  const done = settle ? idle > 3500 : (idle > 500 && !live.queue.length && !live.inFlight && !live.capturing);
  if (done) break;
}
const t1 = performance.now();
const upd = frames.slice(before);
const sum = (f) => upd.filter(f).reduce((n, x) => n + x.digits, 0);
const diffF = upd.filter((x) => x.t - t0 < 2500 || true);
console.log(`budget=${budget} settle=${settle}: ${upd.length} frames, ${upd.reduce((n, x) => n + x.digits, 0)} digits, dirty -> last frame ${t1 - t0 | 0} ms (incl. settle wait), max digits/frame=${Math.max(0, ...upd.map((x) => x.digits))}`);
await ws.close(); await server.close(); process.exit(0);
