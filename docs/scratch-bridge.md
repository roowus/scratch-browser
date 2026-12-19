# The claim bridge: claiming a session from the project's own public pages

The claim gate ([docs/claiming.md](claiming.md)) has three doors: the `/claim` page, a link minted
inside a connected project (`c` event), and — as an explicitly-configured alternative — the
auto-claim for tokenless connections. All three need the visitor to reach OUR server. On the
project's two PUBLIC claim pages that is impossible for a plain visitor:

- **scratch.mit.edu/projects/1452639247** — the cloud variables go to **Scratch's own clouddata**
  (numeric-only strings, ≤ 256 characters, ~1 write per second per variable, letters stripped).
- **turbowarp.org/1452639247** (PLAIN, no `?cloud_host=`) — the variables go to **TurboWarp's
  default cloud for Scratch-id projects**, `wss://clouddata.turbowarp.org`.

The bridge closes that gap. It is a small service on the VPS that connects to BOTH clouds at once
(signed into Scratch with the **operator's own account**; anonymous on TurboWarp's), listens on the
project's cloud variables, and relays a tiny claim handshake between the project and the
scratch-browser server:

```
visitor's browser (plain turbowarp.org/<id> OR scratch.mit.edu/projects/<id>)
  │  writes  ☁ cq  = encode("claim," + nonce)              (to THAT page's cloud)
  ▼
Scratch clouddata  (wss://clouddata.scratch.mit.edu)   ─┐
TurboWarp default cloud  (wss://clouddata.turbowarp.org) ┘  WS push of every variable update
  ▼
the bridge (VPS, server/src/scratch-bridge.js)
  │  POST /bridge/mint   → the scratch-browser server, SAME claim store as /claim + c
  │  ◄─ { ok, token }  or { ok:false } (all sessions busy)
  │  writes  ☁ cr  = link chunks, then mirror chunks      (or the single busy answer)
  ▼
THE SAME CLOUD the request came from  ── push ──►  every viewer of the project ON THAT CLOUD; each
                                one matches its own nonce, decodes, and puts the two links into the
                                `copy_link` list monitor — selectable DOM text, the one copyable
                                place on both players.
```

A visitor therefore gets a personal TurboWarp link and a personal hosted-player link **on the
project's stage itself**, without ever reaching our server from their machine.

## The two channels, and the same-channel rule

- **scratch** (`wss://clouddata.scratch.mit.edu`): requires the signed-in session cookie; nothing is
  pushed on connect (only LIVE writes); a repeat handshake is a no-op (the bridge repeats it every
  5 s as a keepalive).
