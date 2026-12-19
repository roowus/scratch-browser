# deploy/ — hosting Scratch Browser for other people

This directory contains a minimal, self-contained deployment: **Caddy** (automatic TLS +
the auth gate) in front of **the server + headless Chromium** in a locked-down container.
The design and the trade-offs behind every choice are in [`docs/hosting.md`](../docs/hosting.md);
this file is the procedure.

## What is here

| File | What it is |
|---|---|
| `Dockerfile` | node:22-slim + Chromium system libs + the server + patchright's Chromium, non-root |
| `docker-compose.yml` | `app` (hardened container, no published ports) + `caddy` (80/443), on a fixed-subnet internal bridge |
| `Caddyfile` | `wss://` termination, basic-auth gate over the page and the WS upgrade, access log |

## 1. Build the player pages on the host

The image bakes in the packaged player, which needs goboscript + the packager (run once
on your Fedora machine, from the repo root):

```sh
node tools/e2e/sb3.mjs /tmp/scratch-browser.sb3
node tools/package/package.mjs --sb3 /tmp/scratch-browser.sb3 \
    --out player/browser.html --cloud "ws://__CLOUD_HOST__" --width 960 --height 720
node tools/package/package.mjs --sb3 scratch/bench/bench.sb3 \
    --out player/bench.html --cloud "ws://127.0.0.1:1" --title "Pen speed test"   # optional
```

(`scripts/run-local.sh` does exactly this before starting the server; stop it with Ctrl+C
and keep the `player/*.html` files.)

## 2. Configure

```sh
cd deploy
printf 'DOMAIN=scratch.example.com\nACME_EMAIL=you@example.com\nMAX_SESSIONS=3\n' > .env
docker run --rm caddy:2-alpine caddy hash-password --plaintext 'pick-a-long-password'
#   -> paste the hash into Caddyfile's basic_auth block (replace the CHANGE.ME line)
```

Point `DOMAIN`'s DNS A/AAAA record at the machine. For the VPS option that is the VPS IP;
for the at-home option it is your home IP (or a free dynamic-DNS name), ports 80/443 forwarded.

## 3. Run

```sh
docker compose up -d --build
curl -u lewis:pick-a-long-password https://scratch.example.com/   # the player page
```

