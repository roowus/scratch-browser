// Scratch Browser server. One private headless-Chromium session per connected Scratch project.
//
//   cd server && npm start                       # listens on ws://127.0.0.1:9080
//   env: PORT, HOST, MAX_SESSIONS (default 4), START_URL (default https://example.com),
//        PLAYER_FILE (the packaged player page to serve at /, default ../player/browser.html, built by scripts/run-local.sh),
//        BENCH_FILE (the packaged pen speed test served at /bench, default ../player/bench.html, see docs/bench.md),
//        SETTLE_MS (600; 0 = off) idle time before drawing changed pixels a second time to remove faint burn-in,
//        REPAIR_MS (3000; 0 = off) idle time before re-sending the current picture for every pixel changed since the
//        last repair -- the settle pass only revisits recently-touched pixels, this heals ghosts that accumulated earlier
//        (a region over ~60% of the frame re-sends the whole frame once instead -- docs/perf.md "Idle repair"),
//        SCREENCAST=1 (push-based capture: Chromium streams lossless frames instead of 50 ms polling + screenshots, see docs/capture-and-compression.md),
//        SCREENCAST_MIN_MS (default 0; with SCREENCAST=1 take frames at most this often, 33 = 30 per second; caps the CPU an endless animation costs),
//        WS_DEFLATE=1 (permessage-deflate towards the browser, 3.4x fewer bytes for pixel frames; level 1, 1 KB window, at most 2 compressions at a time),
//        VIDEO_AUTO (REMOVED: quality is the user's choice only -- the Video button and the settings menu; see docs/video-mode.md),
//        CLAIMS=1 (host it for strangers: a /claim page hands out personal /play/<token> links and only tokened
//        connections get a session; CLAIM_TTL_HOURS 2, CLAIM_GRACE_SECONDS 60, CLAIM_RESERVE 0 -- docs/claiming.md),
//        WILDCARD_BASE (default scratch-browser.roow.us): with CLAIMS=1, a connection whose Host header is
//        <key>.<WILDCARD_BASE> presents <key> as its claim token (the key travels IN THE HOSTNAME), and a
//        tokenless visitor is AUTO-CLAIMED (below). The apex and the reserved "cloud" label are never keys.
//        AUTO_CLAIM_TTL_MIN (default 0 = OFF; the alternative flow): minutes a token lives when the server
//        AUTO-MINTS it for a tokenless connection that arrives while a slot is free -- zero clicks for the
//        visitor, and the short TTL is the anti-hogging window (hand-claimed links keep CLAIM_TTL_HOURS).
//        OFF in the shipped flow ON PURPOSE (docs/claiming.md "The two interfaces"): a keyless connection
//        must NOT mint -- claiming happens exclusively through the claim bridge on the PLAIN links
//        (turbowarp.org/<id> / scratch.mit.edu/projects/<id>) and the /claim page; only connections that
//        already carry a key (in the hostname) are admitted. Set AUTO_CLAIM_TTL_MIN explicitly to use it.
//        TURBOWARP_PROJECT_ID (default 1452639247): the project in the TurboWarp share links
//        (turbowarp.org/<id>?cloud_host=wss://<token>.<WILDCARD_BASE>) sent alongside every minted link,
//        ABUSE_CONTACT (a URL or mailto: named in the Via header every outbound page request carries; default
//        "the operator of this service" -- docs/hosting.md "Abuse attribution and response"),
//        ABUSE_LOG (OPT-IN path of a JSONL abuse-forensics log: one line per page request {sessionId, user,
//        host, method, url}, one "nav" line per completed navigation {url, title} and session start/end.
//        OFF by default: it records where EVERY visitor browsed, one
//        shared file -- read the privacy trade-off in server/src/abuse.js and docs/hosting.md before enabling),
//        ABUSE_LOG_MAX_BYTES (default 25 MB, the built-in rotation to <path>.1; 0 = never rotate here, an
//        external logrotate/copytruncate owns the file),
//        PUBLIC_URL (optional; with CLAIMS=1 the scheme+host for the personal links the `c` event mints from inside
//        a connected project, e.g. https://browser.example.com -- default: the connection's Host header),
//        BRIDGE_SECRET (optional; with CLAIMS=1, POST /bridge/mint with the same secret lets the Scratch-cloud
//        claim bridge mint from THIS claim store (docs/scratch-bridge.md); unset or wrong -> the endpoint is 404),
//        HEAP_MB (default 1536, 0 = off): the per-page JS heap budget in MB. The page's V8 cap is 1.25x this; the watchdog
//        closes the session gracefully when the heap passes it. Raise for media (YouTube grows past 768 MB in a long watch),
//        size MAX_SESSIONS to the container: ~MAX_SESSIONS x (1.25 x HEAP_MB + ~0.7 GB), see server/src/session.js heapMb()),
//
// The same port serves the player page over HTTP, so you can just open http://<host>:<port>/ and it connects back to
// where it was loaded from (ws:// or wss:// automatically). Running on a remote machine? Keep HOST=127.0.0.1 and use an
// SSH tunnel:  ssh -L 9080:127.0.0.1:9080 <remote>   then open http://127.0.0.1:9080/ on your own computer.
//
// Point the project at it with ?cloud_host=ws://127.0.0.1:9080 (turbowarp.org) or by packaging the .sb3 with
// tools/package/package.mjs. For a hosted deployment put this behind a TLS proxy (wss://) and add an egress firewall.

