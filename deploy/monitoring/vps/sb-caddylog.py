#!/usr/bin/env python3
"""Scratch Browser caddy access-log collector (VPS, every 1 min from sb-caddylog.timer).

The public Caddy (deploy-caddy-1) logs access for the scratch-browser.roow.us site to
STDOUT as JSON (`log { output stdout; format json }` in its site block — a file output
would need a new container mount, which would mean recreating the caddy container and
downtime for the doubletake sites; forbidden). This collector parses the container's
json-file log deltas the same way sb-analytics.py parses the app's, and appends the
scratch-browser.roow.us requests to /var/lib/sb-analytics/caddy-access.jsonl, one line:

    {"ts": 1766000000.1, "remote_ip": "203.0.113.7", "method": "GET",
     "path": "/play/AbCdEf…", "status": 200, "user_agent": "Mozilla/…"}

- ONLY the scratch-browser.roow.us site block (the other sites' traffic is not copied here).
- /play/<token> paths are MASKED to the token's first 6 characters before anything is
  written, so the distilled log cannot be replayed against /play/ (same rule as the
  abuse log's `token` field).
- PRIVACY: this is browsing history for the operator's eyes only (docs/hosting.md 6d);
  /var/lib/sb-analytics is logrotated (daily, keep 4) and should be pruned >30 days.

NOTE on growth: the caddy container's json-file log has no max-size (default driver), so
the raw access lines accumulate there too (a few MB/day at current traffic). The collector
prints the raw file's size each run; truncating it safely needs a caddy restart at a quiet
moment (docker logs --since re-reads are handled by the offset below, so a manual
`sudo truncate -s 0 <logpath>` followed by a restart loses nothing here — this collector
would just re-read from 0 and re-append the overlap, harmless).
"""
import json
import os
import re
import subprocess
import sys

CONTAINER = "deploy-caddy-1"
SITE_HOST = "scratch-browser.roow.us"
BASE = "/var/lib/sb-analytics"
OUT = os.path.join(BASE, "caddy-access.jsonl")
OFFSET = os.path.join(BASE, "caddylog-offset.json")  # {inode, size, path}

RE_PLAY_TOKEN = re.compile(r"^(/play/)([A-Za-z0-9_-]+)([/?].*)?$")


def mask_path(uri):
    m = RE_PLAY_TOKEN.match(uri or "")
    if not m:
        return uri
    return m.group(1) + m.group(2)[:6] + "…" + (m.group(3) or "")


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


def read_new_chunks(path):
    """Yield complete json-file entries appended since last run (offset-tracked, rotation-safe)."""
    st = os.stat(path)
    state = load(OFFSET, {})
    inode, size = st.st_ino, st.st_size
    off = state.get("size", 0) if state.get("inode") == inode else 0
    if off > size:            # truncated/rotated in place
        off = 0
    with open(path, "rb") as f:
        f.seek(off)
        raw = f.read()
    off += len(raw)
    save(OFFSET, {"inode": inode, "size": off, "path": path})
    return raw


def main():
    path = log_path()
    if not path or not os.path.exists(path):
        print(f"cannot resolve log path for {CONTAINER}", file=sys.stderr)
        sys.exit(1)

    raw = read_new_chunks(path)
    lines = []
    for blob in raw.split(b"\n"):
        blob = blob.strip()
        if not blob:
            continue
        try:
            envelope = json.loads(blob)
        except Exception:
            continue                      # partial trailing line: picked up next run
        # docker's json-file envelope wraps the caddy line as a STRING in `log` (two-stage
        # parse, same as sb-analytics.py); a bare caddy JSON line also works.
        entry = envelope.get("log") if isinstance(envelope, dict) else None
        if isinstance(entry, str):
            try:
                entry = json.loads(entry)
            except Exception:
                continue
        if not isinstance(entry, dict):
            continue
        # access-log lines are logger "http.log.access.*", msg "handled request"; skip caddy's
        # own admin/startup chatter by requiring the request object.
        req = entry.get("request") or {}
        if req.get("host") != SITE_HOST:
            continue
        headers = req.get("headers") or {}
        ua = req.get("user_agent")
        if not ua and isinstance(headers.get("User-Agent"), list) and headers["User-Agent"]:
            ua = headers["User-Agent"][0]
        lines.append(json.dumps({
            "ts": entry.get("ts"),
            "remote_ip": req.get("remote_ip"),
            "method": req.get("method"),
            "path": mask_path(req.get("uri") or req.get("path") or ""),
            "status": entry.get("status"),
            "user_agent": ua,
        }, ensure_ascii=True))
    if lines:
        os.makedirs(BASE, exist_ok=True)
        with open(OUT, "a") as f:
            f.write("\n".join(lines) + "\n")
    print(json.dumps({"appended": len(lines), "rawLogBytes": os.path.getsize(path)}))


if __name__ == "__main__":
    main()
