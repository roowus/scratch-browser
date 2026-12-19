// The Scratch-cloud claim bridge (docs/scratch-bridge.md): relays a tiny claim handshake between
// the project on its PLAIN link and the scratch-browser server, so a visitor gets a personal
// /play/<token> link without ever reaching our server. ONE channel is listened to:
//
//   - PLAIN turbowarp.org/<id> (no ?cloud_host): TurboWarp's default cloud server for Scratch-id
//     projects, wss://clouddata.turbowarp.org — anonymous writes allowed, a browser User-Agent
//     REQUIRED (the server closes 4006 without one), and the CURRENT stored values are PUSHED to
//     a client right after its handshake, which the connect grace below swallows.
//
//   project (any visitor)  --cloud "cq"-->  clouddata.turbowarp.org  --WS push-->  this bridge
//   this bridge  --HTTP /bridge/mint-->     the scratch-browser server (the SAME claim store the
//                                           /claim page and the `c` event use; no second mint)
//   this bridge  --cloud "cr"-->            the same cloud  --WS push-->  every viewer's project,
//                                           which matches its nonce, decodes and lists the links.
//
// One mint per nonce (the registry); the project's ~3 s retries are deduped by the same registry.
//
// The bridge needs NO Scratch account at all: the TurboWarp channel only asks for a handshake
// "user" obeying Scratch's username rules (non-empty, ≤ 20 chars — "" and longer names are closed
// 4002), and writes from any name are accepted for Scratch-id projects. The old
// clouddata.scratch.mit.edu channel
// (which needed the operator's -Myths- session and whose writes Scratch's anti-bot kept dropping)
// was removed together with the project's Scratch-side claim flow (the Scratch page now shows a
// static "Run the browser on TurboWarp" instruction screen instead).
//
// Run standalone:  node server/src/scratch-bridge.js   (env below; deployed as the compose
// "bridge" profile service, deploy/README.md "The claim bridge").
//
// Env:
//   BRIDGE_URL                 base of the scratch-browser server (default http://127.0.0.1:9080;
//                              in compose: http://app:9080)
//   BRIDGE_SECRET              shared secret for /bridge/mint (REQUIRED; the server must be
//                              started with the same value)
//   BRIDGE_USER                the handshake username (default "scratch-browser"; must satisfy
//                              Scratch's username rules — non-empty, ≤ 20 chars, else closed 4002)
//   SCRATCH_PROJECT_ID         the project to listen on (default 1452639247)
//   WILDCARD_BASE              domain carrying <token>.<base> claim hosts (default
//                              scratch-browser.roow.us) — used to build the links
//   PUBLIC_URL                 scheme+host for the mirror links (default https://<WILDCARD_BASE>)
//   TURBOWARP_PROJECT_ID       project id in the TurboWarp links (default 1452639247)
//   BRIDGE_CLAIM_TTL_MINUTES   TTL of minted tokens, minutes (default 30, like AUTO_CLAIM_TTL_MIN)
//   BRIDGE_NONCE_TTL_SECONDS   how long a seen nonce stays remembered (default 300)
//   BRIDGE_WRITE_INTERVAL_MS   minimum spacing between cloud writes (default 600; verified live
//                              2026-12 against clouddata.turbowarp.org: every write delivered in
//                              order at 0.6 s spacing; ~200 ms reorders, 50 ms loses writes)
//   TW_CLOUD_URL               TurboWarp wss endpoint (default wss://clouddata.turbowarp.org)

import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import {
  encode, parseClaimRequest, chunkAnswer, encodeBusyAnswer,
} from './scratch-bridge-codec.js';
import { claimLinks } from './claim.js';

