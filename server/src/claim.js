// Temporary session slots for a PUBLIC Scratch Browser (docs/claiming.md): a visitor opens the
// claim page, presses one button, and gets a personal /play/<token> link that carries a token.
// The WebSocket server then refuses every connection that does not carry a valid token, so
// "who may use a session" is decided here instead of by a Caddy basic-auth prompt.
//
//   GET  /claim        -> the claim page (explains the deal, big "Get my session" button)
//   POST /claim        -> allocates a token if a slot is free, redirects to /play/<token>;
//                         full -> a friendly "all slots busy, retry in ~N s" page (Retry-After)
//   GET  /play/<token> -> the player page with its cloud URL rewritten to wss://host/?t=<token>
//   GET  /             -> redirected to /claim (everything else falls through to the usual handler)
//
// A token: 128 random bits, base64url (unguessable by any practical search). It is single-use-bind:
// the first WebSocket connection that presents it owns it. When that connection closes the token
// survives for a short grace period (so an accidental F5 keeps the slot), then dies. A token also
// dies when it is never used within its TTL. At most ONE live connection per token, and the number
// of tokens holding a slot (live or in grace) never exceeds `capacity` (MAX_SESSIONS minus reserve).

import crypto from 'node:crypto';
import fs from 'node:fs';
import { turboWarpLink } from './ext.js';
import { renderPlayer } from './player.js';

/** Tokens are 16 random bytes -> 22 base64url characters. 128 bits: not guessable, not enumerable. */
export const TOKEN_BYTES = 16;

export function mintToken() {
  // Re-roll while the token would START with '-' or '_': base64url tokens travel IN THE HOSTNAME
  // (`wss://<token>.<base>`), and a label starting with '-' is an invalid hostname that resolvers
  // refuse before the wildcard record is ever consulted (verified live 2026-12) -- the minted use
  // link would then simply never connect. Underscore-leading labels resolve here but are refused by
  // some strict resolvers, so they re-roll too. ~3% of rolls re-roll; the entropy is unchanged.
  let token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  while (token.startsWith('-') || token.startsWith('_')) {
    token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  }
  return token;
}

/**
 * The one label under the wildcard host that is NEVER a claim key: `cloud.<WILDCARD_BASE>` is
 * reserved for the service itself. The apex (`<WILDCARD_BASE>` with no label) is not a key either
 * -- `wildcardKey` simply returns null for it, which routes the connection to the tokenless path.
 */
export const RESERVED_HOST_LABEL = 'cloud';

/**
 * The claim key carried IN THE HOSTNAME (docs/claiming.md "The key in the hostname"): a connection
 * to `<key>.<WILDCARD_BASE>` presents `key` as its claim token, so the link a project receives can
 * be a plain cloud_host with no query string. Returns the first label, or null when the host is not
 * a key-bearing wildcard host at all: a plain host (localhost, an IP), the apex itself, or a deeper
 * subdomain (`a.b.<base>` -- the DNS wildcard only covers one label). Case-insensitive; a port and
 * a trailing dot are stripped. The returned label is only a CANDIDATE: the claim store decides
 * whether it is a live claim, exactly as it would for a `?t=` token.
 */
export function wildcardKey(hostHeader, wildcardBase) {
  if (!hostHeader || !wildcardBase) return null;
  const base = String(wildcardBase).trim().toLowerCase().replace(/\.$/, '');
  if (!base) return null;
  let h = String(hostHeader).trim();
  h = h.replace(/:\d+$/, ''); // "key.base:8443" behind a non-standard port
  h = h.replace(/\.$/, ''); // a fully-qualified name may end in a dot
  if (!h.toLowerCase().endsWith(`.${base}`)) return null; // plain host, or the apex (no label)
  const key = h.slice(0, h.length - base.length - 1);
  if (key === '' || key.includes('.')) return null;
  return key; // the key keeps its ORIGINAL case (browsers lowercase it on the wire; the store's useWildcard matches case-insensitively)
}

/**
 * The token/slot state machine. All times come from `now` (injectable so tests can travel in time).
 *   capacity   how many tokens may hold a slot at once (index.js passes MAX_SESSIONS minus reserve)
 *   ttlMs      how long an allocated token stays valid, used or not (default 2 h)
 *   graceMs    after its connection closes, how long a token may still reconnect (a reload; 60 s)
 *   retryHintMs the "retry in ~N s" hint shown when everything is busy (we cannot know when a
 *              stranger's session ends, so this is an honest estimate, not a promise)
 */
