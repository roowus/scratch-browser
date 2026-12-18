#!/usr/bin/env node
// Generate the demo-mode frames (docs/demo-mode.md): a canned, self-contained tour the project plays on
// scratch.mit.edu, where cloud variables can never reach a companion server.
//
// The scenes are drawn OFFLINE here with plain raster helpers (fillRect + a 3x5 pixel font) onto
// DEMO_W x DEMO_H RGB buffers, then encoded with the REAL production pipeline -- server/src/diff.js
// fullFrameRuns (every pixel as horizontal runs) + server/src/codec.js encodeFrames (the wire format of
// docs/protocol.md). The project plays them through the very same draw_frame it uses for live frames, so the
// demo is also a decoder conformance test. Re-run after changing a scene:
//
//   node tools/demo/gen.mjs          # rewrites scratch/browser/lib/demo-frames.gs (committed)
//
// The scenes are hand-drawn SYNTHETIC pages (a title page, a search page, a results page, an article page).
// No real brands, logos or screenshots: generic shapes and a chunky pixel font, clearly a mock-up.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fullFrameRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';

export const DEMO_W = 240; // k = STAGE_W / DEMO_W = 4 on the 960x720 stage
export const DEMO_H = 168; // (STAGE_H - BAR) / 4, so the page area is exactly covered

// Palette (web-page-ish, flat, few colours: every colour is one group header in the payload).
const C = {
  white: 0xffffff,
  nav: 0x24425e, // dark blue top navigation bar
  navText: 0xa8bdd0, // light nav "text" bars
  hero: 0xeef2f7, // light blue-grey hero panel
  ink: 0x202830, // near-black text
  grey: 0x545454, // body text
  lightgrey: 0xb6bec8, // placeholder bars
  border: 0x9aa4b0, // field borders
  accent: 0x1f6feb, // blue links / primary button
  title: 0x2a2ab0, // result-title blue
  url: 0x0a8043, // result-URL green
  logo: 0xe04040, // generic logo block
  sun: 0xf0c040, // logo dot / picture sun
  paper: 0xd7e3f4, // picture background
  mountain: 0x6a86a8, // picture foreground
  flag: 0xfff3c4, // highlight box
};

// ----------------------------------------------------------------------------- raster helpers
export function blank(W = DEMO_W, H = DEMO_H, rgb = C.white) {
  const b = Buffer.alloc(W * H * 3);
  fillRect(b, W, H, 0, 0, W, H, rgb);
  return b;
}

export function fillRect(b, W, H, x, y, w, h, rgb) {
  for (let yy = Math.max(0, y); yy < Math.min(H, y + h); yy++)
    for (let xx = Math.max(0, x); xx < Math.min(W, x + w); xx++) {
      const o = (yy * W + xx) * 3;
      b[o] = (rgb >> 16) & 255;
      b[o + 1] = (rgb >> 8) & 255;
      b[o + 2] = rgb & 255;
    }
}

// A 3x5 pixel font (rows are 3-bit numbers, MSB = left). Decorative and deliberately chunky: the demo
// must look like a mock-up, not like a real brand page.
const FONT = {
  A: [0b010, 0b101, 0b111, 0b101, 0b101],
  B: [0b110, 0b101, 0b110, 0b101, 0b110],
  C: [0b011, 0b100, 0b100, 0b100, 0b011],
  D: [0b110, 0b101, 0b101, 0b101, 0b110],
  E: [0b111, 0b100, 0b110, 0b100, 0b111],
  F: [0b111, 0b100, 0b110, 0b100, 0b100],
  G: [0b011, 0b100, 0b101, 0b101, 0b011],
  H: [0b101, 0b101, 0b111, 0b101, 0b101],
  I: [0b111, 0b010, 0b010, 0b010, 0b111],
  K: [0b101, 0b101, 0b110, 0b101, 0b101],
  L: [0b100, 0b100, 0b100, 0b100, 0b111],
  M: [0b101, 0b111, 0b101, 0b101, 0b101],
  N: [0b110, 0b101, 0b101, 0b101, 0b101],
  O: [0b111, 0b101, 0b101, 0b101, 0b111],
  P: [0b111, 0b101, 0b111, 0b100, 0b100],
  R: [0b110, 0b101, 0b110, 0b101, 0b101],
  S: [0b011, 0b100, 0b010, 0b001, 0b110],
  T: [0b111, 0b010, 0b010, 0b010, 0b010],
  U: [0b101, 0b101, 0b101, 0b101, 0b111],
  V: [0b101, 0b101, 0b101, 0b101, 0b010],
  W: [0b101, 0b101, 0b101, 0b111, 0b101],
  X: [0b101, 0b101, 0b010, 0b101, 0b101],
  Y: [0b101, 0b101, 0b010, 0b010, 0b010],
  '0': [0b111, 0b101, 0b101, 0b101, 0b111],
  '1': [0b010, 0b110, 0b010, 0b010, 0b111],
  '2': [0b111, 0b001, 0b111, 0b100, 0b111],
  '3': [0b111, 0b001, 0b011, 0b001, 0b111],
  '4': [0b101, 0b101, 0b111, 0b001, 0b001],
  '5': [0b111, 0b100, 0b111, 0b001, 0b111],
  '6': [0b111, 0b100, 0b111, 0b101, 0b111],
  '7': [0b111, 0b001, 0b001, 0b010, 0b010],
  '8': [0b111, 0b101, 0b111, 0b101, 0b111],
  '9': [0b111, 0b101, 0b111, 0b001, 0b111],
  ':': [0b000, 0b010, 0b000, 0b010, 0b000],
  '.': [0b000, 0b000, 0b000, 0b000, 0b010],
  '-': [0b000, 0b000, 0b111, 0b000, 0b000],
  ' ': [0b000, 0b000, 0b000, 0b000, 0b000],
};

