#!/usr/bin/env node
// Package a built .sb3 into a standalone HTML player wired to OUR cloud server.
//
// Why: an unshared Scratch project cannot be opened by turbowarp.org, and turbowarp.org only connects
// cloud variables for projects loaded by Scratch id. The TurboWarp packager has no such restriction, so this
// is how you run the project locally (and how we test without publishing anything).
//
// usage: node tools/package/package.mjs --sb3 scratch/browser/browser.sb3 --out /tmp/browser.html
//          [--cloud ws://127.0.0.1:9080] [--width 960] [--height 720] [--hqpen] [--fps 60] [--no-autoplay]
//
// Then start the server and open the HTML file (file:// works) in a browser.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Packager = require('@turbowarp/packager');

const { values: opt } = parseArgs({
  options: {
    sb3: { type: 'string' },
    out: { type: 'string', default: 'browser.html' },
    cloud: { type: 'string', default: 'ws://127.0.0.1:9080' },
    'project-id': { type: 'string', default: '1' },
    width: { type: 'string', default: '960' },
    height: { type: 'string', default: '720' },
    fps: { type: 'string', default: '60' },
    hqpen: { type: 'boolean', default: false }, // normal pen by default, see scratch/browser/goboscript.toml
    'no-autoplay': { type: 'boolean', default: false },
    title: { type: 'string', default: 'Scratch Browser' },
  },
});
if (!opt.sb3) {
  console.error('missing --sb3 <file>');
  process.exit(2);
}

const loaded = await Packager.loadProject(fs.readFileSync(opt.sb3));
const packager = new Packager.Packager();
packager.project = loaded;
const o = packager.options;
o.target = 'html';
o.stageWidth = Number(opt.width);
o.stageHeight = Number(opt.height);
o.framerate = Number(opt.fps);
o.highQualityPen = opt.hqpen;
o.miscLimits = false; // "no miscellaneous limits" (needed for tiny sprite sizes etc.)
o.autoplay = !opt['no-autoplay'];
o.projectId = opt['project-id'];
o.app.packageName = opt.title;
o.cloudVariables.mode = 'ws';
o.cloudVariables.cloudHost = opt.cloud;
o.controls.fullscreen.enabled = true; // full-screen button
o.controls.greenFlag.enabled = true;
o.controls.stopAll.enabled = true;

const result = await packager.package();
fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
fs.writeFileSync(opt.out, result.data);
console.log(`wrote ${opt.out} (${(result.data.length / 1024).toFixed(0)} KiB, ${result.type}); cloud host ${opt.cloud}`);