export const TW_CLOUD_URL = process.env.TW_CLOUD_URL ?? 'wss://clouddata.turbowarp.org';
export const TW_ORIGIN = 'https://turbowarp.org';
export const CQ_VAR_DEFAULT = '☁ cq';
export const CR_VAR_DEFAULT = '☁ cr';
// TurboWarp's cloud server REQUIRES a browser-looking User-Agent (it closes the socket 4006 with
// a plain library UA — verified live 2026-12, docs.turbowarp.org/cloud-variables#advanced).
export const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
// The clouddata handshake needs a "user" that satisfies Scratch's username rules: non-empty and
// AT MOST 20 characters (verified live 2026-12: "" and a 22-char name are both closed 4002; any
// short string works — TurboWarp attributes nothing). Keep the default short.
export const BRIDGE_USER_DEFAULT = 'scratch-browser';

const log2 = (...a) => console.log(new Date().toISOString(), ...a);

// --------------------------------------------------------------------------- nonce registry
/**
 * Nonces the bridge has answered (or refused) recently. The project re-sends its claim request
 * every few seconds until the answer shows up, and several visitors write the SAME shared `cq`
 * variable, so dedupe by nonce is what keeps one claim = one answer. Entries expire (default
 * 5 min) so a visitor who never saw the answer can simply try again with the same or a new nonce.
 */
export function createClaimRegistry({ ttlMs = 300_000, now = Date.now } = {}) {
  const seen = new Map(); // nonce -> expiry timestamp
  return {
    /** True when this nonce was registered before and has not expired yet. */
    alreadyAnswered(nonce) {
      const t = now();
      for (const [n, exp] of seen) if (t >= exp) seen.delete(n);
      return seen.has(nonce);
    },
    /** Register a nonce as answered. Returns false if it was already registered. */
    register(nonce) {
      if (this.alreadyAnswered(nonce)) return false;
      seen.set(nonce, now() + ttlMs);
      return true;
    },
    forget(nonce) {
      seen.delete(nonce);
    },
    get size() {
      return seen.size;
    },
  };
}

// --------------------------------------------------------------------------- write pacer
/**
 * TurboWarp's default cloud drops writes that come too fast on one variable. The queue serializes
 * every `cr` write the bridge wants to make and spaces them out; a chunked answer therefore
 * arrives over a few seconds and the project (polling every frame) sees each part. `write(value)`
 * must return a promise resolving when the write was handed to the socket.
 */
export function createWriteQueue({ write, minIntervalMs = 600, now = Date.now } = {}) {
  const queue = [];
  let lastWriteAt = -Infinity;
  let draining = false;
  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0) {
        const wait = minIntervalMs - (now() - lastWriteAt);
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        const value = queue.shift();
        await write(value);
        lastWriteAt = now();
      }
    } finally {
      draining = false;
    }
  };
  return {
    push(value) {
      queue.push(value);
      drain().catch((e) => log2('write queue error:', e?.message ?? e));
    },
    get pending() {
      return queue.length;
    },
  };
}

// --------------------------------------------------------------------------- answer builder
/**
 * The full `cr` writes for one answered claim: the TurboWarp link (chunked) FIRST, then the hosted
 * mirror link (chunked) -- the project fills its `copy_link` list in answer order, so the
 * TurboWarp link is item 1 and the mirror item 2. `updates` is what claimLinks() built.
 */
export function answersForClaim({ nonce, updates, crVar = CR_VAR_DEFAULT }) {
  if (!updates || updates.length === 0) throw new Error('bridge: no links to send');
  const mirror = updates.find(([name]) => name === '☁ link')?.[1];
  const turbo = updates.find(([name]) => name === '☁ l2')?.[1] ?? null;
  if (!mirror) throw new Error('bridge: claimLinks produced no ☁ link');
  const writes = [];
  if (turbo) {
    for (const value of chunkAnswer('link', nonce, turbo)) writes.push([crVar, value]);
  }
  for (const value of chunkAnswer('mirror', nonce, mirror)) writes.push([crVar, value]);
  return writes;
}

