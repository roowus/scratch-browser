# The claim bridge: claiming a session from the project's own public page

The claim gate ([docs/claiming.md](claiming.md)) has three doors: the `/claim` page, a link minted
inside a connected project (`c` event), and — as an explicitly-configured alternative — the
auto-claim for tokenless connections. All three need the visitor to reach OUR server. The project's
PLAIN public claim page cannot:

- **turbowarp.org/1452639247** (PLAIN, no `?cloud_host=`) — the variables go to **TurboWarp's
  default cloud for Scratch-id projects**, `wss://clouddata.turbowarp.org`.

The bridge closes that gap. It is a small service on the VPS that connects to that cloud, listens
on the project's cloud variables, and relays a tiny claim handshake between the project and the
scratch-browser server:

```
visitor's browser (plain turbowarp.org/<id>)
  │  writes  ☁ cq  = encode("claim," + nonce)
  ▼
TurboWarp default cloud  (wss://clouddata.turbowarp.org)   WS push of every variable update
  ▼
the bridge (VPS, server/src/scratch-bridge.js)
  │  POST /bridge/mint   → the scratch-browser server, SAME claim store as /claim + c
  │  ◄─ { ok, token }  or { ok:false } (all sessions busy)
  │  writes  ☁ cr  = link chunks, then mirror chunks      (or the single busy answer)
  ▼
the same cloud  ── push ──►  every viewer of the project; each one matches its own nonce, decodes,
                             and puts the two links into the `copy_link` list monitor — selectable
                             DOM text, the one copyable place on the player.
```

A visitor therefore gets a personal TurboWarp link and a personal hosted-player link **on the
project's stage itself**, without ever reaching our server from their machine.

## Scratch.mit.edu: NO claiming (the instruction screen)

The Scratch channel (`wss://clouddata.scratch.mit.edu`) was REMOVED, together with the project's
Scratch-side claim flow. Why (all verified live 2026-12):

- **The channel needed the operator's Scratch session.** Only writes from the PROJECT OWNER's
  account (`-Myths-`) ever propagated; other valid Scratcher sessions were silently ignored, and an
  anonymous or wrong session got the socket closed (1000). That put a live Scratch credential into
  the bridge's environment for a feature whose TurboWarp side never needed one.
- **Scratch's clouddata silently dropped our writes.** Three independent drop modes were
  documented while it ran: writes ignored from every account except the owner; a dead/expired
  session; and a silent TEMPORARY anti-abuse write ban (account-wide, client-independent, ~12 h
  after automated write testing). The echo-monitor + watchdog machinery that diagnosed this is gone
  with the channel — see git history for it and for the full clouddata.scratch.mit.edu protocol
  notes.

