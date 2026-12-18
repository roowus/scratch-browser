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

## Claim from within the project (`c` event, `☁ link`)

A connection WITHOUT a token is refused before a session exists (`admitConnection`), so the only
claims that can arrive mid-flight come over an ALREADY-ADMITTED connection. The semantics are
therefore: a connected project asks for a FRESH personal link it can share with another device or
person — the user is sitting in the project on TurboWarp (or on the hosted player) and wants a
hosted player link for someone else — or queues the ask until the connection that finally admits it.

1. The project's fallback screen shows the hint **"press C to claim a session"** while the server's
   own status says every slot is taken (`☁ st` containing "full" or "busy" — the "server full (4/4
   sessions in use)" refusal, or the gate's "all sessions are busy right now..."). Pressing **C**
   sends a bare `c` upstream event (`server/src/events.js`: no arguments — `c,x,y` stays the legacy
   click, told apart by arity).
2. An admitted session answers AT ONCE (`claimFromProject` in `server/src/claim.js`, wired in
   `index.js` as the LiveSession's `onClaim`): `store.allocate()` mints a new 128-bit token —
   capacity respected — and the reply travels in ONE frame: `☁ link` = the full personal URL
   (scheme + host from `PUBLIC_URL`, else the connection's Host header, honouring
   `x-forwarded-proto` behind a TLS proxy) and `☁ st` = `your link: <url>` (the project's URL field
   shows it, so a connected user needs no new UI). When no slot is free the reply is only the honest
   status ("all sessions are busy right now - try again in ~N s") and NOTHING is minted.
3. The project copies `☁ link` into `my_link` and shows `your link: <link>` on the fallback screen
   under the live status; the cloud value and the copy both survive reconnects and green flags, so
   the link keeps being offered until a fresh claim replaces it. `☁ link` is downstream-only.

The queued-ask case is honest about its limits: the `c` rides the project's rolling list of the last
8 events, so while the project is still refused (keep-alive hellos keep appending) the ask dies after
about 24 s — pressing C again re-arms it, and if a slot frees while it is alive, the connection that
finally gets admitted answers it and the user sees the link appear.

## Configuration (`server/src/index.js`)

| Env                  | Default | Meaning                                                        |
|----------------------|---------|----------------------------------------------------------------|
| `CLAIMS`             | off     | `1` turns the gate on (the `/claim` pages + token enforcement). |
| `CLAIM_TTL_HOURS`    | `2`     | How long a token stays valid, used or not.                     |
| `CLAIM_GRACE_SECONDS`| `60`    | Reload grace after a connection closes.                        |
| `CLAIM_RESERVE`      | `0`     | Slots kept back from claiming (see the private posture below). |
| `PUBLIC_URL`         | unset   | With `CLAIMS=1`: scheme + host for the links the `c` event mints from inside a connected project (e.g. `https://browser.example.com`). Default: the connection's Host header (`http://`, or `https://` behind a proxy that sends `x-forwarded-proto`). |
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
tests); the reload grace keeping the slot; token entropy (128 bits, no collisions); and claiming
from within the project — the bare `c` event minting a fresh full link on `☁ link` + `☁ st`, and
the honest busy status (nothing minted) when every slot is taken.