export function createClaimStore({ capacity = 1, ttlMs = 2 * 3_600_000, graceMs = 60_000, retryHintMs = 30_000, now = Date.now } = {}) {
  // token -> { conn, closedAt, expiresAt }; conn === null means no live connection:
  //   closedAt === null     unspent (never connected) - holds NO slot
  //   closedAt > 0          in grace after a disconnect - still holds its slot
  const tokens = new Map();

  const prune = (t) => {
    for (const [token, rec] of tokens) {
      const dead = t >= rec.expiresAt || (rec.closedAt !== null && t >= rec.closedAt + graceMs);
      if (dead) tokens.delete(token);
    }
  };

  /** Tokens currently holding a slot: live connections, plus tokens in their reload grace. */
  const activeCount = () => {
    const t = now();
    let n = 0;
    for (const rec of tokens.values()) if (rec.conn || (rec.closedAt !== null && t < rec.closedAt + graceMs)) n++;
    return n;
  };

  return {
    capacity,
    retryHintMs,
    /**
     * Try to mint a token. Full -> { ok:false, retryMs } with the friendly-retry hint.
     * `ttlMs` (optional) overrides the store-wide TTL for THIS token: the auto-claim mints
     * short-lived tokens (AUTO_CLAIM_TTL_MIN) while hand-claimed links keep the full TTL.
     */
    allocate({ ttlMs: ttlOverride } = {}) {
      const t = now();
      prune(t);
      if (activeCount() >= capacity) return { ok: false, retryMs: retryHintMs };
      const ttl = Number.isFinite(ttlOverride) && ttlOverride > 0 ? ttlOverride : ttlMs;
      const token = mintToken();
      tokens.set(token, { conn: null, closedAt: null, expiresAt: t + ttl });
      return { ok: true, token, expiresAt: t + ttl };
    },
    /**
     * Bind a token to a WebSocket connection (`conn` is only compared by identity). Returns
     * { ok:true } and marks the token spent, or { ok:false, reason }:
     *   invalid  - no such token (never issued, mistyped, or long gone and pruned)
     *   expired  - the token outlived its TTL, or its reload grace ran out
     *   live     - the token already has a live connection (one per token)
     *   busy     - a valid unspent token, but every slot is taken right now (races happen:
     *              allocation does not reserve anything, binding does)
     */
    use(token, conn) {
      const t = now();
      prune(t);
      const rec = typeof token === 'string' && token !== '' ? tokens.get(token) : null;
      if (!rec) return { ok: false, reason: 'invalid' };
      if (t >= rec.expiresAt) {
        tokens.delete(token);
        return { ok: false, reason: 'expired' };
      }
      if (rec.conn) return { ok: false, reason: 'live' };
      const inGrace = rec.closedAt !== null && t < rec.closedAt + graceMs;
      if (rec.closedAt !== null && !inGrace) return { ok: false, reason: 'expired' };
      if (!inGrace && activeCount() >= capacity) return { ok: false, reason: 'busy' };
      rec.conn = conn;
      rec.closedAt = null;
      return { ok: true };
    },
    /** The connection for `token` closed (only the bound connection counts). Token -> grace.
     *  NOTE: exact-key lookup ON PURPOSE -- pass the STORED token (the one allocate() returned),
     *  not a hostname-derived candidate: a browser lowercases the Host header, so a lowercased
     *  key would miss the mixed-case stored token and the claim would leak its slot until TTL. */
    release(token, conn) {
      const rec = tokens.get(token);
      if (rec && rec.conn === conn) {
        rec.conn = null;
        rec.closedAt = now();
      }
    },
    /**
     * Bind a claim key that travelled IN THE HOSTNAME. Browsers lowercase the Host header
     * (hostnames are case-insensitive on the wire), so a mixed-case base64url token in
     * `wss://<token>.<base>` always arrives lowercased and an exact `use()` would never match --
     * every REAL-browser hostname admission was refused as "invalid" (verified live 2026-12; the
     * earlier tests only ever passed synthetic Host headers with preserved case). The hostname
     * path therefore matches CASE-INSENSITIVELY against the stored tokens (a 22-char base64url
     * token keeps ~116 bits of entropy under case folding -- still unguessable); the `?t=` query
     * path keeps exact matching. A case collision between two live tokens is impossible in
     * practice (128-bit random).
     */
    useWildcard(key, conn) {
      const t = now();
      prune(t);
      const lower = String(key ?? '').toLowerCase();
      let found = null;
      for (const token of tokens.keys()) {
        if (token.toLowerCase() === lower) {
          found = token;
          break;
        }
      }
      if (!found) return { ok: false, reason: 'invalid' };
      const verdict = this.use(found, conn);
      if (verdict.ok) verdict.token = found; // the STORED key (original case): the caller's close hook must release with IT
      return verdict;
    },
    /** Read-only check for serving /play/<token>: may this token still be used? */
    check(token) {
      const t = now();
      prune(t);
      const rec = typeof token === 'string' && token !== '' ? tokens.get(token) : null;
      if (!rec) return { ok: false, reason: 'invalid' };
      if (t >= rec.expiresAt) return { ok: false, reason: 'expired' };
      if (rec.conn || (rec.closedAt !== null && t >= rec.closedAt + graceMs)) return { ok: false, reason: rec.conn ? 'live' : 'expired' };
      return { ok: true, expiresAt: rec.expiresAt };
    },
    /** Snapshot for the claim page and logs. `live` = bound to a socket right now. */
    stats() {
      const t = now();
      prune(t);
      let live = 0;
      for (const rec of tokens.values()) if (rec.conn) live++;
      return { capacity, active: activeCount(), live, held: tokens.size };
    },
  };
}

