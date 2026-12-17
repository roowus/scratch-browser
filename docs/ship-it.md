# Ship it: hosting Scratch Browser for other people

The complete go-live checklist. The design and its trade-offs live in
[`docs/hosting.md`](hosting.md); the runnable artifacts are [`deploy/`](../deploy/README.md)
(Dockerfile, docker-compose.yml, Caddyfile) and [`tools/shipit/smoke.mjs`](../tools/shipit/smoke.mjs)
(the post-deploy check). This file is the procedure, in the order you run it.

---

## 0. What was verified, and what was not

Verified on the dev machine (Fedora, rootless podman 5.5.2 — no docker daemon available):

- The image builds with podman (`podman build -f deploy/Dockerfile -t scratch-browser ..`),
  after fixing one real bug: `useradd --uid 1000` collided with the uid-1000 `node` user
  the node image ships. The Dockerfile now reuses `node` (same uid compose runs as). The
  same collision would have broken a docker build too — this was not a podman quirk.
- The player page loads through the **container**: `GET /` → 200, text/html, ~1.9 MB packaged player.
- A WebSocket cloud connection works through the container: upgrade, JSON handshake, and
  the server answers with the initial cloud-variable sets.
- **Headless Chromium launches and renders inside the rootless container** — no extra
  flags, no seccomp tweaks. With the compose hardening applied (`--cap-drop ALL`,
  `no-new-privileges`, `pids_limit 256`, `mem 3g`, tmpfs `/tmp`, user `1000:1000`), a
  project hello produced screencast frames: `capture: full 720 runs`, 3–4 frames, ~0.9 M
  digits of example.com. Rootless podman's nested user namespace is enough for Chromium's
  own sandbox.
- **Read-only root filesystem renders too.** Exact flags verified:
  `--read-only --tmpfs /tmp:size=512m,mode=1777 --shm-size=64m` (plus the hardening
  above): a session still produced frames (9 messages, 3 frames). The only writable paths
  are `/tmp` (Chromium's user-data-dir, cache, crashpad) and the 64 MiB shared memory;
  nothing in the image is written at run time. One podman-specific gotcha: a `/dev/shm`
  *tmpfs* fails under rootless crun with `--read-only` ("No space left on device"), so the
  compose file uses `shm_size: 64m` instead, which works on docker and podman alike.
- **Per-container cookie isolation holds.** Two containers (ports 19081, 19082) run with
  the read-only flags; `tools/shipit/isolation.mjs` drives each session's browser to a
  fixture page that sets a cookie and reports it back. Container 0 saw its own cookie,
  container 1 saw none — the two Chromium instances share no cookie jar.
- `MAX_SESSIONS=1` enforcement: a second concurrent connection is closed with code
  **4003 "server full"**.
- Caddyfile syntax validates (`caddy validate`) for both gates: basic_auth (mode A) and
  the token-in-URL matcher (mode B).
- The full TLS chain locally, mirroring the compose topology (a user-defined podman
  network, `reverse_proxy app:9080`): caddy with a **self-signed** cert terminated
  `https://`, enforced basic auth (401 without creds / 401 wrong creds / 200 with creds),
  and a `wss://` client upgraded through it and received rendered frames. This verifies
  the wss-termination and gate *logic*; the only thing a self-signed cert cannot verify
  here is the Let's Encrypt issuance itself, which happens on the real domain.

NOT verified on this machine (no docker daemon, no domain, no VPS from here):

- `docker compose up -d --build` itself (compose file written but never executed; the
  equivalent topology was exercised container-by-container, above). On a fresh VPS run
  it once and expect the first ACME issuance to need ports 80/443 reachable.
- Real Let's Encrypt issuance for your domain (only `tls internal` self-signed was exercised).
- The nftables egress rules in deploy/README.md section 4 (need root + a real docker
  bridge on the VPS; apply and then test from inside a session: a private IP must not load).
- Whether goboscript output trips any Scratch editor/community check (see section 4).

---

## 1. VPS sizing and prerequisites (from docs/hosting.md section 3b)

- **Machine**: a $5–7/mo VPS — Hetzner CX22 (≈ €4/mo, 2 vCPU / 4 GB / 40 GB), or Netcup /
  Scaleway equivalent. **4 GB fits about 3 sessions** (each session is one Chromium
  context with a 512 MiB V8 heap flag + a 768 MiB heap watchdog (session.js)); leave headroom for the page heap spikes and
  caddy. 2 vCPU is enough for MAX_SESSIONS=3 with SCREENCAST_MIN_MS=33.
- **OS**: any current Ubuntu/Debian with docker + docker compose plugin.
- **Domain**: an A/AAAA record pointing at the VPS's IP (~$10/yr, or a free dynamic-DNS
  name for an at-home host). TLS is automatic once caddy can reach ports 80/443.