import { fileURLToPath } from 'node:url';
import { abuseContact, ABUSE_LOG_MAX_BYTES, createAbuseLog, viaValue } from './abuse.js';
import { startCloudServer } from './cloud.js';
import { admitConnection, claimFromProject, createClaimHandler, createClaimStore } from './claim.js';
import { LiveSession } from './live.js';
import { createPlayerHandler } from './player.js';
import { BrowserSession, closeBrowser, heapMb } from './session.js';

// Only imported (and only present at all) when AUDIO=1: the browser-audio side channel.
let startAudioServer, attachAudioHub, audioCaptureMakeSession;
if (process.env.AUDIO === '1') ({ startAudioServer, attachAudioHub, audioCaptureMakeSession } = await import('./audio.js'));

const port = Number(process.env.PORT ?? 9080);
const host = process.env.HOST ?? '127.0.0.1';
const maxSessions = Number(process.env.MAX_SESSIONS ?? 4);
const startUrl = process.env.START_URL ?? 'https://example.com';
const allowPrivateNetworks = process.env.ALLOW_PRIVATE === '1';
const verbose = process.env.VERBOSE === '1';
const screencast = process.env.SCREENCAST === '1';
const screencastMinFrameMs = Number(process.env.SCREENCAST_MIN_MS ?? 0);
const perMessageDeflate = process.env.WS_DEFLATE === '1';
const settleMs = Number(process.env.SETTLE_MS ?? 600); // 0 disables the idle "settle pass" that removes faint burn-in
const repairMs = Number(process.env.REPAIR_MS ?? 3000); // 0 disables the slower idle repair (docs/perf.md "Idle repair")
const playerFile = process.env.PLAYER_FILE ?? fileURLToPath(new URL('../../player/browser.html', import.meta.url));
const benchFile = process.env.BENCH_FILE ?? fileURLToPath(new URL('../../player/bench.html', import.meta.url));
// Optional browser-audio side channel (docs/audio-impl.md): OFF by default, AUDIO=1 to enable.
const audioEnabled = process.env.AUDIO === '1';

// Abuse attribution (docs/hosting.md "Abuse attribution and response"). Egress marking (Via +
// X-Scratch-Browser-Session) is always on; the JSONL forensics log only when ABUSE_LOG names a path.
const abuseLogPath = process.env.ABUSE_LOG || null;
// ABUSE_LOG_MAX_BYTES: override the built-in 25 MB rotation (0 = never rotate here — a deployment
// that hands the file to logrotate/copytruncate instead, so the two rotators never fight).
// Empty/unset/invalid = the built-in 25 MB.
const abuseLogRaw = (process.env.ABUSE_LOG_MAX_BYTES ?? '').trim();
const abuseLogMaxBytes =
  abuseLogRaw === '' || !Number.isFinite(Number(abuseLogRaw)) ? ABUSE_LOG_MAX_BYTES : Math.max(0, Number(abuseLogRaw));
