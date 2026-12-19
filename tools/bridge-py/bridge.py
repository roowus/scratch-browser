#!/usr/bin/env python3
# The Scratch-cloud claim bridge -- PYTHON implementation (the parallel path to the Node
# server/src/scratch-bridge.js; docs/scratch-bridge.md is the spec).
#
# STATUS (2026-12-19): SHIPPED STOPPED, experimental. The write-path experiment this parallel
# path was built to run came back NEGATIVE: python websocket-client writes are dropped by
# Scratch's clouddata exactly like node-ws writes and like a REAL CHROME browser's page-context
# WebSocket, with the same valid session, on five different projects (declared and undeclared
# variables) from two different source IPs. The drop is NOT client-fingerprint-level -- so this
# bridge will behave like the Node one until the ACCOUNT (or IP) situation changes. Do not switch
# production to this expecting a fix. See README.md for the experiment matrix.
#
# Design mirrors the Node bridge: two channels (scratch: authenticated, 5 s keepalive handshake,
# >= 1.1 s write pacing; turbowarp: anonymous, browser UA REQUIRED, 2.5 s connect grace because
# stored values are pushed after the handshake, NO repeat handshake (TurboWarp closes 4000),
# >= 0.6 s pacing), one mint per nonce across both channels, answers written back ONLY on the
# channel the request came from, paced per channel, and the public cloud log as the ground-truth
# watchdog for scratch-channel cr writes.
#
# Auth: SCRATCH_SESSION (a raw scratchsessionsid VALUE, or the full `scratchsessionsid=...` cookie
# line) wins; otherwise SCRATCH_USERNAME + SCRATCH_PASSWORD do the classic FORM login (scratch-gui's
# /login/ JSON endpoint and therefore scratchattach.login() answer 403 from flagged networks --
# verified 2026-12-19; the form flow is the one that still works where the network is not walled).
# A CAPTCHA wall is reported honestly, never bypassed.
#
# Env: BRIDGE_SECRET (required), BRIDGE_URL (default http://127.0.0.1:9090), SCRATCH_SESSION /
# SCRATCH_USERNAME / SCRATCH_PASSWORD, SCRATCH_PROJECT_ID (1452639247), TURBOWARP_PROJECT_ID,
# WILDCARD_BASE (scratch-browser.roow.us), PUBLIC_URL, BRIDGE_CLAIM_TTL_MINUTES (30),
# BRIDGE_NONCE_TTL_SECONDS (300), BRIDGE_WRITE_INTERVAL_MS (1100), BRIDGE_TW_WRITE_INTERVAL_MS (600),
# CLOUD_DATA_URL, TW_CLOUD_URL ("" disables the TurboWarp channel).

import base64
import json
import os
import random
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import websocket  # scratchattach's own websocket layer (pip install websocket-client)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from bridge_codec import (  # noqa: E402
    parse_claim_request, chunk_answer, encode_busy_answer, encode,
)

SCRATCH_ORIGIN = "https://scratch.mit.edu"
TW_ORIGIN = "https://turbowarp.org"
CLOUD_DATA_URL = "wss://clouddata.scratch.mit.edu"
TW_CLOUD_URL_DEFAULT = "wss://clouddata.turbowarp.org"
# TurboWarp's default cloud REQUIRES a browser-looking User-Agent (closes 4006 with a plain
# library UA -- docs.turbowarp.org/cloud-variables#advanced).
BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
SCRATCH_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36 scratch-browser-bridge"

log_lock = threading.Lock()

def log(*a):
    with log_lock:
        print(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), *a, flush=True)

# --------------------------------------------------------------------------- nonce registry
class ClaimRegistry:
    """Nonces answered (or refused) recently -- one mint per nonce across BOTH channels."""

    def __init__(self, ttl_s=300):
        self.ttl_s = ttl_s
        self.seen = {}

    def register(self, nonce):
        t = time.time()
        for n, exp in list(self.seen.items()):
            if t >= exp:
                del self.seen[n]
        if nonce in self.seen:
            return False
        self.seen[nonce] = t + self.ttl_s
        return True

    def forget(self, nonce):
        self.seen.pop(nonce, None)


