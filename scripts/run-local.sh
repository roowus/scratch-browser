#!/usr/bin/env bash
# Build the Scratch project, package it as a player page, and start the server (which also serves the page).
#   scripts/run-local.sh     then open  http://127.0.0.1:9080/   (on a remote machine: SSH tunnel, see below)
# Remote machine:  on your own computer run   ssh -L 9080:127.0.0.1:9080 <remote-host>   and open http://127.0.0.1:9080/
#
# Env:
#   PORT (9080) | HOST (127.0.0.1; 0.0.0.0 exposes it to the network) | START_URL | MAX_SESSIONS
#   ALLOW_PRIVATE=1 (dev only: the browser may reach localhost / private networks)
#   SCREENCAST (1): push-based capture; SCREENCAST_MIN_MS (33): cap an animated page at ~30 fps
#   WS_DEFLATE (1): 3.5x fewer bytes over the wire
#   AUDIO (1): the audio side channel on AUDIO_PORT (default PORT+2 — PORT+1 is the container's port in this
#     setup); the player is packaged with the Browser Audio unsandboxed extension baked in
#   OUT (~/scratch-browser-demo/browser.html): a standalone copy for file:// use on the SAME machine
#     (its cloud address is CLOUD_URL, default ws://127.0.0.1:$PORT)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# user-space toolchain locations used on the dev machine (harmless if they do not exist)
export PATH="$HOME/.local/opt/node/bin:$HOME/.local/opt/goboscript:$PATH"
LIBS="$HOME/.local/opt/chromium-libs/usr/lib/x86_64-linux-gnu"
[ -d "$LIBS" ] && export LD_LIBRARY_PATH="$LIBS${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

# Defaults for a remote user (measured, docs/capture-and-compression.md): push-based capture + compression.
export SCREENCAST="${SCREENCAST:-1}"
export SCREENCAST_MIN_MS="${SCREENCAST_MIN_MS:-33}"
export WS_DEFLATE="${WS_DEFLATE:-1}"
export AUDIO="${AUDIO:-1}"

PORT="${PORT:-9080}"
CLOUD_URL="${CLOUD_URL:-ws://127.0.0.1:$PORT}"
OUT="${OUT:-$HOME/scratch-browser-demo/browser.html}"
SB3="${TMPDIR:-/tmp}/scratch-browser.sb3"
BENCH_SB3="${TMPDIR:-/tmp}/scratch-browser-bench.sb3"

echo "==> building the Scratch project"
node tools/e2e/sb3.mjs "$SB3"

echo "==> packaging the player pages (the server serves player/browser.html at /)"
mkdir -p "$ROOT/player"
EXT_ARGS=()
[ -f "$ROOT/scratch/audio/audio-extension.js" ] && EXT_ARGS+=(--extension "$ROOT/scratch/audio/audio-extension.js")
[ -f "$ROOT/scratch/clip/clipboard-extension.js" ] && EXT_ARGS+=(--extension "$ROOT/scratch/clip/clipboard-extension.js")
node tools/package/package.mjs --sb3 "$SB3" --out "$ROOT/player/browser.html" --cloud "ws://__CLOUD_HOST__" --width 960 --height 720 "${EXT_ARGS[@]}"
echo "==> building + packaging the pen speed test (served at /bench; no cloud variables, no WebSocket)"
goboscript build -i scratch/bench -o "$BENCH_SB3"
node tools/package/package.mjs --sb3 "$BENCH_SB3" --out "$ROOT/player/bench.html" --cloud "ws://127.0.0.1:1" --width 960 --height 720 --title "Pen speed test"
echo "==> packaging a standalone copy for file:// use on this machine"
node tools/package/package.mjs --sb3 "$SB3" --out "$OUT" --cloud "$CLOUD_URL" --width 960 --height 720 "${EXT_ARGS[@]}"
echo
echo "==> starting the server (Ctrl+C to stop)"
export PORT
if [ "$AUDIO" = "1" ]; then
  export AUDIO_PORT="${AUDIO_PORT:-$((PORT + 2))}"   # PORT+1 is the containerised instance's port in this setup
  echo "    (audio side channel on port $AUDIO_PORT)"
fi
exec node server/src/index.js