Give a friend either the URL (browser prompts once for the login) or a packaged `.sb3`
with their own token baked in (`--cloud "wss://scratch.example.com/?k=SECRET"`, see the
Caddyfile's mode B). Nobody without the secret reaches a session.

## 4. Host-level egress firewall (the second SSRF layer — do this on the VPS)

`server/src/policy.js` blocks private-range URLs by DNS, but its own header admits DNS
rebinding leaves a TOCTOU window; the network namespace is the layer that closes it.
The compose network is pinned to `172.30.66.0/24`, so as root:

```sh
# nftables: the app container may not reach private/metadata ranges, whatever DNS says
NF=/etc/nftables.d/scratch-browser-egress.nft
cat > $NF <<'EOF'
table inet sbx {
  chain egress {
    type filter hook forward priority 0; policy accept;
    # container egress is FORWARDED through the host: a packet arriving on a docker bridge and
    # LEAVING it (routed out to the internet) towards a private/metadata range is dropped,
    # whatever DNS said. Packets that stay on the bridge (Caddy -> app) are untouched.
    iifname "br-+" oifname != "br-+" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16,
                              100.64.0.0/10, 169.254.0.0/16, 127.0.0.0/8 } drop
    iifname "br-+" oifname != "br-+" ip6 daddr { fc00::/7, fe80::/10, ::1/128 } drop
  }
}
EOF
nft -f $NF && systemctl enable --now nftables
```

(Bridges are `br-<id>` for compose networks; `docker network ls` + `ip -br link` confirms
which one. Re-run after `docker compose down/up` recreates the bridge, or install the rule
via your distro's firewall service so it reapplies.) On a cloud VPS this also kills the
metadata endpoint `169.254.169.254` at the only layer that cannot be bypassed by code.

## Optional: egress through a VPN (sites should see neither your home nor the VPS IP)

Uncomment the `vpn` (gluetun) service in `docker-compose.yml` and switch the `app` service
to `network_mode: "service:vpn"`. Every Chromium connection then exits through the VPN's IP
(~$5/mo for Mullvad), so a third party that gets attacked through the browser sees a VPN
endpoint, not you. Latency +~10–40 ms.

## Operations notes

- **Logs**: `docker compose logs app` — one line per connect/close with frames and digits
  moved (see index.js). Caddy's access log (`caddy_data` volume, `access.log`) shows who
  authenticated and bytes moved. Neither logs the usernames users send in the cloud handshake.
- **Capacity**: 3 sessions on a 4 GB VPS; `MAX_SESSIONS` in `.env`. Each session self-kills
  after 10 min idle / 1 h lifetime / 768 MiB page heap (BrowserSession defaults, not config).
- **Updating**: rebuild the player pages (step 1), then `docker compose up -d --build`.
- **Backups**: none needed; nothing persists by design (fresh browser context per session,
  `restart: unless-stopped` is the only state, plus Caddy's certs in the `caddy_data` volume).

## Optional: the claim bridge (`--profile bridge`)

Lets visitors **on the project's PLAIN TurboWarp page** (`turbowarp.org/1452639247`, TurboWarp's
default cloud — no account needed anywhere) claim a session through the project's own cloud
variables: the project writes a claim request to `☁ cq`, this bridge mints through the app's claim
store and answers on `☁ cr`, and the visitor's links show up in the project's `copy_link` list
monitor. On scratch.mit.edu there is NO claiming any more — the page shows a static "Run the
browser on TurboWarp" screen whose copyable list holds the full link (cloud host included). The
design, the protocol and the trust model are in
[`docs/scratch-bridge.md`](../docs/scratch-bridge.md); this is the procedure.

```sh
cd ~/scratch-browser/deploy
# 1. a shared secret — the app and the bridge must agree:
printf 'BRIDGE_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env
# 2. NO Scratch credentials any more. The bridge's only handshake identity is a non-empty
#    username obeying Scratch username rules — non-empty, ≤ 20 characters (longer names are
#    closed 4002). The default is fine; set BRIDGE_USER to change it.
printf 'AUTO_CLAIM_TTL_MIN=0\n' >> .env   # the separation is the point — the USE link must never mint
# 3. up — the profile keeps a plain `docker compose up -d` from ever touching it:
docker compose up -d app
docker compose --profile bridge up -d bridge
docker compose logs bridge        # "scratch-bridge up: listening on ☁ cq ..." on clouddata.turbowarp.org
```

Notes:

- The **app** needs the same `BRIDGE_SECRET` (it gates `POST /bridge/mint`, the bridge's mint
  path into the claim store); a `.env` without `BRIDGE_SECRET` leaves the endpoint answering 404
  and changes nothing else.
- The bridge talks to `clouddata.turbowarp.org` (outbound) and to the app over the internal
  network; it has **no published ports**, no Chromium and **no Scratch account**. It sends the
  browser User-Agent TurboWarp requires and paces its writes ≥ 0.6 s apart (a full answer takes a
  few seconds — visible as sequential `wrote ☁ cr = ...` log lines).
- Old .env lines (SCRATCH_SESSION / SCRATCH_USERNAME / SCRATCH_PASSWORD) are simply ignored now;
  removing them is tidy but not required.
- The uploaded project must be the build WITH the `cq`/`cr` cloud variables (this repo's
  `scratch/browser`); the bridge itself works even against the OLD upload (it just writes `cr`
  into the void and no project reads it). The plain-TurboWarp claim uses the SAME uploaded copy:
  turbowarp.org by ID loads the Scratch-hosted sb3.
- Hand-test: docs/scratch-bridge.md, the plain-TurboWarp recipe at the bottom.