class WriteQueue:
    """Serializes one channel's writes with a minimum spacing (per-channel pacing)."""

    def __init__(self, min_interval_ms, write):
        self.min_interval = min_interval_ms / 1000.0
        self.write_fn = write
        self.queue = []
        self.last_write_at = -1e9
        self.cv = threading.Condition()
        self.pending = 0
        threading.Thread(target=self._drain, daemon=True).start()

    def push(self, item):
        with self.cv:
            self.queue.append(item)
            self.pending = len(self.queue)
            self.cv.notify()

    def _drain(self):
        while True:
            with self.cv:
                while not self.queue:
                    self.cv.wait()
                wait = self.min_interval - (time.time() - self.last_write_at)
                if wait > 0:
                    self.cv.release()
                    try:
                        time.sleep(wait)
                    finally:
                        self.cv.acquire()
                item = self.queue.pop(0)
                self.pending = len(self.queue)
            try:
                self.write_fn(item)
            except Exception as e:  # a failed write must not kill the pacer
                log("write queue error:", e)
            self.last_write_at = time.time()


# --------------------------------------------------------------------------- cloud client
class CloudClient:
    """One clouddata WebSocket (Scratch's or TurboWarp's), reconnecting with backoff."""

    def __init__(self, name, url, user, project_id, cq_var, on_claim, *, origin, ua,
                 cookie=None, connect_grace_ms=0, handshake_interval_ms=5000):
        self.name = name
        self.url = url
        self.user = user
        self.project_id = str(project_id)
        self.cq_var = cq_var
        self.on_claim = on_claim
        self.origin = origin
        self.ua = ua
        self.cookie = cookie
        self.connect_grace_ms = connect_grace_ms
        self.handshake_interval_ms = handshake_interval_ms
        self.ws = None
        self.closed = False
        self.attempts = 0
        self.opened_at = 0.0
        self.ignored_stored = 0
        self._send_lock = threading.Lock()
        self.handshake_thread = None

    def open(self):
        threading.Thread(target=self._open, daemon=True).start()

    def _open(self):
        while not self.closed:
            self.attempts += 1
            delay = min(30, 2 ** min(self.attempts, 5)) * (0.5 + random.random() / 2)
            try:
                hdr = [f"User-Agent: {self.ua}"]
                if self.cookie:
                    hdr.append(f"Cookie: {self.cookie}")
                ws = websocket.create_connection(
                    self.url, origin=self.origin, header=hdr,
                    sslopt={"cert_reqs": 0}, enable_multithread=True, timeout=10)
                self.ws = ws
                self.attempts = 0
                self.opened_at = time.time()
                self.ignored_stored = 0
                log(f"[{self.name}] connected to {self.url} (project {self.project_id}, user {self.user})")
                self._handshake()
                if self.handshake_interval_ms > 0:
                    self.handshake_thread = threading.Thread(
                        target=self._handshake_loop, daemon=True)
                    self.handshake_thread.start()
                self._read_loop()
            except Exception as e:
                if not self.closed:
                    log(f"[{self.name}] clouddata error: {e}")
            finally:
                self.ws = None
                if self.closed:
                    return
                log(f"[{self.name}] closed; reconnecting in ~{delay:.0f} s")
                time.sleep(delay)

    def _handshake_loop(self):
        while self.ws is not None and not self.closed:
            time.sleep(self.handshake_interval_ms / 1000.0)
            self._handshake()

    def _handshake(self):
        self.send_raw({"method": "handshake", "user": self.user, "project_id": self.project_id})

    def send_raw(self, obj):
        with self._send_lock:
            try:
                self.ws.send(json.dumps(obj) + "\n")
            except Exception:
                raise

    def _read_loop(self):
        while True:
            try:
                raw = self.ws.recv()
            except websocket.WebSocketTimeoutException:
                continue  # idle; the periodic handshake keeps the connection alive
            if not raw:
                return
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", "replace")
            for line in raw.split("\n"):
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    log(f"[{self.name}] unparseable frame", line[:80])
                    continue
                if msg.get("method") == "set" and msg.get("name") == self.cq_var and isinstance(msg.get("value"), str):
                    if self.connect_grace_ms > 0 and time.time() - self.opened_at < self.connect_grace_ms / 1000.0:
                        # TurboWarp replays the STORED cq values right after the handshake: stale,
                        # not live. The project re-writes its claim every ~3 s, so nothing is lost.
                        self.ignored_stored += 1
                        log(f"[{self.name}] ignoring stored cq value(s) during the connect grace ({self.ignored_stored})")
                        continue
                    claim = parse_claim_request(msg["value"])
                    if claim:
                        try:
                            self.on_claim(claim["nonce"], self.name)
                        except Exception as e:
                            log("claim handling error:", e)

    def close(self):
        self.closed = True
        try:
            if self.ws:
                self.ws.close()
        except Exception:
            pass

    @property
    def connected(self):
        return self.ws is not None


