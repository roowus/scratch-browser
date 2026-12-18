# The Scratch-cloud claim bridge: claiming a session from scratch.mit.edu itself

The claim gate ([docs/claiming.md](claiming.md)) has three doors: the `/claim` page, a link minted
inside a connected project (`c` event), and the auto-claim for tokenless visitors. All three need
the visitor to reach OUR server. On **scratch.mit.edu** that is impossible: the project's cloud
variables go to **Scratch's own clouddata** — numeric-only strings, ≤ 256 characters, ~1 write per
second per variable, letters stripped — and nothing of ours can read them there.

The bridge closes that gap. It is a small service on the VPS that logs into Scratch with the
**operator's own account**, listens on the project's cloud variables, and relays a tiny claim
handshake between the Scratch-hosted project and the scratch-browser server:

```
visitor's browser (scratch.mit.edu, project 1452639247)
  │  writes  ☁ cq  = encode("claim," + nonce)              (any signed-in visitor can write)
  ▼
Scratch clouddata  (wss://clouddata.scratch.mit.edu)
  │  WS push of every variable update
  ▼
the bridge (VPS, the operator's Scratch account, server/src/scratch-bridge.js)
  │  POST /bridge/mint   → the scratch-browser server, SAME claim store as /claim + auto-claim + c
  │  ◄─ { ok, token }  or { ok:false } (all sessions busy)
  │  writes  ☁ cr  = link chunks, then mirror chunks      (or the single busy answer)
  ▼
Scratch clouddata  ── push ──► EVERY viewer of the project; each one matches its own nonce,
                                decodes, and puts the two links into the `copy_link` list monitor —
                                selectable DOM text, the one copyable place on the Scratch player.
```

A visitor therefore gets a personal TurboWarp link and a personal hosted-player link **on the
Scratch stage itself**, without ever reaching our server from their machine.

## The numeric codec (server/src/scratch-bridge-codec.js)

Scratch's cloud values only survive as **digits** (digits, `-`, `.`; letters stripped; ≤ 256
chars), so every message is encoded **2 digits per symbol**. The symbol table (74 entries, codes
`10..83`, zero-padded, in this order) covers everything a link can contain:

```
a..z   (codes 10..35)
A..Z   (36..61)      ← uppercase matters: claim tokens are case-sensitive base64url,
0..9   (62..71)        and encodeURIComponent escapes use uppercase hex (%3A)
. / : ? = & - % _ + ~ ,   (72..83)
```

`encode` throws on anything outside the table (a bad link must fail loudly, never truncate).
`decode` is the exact inverse; the project decodes with a 74-entry `symtab` list and the SAME
positional digit-pair style the frame payload already uses (docs/protocol.md).

The constants the project has pasted as literals (guarded by a drift-guard test in
`server/test/scratch-bridge-codec.test.js`):

| literal in `main.gs` | meaning |
|---|---|
| `122110182283` | `encode("claim,")` — the claim request prefix |
| `2118232083`   | `encode("link,")` — TurboWarp-link answer prefix |
| `2218272724`   | `encode("mirro")` — head of `encode("mirror,")` |
| `1130283483`   | `encode("busy,")` — busy answer prefix |

and one rule: `cq_send` encodes a nonce digit `d` as the code `d + 62` (the digits sit at table
index 52..61).

## Message framing

All values are digit strings; every field is at a FIXED position so the Scratch-side parser never
searches — it slices.

**Claim request, project → bridge on `☁ cq`** (28 digits):

```
encode("claim,") + encode(nonce)          nonce = 8 digits, 10000000..99999999
```

**Answers, bridge → everyone on `☁ cr`** — three kinds:

```
busy:    encode("busy," + nonce)                                   exactly 26 digits
link:    encode("link,"   + nonce + ",p,t,") + encode(chunk)       header 36 digits, payload from 37
mirror:  encode("mirror," + nonce + ",p,t,") + encode(chunk)       header 40 digits, payload from 41
```