/** The "every slot is taken" status, shared by the gate's busy paths (the polite retry hint). */
const BUSY_STATUS = 'all sessions are busy right now - grab a fresh link from the website in a moment';
const FRESH_STATUS = 'this link needs a fresh session from the website';

/**
 * The reply frame for a freshly minted claim, sent over the connection that triggered it (docs/
 * claiming.md "The two links"): `☁ link` = the hosted mirror link (`<base>/play/<token>`), `☁ l2` =
 * the TurboWarp link (`turbowarp.org/<project>?cloud_host=wss://<token>.<WILDCARD_BASE>` plus the
 * custom-extension URLs -- server/src/ext.js, docs/claiming.md "TurboWarp link" -- the
 * token travels in the HOSTNAME, so this link works with no query string), and `☁ st` = the same
 * "your link: ..." the URL field has always shown. One frame, link variable first, status last.
 * `☁ l2` is only sent when the wildcard base is configured; without it there is no tokened hostname
 * to point TurboWarp at.
 */
export function claimLinks(token, { linkBase, wildcardBase, turboProjectId } = {}) {
  const mirror = `${linkBase ?? ''}/play/${token}`;
  const updates = [['☁ link', mirror]];
  if (wildcardBase && turboProjectId != null && turboProjectId !== '') {
    // The TurboWarp link carries the custom-extension URLs too (server/src/ext.js): a project saved
    // on scratch.mit.edu cannot carry extensions, so the LINK must hand them to TurboWarp. The
    // extension files are served by the same deployment as the /play/ links (linkBase), falling back
    // to the https wildcard base when no scheme+host is known.
    updates.push([
      '☁ l2',
      turboWarpLink({
        projectId: turboProjectId,
        cloudHost: `wss://${token}.${wildcardBase}`,
        origin: linkBase || `https://${wildcardBase}`,
      }),
    ]);
  }
  updates.push(['☁ st', `your link: ${mirror}`]);
  return updates;
}

/**
 * WebSocket admission control, used by index.js's onConnection. Returns the claim token the
 * connection was admitted with (a truthy string, bound to it: its close starts the grace) when the
 * connection may proceed -- this is also the token the abuse log should name -- or false when it was
 * refused. A refusal tells the project WHY first (the client shows `☁ st` in its URL field, same as
 * the "server full" refusal) and closes 4003 after a moment, so the human can read the reason
 * instead of "waiting for the browser server" forever.
 *
 * The token can arrive three ways (docs/claiming.md):
 *   1. `?t=<token>` -- the original query-string form (the hosted player page uses it).
 *   2. THE HOSTNAME: a Host header of `<key>.<WILDCARD_BASE>` presents `key` as the claim token,
 *      judged by exactly the same store rules as a `?t=` token (live claim admitted; unknown,
 *      expired, spent or busy refused exactly like a bad token). Works alongside `?t=`; an explicit
 *      query token wins when both are present.
 *   3. NOTHING (the apex, a plain host, no query param) -- the connection is tokenless, and when
 *      `autoTtlMs` > 0 the server AUTO-MINTS a short-lived claim for it (zero clicks) and sends the
 *      two links. When every slot is taken (or auto-claim is disabled) it is refused as today.
 * The reserved `cloud` label is never a key: a connection to `cloud.<WILDCARD_BASE>` is refused
 * exactly like a bad token, even when slots are free.
 */
