// The Scratch-cloud claim bridge (docs/scratch-bridge.md): relays a tiny claim handshake between
// the project on its PLAIN links and the scratch-browser server, so a visitor gets a personal
// /play/<token> link without ever reaching our server. TWO channels are listened to at once:
//
//   - scratch.mit.edu (project 1452639247 there): cloud variables on Scratch's own clouddata,
//     reachable only with a signed-in session (the operator's account, form login or a cookie).
//   - PLAIN turbowarp.org/<id> (no ?cloud_host): TurboWarp's default cloud server for Scratch-id
//     projects, wss://clouddata.turbowarp.org — the same frames (verified live 2026-12), anonymous
//     writes allowed, a browser User-Agent REQUIRED (the server closes 4006 without one), and the
//     CURRENT stored values are PUSHED to a client right after its handshake (Scratch does not do
//     that), which the connect grace below swallows.
//
//   project (any visitor, either channel)  --cloud "cq"-->  clouddata  --WS push-->  this bridge
//   this bridge  --HTTP /bridge/mint-->     the scratch-browser server (the SAME claim store the
//                                           /claim page and the `c` event use; no second mint)
//   this bridge  --cloud "cr"-->            THE SAME channel the request came from  --WS push-->
//                                           every viewer's project on that channel, which matches
//                                           its nonce, decodes and lists the links. A plain-TurboWarp
//                                           visitor cannot see Scratch-cloud writes and vice versa,
//                                           so the answer MUST ride the request's channel; if the
//                                           same nonce shows up on the other channel too (TurboWarp's
//                                           default cloud replicates Scratch's variables one-way),
//                                           the cached answer is replayed there as well.
//
// One mint per nonce across BOTH channels (a shared registry); the answer is cached so a later
// sighting on the other channel replays it without a second mint.
//
// The bridge signs into Scratch with the operator's OWN account (SCRATCH_SESSION cookie, or a
// username/password form login at startup) purely so its writes are attributed; any Scratcher
// account works — it needs no special permission, and the visitor's client does the same thing.
// The TurboWarp channel needs no account at all.
//
// Run standalone:  node server/src/scratch-bridge.js   (env below; deployed as the compose
// "bridge" profile service, deploy/README.md "The Scratch-cloud claim bridge").
//
// Env:
//   BRIDGE_URL                 base of the scratch-browser server (default http://127.0.0.1:9080;
//                              in compose: http://app:9080)
//   BRIDGE_SECRET              shared secret for /bridge/mint (REQUIRED; the server must be
//                              started with the same value)
//   SCRATCH_SESSION            a signed-in scratch.mit.edu cookie line ("scratchsessionsid=...").
//                              When unset, SCRATCH_USERNAME + SCRATCH_PASSWORD are logged in once
//                              at startup (form flow; on a CAPTCHA wall the bridge exits and says so)
//   SCRATCH_USERNAME / SCRATCH_PASSWORD   fallback login when SCRATCH_SESSION is unset
//   SCRATCH_PROJECT_ID         the Scratch project to listen on (default 1452639247)
//   WILDCARD_BASE              domain carrying <token>.<base> claim hosts (default
//                              scratch-browser.roow.us) — used to build the links
//   PUBLIC_URL                 scheme+host for the mirror links (default https://<WILDCARD_BASE>)
//   TURBOWARP_PROJECT_ID       project id in the TurboWarp links (default 1452639247)
//   BRIDGE_CLAIM_TTL_MINUTES   TTL of minted tokens, minutes (default 30, like AUTO_CLAIM_TTL_MIN)
//   BRIDGE_NONCE_TTL_SECONDS   how long a seen nonce stays remembered (default 300)
//   BRIDGE_WRITE_INTERVAL_MS   minimum spacing between SCRATCH-cloud writes (default 1100; Scratch
//                              paces cloud writes — DO NOT go much lower)
//   BRIDGE_TW_WRITE_INTERVAL_MS  the same for the TURBOWARP channel (default 600; verified live
//                              2026-12 against clouddata.turbowarp.org: every write delivered in
//                              order at 0.6 s spacing; ~200 ms reorders, 50 ms loses writes)
//   BRIDGE_ECHO_TIMEOUT_MS     how long a scratch-cloud cr write may wait for its echo on the
//                              monitor connection before the dropped-write WARNING fires (default
//                              10_000; the echo itself was measured ~40 ms live)
//   CLOUD_DATA_URL             Scratch wss endpoint (default wss://clouddata.scratch.mit.edu)
//   TW_CLOUD_URL               TurboWarp wss endpoint (default wss://clouddata.turbowarp.org);
//                              set to "" to listen on the Scratch channel only