`p`/`t` are 1-digit part/total numbers (1..9): an answer longer than one cloud value is written as
`p = 1..t` consecutive writes, each ≤ 256 digits, and the receiver joins the parts **in arrival
order** (the bridge paces every write, so parts of one answer arrive in order and interleaved with
other visitors' answers — matching by nonce + kind keeps them apart). The real TurboWarp link
(~230 characters: project id, `cloud_host` with the token IN THE HOSTNAME, both `extension=` URLs —
server/src/ext.js) travels as 3 chunks; the mirror link as 1.

**Why the TurboWarp link and not just the mirror?** The real browsing experience runs on TurboWarp
(keyboard, audio, the packaged paths — docs/ship-it.md §3); the link is the canonical
`claimLinks()` shape the server itself mints for the auto-claim and the `c` event, token in the
`cloud_host` hostname (`wss://<token>.<WILDCARD_BASE>`). The mirror link
(`https://<host>/play/<token>`) is the same session through the hosted player page. The project
lists them in that order: TurboWarp first, mirror second.

## The handshake

1. **Claim (project).** On scratch.mit.edu the green flag draws the claim screen and the claim
   thread (thread D in `main.gs`) writes the claim request with a **nonce derived from the
   millisecond timer** plus a retry counter — 8 digits, effectively collision-free for concurrent
   visitors. `copy_link` starts as `["claiming a session..."]` so the monitor visibly exists.
2. **Retry.** The request is re-written every ~3 s (Scratch paces cloud writes harder than
   TurboWarp; several visitors share the ONE `cq` variable, so overwrites are expected). After ~30
   s without an answer the project **regenerates the nonce** and starts over — this also escapes a
   bridge that restarted and forgot the nonce.
3. **Receive (bridge).** The bridge only reacts to LIVE `cq` writes (Scratch's clouddata does not
   push stored values on connect, which is exactly right: no stale requests). It **dedupes by
   nonce** — the project's retries must not mint twice — and forgets a nonce after 5 minutes, so a
   visitor who missed the answer can simply try again. Malformed values are ignored (anyone on
   Scratch can write `cq`; see "Trust" below).
4. **Mint (server).** The bridge POSTs `/bridge/mint?ttl=<minutes>` with a shared secret — the
   SAME claim store, capacity and stats as `/claim`, the auto-claim and the `c` event; no second
   mint exists. Auto-minted TTL: `BRIDGE_CLAIM_TTL_MINUTES`, default **30 minutes**
   (the anti-hogging window, like `AUTO_CLAIM_TTL_MIN`). The 2-hour `/claim` page and `c`-event
   flows are untouched. Every slot busy → `{ ok:false }` and nothing is minted.
5. **Answer (bridge).** On success the bridge writes the link chunks, then the mirror chunks,
   spaced **≥ 1.1 s apart** (Scratch paces cloud writes; `BRIDGE_WRITE_INTERVAL_MS`). On
   `{ ok:false }` it writes the single busy answer. Both travel with the visitor's nonce.
6. **Show (project).** The claim loop polls `cr` every pass (~6 fps minimum): a changed value is
   parsed positionally; a nonce match collects the chunk. When a kind's parts are complete the
   decoded text REPLACES the stub (first kind) or is appended (second). When BOTH links are in
   `copy_link` the screen says **"your links are in the list - open one"**. A busy answer for our
   nonce switches the screen to **"all sessions are busy - try later"**; a click or the green flag
   retries. Answers for OTHER nonces are ignored — that is what keeps concurrent visitors apart on
   the two shared variables.

A visitor who is **not signed in to Scratch** cannot write cloud variables (the player drops the
set client-side); the screen keeps saying "claiming..." with the hint to sign in. The bridge cannot
tell that case from a bridge outage, and the project's 30-second nonce regeneration keeps trying
either way.

## The cloud-variable budget (Scratch's cap of 10)

```
f0, f1, f2, seq, ev, evk, st, link   (the TurboWarp pipeline, docs/protocol.md)   = 8
cq  (claim request)  +  cr  (answer)                                               = 10   ← AT the cap
```

The frame ring must therefore stay at `RING_K = 3` (stage.gs). The server may send `☁ l2` (the
TurboWarp link of the auto-claim): that name is NOT declared in the sb3, costs nothing against the
cap, and is simply not read on Scratch.

## Queue: deliberately NOT built

One shared `cq` variable means concurrent visitors cannot queue politely — the bridge answers
requests as they arrive (deduped by nonce) and the busy answer covers saturation. A real queue
(per-visitor tickets, ordering, fairness) would need more cloud variables than Scratch allows and
more bridge state than this needs; if demand ever justifies it, the nonce registry is the place to
grow it.

## Trust (read this)

- **Anyone on Scratch can write `cq` and `cr`.** The bridge's writes are attributed to the
  operator's account, but so would a troll's be — Scratch's clouddata does not (and cannot)
  distinguish. Consequences, all accepted by design:
  - A stranger can flood `cq` with claim requests. The bridge dedupes by nonce, forgets after
    5 min, and mints only through the server's own capacity — the flood consumes nothing but log
    lines unless slots are actually free.
  - A stranger can write a `cr` answer for a nonce they saw (nonces are public in `cq`). The
    visitor would open an ATTACKER-CHOSEN link. Mitigation: the visitor copies a link they can
    read in the monitor; TurboWarp links to an unexpected domain are visibly different, and the
    mirror link only ever leads to the operator's own host. This is the same trust level as the
    Scratch comment section — do not claim this bridge to be more than that.
- **The bridge account.** Any Scratcher account can write the project's cloud variables; using the
  PROJECT OWNER's account keeps the writes looking official. The account must be a Scratcher (not
  a "New Scratcher") and signed in — a wrong or anonymous session gets the WS closed.
