// Scratch Browser server. One private headless-Chromium session per connected Scratch project.
//
//   cd server && npm start                       # listens on ws://127.0.0.1:9080
//   env: PORT, HOST, MAX_SESSIONS (default 4), START_URL (default https://example.com),
//        ALLOW_PRIVATE=1 (dev only: lets the browser reach localhost / private networks)
//
// Point the project at it with ?cloud_host=ws://127.0.0.1:9080 (turbowarp.org) or by packaging the .sb3 with
// tools/package/package.mjs. For a hosted deployment put this behind a TLS proxy (wss://) and add an egress firewall.

import { startCloudServer } from './cloud.js';
import { LiveSession } from './live.js';
import { closeBrowser } from './session.js';

const port = Number(process.env.PORT ?? 9080);
const host = process.env.HOST ?? '127.0.0.1';
const maxSessions = Number(process.env.MAX_SESSIONS ?? 4);
const startUrl = process.env.START_URL ?? 'https://example.com';
const allowPrivateNetworks = process.env.ALLOW_PRIVATE === '1';
const verbose = process.env.VERBOSE === '1';

let active = 0;
const server = await startCloudServer({
  port,
  host,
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
      sessionOptions: { allowPrivateNetworks },
      log: verbose ? (...a) => console.log(`[${id}]`, ...a) : undefined,
    });
    conn.on('close', () => {
      active--;
      console.log(`[${id}] closed after ${live.stats.frames} frames, ${(live.stats.digits / 1e6).toFixed(2)}M digits`);
    });
  },
});

console.log(`scratch-browser server listening on ws://${host}:${server.port}  (max ${maxSessions} sessions, start page ${startUrl})`);
if (allowPrivateNetworks) console.log('WARNING: ALLOW_PRIVATE=1, the browser can reach private networks. Dev only.');

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await server.close();
    await closeBrowser();
    process.exit(0);
  });
}
