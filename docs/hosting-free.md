# Hosting Scratch Browser for free (or nearly) — 2026 state

You do not want to host at home. The good news: the whole thing is one Docker image
(1.2 GB, linux/arm64 or amd64) and the per-session cost is known from real measurements
(see `docs/perf.md`, `server/src/index.js` sizing comment):

- memory per session ≈ **1.25 × HEAP_MB + ~0.7 GB** (non-JS) — with the default
  HEAP_MB=1536 that is up to ~2.6 GB; with HEAP_MB=512…768 (fine for casual browsing)
  it is **~1.35–1.7 GB**
- CPU: bursts of roughly one core during motion, ~1% + 60 MB idle
- bandwidth: 0.1–3 MB/s per active session (÷3.5 with WS_DEFLATE on)

## 1. Free tiers that can run this, 2026

| Provider | Free compute | Runs our image? | ToS / Chromium | Bandwidth | Sleep / reclaim | Verdict for 1–3 sessions |
|---|---|---|---|---|---|---|
| **Oracle Cloud Always Free** | **ARM A1.Flex: 1,500 OCPU-h + 9,000 GB-h per month = steady-state 2 OCPU + 12 GB** (current docs wording; the old "4 OCPU/24 GB" figure exceeds the hours cap), plus 200 GB block storage | Yes (arm64 build) | Custom images fine; headless Chromium is ordinary software, no browser-hosting restriction | **10 TB/mo outbound** | Idle reclamation: over a 7-day window, 95th-pct CPU <20% AND network <20% AND memory <20% (A1) → instance may be **stopped** (boot volume kept). A used browser box rarely trips all three, and idle nights might. Upgrading to Pay As You Go (same free allowance, no charge for it) removes the risk and also fixes the notorious "out of host capacity" | **The recommendation.** 12 GB fits 4–6 casual sessions. Caveats: free tier is home-region only, and A1 capacity can take retries to create |
| **Fly.io** | $1 credit no card; **$5/mo usage credit after adding a card**; free plan capped at 3 shared-CPU machines | Yes (Docker deploy) | Fine | **No free egress** — $0.02/GB NA/EU | none (billed per second) | No. Biggest machine you can fund with $5/mo is ~1 GB RAM = 0 sessions. Egress alone would eat the credit |
| **Railway** | $5 credit (30-day trial); Free plan 1 vCPU/0.5 GB, **sleeps after 5–10 min idle** | Yes (custom images via Dockerfile) | — | $0.05/GB | Sleeps; serverless model wrong for a long-lived WS session | No. 0.5 GB cannot even hold the image's Chromium. Hobby ($5/mo) bills ~$10/GB-mo → 4 GB costs $45/mo. Not cheap |
| **Render** | Free 512 MB web service, custom Docker allowed | Yes | — | 5 GB/mo Hobby | Free tier sleeps in 15 min | No. 512 MB is 0 sessions; no RAM upgrade path that is cheaper than a VPS |
| **Koyeb** | **No free compute** (Pro $29/mo w/ $10 credit; Postgres-only free tier) | Yes | — | 1 TB on Pro | scale-to-zero on Postgres only | No |
| **GCP free tier** | 1× e2-micro (1 GB RAM, 0.25 vCPU) in us-west1/us-central1/us-east1, plus 30 GB disk; **1 GB egress/mo** | Yes but pointless | — | 1 GB/mo | — | No. 1 GB RAM and 1 GB egress are each fatal (image alone is 1.2 GB) |
| **AWS / Azure** | EC2 t2/t3.micro (1 GB); Azure $100/30-day student credit or $200/30-day | Yes | — | AWS 100 GB/mo free egress | — | Trials only: 90-day GCP $300 credit is a fine **temporary** home for a public demo, not a permanent one |
| **Hetzner** | Not free — but the cheap baseline: ARM **CAX11 2 vCPU/4 GB ≈ €4/mo**, CAX21 4 vCPU/8 GB ≈ €6.50/mo, ~20 TB traffic incl. | Yes | — | ~20 TB | none | The paid fallback and the upgrade path when Oracle capacity is unavailable |

## 2. Honest sizing (HEAP_MB lowered)

Rule from the code: total ≈ MAX_SESSIONS × (1.25 × HEAP_MB + 0.7 GB), plus ~0.8–1 GB
for the server node process, Caddy and the OS. Set MAX_SESSIONS so the sum fits with
headroom — `deploy/docker-compose.yml` also hard-caps everything at `mem_limit: 6g`.

| Box | HEAP_MB | MAX_SESSIONS | Expected experience |
|---|---|---|---|
| 4 GB (CAX11 / CX22, ~€4/mo) | 512 | **2** | Casual browsing fine; heavy media can bump the watchdog. Tight — do not exceed 2 |
| 8 GB | 768 | **3** | Comfortable; YouTube OK at 768 for a while (it grows in long watches — sessions reset at 1 h anyway) |
| 12 GB (**Oracle free A1**, 2 OCPU) | 768 | **4–5** | Good. CPU (2 OCPU) is the real limiter: 2–3 sessions scrolling/video at once is smooth, 5 is shared and laggy during simultaneous motion |
| 24 GB (4 OCPU — legacy A1 grant, or paid A1) | 768 | **6–8** | Small-public-demo territory; still CPU-bound at 4 OCPUs during simultaneous motion |