export function admitConnection(store, conn, { closeDelayMs = 2000, log = undefined, wildcardBase = null, autoTtlMs = 0, publicUrl = undefined, turboProjectId = null } = {}) {
  const refuse = (message) => {
    conn.send([['☁ st', message]]);
    const timer = setTimeout(() => {
      try {
        conn.close(4003, 'no session');
      } catch {
        /* already closing */
      }
    }, closeDelayMs);
    timer.unref?.();
    return false;
  };

  let token = null;
  let fromHostname = false;
  try {
    token = new URL(conn.request?.url ?? '/', 'http://localhost').searchParams.get('t');
  } catch {
    token = null; // a malformed request target is an invalid token, not a crash
  }

  if (!token && wildcardBase) {
    const key = wildcardKey(conn.request?.headers?.host, wildcardBase);
    if (key === RESERVED_HOST_LABEL) {
      log?.('refused a connection (the reserved "cloud" hostname is not a claim key)');
      return refuse(FRESH_STATUS);
    }
    if (key) {
      token = key; // a candidate claim token in the hostname; the store judges it below
      fromHostname = true; // the browser lowercased it: the store must match case-insensitively
    }
  }

  if (!token && autoTtlMs > 0) {
    // AUTO-CLAIM (docs/claiming.md "Auto-claim: zero clicks"): a tokenless visitor is minted a
    // SHORT-lived claim and admitted at once, as long as a slot is genuinely free. Capacity is
    // respected exactly like any other mint; when the store is full the answer is today's busy
    // status and NOTHING is minted.
    const mint = store.allocate({ ttlMs: autoTtlMs });
    if (!mint.ok) {
      log?.(`auto-claim skipped: all ${store.stats().capacity} slots busy`);
      return refuse(BUSY_STATUS);
    }
    const verdict = store.use(mint.token, conn);
    if (!verdict.ok) {
      // Raced away between allocating and binding (another connection grabbed the last slot).
      log?.(`auto-claim lost the race (${verdict.reason})`);
      return refuse(BUSY_STATUS);
    }
    conn.on('close', () => store.release(mint.token, conn));
    conn.send(claimLinks(mint.token, { linkBase: linkBaseUrl(conn.request, publicUrl), wildcardBase, turboProjectId }));
    log?.(`auto-claimed a session for a tokenless visitor (${store.stats().active}/${store.stats().capacity} slots busy, TTL ${Math.round(autoTtlMs / 60_000)} min)`);
    return mint.token;
  }

  const verdict = fromHostname ? store.useWildcard(token, conn) : store.use(token, conn);
  if (verdict.ok) {
    // Release with the STORED key, not the connection's: a hostname admission matched the
    // case-insensitively-found stored token (the browser lowercased the Host header), and
    // release() looks the token up EXACTLY -- releasing the lowercased candidate would miss
    // and the claim would hold its slot until its TTL (the 2026-12 leak: 7 visits -> 4/4 busy
    // forever). `?t=` admissions and auto-mints already carry the exact stored key here.
    const stored = verdict.token ?? token;
    conn.on('close', () => store.release(stored, conn));
    return stored;
  }
  const reason = verdict.reason === 'busy' ? BUSY_STATUS : FRESH_STATUS;
  log?.(`refused a connection (${verdict.reason} token)`);
  return refuse(reason);
}

/**
 * Scheme + host for building FULL /play/<token> URLs (the `c` claim event replies with a link the
 * user can copy on another device, so a bare path is not enough). PUBLIC_URL wins when set (a hosted
 * deployment knows its own name; behind a TLS proxy the request's Host header is only local).
 * Otherwise the connection's Host header, honouring x-forwarded-proto. null = no host is known and
 * the caller falls back to a path-only link.
 */
export function linkBaseUrl(request, publicUrl) {
  if (publicUrl) return String(publicUrl).replace(/\/+$/, '');
  try {
    const host = request?.headers?.host;
    if (host) {
      const proto = String(request?.headers?.['x-forwarded-proto'] ?? 'http').split(',')[0].trim() || 'http';
      return `${proto}://${host}`;
    }
  } catch {
    /* a malformed request is no reason to crash */
  }
  return null;
}

