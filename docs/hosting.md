# Hosting Scratch Browser for other people

Question: you (the host) want to let other people run the browser project. Four concerns:
encryption, isolation (users "running stuff on a computer" — and sites like Google Maps
seeing *your* IP), how to host safely, and your own privacy. This doc designs the answer;
the runnable artifact is [`deploy/`](../deploy/README.md).

Baseline facts from the code (all read from `server/src`, nothing changed for this design):

- `server/src/index.js`: one port serves the cloud WebSocket **and** the player page over
  HTTP. `MAX_SESSIONS` (default 4) is the only global cap; when full, connections get
  close code 4003. It prints an honest warning when listening beyond localhost: "Anyone
  who can reach this port can use the browser."
- `server/src/policy.js`: SSRF guard — blocks loopback/LAN/CGNAT/metadata IPs (including
  exotic IPv4 spellings and IPv6-mapped forms), blocked hostname suffixes, non-http(s)
  schemes, credentials-in-URL. Every request and redirect hop is re-checked (session-wide
  `route` handler). Its own header says DNS rebinding is only *partly* mitigated (TOCTOU
  between our check and Chromium's connect) and names the robust fix: a network namespace
  / container egress firewall. This doc treats the container as the real wall, policy.js
  as defence in depth.
- `server/src/session.js`: one fresh `browser.newContext()` per connection — no shared
  cookies/storage, nothing persisted; downloads, permissions, popups, dialogs, service
  workers denied; WebRTC non-proxied UDP disabled; 512 MiB JS heap per renderer. **Every
  session's traffic goes through a per-session `FilteringProxy`** that re-checks each
  destination host. Session caps already exist: **10 min idle timeout, 1 h max lifetime,
  768 MiB page heap, 15 s navigation timeout** (BrowserSession defaults).
- `server/src/cloud.js`: Scratch/TurboWarp cloud protocol; the handshake carries
  `project_id` and `user` (a username the client picks). `CloudConnection` keeps the raw
  upgrade `request`, so auth hooks are possible in code — but everything below is
  designed to need **zero source changes**.
- `server/src/stealth.js`: one coherent desktop-Chrome-on-Linux identity for the shared
  browser; explicitly not an IP-reputation or anti-abuse tool.

---

## 1. Topology options

### (a) Home machine + Tailscale (your current dev setup)

`tailscale serve` already gives TLS/WSS with tailnet certificates — but only **inside
your tailnet**. Making it public means Tailscale **Funnel**: free, but with real limits:

- Only ports 443, 8443, 10000; one node's hostname is `machine.tailnet.ts.net` (Let's
  Encrypt certs through Tailscale; you don't control DNS records beyond that).
- Traffic is relayed through Tailscale's infrastructure; throughput is fine for a few
  viewers but your **home upload link** is the bottleneck for pixel frames (measured
  ~0.5–1 MB/s per active session before compression; WS_DEFLATE shrinks it ~3.5x).
- **The killer: the egress IP is still your home IP.** Funnel changes how visitors reach
  you, not how the browser reaches the internet. Google Maps would still see your home
  address. This option does **not** solve concern (2).
- ToS note: pointing Funnel at a service that lets anyone drive a browser is exactly the
  kind of use that can draw complaints on your home connection/IP.

**Use for:** friends on your tailnet only, or a demo behind Funnel where everyone knows
it's your IP. Cost: $0.

### (b) Cheap VPS + Docker + Caddy — **the recommended default**

A $5–7/mo VPS (Hetzner CX22: ~€4/mo for 2 vCPU / 4 GB / 40 GB; Netcup and Scaleway
similar. Oracle Cloud's free ARM tier also works if you don't mind the sign-up friction).
Run `deploy/docker-compose.yml`: Caddy terminates TLS (automatic Let's Encrypt) and
reverse-proxies to the server container; both on an internal network with no published
port for the app.

- **Sites visited see the VPS's IP.** Your home IP never appears — this fully solves the
  "Google sees my IP" concern. Getting a datacenter IP flagged by Google captchas is
  *expected* (stealth.js says network reputation "cannot be fixed in code").
- Latency: visitors connect to the VPS directly (typically 5–30 ms within a region); the
  one place you'll notice is *your own* debugging trips home→VPS.
- Cost: ~$5–7/mo + domain (~$10/yr). Capacity: 3 sessions comfortably on 4 GB
  (`MAX_SESSIONS=3`), each self-terminating after 10 min idle / 1 h lifetime.

### (c) Browser on a VPS behind an auth proxy

Same as (b) with the auth moved from Caddy into a dedicated proxy (oauth2-proxy, Authelia,
or a home-grown token check). Worth it only when you need *real* identities (per-user
audit, revocation, SSO). For "let five friends use it," Caddy's basic-auth or URL-token
gate (section 3) is strictly simpler and just as private. Keep (c) in mind if this ever
grows past "people you know."

### Verdict

**(b)**. Egress is not your home IP, TLS is automatic, cost is one coffee per month, and
every hardening knob (containers, nftables, per-user tokens) is right there.

---

## 2. Isolation: what a malicious user can and cannot do

Threat model: a user is a Scratch project (arbitrary code in your *player*, in the user's
own browser) that can drive a shared Chromium on your machine to fetch arbitrary URLs and
render arbitrary pages.

Already true in the code, per connection (all from `server/src/session.js`, read, not changed):

1. **A fresh `browser.newContext()` per session** (`start()` → `browser.newContext({...})`):
   its own cookie jar, localStorage/IndexedDB/sessionStorage, HTTP cache, and service
   workers (`serviceWorkers: 'block'`). Contexts share only the browser *process* (one
   shared Chromium per server, `getBrowser()`); they share no storage.
2. **No persistent profile.** The browser is launched without a `userDataDir`, so nothing is
   written to a profile on disk; `acceptDownloads: false`, `permissions: []`, dialogs and
   popups denied (a popup is followed by the main page, never opened as a second tab).
3. **On disconnect the context is closed and dropped** (`close()` → `context.close()`), and
   the per-session `FilteringProxy` is closed too. What the session loaded (cookies, cache,
   history) goes with the context; the next connection gets a brand-new one. (The shared
   Chromium *process* stays up between sessions — that is the point of the shared browser.)
4. **URL policy on every request and every redirect** (policy.js + the session-wide route
   handler), plus the per-session `FilteringProxy` that re-checks the destination of every
   HTTP request and CONNECT tunnel and pins the checked address — closing the DNS-rebinding
   TOCTOU window for browser traffic. WebRTC is restricted at launch flags.
5. **Session caps**: idle 10 min (`#idleTimer`), lifetime 1 h (`#lifeTimer`), plus a page-heap
   watchdog (`maxHeapBytes`, 768 MiB) and `--js-flags=--max-old-space-size=512` per renderer.

**What that boundary is, precisely.** A per-session context is a boundary between *cooperating
users*: two honest users of your server cannot see each other's cookies, logins or history, and
one user's browsing leaves nothing behind for the next. It is **not** a boundary against a
determined attacker who escapes the renderer sandbox: if a page achieves code execution in the
Chromium process (or in the shared browser process), every context in that process is reachable.
Escaping a *context* is a real, if uncommon, class of bug (V8/Blink sandbox escapes, IPC bugs).
The thing that contains that class is a **separate container per session or per user** — a
separate Chromium process, separate PID/mount/network namespaces, separate kernel-visible
footprint — which is exactly what the topologies below add.

The container (`deploy/docker-compose.yml`) adds the layers code cannot give:

- **Unprivileged user** (uid 1000), `cap_drop: ALL`, `no-new-privileges`, default seccomp —
  no host filesystem or mounts visible, no docker socket, Chromium's own namespace sandbox
  on top (the server deliberately does *not* pass `--no-sandbox`).
- **Read-only root filesystem** (`read_only: true`) with tmpfs on `/tmp` and `--shm-size`:
  even code that escapes the renderer *inside the container* cannot write a file that outlives
  the session — nothing in the image is writable at run time (Chromium's user-data-dir, cache
  and crashpad all live under `/tmp`). Verified under rootless podman: a session still renders
  with `--read-only --tmpfs /tmp --shm-size=64m` (docs/ship-it.md §0).
- **Resource caps** for the whole container: `pids_limit: 256`, `mem_limit: 3g`,
  `cpus: 1.75`, capped `/tmp` tmpfs and 64 MiB shared memory. A fork bomb or memory hog dies
  inside the cgroup, not on your machine.
- **Network namespace as the second SSRF layer**: the app is on a fixed-subnet internal
  bridge, and a host-level nftables rule (deploy/README.md) drops forwarded egress from
  that bridge to RFC1918/loopback/CGNAT/link-local — closing the DNS-rebinding TOCTOU
  window policy.js itself calls out, including the `169.254.0.0/16` metadata endpoint.

What a malicious user can *still* do, honestly:

- **Attack third parties from your egress IP** (port-scan, spam forms, hammer one site)
  using the browser as the tool. The container doesn't care — egress to the internet is
  allowed by design. Mitigations, in escalating order: (i) small `MAX_SESSIONS` and the
  existing idle/lifetime caps bound the blast radius; (ii) **egress through a VPN**
  (the gluetun option in docker-compose.yml, ~$5/mo) — abuse then burns a disposable VPN
  exit, not your VPS reputation or home IP; per-*session* exit IPs would require an
  upstream-proxy feature the server doesn't have yet (see below); (iii) an allowlist of
  sites would gut the product. For a small trusted circle, (i)+(ii) is proportionate.
- **Exfiltrate whatever pages they visit** — inherent; the user *is* the driver.
- **Look at other users' sessions** — no; contexts are isolated, and each connection gets
  its own private room (no shared cloud-variable rooms in cloud.js).

Note on per-session exit proxies: session.js already wires per-context Chromium proxies
(the `http://per-context` dummy + `FilteringProxy`), but `FilteringProxy` dials upstream
directly; pointing it at a real upstream proxy is a small future code change if you ever
need per-user egress IPs.

---

## 2b. Per-user and per-session containers (stronger than contexts)

The container in `deploy/docker-compose.yml` runs **all** sessions in one Chromium process —
one container, N contexts. That is the cheapest shape and the right default for a trusted
circle. When you want the isolation boundary to be a *container* rather than a *context*
(because contexts share a process, section 2), there are two shapes. Both keep the same
server code: the server is single-tenant by design, so the topology — not the code — is what
multiplies.

### (a) One app container per user — simplest to operate

Run one `app` container per user (or per small group), each with its own `MAX_SESSIONS` (1 for
strict per-user isolation), each fronted by the same Caddy but routed by a per-user token or
path. `deploy/docker-compose.yml` already has the `app` service; make it a template.

```yaml
# docker-compose.yml (excerpt): duplicate the `app` service once per user, one caddy in front.
# Copy the whole app block (isolation flags, read-only, tmpfs, networks) and change only the
# name and MAX_SESSIONS — a copy is clearer here than `extends`, which has awkward merge rules
# for the anchor-based environment.
services:
  app_alice:
    # ... the same block as `app` in the shipped compose file ...
    environment:
      <<: *app-env
      MAX_SESSIONS: "1"          # exactly one browser for Alice
  app_bob:
    # ... the same block as `app` ...
    environment:
      <<: *app-env
      MAX_SESSIONS: "1"
```

Caddy routes each user to their own container by a path or a token (mode B in the Caddyfile
generalises to a matcher per user):

```
{$DOMAIN} {
	@alice path /alice/*   # or: @alice query k=ALICE_SECRET
	handle @alice { uri strip_prefix /alice ; reverse_proxy app_alice:9080 }
	@bob   path /bob/*
	handle @bob   { uri strip_prefix /bob   ; reverse_proxy app_bob:9080 }
	reverse_proxy app_alice:9080   # default
}
```

Trade-offs: **~0.5–1 GB resident per container** when idle-ish (Chromium idle is a few hundred
MB; a busy page more), so a 4 GB VPS fits ~3 users, the same budget as 3 sessions — you are
trading multiplexing for a hard wall. **Hard kill is trivial**: `docker compose stop app_bob`
drops every cookie, cache and process Bob had; `docker compose rm` erases the container
itself. **Everything is dropped on disconnect** the same way contexts are (section 2), and
additionally the whole Chromium process and its namespaces go when the container goes.
This is the shape to recommend for "a few people I know, each gets their own browser".

### (b) A container per session, spawned on demand — maximum isolation

Strongest shape: a supervisor watches for new cloud connections and starts a *fresh* container
for each, then removes it when the session ends. No shared process ever, even transiently.

The mechanism that fits this repo without a big orchestrator: run the **supervisor on the host**
and have it launch the existing image per session, one port each, and have Caddy (or a tiny
front) route the client to the port the supervisor chose. A **systemd template unit** is the
lightest version:

```ini
# /etc/systemd/system/scratch-browser@.service   (instance = a session id)
[Unit]
Description=Scratch Browser session %i
[Service]
Type=simple
ExecStart=/usr/bin/podman run --rm --name sbx-%i --read-only \
  --tmpfs /tmp:size=512m,mode=1777 --shm-size=64m \
  --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges:true \
  --pids-limit 256 --memory 2g --network sbx-internal \
  -e HOST=0.0.0.0 -e PORT=9080 -e MAX_SESSIONS=1 \
  -e SCREENCAST=1 -e SCREENCAST_MIN_MS=33 -e WS_DEFLATE=1 \
  localhost/scratch-browser
RuntimeMaxSec=3600     # mirrors the server's 1 h lifetime cap: systemd kills the container too
KillMode=mixed
[Install]
WantedBy=multi-user.target
```

Start one with `systemctl start scratch-browser@<id>.service`; it is removed on exit
(`--rm`) and force-stopped after an hour (`RuntimeMaxSec`). The server's own idle/lifetime
timers (10 min idle, 1 h lifetime) still run *inside* the container, so a session that goes
quiet is torn down by the same rules as today — the container follows its only client.

A tiny **node supervisor** is the more flexible variant (it can pick a free port, register it
with Caddy's admin API, and map a WS connection to a container): it listens on the public port
itself, and on each new connection starts a container and pipes the socket to it. Sketch:

```js
// host-side supervisor (not part of the server): one container per accepted WS connection
wss.on('connection', (ws) => {
  const port = await freePort();
  const c = spawn('podman', ['run','--rm','--read-only','--tmpfs','/tmp:size=512m,mode=1777',
    '--shm-size=64m','--user','1000:1000','--cap-drop','ALL',
    '--security-opt','no-new-privileges:true','--pids-limit','256','--memory','2g',
    '-p','127.0.0.1:'+port+':9080','-e','MAX_SESSIONS=1','localhost/scratch-browser']);
  // wait for the port, then bridge ws <-> ws://127.0.0.1:port/ (same protocol, byte for byte)
  ws.on('close', () => c.kill('SIGTERM'));   // container and all its browser state vanish
});
```

**The security caveat, stated plainly:** a supervisor that starts containers is, by
construction, code that can ask a container runtime to run something. Treat it as privileged:

- Use **rootless podman under a dedicated unprivileged user** (`sbx-supervisor`), never the
  docker socket. Do **not** mount `/var/run/docker.sock` into anything — that is root on the
  host for whoever holds it. With rootless podman there is no daemon and no socket: the
  supervisor user can only do what that user could already do, and a container it starts runs
  in that user's own namespace.
- Keep the supervisor's own code minimal and give it **no network listener beyond the one
  port** it bridges. It is a bigger attack surface than the container it spawns, so it should
  be the smallest possible program — the systemd template above avoids writing one at all.
- Bound it: `--pids-limit`, `--memory`, and a **global cap on concurrent containers** (a
  counter in the supervisor; without one, N connections = N containers and you OOM the host).
  `RuntimeMaxSec` / a supervisor timer mirrors the server's 1 h lifetime cap so no container
  can be forgotten.

### (c) Today's single container — cheapest, weakest

One `app` container, `MAX_SESSIONS` contexts inside one Chromium. Cheapest in RAM (contexts
share the browser), simplest to run, and the isolation is the per-context boundary of section
2 — good against cooperating users, not against a renderer escape. This is the default
`docker-compose.yml` and the right choice until you have a reason (untrusted users, or a
compliance ask) to pay for (a) or (b).

### Choosing

| Shape | Isolation boundary | RAM for ~3 users | Ops cost | When |
|---|---|---|---|---|
| (c) one container, N contexts | Chromium context | ~1 container | none | trusted circle, default |
| (a) container per user | container + process | ~3 × 0.5–1 GB | one compose entry per user | a few known people, hard kill per person |
| (b) container per session | container, fresh each time | ~1 GB peak × concurrency | systemd template or a supervisor | untrusted users, max isolation |

For the "go public" case in docs/ship-it.md the recommended shape is **(a)** if you can
enumerate your users, **(b)** if you cannot. All three keep the read-only rootfs and the
host-level egress firewall; none of them needs a server code change.

---

## 3. Auth and abuse control (no source changes required)

Today: anyone who can reach the port gets a session, until `MAX_SESSIONS` returns 4003.
The gate lives at the TLS edge, in `deploy/Caddyfile`:

- **Mode A (default): HTTP basic auth on everything.** Browsers cache basic-auth
  credentials per origin and attach the `Authorization` header to the player page, `/bench`
  **and** the same-origin `wss://` upgrade the page makes — one prompt, one secret, page
  and session both covered. A hash per user (`caddy hash-password`); removing a line
  revokes a user.
- **Mode B: token in the URL.** For a project loaded on turbowarp.org itself (cross-origin
  cloud host, no browser credentials to attach), bake the token into the packaged cloud
  host: `--cloud "wss://host/?k=SECRET"`. Caddy rejects WS upgrades without the query
  token. Distribute one secret per person; rotate by redeploying the Caddyfile.
- The protocol's handshake `user` field is *display* only here — it's attacker-chosen and
  must not be trusted as an identity (any real per-user scheme needs the shared secret
  above). Everything else in the handshake is ordinary cloud protocol.

Already-existing limits that need no work: `MAX_SESSIONS` (4003 on full — clients don't
retry), 10-min idle / 1-hour lifetime / 768 MiB heap per session, 1 MB max WS payload,
deflate concurrency capped at 2.

Bandwidth/CPU accounting: per-session *frames and digits* are logged on close (index.js);
Caddy's access log gives per-request bytes and authenticated user. There is no live
per-connection byte counter — if that ever matters, the natural spot is `CloudConnection`
(it already counts everything flowing past). `docker stats` bounds the CPU question: the
cgroup cap is the accounting that actually stops abuse.

---

## 4. Encryption

- **VPS path:** client → Caddy is TLS (Let's Encrypt, HTTP/3 optional); Caddy → app is
  plain HTTP/WS on the internal bridge (never leaves the host). The Scratch project talks
  `wss://` end to end because the player page auto-derives the scheme from `location`
  (player.js). Caddy → upstream defaults to auto TLS? No — `reverse_proxy app:9080` is
  plain http, which is what we want on a loopback bridge.
- **Tailnet path:** `tailscale serve` is TLS already (and the tunnel under it is
  WireGuard-encrypted), so wss on the tailnet is doubly fine.
- **No E2E needed beyond TLS.** The two endpoints of every message are the user's browser
  and *this server*; there is no third hop to protect against. The cloud frames are not
  secret from the operator (the operator is you), and TLS protects them from everyone else
  on the path — including your home ISP when browsing the VPS deployment.
- One honest caveat: the *content* of a session is only as private as the host, since the
  server renders and re-encodes every frame. Users of a hosted instance are trusting the
  operator with whatever they look at. Say so to your friends; it's inherent to the design.

---

## 5. Privacy of the host

What the server records, today:

- Console log: session id, connect/close counts, frames and digits moved. **Usernames from
  the cloud handshake are kept in memory (`CloudConnection.user`) but are not logged** —
  nothing even listens on `ready` in index.js. VERBOSE adds frame-level diagnostics, still
  no usernames.
- Player page: served statically, no cookies, no analytics, no IP logging in the app layer.
- If you deploy the Caddyfile: an access log with client IPs, the authenticated username,
  and URLs requested — keep it, but know that it *is* a record of who connected when.

What users can learn about you: whatever the shared Chromium can see — the **egress IP**
(VPS, in the recommended setup; your home IP on the tailscale/Funnel path) via any
"what is my IP" page, and a **shared browser fingerprint**: one coherent desktop-Chrome-on-
Linux identity (stealth.js), one timezone/locale (the server's), one IP for everyone. All
users are mutually linkable by fingerprint. That is the honest cost of a shared browser.

If you ever host this publicly at scale, the changes to want (in order of value):

1. **Per-session proxy/exit IP** (upstream-proxy support in `FilteringProxy`, or the
   gluetun sidecar) so users stop sharing an IP and reputation.
2. **Per-session fingerprint jitter** — session.js already accepts per-context
   `userAgent`/`timezoneId`; randomising a couple of coherent identity sets, plus
   `WEBGL_*` spoof env vars from stealth.js, breaks cross-session linkage.
3. **Per-user tokens + access logs keyed to them**, so abuse has a name to revoke.
4. Rate limits at Caddy (per-IP connection attempts), which matter only once strangers
   are involved.

---

## 6. Abuse attribution and response

When a visitor misuses the browsing session (hammering one site, spamming forms, scraping),
the operator needs to (1) show the *victim* that the traffic comes from this service, (2) tie
the reported request back to the session **and** the visitor, and (3) terminate. Code:
`server/src/abuse.js`, wired in `server/src/session.js` (marking + per-request hook),
`server/src/live.js` (session id / user / token), `server/src/index.js` (env).

### 6a. Egress marking (always on)

Every outbound page request the session makes — top-level navigations, subresources, iframes,
workers, XHR/fetch, plain http **and** https — carries two extra headers, added at the
policy `route` handler (already intercepting every request, so ~no extra cost) and, for the
plain-HTTP redirect hops a route handler is not re-run for, at the per-session
`FilteringProxy` (session.js). Measured overhead on a local fixture: navigate+screenshot was
unchanged within noise (see docs/hosting notes below; the interception itself was already
being paid for by the SSRF check).

```
Via: ScratchBrowser/1.5 (claim-gated proxy; report abuse to <ABUSE_CONTACT>)
X-Scratch-Browser-Session: <sessionId>
```

- `ABUSE_CONTACT` (a URL or `mailto:`) names where a victim reports abuse; the default is the
  honest `"the operator of this service"`. Set it in `.env` / compose so a victim can reach you.
- The user-agent is **not** touched — it stays the ordinary desktop-Chrome identity stealth.js
  builds. The Via line is the tell, and that is the point: a victim site's operator can see the
  traffic is a claim-gated browser service and which session id to quote back to you.

Honest limits of the marking: HTTPS requests inside a CONNECT tunnel are encrypted, so the
proxy cannot rewrite them — that is why marking happens in the Playwright route layer, which
sees every request before it is encrypted. Redirect *hops* are not re-routed by Playwright
(known, see session.js header comment), so a hop on an https host keeps the headers of its
initial request only; plain-http hops are re-marked by the proxy.

### 6b. The audit log (opt-in: `ABUSE_LOG=/path/abuse.jsonl`)

One JSON object per line, written by `createAbuseLog` (abuse.js), rotated at 25 MB to
`<path>.1` (one generation — delete old ones on a schedule; `ABUSE_LOG_MAX_BYTES=0`
disables the internal rotation for deployments that hand the file to logrotate instead):

```json
{"event":"session","sessionId":"k3x9f","user":"somevisitor","token":"AbCdEf","ip":"203.0.113.7","ts":1730000000000}
{"event":"request","sessionId":"k3x9f","user":"somevisitor","host":"victim.example","method":"GET","url":"https://victim.example/spam","via":true,"ip":"203.0.113.7","ts":1730000000123}
{"event":"nav","sessionId":"k3x9f","url":"https://victim.example/spam","title":"Victim - all about spam","ts":1730000001500}
{"event":"session_end","sessionId":"k3x9f","user":"somevisitor","ts":1730000600000}
```

Nothing else is logged: no cookies, no bodies, no auth headers. What the fields mean:

- `sessionId` — the connection id printed in the server console (`[k3x9f] connected`), and the
  value of `X-Scratch-Browser-Session` on the victim's request.
- `user` — the TurboWarp/Scratch username from the cloud handshake (`cloud.js` keeps it on
  `conn.user`). **Self-reported**: any client can claim any name; treat it as a lead, not proof.
- `token` — first 6 characters of the claim token the connection was admitted with (only when
  `CLAIMS=1`; never the whole token, so the log cannot be replayed against `/play/`).
- `ip` — the visitor's address as the SERVER sees the WebSocket connection: the upgrade
  request's raw socket remote address (`cloud.js` keeps it on `conn.remoteIp`; IPv4-mapped
  IPv6 is collapsed to plain IPv4). Behind a TLS proxy this is the **proxy's** address, not
  the visitor's — deliberately: it is the one field a client cannot spoof by header. The
  real client IPs per HTTP request are in the front proxy's access log (see 6d); the private
  analytics page joins the two by the token prefix.
- `host`/`method`/`url` — the request that actually went out (policy-passed; blocked requests
  never reached a victim and are not logged; `data:`/`blob:` never touch the network).
- `nav` lines — written when a navigation completes and the page's `<title>` is known
  (`session.js` logs it from the title refresh; the url is the committed target of THAT
  navigation, never mixed with another page's title). Not forensics — these power the
  browser-history view of the operator's `/private` page (6d): time, page title, URL. A
  subresource never produces one, and a reload of an unchanged page is deduped.

**Privacy trade-off — decide per deployment before enabling.** The log is a record of what
visitors *did* with the browser, and every session's requests land in the same file: turning
`ABUSE_LOG` on means recording where *all* of your visitors browsed, so you can later hand
over exactly one abuser's lines. It is off by default; if you enable it, keep the file
root/owner-readable only, hand over only the relevant `sessionId` excerpts on a report, and
delete rotated generations. Without it you can still correlate via the `Via` header (the
session id is on every request) plus the console log — the log adds the *user* and the *full
URL* forensics.

**Privacy guardrails (read as binding rules, not suggestions):**

- The log (and everything built on it — the `/private` page, the caddy access log) is for the
  **operator's abuse/operations work only. Never share it, never paste it publicly, never put
  any of it on the public `/status` page** (which must contain no IPs, usernames or URLs).
- It is browsing history: **prune generations older than ~30 days** and keep the logrotate
  generation count small:
  `find /var/lib/sb-analytics \( -name 'abuse.jsonl*' -o -name 'caddy-access.jsonl*' \) -mtime +30 -delete`.
- On an abuse report, hand over **only the one `sessionId`'s lines**, never the whole file.

### 6c. Runbook: an abuse report arrives (timestamp + URL)

1. **Correlate.** `grep '"url":"<reported url prefix>"' abuse.jsonl` (or filter by host +
   timestamp window). Note the `sessionId` and `user`. Cross-check the console log around that
   timestamp (`[<sessionId>] connected`). Without `ABUSE_LOG`: the `Via`/`X-Scratch-Browser-
   Session` headers in the victim's raw access log carry the session id directly; the console
   log ties the id to a time window.
2. **Confirm** what that session did: `grep '"sessionId":"k3x9f"' abuse.jsonl` shows every
   request of that session (and only that session — do not hand over other visitors' lines).
3. **Terminate now.** The connection ends the moment its WebSocket closes, and closing it
   kills the browser session and its context (cookies, cache, history all go with it):
   - quickest: restart or `docker compose restart app` (kills all sessions), or
   - surgical: kill the WebSocket — the claim token dies with it; a visitor can mint a new
     one, so also (i) drop their IP at Caddy (`abort @abusiveip`), or (ii) `docker compose
     stop app` for a hard stop, or (iii) tighten `CLAIM_GRACE_SECONDS`/`CLAIM_TTL_HOURS` and
     restart so outstanding links die.
   Sessions also self-terminate: 10 min idle, 1 h max lifetime, heap watchdog.
4. **Document.** Keep: the victim's report (URL + timestamp), the `session` line (`user`,
   `token` prefix, `ts`), the matching request lines, and what you did. The Oracle-account
   caveat below is why this matters.

### 6d. Visitor analytics on the VPS deployment (operator-only)

The live scratch-browser.roow.us deployment runs the audit log plus two operator-only views
over it (the scripts live in `deploy/monitoring/vps/`, the applied state on the VPS is the
truth — this section explains WHAT and WHY).

**What is logged on the VPS:**

- `/var/lib/sb-analytics/abuse.jsonl` — the audit log of 6b (`ABUSE_LOG` in
  `~/scratch-browser/deploy/.env`, `ABUSE_LOG_MAX_BYTES=0` so logrotate is the only
  rotator; logrotate: daily / 25 MB / keep 4, copytruncate). Per session: start, the
  self-reported Scratch/TurboWarp username, the proxy-side IP (the app sits behind Caddy,
  so this is Caddy's address — see the `ip` caveat in 6b), end. Per request: the full URL
  visited. Per completed navigation: a `nav` line with the page's title (the `/private`
  drill-down renders these as a browser-history view: time, title, URL). **This is
  visitors' browsing history.**
- `/var/lib/sb-analytics/caddy-access.jsonl` — distilled Caddy access log for the
  scratch-browser.roow.us site only (`sb-caddylog.py`, 1-min timer): ts, remote_ip (the
  REAL visitor IP — Caddy terminates TLS directly), method, path, status, user_agent.
  `/play/<token>` paths are masked to the token's first 6 characters. The raw lines stay
  on the caddy container's stdout (`log { output stdout; format json }` — a file output
  would need a container recreation, downtime for the unrelated sites on that Caddy;
  forbidden), parsed out of `docker logs deploy-caddy-1` by offset.

**The private page — `https://scratch-browser.roow.us/private`** (served by the same host
server on 9098 as the public `/status`): recent sessions (start, username, IP, duration,
request count), per-session drill-down (every URL visited, newest first), traffic today
(sessions, unique client IPs, top 10 hosts), and the recent Caddy HTTP lines. Gated twice:
Caddy `basic_auth` (user `lewis`; store the password in a password manager) AND the 9098
server refuses any `/private` request that did not arrive through Caddy (shared-secret
`X-SB-Private-Token` header, `header_up` in the site block). No secret -> 404, fail closed.

**Guardrails (binding):** operator-only — never share the page, its screenshots or the
logs; the public `/status` page must NEVER include IPs, usernames or URLs (it is static
aggregates only); prune log generations older than ~30 days; on an abuse report hand over
one `sessionId`'s lines, never the file.

### 6e. What this cannot fix

- **The account that pays for the VPS is ultimately responsible.** Oracle/Hetzner forwards
  complaints to you regardless of which visitor caused them; respond to the abuse report
  yourself, promptly, with the documentation above.
- **The VCN/IP cannot be hidden.** Every victim site saw the same VPS IP for everyone; one
  bad session can get the IP rate-limited/captcha'd for all (the VPN/gluetun sidecar in
  docker-compose.yml gives you a disposable exit to burn instead).
- **TurboWarp usernames are self-reported.** `user` in the log is a lead for correlation
  (they tend to reuse names), never an identity. The claim token (even at 6 characters) plus
  the session id is the stronger tie, and Caddy's access log adds the source IP of the
  player page visit if you need one more link in the chain.

---

## The recommended minimal setup

VPS (b), `deploy/`, MAX_SESSIONS=3, Caddy basic-auth, nftables egress rule, no VPN unless
abuse becomes a concern. ~$5–7/mo + domain. It solves: not-your-IP on egress, TLS
everywhere, container + nftables isolation, a shared-secret gate, bounded resource use.
It does not solve: egress IP reputation (datacenter IPs get captchas — expected), users'
mutual fingerprint linkage, or a determined user attacking third parties from the VPS IP
(buy the VPN sidecar if that ever bites). Deploy in three steps: build the player pages
on the host, fill `.env` + Caddyfile hash, `docker compose up -d --build`.