Practical notes: keep MAX_SESSIONS at the memory number minus one if you also run the
bench page; the idle timeout (10 min) and 1 h lifetime mean idle sessions rarely hold
RAM long. HEAP_MB=512 is fine for documents and Scratch, noticeably tight for media.

## 3. Safety / privacy checklist for a public host

The user's fears, in order of what actually happens:

1. **The box's IP is the users' IP.** Every site a visitor browses sees the VPS
   egress IP — never your home. That is the entire point, but it also means the IP's
   reputation is in visitors' hands (see abuse, below). Doxxing via logs: see 4.
2. **Hardening already in `deploy/`** (reference `deploy/docker-compose.yml`,
   `deploy/Dockerfile`, `docs/hosting.md`):
   - container runs as uid 1000, `cap_drop: ALL`, `no-new-privileges`, **read-only
     root filesystem**, writable paths are only tmpfs `/tmp` + `/dev/shm`
   - `pids_limit: 512`, `mem_limit: 6g`, `cpus: 1.75` (one session cannot starve the host)
   - app has **no published ports** — only Caddy (80/443) is exposed; app sits on the
     fixed `172.30.66.0/24` bridge so host nftables rules are deterministic
   - **SSRF guard** (`server/src/policy.js`): loopback/LAN/metadata-IP blocks, re-checked
     per redirect and per proxied request; the compose note forbids `ALLOW_PRIVATE=1`
   - optional gluetun VPN container to put a different IP on egress (commented out in
     compose) — the mitigation if you expect the IP to get dirty
3. **TLS + gate.** Caddy terminates TLS and fronts everything with basic auth or a
   URL token (`?k=SECRET`, the same concept `docs/claiming.md` covers for per-user
   tokens). An ungated box is a free anonymous browser for the internet — the single
   biggest risk factor. Keep the gate on for anything beyond a one-hour demo.
4. **Logging discipline.** `server/src/index.js` currently logs a **random 5-char
   session id** — not usernames, not IPs. Good; keep it that way. Do **not** add
   logging of the Scratch `user` field (`server/src/cloud.js` carries it) or of
   visitor IPs to persistent files. Caddy's access log (3 × 10 MiB rolling) is the
   right level: connections and bytes, no page content. Do not log page URLs.
5. **Abuse — be honest.** An open remote browser *can* be used to browse illegal
   content from your IP. Commercial remote-browser vendors (Hyperbeam, browserless)
   handle this with API keys + KYC + abuse monitoring + content policies; you cannot
   fully replicate that for free. Minimum viable, in order:
   - **token gate** (invite-only) — solves it for friends
   - **MAX_SESSIONS + the existing idle/lifetime caps** — bounds blast radius
   - an **egress allowlist/denylist** at the host firewall for public demos
     (block the ugly categories; a full allowlist is safe but boring)
   - a short public "acceptable use" line on the landing page
   - if you cannot accept the residual risk: gluetun + a commercial VPN egress, or
     don't host publicly.

## 4. Recommendation

- **Start: Oracle Cloud Always Free**, ARM A1.Flex, **2 OCPU / 12 GB**, in your home
  region (us-east/us-west both fine for latency), Ubuntu arm64, deploy the arm64
  image per `deploy/README.md`. Cost: **$0**. MAX_SESSIONS=4, HEAP_MB=768.
  If creation fails with "out of host capacity", retry across ADs or upgrade to
  Pay As You Go (still free for the Always Free allotment).
- **Upgrade path:** same shape but 4 OCPU/24 GB (a paid A1 ≈ $9–15/mo, or free at
  legacy grants) → or a Hetzner CAX21 (4 vCPU/8 GB, ~€6.50/mo) if you want a boring
  bill and European latency.
- **Cost by tier:**

| Tier | Setup | Cost/mo |
|---|---|---|
| Just the user | Oracle free A1, 2 OCPU/12 GB | **$0** |
| A few friends | same box, MAX_SESSIONS=3–4 | **$0** |
| Small public demo (5–8 concurrent) | Oracle A1 4 OCPU/24 GB (~$9–15) or Hetzner CAX31-class + gluetun VPN if egress hygiene matters (+$5) | **$10–20** |

Bandwidth headroom check: 10 TB/mo ÷ (3 MB/s × 3600 × 8 h of active use/day) ≈ you
will not hit it until roughly three always-surfing users.

Verify current numbers before relying on them — provider pricing pages:
[Oracle Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm),
[Fly.io pricing](https://docs.fly.io/about/pricing),
[Railway pricing](https://railway.com/pricing),
[Render pricing](https://render.com/pricing),
[Koyeb pricing](https://www.koyeb.com/pricing),
[GCP free tier](https://docs.cloud.google.com/free/docs/free-cloud-features),
[Hetzner Cloud](https://www.hetzner.com/cloud/).