/**
 * The `c` event (docs/claiming.md "Claim from within the project"): an ALREADY-CONNECTED project asks
 * for a FRESH personal link it can share with another device or person (a connected project always
 * holds a slot; a refused one is answered the moment a later reconnect is admitted -- the project's
 * rolling event list keeps the ask alive across TurboWarp's reconnects). Capacity is respected: when
 * no slot is free the reply is an honest status instead, and no token is minted. The reply travels in
 * ONE frame via `claimLinks`: `☁ link` = the full personal URL (scheme + host from `PUBLIC_URL`, else
 * the connection's Host header, honouring `x-forwarded-proto` behind a TLS proxy), `☁ l2` = the
 * TurboWarp link with the token in the hostname (when `wildcardBase` is configured), and `☁ st` =
 * `your link: <url>` (the project's URL field shows it, so a connected user needs no new UI); returns
 * the mirror link, or null when it was refused.
 */
export function claimFromProject(store, conn, request, { publicUrl, wildcardBase, turboProjectId, log = undefined } = {}) {
  const verdict = store.allocate();
  if (!verdict.ok) {
    // The busy status carries the counts the server KNOWS (free = capacity - active) plus the
    // retry hint: the project shows it in the URL field, so "0/2 sessions free" is the honest
    // state of the world, not a guess.
    const stats = store.stats();
    const free = Math.max(0, stats.capacity - stats.active);
    conn.send([['☁ st', `all sessions are busy right now (${free}/${stats.capacity} sessions free) - try again in ~${Math.max(1, Math.round(verdict.retryMs / 1000))} s`]]);
    return null;
  }
  const linkBase = linkBaseUrl(request, publicUrl);
  conn.send(claimLinks(verdict.token, { linkBase, wildcardBase, turboProjectId }));
  log?.(`minted a personal link from inside the project (${store.stats().active}/${store.stats().capacity} slots busy)`);
  return `${linkBase ?? ''}/play/${verdict.token}`;
}

