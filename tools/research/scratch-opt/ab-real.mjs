#!/usr/bin/env node
// A/B of two REAL project builds on the same frame, GL draw calls turned into no-ops (so the time is VM + pen JS only,
// which is what a fast GPU would leave): time measured INSIDE the page, frame message received -> ack written. Rounds interleave the builds.
// usage: node ab-real.mjs a.sb3 b.sb3 [--rounds 4] [--frames 6] [--rows 450]
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { FakeServer } from '../../e2e/harness.mjs';
import { launchBrowser, openPlayer, readWsLog, sleep } from '../../perf/lib.mjs';
import { loadRgb, W, H, runsFor } from './formats.mjs';
const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { rounds: { type: 'string', default: '4' }, frames: { type: 'string', default: '6' }, rows: { type: 'string', default: '450' }, gl: { type: 'boolean' } } });
const NOGL = `for (const C of [WebGL2RenderingContext, WebGLRenderingContext]) for (const f of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) if (C.prototype[f]) C.prototype[f] = function () {};`;
const shot = await loadRgb('/tmp/research-scratch-opt/pages/hn.png');
const scene = Buffer.alloc(W * H * 3, 255);
Buffer.from(shot.buffer, shot.byteOffset, +o.rows * W * 3).copy(scene);
const nRuns = runsFor(null, new Uint8Array(scene)).length;
console.error('frame runs', nRuns);
const browser = await launchBrowser();
const res = Object.fromEntries(positionals.map((p) => [p, []]));
for (let r = 0; r < +o.rounds; r++) {
  for (const f of positionals) {
    const server = new FakeServer({ sceneFn: () => scene });
    await server.start();
    const p = await openPlayer(browser, fs.readFileSync(f), server.port, { extraInit: o.gl ? '' : NOGL });
    await server.waitFor(() => server.acked >= 1, 120000, 'first frame');
    await sleep(1500);
    const ts = [];
    for (let k = 0; k < +o.frames; k++) {
      await readWsLog(p.page);
      const sq = await server.sendRaster(scene, { W, H, clear: true });
      await sleep(200);
      const log = await readWsLog(p.page);
      const rcv = log.find((m) => m.d === 'i' && m.seq === sq);
      const out = log.find((m) => m.d === 'o' && m.ack >= sq);
      if (rcv && out) ts.push(out.t - rcv.t); // page-side: frame message received -> ack written (decode + draw as far as it runs on the main thread)
      await sleep(300);
    }
    res[f].push(...ts.slice(1));
    await p.context.close();
    await server.stop();
  }
}
await browser.close();
const q = (a, f) => [...a].sort((x, y) => x - y)[Math.floor(a.length * f)];
console.table(Object.entries(res).map(([f, a]) => ({ build: f.split('/').pop(), n: a.length, 'min ms': +q(a, 0).toFixed(0), 'p25 ms': +q(a, 0.25).toFixed(0), 'median ms': +q(a, 0.5).toFixed(0), 'p25 us/run': +((q(a, 0.25) * 1000) / nRuns).toFixed(2) })));
