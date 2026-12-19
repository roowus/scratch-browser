#!/usr/bin/env python3
"""Scratch Browser uptime monitor (runs on rinuxfedola, the user's workstation,
every minute from the scratch-monitor.timer user timer).

Probes https://scratch-browser.roow.us/claim (expect 200); every 30th run also
POSTs the /bridge/mint path expecting 404 (route alive end-to-end through Caddy;
consumes nothing, carries no secret).

Logs one line per probe to uptime.log:
    <ISO ts> ok|fail <http code> <latency ms> [mint:<code>]
On 3 consecutive failures an "ALERT" line is appended and a desktop notification
is sent (notify-send). The first probe of each day appends a daily summary line
with the previous day's availability.

Robustness: urllib with hard timeouts, single short retry suppressed on purpose —
one probe per minute, no hang, no thundering retries; the script never raises.
"""
import datetime as dt
import json
import os
import subprocess
import urllib.request
import urllib.error

HOME = os.path.expanduser("~")
DIR = os.path.join(HOME, "scratch-monitor")
LOG = os.path.join(DIR, "uptime.log")
STATE = os.path.join(DIR, "state.json")
URL = os.environ.get("SB_UPTIME_URL", "https://scratch-browser.roow.us/claim")
MINT_URL = os.environ.get("SB_UPTIME_MINT_URL", "https://scratch-browser.roow.us/bridge/mint")
MINT_EVERY = 30
ALERT_AFTER = 3
TIMEOUT = 10


def probe(url, method="GET"):
    req = urllib.request.Request(url, method=method,
                                 data=b"" if method == "POST" else None,
                                 headers={"User-Agent": "scratch-monitor/1.0"})
    t0 = dt.datetime.now()
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return r.status, int((dt.datetime.now() - t0).total_seconds() * 1000)
    except urllib.error.HTTPError as e:      # a status IS an answer
        return e.code, int((dt.datetime.now() - t0).total_seconds() * 1000)
    except Exception:
        return 0, int((dt.datetime.now() - t0).total_seconds() * 1000)


def notify(title, body):
    env = dict(os.environ)
    for var in ("DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"):
        env.setdefault(var, {"DISPLAY": ":0", "XDG_RUNTIME_DIR": f"/run/user/{os.getuid()}",
                             "DBUS_SESSION_BUS_ADDRESS": f"unix:path=/run/user/{os.getuid()}/bus"}[var])
    try:
        subprocess.run(["notify-send", "-u", "critical", title, body], env=env, timeout=10)
    except Exception:
        pass


def trim_log():
    """Keep uptime.log bounded (no logrotate for user timers): >5 MB -> last 10k lines."""
    try:
        if os.path.getsize(LOG) > 5 * 1024 * 1024:
            with open(LOG) as f:
                tail = f.read().splitlines()[-10000:]
            with open(LOG + ".tmp", "w") as f:
                f.write("\n".join(tail) + "\n")
            os.replace(LOG + ".tmp", LOG)
    except Exception:
        pass


def main():
    os.makedirs(DIR, exist_ok=True)
    trim_log()
    state = {}
    try:
        with open(STATE) as f:
            state = json.load(f)
    except Exception:
        pass
    now = dt.datetime.now(dt.timezone.utc)
    ts = now.strftime("%Y-%m-%dT%H:%M:%SZ")

    code, ms = probe(URL)
    ok = code == 200
    mint_code = ""
    mint_n = state.get("mint_n", 0) + 1
    if mint_n % MINT_EVERY == 1:
        mcode, _ = probe(MINT_URL, method="POST")
        mint_ok = mcode == 404
        mint_code = f" mint:{mcode}"
        if not mint_ok:
            ok = False
    streak = 0 if ok else state.get("streak", 0) + 1
    alerting = state.get("alerting", False)

    with open(LOG, "a") as f:
        f.write(f"{ts} {'ok' if ok else 'fail'} {code} {ms}ms{mint_code}\n")
        if streak >= ALERT_AFTER and not alerting:
            f.write(f"{ts} ALERT scratch-browser.roow.us DOWN for {streak} consecutive probes (last code {code})\n")
            notify("scratch-browser DOWN", f"{streak} failed probes, last HTTP {code}")
        elif ok and alerting:
            f.write(f"{ts} RECOVERED after {streak} failed probe(s)\n")
            notify("scratch-browser recovered", f"back up (HTTP {code})")

    # daily summary: first run of a new UTC day summarizes the previous one
    day = now.strftime("%Y-%m-%d")
    if state.get("day") != day:
        prev = state.get("day")
        if prev:
            try:
                lines = [l.split() for l in open(LOG).read().splitlines()]
                rows = [l for l in lines if l[0].startswith(prev) and l[1] in ("ok", "fail")]
                okc = sum(1 for l in rows if l[1] == "ok")
                tot = len(rows)
                if tot:
                    lat = [int(l[3].rstrip("ms")) for l in rows if len(l) > 3 and l[3].endswith("ms")]
                    avg = sum(lat) // len(lat) if lat else 0
                    with open(LOG, "a") as f:
                        f.write(f"{ts} SUMMARY {prev} uptime={okc/tot*100:.2f}% "
                                f"probes={tot} failures={tot-okc} avgLatency={avg}ms\n")
            except Exception:
                pass
        state["day"] = day

    state.update({"streak": streak if not ok else 0, "alerting": streak >= ALERT_AFTER, "mint_n": mint_n})
    with open(STATE, "w") as f:
        json.dump(state, f)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass       # a monitor must never crash noisily; the next run retries
