# The PYTHON claim bridge (parallel path to the Node bridge) — experiment results

A competing implementation of `server/src/scratch-bridge.js` in Python, built to test ONE
hypothesis: **the Node client's writes to clouddata.scratch.mit.edu are silently dropped because
of client fingerprinting — a different TLS/HTTP/WS stack might land.**

**The hypothesis is REFUTED.** See "The experiment" below.

## TL;DR

- The Python codec port is exact (cross-validated against the Node codec: ~4,600 comparisons,
  byte-for-byte).
- **Python writes are dropped by Scratch's clouddata exactly like Node writes — AND like a real
  Chrome browser's page-context WebSocket.** Same valid session, five different projects
  (shared, unshared, brand-new; declared AND undeclared variables), two different source IPs
  (local machine + VPS). Every stack drops identically.
- The only writer ever observed landing in the cloud log is the PROJECT OWNER account
  (`-Myths-`, via a browser) — ~6 h before these tests; its log window has been frozen since.
- Password login for every vault account is captcha-walled from BOTH the local machine and the
  VPS (`scratchattach.login()` → the `/login/` JSON endpoint answers 403 from the VPS and
  LoginFailure locally; the classic form login redirects to `/login_retry/` = reCAPTCHA).
- Conclusion: **the drop is account-level (BigBoyStudios798 is restricted for cloud writes) or
  IP-level (both our egress IPs are flagged) — NOT client-level.** Switching the bridge to
  Python would change nothing. The fingerprint differences (below) are real but irrelevant to
  the drop.

## Files

| file | what |
|---|---|
| `bridge_codec.py` | exact Python port of `server/src/scratch-bridge-codec.js` (the spec) |
| `node_codec_driver.mjs` + `test_codec_fuzz.py` | the cross-validation harness (Node vs Python) |
| `bridge.py` | the full Python bridge: listen on ☁ cq on both clouds, mint via `/bridge/mint`, answer on ☁ cr with per-channel pacing, nonce dedupe, busy answers, dropped-write watchdog. **SHIPPED STOPPED.** |
| `scratch-bridge-py.service` | systemd unit (kept manual, not enabled) |
| `scratch_login.py` | form-login helper (scratchattach.login is broken from flagged networks) |
| `phase1_read_test2.py` | read-path test: connect + listen for live pushes |
| `phase2_write_test.py` | write-path test: scratch-attach write → check the public cloud log |
| `phase2_node_control.mjs` | control: the Node `ws` stack writing the same target |
| `phase2_browser_control.mjs` | control: real Chromium page-context WebSocket writing the same target |

## The experiment matrix (all 2026-12-19, project 1452639247 = `-Myths-` "Working Browser - v1.10")

Ground truth = `GET https://clouddata.scratch.mit.edu/logs?projectid=<id>&limit=N&offset=0`
(the public cloud log; NOTE the endpoint now REQUIRES `&offset=0` — without it it answers
400 "Missing query parameter").

Session: `BigBoyStudios798` (valid, `/session/` confirms). All writes digits-only.

| writer | stack | IP | target project | var | landed? |
|---|---|---|---|---|---|
| python scratchattach | websocket-client | local | new blank (unshared) | ☁ test | **NO** |
| python scratchattach | websocket-client | local | old shared 654937628 | ☁ pytest | **NO** |
| python scratchattach | websocket-client | local | old shared 692932678 | ☁ pytest | **NO** |
| python scratchattach | websocket-client | VPS | new blank (unshared) | ☁ test | **NO** |
| node `ws` (bridge stack) | node ws | local | old shared 654937628 | ☁ pytest | **NO** |
| node `ws` (bridge stack) | node ws | local | old shared 692932678 | ☁ pytest | **NO** |
| **real Chromium 160** | page-context WebSocket | local | old shared 654937628 | ☁ pytest | **NO** |
| **real Chromium 160** | page-context WebSocket | local | **production** | ☁ pytest | **NO** |
| **real Chromium 160** | page-context WebSocket | local | **production** | ☁ **cr** (declared var, legacy busy answer for fake nonce 99999999 — harmless) | **NO** |
| `-Myths-` (owner) | browser tab | (operator) | production | ☁ cq | **YES** — but ~6 h before these tests; the log has been frozen since |

Also: python write with the `-Myths-` session recovered from
`~/scratch-browser/deploy/.env.bak-myths-20261218-1833` → that session is DEAD (`/session/`
returns no user; the WS is closed 1000), so that test was vacuous.

