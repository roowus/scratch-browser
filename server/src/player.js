// Serves the packaged player page (tools/package/package.mjs, built with `--cloud ws://__CLOUD_HOST__`) from the same port as
// the WebSocket server, and rewires its cloud connection to "wherever this page was loaded from". Result: open one URL and
// it just works, from another machine, through an SSH tunnel, or later behind a TLS proxy (https page -> wss connection).
//
// It also serves the pen speed benchmark (scratch/bench, packaged by scripts/run-local.sh into player/bench.html) at GET /bench.
// That page never opens a WebSocket, so it works when the cloud connection does not; we only add a small script that shows
// progress and a "copy results" button (docs/bench.md).
import fs from 'node:fs';
import { EXT_PATHS } from './ext.js';

export const CLOUD_PLACEHOLDER = '"ws://__CLOUD_HOST__"';
export const CLOUD_EXPRESSION = '((location.protocol === "https:" ? "wss://" : "ws://") + location.host)';

/**
 * `token` (optional, docs/claiming.md): a claim token from the website. With one, the page's cloud
 * connection carries it as a query parameter -- `wss://host/?t=<token>` -- which is how the server
 * ties the WebSocket back to the slot the visitor claimed.
 */
export function renderPlayer(html, token = '') {
  if (!html.includes(CLOUD_PLACEHOLDER)) throw new Error('player page was not packaged with --cloud ws://__CLOUD_HOST__');
  const withToken = token ? ` + "/?t=${encodeURIComponent(token)}"` : '';
  return html.replace(CLOUD_PLACEHOLDER, CLOUD_EXPRESSION + withToken);
}

export const BENCH_PATHS = new Set(['/bench', '/bench/', '/bench.html']);

// Injected into the benchmark page just before </body>. Plain ES5-ish browser code; the packaged page exposes `vm` as a global.
// Polls the stage variables bench_status / bench_report (written by scratch/bench/main.gs), collects browser facts (GPU name,
// cores, refresh rate seen by requestAnimationFrame, whether the tab was ever hidden) and offers one button that copies everything.
export const BENCH_OVERLAY = String.raw`
<script>
(function () {
  var started = Date.now();
  var hiddenMs = 0, hiddenSince = document.hidden ? Date.now() : 0;
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) hiddenSince = Date.now();
    else if (hiddenSince) { hiddenMs += Date.now() - hiddenSince; hiddenSince = 0; }
  });
  var gaps = [], lastT = 0;
  (function raf(t) {
    if (lastT && !document.hidden && gaps.length < 20000) gaps.push(t - lastT);
    lastT = t;
    requestAnimationFrame(raf);
  })(0);
  var battery = null;
  if (navigator.getBattery) navigator.getBattery().then(function (b) { battery = b; }, function () {});

  var box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:50%;bottom:6px;transform:translateX(-50%);z-index:99999;max-width:96vw;' +
    'font:13px/1.35 system-ui,sans-serif;color:#fff;background:rgba(20,24,32,.88);padding:5px 10px;border-radius:6px;text-align:center';
  var msg = document.createElement('span');
  var btn = document.createElement('button');
  btn.textContent = 'Copy results';
  btn.style.cssText = 'display:none;margin-left:10px;font:inherit;padding:2px 10px;cursor:pointer';
  var area = document.createElement('textarea');
  area.readOnly = true;
  area.style.cssText = 'display:none;width:min(80ch,90vw);height:40vh;margin-top:6px;font:12px/1.3 monospace';
  box.appendChild(msg); box.appendChild(btn); box.appendChild(document.createElement('br')); box.appendChild(area);
  document.body.appendChild(box);
  msg.textContent = 'Speed test loading... keep this tab in front until it says done (about 1 minute).';

  function readVar(name) {
    try {
      var ts = vm.runtime.targets;
      for (var i = 0; i < ts.length; i++) {
        var v = ts[i].lookupVariableByNameAndType(name, '');
        if (v) return v.value;
      }
    } catch (e) {}
    return undefined;
  }
  function gpu() {
    try {
      var gl = (vm.renderer && vm.renderer.gl) || document.createElement('canvas').getContext('webgl2') || document.createElement('canvas').getContext('webgl');
      var ext = gl.getExtension('WEBGL_debug_renderer_info');
      return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    } catch (e) { return 'unknown'; }
  }
  function refreshHz() {
    if (gaps.length < 30) return null;
    var g = gaps.slice().sort(function (a, b) { return a - b; });
    return Math.round(1000 / g[Math.floor(g.length * 0.25)]);
  }
  function browserFacts() {
    var r = gpu();
    var sw = /swiftshader|llvmpipe|software|basic render|softpipe/i.test(r);
    var rs = vm.renderer;
    var out = [];
    out.push('browser: ' + navigator.userAgent);
    out.push('gpu: ' + r + (sw ? '   <-- SOFTWARE RENDERING, not a real GPU' : ''));
    out.push('cpu threads: ' + navigator.hardwareConcurrency + (navigator.deviceMemory ? ', memory >= ' + navigator.deviceMemory + ' GB' : ''));
    out.push('screen: ' + screen.width + 'x' + screen.height + ' at devicePixelRatio ' + devicePixelRatio + ', window ' + innerWidth + 'x' + innerHeight);
    out.push('rAF refresh: ~' + refreshHz() + ' Hz (project frame rate is capped at 60)');
    out.push('tab hidden during run: ' + Math.round(hiddenMs / 1000) + ' s' + (hiddenMs > 500 ? '   <-- RESULTS INVALID, repeat with the tab in front' : ''));
    if (battery) out.push('battery: ' + Math.round(battery.level * 100) + '% ' + (battery.charging ? 'charging' : 'on battery (power saver can slow the GPU)'));
    out.push('stage: ' + (vm.runtime.stageWidth || '?') + 'x' + (vm.runtime.stageHeight || '?') + ', page ' + location.origin);
    out.push('run took: ' + Math.round((Date.now() - started) / 1000) + ' s, ' + new Date().toISOString());
    return out;
  }
  var finished = false;
  window.__bench = { done: false, status: 'loading', text: '' };
  var timer = setInterval(function () {
    var status = readVar('bench_status');
    if (status === undefined) return;
    if (typeof status !== 'string') status = 'starting';
    window.__bench.status = status;
    if (finished) return;
    if (status !== 'done') { msg.textContent = 'Speed test: ' + status + ' Keep this tab in front.'; return; }
    var report = String(readVar('bench_report') || '');
    if (!report) return;
    finished = true;
    clearInterval(timer);
    var parts = report.split('¦');
    var isData = function (l) { return l.indexOf('DATA ') === 0; };
    var isDetail = function (l) { return l.indexOf('detail ') === 0; };
    var shown = parts.filter(function (l) { return !isData(l) && !isDetail(l); });
    var text = shown.concat(['', '--- browser ---'], browserFacts(), ['', '--- raw ---'], parts.filter(isData), parts.filter(isDetail)).join('\n');
    window.__bench.text = text;
    window.__bench.done = true;
    area.value = text;
    msg.textContent = 'Done. Please copy the results and send them back:';
    btn.style.display = '';
  }, 400);
  btn.addEventListener('click', function () {
    area.style.display = 'block';
    area.select();
    var ok = false;
    try { navigator.clipboard.writeText(area.value).then(function () { btn.textContent = 'Copied'; }, function () { btn.textContent = 'Select all + copy by hand'; }); ok = true; } catch (e) {}
    if (!ok) { try { document.execCommand('copy'); btn.textContent = 'Copied'; } catch (e) { btn.textContent = 'Select all + copy by hand'; } }
  });
})();
</script>
`;

