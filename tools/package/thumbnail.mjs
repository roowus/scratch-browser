// Inject a "cover screen" sprite into an .sb3: a frontmost sprite showing a thumbnail costume
// (PNG or SVG) before the green flag is pressed, hidden while the project runs.
//
// Mechanism: a "thumb" sprite (LAST in targets = frontmost) at x=0 y=0 whose costume is the
// image at bitmapResolution 1, serialized with the size that covers the stage and NO ghost
// effect -- so it is visible as soon as the project loads (serialized state is what shows
// BEFORE the flag). Its green-flag script sets the GHOST effect to 100 FIRST, then size to
// the cover size, so the running project never shows it (setting ghost before size means even
// the one-frame first step is already transparent; the size is the cover size anyway from the
// serialized state, so nothing moves on the flag either). ghost-100 sprites do not eat clicks:
// scratch-render picking samples the texture alpha and ignores fully transparent pixels
// (verified by the e2e stage/bar click tests).
//
// Costumes: a 640x360 PNG covers the 960x720 stage at size 200. An SVG costume (dataFormat
// "svg", the usual sb3 vector-costume shape) is preferred for the cover: everything but the
// embedded screenshot is true vector, so text and frames stay crisp at any resolution, and a
// 960x720 SVG (the 4:3 stage cover) needs exactly size 100 -- no scaling at all. The SVG's
// rotationCenter is its canvas centre like any other costume.
//
// Exports injectThumbnail(sb3, imagePath, opts) -- also used by /tmp/probe/bake.cjs and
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

/** Detect an SVG costume and read its canvas size from the root <svg> width/height. */
function svgDimensions(svgText) {
  const open = svgText.indexOf('<svg');
  if (open === -1) throw new Error('not an SVG file');
  const tag = svgText.slice(open, svgText.indexOf('>', open));
  const num = (name) => {
    const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*["']?([\\d.]+)`));
    return m ? parseFloat(m[1]) : null;
  };
  const w = num('width');
  const h = num('height');
  if (!w || !h) throw new Error('SVG root has no numeric width/height');
  return { w, h };
}

function costumeMeta(file) {
  const buf = fs.readFileSync(file);
  const head = buf.subarray(0, 512).toString('utf8').trimStart();
  if (head.startsWith('<?xml') || head.startsWith('<svg')) {
    const { w, h } = svgDimensions(buf.toString('utf8'));
    return { buf, w, h, dataFormat: 'svg', ext: 'svg' };
  }
  const { w, h } = pngDimensions(buf);
  return { buf, w, h, dataFormat: 'png', ext: 'png' };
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
 * imagePath is a PNG or SVG costume file. opts.stageWidth / opts.stageHeight size the sprite so
 * the thumbnail covers the stage (defaults 960x720; a 640x360 PNG needs size 200, a 960x720 SVG
 * exactly 100). Returns a nodebuffer sb3.
 */
export async function injectThumbnail(sb3, imagePath, { stageWidth = 960, stageHeight = 720 } = {}) {
  const { buf, w, h, dataFormat, ext } = costumeMeta(imagePath);
  const md5 = crypto.createHash('md5').update(buf).digest('hex');
  // smallest Scratch size % that makes the thumbnail cover the whole stage, rounded up to a whole
  // percent (NOT to 5s: the 5-rounding once inflated a 483.3x362.5 cover to size 200 = 2x oversized)
  const size = Math.ceil(Math.max(stageWidth / w, stageHeight / h) * 100);

  const zip = await JSZip.loadAsync(sb3);
  const entry = zip.file('project.json');
  if (!entry) throw new Error('sb3 has no project.json');
  const proj = parseLenient(await entry.async('string'));

  // idempotent: drop a previous injection first, pruning the costume asset it referenced (of
  // either format); a stale asset of a *different* md5, if any, would just linger unreferenced
  // -- harmless, so only the current one is pruned
  const previous = proj.targets.find((t) => t.name === THUMB_SPRITE_NAME);
  if (previous?.costumes?.[0]?.md5ext) zip.remove(previous.costumes[0].md5ext);
  proj.targets = proj.targets.filter((t) => t.name !== THUMB_SPRITE_NAME);
  zip.remove(`${md5}.${ext}`);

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
      dataFormat,
      md5ext: `${md5}.${ext}`,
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
  zip.file(`${md5}.${ext}`, buf);
  zip.file('project.json', JSON.stringify(proj));
  const out = await zip.generateAsync({ type: 'nodebuffer' });
  console.log(`  thumbnail: ${path.basename(imagePath)} (${w}x${h} ${dataFormat}) -> sprite "thumb" size ${size}, ${md5}.${ext}`);
  return out;
}
