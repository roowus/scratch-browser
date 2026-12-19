// The /ext/* routes (served from the same port as everything else, see createPlayerHandler in
// player.js) and the canonical TurboWarp link helper.
//
// WHY THIS EXISTS: a project saved on scratch.mit.edu cannot carry custom extensions (Scratch's
// editor strips them on save), so running the project on turbowarp.org BY ID -- the share links this
// service hands out -- loads it extension-less: no AudioContext, no tab-audio indicator, the settings
// panel says "No ext" (docs/audio-impl.md). The only thing that survives the upload is the LINK, so
// we hand the extensions to TurboWarp in the link itself: TurboWarp's `extension` URL parameter loads
// a custom extension from a URL while the page opens (docs.turbowarp.org/url-parameters, "Custom
// extensions"; the parameter is read once per occurrence via URLSearchParams.getAll('extension'), so
// two extensions are TWO parameters -- a comma-joined value would arrive as one invalid URL).
//
// The extension files live in the repo (scratch/audio/audio-extension.js, scratch/clip/
// clipboard-extension.js) and are read relative to this source file on every request, so a deployed
// checkout or container serves its own copies. They are served cross-origin (turbowarp.org fetches
// them from our domain): `Access-Control-Allow-Origin: *` and a JS content type are mandatory.

import { fileURLToPath } from 'node:url';

/** Repo-relative paths of the extension files, keyed by their /ext/ route. */
const EXT_FILES = {
  'audio-extension.js': '../../scratch/audio/audio-extension.js',
  'clipboard-extension.js': '../../scratch/clip/clipboard-extension.js',
};

/** /ext/<name> -> absolute path of the matching repo file (resolved once; the file is re-read per request). */
export const EXT_PATHS = new Map(
  Object.entries(EXT_FILES).map(([name, rel]) => [`/ext/${name}`, fileURLToPath(new URL(rel, import.meta.url))]),
);

/**
 * The `extension=` query fragment for a TurboWarp link: one `extension=<url>` per extension, in
 * EXT_PATHS order. `origin` is the https origin that serves /ext/* (for a deployed service the same
 * base as the wildcard host, e.g. `https://scratch-browser.roow.us`).
 */
export function extensionParams(origin = '') {
  const base = String(origin).replace(/\/+$/, '');
  return [...EXT_PATHS.keys()].map((p) => `extension=${base}${p}`).join('&');
}

/**
 * The canonical TurboWarp link: the project by Scratch ID, our cloud host, and the two extension
 * URLs (docs/claiming.md "TurboWarp link"). `cloudHost` is the wss:// cloud variable host the link
 * connects to; `origin` serves the extension files.
 */
export function turboWarpLink({ projectId, cloudHost, origin = '' }) {
  return `https://turbowarp.org/${projectId}?cloud_host=${cloudHost}&${extensionParams(origin)}`;
}
