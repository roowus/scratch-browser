// Offline unit tests for the demo tour (docs/demo-mode.md). No browser needed:
//   node --test tools/demo/demo.test.mjs
// Checks the committed demo-frames.gs against the production encoder, decodes every embedded frame with the
// reference decoder (server/src/refdecode.js) and rasterises it at the demo size, and keeps the built .sb3 and
// the list payloads inside the size budget (the project must stay uploadable to Scratch: < 5 MB).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { decodeFrame, rasterise } from '../../server/src/refdecode.js';
import { buildScenes, encodeDemoFrames, DEMO_W, DEMO_H } from './gen.mjs';
import { buildBrowserProject } from '../e2e/sb3.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GS = path.resolve(HERE, '../../scratch/browser/lib/demo-frames.gs');

/** Pull the string items out of a `list name = [...]` in the generated .gs (items are plain digits / URLs). */
function readList(name) {
  const src = fs.readFileSync(GS, 'utf8');
  const m = new RegExp(`list ${name} = \\[([\\s\\S]*?)\\];`).exec(src);
  assert.ok(m, `list ${name} found in ${GS}`);
  return [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
}

test('the generated frames match a fresh run of the generator (re-run tools/demo/gen.mjs if this fails)', () => {
  const committed = readList('demo_frames');
  const fresh = encodeDemoFrames();
  assert.equal(committed.length, fresh.length, 'frame count');
  fresh.forEach((f, i) => assert.equal(committed[i], f.payload, `frame ${i + 1} (${f.url}) is up to date`));
  const urls = readList('demo_url');
  fresh.forEach((f, i) => assert.equal(urls[i], f.url, `url ${i + 1} matches`));
});

test('every embedded frame parses with the reference decoder and rasterises at the demo size', () => {
  const frames = readList('demo_frames');
  const urls = readList('demo_url');
  assert.ok(frames.length >= 3 && frames.length <= 5, 'a small tour (3-5 frames)');
  assert.equal(frames.length, urls.length, 'one URL per frame');
  let totalDigits = 0;
  frames.forEach((payload, i) => {
    totalDigits += payload.length;
    const frame = decodeFrame(payload); // throws on any malformation
    assert.equal(frame.W, DEMO_W, `frame ${i + 1} width`);
    assert.equal(frame.H, DEMO_H, `frame ${i + 1} height`);
    assert.equal(frame.flags & 1, 1, `frame ${i + 1} carries the clear flag (the player erases first)`);
    assert.ok(frame.rects.length > 500, `frame ${i + 1} really has content (${frame.rects.length} rects)`);
    const img = rasterise(frame.rects, DEMO_W, DEMO_H, null);
    // the scene must look like a page, not noise: several colours, some ink, and mostly background
    const colours = new Set();
    let inked = 0;
    for (let p = 0; p < DEMO_W * DEMO_H; p++) {
      colours.add((img[p * 3] << 16) | (img[p * 3 + 1] << 8) | img[p * 3 + 2]);
      if (img[p * 3] < 200 || img[p * 3 + 1] < 200) inked++;
    }
    assert.ok(colours.size >= 5, `frame ${i + 1} has at least 5 colours (${colours.size})`);
    const inkPct = (100 * inked) / (DEMO_W * DEMO_H);
    assert.ok(inkPct > 2 && inkPct < 70, `frame ${i + 1} ink coverage ${inkPct.toFixed(1)}% (a page, not blank/noise)`);
  });
  assert.ok(totalDigits < 400_000, `payload budget: ${totalDigits} digits < 400k`);
  console.log(`demo frames: ${frames.length}, ${totalDigits} digits total (budget 400k)`);
});

test('the drawn scenes are the ones the generator builds (pixel-exact round trip through the encoder)', () => {
  const scenes = buildScenes();
  const frames = encodeDemoFrames();
  scenes.forEach((s, i) => {
    const frame = decodeFrame(frames[i].payload);
    const img = rasterise(frame.rects, DEMO_W, DEMO_H, null);
    assert.equal(Buffer.compare(img, Buffer.from(s.px)), 0, `scene ${i + 1} (${s.url}) rasterises back exactly`);
  });
});

test('the built .sb3 stays inside the Scratch upload budget with the demo lists on board', async () => {
  const sb3 = await buildBrowserProject({});
  const mb = sb3.length / (1024 * 1024);
  console.log(`built browser.sb3: ${(sb3.length / 1024).toFixed(0)} kB (budget 5 MB)`);
  assert.ok(mb < 5, `sb3 size ${mb.toFixed(2)} MB < 5 MB`);
});