# --------------------------------------------------------------------------- Scratch login
def form_login(user, password):
    """The classic form login (the JSON /login/ endpoint scratchattach uses answers 403 from
    flagged networks). Returns the raw session id; a CAPTCHA wall raises honestly."""
    jar = {}

    def eat(resp):
        for c in (resp.headers.get_all("Set-Cookie") or []):
            first = c.split(";")[0]
            if "=" in first:
                k, v = first.split("=", 1)
                jar[k] = v

    cookie_line = lambda: "; ".join(f"{k}={v}" for k, v in jar.items())
    eat(urllib.request.urlopen(urllib.request.Request(
        f"{SCRATCH_ORIGIN}/accounts/login/", headers={"User-Agent": BROWSER_UA}), timeout=20))
    body = urllib.parse.urlencode({
        "username": user, "password": password,
        "csrfmiddlewaretoken": jar.get("scratchcsrftoken", ""),
    }).encode()
    r = urllib.request.Request(f"{SCRATCH_ORIGIN}/accounts/login/", method="POST", data=body, headers={
        "User-Agent": BROWSER_UA,
        "Content-Type": "application/x-www-form-urlencoded",
        "Referer": f"{SCRATCH_ORIGIN}/accounts/login/",
        "Origin": SCRATCH_ORIGIN,
        "Cookie": cookie_line(),
    })
    captcha = status = None
    try:
        resp = urllib.request.urlopen(r, timeout=20)
        status, captcha = resp.status, resp.headers.get("x-captcha")
        eat(resp)
    except urllib.error.HTTPError as e:
        status, captcha = e.code, e.headers.get("x-captcha")
    if captcha:
        raise RuntimeError(f"Scratch answered the login with an X-Captcha challenge ({captcha}) -- solve it once in a browser, then paste THAT session's cookie as SCRATCH_SESSION")
    sid = jar.get("scratchsessionsid", "").strip('"')
    if status != 200 or not sid:
        raise RuntimeError(f"Scratch login failed (HTTP {status}, no session cookie) -- check the credentials or paste a browser session as SCRATCH_SESSION")
    log(f"Scratch form login OK (session attributed to {user})")
    return sid


def resolve_session_id(env):
    if env.get("SCRATCH_SESSION"):
        raw = env["SCRATCH_SESSION"].strip()
        # accept both the raw value and the full cookie line
        m = re.match(r"^(?:scratchsessionsid=)?\"?(.+?)\"?;?$", raw)
        return m.group(1)
    if env.get("SCRATCH_USERNAME") and env.get("SCRATCH_PASSWORD"):
        return form_login(env["SCRATCH_USERNAME"], env["SCRATCH_PASSWORD"])
    raise RuntimeError("no Scratch credentials -- set SCRATCH_SESSION (a signed-in session id) or SCRATCH_USERNAME + SCRATCH_PASSWORD")


def session_username(session_id):
    """Who does this session belong to? The clouddata handshake must name the session's account."""
    r = urllib.request.Request(f"{SCRATCH_ORIGIN}/session/", headers={
        "User-Agent": BROWSER_UA, "Cookie": f"scratchsessionsid={session_id};",
        "X-Requested-With": "XMLHttpRequest"})
    try:
        data = json.loads(urllib.request.urlopen(r, timeout=15).read())
        return (data.get("user") or {}).get("username")
    except Exception as e:
        raise RuntimeError(f"the SCRATCH_SESSION did not validate against /session/ ({e}) -- paste a FRESH signed-in session")


# --------------------------------------------------------------------------- links
def claim_links(token, link_base, wildcard_base, turbo_project_id):
    """The SAME shapes claimLinks() (server/src/claim.js) + turboWarpLink() (server/src/ext.js)
    build: mirror link first, then the TurboWarp link with BOTH extension URLs."""
    mirror = f"{link_base}/play/{token}"
    base = (link_base or f"https://{wildcard_base}").rstrip("/")
    turbo = (f"https://turbowarp.org/{turbo_project_id}?cloud_host=wss://{token}.{wildcard_base}"
             f"&extension={base}/ext/audio-extension.js&extension={base}/ext/clipboard-extension.js")
    return mirror, turbo