- **turbowarp** (`wss://clouddata.turbowarp.org`, verified live 2026-12): NO account needed —
  anonymous writes are accepted for Scratch-id projects. THREE quirks the bridge handles:
  1. a **browser User-Agent is REQUIRED** — the server closes the socket (4006) with a plain
     library UA (docs.turbowarp.org/cloud-variables#advanced);
  2. the **current stored values are PUSHED to a client right after its handshake** (Scratch pushes
     nothing) — so a bridge (re)connect would replay a stale claim request; the bridge ignores `cq`
     writes for a 2.5 s **connect grace** after the socket opens (a live visitor re-writes its claim
     every ~3 s, so nothing real is lost);
  3. a **repeat handshake CLOSES the socket (4000)** — the Scratch channel's 5 s keepalive
     handshake must be OFF here; TurboWarp keeps the connection alive with WebSocket pings
     (answered automatically by the `ws` library).

The protocol frames are otherwise IDENTICAL on both clouds (newline-terminated JSON, `method: set`,
same push shape). **An answer is written back ONLY on the channel the request came from**: a plain
TurboWarp visitor cannot see Scratch-cloud writes and vice versa. Each channel has its OWN paced
write queue (the ≥ 1.1 s limit is per server), so one channel's burst never delays the other.

**One mint per nonce across BOTH channels.** TurboWarp's default cloud replicates Scratch's cloud
variables one-way (Scratch → TurboWarp), so a scratch.mit.edu visitor's claim can show up on the
TurboWarp channel too. The registry is shared: the nonce is minted once, the answer is CACHED, and
a later sighting of the same nonce on the other channel replays that cached answer there (no second
mint; a duplicate sighting on the SAME channel — the project's retries — does nothing). This is
also the safety net if the replication ever turns out to be bidirectional: whichever channel the
visitor actually reads gets the answer.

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
busy:    encode("busy," + nonce)                                   exactly 26 digits (legacy)
         encode("busy," + nonce + ",f,c,")                         exactly 36 digits (with counts)
link:    encode("link,"   + nonce + ",p,t,") + encode(chunk)       header 36 digits, payload from 37
mirror:  encode("mirror," + nonce + ",p,t,") + encode(chunk)       header 40 digits, payload from 41
```

The counted busy shape carries the slot counts the server KNOWS when it refused the mint — `f` =
free slots (0 when full), `c` = the claim capacity (MAX_SESSIONS minus CLAIM_RESERVE), 1 digit
each, comma-validated like a link answer's fields. The claim screen says
**"0/2 sessions free - try again in ~30 s"** instead of a bare "all busy". Both busy shapes stay
valid forever: the legacy one has no counts (the project keeps the old generic wording), and an
older project ignores the counts it does not know about. `/bridge/mint`'s busy JSON sends
`{ ok:false, retryMs, free, capacity }`; the bridge folds them in via `encodeBusyAnswer()`.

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
   thread (thread D in `main.gs`) writes the claim request with a **nonce of 8 random digits**
   (`random()`, seeded per session) — the original timer-derived derivation was a LIVE BUG: every
   fresh page runs its first claim at `timer ≈ FALLBACK_SECS`, so every visitor's first "random"
   nonce was one of the same few values and the bridge's one-claim-per-nonce dedupe silently ate
   the claims of everyone who loaded the page after someone else. `copy_link` starts as
   `["claiming a session..."]` so the monitor visibly exists.
   On PLAIN TurboWarp the claim used to start only when the fallback screen appeared
   (FALLBACK_SECS = 6 s of dead waiting before the first write) — a full claim took ~11 s measured
   live. The request is now written the MOMENT the flag runs (the gate is `got_frame == 0` + an
   idle `st`, not the fallback screen): it is harmless everywhere (a cloud_host TurboWarp's `cq`
   reaches OUR server, which ignores it; a refusal sets `st` and stops the thread; frames set
   `got_frame = 1` and stop it too). Measured in a headless VM playing the bridge: flag → both
   links visible in ~2.7 s (was ~10.2 s).
2. **Retry.** The request is re-written every ~3 s (Scratch paces cloud writes harder than
   TurboWarp; several visitors share the ONE `cq` variable, so overwrites are expected). After ~30
   s without an answer the project **regenerates the nonce** and starts over — this also escapes a
   bridge that restarted and forgot the nonce.
3. **Receive (bridge).** The bridge only reacts to LIVE `cq` writes — Scratch's clouddata never
   pushes stored values, and TurboWarp's post-handshake stored-value replay is swallowed by the
   connect grace (see "The two channels"). It **dedupes by nonce across both channels** — the
   project's retries must not mint twice — and forgets a nonce after 5 minutes, so a visitor who
   missed the answer can simply try again. Malformed values are ignored (anyone on either cloud can
   write `cq`; see "Trust" below).
4. **Mint (server).** The bridge POSTs `/bridge/mint?ttl=<minutes>` with a shared secret — the
   SAME claim store, capacity and stats as `/claim` and the `c` event; no second mint exists.
   Bridge-minted TTL: `BRIDGE_CLAIM_TTL_MINUTES`, default **30 minutes** (the anti-hogging window;
   `AUTO_CLAIM_TTL_MIN` ships as 0/off, so the bridge is the only short-TTL minter). The 2-hour
   `/claim` page and `c`-event flows are untouched. Every slot busy → `{ ok:false }` and nothing is
   minted.
5. **Answer (bridge).** On success the bridge writes the link chunks, then the mirror chunks, ON
   THE CHANNEL THE REQUEST CAME FROM, paced PER CHANNEL (each channel has its own write queue):
   **≥ 1.1 s apart on Scratch** (Scratch paces cloud writes; `BRIDGE_WRITE_INTERVAL_MS`), **≥ 0.6 s
   apart on TurboWarp** (`BRIDGE_TW_WRITE_INTERVAL_MS` — verified live 2026-12 with two connections
   against clouddata.turbowarp.org: every write delivered, in order, at 0.6 s spacing; ~200 ms
   reorders and 50 ms spacing loses writes, so 600 ms keeps a 3x margin). On `{ ok:false }` it
   writes the single busy answer, carrying the refusal's free/capacity counts when the server sent
   them. Both travel with the visitor's nonce.
6. **Show (project).** The claim loop polls `cr` every pass (~6 fps minimum): a changed value is
   parsed positionally; a nonce match collects the chunk. When a kind's parts are complete the
   decoded text REPLACES the stub (first kind) or is appended (second). When BOTH links are in
   `copy_link` the screen says **"your links are in the list - open one"**. A busy answer for our
   nonce switches the screen to **"0/2 sessions free - try again in ~30 s"** (the counts from the
   36-digit busy shape; the legacy 26-digit one keeps the old **"all sessions are busy - try
   later"**); a click or the green flag retries. Answers for OTHER nonces are ignored — that is
   what keeps concurrent visitors apart on the two shared variables.
   The `copy_link` monitor's VISIBILITY is switched at runtime with `show list` / `hide list`
   (goboscript compiles these to the data_showlist / data_hidelist blocks): SHOWN whenever the
   claim thread writes it (waiting, claiming, busy, links) and HIDDEN the moment a frame proves the
   server connected us (browsing started) — the render loop hides it once, `mon_vis` mirrors the
   un-readable state.

A visitor who is **not signed in to Scratch** cannot write cloud variables (the player drops the
set client-side); the screen keeps saying "claiming..." with the hint to sign in. The bridge cannot
tell that case from a bridge outage, and the project's 30-second nonce regeneration keeps trying
either way.

## The cloud-variable budget (Scratch's cap of 10)

```
f0, f1, f2, seq, ev, evk, st, link, l2   (the TurboWarp pipeline, docs/protocol.md)   = 9
cq  (claim request)  +  cr  (answer)                                                  = 11   ← OVER the cap
```

Since the auto-claim (docs/claiming.md "The two links") the project also reads `☁ l2` — the
TurboWarp link of the mint, listed in the `copy_link` monitor before the mirror link. TurboWarp
(where `☁ l2` is the one that matters) has no cloud-variable cap, so the built sb3 declares all
eleven and loads fine everywhere; but SCRATCH'S WEBSITE refuses an 11th cloud variable, so the
plain-Scratch deliverable must demote `☁ l2` to a NORMAL variable before upload — one line in the
deliverable bake, next to the extension stripping (scratch-vm applies cloud writes only to
`isCloud` variables, so a demoted `☁ l2` simply never receives anything: on Scratch the bridge
owns the links via `cq`/`cr` and the variable sits idle, exactly the old "not read on Scratch"
state). The frame ring must therefore stay at `RING_K = 3` (stage.gs).

## Queue: deliberately NOT built

One shared `cq` variable means concurrent visitors cannot queue politely — the bridge answers
requests as they arrive (deduped by nonce) and the busy answer covers saturation. A real queue
(per-visitor tickets, ordering, fairness) would need more cloud variables than Scratch allows and
more bridge state than this needs; if demand ever justifies it, the nonce registry is the place to
grow it.

## Trust (read this)

- **Anyone on Scratch can write `cq` and `cr` — and on plain TurboWarp too (no account at all
  needed there).** The bridge's Scratch writes are attributed to the operator's account, but so
  would a troll's be — neither cloud distinguishes. Consequences, all accepted by design:
  - A stranger can flood `cq` with claim requests. The bridge dedupes by nonce, forgets after
    5 min, and mints only through the server's own capacity — the flood consumes nothing but log
    lines unless slots are actually free.
  - A stranger can write a `cr` answer for a nonce they saw (nonces are public in `cq`). The
    visitor would open an ATTACKER-CHOSEN link. Mitigation: the visitor copies a link they can
    read in the monitor; TurboWarp links to an unexpected domain are visibly different, and the
    mirror link only ever leads to the operator's own host. This is the same trust level as the
    Scratch comment section — do not claim this bridge to be more than that.
- **The bridge account.** Writes to this project's cloud variables are accepted ONLY from the
  PROJECT OWNER's account (`-Myths-`) — verified live 2026-12 both directions: `-Myths-` writes
  propagate, while writes from OTHER valid Scratcher sessions (`-Centroid-`, `BigBoyStudios798`)
  are silently ignored (socket open, handshake fine, write swallowed: not broadcast, not stored).
  The account must also be signed in — a wrong or anonymous session gets the WS closed (1000).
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
- **Do NOT trust the public `/logs` endpoint as ground truth** (`clouddata.scratch.mit.edu/logs?
  projectid=...`): it has been observed FROZEN for this project — it stopped appending for ~6 hours
  on 2026-12-19 while writes still propagated socket-to-socket (cross-socket echo: A writes,
  B receives the push ~40 ms later). Every "the write was dropped because it is absent from the
  log" conclusion drawn during that window was wrong. To verify a write, use a SECOND clouddata
  connection (same Origin + session cookie, it never writes) and wait for the value's echo push.
  That is exactly what the bridge's built-in monitor + watchdog do (server/src/scratch-bridge.js:
  a scratch-channel cr write with no echo within `BRIDGE_ECHO_TIMEOUT_MS`, default 10 s, warns
  loudly once).
- **Silent TEMPORARY write bans are real (observed 2026-12-19).** A third drop mode beyond the
  owner gate and the dead session: after ~12 h of automated write testing (98 writes/12 min at
  one point), EVERY write from the account stopped landing — Scratch socket open, handshake
  accepted, `/session/` alive, no close code, nothing broadcast, nothing stored, `/logs` stops
  appending. Verified account-wide, not project-specific (test writes to two OTHER projects
  dropped too), and independent of the client stack (node `ws`, a real Chromium page-context
  WebSocket) and of session freshness (a freshly rotated browser-login session dropped the same
  way) from BOTH egress IPs (workstation + VPS). Ground truth that distinguishes "dropped" from
  "not pushed yet": TurboWarp's default cloud replays the STORED values to every new connection
  and replicates Scratch writes one-way — write on Scratch, then open a FRESH TurboWarp cloud
  connection and compare the stored `cq`. Recovery: the ban is temporary (Scratch anti-abuse);
  stop hammering, keep the bridge's backoff, and re-probe with ONE cheap write every few minutes.
- Rate limits: keep ≥ ~1.1 s between two writes on the same variable ON SCRATCH (the bridge paces
  per channel to stay well clear); on TURBOWARP's default cloud 0.6 s on one variable is verified
  safe (every write delivered, in order; ~200 ms reorders, 50 ms loses writes — the bridge uses
  600 ms). Reads are pushes, free.

## Tests

- `server/test/scratch-bridge-codec.test.js` — the codec contract: table, round-trips, the fixed
  prefixes (incl. the drift guard against `main.gs`'s pasted literals), claim parse/rejects,
  chunking under the 256 cap and reassembly, the end-to-end encoded handshake.
- `server/test/scratch-bridge.test.js` — the bridge against MOCK clouds (a Scratch-like room set and
  a TurboWarp-like one that replays stored values on the first handshake and closes on a repeat
  handshake): claim → mint through the REAL store and `/bridge/mint` route → both links decoded, the
  token usable; one claim = one mint under retries; the busy answer when the store is full; nonce
  expiry; write pacing; the DUAL-CHANNEL behaviour (a TurboWarp claim answered on the TurboWarp
  channel and never on Scratch and vice versa; the same nonce on both channels = ONE mint with the
  cached answer replayed cross-channel, busy answers included; the stored-value connect grace); the
  login helpers (session cookie, form login, an honest CAPTCHA refusal).
- `tools/e2e/claim-vm.test.mjs` — the PROJECT side in a headless scratch-vm (the headless VM is
  not TurboWarp, so the claim thread runs like it will on scratch.mit.edu): the written `cq`
  parses; both answers decode into `copy_link` in order; busy state; stale-nonce answers ignored.
  Needs a scratch-vm install (`SCRATCHVM_MODULES`, default `/tmp/scratchvm-test/node_modules`) and
  is skipped without one.
- The live e2e on scratch.mit.edu CANNOT be fully automated from here (login + CAPTCHA + a shared public
  project) — the bridge's Scratch channel is verified with a direct clouddata client writing an
  encoded claim (below), and the plain-TurboWarp flow end to end with a headless player. See the
  hand-test recipes at the bottom.

## Deployment (deploy/)

The bridge runs as the compose service `bridge` (profile `bridge`, same image as the app, no
published ports, no Chromium, read-only rootfs, 256 MB):

```sh
cd ~/scratch-browser/deploy            # the repo is rsynced at ~/scratch-browser on the VPS
# 1. a shared secret (any long random string; the APP needs the same value):
printf 'BRIDGE_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env
# 2. the Scratch account: EITHER a pasted session cookie (from a signed-in browser: DevTools →
#    Application → Cookies), OR username + password and the bridge logs in once at startup
#    (it reports a CAPTCHA wall honestly instead of bypassing it):
printf 'SCRATCH_USERNAME=%s\n' '-Myths-' >> .env
printf 'SCRATCH_PASSWORD=%s\n' '<the account password>' >> .env
# 3. the separation is the point — auto-claim OFF explicitly (it is the default, this pins it):
printf 'AUTO_CLAIM_TTL_MIN=0\n' >> .env
# 4. the app must learn the same secret, then both come up:
docker compose up -d app               # only the app is recreated (it gained BRIDGE_SECRET)
docker compose --profile bridge up -d bridge
docker compose logs bridge             # "scratch-bridge up: listening on ☁ cq ..." on scratch + turbowarp
```

The bridge connects to BOTH clouds (scratch + turbowarp; `TW_CLOUD_URL=""` in .env keeps the
Scratch channel only). A plain `docker compose up -d` (and the existing `up -d --build` update
flow) never touches the bridge; the profile is opt-in. The bridge reconnects with backoff and
survives restarts: in-memory state is only the nonce registry + answer cache, and the projects
re-ask every 3 s.

Notes:

- The uploaded project must be the build WITH the `cq`/`cr` cloud variables (this repo's
  `scratch/browser`, 10/10 cloud vars); the bridge itself works even against the OLD upload (it
  just writes `cr` into the void and no project reads it). The plain-TurboWarp claim needs the SAME
  uploaded copy — the by-ID project on turbowarp.org IS the Scratch-hosted sb3 (monitor included).
- The bridge listens on TWO clouds. The TurboWarp channel needs no credentials (it sends the
  browser User-Agent TurboWarp requires); the Scratch channel needs the account above.
- `AUTO_CLAIM_TTL_MIN=0` in .env keeps the use interface from ever minting (docs/claiming.md "The
  two interfaces" — the separation is the shipped flow's point).
- The Scratch session cookie, when pasted, expires (Scratch sessions last weeks/months, not
  forever): when the log shows the Scratch clouddata closing every handshake, re-paste a fresh
  `SCRATCH_SESSION` and `docker compose --profile bridge up -d bridge` again. The form login
  (SCRATCH_PASSWORD) re-authenticates at every bridge start instead.

## Hand-test recipe (5 steps, ~2 minutes, after deploy + project upload)

1. Open `https://scratch.mit.edu/projects/1452639247/` **signed in** (as any Scratcher — for the
   first test, as `-Myths-`), press the green flag. The stage shows "Get a browser session /
   claiming a session for you..." and the `copy_link` monitor (bottom) shows "claiming a session...".
2. On the VPS: `docker compose --profile bridge logs -f bridge` — within ~3 s a line
   `claim <nonce>: minted -> N cloud write(s) queued` appears, then the `wrote ☁ cr = ...` lines.
3. Back on the project page: after ~2-3 s on plain TurboWarp (the claim goes out on the flag, the
   TurboWarp channel paces 0.6 s; Scratch's channel stays at 1.1 s per write) the screen changes to
   **"your links are in the list - open one"** and the monitor lists TWO links: the TurboWarp link
   first, the mirror second.
4. Select the FIRST link in the monitor, copy it, open it in another tab: TurboWarp loads project
   1452639247 with `cloud_host=wss://<token>.scratch-browser.roow.us` and the browser session
   starts (VPS log: `[claim] bridge minted a personal link`, then a session connect). The second
   link opens the same session idea through the hosted player page.
5. Claim again while `MAX_SESSIONS` slots are busy: the screen flips to **"0/2 sessions free - try
   again in ~30 s"** (the busy answer's counts) and the monitor says the same; click the stage once
   — it claims again the moment a slot frees.

Failure modes worth checking once: signed OUT → the screen never leaves "claiming..." (the hint
line says to sign in); bridge stopped → same screen (the projects re-ask forever, and the bridge
answers fresh nonces when it returns).

**Plain-TurboWarp hand-test (the claim interface without Scratch):** open
`turbowarp.org/1452639247` (NO `cloud_host` parameter), green-flag it — the claim request is written
at once (no more 6 s wait; the bridge answers on TurboWarp's default cloud) and within ~3 s the
claim screen takes over with the `copy_link` monitor filled with the two links. This path needs NO
Scratch sign-in at all, which is what makes it automatable end to end (it was verified live on
2026-12 with a headless player).