const abuse = abuseLogPath ? createAbuseLog(abuseLogPath, { maxBytes: abuseLogMaxBytes }) : null;

// The claim-a-slot gate (docs/claiming.md): OFF by default (local/SSH use, no tokens needed).
// CLAIMS=1 turns the server into the public website: /claim hands out personal /play/<token>
// links and only tokened connections get a session.
const claimsEnabled = process.env.CLAIMS === '1';
// Scheme + host for the personal links minted from inside a connected project (the `c` event,
// docs/claiming.md); default: the connection's Host header (see linkBaseUrl in server/src/claim.js).
const publicUrl = process.env.PUBLIC_URL;
// The key-in-the-hostname admission + auto-claim (docs/claiming.md): the wildcard base the service is
// published under, how long an auto-minted token lives (0 = auto-claim off), and which TurboWarp
// project the share links point at.
const wildcardBase = (process.env.WILDCARD_BASE ?? 'scratch-browser.roow.us').trim();
const autoClaimTtlMs = Number(process.env.AUTO_CLAIM_TTL_MIN ?? 0) * 60_000;
const turboProjectId = process.env.TURBOWARP_PROJECT_ID ?? '1452639247';
const claimStore = claimsEnabled
  ? createClaimStore({
      capacity: Math.max(0, maxSessions - Number(process.env.CLAIM_RESERVE ?? 0)),
      ttlMs: Number(process.env.CLAIM_TTL_HOURS ?? 2) * 3_600_000,
      graceMs: Number(process.env.CLAIM_GRACE_SECONDS ?? 60) * 1000,
    })
  : null;
if (claimStore && claimStore.capacity === 0) console.log('WARNING: CLAIM_RESERVE ate every slot, so nobody can claim a session');