export const GLYPH_W = 4; // 3 px + 1 px spacing
export const GLYPH_H = 5;

export function textWidth(str, scale = 1) {
  return str.length * GLYPH_W * scale - scale;
}

/** Stamp `str` (upper-cased, only glyphs in FONT) with its top-left at (x, y). Unknown chars are skipped. */
export function drawText(b, W, H, x, y, str, rgb, scale = 1) {
  let cx = x;
  for (const raw of String(str).toUpperCase()) {
    const rows = FONT[raw];
    if (rows) {
      for (let r = 0; r < GLYPH_H; r++)
        for (let c = 0; c < 3; c++)
          if (rows[r] & (1 << (2 - c))) fillRect(b, W, H, cx + c * scale, y + r * scale, scale, scale, rgb);
    }
    cx += GLYPH_W * scale;
  }
}

export function drawCentered(b, W, y, str, rgb, scale = 1) {
  drawText(b, W, Math.max(0, W), Math.round((W - textWidth(str, scale)) / 2), y, str, rgb, scale);
}

// ----------------------------------------------------------------------------- page pieces
/** The site navigation bar every page shares (logo block left, "menu" bars right, optional page title). */
function navBar(b, title) {
  fillRect(b, DEMO_W, DEMO_H, 0, 0, DEMO_W, 18, C.nav);
  fillRect(b, DEMO_W, DEMO_H, 6, 5, 8, 8, C.sun); // generic logo block
  if (title) drawText(b, DEMO_W, DEMO_H, 20, 7, title, C.white, 1);
  // three "menu" bars on the right, the last one shorter (clearly decorative)
  fillRect(b, DEMO_W, DEMO_H, 168, 6, 18, 3, C.navText);
  fillRect(b, DEMO_W, DEMO_H, 192, 6, 18, 3, C.navText);
  fillRect(b, DEMO_W, DEMO_H, 216, 6, 14, 3, C.navText);
}

/** A row of body text as a grey bar (paragraph filler). */
function textBar(b, x, y, w) {
  fillRect(b, DEMO_W, DEMO_H, x, y, w, 3, C.grey);
}

/** The search page's input: white field, 1 px border, query text. */
function searchField(b, x, y, w, h, query, withButton) {
  fillRect(b, DEMO_W, DEMO_H, x - 1, y - 1, w + 2, h + 2, C.border);
  fillRect(b, DEMO_W, DEMO_H, x, y, w, h, C.white);
  drawText(b, DEMO_W, DEMO_H, x + 5, y + Math.floor((h - GLYPH_H) / 2), query, C.ink, 1);
  if (withButton) {
    fillRect(b, DEMO_W, DEMO_H, x + w + 8, y, 24, h, C.accent);
    drawText(b, DEMO_W, DEMO_H, x + w + 8 + Math.floor((24 - textWidth('GO')) / 2), y + Math.floor((h - GLYPH_H) / 2), 'GO', C.white, 1);
  }
}

