// Scratch Browser server. One private headless-Chromium session per connected Scratch project.
//
//   cd server && npm start                       # listens on ws://127.0.0.1:9080
//   env: PORT, HOST, MAX_SESSIONS (default 4), START_URL (default https://example.com),
//        PLAYER_FILE (the packaged player page to serve at /, default ../player/browser.html, built by scripts/run-local.sh),
//        BENCH_FILE (the packaged pen speed test served at /bench, default ../player/bench.html, see docs/bench.md),
//        SETTLE_MS (600; 0 = off) idle time before drawing changed pixels a second time to remove faint burn-in,
//        ALLOW_PRIVATE=1 (dev only: lets the browser reach localhost / private networks)
//
// The same port serves the player page over HTTP, so you can just open http://<host>:<port>/ and it connects back to
// where it was loaded from (ws:// or wss:// automatically). Running on a remote machine? Keep HOST=127.0.0.1 and use an
// SSH tunnel:  ssh -L 9080:127.0.0.1:9080 <remote>   then open http://127.0.0.1:9080/ on your own computer.
//
// Point the project at it with ?cloud_host=ws://127.0.0.1:9080 (turbowarp.org) or by packaging the .sb3 with
// tools/package/package.mjs. For a hosted deployment put this behind a TLS proxy (wss://) and add an egress firewall.

import { fileURLToPath } from 'node:url';
import { startCloudServer } from './cloud.js';
import { LiveSession } from './live.js';
import { createPlayerHandler } from './player.js';
import { closeBrowser } from './session.js';

const port = Number(process.env.PORT ?? 9080);
const host = process.env.HOST ?? '127.0.0.1';
const maxSessions = Number(process.env.MAX_SESSIONS ?? 4);
const startUrl = process.env.START_URL ?? 'https://example.com';
const allowPrivateNetworks = process.env.ALLOW_PRIVATE === '1';
const verbose = process.env.VERBOSE === '1';
const settleMs = Number(process.env.SETTLE_MS ?? 600); // 0 disables the idle "settle pass" that removes faint burn-in
const playerFile = process.env.PLAYER_FILE ?? fileURLToPath(new URL('../../player/browser.html', import.meta.url));
const benchFile = process.env.BENCH_FILE ?? fileURLToPath(new URL('../../player/bench.html', import.meta.url));

let active = 0;
const server = await startCloudServer({
  port,
  host,
  httpHandler: createPlayerHandler(playerFile, benchFile),
  onConnection: (conn) => {
    if (active >= maxSessions) {
      conn.close(4003, 'server full'); // 4003 = "overloaded": the Scratch/TurboWarp client does not retry
      return;
    }
    active++;
    const id = Math.random().toString(36).slice(2, 7);
    console.log(`[${id}] connected (${active}/${maxSessions})`);
    const live = new LiveSession(conn, {
      startUrl,
      settleMs,
      sessionOptions: { allowPrivateNetworks },
      log: verbose ? (...a) => console.log(`[${id}]`, ...a) : undefined,
    });
    conn.on('close', () => {
      active--;
      console.log(`[${id}] closed after ${live.stats.frames} frames, ${(live.stats.digits / 1e6).toFixed(2)}M digits`);
    });
  },
});

console.log(`scratch-browser server listening on ${host}:${server.port}  (max ${maxSessions} sessions, start page ${startUrl})`);
console.log(`  player page:  http://${host === '0.0.0.0' ? '<this-machine>' : host}:${server.port}/`);
console.log(`  pen speed test (measures YOUR browser's GPU, no WebSocket needed):  http://${host === '0.0.0.0' ? '<this-machine>' : host}:${server.port}/bench`);
if (host === '127.0.0.1' || host === 'localhost') {
  console.log('  only reachable from this machine. From another computer use an SSH tunnel:');
  console.log(`    ssh -L ${server.port}:127.0.0.1:${server.port} <this-machine>   then open http://127.0.0.1:${server.port}/`);
} else {
  console.log('  WARNING: listening on the network. Anyone who can reach this port can use the browser. Put it behind a login/VPN.');
}
if (allowPrivateNetworks) console.log('WARNING: ALLOW_PRIVATE=1, the browser can reach private networks. Dev only.');

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await server.close();
    await closeBrowser();
    process.exit(0);
  });
}
