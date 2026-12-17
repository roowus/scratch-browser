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

Already true in the code, per connection:

1. Fresh browser context: no cookies/storage/history from other sessions, nothing persisted.
2. URL policy on every request and every redirect (policy.js + session-wide route handler).
3. Per-session filtering proxy in front of Chromium (session.js) — the WebRTC hole is closed
   at launch flags, and downloads/popups/dialogs/service workers are denied.
4. Session caps: idle 10 min, lifetime 1 h, 768 MiB page heap.

The container (`deploy/docker-compose.yml`) adds the layers code cannot give:

- **Unprivileged user** (uid 1000), `cap_drop: ALL`, `no-new-privileges`, default seccomp —
  no host filesystem or mounts visible, no docker socket, Chromium's own namespace sandbox
  on top (the server deliberately does *not* pass `--no-sandbox`).
- **Resource caps** for the whole container: `pids_limit: 256`, `mem_limit: 3g`,
  `cpus: 1.75`, capped `/tmp` and `/dev/shm` tmpfs. A fork bomb or memory hog dies inside
  the cgroup, not on your machine.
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

## The recommended minimal setup

VPS (b), `deploy/`, MAX_SESSIONS=3, Caddy basic-auth, nftables egress rule, no VPN unless
abuse becomes a concern. ~$5–7/mo + domain. It solves: not-your-IP on egress, TLS
everywhere, container + nftables isolation, a shared-secret gate, bounded resource use.
It does not solve: egress IP reputation (datacenter IPs get captchas — expected), users'
mutual fingerprint linkage, or a determined user attacking third parties from the VPS IP
(buy the VPN sidecar if that ever bites). Deploy in three steps: build the player pages
on the host, fill `.env` + Caddyfile hash, `docker compose up -d --build`.