/** The packaged benchmark page plus the progress / copy-results script. */
export function renderBench(html) {
  const at = html.lastIndexOf('</body>');
  if (at < 0) throw new Error('bench page has no </body>');
  return html.slice(0, at) + BENCH_OVERLAY + html.slice(at);
}

/**
 * http handler: GET / (or /index.html) -> the player; GET /bench -> the pen speed benchmark (benchFile, optional);
 * GET /ext/<name> -> the TurboWarp custom-extension files (EXT_PATHS, docs/claiming.md "TurboWarp link").
 * Files are re-read on every request so a rebuild is picked up.
 */
export function createPlayerHandler(file, benchFile) {
  return (req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      // A malformed request target (bots do send these) must be a 400, not an uncaught exception that kills the server.
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('bad request\n');
      return;
    }
    // The TurboWarp custom extensions (server/src/ext.js): plain static files with CORS, so
    // turbowarp.org can load them from the `?extension=` link parameter cross-origin.
    const extFile = EXT_PATHS.get(pathname);
    if (extFile) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found\n');
        return;
      }
      let body;
      try {
        body = fs.readFileSync(extFile);
      } catch {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.end('extension file not available: the checkout is missing its scratch/ extension sources\n');
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'access-control-allow-origin': '*',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    let render;
    let what;
    let source;
    if (pathname === '/' || pathname === '/index.html') {
      [render, what, source] = [renderPlayer, 'player page', file];
    } else if (benchFile && BENCH_PATHS.has(pathname)) {
      [render, what, source] = [renderBench, 'benchmark page', benchFile];
    }
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !render) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found\n');
      return;
    }
    let body;
    try {
      body = render(fs.readFileSync(source, 'utf8'));
    } catch (e) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end(`${what} not available: ${e.message}\nRun scripts/run-local.sh to build it.\n`);
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
}