import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import {
  encode, parseClaimRequest, chunkAnswer, encodeBusyAnswer,
} from './scratch-bridge-codec.js';
import { claimLinks } from './claim.js';

export const CLOUD_DATA_URL = process.env.CLOUD_DATA_URL ?? 'wss://clouddata.scratch.mit.edu';
export const TW_CLOUD_URL = process.env.TW_CLOUD_URL ?? 'wss://clouddata.turbowarp.org';
export const SCRATCH_ORIGIN = 'https://scratch.mit.edu';
export const TW_ORIGIN = 'https://turbowarp.org';
export const CQ_VAR_DEFAULT = '☁ cq';
export const CR_VAR_DEFAULT = '☁ cr';
// Channel names used in logs and for routing the answers back to the request's channel.
export const CHANNEL_SCRATCH = 'scratch';
export const CHANNEL_TW = 'turbowarp';
// TurboWarp's cloud server REQUIRES a browser-looking User-Agent (it closes the socket 4006 with
// a plain library UA — verified live 2026-12, docs.turbowarp.org/cloud-variables#advanced).
export const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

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
 * Scratch rate-limits cloud writes (roughly one update per second per variable is safe). The
 * queue serializes every `cr` write the bridge wants to make and spaces them out; a chunked
 * answer therefore arrives over a few seconds and the project (polling every frame) sees each
 * part. `write(value)` must return a promise resolving when the write was handed to the socket.
 */