So on scratch.mit.edu (tw_ok == 0) the project does NOT claim at all: the flag draws the static
instruction screen (`draw_scratch_instructions` in main.gs) — title **"Run the browser on
TurboWarp"** — and the `copy_link` list monitor (baked in, visible at the bottom of the stage)
holds ONE item: the FULL TurboWarp link WITH the cloud host baked in
(`turbowarp.org/1452639247?cloud_host=wss://scratch-browser.roow.us`, the `tw_link_full` tunable).
A visitor copies it, opens it, and lands in the working browser with zero configuration — the
TurboWarp page auto-mints a session when a slot is free (the bridge's own claim there), no `/claim`
page step needed.

## The one channel's quirks (verified live 2026-12)

`wss://clouddata.turbowarp.org`, anonymous writes accepted for Scratch-id projects. THREE quirks
the bridge handles:

1. a **browser User-Agent is REQUIRED** — the server closes the socket (4006) with a plain
   library UA (docs.turbowarp.org/cloud-variables#advanced);
2. the **current stored values are PUSHED to a client right after its handshake** — so a bridge
   (re)connect would replay a stale claim request; the bridge ignores `cq` writes for a 2.5 s
   **connect grace** after the socket opens (a live visitor re-writes its claim every ~3 s, so
   nothing real is lost);
3. a **repeat handshake CLOSES the socket (4000)** — TurboWarp keeps the connection alive with
   WebSocket pings (answered automatically by the `ws` library), so the bridge never repeats the
   handshake. The handshake's `user` must be a NON-EMPTY string (an empty one is closed 4002);
   any SHORT string works — Scratch username rules apply (non-empty, ≤ 20 characters; longer
   names are closed 4002, verified live). The bridge uses `BRIDGE_USER` (default
   `scratch-browser`), and needs
   **no Scratch account at all**.

Frame protocol (mirrors scratch-gui's CloudProvider): every text frame is ONE newline-terminated
JSON object — the trailing `\n` is REQUIRED (unterminated frames are dropped silently). On open:
`{"method":"handshake","user":...,"project_id":"..."}`; a write: `{"method":"set","user":...,
"project_id":...,"name":"☁ cq","value":"..."}`; pushes of other clients' sets have no `user`
field. Your own writes are NOT echoed to you. Rate limits: ≥ ~0.6 s between two writes on one
variable (verified live with two connections: every write delivered, in order, at 0.6 s spacing;
~200 ms reorders, 50 ms loses writes — the bridge paces 600 ms). Reads are pushes, free.

## The numeric codec (server/src/scratch-bridge-codec.js)

TurboWarp's default cloud for Scratch-id projects applies the SAME value rules as Scratch's own
cloud (digits, `-`, `.` only; ≤ 256 chars), so every message is encoded **2 digits per symbol**.
The symbol table (74 entries, codes `10..83`, zero-padded, in this order) covers everything a link
can contain:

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

1. **Claim (project, PLAIN TurboWarp only).** The claim thread (thread D in `main.gs`) writes the
   claim request with a **nonce of 8 random digits** (`random()`, seeded per session) — the
   original timer-derived derivation was a LIVE BUG: every fresh page runs its first claim at
   `timer ≈ FALLBACK_SECS`, so every visitor's first "random" nonce was one of the same few values
   and the bridge's one-claim-per-nonce dedupe silently ate the claims of everyone who loaded the
   page after someone else. `copy_link` starts as `["claiming a session..."]` so the monitor
   visibly exists. The request is written the MOMENT the flag runs (the gate is `got_frame == 0` +
   an idle `st`, not the 6 s fallback screen): it is harmless everywhere (a cloud_host TurboWarp's
   `cq` reaches OUR server, which ignores it; a refusal sets `st` and stops the thread; frames set
   `got_frame = 1` and stop it too). On scratch.mit.edu the thread NEVER runs (tw_ok == 0 gets the
   instruction screen). Measured in a headless VM playing the bridge: flag → both links visible in
   ~2.7 s.
2. **Retry.** The request is re-written every ~3 s (several visitors share the ONE `cq` variable,
   so overwrites are expected). After ~30 s without an answer the project **regenerates the
   nonce** and starts over — this also escapes a bridge that restarted and forgot the nonce.
3. **Receive (bridge).** The bridge only reacts to LIVE `cq` writes — TurboWarp's post-handshake
   stored-value replay is swallowed by the connect grace (see the quirks above). It **dedupes by
   nonce** — the project's retries must not mint twice — and forgets a nonce after 5 minutes, so a
   visitor who missed the answer can simply try again. Malformed values are ignored (anyone can
   write `cq`; see "Trust" below).
4. **Mint (server).** The bridge POSTs `/bridge/mint?ttl=<minutes>` with a shared secret — the
   SAME claim store, capacity and stats as `/claim` and the `c` event; no second mint exists.
   Bridge-minted TTL: `BRIDGE_CLAIM_TTL_MINUTES`, default **30 minutes** (the anti-hogging window;
   `AUTO_CLAIM_TTL_MIN` ships as 0/off, so the bridge is the only short-TTL minter). The 2-hour
   `/claim` page and `c`-event flows are untouched. Every slot busy → `{ ok:false }` and nothing is
   minted.
5. **Answer (bridge).** On success the bridge writes the link chunks, then the mirror chunks,
   paced ≥ 0.6 s apart (`BRIDGE_WRITE_INTERVAL_MS`). On `{ ok:false }` it writes the single busy
   answer, carrying the refusal's free/capacity counts when the server sent them. Both travel with
   the visitor's nonce.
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
   claim thread writes it (waiting, claiming, busy, links) and HIDDEN the moment a frame proves
   the server connected us (browsing started) — the render loop hides it once, `mon_vis` mirrors
   the un-readable state. On SCRATCH the monitor is never hidden after the flag: it permanently
   shows the full link (that IS the page's purpose).

## Queue: deliberately NOT built

One shared `cq` variable means concurrent visitors cannot queue politely — the bridge answers
requests as they arrive (deduped by nonce) and the busy answer covers saturation. A real queue
(per-visitor tickets, ordering, fairness) would need more cloud variables than Scratch allows and
more bridge state than this needs; if demand ever justifies it, the nonce registry is the place to
grow it.

## Trust (read this)

- **Anyone can write `cq` and `cr`** (TurboWarp's default cloud needs no account at all). The
  bridge's writes are attributed to a throwaway handshake name — nothing distinguishes them from a
  troll's. Consequences, all accepted by design:
  - A stranger can flood `cq` with claim requests. The bridge dedupes by nonce, forgets after
    5 min, and mints only through the server's own capacity — the flood consumes nothing but log
    lines unless slots are actually free.
  - A stranger can write a `cr` answer for a nonce they saw (nonces are public in `cq`). The
    visitor would open an ATTACKER-CHOSEN link. Mitigation: the visitor copies a link they can
    read in the monitor; TurboWarp links to an unexpected domain are visibly different, and the
    mirror link only ever leads to the operator's own host. This is the same trust level as the
    Scratch comment section — do not claim this bridge to be more than that.
- **Secrets.** `BRIDGE_SECRET` gates `/bridge/mint` (the server answers 404 without it). There is
  no Scratch credential anywhere in the deployment any more.

## Tests

- `server/test/scratch-bridge-codec.test.js` — the codec contract: table, round-trips, the fixed
  prefixes (incl. the drift guard against `main.gs`'s pasted literals), claim parse/rejects,
  chunking under the 256 cap and reassembly, the end-to-end encoded handshake.
- `server/test/scratch-bridge.test.js` — the bridge against MOCK clouds (a plain clouddata room and
  a TurboWarp-like one that replays stored values on the first handshake and closes on a repeat
  handshake): claim → mint through the REAL store and `/bridge/mint` route → both links decoded, the
  token usable; one claim = one mint under retries; the busy answer when the store is full; nonce
  expiry; write pacing; the stored-value connect grace.
- `tools/e2e/claim-vm.test.mjs` — the PROJECT side in a headless scratch-vm: scratch mode shows the
  instruction screen (the full link in `copy_link`, NO cq write), and — with `tw_ok` set to 1, the
  headless stand-in for plain turbowarp.org — the claim request parses, both answers decode into
  `copy_link` in order, busy state, stale-nonce answers ignored. Needs a scratch-vm install
  (`SCRATCHVM_MODULES`, default `/tmp/scratchvm-test/node_modules`) and is skipped without one.
- The plain-TurboWarp flow end to end was verified live on 2026-12 with a headless player; the
  clouddata.turbowarp.org channel directly with a raw client writing an encoded claim.

## Deployment (deploy/)

The bridge runs as the compose service `bridge` (profile `bridge`, same image as the app, no
published ports, no Chromium, read-only rootfs, 256 MB):

```sh
cd ~/scratch-browser/deploy            # the repo is rsynced at ~/scratch-browser on the VPS
# 1. a shared secret (any long random string; the APP needs the same value):
printf 'BRIDGE_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env
# 2. NO Scratch credentials. The handshake username defaults to "scratch-browser";
#    set BRIDGE_USER in .env to change it. Pin the separation explicitly (it is the default):
printf 'AUTO_CLAIM_TTL_MIN=0\n' >> .env
# 3. the app must learn the same secret, then both come up:
docker compose up -d app               # only the app is recreated (it gained BRIDGE_SECRET)
docker compose --profile bridge up -d bridge
docker compose logs bridge             # "scratch-bridge up: listening on ☁ cq ..." on clouddata.turbowarp.org
```

A plain `docker compose up -d` (and the existing `up -d --build` update flow) never touches the
bridge; the profile is opt-in. The bridge reconnects with backoff and survives restarts: in-memory
state is only the nonce registry, and the project re-asks every 3 s.

Notes:

- `AUTO_CLAIM_TTL_MIN=0` in .env keeps the use interface from ever minting (docs/claiming.md "The
  two interfaces" — the separation is the shipped flow's point).
- The bridge needs OUTBOUND access to clouddata.turbowarp.org only.

## Hand-test recipe (~1 minute, after deploy + project upload)

1. Open `turbowarp.org/1452639247` (NO `cloud_host` parameter), green-flag it. The claim request is
   written at once (no 6 s wait; the fallback screen still appears after 6 s while the bridge
   works), and the `copy_link` monitor (bottom left) shows "claiming a session...".
2. On the VPS: `docker compose --profile bridge logs -f bridge` — within ~3 s a line
   `claim <nonce>: minted -> N cloud write(s) queued` appears, then the `wrote ☁ cr = ...` lines.
3. Back on the project page: after ~2-3 s (the answer chunks are paced 0.6 s apart) the screen
   changes to **"your links are in the list - open one"** and the monitor lists TWO links: the
   TurboWarp link first, the mirror second.
4. Select the FIRST link in the monitor, copy it, open it in another tab: TurboWarp loads project
   1452639247 with `cloud_host=wss://<token>.scratch-browser.roow.us` and the browser session
   starts (VPS log: `[claim] bridge minted a personal link`, then a session connect). The second
   link opens the same session idea through the hosted player page.
5. Claim again while `MAX_SESSIONS` slots are busy: the screen flips to **"0/2 sessions free - try
   again in ~30 s"** (the busy answer's counts) and the monitor says the same; click the stage once
   — it claims again the moment a slot frees.

Failure modes worth checking once: bridge stopped → "claiming..." forever (the project re-asks
forever, and the bridge answers fresh nonces when it returns).

**Scratch.mit.edu hand-test:** open the project page signed in or out (it makes no difference any
more), green-flag it: the stage shows **"Run the browser on TurboWarp"** and the `copy_link`
monitor holds exactly one item, the full TurboWarp link with the cloud host — no "claiming..."
line, no cq traffic anywhere (the bridge's log stays quiet about it; Scratch cloud writes from the
project do not exist in this build).
