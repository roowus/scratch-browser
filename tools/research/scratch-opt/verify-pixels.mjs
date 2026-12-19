#!/usr/bin/env node
// Do two project builds draw identical pixels? Sends the same real page (HN screenshot, first 450 rows, rest white) to each and compares the stage.
// usage: node verify-pixels.mjs a.sb3 b.sb3
import fs from 'node:fs';
import { FakeServer, launchBrowser, openPlayer, readStage, sleep, diffStats } from '../../e2e/harness.mjs';
import { loadRgb, W, H } from './formats.mjs';
const [A, B] = process.argv.slice(2);
const shot = await loadRgb('/tmp/research-scratch-opt/pages/hn.png');
const scene = Buffer.alloc(W * H * 3, 255);
Buffer.from(shot.buffer, shot.byteOffset, 450 * W * 3).copy(scene);
const browser = await launchBrowser();
const stages = [];
for (const f of [A, B]) {
  const server = new FakeServer({ sceneFn: () => scene });
  await server.start();
  const p = await openPlayer(browser, fs.readFileSync(f), server.port);
  await server.waitFor(() => server.acked >= 1, 120000, 'first frame ack');
  await sleep(4000);
  stages.push((await readStage(p.canvas)).data);
  console.error(f, 'frames', server.sentFrames.length, 'errors', p.errors.length);
  await p.context.close();
  await server.stop();
}
await browser.close();
console.log(diffStats(stages[0], stages[1]));
let ne = 0;
for (let i = 0; i < stages[0].length; i++) if (stages[0][i] !== stages[1][i]) ne++;
console.log('differing bytes', ne, 'of', stages[0].length);