// --------------------------------------------------------------------------- clouddata client
/**
 * Minimal clouddata client for TurboWarp's default cloud (wss://clouddata.turbowarp.org).
 * Protocol (verified live, 2026-12; mirrors scratch-gui's CloudProvider): every text frame is ONE
 * newline-terminated JSON object — the trailing "\n" is REQUIRED, the server silently drops
 * unterminated messages. On open: {"method":"handshake","user":...,"project_id":"..."}; sets are
 * {"method":"set","user":...,"project_id":...,"name":"☁ var","value":"..."}. The server pushes other
 * clients' sets as {"method":"set","project_id":...,"name":...,"value":...} (no user field), and it
 * does NOT echo your own writes back to you.
 *
 * TurboWarp-specific quirks this client handles: the CURRENT STORED VALUES of the project's
 * variables are PUSHED to a client right after its handshake (so a reconnect would replay a stale
 * claim request — `connectGraceMs` swallows `cq` writes for this long after the socket opens; a
 * LIVE visitor re-writes its claim every ~3 s, so nothing real is lost), and a handshake frame
 * arriving a SECOND time CLOSES the connection (4000) — so no periodic handshake: TurboWarp keeps
 * the socket alive with WebSocket pings, which `ws` answers automatically (verified live 2026-12).
 */
export function createCloudClient({
  user, projectId, cqVar = CQ_VAR_DEFAULT, onClaimRequest, onLog = log2,
  connectUrl = TW_CLOUD_URL, WebSocketImpl = WebSocket,
  origin = TW_ORIGIN, userAgent = BROWSER_UA,
  connectGraceMs = 2_500, handshakeIntervalMs = 0,
} = {}) {
  let ws = null;
  let closed = false;
  let reconnectTimer = null;
  let handshakeTimer = null;
  let attempts = 0;
  let openedAt = 0; // Date.now() of the last 'open': the connect grace is measured from here
  let ignoredStored = 0;

  const handshake = () => {
    try {
      ws.send(JSON.stringify({ method: 'handshake', user, project_id: String(projectId) }) + '\n');
    } catch { /* closing anyway; the close handler reconnects */ }
  };

  const open = () => {
    if (closed) return;
    attempts++;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempts, 5)) * (0.5 + Math.random() / 2);
    ws = new WebSocketImpl(connectUrl, { headers: { Origin: origin, 'User-Agent': userAgent } });
    ws.on('open', () => {
      attempts = 0;
      openedAt = Date.now();
      ignoredStored = 0;
      onLog(`connected to ${connectUrl} (project ${projectId}, user ${user})`);
      handshake();
      // handshakeIntervalMs stays 0 on TurboWarp: a repeat handshake CLOSES the socket (4000);
      // WebSocket pings keep it alive. The knob exists only for tests / other clouddata servers.
      if (handshakeIntervalMs > 0) {
        handshakeTimer = setInterval(handshake, handshakeIntervalMs);
        handshakeTimer.unref?.();
      }
    });
    ws.on('message', (data) => {
      for (const line of data.toString().split('\n')) {
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          onLog('clouddata: unparseable frame', line.slice(0, 80));
          continue;
        }
        if (msg?.method === 'set' && msg.name === cqVar && typeof msg.value === 'string' && typeof onClaimRequest === 'function') {
          if (connectGraceMs > 0 && Date.now() - openedAt < connectGraceMs) {
            // TurboWarp replays the STORED variable values right after the handshake: a stale claim
            // request, not a live one. The project re-writes its claim every ~3 s, so ignoring this
            // burst loses nothing — and keeps a bridge restart from re-minting an old claim.
            ignoredStored++;
            onLog(`clouddata: ignoring stored cq value(s) during the connect grace (${ignoredStored})`);
            continue;
          }
          try {
            const claim = parseClaimRequest(msg.value);
            if (claim) onClaimRequest(claim.nonce);
          } catch (e) {
            onLog('claim handling error:', e?.message ?? e);
          }
        }
      }
    });
    ws.on('close', (code) => {
      clearInterval(handshakeTimer);
      ws = null;
      if (closed) return;
      onLog(`clouddata closed (${code}); reconnecting in ~${Math.round(delay / 1000)} s`);
      reconnectTimer = setTimeout(open, delay);
      reconnectTimer.unref?.();
    });
    ws.on('error', (e) => onLog('clouddata error:', e?.message ?? e));
  };

  return {
    open,
    close() {
      closed = true;
      clearTimeout(reconnectTimer);
      clearInterval(handshakeTimer);
      try { ws?.close(); } catch { /* already closed */ }
    },
    /** Send one raw clouddata frame (used by the write queue and the tests). */
    send(obj) {
      if (ws && ws.readyState === 1) ws.send(JSON.stringify({ user, project_id: String(projectId), ...obj }) + '\n');
    },
    get connected() {
      return ws !== null && ws.readyState === 1;
    },
  };
}

