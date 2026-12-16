#!/usr/bin/env node
// Do many `when key pressed` hats cost anything? (a) idle: iterations/s of a polling loop with 0/100/400 hats,
// (b) per key press: time in vm.postIOData('keyboard', ...) for a key that matches no hat (pure scan) and one that matches.
// usage: node run-hats.mjs   (needs /tmp/research-scratch-opt/hats{0,100,400}.sb3 from gen-micro.mjs <dir> <out> <N>)
import fs from 'node:fs';
import { startCloudServer } from '../../../server/src/cloud.js';
import { launchBrowser, openPlayer, sleep } from './player.mjs';
const rounds = +(process.argv[2] ?? 3);
const out = [];
const browser = await launchBrowser();
for (let r = 0; r < rounds; r++) {
  for (const n of [0, 100, 400]) {
    let result = null;
    const server = await startCloudServer({ port: 0, onConnection: (c) => {
      c.on('ready', () => c.send([['☁ rounds', '0'], ['☁ res', ''], ['☁ go', '1']]));
      c.on('set', (nm, v) => { if (nm === '☁ res' && v) result = String(v); });
    } });
    const p = await openPlayer(browser, fs.readFileSync(`/tmp/research-scratch-opt/hats${n}.sb3`), server.port);
    const t0 = Date.now();
    while (!result && Date.now() - t0 < 60000) await sleep(200);
    const idle = +/idle_iters_per_s,(\d+)/.exec(result)[1];
    const k = await p.page.evaluate(() => {
      const press = (key, N) => {
        const t = performance.now();
        for (let i = 0; i < N; i++) { vm.postIOData('keyboard', { key, isDown: true }); vm.postIOData('keyboard', { key, isDown: false }); }
        return ((performance.now() - t) * 1000) / N;
      };
      press('§', 200); press('a', 200); // warm up
      return { nomatch_us: press('§', 3000), match_us: press('a', 3000) };
    });
    out.push({ round: r, hats: n, idle_iters_per_s: idle, ...k });
    await p.context.close();
    await server.close();
  }
}
await browser.close();
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
console.table([0, 100, 400].map((n) => { const x = out.filter((o) => o.hats === n); return { hats: n, idle_iters_per_s: med(x.map((o) => o.idle_iters_per_s)), 'key press, no hat matches (us)': +med(x.map((o) => o.nomatch_us)).toFixed(1), 'key press, 1 hat matches (us, incl. starting its thread)': +med(x.map((o) => o.match_us)).toFixed(1) }; }));
fs.writeFileSync('results/hats.json', JSON.stringify(out, null, 1));
