#!/usr/bin/env python3
"""Scratch Browser analytics collector (VPS, every 5 min from sb-analytics.timer).

Parses the app container's stdout log deltas by tracking a byte offset into the
container's json-file log (no rotation exists today — the default json-file driver
has no max-size — but inode change or shrink, e.g. after a future manual rotation,
is handled by resetting the offset).

Log line formats parsed (server/src/index.js, server/src/claim.js):
    [id] connected (n/M)                      session served, n sessions active
    refused a connection: n/M sessions        full house, still carries the count
    [id] closed after N frames, X.XXM digits  frame/digit totals
    [claim] bridge minted a personal link (n/M slots busy)
    [claim] minted a personal link from inside the project (n/M slots busy)
    [claim] claimed a session slot (n/M slots busy)

Appends one aggregate line per run to /var/lib/sb-analytics/stats.jsonl:
    {ts, activeSessions, maxSessions, sessionsServedToday, claimsMintedToday,
     framesTotal, digitsTotal, memUsageMB, memLimitMB, cpuPct, lastClaimAt}

Daily rollup: counters live in today.json keyed by date; on the first run of a new
day the previous day's summary is appended to rollup.jsonl and the counters reset.
All-time frame/digit totals live in totals.json.

Reads no secrets.
"""
import datetime as dt
import json
import os
import re
import subprocess
import sys

CONTAINER = "scratch-browser-app-1"
BASE = "/var/lib/sb-analytics"
STATS = os.path.join(BASE, "stats.jsonl")
OFFSET = os.path.join(BASE, "offset.json")          # {inode, size, path}
TODAY = os.path.join(BASE, "today.json")            # {date, sessions, claims}
TOTALS = os.path.join(BASE, "totals.json")          # {frames, digits}
ROLLUP = os.path.join(BASE, "rollup.jsonl")
LAST_CLAIM = os.path.join(BASE, "last-claim")

RE_CONNECTED = re.compile(r"\bconnected \((\d+)/(\d+)\)")
RE_REFUSED = re.compile(r"refused a connection: (\d+)/(\d+)")
RE_CLOSED = re.compile(r"closed after (\d+) frames, ([\d.]+)M digits")
RE_CLAIM = re.compile(
    r"(bridge minted a personal link|minted a personal link from inside the project"
    r"|claimed a session slot).*?\((\d+)/(\d+) slots busy\)")


def load(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def save(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f)
    os.replace(tmp, path)


def log_path():
    out = subprocess.run(["docker", "inspect", "-f", "{{.LogPath}}", CONTAINER],
                         capture_output=True, text=True, timeout=20)
    p = out.stdout.strip()
    return p if p and out.returncode == 0 else None


def read_new_lines(path):
    """Return complete console lines appended since last run, adjusting for rotation."""
    st = os.stat(path)
    state = load(OFFSET, {})
    inode = st.st_ino
    size = st.st_size
    off = state.get("size", 0) if state.get("inode") == inode else 0
    if off > size:            # truncated/rotated in place
        off = 0
    with open(path, "rb") as f:
        f.seek(off)
        raw = f.read()
    off += len(raw)
    lines = []
    for blob in raw.split(b"\n"):
        try:
            entry = json.loads(blob)
            lines.append(entry.get("log", ""))
        except Exception:
            continue                      # partial trailing line: picked up next run
    off -= len(raw.rsplit(b"\n", 1)[-1])  # don't advance past an unterminated tail
    save(OFFSET, {"inode": inode, "size": off, "path": path})
    return lines


def main():
    os.makedirs(BASE, exist_ok=True)
    now = dt.datetime.now(dt.timezone.utc)
    ts = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    today = now.strftime("%Y-%m-%d")

    path = log_path()
    if not path or not os.path.exists(path):
        print(f"cannot resolve log path for {CONTAINER}", file=sys.stderr)
        sys.exit(1)

    t = load(TODAY, {"date": today, "sessions": 0, "claims": 0})
    totals = load(TOTALS, {"frames": 0, "digits": 0})
    slotstate = load(os.path.join(BASE, "slots.json"), {})   # last known n/M

    # day rollover: write yesterday's rollup, reset today's counters
    if t.get("date") != today:
        with open(ROLLUP, "a") as f:
            f.write(json.dumps({"date": t.get("date"), "sessionsServed": t.get("sessions", 0),
                                "claimsMinted": t.get("claims", 0),
                                "frames": totals["frames"], "digits": totals["digits"]}) + "\n")
        t = {"date": today, "sessions": 0, "claims": 0}

    active = slotstate.get("active")
    maxs = slotstate.get("max")
    last_claim_at = None
    try:
        with open(LAST_CLAIM) as f:
            last_claim_at = f.read().strip() or None
    except Exception:
        pass

    for line in read_new_lines(path):
        if "connected (" in line:
            m = RE_CONNECTED.search(line)
            if m:
                active, maxs = int(m.group(1)), int(m.group(2))
                t["sessions"] += 1
                continue
        m = RE_REFUSED.search(line)
        if m:
            active, maxs = int(m.group(1)), int(m.group(2))
        m = RE_CLOSED.search(line)
        if m:
            totals["frames"] += int(m.group(1))
            totals["digits"] = round(totals["digits"] + float(m.group(2)) * 1e6)
        m = RE_CLAIM.search(line)
        if m:
            t["claims"] += 1
            active, maxs = int(m.group(2)), int(m.group(3))
            last_claim_at = ts

    if last_claim_at:
        with open(LAST_CLAIM, "w") as f:
            f.write(last_claim_at)
    if active is not None and maxs is not None:
        save(os.path.join(BASE, "slots.json"), {"active": active, "max": maxs})
    save(TODAY, t)
    save(TOTALS, totals)

    # resource usage: one docker stats sample
    mem_mb = mem_limit_mb = cpu_pct = None
    try:
        out = subprocess.run(
            ["docker", "stats", "--no-stream", "--format", "{{.MemUsage}}\t{{.CPUPerc}}", CONTAINER],
            capture_output=True, text=True, timeout=30)
        usage, cpu = out.stdout.strip().split("\t")
        val, lim = [x.strip() for x in usage.split("/")]
        mem_mb = round(float(re.sub(r"[A-Za-z]+", "", val)) *
                       {"B": 1 / 1048576, "KiB": 1 / 1024, "MiB": 1, "GiB": 1024}[
                           re.sub(r"[\d.]+", "", val)])
        mem_limit_mb = round(float(re.sub(r"[A-Za-z]+", "", lim)) *
                             {"B": 1 / 1048576, "KiB": 1 / 1024, "MiB": 1, "GiB": 1024}[
                                 re.sub(r"[\d.]+", "", lim)])
        cpu_pct = float(cpu.rstrip("%"))
    except Exception:
        pass

    row = {"ts": ts, "activeSessions": active, "maxSessions": maxs,
           "sessionsServedToday": t["sessions"], "claimsMintedToday": t["claims"],
           "framesTotal": totals["frames"], "digitsTotal": totals["digits"],
           "memUsageMB": mem_mb, "memLimitMB": mem_limit_mb, "cpuPct": cpu_pct,
           "lastClaimAt": last_claim_at}
    with open(STATS, "a") as f:
        f.write(json.dumps(row) + "\n")
    print(json.dumps(row))


if __name__ == "__main__":
    main()