export function createWriteQueue({ write, minIntervalMs = 1100, now = Date.now } = {}) {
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
export function answersForClaim({ nonce, updates, cqVar = CQ_VAR_DEFAULT, crVar = CR_VAR_DEFAULT }) {
  if (!updates || updates.length === 0) throw new Error('bridge: no links to send');
  const mirror = updates.find(([name]) => name === '☁ link')?.[1];
  const turbo = updates.find(([name]) => name === '☁ l2')?.[1] ?? null;
  if (!mirror) throw new Error('bridge: claimLinks produced no ☁ link');
  const writes = [];
  if (turbo) {
    for (const value of chunkAnswer('link', nonce, turbo)) writes.push([crVar, value]);
  }
  for (const value of chunkAnswer('mirror', nonce, mirror)) writes.push([crVar, value]);
  void cqVar;
  return writes;
}

// --------------------------------------------------------------------------- Scratch login
/**
 * Signed-in cookie line for clouddata attribution. SCRATCH_SESSION wins (paste the
 * `scratchsessionsid=...` cookie from a signed-in browser). Otherwise ONE form login: GET the
 * login page for a CSRF cookie, POST the form, then verify server-side that the login page now
 * redirects (a 302 = signed in). A CAPTCHA wall is reported honestly — it is NOT bypassed.
 */
export async function resolveScratchSession({ session, username, password, fetchImpl = fetch } = {}) {
  if (session) {
    const cookie = String(session).trim();
    if (cookie.length > 0) {
      if (!/^[\w-]+=/.test(cookie)) throw new Error('SCRATCH_SESSION should look like "scratchsessionsid=<value>" (a cookie line from a signed-in browser)');
      return cookie;
    }
  }
  if (!username || !password) {
    throw new Error('bridge: no Scratch credentials — set SCRATCH_SESSION (a signed-in cookie line) or SCRATCH_USERNAME + SCRATCH_PASSWORD');
  }
  log2(`logging in to Scratch as ${username}...`);
  const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36 scratch-browser-bridge';
  const jar = new Map(); // cookie name -> value
  const eat = (lines) => {
    for (const c of lines ?? []) {
      const first = c.split(';')[0];
      const i = first.indexOf('=');
      if (i > 0) jar.set(first.slice(0, i), first.slice(i + 1));
    }
  };
  const cookieLine = () => [...jar.entries()].filter(([k]) => k.startsWith('scratch')).map(([k, v]) => `${k}=${v}`).join('; ');
  const page = await fetchImpl(`${SCRATCH_ORIGIN}/accounts/login/`, { headers: { 'User-Agent': UA } });
  eat(page.headers.getSetCookie?.());
  const csrf = jar.get('scratchcsrftoken') ?? '';
  const post = await fetchImpl(`${SCRATCH_ORIGIN}/accounts/login/`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: `${SCRATCH_ORIGIN}/accounts/login/`,
      Origin: SCRATCH_ORIGIN,
      Cookie: cookieLine(),
    },
    body: new URLSearchParams({ username, password, csrfmiddlewaretoken: csrf }).toString(),
  });
  eat(post.headers.getSetCookie?.());
  const captcha = post.headers.get('x-captcha');
  if (captcha) {
    throw new Error(`bridge: Scratch answered the login with an X-Captcha challenge (${captcha}) — solve it once in a browser, then paste THAT session's cookie as SCRATCH_SESSION`);
  }
  if (post.status === 403) {
    throw new Error('bridge: Scratch refused the login form (403, often a CSRF/rate-limit wall from this IP) — sign in once in a browser and set SCRATCH_SESSION to that session cookie instead');
  }
  if (post.status !== 302 && post.status !== 200) {
    throw new Error(`bridge: Scratch login failed (HTTP ${post.status}) — check the credentials or set SCRATCH_SESSION`);
  }
  const cookie = cookieLine();
  if (!/scratchsessionsid=./.test(cookie)) {
    throw new Error('bridge: login did not produce a session cookie — set SCRATCH_SESSION from a signed-in browser instead');
  }
  // Server-side proof: a signed-in visitor is redirected AWAY from the login page.
  const check = await fetchImpl(`${SCRATCH_ORIGIN}/accounts/login/`, { redirect: 'manual', headers: { Cookie: cookieLine(), 'User-Agent': UA } });
  if (check.status !== 302) {
    throw new Error(`bridge: the session did not stick (login page returned ${check.status} instead of a redirect) — set SCRATCH_SESSION from a signed-in browser instead`);
  }
  log2(`Scratch login OK (session attributed to ${username})`);
  return cookie;
}

// --------------------------------------------------------------------------- clouddata client
/**
 * Minimal clouddata client, shared by BOTH channels (Scratch's clouddata and TurboWarp's default
 * cloud; the protocols are the same shape). Protocol (verified live against clouddata.scratch.mit.edu
 * and clouddata.turbowarp.org, 2026-12; mirrors scratch-gui's CloudProvider): every text frame is ONE
 * newline-terminated JSON object — the trailing "\n" is REQUIRED, the server silently drops
 * unterminated messages. On open: {"method":"handshake","user":...,"project_id":"..."}; sets are
 * {"method":"set","user":...,"project_id":...,"name":"☁ var","value":"..."}. The server pushes other
 * clients' sets as {"method":"set","project_id":...,"name":...,"value":...} (no user field). Neither
 * server echoes your own writes back to you.
 *
 * The other behavioural DIFFERENCES: TurboWarp's default cloud PUSHES THE CURRENT STORED VALUES of
 * the project's variables to a client right after its handshake (Scratch pushes nothing) — so a
 * reconnect would replay a stale claim request. `connectGraceMs` swallows `cq` writes for this long
 * after the socket opens (TurboWarp: a couple of seconds; a LIVE visitor re-writes its claim every
 * ~3 s, so nothing real is lost). Scratch uses 0 (nothing is ever pushed there). And TurboWarp
 * CLOSES the connection (4000) when a handshake frame arrives a SECOND time — the Scratch channel's
 * 5 s keepalive handshake must be OFF there (`handshakeIntervalMs: 0`; TurboWarp keeps the socket
 * alive with WebSocket pings, which `ws` answers automatically — verified live 2026-12).
 */
