#!/usr/bin/env bash
# Regenerate the Scratch Browser status dashboard (VPS, every 5 min from
# sb-dashboard.timer): a static, secret-free HTML page into /var/www/sb-status/
# plus stats.json / history.json snapshots of the analytics aggregates.
# The page is served by the host-level sb-dashboard-server (python, port 9098 on
# the loopback + the docker bridge gateway), which the public Caddy reaches at
# https://scratch-browser.roow.us/status via reverse_proxy 172.18.0.1:9098.
set -u

OUTDIR=/var/www/sb-status
ANALYTICS=/var/lib/sb-analytics
HEALTH_LAST=/var/lib/sb-health/last.json
HEALTH_LOG=/var/log/sb-health.log
CADDY_IP=10.0.0.88          # the IP the public Caddy binds; SNI picks the site cert
DOMAIN=scratch-browser.roow.us

mkdir -p "$OUTDIR"

# --- inputs -------------------------------------------------------------------
last=$(tail -n 1 "$ANALYTICS/stats.jsonl" 2>/dev/null || true)
[ -n "$last" ] || last='{}'

# container health straight from docker ps (does not touch, query secrets, or restart)
app_status=$(docker ps -a --filter name=^scratch-browser-app-1$ --format '{{.Status}}' 2>/dev/null || echo unknown)
bridge_status=$(docker ps -a --filter name=^scratch-browser-bridge-1$ --format '{{.Status}}' 2>/dev/null || echo unknown)

# TLS expiry of the public site cert (works for both Caddy-issued and lego/DNS-01 certs)
end=$(echo | openssl s_client -connect "$CADDY_IP:443" -servername "$DOMAIN" 2>/dev/null \
      | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
cert_days="?"
if [ -n "$end" ]; then
    exp_epoch=$(date -d "$end" +%s 2>/dev/null || echo 0)
    [ "$exp_epoch" -gt 0 ] && cert_days=$(( (exp_epoch - $(date +%s)) / 86400 ))
fi

disk=$(df -h / | awk 'NR==2 {print $3" used / "$2" ("$5")"}')
mem=$(free -m | awk 'NR==2 {printf "%d MiB used / %d MiB (%.0f%%)", $3, $2, $3/$2*100}')

# 24 h availability from the health log (probe lines carry "ok " or "FAIL ")
ok24=$(grep -c 'ok local=' "$HEALTH_LOG" 2>/dev/null)
ok24=${ok24:-0}
fail24=$(grep -c 'FAIL local=' "$HEALTH_LOG" 2>/dev/null)
fail24=${fail24:-0}
total24=$((ok24 + fail24))
if [ "$total24" -gt 0 ]; then
    up24=$(awk -v o="$ok24" -v t="$total24" 'BEGIN{printf "%.2f", o/t*100}')
else
    up24="no data yet"
fi

gen=$(date -u '+%Y-%m-%dT%H:%M:%SZ')

# --- render (plain stat tiles; no secrets, no external assets) ----------------
python3 - "$gen" "$last" "$app_status" "$bridge_status" "$cert_days" "$disk" "$mem" "$up24" "$DOMAIN" <<'PY' > "$OUTDIR/index.html.tmp"
import json, sys, datetime as dt
gen, last, app_s, bridge_s, cert_days, disk, mem, up24, domain = sys.argv[1:10]
s = json.loads(last or "{}")
utcnow = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)

def ago(iso):
    try:
        d = dt.datetime.strptime(iso, "%Y-%m-%dT%H:%M:%SZ")
        m = int((utcnow - d).total_seconds() // 60)
        return f"{m} min ago" if m < 1440 else f"{m//60} h ago"
    except Exception:
        return "never"
    # noqa

act = s.get("activeSessions"); mx = s.get("maxSessions")
slots = f"{act} / {mx} busy" if act is not None else "n/a"
free = (mx - act) if (act is not None and mx is not None) else "?"
ok = app_s.startswith("Up") and bridge_s.startswith("Up")
banner = "OPERATIONAL" if ok else "DEGRADED"
color = "#2e7d32" if ok else "#c62828"

def tile(k, v, sub=""):
    sub = f'<div class="sub">{sub}</div>' if sub else ""
    return f'<div class="tile"><div class="k">{k}</div><div class="v">{v}</div>{sub}</div>'

tiles = "".join([
    tile("Slots", slots, f"{free} free"),
    tile("Sessions served today", s.get("sessionsServedToday", "-")),
    tile("Claims minted today", s.get("claimsMintedToday", "-")),
    tile("Last claim", ago(s.get("lastClaimAt")) if s.get("lastClaimAt") else "never"),
    tile("Frames (all time)", f"{s.get('framesTotal', 0):,}"),
    tile("Digits (all time)", f"{s.get('digitsTotal', 0)/1e6:.1f}M"),
    tile("App container", app_s, "mem " + (f"{s.get('memUsageMB','-')} MiB" if s.get('memUsageMB') is not None else "-")
         + (f", cpu {s.get('cpuPct')}%" if s.get('cpuPct') is not None else "")),
    tile("Bridge container", bridge_s, "mint path probed every 5 min by sb-health"),
    tile("Uptime 24 h", up24 if "no data" in up24 else f"{up24}%", "from sb-health probes"),
    tile("TLS cert", f"{cert_days} days left", domain),
    tile("Disk", disk),
    tile("Host RAM", mem),
])

print(f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>scratch-browser status</title>
<style>
 body {{ background:#14181d; color:#d7dde3; font:16px/1.5 system-ui, sans-serif; margin:0; padding:2rem; }}
 h1 {{ font-size:1.2rem; margin:0 0 .2rem; }}
 .banner {{ display:inline-block; padding:.15rem .7rem; border-radius:1rem; color:#fff; background:{color}; font-weight:600; letter-spacing:.05em; }}
 .grid {{ display:grid; grid-template-columns:repeat(auto-fill, minmax(230px, 1fr)); gap:.8rem; margin-top:1.4rem; }}
 .tile {{ background:#1d232a; border:1px solid #2b333c; border-radius:8px; padding:.7rem .9rem; }}
 .k {{ font-size:.75rem; text-transform:uppercase; letter-spacing:.06em; color:#8b98a5; }}
 .v {{ font-size:1.15rem; margin-top:.15rem; word-break:break-word; }}
 .sub {{ font-size:.75rem; color:#8b98a5; margin-top:.1rem; }}
 footer {{ margin-top:1.6rem; font-size:.75rem; color:#6b7681; }}
 a {{ color:#7fb2ff; }}
</style></head><body>
<h1>scratch-browser.roow.us</h1>
<span class="banner">{banner}</span>
<div class="grid">{tiles}</div>
<footer>Generated {gen} UTC &middot; aggregates in <a href="/status/history.json">history.json</a> / <a href="/status/stats.json">stats.json</a>
&middot; self-heal: sb-health restarts the app only after 3 min of sustained failure</footer>
</body></html>""")
PY
mv "$OUTDIR/index.html.tmp" "$OUTDIR/index.html"

# --- json snapshots for the page -------------------------------------------------
tail -n 1 "$ANALYTICS/stats.jsonl" 2>/dev/null > "$OUTDIR/stats.json.tmp" && \
    mv "$OUTDIR/stats.json.tmp" "$OUTDIR/stats.json"
tail -n 500 "$ANALYTICS/stats.jsonl" 2>/dev/null | jq -s . > "$OUTDIR/history.json.tmp" 2>/dev/null && \
    mv "$OUTDIR/history.json.tmp" "$OUTDIR/history.json" || rm -f "$OUTDIR/history.json.tmp"
