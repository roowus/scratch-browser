# Phase 1 read test v2: python websocket-client listening on the production project's cloud.
# Question: do the -Myths- cq writes (visible in the public log) get PUSHED to a connected client?
import json, sys, time, os, re, urllib.request
import websocket

sid = open(os.environ.get("SESSION_FILE", "/tmp/sb-env-session.txt")).read().strip().strip('"')
USER = os.environ.get("WS_USER", "BigBoyStudios798")
PROJECT_ID = "1452639247"
DUR = float(sys.argv[1]) if len(sys.argv) > 1 else 60

import bridge_codec

# who am I
r = urllib.request.Request("https://scratch.mit.edu/session/", headers={
    "User-Agent": "Mozilla/5.0 Chrome/126", "Cookie": f"scratchsessionsid={sid};", "X-Requested-With": "XMLHttpRequest"})
me = json.loads(urllib.request.urlopen(r, timeout=15).read()).get("user", {}).get("username")
print("session user:", me)

ws = websocket.create_connection(
    "wss://clouddata.scratch.mit.edu",
    origin="https://scratch.mit.edu",
    cookie=f"scratchsessionsid={sid};",
    header={"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36"},
    sslopt={"cert_reqs": 0},
)
ws.send(json.dumps({"method": "handshake", "user": USER, "project_id": PROJECT_ID}) + "\n")
print(f"handshake sent as {USER}; listening {DUR}s ...")
# also log a snapshot of the public log BEFORE listening, to know what landed during the window
t0 = time.time()
count = 0
cq_pushed = 0
try:
    while time.time() - t0 < DUR:
        ws.settimeout(5)
        try:
            raw = ws.recv()
        except websocket.WebSocketTimeoutException:
            continue
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", "replace")
        for line in raw.split("\n"):
            if not line:
                continue
            count += 1
            try:
                msg = json.loads(line)
            except ValueError:
                print("  [unparseable]", line[:80]); continue
            name = msg.get("name"); value = msg.get("value", "")
            ts = time.strftime("%H:%M:%S")
            claim = bridge_codec.parse_claim_request(value) if name == "☁ cq" else None
            if claim:
                cq_pushed += 1
            print(f"  [{ts}] {name} = {value[:28]}{'...' if len(value) > 28 else ''} ({len(value)}) claim={claim['nonce'] if claim else '-'}")
except KeyboardInterrupt:
    pass
finally:
    ws.close()
# public log ground truth for the same window
time.sleep(3)
ev = json.loads(urllib.request.urlopen(urllib.request.Request(
    f"https://clouddata.scratch.mit.edu/logs?projectid={PROJECT_ID}&limit=30&offset=0",
    headers={"User-Agent": "Mozilla/5.0"}), timeout=15).read())
window = [e for e in ev if e.get("timestamp", 0) >= (t0 - 2) * 1000]
print(f"\npushed frames received: {count} (cq claim pushes: {cq_pushed})")
print(f"public log entries in the same window: {len(window)} -> {[(e.get('user'), e.get('name'), e.get('value','')[:16]) for e in window[:8]]}")
