# Claiming a session: hosting for strangers (no accounts, ephemeral, capacity-limited)

The server hosts private headless-Chromium sessions, one per connection. For a PUBLIC deployment
the question is not "who has the password" (see the two postures below) but "who gets one of the
few slots". The claim gate answers both: a small web page hands out temporary, personal links, and
the WebSocket server admits only connections that carry one.

## The flow

1. A visitor opens the site. With the gate on, `/` redirects to **`/claim`**: a self-contained page
   (inline CSS, no framework) explaining what this is — a borrowed browser, nothing saved — with a
   big **Get my session** button and a live count of free slots.
2. `POST /claim` mints a **token** (16 random bytes = 128 bits, base64url) and 303-redirects to
   **`/play/<token>`**. If every slot is busy it returns a friendly 503 page instead ("all slots
   busy, try again in ~N s") with a matching `Retry-After` header.
3. `/play/<token>` serves the usual packaged player page, but its cloud connection now reads
   `wss://<host>/?t=<token>` (`renderPlayer(html, token)` in `server/src/player.js`).
4. The TurboWarp page connects to the cloud server with the token in the query string.
   `admitConnection` (`server/src/claim.js`, called from `index.js`'s `onConnection`) validates it:
   - no / unknown token → `☁ st` "this link needs a fresh session from the website", close 4003;
   - TTL expired, or the reload grace ran out → the same refusal;
   - the token already has a live connection → refused (one live connection per token);
   - valid but every slot is taken (a race: several claimed links connecting at once) →
     "all sessions are busy right now", close 4003.
   A valid token is bound to that one connection, and the session starts.
5. When the connection closes the token enters a short **reload grace** (default 60 s): an
   accidental F5 reconnects with the same link and keeps its slot. After the grace — or when the
   token is never used within its TTL — it dies and its slot is freed for the next claim.

Capacity for claiming is `MAX_SESSIONS` minus `CLAIM_RESERVE`; the tokens actually *holding* slots
(live connections plus tokens in grace) never exceed that number. Unspent tokens block nobody: an
allocation that is never used expires quietly.

## Configuration (`server/src/index.js`)

| Env                  | Default | Meaning                                                        |
|----------------------|---------|----------------------------------------------------------------|
| `CLAIMS`             | off     | `1` turns the gate on (the `/claim` pages + token enforcement). |
| `CLAIM_TTL_HOURS`    | `2`     | How long a token stays valid, used or not.                     |
| `CLAIM_GRACE_SECONDS`| `60`    | Reload grace after a connection closes.                        |
| `CLAIM_RESERVE`      | `0`     | Slots kept back from claiming (see the private posture below). |
| `MAX_SESSIONS`       | `4`     | Total sessions; size the container for it (docs/hosting.md).   |

State is in memory only — a restart forgets every token, which is fine: links are ephemeral by
design, and a visitor just presses the button again.

## Deployment postures (`deploy/`)

**Private (friends only): the Caddy basic-auth gate.** `CLAIMS` off. Everything behind
`deploy/Caddyfile`'s `basic_auth` exactly as `deploy/README.md` describes; anyone with the login
can open the player directly at `/` and each connection gets a session until `MAX_SESSIONS`.
This is the existing posture, unchanged. A small `CLAIM_RESERVE` combined with `CLAIMS=1` is not
useful here — tokens gate strangers, basic auth gates everyone.

**Public (strangers): the token gate IS the auth.** `CLAIMS=1`, and the Caddyfile's `basic_auth`
block is DELETED (or commented out) — a basic-auth prompt in front of `/claim` would defeat the
"no accounts" idea, and the browser would otherwise also attach the credentials to the WebSocket
upgrade. The chain becomes: TLS (Caddy) → `/claim` hands out a link → the token on the WebSocket
is the only way in. Anyone may *claim*, but only `MAX_SESSIONS - CLAIM_RESERVE` people at a time
actually get a browser, and each session is sandboxed per connection with an egress firewall
(keep deploy/README.md's nftables step — with strangers, it is not optional).

Notes for the public posture:

- **Tokens travel in URLs.** They appear in Caddy's access log and any proxy log, and in the
  browser history of the visitor. That is acceptable for ephemeral session links (128-bit, short
  TTL, single connection), but never make a token the credential for anything that persists.
- **HTTPS is not optional**: the player upgrades to `wss://` only from an `https://` page.
- **Abuse**: claiming is rate-unlimited by design (a slot is only consumed by a live connection),
  but a public host should still front `/claim` with Caddy's `rate_limit`/fail2ban or similar so
  one IP cannot churn the log. Tokens cannot be guessed (128 bits) or replayed after their grace.
- **The landing page**: with `CLAIMS=1`, `GET /` redirects to `/claim`, so the URL you publish is
  just the domain. `/bench` keeps working for the pen speed test (no WebSocket, no token).

## Tests

`server/test/claim.test.js` covers: claim under capacity; the friendly full page (with
`Retry-After`); the WS refused without a token / with a spent token / with an expired token / in a
race of unspent tokens; a valid token getting a real session (fake-session pattern, like the live
tests); the reload grace keeping the slot; and token entropy (128 bits, no collisions).