- **Secrets.** `BRIDGE_SECRET` gates `/bridge/mint` (the server answers 404 without it); the
  Scratch session cookie never leaves the VPS.

## The clouddata protocol (verified live, 2026-12)

What scratch-gui's CloudProvider does, and what the bridge reproduces (server/src/scratch-bridge.js):

- `wss://clouddata.scratch.mit.edu`, header `Origin: https://scratch.mit.edu`; without a valid
  signed-in session the server closes the socket (1000) right after the handshake.
- Every text frame is ONE JSON object **terminated by `\n`** — an unterminated frame is dropped
  SILENTLY (this cost us the first feasibility attempt).
- On open: `{"method":"handshake","user":"<username>","project_id":"<id>"}`; the bridge repeats it
  every 5 s as keepalive (a repeat is a no-op).
- A write: `{"method":"set","user":...,"project_id":...,"name":"☁ cq","value":"..."}`.
- Pushes to other clients: `{"method":"set","project_id":...,"name":...,"value":...}` — newline-
  separated frames may batch several. Your own writes are NOT echoed, and no stored values are
  pushed on connect.
- Value validity: digits, `-`, `.` only (a comma or letter makes the write silently dropped —
  another feasibility finding); names must start with `☁ `; a variable that does not exist in the
  sb3 is accepted and pushed anyway (that is how `cq`/`cr` worked BEFORE the new project upload —
  the bridge could be deployed first).
- Rate limits: keep ≥ ~1.1 s between two writes on the same variable (the bridge paces GLOBALLY to
  stay well clear); reads are pushes, free.

## Tests

