#!/usr/bin/env bash
# Build the Scratch project, package it as a standalone HTML player, and start the server.
#   scripts/run-local.sh            then open the printed HTML file in a browser on the SAME machine.
# Env: PORT (9080) | HOST (127.0.0.1) | CLOUD_URL (ws://127.0.0.1:$PORT, what the HTML connects to) |
#      OUT (~/scratch-browser-demo/browser.html) | START_URL | MAX_SESSIONS | ALLOW_PRIVATE=1 (dev only)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# user-space toolchain locations used on the dev machine (harmless if they do not exist)
export PATH="$HOME/.local/opt/node/bin:$HOME/.local/opt/goboscript:$PATH"
LIBS="$HOME/.local/opt/chromium-libs/usr/lib/x86_64-linux-gnu"
[ -d "$LIBS" ] && export LD_LIBRARY_PATH="$LIBS${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

PORT="${PORT:-9080}"
CLOUD_URL="${CLOUD_URL:-ws://127.0.0.1:$PORT}"
OUT="${OUT:-$HOME/scratch-browser-demo/browser.html}"
SB3="${TMPDIR:-/tmp}/scratch-browser.sb3"

echo "==> building the Scratch project"
node tools/e2e/sb3.mjs "$SB3"
echo "==> packaging a standalone player"
node tools/package/package.mjs --sb3 "$SB3" --out "$OUT" --cloud "$CLOUD_URL" --width 960 --height 720
echo
echo "    Open this file in your browser:  file://$OUT"
echo "    (it connects to $CLOUD_URL; click the green flag if it does not start by itself)"
echo
echo "==> starting the server (Ctrl+C to stop)"
export PORT
exec node server/src/index.js