# --------------------------------------------------------------------------- bridge
class Bridge:
    def __init__(self, env):
        self.env = env
        self.secret = env.get("BRIDGE_SECRET")
        if not self.secret:
            raise RuntimeError("BRIDGE_SECRET is required (the server refuses /bridge/mint without it)")
        self.bridge_url = (env.get("BRIDGE_URL") or "http://127.0.0.1:9090").rstrip("/")
        self.project_id = env.get("SCRATCH_PROJECT_ID") or "1452639247"
        self.wildcard_base = env.get("WILDCARD_BASE") or "scratch-browser.roow.us"
        self.link_base = (env.get("PUBLIC_URL") or "").strip() or f"https://{self.wildcard_base}"
        self.turbo_project_id = env.get("TURBOWARP_PROJECT_ID") or self.project_id
        self.ttl_minutes = int(env.get("BRIDGE_CLAIM_TTL_MINUTES") or 30)
        self.cq_var = "☁ cq"
        self.cr_var = "☁ cr"
        self.registry = ClaimRegistry(int(env.get("BRIDGE_NONCE_TTL_SECONDS") or 300))
        self.replies = {}  # nonce -> {writes, channels, at}
        self.queues = {}

    def mint(self, nonce):
        url = f"{self.bridge_url}/bridge/mint?ttl={self.ttl_minutes}"
        req = urllib.request.Request(url, method="POST", headers={"x-bridge-secret": self.secret})
        try:
            body = json.loads(urllib.request.urlopen(req, timeout=15).read())
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"/bridge/mint HTTP {e.code}")
        if not body.get("ok"):
            return {"ok": False,
                    "retryMs": body.get("retryMs", 30_000),
                    "free": body.get("free") if isinstance(body.get("free"), int) else None,
                    "capacity": body.get("capacity") if isinstance(body.get("capacity"), int) else None}
        mirror, turbo = claim_links(body["token"], self.link_base, self.wildcard_base, self.turbo_project_id)
        return {"ok": True, "mirror": mirror, "turbo": turbo, "expiresAt": body.get("expiresAt")}

    def claim(self, nonce, channel):
        t = time.time()
        for n, rec in list(self.replies.items()):
            if t - rec["at"] > 300:
                del self.replies[n]
        seen = self.replies.get(nonce)
        if seen:
            if channel in seen["channels"]:
                log(f"claim {nonce}: already answered on {channel} (the project retries; no second mint)")
            else:
                seen["channels"].add(channel)
                log(f"claim {nonce}: seen on {channel} too (replication/retry) - replaying the answer on this channel")
                for w in seen["writes"]:
                    self.route(w, channel)
            return
        if not self.registry.register(nonce):
            log(f"claim {nonce}: already answered (the project retries; no second mint)")
            return
        try:
            result = self.mint(nonce)
        except Exception as e:
            log(f"claim {nonce}: mint failed ({e}) -- the visitor retries with a fresh nonce")
            self.registry.forget(nonce)
            return
        if not result["ok"]:
            counts = f" ({result['free']}/{result['capacity']} free)" if result["free"] is not None and result["capacity"] is not None else ""
            log(f"claim {nonce}: all sessions busy{counts} (retry in ~{result['retryMs'] // 1000} s)")
            writes = [[self.cr_var, encode_busy_answer(nonce, result["free"], result["capacity"])]]
        else:
            writes = []
            if result.get("turbo"):
                writes += [[self.cr_var, v] for v in chunk_answer("link", nonce, result["turbo"])]
            writes += [[self.cr_var, v] for v in chunk_answer("mirror", nonce, result["mirror"])]
            log(f"claim {nonce}: minted -> {len(writes)} cloud write(s) queued on {channel}")
        self.replies[nonce] = {"writes": writes, "channels": {channel}, "at": time.time()}
        for w in writes:
            self.route(w, channel)

    def route(self, write, channel):
        q = self.queues.get(channel)
        if q:
            q.push(write)


