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
import { renderPlayer } from './player.js';

/** Tokens are 16 random bytes -> 22 base64url characters. 128 bits: not guessable, not enumerable. */
export const TOKEN_BYTES = 16;

export function mintToken() {
  return crypto.randomBytes(TOKEN_BYTES).toString('base64url');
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
    /** Try to mint a token. Full -> { ok:false, retryMs } with the friendly-retry hint. */
    allocate() {
      const t = now();
      prune(t);
      if (activeCount() >= capacity) return { ok: false, retryMs: retryHintMs };
      const token = mintToken();
      tokens.set(token, { conn: null, closedAt: null, expiresAt: t + ttlMs });
      return { ok: true, token, expiresAt: t + ttlMs };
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
    /** The connection for `token` closed (only the bound connection counts). Token -> grace. */
    release(token, conn) {
      const rec = tokens.get(token);
      if (rec && rec.conn === conn) {
        rec.conn = null;
        rec.closedAt = now();
      }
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

/**
 * WebSocket admission control, used by index.js's onConnection. Returns true when the connection may
 * proceed (and the token is now bound to it: its close starts the grace). Otherwise it tells the
 * project WHY (the client shows `☁ st` in its URL field, same as the "server full" refusal) and
 * closes 4003 after a moment, so the human can read the reason instead of "waiting for the browser
 * server" forever.
 */
export function admitConnection(store, conn, { closeDelayMs = 2000, log = undefined } = {}) {
  let token = null;
  try {
    token = new URL(conn.request?.url ?? '/', 'http://localhost').searchParams.get('t');
  } catch {
    token = null; // a malformed request target is an invalid token, not a crash
  }
  const verdict = store.use(token, conn);
  if (verdict.ok) {
    conn.on('close', () => store.release(token, conn));
    return true;
  }
  const reason =
    verdict.reason === 'busy'
      ? 'all sessions are busy right now - grab a fresh link from the website in a moment'
      : 'this link needs a fresh session from the website';
  log?.(`refused a connection (${verdict.reason} token)`);
  conn.send([['☁ st', reason]]);
  const timer = setTimeout(() => {
    try {
      conn.close(4003, 'no session');
    } catch {
      /* already closing */
    }
  }, closeDelayMs);
  timer.unref?.();
  return false;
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
 * no slot is free the reply is an honest status instead, and no token is minted. The link travels on
 * the new `☁ link` cloud variable AND on the existing status channel (`☁ st`, so it shows in the
 * project's URL field without any new UI); returns the link, or null when it was refused.
 */
export function claimFromProject(store, conn, request, { publicUrl, log = undefined } = {}) {
  const verdict = store.allocate();
  if (!verdict.ok) {
    conn.send([['☁ st', `all sessions are busy right now - try again in ~${Math.max(1, Math.round(verdict.retryMs / 1000))} s`]]);
    return null;
  }
  const link = `${linkBaseUrl(request, publicUrl) ?? ''}/play/${verdict.token}`;
  conn.send([['☁ link', link], ['☁ st', `your link: ${link}`]]);
  log?.(`minted a personal link from inside the project (${store.stats().active}/${store.stats().capacity} slots busy)`);
  return link;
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

function fullPage(retrySeconds) {
  return (
    HEAD('Scratch Browser - all slots busy') +
    `<h1>All slots are busy</h1>
<p>Every browsing session on this server is in use. Slots free up as people leave - it usually takes a few minutes.</p>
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
 * HTTP routes for /claim and /play/<token>; everything else (the player page, /bench) goes to the
 * `fallback` handler, and with claims on the landing page points visitors at the claim page.
 */
export function createClaimHandler({ store, fallback, playerFile, log = undefined } = {}) {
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
          html(res, 503, fullPage(Math.round(verdict.retryMs / 1000)), { 'retry-after': String(Math.max(1, Math.round(verdict.retryMs / 1000))) });
        }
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