let active = 0;
const server = await startCloudServer({
  port,
  host,
  perMessageDeflate,
  httpHandler: claimStore
    ? createClaimHandler({ store: claimStore, fallback: createPlayerHandler(playerFile, benchFile), playerFile, bridgeSecret: process.env.BRIDGE_SECRET, log: (m) => console.log(`[claim] ${m}`) })
    : createPlayerHandler(playerFile, benchFile),
  onConnection: (conn) => {
    // CLAIMS=1: only connections carrying a valid claim get this far -- via ?t=, via the Host header
    // (<key>.<WILDCARD_BASE>), or freshly AUTO-CLAIMED when they arrive tokenless with a slot free
    // (docs/claiming.md). admitConnection returns the token it was admitted with, or false.
    const admitted = claimStore
      ? admitConnection(claimStore, conn, { log: (m) => console.log(m), wildcardBase, autoTtlMs: autoClaimTtlMs, publicUrl, turboProjectId })
      : true;
    if (!admitted) return;
    if (active >= maxSessions) {
      // Say WHY before closing: the project shows `st` in its URL field, so a refused client sees "server full" instead of
      // staring at "waiting for the browser server" forever. 4003 = "overloaded": the Scratch/TurboWarp client does not retry.
      console.log(`refused a connection: ${active}/${maxSessions} sessions in use`);
      conn.send([['☁ st', `server full (${active}/${maxSessions} sessions in use)`]]);
      setTimeout(() => conn.close(4003, 'server full'), 2000);
      return;
    }
    active++;
    const id = Math.random().toString(36).slice(2, 7);
    console.log(`[${id}] connected (${active}/${maxSessions})`);
    const log = verbose ? (...a) => console.log(`[${id}]`, ...a) : undefined;
    // The claim token this connection was ADMITTED with (admitConnection already validated it: query
    // param, hostname, or freshly auto-minted); only its first 6 characters ever reach the abuse log,
    // so the file cannot be replayed against /play/.
    const token = claimStore ? admitted : null;
    // The `c` claim event (docs/claiming.md "Claim from within the project"): a connected project asks
    // for a fresh personal link to share. Only with the claim gate on; without it a bare `c` is ignored.
    const onClaim = claimStore
      ? () => claimFromProject(claimStore, conn, conn.request, { publicUrl, wildcardBase, turboProjectId, log: (m) => console.log(`[${id}] ${m}`) })
      : undefined;
    const live = new LiveSession(conn, {
      startUrl,
      settleMs,
      repairMs,
      onClaim,
      sessionId: id,
      token,
      abuse,
      ...(audio ? { makeSession: audioCaptureMakeSession(BrowserSession, audio.hub, id, log) } : {}),
      sessionOptions: { allowPrivateNetworks, screencast, screencastMinFrameMs },
      log,
    });
    conn.on('close', () => {
      active--;
      console.log(`[${id}] closed after ${live.stats.frames} frames, ${(live.stats.digits / 1e6).toFixed(2)}M digits`);
    });
  },
});
// AUDIO=1: capture each session's page audio; the side channel shares the MAIN port at the /audio path (the standalone
// startAudioServer({port}) mode stays for tests).
const audio = audioEnabled ? attachAudioHub(server.httpServer) : null;
if (audio) console.log(`  audio side channel: ws(s)://<host>:${server.port}/audio`);
console.log(`scratch-browser server listening on ${host}:${server.port}  (max ${maxSessions} sessions, start page ${startUrl})`);
console.log(`  capture: ${screencast ? 'screencast (pushed frames)' : 'polling + screenshots'}, websocket compression: ${perMessageDeflate ? 'on' : 'off'}`);
console.log(`  egress marking: Via: ${viaValue(abuseContact())} + X-Scratch-Browser-Session on every page request (docs/hosting.md)`);
if (abuse) {
  console.log(`  abuse audit log: ${abuseLogPath} (ABUSE_LOG, one JSON line per page request; privacy trade-off in server/src/abuse.js)`);
  if (!claimsEnabled) console.log('    note: the claim gate is OFF, so session lines carry no token and users are self-reported names only');
}
if (claimStore) {
  console.log(`  claim gate: ON - visitors claim a session at http://${host === '0.0.0.0' ? '<this-machine>' : host}:${server.port}/claim`);
  console.log(`    slots for claiming: ${claimStore.capacity} of ${maxSessions} (CLAIM_RESERVE), token TTL ${Math.round(Number(process.env.CLAIM_TTL_HOURS ?? 2))} h, reload grace ${Number(process.env.CLAIM_GRACE_SECONDS ?? 60)} s`);
  console.log(`    hostname keys: <token>.${wildcardBase} (WILDCARD_BASE; apex and "cloud" reserved), auto-claim ${autoClaimTtlMs > 0 ? `ON (${Math.round(autoClaimTtlMs / 60_000)} min TTL, AUTO_CLAIM_TTL_MIN)` : 'OFF (AUTO_CLAIM_TTL_MIN=0)'}, TurboWarp links point at project ${turboProjectId}`);
}
if (audio) console.log(`  audio side channel: ws://${host}:${audio.port}/audio (AUDIO=1, docs/audio-impl.md)`);
console.log(`  page heap: ${heapMb() > 0 ? `${heapMb()} MB budget (V8 cap ${Math.round(heapMb() * 1.25)} MB)` : 'unlimited'} per session (HEAP_MB)`);
console.log(`  player page:  http://${host === '0.0.0.0' ? '<this-machine>' : host}:${server.port}/`);
console.log(`  pen speed test (measures YOUR browser's GPU, no WebSocket needed):  http://${host === '0.0.0.0' ? '<this-machine>' : host}:${server.port}/bench`);
if (host === '127.0.0.1' || host === 'localhost') {
  console.log('  only reachable from this machine. From another computer use an SSH tunnel:');
  console.log(`    ssh -L ${server.port}:127.0.0.1:${server.port} <this-machine>   then open http://127.0.0.1:${server.port}/`);
} else {
  console.log('  WARNING: listening on the network. Anyone who can reach this port can use the browser. Put it behind a login/VPN.');
}
if (allowPrivateNetworks) console.log('WARNING: ALLOW_PRIVATE=1, the browser can reach private networks. Dev only.');

if (abuseContact() !== 'the operator of this service') console.log(`  abuse contact (Via header): ${abuseContact()}`);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await server.close();
    if (audio) await audio.close();
    await closeBrowser();
    abuse?.close();
    process.exit(0);
  });
}