- `server/test/scratch-bridge-codec.test.js` — the codec contract: table, round-trips, the fixed
  prefixes (incl. the drift guard against `main.gs`'s pasted literals), claim parse/rejects,
  chunking under the 256 cap and reassembly, the end-to-end encoded handshake.
- `server/test/scratch-bridge.test.js` — the bridge against a MOCK Scratch clouddata (rooms,
  pushes, and the newline rule reproduced): claim → mint through the REAL store and `/bridge/mint`
  route → both links decoded, the token usable; one claim = one mint under retries; the busy
  answer when the store is full; nonce expiry; write pacing; the login helpers (session cookie,
  form login, an honest CAPTCHA refusal).
- `tools/e2e/claim-vm.test.mjs` — the PROJECT side in a headless scratch-vm (the headless VM is
  not TurboWarp, so the claim thread runs like it will on scratch.mit.edu): the written `cq`
  parses; both answers decode into `copy_link` in order; busy state; stale-nonce answers ignored.
  Needs a scratch-vm install (`SCRATCHVM_MODULES`, default `/tmp/scratchvm-test/node_modules`) and
  is skipped without one.
- The live e2e on scratch.mit.edu CANNOT be automated from here (login + CAPTCHA + a shared public
  project) — see the hand-test recipe below.

## Deployment (deploy/)

The bridge runs as the compose service `bridge` (profile `bridge`, same image as the app, no
published ports, no Chromium, read-only rootfs, 256 MB):

```sh
cd ~/scratch-browser/deploy            # the repo is rsynced at ~/scratch-browser on the VPS
# 1. a shared secret (any long random string; the APP needs the same value):
printf 'BRIDGE_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env
# 2. the Scratch account (from the operator's signed-in browser: DevTools → Application → Cookies):
printf 'SCRATCH_USERNAME=%s\n' '-Myths-' >> .env
printf 'SCRATCH_SESSION=%s\n' 'scratchsessionsid=<paste the value>; scratchcsrftoken=<paste>' >> .env
#    (or, instead of a pasted session: SCRATCH_USERNAME + SCRATCH_PASSWORD and the bridge logs in
#     once at startup — it reports a CAPTCHA wall honestly instead of bypassing it)
# 3. the app must learn the same secret, then both come up:
docker compose up -d app               # only the app is recreated (it gained BRIDGE_SECRET)
docker compose --profile bridge up -d bridge
docker compose logs bridge             # "scratch-bridge up: listening on ☁ cq ..."
```

A plain `docker compose up -d` (and the existing `up -d --build` update flow) never touches the
bridge; the profile is opt-in. The bridge reconnects to clouddata with backoff and survives
restarts: in-memory state is only the nonce registry, and the projects re-ask every 3 s.

## Hand-test recipe (5 steps, ~2 minutes, after deploy + project upload)

1. Open `https://scratch.mit.edu/projects/1452639247/` **signed in** (as any Scratcher — for the
   first test, as `-Myths-`), press the green flag. The stage shows "Get a browser session /
   claiming a session for you..." and the `copy_link` monitor (bottom) shows "claiming a session...".
2. On the VPS: `docker compose --profile bridge logs -f bridge` — within ~3 s a line
   `claim <nonce>: minted -> N cloud write(s) queued` appears, then the `wrote ☁ cr = ...` lines.
3. Back on the project page: after ~N × 1.1 s the screen changes to **"your links are in the list -
   open one"** and the monitor lists TWO links: the TurboWarp link first, the mirror second.
4. Select the FIRST link in the monitor, copy it, open it in another tab: TurboWarp loads project
   1452639247 with `cloud_host=wss://<token>.scratch-browser.roow.us` and the browser session
   starts (VPS log: `[claim] bridge minted a personal link`, then a session connect). The second
   link opens the same session idea through the hosted player page.
5. Claim again while `MAX_SESSIONS` slots are busy: the screen flips to **"all sessions are busy -
   try later"**; click the stage once — it claims again the moment a slot frees.

Failure modes worth checking once: signed OUT → the screen never leaves "claiming..." (the hint
line says to sign in); bridge stopped → same screen (the projects re-ask forever, and the bridge
answers fresh nonces when it returns).