## 2. The three commands on a fresh VPS

Build the player pages once on your local machine, then deploy. All commands are
copypaste-able; the only edits are your domain, your password hash, and the .env.

On your LOCAL machine (builds the sb3 and the packaged player the image bakes in):

```sh
node tools/e2e/sb3.mjs /tmp/scratch-browser.sb3
node tools/package/package.mjs --sb3 /tmp/scratch-browser.sb3 \
    --out player/browser.html --cloud "ws://__CLOUD_HOST__" --width 960 --height 720
```

Then, on the VPS (after `git clone` / rsync of the repo and pointing the domain's DNS at it):

```sh
# 1. configure: .env + the auth hash pasted into deploy/Caddyfile's basic_auth block
cd deploy
printf 'DOMAIN=scratch.example.com\nACME_EMAIL=you@example.com\nMAX_SESSIONS=3\n' > .env
docker run --rm caddy:2-alpine caddy hash-password --plaintext 'pick-a-long-password'

# 2. build + start (first run also issues the Let's Encrypt cert)
docker compose up -d --build

# 3. verify from anywhere (also: node tools/shipit/smoke.mjs wss://scratch.example.com --user lewis --pass '...')
curl -u lewis:pick-a-long-password https://scratch.example.com/     # the player page, 200 + HTML
```

Details behind them: the image build needs `player/browser.html` present in the repo
(step 1 above; `player/bench.html` is optional: `node tools/package/package.mjs --sb3
scratch/bench/bench.sb3 --out player/bench.html --cloud "ws://127.0.0.1:1" --title "Pen speed test"`).
Then apply the host-level **nftables egress firewall** from
[deploy/README.md §4](../deploy/README.md) — it is the second SSRF layer (closes the
DNS-rebinding TOCTOU window policy.js documents) and the only layer that reliably kills
access to `169.254.169.254` on a cloud VPS. Do it before you give the URL to anyone.

Smoke-check the whole chain after go-live (page + TLS + auth + a rendered session):

```sh
node tools/shipit/smoke.mjs wss://scratch.example.com --user lewis --pass 'pick-a-long-password'
# or, if you deployed mode B (token in the URL):
node tools/shipit/smoke.mjs wss://scratch.example.com --token SECRET
```

It prints one line per check; the third line ("first server message after handshake")
containing real `set` messages means Chromium inside the container launched and the
session is bridged.

If you deploy one container per user (below), also check they are really isolated from each
other — `tools/shipit/isolation.mjs` drives each user's session to a cookie fixture and
asserts user A's cookie never shows up for user B:

```sh
node tools/shipit/isolation.mjs \
  --endpoint wss://alice.example.com --endpoint wss://bob.example.com \
  --fixture-host <a public address the app can reach> --user … --pass '…'
```

## 2b. Going public: pick an isolation shape

The default deploy runs one container with per-session contexts. That is a boundary between
*cooperating* users, not against a renderer escape — see
[docs/hosting.md §2 and §2b](hosting.md) for the precise statement and the three shapes
(single container / container-per-user / container-per-session), with compose and systemd
snippets. For the "go public" case:

- **You can enumerate your users** → **container per user** (hosting.md §2b-a): one `app`
  service per person, `MAX_SESSIONS: "1"`, Caddy routing each by path or per-user token.
  ~0.5–1 GB each, hard kill = `docker compose stop app_<user>`, everything dropped.
- **You cannot (open sign-up)** → **container per session** (hosting.md §2b-b): a systemd
  template unit or a small node supervisor spawns and removes a container per connection.
  Maximum isolation; the supervisor is privileged code, so run it as a dedicated
  **rootless podman** user and never mount the docker socket.

Both keep the read-only rootfs, the resource caps and the host-level egress firewall, and
need no server code change.

## 3. Pointing the Scratch project at it

Two ways a player reaches your server; both speak the same Scratch cloud protocol over
wss://, both gated by the auth you configured:

1. **id-hosted on turbowarp.org** (fastest to test, no repackaging): upload/pick the
   project on Scratch, then open
   `https://turbowarp.org/<PROJECT_ID>?cloud_host=wss://scratch.example.com`
   TurboWarp replaces its cloud connection with yours for that page load. (Without the
   query param nothing changes: the project stays on Scratch's cloud variables.)
2. **The packaged player** (the `.sb3` you hand out directly, or embed): package it with
   the real host baked in —
   ```sh
   node tools/package/package.mjs --sb3 /tmp/scratch-browser.sb3 \
       --out browser.html --cloud "wss://scratch.example.com" --width 960 --height 720
   ```
   The HTML is standalone; `file://` or any static host works. Add `--cloud "wss://scratch.example.com/?k=SECRET"`
   to bake in a per-user token (then use the Caddyfile's mode B gate — see the
   Caddyfile comments; both shapes validated).

## 4. The Scratch publishing checklist

For `turbowarp.org/<id>` to exist at all, the project must be **on scratch.mit.edu**.
Before you tell anyone the link, run through this:

- [ ] **Build the sb3**: `node tools/e2e/sb3.mjs /tmp/scratch-browser.sb3`.
- [ ] **Load it in the Scratch editor** (scratch.mit.edu/projects/editor →
      "File > Load from your computer"), then **re-save it in the editor** ("File > Save
      to your computer", then upload via the project page) so the shared project is
      editor-native. The Scratch community guidance dislikes raw API uploads / non-editor
      project files; round-tripping through the editor is the way to look like every
      other project.
- [ ] Honest note: we have **not verified** whether anything in the goboscript output
      (custom blocks, encodings, variable names) trips the editor, the auto-moderation,
      or the community review. Load it, save it, play it in the editor, and look at it
      logged-out before publishing. If the editor refuses the sb3, that is a blocker to
      fix in tools/e2e/sb3.mjs, not something to work around.
- [ ] **The project must work when the server is absent.** This is verified by e2e
      (tools/e2e/e2e.test.mjs, test "(h) the TurboWarp fallback screen appears when no
      server connects"): with no cloud server, the player shows the fallback screen —
      white stage + dark "server not reachable" text — and the project still runs its
      local parts. Spot-check it yourself once: stop the server, open the published
      project, confirm the fallback screen.
- [ ] **The project description** should say, in plain words: this project needs a
      companion cloud server to run the browser; use the TurboWarp link
      `turbowarp.org/<id>?cloud_host=wss://…` (put it in the description, not just
      comments); the packaged/standalone option if you hand out files; and that you host
      the server with limited sessions (say the real MAX_SESSIONS) so people do not
      expect an always-on service. Do not put the auth password in the description — only
      the URL; the credential reaches users out of band (or per-user tokens, mode B).

## 5. Maintenance

- **MAX_SESSIONS sizing** (`.env`, then `docker compose up -d`): 3 sessions is the
  measured-good value for 4 GB (deploy/README.md); drop to 2 if you see OOM kills in
  `docker compose logs app` or the container restarting. Each session self-terminates at
  10 min idle / 1 h lifetime / 512 MiB V8 heap + 768 MiB heap watchdog (BrowserSession defaults, not config) —
  the caps exist server-side, so an abandoned tab costs you nothing for long.
- **Monitoring, the cheap way**: `docker compose logs -f app` prints one line per
  connect/close with the session counters — `[id] connected (n/max)` at connect and
  `closed after N frames, X.XXM digits` at close. Repeated `connected (max/max)` lines
  with immediate 4003s for others = you are at capacity; raise MAX_SESSIONS only if RAM
  allows, otherwise tell people when to come back. Caddy's access log (in the
  `caddy_data` volume, `access.log`, rolls at 10 MiB × 3) shows who authenticated and how
  much moved — enough to spot an abuser; neither log records what users browsed.
- **When a user abuses it**: there is no per-user ban list (anyone with the token gets a
  session), so the kill switch is coarse by design:
  1. `docker compose restart app` — kills every live session in one step (nothing
     persists by design); the abuser's page shows the fallback screen and will not
     reconnect until you bring the server back.
  2. Rotate the credential **before** restarting, or they just reconnect: replace the
     hash line in `deploy/Caddyfile` (mode A: one `caddy hash-password` per user, so
     also just delete that user's line — removing a line revokes exactly that person) or
     change the `k=SECRET` in mode B, then `docker compose exec caddy caddy reload
     --config /etc/caddy/Caddyfile` (mode A basic-auth changes need a caddy reload too).
  3. For a persistent abuser with a valid login you cannot revoke cheaply, take the whole
     server down (`docker compose stop`) and come back with per-user tokens (mode B),
     which you can rotate one user at a time.
- **Updating**: rebuild the player pages (section 2, local), rsync/push, then
  `docker compose up -d --build`. No backups to keep: nothing persists except caddy's
  certs (`caddy_data` volume).