# --------------------------------------------------------------------------- main
def main():
    env = os.environ
    bridge = Bridge(env)
    session_id = resolve_session_id(env)
    user = env.get("SCRATCH_USERNAME") or session_username(session_id)
    if not user:
        raise RuntimeError("cannot determine the session's username (the clouddata handshake must name the session's account)")

    cookie = f"scratchsessionsid={session_id};"
    tw_url = None if env.get("TW_CLOUD_URL") == "" else (env.get("TW_CLOUD_URL") or TW_CLOUD_URL_DEFAULT)

    def on_claim(nonce, channel):
        bridge.claim(nonce, channel)

    channels = [
        CloudClient("scratch", env.get("CLOUD_DATA_URL") or CLOUD_DATA_URL, user, bridge.project_id,
                    bridge.cq_var, on_claim, origin=SCRATCH_ORIGIN, ua=SCRATCH_UA, cookie=cookie,
                    connect_grace_ms=0, handshake_interval_ms=5000),
    ]
    if tw_url:
        channels.append(CloudClient("turbowarp", tw_url, user, bridge.project_id,
                                    bridge.cq_var, on_claim, origin=TW_ORIGIN, ua=BROWSER_UA,
                                    cookie=None, connect_grace_ms=2500, handshake_interval_ms=0))

    def make_write(name):
        def write(pair):
            var, value = pair
            # route the write through ITS channel's connected socket
            client = next((c for c in channels if c.name == name), None)
            if client and client.connected:
                client.send_raw({"method": "set", "user": user, "project_id": str(bridge.project_id),
                                 "name": var, "value": value})
                log(f"[{name}] wrote {var} = {value[:60]}{'...' if len(value) > 60 else ''} ({len(value)} chars)")
        return write

    for ch in channels:
        interval = int(env.get("BRIDGE_TW_WRITE_INTERVAL_MS") or 600) if ch.name == "turbowarp" \
            else int(env.get("BRIDGE_WRITE_INTERVAL_MS") or 1100)
        bridge.queues[ch.name] = WriteQueue(interval, make_write(ch.name))

    # Dropped-write watchdog (scratch channel): the public cloud log is the ground truth. NOTE the
    # logs endpoint REQUIRES &offset=0 now (verified 2026-12-19; without it the endpoint answers
    # 400 "Missing query parameter" and the Node bridge's watchdog silently never warns).
    def watchdog():
        pending = None  # {value, at}
        while True:
            time.sleep(10)
            if pending and time.time() - pending["at"] >= 12:
                try:
                    r = urllib.request.Request(
                        f"https://clouddata.scratch.mit.edu/logs?projectid={bridge.project_id}&limit=20&offset=0",
                        headers={"User-Agent": BROWSER_UA})
                    events = json.loads(urllib.request.urlopen(r, timeout=15).read())
                    if not any(e.get("name") == bridge.cr_var and e.get("value") == pending["value"] for e in events):
                        log(f"WARNING: Scratch did NOT accept our last {bridge.cr_var} write (absent from the project's "
                            f"cloud log, so NO visitor can see the answer). If the project is open in a browser signed in "
                            f"as the SAME account ({user}), Scratch gives the write slot to that player and silently drops "
                            f"our writes. Test with the project closed, logged out, or under a different account.")
                except Exception:
                    pass
                pending = None
            # pick up the newest queued scratch cr write (set by the scratch write fn)
            try:
                if scratch_last_write["value"] and scratch_last_write["at"] and scratch_last_write["at"] != pending:
                    pending = dict(scratch_last_write)
                    scratch_last_write["at"] = None
            except Exception:
                pass

    scratch_last_write = {"value": None, "at": None}

    def scratch_write(pair):
        var, value = pair
        scratch = channels[0]
        if scratch.connected:
            scratch.send_raw({"method": "set", "user": user, "project_id": str(bridge.project_id),
                              "name": var, "value": value})
            log(f"[scratch] wrote {var} = {value[:60]}{'...' if len(value) > 60 else ''} ({len(value)} chars)")
            if var == bridge.cr_var:
                scratch_last_write["value"] = value
                scratch_last_write["at"] = time.time()

    # rebind the scratch queue's write fn to the watchdog-instrumented one
    bridge.queues["scratch"].write_fn = scratch_write

    threading.Thread(target=watchdog, daemon=True).start()
    for ch in channels:
        ch.open()
    pacing = ", ".join(f"{c.name}>={int(env.get('BRIDGE_TW_WRITE_INTERVAL_MS') or 600) if c.name == 'turbowarp' else int(env.get('BRIDGE_WRITE_INTERVAL_MS') or 1100)} ms" for c in channels)
    log(f"scratch-bridge.py up: listening on {bridge.cq_var} of project {bridge.project_id} on "
        f"{'+'.join(c.name for c in channels)}, answering on {bridge.cr_var} (same channel as the request); "
        f"mints via {bridge.bridge_url} (TTL {bridge.ttl_minutes} min, nonce TTL 5 min, per-channel pacing {pacing})")
    try:
        while True:
            time.sleep(60)
    except KeyboardInterrupt:
        for ch in channels:
            ch.close()


if __name__ == "__main__":
    main()