const HEAD = (title) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
         font: 16px/1.5 system-ui, sans-serif; background: #f4f2ee; color: #1c1c1c; }
  main { width: min(30rem, calc(100vw - 2rem)); margin: 2rem 0; }
  .card { background: #fff; border: 1px solid #d8d3c8; border-radius: 12px; padding: 2rem; }
  h1 { margin: 0 0 .5rem; font-size: 1.4rem; }
  p { margin: .5rem 0; }
  .muted { color: #6b6b6b; font-size: .9rem; }
  .big { display: block; width: 100%; margin: 1.25rem 0 .5rem; padding: .9rem 1rem;
         font: inherit; font-weight: 600; color: #fff; background: #b03a2e; border: 0;
         border-radius: 10px; cursor: pointer; }
  .big:hover { background: #97301f; }
  .big:disabled { opacity: .6; cursor: wait; }
  a { color: #b03a2e; }
</style></head><body><main><div class="card">`;

const FOOT = '</div></main></body></html>';

function claimPage(stats) {
  const free = Math.max(0, stats.capacity - stats.active);
  const slots = free === 1 ? 'one slot is free' : `${free} of ${stats.capacity} slots are free`;
  return (
    HEAD('Scratch Browser - claim a session') +
    `<h1>Scratch Browser</h1>
<p>Borrow a private browser that runs on this server. Nothing you do there is saved: the whole session is thrown away when you leave.</p>
<form method="post" action="/claim"><button class="big" type="submit">Get my session</button></form>
<p class="muted">${free === 0 ? 'All slots are busy right now - try again in a moment.' : `Right now ${slots}.`} Your link works for one session and expires with it.</p>` +
    FOOT
  );
}

function fullPage(retrySeconds, capacity) {
  return (
    HEAD('Scratch Browser - all slots busy') +
    `<h1>All slots are busy</h1>
<p>Every browsing session on this server is in use (0 of ${capacity} free). Slots free up as people leave - it usually takes a few minutes.</p>
<p>Try again in about <strong>${retrySeconds} seconds</strong>: go back and press the button once more.</p>
<p><a href="/claim">Back to the claim page</a></p>` +
    FOOT
  );
}

function deadPage(why) {
  return (
    HEAD('Scratch Browser - link expired') +
    `<h1>This link is spent</h1>
<p>${why}</p>
<p><a href="/claim">Get a fresh session</a> - the button hands out a new link.</p>` +
    FOOT
  );
}

const html = (res, status, body, extra = {}) => {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  res.end(body);
};

/**
 * HTTP routes for /claim, /play/<token> and the bridge's mint endpoint; everything else (the
 * player page, /bench) goes to the `fallback` handler, and with claims on the landing page
 * points visitors at the claim page.
 *
 * POST /bridge/mint is the Scratch-cloud claim bridge's mint path (docs/scratch-bridge.md): the
 * bridge process (which talks to Scratch's clouddata) asks THIS server to mint a token from the
 * SAME claim store that /claim and the `c` event use -- one capacity truth, no reinvented mint.
 * Guarded by a shared secret (x-bridge-secret == BRIDGE_SECRET; unset -> 404). An optional
 * `ttl=<minutes>` query shortens the token's TTL (never lengthens it past the store default's
 * ceiling is NOT enforced -- the bridge is trusted; it defaults to 30 min).
 */
function mintForBridge(store, req, res, { bridgeSecret, log }) {
  if (!bridgeSecret || req.headers['x-bridge-secret'] !== bridgeSecret) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end('{"ok":false,"error":"not found"}');
    return;
  }
  let ttlMs;
  try {
    const minutes = Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('ttl'));
    if (Number.isFinite(minutes) && minutes > 0) ttlMs = minutes * 60_000;
  } catch {
    ttlMs = undefined; // a malformed query string just means "use the default"
  }
  const verdict = store.allocate({ ttlMs });
  if (verdict.ok) {
    log?.(`bridge minted a personal link (${store.stats().active}/${store.stats().capacity} slots busy)`);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, token: verdict.token, expiresAt: verdict.expiresAt }));
  } else {
    // The busy reply carries the slot counts (free/capacity) the bridge folds into its busy answer
    // -- the claim screen says "0/2 sessions free - try again in ~30 s" instead of a bare "all
    // busy". When full, free is 0 by definition; capacity is the store's (MAX_SESSIONS minus
    // CLAIM_RESERVE).
    const stats = store.stats();
    const free = Math.max(0, stats.capacity - stats.active);
    log?.(`bridge mint refused: all ${stats.capacity} slots busy (${free} free)`);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: false, retryMs: verdict.retryMs, free, capacity: stats.capacity }));
  }
}

export function createClaimHandler({ store, fallback, playerFile, bridgeSecret, log = undefined } = {}) {
  return (req, res) => {
    let pathname = null;
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      pathname = null; // malformed target: the fallback makes it a 400
    }
    try {
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (pathname === '/' || pathname === '/index.html') {
          res.writeHead(302, { location: '/claim', 'cache-control': 'no-store' });
          res.end();
          return;
        }
        if (pathname === '/claim' || pathname === '/claim/') {
          html(res, 200, claimPage(store.stats()));
          return;
        }
        const play = /^\/play\/([A-Za-z0-9_-]+)\/?$/.exec(pathname ?? '');
        if (play) {
          const verdict = store.check(play[1]);
          if (verdict.ok) {
            let body;
            try {
              body = renderPlayer(fs.readFileSync(playerFile, 'utf8'), play[1]);
            } catch (e) {
              html(res, 503, HEAD('Scratch Browser') + `<h1>Player not ready</h1><p>${e.message}</p><p>Run scripts/run-local.sh to build it.</p>` + FOOT);
              return;
            }
            html(res, 200, body);
            return;
          }
          html(res, 404, deadPage('The link was never issued, already used up, or it expired. Sessions are not kept alive by the server.'));
          return;
        }
      } else if (req.method === 'POST' && (pathname === '/claim' || pathname === '/claim/')) {
        req.resume(); // the form has no fields; drain the body so the socket is reusable
        const verdict = store.allocate();
        if (verdict.ok) {
          log?.(`claimed a session slot (${store.stats().active}/${store.stats().capacity} slots busy)`);
          res.writeHead(303, { location: `/play/${verdict.token}`, 'cache-control': 'no-store' });
          res.end();
        } else {
          log?.(`claim refused: all ${store.stats().capacity} slots busy`);
          html(res, 503, fullPage(Math.round(verdict.retryMs / 1000), store.stats().capacity), { 'retry-after': String(Math.max(1, Math.round(verdict.retryMs / 1000))) });
        }
        return;
      } else if (req.method === 'POST' && pathname === '/bridge/mint') {
        req.resume(); // no body expected; drain it
        mintForBridge(store, req, res, { bridgeSecret, log });
        return;
      }
    } catch (e) {
      html(res, 500, HEAD('Scratch Browser') + `<h1>Something broke</h1><p>Please try again.</p>` + FOOT);
      log?.(`claim handler error: ${e?.message ?? e}`);
      return;
    }
    fallback?.(req, res);
  };
}