// ----------------------------------------------------------------------------- the scenes
/** Every scene: the fake URL shown in the project's URL field while this frame is up, and its pixels. */
export function buildScenes() {
  const scenes = [];

  // (1) title page: nav, hero with the demo's name, a START button, footer bars
  {
    const b = blank();
    navBar(b, 'DEMO');
    fillRect(b, DEMO_W, DEMO_H, 0, 18, DEMO_W, 78, C.hero);
    drawCentered(b, DEMO_W, 36, 'DEMO BROWSER', C.ink, 3);
    drawCentered(b, DEMO_W, 62, 'A WEB BROWSER TOUR', C.grey, 1);
    fillRect(b, DEMO_W, DEMO_H, 88, 110, 64, 22, C.accent);
    drawText(b, DEMO_W, DEMO_H, 88 + Math.floor((64 - textWidth('START', 2)) / 2), 110 + 6, 'START', C.white, 2);
    drawCentered(b, DEMO_W, 148, 'SPACE OR CLICK TO MOVE ON', C.lightgrey, 1);
    scenes.push({ url: 'demo:start', px: b });
  }

  // (2) search page: nav with a field, a generic logo + wordmark, the query box and a GO button
  {
    const b = blank();
    navBar(b, 'DEMO');
    fillRect(b, DEMO_W, DEMO_H, 60, 26, 24, 24, C.logo);
    fillRect(b, DEMO_W, DEMO_H, 66, 32, 12, 12, C.sun);
    drawCentered(b, DEMO_W, 56, 'DEMO SEARCH', C.ink, 2);
    searchField(b, 40, 84, 160, 16, 'web browser demo', true);
    drawCentered(b, DEMO_W, 116, 'PRESS SPACE TO SEARCH', C.grey, 1);
    scenes.push({ url: 'demo:search', px: b });
  }

  // (3) results page: nav with the query, four results (green URL, blue title, grey snippet bars)
  {
    const b = blank();
    navBar(b, 'DEMO');
    searchField(b, 24, 24, 150, 12, 'web browser demo', false);
    let y = 46;
    for (let i = 1; i <= 4; i++) {
      drawText(b, DEMO_W, DEMO_H, 14, y, `demo:site${i}.page`, C.url, 1);
      drawText(b, DEMO_W, DEMO_H, 14, y + 7, `DEMO SITE ${i}`, C.title, 2);
      textBar(b, 14, y + 20, 160 - i * 12);
      textBar(b, 14, y + 25, 120 - i * 8);
      y += 30;
    }
    scenes.push({ url: 'demo:results', px: b });
  }

  // (4) content page: nav, heading, two paragraphs, a picture placeholder with mountains, a link line
  {
    const b = blank();
    navBar(b, 'DEMO');
    drawText(b, DEMO_W, DEMO_H, 12, 26, 'WHAT IS THIS', C.ink, 2);
    textBar(b, 12, 40, 70);
    for (let i = 0; i < 4; i++) textBar(b, 12, 52 + i * 6, i === 3 ? 90 : 108);
    // picture placeholder: frame, sky, a stepped mountain and a sun
    fillRect(b, DEMO_W, DEMO_H, 138, 49, 90, 58, C.paper);
    fillRect(b, DEMO_W, DEMO_H, 138, 49, 90, 1, C.border);
    fillRect(b, DEMO_W, DEMO_H, 138, 106, 90, 1, C.border);
    fillRect(b, DEMO_W, DEMO_H, 138, 49, 1, 58, C.border);
    fillRect(b, DEMO_W, DEMO_H, 227, 49, 1, 58, C.border);
    fillRect(b, DEMO_W, DEMO_H, 204, 56, 10, 10, C.sun);
    for (let i = 0; i < 20; i++) fillRect(b, DEMO_W, DEMO_H, 148 + i, 106 - i, 2, i + 2, C.mountain);
    for (let i = 0; i < 12; i++) fillRect(b, DEMO_W, DEMO_H, 178 + i, 106 - i, 2, i + 2, C.mountain);
    for (let i = 0; i < 3; i++) textBar(b, 12, 116 + i * 6, i === 2 ? 60 : 108);
    drawText(b, DEMO_W, DEMO_H, 12, 140, 'demo:more.pages', C.accent, 1);
    fillRect(b, DEMO_W, DEMO_H, 12, 147, textWidth('DEMO:MORE.PAGES'), 1, C.accent);
    drawCentered(b, DEMO_W, 158, 'PRESS SPACE FOR THE END', C.lightgrey, 1);
    scenes.push({ url: 'demo:article', px: b });
  }

  return scenes;
}

/** Encode every scene with the production pipeline (one full-frame payload per scene). */
export function encodeDemoFrames() {
  return buildScenes().map((s) => {
    const payloads = encodeFrames({ W: DEMO_W, H: DEMO_H, runs: fullFrameRuns(s.px, DEMO_W, DEMO_H), clear: true });
    if (payloads.length !== 1) throw new Error(`scene ${s.url}: expected 1 payload, got ${payloads.length}`);
    return { url: s.url, payload: payloads[0] };
  });
}

// ----------------------------------------------------------------------------- writer
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const frames = encodeDemoFrames();
  const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scratch/browser/lib');
  const gs = `# GENERATED by tools/demo/gen.mjs -- do not edit by hand, re-run "node tools/demo/gen.mjs" instead.
# The canned tour the project plays on scratch.mit.edu (docs/demo-mode.md): ${frames.length} hand-drawn pages of
# ${DEMO_W}x${DEMO_H} scene px (k = 4 on the 960x720 stage), encoded with the production pipeline
# (server/src/diff.js fullFrameRuns + server/src/codec.js encodeFrames, docs/protocol.md frame format, clear flag
# set). demo_frames is drawn by the SAME draw_frame that renders live frames; demo_url is shown in the URL field.
# This file is a HEADER (%include lib/demo-frames in main.gs): a root-level .gs file would be a sprite of its own.
list demo_frames = [
${frames.map((f) => `    "${f.payload}",`).join('\n')}
];
list demo_url = [
${frames.map((f) => `    "${f.url}",`).join('\n')}
];
`;
  const out = path.join(outDir, 'demo-frames.gs');
  fs.writeFileSync(out, gs);
  const total = frames.reduce((a, f) => a + f.payload.length, 0);
  console.log(`wrote ${out}: ${frames.length} frames, ${total} digits total (${frames.map((f) => f.payload.length).join(' + ')})`);
}
