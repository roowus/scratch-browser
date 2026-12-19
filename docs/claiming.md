# Claiming a session: hosting for strangers (no accounts, ephemeral, capacity-limited)

The server hosts private headless-Chromium sessions, one per connection. For a PUBLIC deployment
the question is not "who has the password" (see the two postures below) but "who gets one of the
few slots". The claim gate answers both: a small web page hands out temporary, personal links, and
the WebSocket server admits only connections that carry one. (There is a fourth door for visitors
who never leave the project's PLAIN public link — the claim bridge,
[docs/scratch-bridge.md](scratch-bridge.md), which relays the handshake through the cloud variables
of `turbowarp.org/<id>` with no `cloud_host`. On scratch.mit.edu there is no claiming at all any
more: the page shows the "Run the browser on TurboWarp" instruction screen.)

## The two interfaces (the shipped flow)

- **CLAIM = the project WITHOUT a cloud host.** Plain `turbowarp.org/1452639247`. Loading it runs
  the claim thread: the project writes a claim request to `☁ cq` and the bridge (listening on
  TurboWarp's default cloud) answers with the two personal links in the `copy_link` monitor. The
  `/claim` page is the second claim door (2 h TTL); the bridge-minted keys live 30 minutes
  (anti-hogging). Scratch's project page is NOT a claim interface: its cloud reaches nothing
  useful, so it shows the instruction screen instead.
- **USE = the project WITH the cloud host.** `turbowarp.org/1452639247?cloud_host=wss://<key>.scratch-browser.roow.us`
  (plus the `extension=` URLs) — only for browsing with an ALREADY-CLAIMED key; the key travels in
  the hostname.
- **The separation is enforced, not polite:** the cloud-host (use) link never mints for a keyless
  connection — `AUTO_CLAIM_TTL_MIN` ships as `0` (auto-claim OFF). A keyless connection to the
  cloud host is refused exactly like a bad token ("this link needs a fresh session from the
  website"), so the only ways to mint are the bridge (on the plain links) and the `/claim` page.
  The auto-claim code stays for an explicitly-configured alternative flow: set
  `AUTO_CLAIM_TTL_MIN=<minutes>` to mint for tokenless connections again.

## The flow

1. A visitor opens the site. With the gate on, `/` redirects to **`/claim`**: a self-contained page
   (inline CSS, no framework) explaining what this is — a borrowed browser, nothing saved — with a
   big **Get my session** button and a live count of free slots.
2. `POST /claim` mints a **token** (16 random bytes = 128 bits, base64url) and 303-redirects to
   **`/play/<token>`**. If every slot is busy it returns a friendly 503 page instead ("all slots
   busy, try again in ~N s") with a matching `Retry-After` header.
3. `/play/<token>` serves the usual packaged player page, but its cloud connection now reads
   `wss://<host>/?t=<token>` (`renderPlayer(html, token)` in `server/src/player.js`).
4. The TurboWarp page connects to the cloud server with the token in the query string (or in the
   hostname, or not at all -- see "The key in the hostname and auto-claim" below).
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

## The key in the hostname (`<token>.<WILDCARD_BASE>`) and auto-claim

A claim token can travel in the HOSTNAME instead of the query string. With `WILDCARD_BASE`
(default `scratch-browser.roow.us`) published with a wildcard DNS record + wildcard TLS cert
(`*.scratch-browser.roow.us` -> the app), a WebSocket connection whose `Host` header is
`<key>.scratch-browser.roow.us` presents `key` as its claim token. `admitConnection`
(`server/src/claim.js`) extracts the first label (`wildcardKey`) and judges it by EXACTLY the same
store rules as a `?t=` token:

- a live claim (including one in its reload grace) is admitted and bound to the connection;
- an unknown, expired or spent label is refused exactly like a bad token (`☁ st` "this link needs
  a fresh session from the website", close 4003) -- even when slots are free, so a dead link never
  silently becomes a fresh session;
- valid-but-busy (the race of unspent tokens) gets the busy status.

The key is matched CASE-INSENSITIVELY: browsers lowercase the Host header (hostnames are
case-insensitive on the wire), so a mixed-case base64url token in the hostname always arrives
lowercased and an exact match would refuse every real browser (verified live 2026-12). The `?t=`
query path keeps exact matching; a port or trailing dot is stripped. Two hostnames are NEVER
treated as claim keys:

- **the apex** (`scratch-browser.roow.us` with no label), and
- **the reserved label `cloud`** (`cloud.scratch-browser.roow.us`), which is refused like a bad
  token even when slots are free.

Deeper subdomains (`a.b.<base>`) are not first-label keys either (the DNS wildcard only covers
one level).

**Auto-claim: zero clicks (OFF by default — the alternative flow).** A connection that presents NO
claim at all -- the apex, a plain host, no `?t=` -- can be AUTO-MINTED a claim when the server has
a free slot: the server mints, binds, and sends the two links (below) in the same frame the
visitor's session starts. An auto-minted token's TTL is `AUTO_CLAIM_TTL_MIN` minutes instead of
the hand-claimed `CLAIM_TTL_HOURS` -- the anti-hogging window. When every slot is taken the
tokenless visitor gets exactly the polite busy `☁ st` refusal (close 4003) and NOTHING is minted;
the `POST /claim` 503 flow is unchanged. **The shipped default is `AUTO_CLAIM_TTL_MIN=0` (off):**
the use interface must not mint for keyless connections -- claiming happens exclusively through
the bridge on the plain links and the `/claim` page, and a tokenless connection to the cloud host
is refused exactly like a bad token. Set `AUTO_CLAIM_TTL_MIN` explicitly to run this as an
ALTERNATIVE flow (it contradicts the bridge-claiming separation, so it is a deliberate choice, not
a default). Capacity is respected exactly like any other mint: the store's
`allocate({ ttlMs })` override gives only the auto-minted token the short lifetime.

## The two links and the TurboWarp link (`☁ link` + `☁ l2`)

Every freshly minted claim -- an auto-claim for a tokenless visitor, or the `c` event from inside
a connected project (`claimLinks` in `server/src/claim.js`) -- is answered in ONE frame:

- `☁ link` = `https://<host>/play/<token>` -- the hosted mirror link (scheme + host from
  `PUBLIC_URL`, else the connection's Host header honouring `x-forwarded-proto`);
- `☁ l2` = the **TurboWarp link**:
  `https://turbowarp.org/<TURBOWARP_PROJECT_ID>?cloud_host=wss://<token>.<WILDCARD_BASE>&extension=<origin>/ext/<ext>.js...`
  -- it carries the token IN THE HOSTNAME, so the project can connect with no query string at all,
  and (server/src/ext.js) one `extension=` parameter per custom extension, so a project opened on
  turbowarp.org BY ID still gets its extensions. The `origin` serving `/ext/*` is the linkBase
  (PUBLIC_URL / request Host), falling back to `https://<WILDCARD_BASE>`. Only sent when
  `WILDCARD_BASE` is configured. The minted token must be a valid host label -- it is: tokens are
  base64url (`[A-Za-z0-9_-]`, 22 chars).

### TurboWarp link syntax, and the sandbox caveat (measured)

The server serves the repo's extension files at `/ext/audio-extension.js` and
`/ext/clipboard-extension.js` (GET + HEAD, `Content-Type: text/javascript`,
`Access-Control-Allow-Origin: *`, so turbowarp.org can load them cross-origin; `server/src/ext.js`
composes the links, `server/test/ext.test.js` pins them). TurboWarp's parameter for custom
extensions is **`extension`, repeated once per URL** — it reads every occurrence with
`URLSearchParams.getAll('extension')`, so the two extensions are TWO parameters; a comma-joined
value would arrive as ONE invalid URL:

```
https://turbowarp.org/1452639247
  ?cloud_host=wss://scratch-browser.roow.us
  &extension=https://scratch-browser.roow.us/ext/audio-extension.js
  &extension=https://scratch-browser.roow.us/ext/clipboard-extension.js
```

**Caveat, verified against TurboWarp's source and live (2026-12):** TurboWarp runs a URL-loaded
extension UNSANDBOXED only when its URL starts with exactly `https://extensions.turbowarp.org/` or
`http://localhost:8000/` (docs.turbowarp.org → Development → Extensions → "Unsandboxed
extensions": the option to force unsandboxed "does not exist when using URLs due to security
concerns"). Every other URL — including ours — is loaded **in the sandbox, silently, with no
prompt** (`getSandboxMode` returns `iframe` for untrusted URLs; the one-time "Run without sandbox"
modal exists only for `data:` extensions referenced by project.json). Both scratch-browser
extensions REFUSE the sandbox (`Scratch.extensions.unsandboxed` is false there; no VM access, so
the self-trigger cannot work) and throw `... must run unsandboxed` — which TurboWarp logs to the
console while the project runs on without them. So today the `extension=` parameters on
turbowarp.org are future-proofing, not a working by-id audio path; the unsandboxed paths remain the
packaged player (the sb3's extensionURLs run unsandboxed there) and TurboWarp Desktop. If TurboWarp
ever widens the trusted-URL rule, or you build TurboWarp from source with `scratch-browser.roow.us`
added to `isTrustedExtension` (scratch-gui `src/containers/tw-security-manager.jsx`), the same
links start working with no change on our side.
- `☁ st` = `your link: <mirror link>` -- the status channel, shown in the project's URL field as
  before. The project lists both links from the two variables (the `main.gs` display).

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
| `CLAIM_TTL_HOURS`    | `2`     | How long a hand-claimed token stays valid, used or not.        |
| `CLAIM_GRACE_SECONDS`| `60`    | Reload grace after a connection closes.                        |
| `CLAIM_RESERVE`      | `0`     | Slots kept back from claiming (see the private posture below). |
| `WILDCARD_BASE`      | `scratch-browser.roow.us` | With `CLAIMS=1`: the domain whose wildcard host carries the claim key (`<token>.<WILDCARD_BASE>`); the apex and the reserved `cloud` label are never keys. |
| `AUTO_CLAIM_TTL_MIN` | `0` (off) | With `CLAIMS=1`: minutes an AUTO-MINTED token lives (the anti-hogging window). The shipped default `0` = auto-claim OFF (a keyless connection to the cloud host is refused like a bad token; claiming happens exclusively through the bridge on the plain links and the `/claim` page). Set it to run the alternative zero-click flow. |
| `TURBOWARP_PROJECT_ID` | `1452639247` | The project in the TurboWarp share links (`turbowarp.org/<id>?cloud_host=wss://<token>.<WILDCARD_BASE>`) sent with every minted claim. |
| `PUBLIC_URL`         | unset   | With `CLAIMS=1`: scheme + host for the mirror links minted by the auto-claim and the `c` event (e.g. `https://browser.example.com`). Default: the connection's Host header (`http://`, or `https://` behind a proxy that sends `x-forwarded-proto`). |
| `BRIDGE_SECRET`      | unset   | With `CLAIMS=1`: when set, `POST /bridge/mint` with that secret (the claim bridge, [docs/scratch-bridge.md](scratch-bridge.md)) mints from this store — same capacity, a shorter per-mint TTL. Unset or wrong: the endpoint is 404. |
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
the honest busy status (nothing minted) when every slot is taken. The key-in-the-hostname and
auto-claim behaviour is covered too: `wildcardKey` (apex / plain host / `cloud` / deeper
subdomains are not keys, the label keeps its case); admission via a LIVE claim in the Host header;
unknown labels and the reserved `cloud` label refused exactly like a bad token; `?t=` winning over
the hostname; the auto-claim minting for a tokenless apex visitor (both links in the reply, the
session starting with zero clicks); its short per-token TTL (while hand-claimed links keep the
full one); auto-claim skipped when full (busy status, nothing minted); and auto-claim off
(`AUTO_CLAIM_TTL_MIN=0`) refusing as before.