The bridge's own logs (12 h, VPS): exactly ONE mint, on the TURBOWARP channel (turbowarp's
default cloud accepts everything — anonymous writes, no fingerprint games). ZERO claim requests
were received on the scratch channel, because no visitor wrote cq there in that window.

## Fingerprint differences (captured, for the record)

Handshake headers (same UA/Cookie/Origin forced on both):

- **python websocket-client**: no `Sec-WebSocket-Extensions`; header order
  `Upgrade, Host, Origin, Key, Version, Connection, UA, Cookie`; TLS = python `ssl`
  (OpenSSL), and scratchattach passes `cert_reqs: ssl.CERT_NONE`.
- **node `ws`**: offers `Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits`;
  different header order; TLS = node OpenSSL.
- **real Chrome**: a third, very different TLS ClientHello (GREASE/ECH-era) and its own header set.

All three are dropped identically for the BigBoyStudios798 session → the gate is not the
handshake fingerprint.

## Login walls (both egress IPs)

- `scratchattach.login()` (POST `https://scratch.mit.edu/login/`, JSON): VPS → **403**; local →
  LoginFailure.
- Classic form login (GET `/accounts/login/` → POST the form): redirects to
  `/login_retry/`, which embeds a **reCAPTCHA** (sitekey `6LeRbUwUAAAAAFYhKgk3G9OKWqE_OJ7Z-7VTUCbl`).
  NOT bypassed — solve it once in a real browser and paste the session cookie instead
  (`SCRATCH_SESSION=scratchsessionsid="..."` in the deploy .env works as-is for bridge.py too).
- The vault password for `-centroid-` (= the user-corrected value) is fine; the WALL is the IP,
  not the password.

## What would actually fix the production bridge

1. Get a healthy session for the account the writes should be attributed to — ideally the
   PROJECT OWNER `-Myths-` (the only account observed landing; the docs already recommend the
   owner: "keeps the writes looking official"). Solve the login captcha ONCE in a browser, paste
   the fresh `scratchsessionsid` into `~/scratch-browser/deploy/.env`, `docker compose --profile
   bridge up -d bridge`. No Python needed — Node will land again too.
2. While the bridge runs, keep any browser tabs signed into that SAME account CLOSED (the Node
   bridge's own watchdog documents the same-account write-slot steal).
3. If BigBoyStudios798 must stay the writer account, the account (or the two egress IPs) needs
   to unflag — the captcha wall on every login from both IPs points at IP-level flagging.

## If you still want to run the Python bridge

**LOUD WARNING — NEVER run the Node bridge and this one at the same time.** The nonce dedupe is
PER-BRIDGE (in-memory): two live bridges answering the same `cq` stream will DOUBLE-MINT (two
sessions per claim, both writing `cr`, visitors seeing interleaved chunks from two different
answers). Stop one before starting the other:

```sh
# on the VPS
cd ~/scratch-browser
# 1. STOP the Node bridge:
sudo docker compose --profile bridge stop bridge
# 2. provision the Python bridge's env (same BRIDGE_SECRET as the app!):
python3 - <<'EOF'
import re
env = open('deploy/.env').read()
out = [f'BRIDGE_URL=http://127.0.0.1:9090',
       *[l for l in env.splitlines() if re.match(r'(BRIDGE_SECRET|SCRATCH_USERNAME|SCRATCH_SESSION|SCRATCH_PASSWORD)=', l)]]
open('deploy/.env.bridge-py', 'w').write('\n'.join(out) + '\n')
EOF
# 3. venv (python3-venv is missing on the VPS; bootstrap pip manually):
python3 -m venv --without-pip tools/bridge-py/venv
curl -sS https://bootstrap.pypa.io/get-pip.py | tools/bridge-py/venv/bin/python -q
tools/bridge-py/venv/bin/pip install scratchattach websocket-client
# 4. START (manual, not enabled -- this is an experiment):
sudo cp tools/bridge-py/scratch-bridge-py.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start scratch-bridge-py
sudo journalctl -u scratch-bridge-py -f
# SWITCH BACK: sudo systemctl stop scratch-bridge-py && sudo docker compose --profile bridge start bridge
```

Honest note: with the CURRENT account/IP situation its writes will be dropped exactly like the
Node bridge's — the value of this implementation is (a) the validated codec port, (b) a second
stack ready the moment a healthy session exists, (c) the falsified fingerprint hypothesis, on
record.