export function createCloudClient({
  cookie, user, projectId, cqVar = CQ_VAR_DEFAULT, onClaimRequest, onSet, onLog = log2,
  connectUrl = CLOUD_DATA_URL, WebSocketImpl = WebSocket,
  origin = SCRATCH_ORIGIN, userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36 scratch-browser-bridge',
  connectGraceMs = 0, handshakeIntervalMs = 5_000,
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
    ws = new WebSocketImpl(connectUrl, { headers: { Origin: origin, 'User-Agent': userAgent, ...(cookie ? { Cookie: cookie } : {}) } });
    ws.on('open', () => {
      attempts = 0;
      openedAt = Date.now();
      ignoredStored = 0;
      onLog(`connected to ${connectUrl} (project ${projectId}, user ${user})`);
      handshake();
      // A periodic handshake keeps the SCRATCH connection alive through NAT/idle timeouts (the
      // server treats a repeat as a no-op). TurboWarp FORBIDS a repeat handshake (close 4000) and
      // keeps the socket alive with WebSocket pings instead: handshakeIntervalMs = 0 there.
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
        if (msg?.method === 'set' && typeof msg.value === 'string') {
          // Every set push goes to onSet first (the echo monitor uses it to verify our own writes);
          // claim handling stays opt-in so a listen-only monitor connection never mints.
          try { onSet?.(msg.name, msg.value); } catch (e) { onLog('onSet error:', e?.message ?? e); }
          if (msg.name === cqVar && typeof onClaimRequest === 'function') {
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
 * Wires the pieces together: claim requests -> dedupe -> mint -> paced answer writes ROUTED BACK TO
 * THE CHANNEL the request came from. `send(write, channel)` hands one `[name, value]` write to that
 * channel's paced queue (a legacy single `queue` is accepted for one-channel callers and ignores the
 * channel). The answer writes are CACHED per nonce: TurboWarp's default cloud replicates Scratch's
 * cloud variables one-way, so the same visitor's nonce can be seen on BOTH channels — one mint, and
 * the cached answer is replayed on the later channel too (a visitor reads `cr` only on the channel
 * their own project writes to). Duplicate sightings on the SAME channel (the project's ~3 s retries)
 * do nothing. Answers live in the cache as long as the registry remembers the nonce (one TTL).
 * Separate from startBridge so the tests can drive it with a fake clouddata + a fake mint.
 */
export function createBridge({ registry, queue, send, mint, crVar = CR_VAR_DEFAULT, answersFor = answersForClaim, onLog = log2 } = {}) {
  const route = send ?? ((write) => queue?.push(write));
  const replies = new Map(); // nonce -> { writes, channels: Set<string>, at }
  const pruneReplies = () => {
    const t = Date.now();
    for (const [nonce, rec] of replies) if (t - rec.at > 300_000) replies.delete(nonce);
  };
  return {
    /** One `cq` claim request (an 8-digit nonce) seen on `channel`. */
    async claim(nonce, channel = 'scratch') {
      pruneReplies();
      const seen = replies.get(nonce);
      if (seen) {
        if (seen.channels.has(channel)) {
          onLog(`claim ${nonce}: already answered on ${channel} (the project retries; no second mint)`);
        } else {
          // The same claim surfaced on the OTHER channel (TurboWarp's Scratch replication): replay
          // the cached answer there. No second mint — the registry/reply cache is shared.
          seen.channels.add(channel);
          onLog(`claim ${nonce}: seen on ${channel} too (replication/retry) - replaying the answer on this channel`);
          for (const w of seen.writes) route(w, channel);
        }
        return;
      }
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
        onLog(`claim ${nonce}: minted -> ${writes.length} cloud write(s) queued on ${channel}`);
      }
      replies.set(nonce, { writes, channels: new Set([channel]), at: Date.now() });
      for (const w of writes) route(w, channel);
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

  const cookie = await resolveScratchSession({
    session: env.SCRATCH_SESSION,
    username: env.SCRATCH_USERNAME,
    password: env.SCRATCH_PASSWORD,
  });
  // The clouddata handshake names the account writes are attributed to; it must be the account the
  // session belongs to (Scratch may ignore or reject a mismatch). The password login knows its own
  // username; a pasted SCRATCH_SESSION does not, so the operator names it.
  const user = env.SCRATCH_USERNAME;
  if (!user) {
    throw new Error('bridge: SCRATCH_USERNAME is required (the clouddata handshake names the account; it must match the session)');
  }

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

  // TWO channels, each with its OWN paced write queue (a burst of answers on one channel must not
  // delay the other channel's answer). Pacing is PER CHANNEL because the clouds differ:
  //   scratch   - Scratch's own clouddata: keep >= ~1.1 s between writes on one variable
  //               (BRIDGE_WRITE_INTERVAL_MS; nothing is pushed on connect)
  //   turbowarp - TurboWarp's default cloud: VERIFIED LIVE 2026-12 (two connections, values read
  //               back off a second socket) that 0.6 s spacing on the SAME variable delivers every
  //               write, in order, with no loss -- the answer chunks arrive in ~2 s instead of ~4
  //               (BRIDGE_TW_WRITE_INTERVAL_MS).
  const writeIntervalMs = Number(env.BRIDGE_WRITE_INTERVAL_MS ?? 1100) || 1100;
  const twWriteIntervalMs = Number(env.BRIDGE_TW_WRITE_INTERVAL_MS ?? 600) || 600;
  const twUrl = env.TW_CLOUD_URL === '' ? null : (env.TW_CLOUD_URL ?? TW_CLOUD_URL);
  const channels = [
    {
      name: CHANNEL_SCRATCH,
      connectUrl: env.CLOUD_DATA_URL ?? CLOUD_DATA_URL,
      cookie,
      origin: SCRATCH_ORIGIN,
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36 scratch-browser-bridge',
      connectGraceMs: 0,
      writeIntervalMs,
    },
    ...(twUrl
      ? [{
          name: CHANNEL_TW,
          connectUrl: twUrl,
          cookie: undefined, // TurboWarp's default cloud needs no account for Scratch-id projects
          origin: TW_ORIGIN,
          userAgent: BROWSER_UA,
          connectGraceMs: 2500, // TurboWarp pushes the stored cq values right after the handshake
          handshakeIntervalMs: 0, // a repeat handshake CLOSES the TurboWarp socket (4000) - ws pings keep it alive
          writeIntervalMs: twWriteIntervalMs,
        }]
      : []),
  ];
  const clients = [];
  const queues = new Map(); // channel name -> write queue
  // Echo-based dropped-write verification (Scratch channel only). Two live findings, 2026-12:
  //   1. Scratch's clouddata SILENTLY DROPS writes: the socket stays open and the write is accepted,
  //      but it is never broadcast to any client nor stored - so no visitor can see the answer.
  //   2. The public /logs endpoint (clouddata.scratch.mit.edu/logs) has been observed FROZEN for a
  //      project: it stopped appending for hours while writes still propagated socket-to-socket.
  //      Finding 2 made every log-based "did it land?" check (including the previous watchdog)
  //      useless: a frozen log reports "dropped" for writes visitors DID receive.
  // So the ground truth is now an ECHO: the bridge holds a SECOND scratch-clouddata connection (the
  // monitor: same winning headers, it never writes) and verifies each scratch-channel cr write by
  // waiting for that exact value to be PUSHED back to the monitor socket (other connections' writes
  // are broadcast to it; measured ~40 ms live). A write with no echo within BRIDGE_ECHO_TIMEOUT_MS
  // is warned about loudly, once.
  const pendingEchoes = new Map(); // scratch-channel cr value -> { at } of writes awaiting their echo
  for (const channel of channels) {
    let client; // captured by the queue's write closure below
    const queue = createWriteQueue({
      minIntervalMs: channel.writeIntervalMs ?? writeIntervalMs,
      write: ([name, value]) => new Promise((resolve) => {
        client.send({ method: 'set', name, value });
        if (channel.name === CHANNEL_SCRATCH && name === crVar) pendingEchoes.set(value, { at: Date.now() });
        log2(`[${channel.name}] wrote ${name} = ${value.slice(0, 60)}${value.length > 60 ? `... (${value.length} chars)` : ''}`);
        setTimeout(resolve, 50); // the next queued write re-evaluates the pacing clock
      }),
    });
    client = createCloudClient({
      user, projectId, cqVar,
      cookie: channel.cookie,
      connectUrl: channel.connectUrl,
      origin: channel.origin,
      userAgent: channel.userAgent,
      connectGraceMs: channel.connectGraceMs,
      handshakeIntervalMs: channel.handshakeIntervalMs ?? 5_000,
      onClaimRequest: (nonce) => bridge.claim(nonce, channel.name).catch((e) => log2('claim error:', e?.message ?? e)),
    });
    queues.set(channel.name, queue);
    clients.push(client);
    if (channel.name === CHANNEL_SCRATCH) {
      // The monitor connection for the echo check: identical login/headers (a second connection of
      // the SAME account is fine - verified live: A writes, B receives the push ~40 ms later), but
      // it NEVER writes and never reacts to claims (onClaimRequest deliberately omitted).
      const monitor = createCloudClient({
        user, projectId, cqVar,
        cookie: channel.cookie,
        connectUrl: channel.connectUrl,
        origin: channel.origin,
        userAgent: channel.userAgent,
        connectGraceMs: channel.connectGraceMs,
        handshakeIntervalMs: channel.handshakeIntervalMs ?? 5_000,
        onSet: (name, value) => {
          if (name === crVar && pendingEchoes.has(value)) {
            pendingEchoes.delete(value); // echoed: the write reached the cloud and was broadcast
          }
        },
      });
      clients.push(monitor); // opened together with the other clients below
    }
  }

  const echoTimeoutMs = Number(env.BRIDGE_ECHO_TIMEOUT_MS ?? 10_000) || 10_000;
  const watchdog = setInterval(() => {
    // A 10 s tick; each scratch cr write must echo within BRIDGE_ECHO_TIMEOUT_MS or we warn once.
    const now = Date.now();
    let expired = 0; let sample = null;
    for (const [value, rec] of pendingEchoes) {
      if (now - rec.at >= echoTimeoutMs) { expired++; sample ??= value; pendingEchoes.delete(value); }
    }
    if (expired > 0) log2(`WARNING: Scratch did NOT echo ${expired} of our ${crVar} write(s) back on the monitor connection within ${Math.round(echoTimeoutMs / 1000)} s (example ${String(sample).slice(0, 24)}...) - NO visitor can see that answer. (Ground truth is the monitor echo, not the /logs endpoint: that log has been observed FROZEN for this project while writes still propagated.)`);
  }, 10_000);
  watchdog.unref?.();

  const bridge = createBridge({
    registry, mint, crVar,
    send: (write, channel) => (queues.get(channel) ?? queues.get(CHANNEL_SCRATCH)).push(write),
  });

  for (const client of clients) client.open();
  log2(`scratch-bridge up: listening on ${cqVar} of project ${projectId} on ${channels.map((c) => c.name).join(' + ')}, answering on ${crVar} (same channel as the request); mints via ${bridgeUrl} (TTL ${ttlMinutes} min, nonce TTL 5 min, per-channel write pacing ${channels.map((c) => `${c.name}>=${c.writeIntervalMs} ms`).join(', ')})`);
  return { clients, queues, registry, bridge };
}

// --- main ---------------------------------------------------------------------------------------------
// Run when executed DIRECTLY (the compose "bridge" service command is `node server/src/scratch-bridge.js`);
// inert when imported (the tests drive startBridge/createBridge with a mock clouddata + a fake mint).
// A missing BRIDGE_SECRET / login failure exits 1 so `docker compose logs bridge` shows WHY.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startBridge().catch((e) => {
    log2('scratch-bridge failed:', e?.message ?? e);
    process.exit(1);
  });
}
