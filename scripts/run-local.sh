#!/usr/bin/env bash
# Build the Scratch project, package it as a player page, and start the server (which also serves the page).
#   scripts/run-local.sh     then open  http://127.0.0.1:9091/   (on a remote machine: SSH tunnel, see below)
#                            and  http://127.0.0.1:9091/bench  for the pen speed test (docs/bench.md; measures YOUR GPU)
# Remote machine:  on your own computer run   ssh -L 9091:127.0.0.1:9091 <remote-host>   and open http://127.0.0.1:9091/
# Env: PORT (9091) | HOST (127.0.0.1; 0.0.0.0 exposes it to the network) | START_URL | MAX_SESSIONS | ALLOW_PRIVATE=1 (dev only)
#      OUT (~/scratch-browser-demo/browser.html): a second, standalone copy for file:// use on the SAME machine
#      CLOUD_URL (ws://127.0.0.1:$PORT): the address that standalone copy connects to
#      AUDIO=0 (default; 1 = browser-audio side channel: page audio is captured and played by the
#        Browser Audio extension on its own WebSocket, port PORT+1; docs/audio-impl.md -- works only
#        in the packaged player / TurboWarp, never on scratch.mit.edu)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# user-space toolchain locations used on the dev machine (harmless if they do not exist)
export PATH="$HOME/.local/share/pi-node/current/bin:$HOME/.local/opt/node/bin:$HOME/.local/opt/goboscript:$PATH"
LIBS="$HOME/.local/opt/chromium-libs/usr/lib/x86_64-linux-gnu"
[ -d "$LIBS" ] && export LD_LIBRARY_PATH="$LIBS${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

# Defaults for a remote user (measured, docs/capture-and-compression.md): push-based screencast capture (change -> capture 121 ms ->
# 48 ms, idle CPU 6% -> 1%, capped at ~30 fps so animated pages cannot flood the link) and WebSocket compression (digit frames
# shrink ~3.5x: a 977 KB frame takes 0.6 s instead of 2.0 s at 500 KB/s). Set SCREENCAST=0 / WS_DEFLATE=0 to turn either off.
export SCREENCAST="${SCREENCAST:-1}"
export SCREENCAST_MIN_MS="${SCREENCAST_MIN_MS:-33}"
export WS_DEFLATE="${WS_DEFLATE:-1}"

PORT="${PORT:-9091}"
AUDIO="${AUDIO:-0}"
CLOUD_URL="${CLOUD_URL:-ws://127.0.0.1:$PORT}"
OUT="${OUT:-$HOME/scratch-browser-demo/browser.html}"
SB3="${TMPDIR:-/tmp}/scratch-browser.sb3"
BENCH_SB3="${TMPDIR:-/tmp}/scratch-browser-bench.sb3"
# With AUDIO=1 the player is packaged with the Browser Audio unsandboxed extension baked in
# (scratch/audio/audio-extension.js); the extension derives its WebSocket URL from the page origin
# (port + 1), which is where the server puts the audio side channel.
EXT_ARGS=()
if [ "$AUDIO" = "1" ]; then
  EXT_ARGS=(--extension "$ROOT/scratch/audio/audio-extension.js")
fi

echo "==> building the Scratch project"
node tools/e2e/sb3.mjs "$SB3"
echo "==> packaging the player page the server serves (connects back to wherever it was loaded from)"
mkdir -p "$ROOT/player"
node tools/package/package.mjs --sb3 "$SB3" --out "$ROOT/player/browser.html" --cloud "ws://__CLOUD_HOST__" --width 960 --height 720 "${EXT_ARGS[@]}"
echo "==> building + packaging the pen speed test (served at /bench; it has no cloud variables and never uses the WebSocket)"
goboscript build -i scratch/bench -o "$BENCH_SB3"
node tools/package/package.mjs --sb3 "$BENCH_SB3" --out "$ROOT/player/bench.html" --cloud "ws://127.0.0.1:1" --width 960 --height 720 --title "Pen speed test"
echo "==> packaging a standalone copy for file:// use on this machine"
node tools/package/package.mjs --sb3 "$SB3" --out "$OUT" --cloud "$CLOUD_URL" --width 960 --height 720
echo
echo "==> starting the server (Ctrl+C to stop)"
export PORT
if [ "$AUDIO" = "1" ]; then
  export AUDIO=1
  export AUDIO_PORT="${AUDIO_PORT:-$((PORT + 1))}"
  echo "    (audio side channel on port $AUDIO_PORT)"
fi
exec node server/src/index.js