// --------------------------------------------------------------------------- orchestration
/**
 * Wires the pieces together: claim requests -> dedupe -> mint -> paced answer writes.
 * `send(write)` hands one `[name, value]` write to the paced queue. The nonce registry dedupes
 * the project's ~3 s retries (one claim = one mint); registry forgets a nonce after its TTL so a
 * visitor who missed the answer can simply try again. Separate from startBridge so the tests can
 * drive it with a fake clouddata + a fake mint.
 */
export function createBridge({ registry, send, mint, crVar = CR_VAR_DEFAULT, answersFor = answersForClaim, onLog = log2 } = {}) {
  const route = send ?? ((write) => { throw new Error('bridge: no send/queue configured'); });
  return {
    /** One `cq` claim request (an 8-digit nonce) seen on the cloud. */
    async claim(nonce) {
      if (!registry.register(nonce)) {
        onLog(`claim ${nonce}: already answered (the project retries; no second mint)`);
        return;
      }
      let result;
      try {
        result = await mint(nonce);
      } catch (e) {
        onLog(`claim ${nonce}: mint failed (${e?.message ?? e}) — the visitor retries with a fresh nonce`);
        registry.forget(nonce);
        return;
      }
      let writes;
      if (!result.ok) {
        // The honest busy answer (docs/scratch-bridge.md): one write carrying the counts the server
        // refused with (free/capacity, e.g. "0/2 sessions free - try again in ~30 s"); the legacy
        // 26-digit shape when the server did not send counts. Nothing is minted.
        const counts = Number.isInteger(result.free) && Number.isInteger(result.capacity)
          ? ` (${result.free}/${result.capacity} free)`
          : '';
        onLog(`claim ${nonce}: all sessions busy${counts} (retry in ~${Math.round((result.retryMs ?? 30_000) / 1000)} s)`);
        writes = [[crVar, encodeBusyAnswer(nonce, result.free, result.capacity)]];
      } else {
        writes = answersFor({ nonce, updates: result.updates, crVar });
        onLog(`claim ${nonce}: minted -> ${writes.length} cloud write(s) queued`);
      }
      for (const w of writes) route(w);
    },
  };
}

