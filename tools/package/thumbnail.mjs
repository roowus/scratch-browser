// Inject a "cover screen" sprite into an .sb3: a frontmost sprite showing a thumbnail PNG
// before the green flag is pressed, hidden while the project runs.
//
// Mechanism: a "thumb" sprite (LAST in targets = frontmost) at x=0 y=0 whose costume is the PNG
// at bitmapResolution 1, serialized with size 200 and NO ghost effect -- so it is visible as
// soon as the project loads (serialized state is what shows BEFORE the flag). Its green-flag
// script sets the GHOST effect to 100 FIRST, then size to 200, so the running project never
// shows it (setting ghost before size means even the one-frame first step is already transparent;
// the size is 200 anyway from the serialized state, so nothing moves on the flag either).
// 640x360 at size 200 = 1280x720, covering the default 960x720 stage. ghost-100 sprites do not
// eat clicks: scratch-render picking samples the texture alpha and ignores fully transparent
// pixels (verified by the e2e stage/bar click tests).
//
// Exports injectThumbnail(sb3, pngPath, opts) -- also used by /tmp/probe/bake.cjs and
// /tmp/probe/bake-scratch.cjs (the bare-sb3 deliverables), which dynamic-import this file so
// the implementation lives only here.

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const JSZip = require('@turbowarp/jszip');

const THUMB_SPRITE_NAME = 'thumb';
const THUMB_COSTUME_NAME = 'thumbnail';

// goboscript's project.json has trailing commas; parse it like TurboWarp's loader does.
function parseLenient(text) {
  // eslint-disable-next-line no-new-func -- intentional: project.json may contain JS-style trailing commas
  return new Function(`return (${text})`)();
}

/** PNG IHDR: width/height are big-endian uint32 at bytes 16 and 20. */
function pngDimensions(png) {
  if (png.length < 24 || png.toString('hex', 0, 4) !== '89504e47') throw new Error('not a PNG file');
  return { w: png.readUInt32BE(16), h: png.readUInt32BE(20) };
}

/** Build the green-flag script: flag -> set ghost effect 100 -> set size <size>. */
function coverBlocks(size) {
  return {
    thumbFlag: {
      opcode: 'event_whenflagclicked', next: 'thumbGhost', parent: null,
      inputs: {}, fields: {}, shadow: false, topLevel: true, x: 60, y: 60,
    },
    thumbGhost: {
      // set ghost effect to (100): must run FIRST so the running project never shows the cover
      opcode: 'looks_seteffectto', next: 'thumbSize', parent: 'thumbFlag',
      inputs: { VALUE: [1, [4, '100']] }, fields: { EFFECT: ['GHOST', null] },
      shadow: false, topLevel: false,
    },
    thumbSize: {
      opcode: 'looks_setsizeto', next: null, parent: 'thumbGhost',
      inputs: { SIZE: [1, [4, String(size)]] }, fields: {},
      shadow: false, topLevel: false,
    },
  };
}

/**
 * Inject (or replace) the cover sprite in an sb3 buffer.
 * opts.stageWidth / opts.stageHeight size the sprite so the thumbnail covers the stage
 * (defaults 960x720; for 640x360 that is size 200). Returns a nodebuffer sb3.
 */
export async function injectThumbnail(sb3, pngPath, { stageWidth = 960, stageHeight = 720 } = {}) {
  const png = fs.readFileSync(pngPath);
  const { w, h } = pngDimensions(png);
  const md5 = crypto.createHash('md5').update(png).digest('hex');
  // smallest Scratch size % that makes the thumbnail cover the whole stage, rounded up to 5s
  const size = Math.ceil((Math.max(stageWidth / w, stageHeight / h) * 100) / 5) * 5;

  const zip = await JSZip.loadAsync(sb3);
  const entry = zip.file('project.json');
  if (!entry) throw new Error('sb3 has no project.json');
  const proj = parseLenient(await entry.async('string'));

  // idempotent: drop a previous injection first (a stale asset of a *different* md5, if any,
  // would just linger unreferenced -- harmless, so only the current one is pruned)
  proj.targets = proj.targets.filter((t) => t.name !== THUMB_SPRITE_NAME);
  zip.remove(`${md5}.png`);

  const spriteCount = proj.targets.filter((t) => !t.isStage).length;
  proj.targets.push({
    isStage: false,
    name: THUMB_SPRITE_NAME,
    broadcasts: {},
    variables: {},
    lists: {},
    blocks: coverBlocks(size),
    costumes: [{
      name: THUMB_COSTUME_NAME,
      assetId: md5,
      dataFormat: 'png',
      md5ext: `${md5}.png`,
      // center of the image: the sprite sits at x=0 y=0, so the image centers on the stage
      rotationCenter: [w / 2, h / 2],
      bitmapResolution: 1,
    }],
    sounds: [],
    visible: true,
    x: 0,
    y: 0,
    size, // serialized: what shows BEFORE the flag (no ghost is serialized -> visible cover)
    direction: 90,
    draggable: false,
    rotationStyle: 'all around',
    currentCostume: 1,
    volume: 100,
    layerOrder: spriteCount + 1, // last sprite = frontmost
  });
  zip.file(`${md5}.png`, png);
  zip.file('project.json', JSON.stringify(proj));
  const out = await zip.generateAsync({ type: 'nodebuffer' });
  console.log(`  thumbnail: ${path.basename(pngPath)} (${w}x${h}) -> sprite "thumb" size ${size}, ${md5}.png`);
  return out;
}
