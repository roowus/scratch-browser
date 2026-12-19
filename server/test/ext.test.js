// The /ext/* routes (server/src/ext.js, served by createPlayerHandler) and the canonical TurboWarp
// link helper. TurboWarp fetches the extension files CROSS-ORIGIN from the `?extension=` link
// parameter (docs/claiming.md "TurboWarp link"), so every response must carry a JS content type and
// `Access-Control-Allow-Origin: *` -- that is what these tests pin down.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startCloudServer } from '../src/cloud.js';
import { EXT_PATHS, extensionParams, turboWarpLink } from '../src/ext.js';
import { createPlayerHandler } from '../src/player.js';

test('EXT_PATHS maps the two routes to the repo extension files, which exist', () => {
  assert.deepEqual([...EXT_PATHS.keys()].sort(), ['/ext/audio-extension.js', '/ext/clipboard-extension.js']);
  for (const file of EXT_PATHS.values()) {
    const src = fs.readFileSync(file, 'utf8');
    // the real extensions, not a stray copy: both register through Scratch and refuse the sandbox
    assert.match(src, /Scratch\.extensions\.register|module\.exports/);
  }
});

test('GET /ext/* serves the extensions cross-origin with a JavaScript content type', async () => {
  const server = await startCloudServer({ port: 0, httpHandler: createPlayerHandler('/nonexistent/player.html') });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    for (const p of EXT_PATHS.keys()) {
      const res = await fetch(`${base}${p}?turbowarp=1`); // a query string must not break the route
      assert.equal(res.status, 200, p);
      assert.match(res.headers.get('content-type'), /text\/javascript/, p);
      assert.equal(res.headers.get('access-control-allow-origin'), '*', p);
      assert.equal(res.headers.get('cache-control'), 'no-store', p);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', p);
      const body = await res.text();
      assert.ok(body.length > 1000, `${p} serves a real file`);
      assert.match(body, /\(function \(Scratch\)/, p);
    }
    // the two routes really serve two different files
    const audio = await (await fetch(`${base}/ext/audio-extension.js`)).text();
    const clip = await (await fetch(`${base}/ext/clipboard-extension.js`)).text();
    assert.match(audio, /scratch-browser-audio/);
    assert.doesNotMatch(audio, /scratch-browser-clipboard/);
    assert.match(clip, /scratch-browser-clipboard/);
    assert.doesNotMatch(clip, /scratch-browser-audio/);

    const head = await fetch(`${base}/ext/audio-extension.js`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.match(head.headers.get('content-type'), /text\/javascript/);
    assert.equal(await head.text(), '');
    assert.equal((await fetch(`${base}/ext/audio-extension.js`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${base}/ext/unknown-extension.js`)).status, 404, 'no path traversal past the fixed routes');

    // without a player page built, the extension routes STILL work (they do not need the packaged page)
    assert.equal((await fetch(`${base}/`)).status, 503);
  } finally {
    await server.close();
  }
});

test('extensionParams and turboWarpLink compose the canonical link (one extension= per URL, not comma-joined)', () => {
  const params = extensionParams('https://scratch-browser.roow.us/');
  assert.equal(params, 'extension=https://scratch-browser.roow.us/ext/audio-extension.js&extension=https://scratch-browser.roow.us/ext/clipboard-extension.js');

  const link = turboWarpLink({ projectId: '1452639247', cloudHost: 'wss://scratch-browser.roow.us', origin: 'https://scratch-browser.roow.us' });
  assert.equal(
    link,
    'https://turbowarp.org/1452639247'
      + '?cloud_host=wss://scratch-browser.roow.us'
      + '&extension=https://scratch-browser.roow.us/ext/audio-extension.js'
      + '&extension=https://scratch-browser.roow.us/ext/clipboard-extension.js',
  );
  // with no origin (local use) the URLs are relative-looking but still one per parameter
  assert.match(extensionParams(), /^extension=\/ext\/audio-extension\.js&extension=\/ext\/clipboard-extension\.js$/);
});
