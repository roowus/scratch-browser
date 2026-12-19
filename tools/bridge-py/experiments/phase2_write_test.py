# Phase 2 write-path test: does a scratch-attach (python websocket-client) write LAND in the
# public clouddata log where Node writes get dropped?
#
# Isolated target: a THROWAWAY project created via the API with the session, so nothing touches
# the production project's cloud. The write must appear in
# GET https://clouddata.scratch.mit.edu/logs?projectid=<id>&limit=10 -- the public log is the
# ground truth (the Node bridge's own dropped-write watchdog uses exactly that check).
#
# Usage: ./venv/bin/python phase2_write_test.py [session-file]
#   session-file: a file containing the raw scratchsessionsid VALUE (default /tmp/sb-env-session.txt)

import json
import sys
import time
import urllib.request

import scratchattach

SESSION_FILE = sys.argv[1] if len(sys.argv) > 1 else "/tmp/sb-env-session.txt"
sid = open(SESSION_FILE).read().strip().strip('"')

session = scratchattach.login_by_id(sid)
print("session ok, username:", session.username)

# ---- 1. throwaway project -------------------------------------------------------------
proj = session.create_project(title="bridge-py write test")
print("created project:", proj.id, "(unshared)")
pid = str(proj.id)

cloud = session.connect_cloud(pid)
print("connected cloud")

# capture which UA websocket-client actually sends (the bridge's Node client sends a browser UA)
try:
    hdr = cloud.websocket.handshake_response_status  # not useful; probe via sock instead
except Exception:
    pass

# ---- 2. write and verify --------------------------------------------------------------
stamp = str(int(time.time()) % 100000000)
value = f"11{stamp}"  # digits only
cloud.set_var("☁ test", value)
print(f"set_var(☁ test, {value}) sent; waiting 8 s ...")
time.sleep(8)

req = urllib.request.Request(f"https://clouddata.scratch.mit.edu/logs?projectid={pid}&limit=10&offset=0")
events = json.loads(urllib.request.urlopen(req, timeout=15).read())
print("public log entries:", [(e.get("name"), e.get("value")) for e in events])
hit = [e for e in events if e.get("name") == "☁ test" and e.get("value") == value]
if hit:
    print(f"WRITE LANDED: {value} is in the public cloud log (by user {hit[0].get('user')})")
else:
    print("WRITE DID NOT LAND: value absent from the public log (same failure mode as the Node client)")

# ---- 3. second write after a pause (rate-limit sanity) ---------------------------------
time.sleep(2)
stamp2 = str((int(time.time()) + 1) % 100000000)
value2 = f"22{stamp2}"
cloud.set_var("☁ test", value2)
time.sleep(8)
events = json.loads(urllib.request.urlopen(urllib.request.Request(
    f"https://clouddata.scratch.mit.edu/logs?projectid={pid}&limit=10&offset=0"), timeout=15).read())
hit2 = [e for e in events if e.get("name") == "☁ test" and e.get("value") == value2]
print("second write landed:", bool(hit2), "log now:", [(e.get("name"), e.get("value")) for e in events])

cloud.disconnect()
