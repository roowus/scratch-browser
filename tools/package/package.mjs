#!/usr/bin/env node
// Package a built .sb3 into a standalone HTML player wired to OUR cloud server.
//
// Why: an unshared Scratch project cannot be opened by turbowarp.org, and turbowarp.org only connects
// cloud variables for projects loaded by Scratch id. The TurboWarp packager has no such restriction, so this
// is how you run the project locally (and how we test without publishing anything).
//
// usage: node tools/package/package.mjs --sb3 scratch/browser/browser.sb3 --out /tmp/browser.html
//          [--cloud ws://127.0.0.1:9080] [--width 960] [--height 720] [--hqpen] [--fps 60] [--no-autoplay]
//          [--thumbnail /tmp/sb-files/cover-4x3.svg]
//
// --thumbnail takes a PNG or SVG costume; the default cover is the 4:3 SVG (/tmp/sb-files/cover-4x3.svg,
// 960x720): it fits the Scratch stage aspect exactly and renders size 100, so the vector text and
// frame stay crisp (see thumbnail.mjs).
//
// Then start the server and open the HTML file (file:// works) in a browser.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Packager = require('@turbowarp/packager');
const JSZip = require('@turbowarp/jszip');
const { injectThumbnail } = await import('./thumbnail.mjs');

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
    // Path of an unsandboxed TurboWarp extension JS file to bake in (repeatable). The file is
    // embedded as a data: URL in the sb3's extensionURLs, which the packaged player loads
    // unsandboxed (getSandboxMode: () => 'unsandboxed', see docs/research-audio.md section 2).
    // REPEATABLE: the type below is string, but multiple --extension flags are joined here.
    extension: { type: 'string', multiple: true, default: [] },
    // PNG or SVG shown as a "cover screen": injected as a frontmost "thumb" sprite that is visible
    // before the green flag and goes fully transparent when the project runs (see thumbnail.mjs).
    // Default usage is the 4:3 stage cover SVG, /tmp/sb-files/cover-4x3.svg.
    thumbnail: { type: 'string' },
    title: { type: 'string', default: 'Scratch Browser' },
  },
});
if (!opt.sb3) {
  console.error('missing --sb3 <file>');
  process.exit(2);
}

// --extension <file> (repeatable): bake unsandboxed custom extensions into the sb3 by adding them
// to project.json's `extensions` / `extensionURLs` (the TurboWarp sb3 extension mechanism -- the
// packaged player loadExtensionURL()s every entry there, unsandboxed). The file is embedded as a
// base64 data: URL, so the player works offline / from file://. goboscript's project.json has
// trailing commas, so parse it leniently (eval, like TurboWarp's own loader tolerates them).
function parseLenient(text) {
  // eslint-disable-next-line no-new-func -- intentional: project.json may contain JS-style trailing commas
  return new Function(`return (${text})`)();
}

async function withExtensions(sb3Buffer, extensionFiles) {
  if (!extensionFiles.length) return sb3Buffer;
  const zip = await JSZip.loadAsync(sb3Buffer);
  const entry = zip.file('project.json');
  if (!entry) throw new Error('sb3 has no project.json');
  const proj = parseLenient(await entry.async('string'));
  proj.extensions = [...(proj.extensions ?? [])];
  proj.extensionURLs = { ...(proj.extensionURLs ?? {}) };
  for (const file of extensionFiles) {
    const source = fs.readFileSync(file, 'utf8');
    const m = source.match(/getInfo[\s\S]{0,800}?id:\s*'([^']+)'/) ?? source.match(/id:\s*'([a-z0-9]+)'/i);
    const id = m?.[1] ?? `customext${proj.extensions.length}`;
    proj.extensions.push(id);
    proj.extensionURLs[id] = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
    console.log(`  extension: ${file} -> id "${id}" (data URL)`);
  }
  zip.file('project.json', JSON.stringify(proj));
  return zip.generateAsync({ type: 'arraybuffer' });
}

