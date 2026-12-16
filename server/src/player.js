// Serves the packaged player page (tools/package/package.mjs, built with `--cloud ws://__CLOUD_HOST__`) from the same port as
// the WebSocket server, and rewires its cloud connection to "wherever this page was loaded from". Result: open one URL and
// it just works, from another machine, through an SSH tunnel, or later behind a TLS proxy (https page -> wss connection).
import fs from 'node:fs';

export const CLOUD_PLACEHOLDER = '"ws://__CLOUD_HOST__"';
export const CLOUD_EXPRESSION = '((location.protocol === "https:" ? "wss://" : "ws://") + location.host)';

export function renderPlayer(html) {
  if (!html.includes(CLOUD_PLACEHOLDER)) throw new Error('player page was not packaged with --cloud ws://__CLOUD_HOST__');
  return html.replace(CLOUD_PLACEHOLDER, CLOUD_EXPRESSION);
}

/** http handler: GET / (or /index.html) -> the player. The file is re-read on every request so a rebuild is picked up. */
export function createPlayerHandler(file) {
  return (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if ((req.method !== 'GET' && req.method !== 'HEAD') || (pathname !== '/' && pathname !== '/index.html')) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found\n');
      return;
    }
    let body;
    try {
      body = renderPlayer(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end(`player page not available: ${e.message}\nRun scripts/run-local.sh to build it.\n`);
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
