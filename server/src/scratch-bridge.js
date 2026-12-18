// The Scratch-cloud claim bridge (docs/scratch-bridge.md): relays a tiny claim handshake between
// the project ON scratch.mit.edu (cloud variables on Scratch's own servers) and the scratch-browser
// server, so a Scratch visitor gets a personal /play/<token> link without ever reaching our server.
//
//   project (any visitor)  --cloud "cq"-->  Scratch clouddata  --WS push-->  this bridge
//   this bridge  --HTTP /bridge/mint-->     the scratch-browser server (the SAME claim store the
//                                           /claim page and the `c` event use; no second mint)
//   this bridge  --cloud "cr"-->            Scratch clouddata  --WS push-->  every viewer's project,
//                                           which matches its nonce, decodes and lists the links.
//
// The bridge signs into Scratch with the operator's OWN account (SCRATCH_SESSION cookie, or a
// username/password form login at startup) purely so its writes are attributed; any Scratcher
// account works — it needs no special permission, and the visitor's client does the same thing.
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
//   BRIDGE_WRITE_INTERVAL_MS   minimum spacing between clouddata writes (default 1100; Scratch
//                              paces cloud writes — DO NOT go much lower)
//   CLOUD_DATA_URL             wss endpoint (default wss://clouddata.scratch.mit.edu)

import crypto from 'node:crypto';
import { WebSocket } from 'ws';
import {
  encode, parseClaimRequest, chunkAnswer,
} from './scratch-bridge-codec.js';
import { claimLinks } from './claim.js';

export const CLOUD_DATA_URL = process.env.CLOUD_DATA_URL ?? 'wss://clouddata.scratch.mit.edu';
export const SCRATCH_ORIGIN = 'https://scratch.mit.edu';
export const CQ_VAR_DEFAULT = '☁ cq';
export const CR_VAR_DEFAULT = '☁ cr';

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
 * Minimal Scratch clouddata client. Protocol (verified live against clouddata.scratch.mit.edu,
 * 2026-12; mirrors scratch-gui's CloudProvider): every text frame is ONE newline-terminated JSON
 * object — the trailing "\n" is REQUIRED, the server silently drops unterminated messages. On
 * open: {"method":"handshake","user":...,"project_id":"..."}; sets are
 * {"method":"set","user":...,"project_id":...,"name":"☁ var","value":"..."}. The server pushes
 * other clients' sets as {"method":"set","project_id":...,"name":...,"value":...} (no user field).
 * It does NOT echo your own writes and does NOT push the current values on connect — the bridge
 * only reacts to LIVE claim requests, which is exactly what we want.
 */
export function createCloudClient({
  cookie, user, projectId, cqVar = CQ_VAR_DEFAULT, onClaimRequest, onLog = log2,
  connectUrl = CLOUD_DATA_URL, WebSocketImpl = WebSocket,
} = {}) {
  let ws = null;
  let closed = false;
  let reconnectTimer = null;
  let handshakeTimer = null;
  let attempts = 0;

  const handshake = () => {
    try {
      ws.send(JSON.stringify({ method: 'handshake', user, project_id: String(projectId) }) + '\n');
    } catch { /* closing anyway; the close handler reconnects */ }
  };

  const open = () => {
    if (closed) return;
    attempts++;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempts, 5)) * (0.5 + Math.random() / 2);
    ws = new WebSocketImpl(connectUrl, { headers: { Origin: SCRATCH_ORIGIN, 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36 scratch-browser-bridge', ...(cookie ? { Cookie: cookie } : {}) } });
    ws.on('open', () => {
      attempts = 0;
      onLog(`connected to ${connectUrl} (project ${projectId}, user ${user})`);
      handshake();
      // A periodic handshake keeps the connection alive through NAT/idle timeouts; the server
      // treats a repeat as a no-op.
      handshakeTimer = setInterval(handshake, 5_000);
      handshakeTimer.unref?.();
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
        if (msg?.method === 'set' && msg.name === cqVar && typeof msg.value === 'string') {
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
 * Separate from startBridge so the tests can drive it with a fake clouddata + a fake mint.
 */
export function createBridge({ registry, queue, mint, crVar = CR_VAR_DEFAULT, answersFor = answersForClaim, onLog = log2 } = {}) {
  return {
    /** One `cq` claim request (an 8-digit nonce). */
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
      if (!result.ok) {
        // The honest busy answer (docs/scratch-bridge.md): one write, the project shows
        // "all sessions are busy - try later". Nothing is minted.
        onLog(`claim ${nonce}: all sessions busy (retry in ~${Math.round((result.retryMs ?? 30_000) / 1000)} s)`);
        queue.push([crVar, encode(`busy,${nonce}`)]);
        return;
      }
      const writes = answersFor({ nonce, updates: result.updates, crVar });
      onLog(`claim ${nonce}: minted -> ${writes.length} cloud write(s) queued`);
      for (const w of writes) queue.push(w);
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
  const linkBase = env.PUBLIC_URL ?? `https://${wildcardBase}`;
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
    if (!body.ok) return { ok: false, retryMs: body.retryMs ?? 30_000 };
    // The links are built by the SAME helper the server uses for the auto-claim and the `c` event
    // (server/src/claim.js claimLinks): one link shape everywhere.
    return {
      ok: true,
      updates: claimLinks(body.token, { linkBase, wildcardBase, turboProjectId }),
      expiresAt: body.expiresAt,
    };
  };

  let client; // assigned below; the write closure only runs once the bridge is listening
  const queue = createWriteQueue({
    minIntervalMs: Number(env.BRIDGE_WRITE_INTERVAL_MS ?? 1100) || 1100,
    write: ([name, value]) => new Promise((resolve) => {
      client.send({ method: 'set', name, value });
      log2(`wrote ${name} = ${value.slice(0, 60)}${value.length > 60 ? `... (${value.length} chars)` : ''}`);
      setTimeout(resolve, 50); // the next queued write re-evaluates the pacing clock
    }),
  });

  const bridge = createBridge({ registry, queue, mint, crVar });

  client = createCloudClient({
    cookie, user, projectId, cqVar,
    onClaimRequest: (nonce) => bridge.claim(nonce).catch((e) => log2('claim error:', e?.message ?? e)),
  });
  client.open();
  log2(`scratch-bridge up: listening on ${cqVar} of project ${projectId}, answering on ${crVar}; mints via ${bridgeUrl} (TTL ${ttlMinutes} min, nonce TTL 5 min, >=1.1 s between writes)`);
  return { client, queue, registry, bridge };
}