// --------------------------------------------------------------------------- main
export async function startBridge(config = {}) {
  const env = config.env ?? process.env;
  const bridgeSecret = env.BRIDGE_SECRET;
  if (!bridgeSecret) throw new Error('bridge: BRIDGE_SECRET is required (the server refuses /bridge/mint without it)');
  const bridgeUrl = (env.BRIDGE_URL ?? 'http://127.0.0.1:9080').replace(/\/+$/, '');
  const projectId = env.SCRATCH_PROJECT_ID ?? '1452639247';
  const wildcardBase = env.WILDCARD_BASE ?? 'scratch-browser.roow.us';
  // An EMPTY PUBLIC_URL (compose: `${PUBLIC_URL:-}`) must fall back to the https wildcard base,
  // not ride through as "": it prefixes the mirror link, and an empty base would hand visitors the
  // bare PATH "/play/<token>" (seen live 2026-12). ?? does not catch "", hence the ||.
  const linkBase = (env.PUBLIC_URL ?? '').trim() || `https://${wildcardBase}`;
  const turboProjectId = env.TURBOWARP_PROJECT_ID ?? projectId;
  const ttlMinutes = Number(env.BRIDGE_CLAIM_TTL_MINUTES ?? 30) || 30;
  const cqVar = env.SCRATCH_CQ_VAR ?? CQ_VAR_DEFAULT;
  const crVar = env.SCRATCH_CR_VAR ?? CR_VAR_DEFAULT;
  // Any non-empty username works on TurboWarp's default cloud; an empty one is closed (4002).
  const user = (env.BRIDGE_USER ?? '').trim() || BRIDGE_USER_DEFAULT;

  const registry = createClaimRegistry({ ttlMs: (Number(env.BRIDGE_NONCE_TTL_SECONDS ?? 300) || 300) * 1000 });
  const mint = async (nonce) => {
    void nonce;
    const res = await fetch(`${bridgeUrl}/bridge/mint?ttl=${ttlMinutes}`, {
      method: 'POST',
      headers: { 'x-bridge-secret': bridgeSecret },
    });
    if (!res.ok) throw new Error(`/bridge/mint HTTP ${res.status}`);
    const body = await res.json();
    if (!body.ok) {
      // The busy reply carries the slot counts the screen shows ("0/2 sessions free"): null when
      // an older server omits them (the busy answer then stays the legacy 26-digit shape).
      return {
        ok: false,
        retryMs: body.retryMs ?? 30_000,
        free: Number.isInteger(body.free) ? body.free : null,
        capacity: Number.isInteger(body.capacity) ? body.capacity : null,
      };
    }
    // The links are built by the SAME helper the server uses for the auto-claim and the `c` event
    // (server/src/claim.js claimLinks): one link shape everywhere.
    return {
      ok: true,
      updates: claimLinks(body.token, { linkBase, wildcardBase, turboProjectId }),
      expiresAt: body.expiresAt,
    };
  };

  const twUrl = env.TW_CLOUD_URL === '' ? TW_CLOUD_URL : (env.TW_CLOUD_URL ?? TW_CLOUD_URL);
  // One paced write queue (BRIDGE_WRITE_INTERVAL_MS, default 600 ms — verified live 2026-12 with
  // two connections against clouddata.turbowarp.org: every write delivered, in order, at 0.6 s
  // spacing; ~200 ms reorders and 50 ms spacing loses writes, so 600 ms keeps a 3x margin).
  const writeIntervalMs = Number(env.BRIDGE_WRITE_INTERVAL_MS ?? 600) || 600;
  let client; // captured by the queue's write closure below
  const queue = createWriteQueue({
    minIntervalMs: writeIntervalMs,
    write: ([name, value]) => new Promise((resolve) => {
      client.send({ method: 'set', name, value });
      log2(`wrote ${name} = ${value.slice(0, 60)}${value.length > 60 ? `... (${value.length} chars)` : ''}`);
      setTimeout(resolve, 50); // the next queued write re-evaluates the pacing clock
    }),
  });
  client = createCloudClient({
    user, projectId, cqVar,
    connectUrl: twUrl,
    connectGraceMs: 2_500, // TurboWarp pushes the stored cq values right after the handshake
    handshakeIntervalMs: 0, // a repeat handshake CLOSES the TurboWarp socket (4000) - ws pings keep it alive
    onClaimRequest: (nonce) => bridge.claim(nonce).catch((e) => log2('claim error:', e?.message ?? e)),
  });

  const bridge = createBridge({ registry, mint, crVar, send: (write) => queue.push(write) });

  client.open();
  log2(`scratch-bridge up: listening on ${cqVar} of project ${projectId} on ${twUrl} (user ${user}), answering on ${crVar}; mints via ${bridgeUrl} (TTL ${ttlMinutes} min, nonce TTL 5 min, write pacing >= ${writeIntervalMs} ms). No Scratch account: the TurboWarp default cloud only needs a non-empty handshake username.`);
  return { clients: [client], queues: new Map([['turbowarp', queue]]), registry, bridge };
}

// --- main ---------------------------------------------------------------------------------------------
// Run when executed DIRECTLY (the compose "bridge" service command is `node server/src/scratch-bridge.js`);
// inert when imported (the tests drive startBridge/createBridge with a mock clouddata + a fake mint).
// A missing BRIDGE_SECRET exits 1 so `docker compose logs bridge` shows WHY.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startBridge().catch((e) => {
    log2('scratch-bridge failed:', e?.message ?? e);
    process.exit(1);
  });
}