let sb3 = fs.readFileSync(opt.sb3);
if (opt.thumbnail) {
  sb3 = await injectThumbnail(sb3, opt.thumbnail, { stageWidth: Number(opt.width), stageHeight: Number(opt.height) });
}
const loaded = await Packager.loadProject(await withExtensions(sb3, opt.extension ?? []));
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
let html = Buffer.from(result.data).toString('utf8');

// INSTANT SESSION KILL on the stop button (the red stop sign): the packaged player's cloud
// WebSocket stays open after vm.stopAll(), so the server held the slot until the idle timeout.
// Closing it makes the server free the slot at once (ws close -> session close -> slot freed --
// the same teardown a tab close triggers). Two subtleties this hook handles:
//   - greenFlag() emits PROJECT_STOP_ALL and then PROJECT_START in the SAME tick, so the close is
//     deferred one task and CANCELLED by PROJECT_START: a green-flag restart keeps its socket.
//   - TurboWarp's cloud provider auto-reconnects on any close, which would silently re-take the
//     slot a second later (a stopped project never re-hellos, but the connection alone occupies
//     one). The close therefore detaches the provider's handlers and clears its reconnect timer;
//     the NEXT PROJECT_START (green flag) opens a fresh connection via the provider's own
//     openConnection(), whose buffered writes flush on open.
// pagehide closes too, so a tab close frees the slot immediately instead of waiting for the
// browser to tear the socket down. Applies to every page built from this packager: the app player
// (player/browser.html), the /play/<token> claim-site player (the SAME page, per-token rewritten
// by server/src/player.js), and /bench. The by-ID TurboWarp route is TurboWarp's own UI.
const STOP_HOOK = `<script>
(function () {
  'use strict';
  var pending = null;
  var provider = function () {
    try {
      var vm = window.vm;
      var cloud = vm && vm.runtime && vm.runtime.ioDevices && vm.runtime.ioDevices.cloud;
      var p = cloud && cloud.provider;
      if (!p) return null;
      if (p.ws) return p;                    // a raw WebSocketProvider (e.g. cloud_host turbowarp.org)
      if (Array.isArray(p.providers)) {      // the packager's CloudManager wraps the real one(s)
        for (var i = 0; i < p.providers.length; i++) {
          if (p.providers[i] && p.providers[i].ws) return p.providers[i];
        }
      }
      return null;
    } catch (e) { return null; }
  };
  var closeCloud = function () {
    var p = provider();
    if (!p || !p.ws || p.ws.readyState !== 1) return;
    try {
      p.ws.onclose = null;
      p.ws.onerror = null;
      clearTimeout(p.reconnectTimeout);
      p.ws.close();
    } catch (e) { /* never break the stop */ }
  };
  var ensureCloud = function () {
    var p = provider();
    if (!p) return;
    if (p.ws && (p.ws.readyState === 0 || p.ws.readyState === 1)) return;
    try { p.openConnection(); } catch (e) { /* the provider retries on its own */ }
  };
  var tryHook = function () {
    if (!(window.vm && window.vm.runtime && window.vm.runtime.ioDevices)) {
      setTimeout(tryHook, 50);
      return;
    }
    try {
      window.vm.runtime.on('PROJECT_STOP_ALL', function () {
        if (pending) clearTimeout(pending);
        pending = setTimeout(function () { pending = null; closeCloud(); }, 0);
      });
      window.vm.runtime.on('PROJECT_START', function () {
        if (pending) { clearTimeout(pending); pending = null; }
        ensureCloud();
      });
      window.addEventListener('pagehide', closeCloud);
    } catch (e) { /* never break the player */ }
  };
  tryHook();
})();
</script>`;
// Inject before the LAST "</body>": the packaged bundle contains the literal inside JS strings too
// (e.g. scaffolding's own HTML-manipulation helpers), and a naive .replace() splices the hook into
// the middle of a string literal and breaks the whole page.
const bodyEnd = html.lastIndexOf('</body>');
html = bodyEnd === -1 ? html + STOP_HOOK : html.slice(0, bodyEnd) + STOP_HOOK + html.slice(bodyEnd);

fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
fs.writeFileSync(opt.out, html);
console.log(`wrote ${opt.out} (${(html.length / 1024).toFixed(0)} KiB); cloud host ${opt.cloud}; stop-button instant kill: on`);
