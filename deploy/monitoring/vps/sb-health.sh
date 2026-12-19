#!/usr/bin/env bash
# Scratch Browser health check + self-heal (runs on the VPS as root, every minute,
# from sb-health.timer).
#
# Probes, per run:
#   (a) the app directly      http://127.0.0.1:9090/claim        -> expect 200
#   (a) the app via Caddy     https://scratch-browser.roow.us/claim -> expect 200
#   (b) every 5th run, the bridge mint PATH liveness: POST /bridge/mint with a
#       deliberately-wrong secret -> the app must answer 404 (route alive). This
#       consumes NO slot and never needs the real BRIDGE_SECRET (a valid mint would
#       occupy a claim slot for the TTL, which we refuse to do from a probe).
#
# Self-heal: on 3 consecutive APP-LEVEL failures, run
#     docker compose ... restart app
# (docker compose restart, NOT up -d: nothing is recreated, config untouched, ~8 s
# of downtime and only after 3 minutes of sustained failure). A public-only failure
# with a healthy local app means Caddy/DNS trouble — logged as an alert, never a
# restart of the app.
#
# Secrets: none here. The script never reads .env, BRIDGE_SECRET or any Scratch
# session; the mint probe intentionally sends a WRONG secret and expects 404.
#
# Test hooks (for dry-running the failure path; never set on the live timer):
#   SB_LOCAL_URL / SB_PUBLIC_URL / SB_MINT_URL  override the probed endpoints
#   SB_NO_RESTART=1                             log the would-be action instead of restarting
set -u

LOG=/var/log/sb-health.log
STATEDIR=/var/lib/sb-health
STATE=$STATEDIR/state
LAST=$STATEDIR/last.json
COMPOSE_DIR=/home/ubuntu/scratch-browser/deploy
FAIL_STREAK=3
MINT_EVERY=5

LOCAL_URL=${SB_LOCAL_URL:-http://127.0.0.1:9090/claim}
PUBLIC_URL=${SB_PUBLIC_URL:-https://scratch-browser.roow.us/claim}
MINT_URL=${SB_MINT_URL:-http://127.0.0.1:9090/bridge/mint}

mkdir -p "$STATEDIR"
touch "$STATE"
fail=0
pfail=0
mint_n=0
# shellcheck disable=SC1090
. "$STATE"

log() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') $*" >> "$LOG"; }

now=$(date +%s)

# --- probe: app directly -----------------------------------------------------
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$LOCAL_URL" 2>/dev/null)
code=${code:-000}
[ "$code" = 200 ] && local_ok=1 || local_ok=0

# --- probe: app through the public front door --------------------------------
pcode=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$PUBLIC_URL" 2>/dev/null)
pcode=${pcode:-000}
[ "$pcode" = 200 ] && public_ok=1 || public_ok=0

# --- probe: mint path liveness (every MINT_EVERY runs) -----------------------
mint_n=$((mint_n + 1))
mint_ok=""        # empty = not probed this run
if [ "$((mint_n % MINT_EVERY))" = 1 ]; then
    mcode=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 -X POST \
        -H 'x-bridge-secret: sb-health-probe-sends-no-secret' "$MINT_URL" 2>/dev/null)
    mcode=${mcode:-000}
    if [ "$mcode" = 404 ]; then mint_ok=1; else mint_ok=0; fi
    log "probe mint path: HTTP $mcode (404 expected: route alive, no slot consumed)"
fi

# --- verdict -----------------------------------------------------------------
app_fail=0
[ "$local_ok" = 0 ] && app_fail=1
if [ "$mint_ok" = 0 ]; then app_fail=1; fi

if [ "$app_fail" = 0 ]; then
    fail=0
    log "ok local=$code public=$pcode"
else
    fail=$((fail + 1))
    log "FAIL local=$code public=$pcode (streak $fail/$FAIL_STREAK)"
fi

if [ "$public_ok" = 0 ] && [ "$local_ok" = 1 ]; then
    pfail=$((pfail + 1))
    log "ALERT public check failing while the app answers locally (Caddy/DNS?) streak $pfail"
else
    pfail=0
fi

# --- self-heal ----------------------------------------------------------------
action="none"
if [ "$fail" -ge "$FAIL_STREAK" ]; then
    if [ "${SB_NO_RESTART:-0}" = 1 ]; then
        log "would RESTART app now (streak $fail) — SB_NO_RESTART is set, skipping"
        action="skipped(SB_NO_RESTART)"
        fail=0
    else
        log "RESTARTING app: 3 consecutive failed health checks — 'docker compose restart app' (no recreation)"
        if (cd "$COMPOSE_DIR" && docker compose -f "$COMPOSE_DIR/docker-compose.yml" \
                -f "$COMPOSE_DIR/docker-compose.override.yml" restart app >> "$LOG" 2>&1); then
            log "restart issued OK"
            action=restarted
        else
            log "ERROR: restart command failed"
            action=restart-failed
        fi
        fail=0
    fi
fi

printf 'fail=%d\npfail=%d\nmint_n=%d\n' "$fail" "$pfail" "$mint_n" > "$STATE"

# --- state snapshot for the dashboard -----------------------------------------
json_bool() { [ "$1" = 1 ] && echo true || echo false; }
mint_json="null"
[ -n "$mint_ok" ] && mint_json=$(json_bool "$mint_ok")
printf '{"ts":"%s","localOk":%s,"publicOk":%s,"mintPathOk":%s,"failStreak":%d,"lastAction":"%s"}\n' \
    "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" \
    "$(json_bool "$local_ok")" "$(json_bool "$public_ok")" "$mint_json" "$fail" "$action" > "$LAST"
