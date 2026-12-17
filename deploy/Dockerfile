# Scratch Browser server in a container: node + headless Chromium, nothing else.
#
# Build from the REPO ROOT (the player pages must already be built on the host, see deploy/README.md):
#   docker build -f deploy/Dockerfile -t scratch-browser .
#
# The container runs as a non-root user, launches Chromium with its own namespace sandbox
# (the server's LAUNCH_ARGS do NOT include --no-sandbox, which is what we want), and talks
# to the outside world only on port 9080 inside the compose network — Caddy fronts it.
#
# At run time it is meant to be started with a READ-ONLY root filesystem (compose: read_only: true)
# plus tmpfs on /tmp and --shm-size. Nothing in the image is written at run time: the patchright
# Chromium cache under /home/node/.cache is read-only, and Chromium's user-data-dir, cache and
# crashpad all live under $TMPDIR (/tmp). Writable paths, and why:
#   /tmp        Chromium user-data-dir, GPU/shader cache, crashpad, Playwright's temp dirs
#   /dev/shm    Chromium shared memory (podman: --shm-size=64m; a /dev/shm tmpfs breaks crun here)
# Nothing else needs to be writable — verified by a rendered session under --read-only.

# ---- deps: resolve npm packages (patchright, playwright, sharp, ws) --------------------------
FROM node:22-slim AS deps
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev

# ---- runtime --------------------------------------------------------------------------------
FROM node:22-slim

# System libraries headless Chromium needs on Debian, plus fonts so pages render recognisably.
# (Playwright's install-deps would also work, but this keeps the image to exactly what is used.)
# Fonts: liberation (Latin/Cyrillic/Greek), noto-color-emoji, noto-core (Arabic, Hebrew, Devanagari, Thai and the
# other non-CJK scripts — without it an Arabic or Hindi page renders as tofu boxes) and noto-cjk (Chinese, Japanese,
# Korean). noto-cjk is ~250 MB installed; drop that one package if you do not need CJK browsing.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      fonts-liberation fonts-noto-color-emoji fonts-noto-core fonts-noto-cjk \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 \
      libcairo2 libcups2 libdrm2 libgbm1 libnspr4 libnss3 \
      libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 \
      libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=deps /app/server/node_modules server/node_modules
COPY server/src server/src
COPY player/browser.html player/browser.html
COPY player/bench.html player/bench.html

# Reuse the uid-1000 user the node image ships (`node`) instead of useradd: a second
# uid-1000 user would collide and fail the build. docker-compose.yml runs the container
# as "1000:1000", which is this user either way.
RUN mkdir -p /home/node && chown -R node:node /home/node /app
USER node

# Patchright (the patched Playwright driver session.js uses) downloads its own Chromium build.
# Install it as the `node` user so the cache lives in /home/node/.cache and the browser runs unprivileged.
RUN cd server && npx patchright install chromium

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=9080
EXPOSE 9080

# Entry: server/src/index.js (see index.js for every env var; compose sets the important ones).
CMD ["node", "server/src/index.js"]
