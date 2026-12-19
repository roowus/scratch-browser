// One isolated Playwright Chromium page per Scratch session.
//
// Security model (see policy.js for the caveats about DNS rebinding):
//  * a fresh `browser.newContext()` per session: no cookies / storage shared between users, nothing persisted;
//  * EVERY request the context makes (top-level navigations, images, scripts, iframes, XHR/fetch) goes through a
//    `route` handler that re-runs `checkUrl`; WebSockets go through `routeWebSocket`;
//  * Playwright does NOT re-run route handlers for redirect hops (verified: a 302 from an allowed host to 127.0.0.1 is
//    followed silently). So all Chromium traffic is additionally forced through a per-session local filtering proxy
//    (FilteringProxy below) that checks the destination host of every HTTP request and CONNECT tunnel, including
//    every redirect hop, workers and cross-origin iframes, and PINS the connection to the address it checked
//    (this closes the DNS-rebinding window for browser traffic);
//  * downloads, permissions, dialogs and service workers are denied; WebRTC is restricted at launch. Popups never open a second page: the main page follows them (see #onPopup).
//
// Browser fidelity (see stealth.js): unless STEALTH=0, the driver is `patchright` (a drop-in Playwright build without the
// automation tells: no `Runtime.enable`, no `--enable-automation`, `navigator.webdriver` false) and every session gets one
// coherent, ordinary-Chrome identity (UA + client hints + languages + timezone + screen + WebGL strings).

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { chromium as stockChromium } from 'playwright';
import { chromium as patchedChromium } from 'patchright';
import sharp from 'sharp';
import { viaValue } from './abuse.js';
import { checkUrl, normaliseInput, cachedResolver, defaultResolve } from './policy.js';
import { stealthEnabled, buildProfile, initScript, needsInitScript, identityArgs, looksHeadless } from './stealth.js';
import { computeView, sceneToCss, scrollSceneToCss } from './view.js';

export const LIMITS = {
  minW: 160,
  maxW: 1920,
  minH: 120,
  maxH: 1080,
  navigationTimeoutMs: 15_000,
  maxTypeLength: 2000,
  maxWheel: 5000,
  maxStatusLength: 200,
};

/**
 * Per-page JS heap budget, in MB: env HEAP_MB, default 1536, 0 = no limit (not recommended). Media pages grow big:
 * YouTube's polymer + player + ads heap passes 768 MB well within a long watch (the old default), and a page that
 * hits Chromium's own cap dies with exactly the "something went wrong"-class errors we were chasing. Two limits are
 * derived from ONE number so the memory math stays honest:
 *   * the V8 old-space cap (--max-old-space-size) = 1.25 x HEAP_MB -- the HARD ceiling (the renderer aborts there);
 *   * the heap watchdog (maxHeapBytes below) closes the session GRACEFULLY at HEAP_MB, so the project reconnects to a
 *     fresh session instead of the page crashing under it.
 * Per-session memory math (why 1536): a maxed-out session costs ~1.25 x HEAP_MB of JS heap plus ~0.5-0.7 GB of
 * non-JS renderer memory (DOM, video decode buffers, compositor). On a 6 GB container that is
 * MAX_SESSIONS x (1.25 x HEAP_MB + ~0.7 GB): 2-3 sessions at the 1536 default, or set HEAP_MB=1024 for 4.
 */
export function heapMb() {
  const v = Number(process.env.HEAP_MB);
  if (!Number.isFinite(v) || v < 0) return 1536;
  return Math.round(v);
}

/** The V8 old-space cap derived from a heap budget (see heapMb): 1.25x, so the graceful watchdog wins the race. */
export const v8CapMb = (mb) => (mb > 0 ? Math.round(mb * 1.25) : 0);

/** Thrown by a capture that raced with a view change (resolution / zoom); callers simply look again. */
export class StaleCapture extends Error {}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const toInt = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : fallback);

/** Width and height from a PNG's IHDR chunk (no decoding), or null. */
function pngSize(png) {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(12) !== 0x49484452) return null;
  return { W: png.readUInt32BE(16), H: png.readUInt32BE(20) };
}

/**
 * Width and height from a JPEG's first SOF marker (no decoding), or null. Scans the segment markers
 * (each FFxx with a 2-byte big-endian length) until a Start-Of-Frame (C0..CF, except C4 DHT / C8 JPG / CC DAC),
 * whose payload is precision(1) height(2) width(2). Used to size-check screencast frames when the wire format
 * is JPEG (video mode) without a full decode.
 */
function jpegSize(buf) {
  if (buf.length < 4 || buf.readUInt16BE(0) !== 0xffd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2; // standalone markers carry no length
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2) return null;
    const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (sof) {
      if (i + 9 > buf.length) return null;
      return { H: buf.readUInt16BE(i + 5), W: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

/** Width and height of a PNG or JPEG buffer without a full decode, or null. */
function imageSize(buf) {
  return pngSize(buf) ?? jpegSize(buf);
}

/** PNG or JPEG -> {W, H, rgb} (RGB, 3 bytes per pixel). */
async function decodeImage(png) {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 3) throw new Error(`unexpected channel count ${info.channels}`);
  return { W: info.width, H: info.height, rgb: new Uint8Array(data.buffer, data.byteOffset, data.length) };
}

// ---------------------------------------------------------------------------------------------
// Shared browser
// ---------------------------------------------------------------------------------------------

export const LAUNCH_ARGS = [
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-extensions',
  '--mute-audio',
  '--no-first-run',
  '--no-default-browser-check',
  // Keep WebRTC from opening UDP sockets towards arbitrary addresses (route() cannot see those).
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  // Cap the JS heap per renderer (MB), derived from HEAP_MB (heapMb above); the watchdog closes gracefully below it.
  ...(v8CapMb(heapMb()) > 0 ? [`--js-flags=--max-old-space-size=${v8CapMb(heapMb())}`] : []),
];

// `--disable-extensions` is itself something pages can notice and an ordinary Chrome does not pass.
const STEALTH_LAUNCH_ARGS = LAUNCH_ARGS.filter((a) => a !== '--disable-extensions');

/**
 * Chromium needs a (dummy) global proxy before it accepts per-context proxies. Each session then points its context at
 * its own FilteringProxy. Browsers passed in through the `browser` option must be launched with these options
 * (`launchBrowser()` does that, and picks the right driver).
 */
export const LAUNCH_OPTIONS = {
  headless: true,
  args: stealthEnabled() ? STEALTH_LAUNCH_ARGS : LAUNCH_ARGS,
  proxy: { server: 'http://per-context' },
};

let warnedShell = false;
/** Browsers launchBrowser() had to start as the old headless shell (their client hints still say "HeadlessChrome"). */
const headlessShells = new WeakSet();
export const isHeadlessShell = (browser) => headlessShells.has(browser);

/** Major version of the Chromium that patchright downloads (read from its browsers.json), or null. */
function bundledChromiumMajor() {
  try {
    const dir = path.dirname(createRequire(import.meta.url).resolve('patchright-core'));
    const list = JSON.parse(readFileSync(path.join(dir, 'browsers.json'), 'utf8')).browsers;
    return Number(String(list.find((b) => b.name === 'chromium').browserVersion).split('.')[0]) || null;
  } catch {
    return null;
  }
}

/**
 * Launch a Chromium with LAUNCH_OPTIONS. With stealth on:
 *  * the full Chromium in "new headless" mode is preferred (the same code as desktop Chrome: real plugins, `window.chrome`,
 *    no "HeadlessChrome" client-hint brand, ...); if that build cannot start here (missing system libraries) the old
 *    headless shell is used and BrowserSession patches the gaps. BROWSER_CHANNEL=chrome uses an installed Google Chrome.
 *  * the identity (UA, languages) is set with browser-wide switches, which needs the browser's major version; that is
 *    read from patchright's browsers.json, and the browser is restarted once if the real version turns out different.
 */
export async function launchBrowser(options = LAUNCH_OPTIONS) {
  if (!stealthEnabled()) return stockChromium.launch(options);
  const channel = process.env.BROWSER_CHANNEL || 'chromium';
  const start = async (opts, major) => {
    const args = major ? [...opts.args, ...identityArgs(buildProfile({ browserVersion: `${major}.0.0.0` }))] : opts.args;
    const b = await patchedChromium.launch({ ...opts, args });
    const real = Number(b.version().split('.')[0]);
    if (major === real) return b;
    await b.close();
    return start(opts, real);
  };
  try {
    return await start({ ...options, channel }, bundledChromiumMajor());
  } catch (err) {
    if (!warnedShell) {
      warnedShell = true;
      console.warn(`[session] could not start channel "${channel}" (${String(err.message).split('\n')[0]}); using the headless shell, which looks less like a normal Chrome`);
    }
    const b = await start(options, bundledChromiumMajor());
    headlessShells.add(b);
    return b;
  }
}

let browserPromise = null;

/** The one shared Chromium. Launched lazily; relaunched if it died. */
export function getBrowser() {
  if (!browserPromise) {
    const p = launchBrowser().then((b) => {
      b.on('disconnected', () => {
        if (browserPromise === p) browserPromise = null;
      });
      return b;
    });
    browserPromise = p;
    p.catch(() => {
      if (browserPromise === p) browserPromise = null;
    });
  }
  return browserPromise;
}

export async function closeBrowser() {
  const p = browserPromise;
  browserPromise = null;
  if (!p) return;
  try {
    await (await p).close();
  } catch {
    /* already gone */
  }
}

// ---------------------------------------------------------------------------------------------
// Filtering forward proxy
// ---------------------------------------------------------------------------------------------

const HOP_BY_HOP = new Set(['connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const bareHost = (h) => h.replace(/^\[|\]$/g, '');

/** Split "host:port" / "[v6]:port" as found in CONNECT requests. */
export function parseHostPort(s, defaultPort) {
  const m = /^(\[[0-9a-fA-F:.]+\]|[^:\[\]\s/@\\?#]+)(?::(\d{1,5}))?$/.exec(s ?? '');
  if (!m) return null;
  const port = m[2] === undefined ? defaultPort : Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: m[1], port };
}

/**
 * A minimal HTTP/CONNECT forward proxy that only forwards to hosts accepted by `check(hostname)`, connecting to the
 * address that was checked (so a second DNS answer cannot redirect the connection). It never follows redirects: each
 * hop arrives as a new request and is checked again. Bound to 127.0.0.1 on an ephemeral port.
 */
export class FilteringProxy {
  #server;
  #sockets = new Set();
  #check;
  #dial;
  #mark;
  port = 0;
  /** Diagnostics: how many CONNECTs were refused, and the last ones with host and reason (status line / ops). */
  refusedCount = 0;
  refused = []; // [{host, port, reason, at}] last 20, oldest first

  /**
   * @param check async (hostname, {fresh}?) => {ok, addresses?, hostname?, reason?}; `fresh` asks for a resolve that
   *   bypasses the TTL cache (the one retry a transient DNS failure gets)
   * @param onBlocked ({url, reason}) => void
   * @param dial (TESTS ONLY) (address, port) => [address, port] to actually connect to
   */
  constructor({ check, onBlocked = () => {}, dial = null, mark = null, maxConnections = 128, socketTimeoutMs = 60_000 }) {
    this.#check = check;
    this.#dial = dial;
    // Egress marking (abuse.js): {via, session} adds these two headers to every forwarded plain-HTTP
    // request. (CONNECT tunnels are opaque byte pipes: the encrypted requests inside are marked by
    // the route handler in BrowserSession instead.)
    this.#mark = mark;
    this.onBlocked = onBlocked;
    this.maxConnections = maxConnections;
    this.socketTimeoutMs = socketTimeoutMs;
    this.#server = http.createServer((req, res) => this.#onRequest(req, res).catch(() => res.destroy()));
    this.#server.on('connect', (req, socket, head) => this.#onConnect(req, socket, head).catch(() => socket.destroy()));
    this.#server.on('upgrade', (req, socket) => socket.destroy()); // plain ws:// upgrades are not supported
    this.#server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
      socket.on('error', () => {});
    });
    this.#server.requestTimeout = 0;
    this.#server.headersTimeout = 30_000;
  }

  async listen() {
    await new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(0, '127.0.0.1', resolve);
    });
    this.port = this.#server.address().port;
    return this.port;
  }

  async close() {
    for (const s of this.#sockets) s.destroy();
    await new Promise((r) => this.#server.close(r));
  }

  async #target(host, shownUrl) {
    let r = await this.#check(bareHost(host));
    // A failed DNS LOOKUP is often transient (a rate-limited resolver, a slow CDN nameserver) and users see it as
    // "the proxy couldn't establish a secure connection" on exactly the sites that load dozens of hosts. Retry once
    // with a fresh resolve (the TTL cache bypassed). A policy BLOCK is a decision, never a mistake: no retry, no
    // second resolve.
    if (!r.ok && r.reason === 'could not resolve host') {
      r = await this.#check(bareHost(host), { fresh: true });
    }
    if (!r.ok) {
      this.onBlocked({ url: shownUrl, reason: r.reason });
      this.refusedCount++;
      this.refused.push({ host: bareHost(host), reason: r.reason, at: Date.now() });
      if (this.refused.length > 20) this.refused.shift();
    }
    return r;
  }

  /** Open a TCP connection to the first reachable checked address (or to the host name when none were resolved). */
  async #connect(r, host, port) {
    const candidates = (r.addresses?.length ? r.addresses : [bareHost(host)]).slice(0, 4);
    let lastErr;
    for (const addr of candidates) {
      const [h, p] = this.#dial ? this.#dial(addr, port) : [addr, port];
      try {
        return await new Promise((resolve, reject) => {
          const sock = net.connect({ host: h, port: p });
          sock.setTimeout(20_000, () => sock.destroy(new Error('connect timeout'))); // was 15s: far CDN hosts on game sites ran close to it
          sock.once('error', reject);
          sock.once('connect', () => {
            sock.removeListener('error', reject);
            sock.setTimeout(0);
            resolve(sock);
          });
        });
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr ?? new Error('no address');
  }

  async #onRequest(req, res) {
    let u;
    try {
      u = new URL(req.url);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (u.protocol !== 'http:' || this.#sockets.size > this.maxConnections) {
      res.writeHead(u.protocol === 'http:' ? 503 : 400).end();
      return;
    }
    const r = await this.#target(u.hostname, u.href);
    if (!r.ok) {
      req.socket.destroy(); // a network error (not a 403 page) so the browser reports the navigation as failed
      return;
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k)) headers[k] = v;
    headers.host = u.host;
    headers.connection = 'close';
    if (this.#mark) {
      headers.via = this.#mark.via; // overwrite, never duplicate: the route layer may already have set the same value
      headers['x-scratch-browser-session'] = this.#mark.session;
    }
    let socket;
    try {
      socket = await this.#connect(r, u.hostname, Number(u.port || 80));
    } catch {
      res.writeHead(502).end();
      return;
    }
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => socket; // use the already-connected, address-pinned socket
    const up = http.request({ method: req.method, path: u.pathname + u.search, headers, agent });
    up.setTimeout(this.socketTimeoutMs, () => up.destroy());
    up.on('response', (ures) => {
      try {
        const out = {};
        for (const [k, v] of Object.entries(ures.headers)) if (!HOP_BY_HOP.has(k)) out[k] = v;
        // llhttp accepts some invalid status lines (e.g. "HTTP/1.1 000"); ServerResponse.writeHead() throws on them.
        // An upstream server must never be able to throw out of this callback and kill the process.
        if (!Number.isInteger(ures.statusCode) || ures.statusCode < 100 || ures.statusCode > 999) {
          throw new Error(`invalid upstream status ${ures.statusCode}`);
        }
        out.connection = 'close';
        res.writeHead(ures.statusCode, out);
        ures.pipe(res);
        ures.on('error', () => res.destroy());
      } catch {
        ures.destroy();
        if (!res.headersSent) {
          try {
            res.writeHead(502, { 'content-type': 'text/plain' }).end('bad gateway\n');
          } catch {
            res.destroy();
          }
        } else {
          res.destroy();
        }
      }
    });
    up.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    res.on('close', () => up.destroy());
    req.pipe(up);
  }

  async #onConnect(req, clientSocket, head) {
    const hp = parseHostPort(req.url, 443);
    if (!hp || this.#sockets.size > this.maxConnections) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const r = await this.#target(hp.host, `${hp.host}:${hp.port}`);
    if (!r.ok) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    let upstream;
    try {
      upstream = await this.#connect(r, hp.host, hp.port);
    } catch {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      return;
    }
    this.#sockets.add(upstream);
    const drop = () => {
      this.#sockets.delete(upstream);
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.on('error', drop);
    upstream.on('close', drop);
    clientSocket.on('close', drop);
    clientSocket.setTimeout(this.socketTimeoutMs * 2, drop);
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head?.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  }
}

// ---------------------------------------------------------------------------------------------
// Scratch key names -> Playwright keys
// ---------------------------------------------------------------------------------------------

const KEY_MAP = {
  enter: 'Enter',
  return: 'Enter',
  backspace: 'Backspace',
  delete: 'Delete',
  tab: 'Tab',
  escape: 'Escape',
  esc: 'Escape',
  space: 'Space',
  'up arrow': 'ArrowUp',
  'down arrow': 'ArrowDown',
  'left arrow': 'ArrowLeft',
  'right arrow': 'ArrowRight',
  home: 'Home',
  end: 'End',
  'page up': 'PageUp',
  'page down': 'PageDown',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  insert: 'Insert',
  // v1.3 key holding: the project tracks Shift as a game key (kd shift / ku shift)
  shift: 'Shift',
};
for (let i = 1; i <= 12; i++) KEY_MAP[`f${i}`] = `F${i}`;

/** Map a Scratch key name to a Playwright key, or null if we do not know it. */
export function mapKey(name) {
  if (typeof name !== 'string') return null;
  const lower = name.toLowerCase();
  if (Object.hasOwn(KEY_MAP, lower)) return KEY_MAP[lower];
  if (/^[a-z0-9]$/.test(lower)) return lower;
  // any other single printable character (",", "-", ... ) is passed through
  if ([...name].length === 1 && name >= ' ' && name !== '\x7f') return name;
  return null;
}

// ---------------------------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------------------------

// Counts DOM mutations cheaply so the poller can tell "probably changed" without taking a screenshot.
const MUTATION_COUNTER_SCRIPT = `(() => {
  // The text caret: a blinking caret counts as a page change twice a second and would keep the stream busy forever, so it is
  // hidden by default — but a text box with no visible cursor feels broken. Rule: show it while the user is typing or clicking,
  // hide it again after a moment of quiet. The class toggle is driven by real input events; the stylesheet is adopted (not
  // injected as a <style>), so a page's CSP cannot block it.
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('*{caret-color:transparent!important} html.sb-caret *{caret-color:auto!important}');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    let caretTimer = 0;
    const showCaret = () => {
      document.documentElement.classList.add('sb-caret');
      clearTimeout(caretTimer);
      caretTimer = setTimeout(() => document.documentElement.classList.remove('sb-caret'), 1500);
    };
    for (const ev of ['keydown', 'keypress', 'input', 'mousedown', 'pointerdown']) {
      window.addEventListener(ev, showCaret, { capture: true, passive: true });
    }
    // A programmatic focus (a click that lands in an input) should show it too.
    document.addEventListener('focusin', showCaret, true);
  } catch {}
  try {
    window.__sbm = 0;
    new MutationObserver(() => { window.__sbm++; })
      .observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  } catch {}
})();`;

/**
 * Events: 'dirty' (page probably changed, take a screenshot), 'status' (status text changed),
 *         'close' (reason: string; the session is unusable afterwards).
 *
 * Options:
 *  browser            use this Playwright Browser instead of the shared one (tests)
 *  resolve            injectable DNS resolver for the policy (tests)
 *  allowPrivateNetworks  TESTS ONLY. Disables the loopback/private-range checks. Default false.
 *  navigationTimeoutMs  default 15000
 *  idleTimeoutMs      close after this long without any method call (0 = never, default 10 min)
 *  maxLifetimeMs      close after this long in total (0 = never, default 1 h)
 *  maxHeapBytes       close if the page JS heap exceeds this (0 = never; default HEAP_MB MB = 1536 MiB, see heapMb)
 *  pollMs             poll interval for page changes (0 = off, default 50; was 250, which capped small updates at ~4 per second)
 *  pollAlways         emit 'dirty' on every poll even if no DOM mutation was seen (canvas/video/animations)
 *  screencast         push-based capture (default: env SCREENCAST=1, else off). Chromium streams every lossless PNG frame it composites
 *                     (Page.startScreencast); the session keeps the latest one, emits 'dirty' when a NEW picture differs from the previous one,
 *                     and screenshot() / latestFrame() return it with no capture round trip and no polling. See docs/capture-and-compression.md.
 *  screencastMinFrameMs  never take frames more often than this (default 0). A frame is acked late and Chromium sends the next one only after the
 *                     ack, so an animation that never stops costs at most 1000/this PNG encodes per second instead of ~60
 *  screencastWaitMs   screenshot() waits this long for a frame of the right size (after a resize / restart) before it falls back to
 *                     captureScreenshot and restarts the screencast (default 3000)
 *  screencastWatchdogMs  every this many ms, if the DOM changed but no frame arrived, verify with a real capture and restart the screencast
 *                     when it missed a change (default 2000, 0 = off)
 *  mouseHoldMs        release a mouse button held this long without any mouse event (default 5000)
 *  popupGestureMs     a popup (target=_blank, window.open) is followed only within this long of a button press / key (default 5000)
 *  popupCooldownMs    after following one popup, further popups are closed for this long (default 1000)
 *  viewSettleMs       longest wait for the page to report a new view (default 2000)
 *  debounceMs         coalesce 'dirty' events (default 40)
 *  userAgent          override the user agent string
 *  stealth            ordinary-Chrome identity (default: on unless env STEALTH=0, see stealth.js)
 *  timezoneId         override env BROWSER_TIMEZONE (default: the server's timezone). The locale is BROWSER_LOCALE (default en-US).
 *  noCdpShot          TESTS ONLY. Never use Page.captureScreenshot: every capture takes the page.screenshot fallback
 *  dropFrames         TESTS ONLY. () => boolean; screencast frames are discarded while it returns true (simulates a stalled stream)
 *  dial               TESTS ONLY. (address, port) => [address, port]; lets the proxy connect somewhere else than the checked address
 *  sessionId          when set, egress marking is on: every outbound page request carries Via: ScratchBrowser/1.5 (... report abuse
 *                     to <contact>) and X-Scratch-Browser-Session: <sessionId> (abuse.js, docs/hosting.md)
 *  abuseContact       the contact named in the Via header (default: env ABUSE_CONTACT, or "the operator of this service")
 *  user               the visitor's self-reported TurboWarp username (handshake), used by the audit log only
 *  ip                 the visitor's IP (the ws connection's socket address, cloud.js remoteIp), for the audit log only
 *  audit              OPT-IN abuse audit log writer (abuse.js createAbuseLog, env ABUSE_LOG): one line per page request that
 *                     passed policy plus one "nav" line per completed navigation (title known, session.js #logNav). null
 *                     (the default) = nothing is logged.
 *  captureFormat      'png' (default) or 'jpeg': the wire format of BOTH the screencast (Page.startScreencast) and the
 *                     captureScreenshot path. JPEG is the video-mode capture (docs/video-mode.md): it is CHEAPER than PNG on
 *                     heavy content and its grain is removed by the LiveSession's posterise transform before diffing. screenshot()
 *                     still returns {W, H, rgb} (a JPEG frame is decoded through the same sharp path).
 *  jpegQuality        JPEG quality when captureFormat is 'jpeg' (default 70).
 */
export class BrowserSession extends EventEmitter {
  #opts;
  #context = null;
  #page = null;
  #closed = false;
  #navigating = false;
  #title = '';
  #loading = null; // url while loading
  #requestedUrl = '';
  #navUrl = ''; // url of the most recent committed navigation (the url a nav line's title belongs to)
  #lastNav = null; // {url, title} of the last logged nav line (dedupes re-reads of an unchanged page)
  #lastStatus = '';
  #dirtyTimer = null;
  #pollTimer = null;
  #idleTimer = null;
  #lifeTimer = null;
  #heapTimer = null;
  #lastMutations = -1;
  #lastScroll = '';
  #cdp = null;
  #proxy = null;
  #browser = null;
  #onDisconnected = () => this.close('browser disconnected');
  #resolve;
  // screencast state: #sc is the CDP session while a screencast is running, null otherwise.
  #sc = null;
  #scStarting = null;
  #scBroken = false; // the screencast could not be (re)started: capture and detection fall back to screenshots and polling
  #scWatchdog = null;
  #frameNo = 0; // frames of the right size accepted so far (never reset)
  #latest = null; // {no, png, W, H, rgb: Promise|null}
  #waiters = new Set();
  #wdFrameNo = -1;
  #wdSig = '';
  #lastAckAt = 0;
  #ackTimers = new Set();
  // view model (docs/view-model.md, docs/view-integration.md): scene size + base + zoom -> layout / deviceScaleFactor
  #view = null; // the newest requested view (clicks and screenshots map with it at once)
  #viewGen = 0; // bumped synchronously by every setView(): a capture is only accepted when it did not change meanwhile
  #base = null; // {W,H} of Full mode: the scene size of the last hello
  #zoom = 1; // requested zoom factor
  #screen = null; // {W,H} of window.screen (the override must carry it)
  #viewTarget = null; // view waiting to be applied by the running apply loop
  #viewApplied = null; // view the page is known to be in
  #viewRunning = null; // promise of the apply loop
  #scRunning = false; // Page.startScreencast is active on #sc
  // mouse state
  #held = null; // {x,y,count} (scene px of the last position) while the left button is down
  #lastDown = { t: 0, x: 0, y: 0, count: 0 };
  #holdTimer = null;
  #mouseChain = Promise.resolve();
  #lastCss = null; // CSS px position the pointer is known to be at (reset by every view change)
  #heldKeys = new Set(); // Playwright key names currently held down (kd without its ku yet)
  // Egress marking (abuse.js): non-null = add the Via / X-Scratch-Browser-Session headers to every
  // outbound page request (route handler below for ALL requests, FilteringProxy for plain HTTP hops).
  #mark = null;
  // loading progress (Playwright request events, no CDP Network domain)
  #loadTotal = 0;
  #loadDone = 0;
  #loadPct = 0;
  #loadTimer = null;
  /** Counters for diagnostics and tests. */
  scStats = { frames: 0, dirty: 0, same: 0, stale: 0, fallbacks: 0, restarts: 0, missed: 0 };
  /** Most recent request blocked by policy: {url, reason} (diagnostics and tests). */
  lastBlocked = null;
  blockedCount = 0;

  /** Proxy CONNECT diagnostics for the status line / ops: refusal count and the last refusals with host and reason. */
  proxyDiagnostics() {
    return { refusedCount: this.#proxy?.refusedCount ?? 0, refused: this.#proxy ? [...this.#proxy.refused] : [] };
  }

  constructor(opts = {}) {
    super();
    this.#opts = {
      browser: null,
      resolve: defaultResolve,
      allowPrivateNetworks: false,
      navigationTimeoutMs: LIMITS.navigationTimeoutMs,
      idleTimeoutMs: 10 * 60_000,
      maxLifetimeMs: 60 * 60_000,
      maxHeapBytes: heapMb() * 1024 * 1024,
      pollMs: 50,
      pollAlways: false,
      screencast: process.env.SCREENCAST === '1',
      screencastMinFrameMs: 0,
      screencastWaitMs: 3000,
      screencastWatchdogMs: 2000,
      captureFormat: 'png',
      jpegQuality: 70,
      debounceMs: 40,
      mouseHoldMs: 5000,
      popupGestureMs: 5000,
      popupCooldownMs: 1000,
      viewSettleMs: 2000,
      userAgent: null,
      stealth: stealthEnabled(),
      timezoneId: undefined,
      dial: null,
      dropFrames: null,
      // Abuse attribution (docs/hosting.md "Abuse attribution and response"): sessionId turns on egress
      // marking (Via + X-Scratch-Browser-Session on every outbound request); abuseContact names where a
      // victim reports abuse (default: env ABUSE_CONTACT, abuse.js). user + audit are the opt-in log.
      sessionId: '',
      abuseContact: null,
      user: '',
      audit: null,
      ...opts,
    };
    this.#resolve = cachedResolver(this.#opts.resolve);
    this.#mark = this.#opts.sessionId
      ? { via: viaValue(this.#opts.abuseContact ?? undefined), session: String(this.#opts.sessionId) }
      : null;
    this.W = 0;
    this.H = 0;
  }

  /** The Playwright page (exposed for tests and diagnostics). */
  get page() {
    return this.#page;
  }

  get closed() {
    return this.#closed;
  }

  static clampSize(W, H) {
    return {
      W: clamp(toInt(W, 800), LIMITS.minW, LIMITS.maxW),
      H: clamp(toInt(H, 600), LIMITS.minH, LIMITS.maxH),
    };
  }

  async start({ W = 800, H = 600 } = {}) {
    if (this.#closed) throw new Error('session closed');
    if (this.#page) return this.resize(W, H);
    const size = BrowserSession.clampSize(W, H);
    this.W = size.W;
    this.H = size.H;
    try {
      const browser = this.#opts.browser ?? (await getBrowser());
      // Identity: with stealth, one coherent ordinary-Chrome profile (see stealth.js); without, the previous behaviour.
      const profile = this.#opts.stealth ? buildProfile({ browserVersion: browser.version(), timezoneId: this.#opts.timezoneId }) : null;
      const identity = profile
        ? { timezoneId: profile.timezoneId, screen: profile.screen }
        : { locale: 'en-US', userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version().split('.')[0]}.0.0.0 Safari/537.36 ScratchBrowser/1.0` };
      // With stealth the UA and languages come from browser-wide switches (see launchBrowser); setting them per context
      // would make Playwright re-send its own, incomplete client-hint override that workers and iframes would then see.
      if (this.#opts.userAgent) identity.userAgent = this.#opts.userAgent;
      this.#proxy = new FilteringProxy({
        check: (host, { fresh = false } = {}) => this.#check(`http://${host.includes(':') ? `[${host}]` : host}/`, fresh),
        onBlocked: (b) => {
          this.lastBlocked = b;
          this.blockedCount++;
        },
        dial: this.#opts.dial,
        mark: this.#mark,
      });
      await this.#proxy.listen();
      this.#context = await browser.newContext({
        proxy: { server: `http://127.0.0.1:${this.#proxy.port}`, bypass: '<-loopback>' },
        viewport: { width: this.W, height: this.H },
        deviceScaleFactor: 1,
        ...identity,
        acceptDownloads: false,
        serviceWorkers: 'block',
        permissions: [],
        ignoreHTTPSErrors: false,
        javaScriptEnabled: true,
        bypassCSP: false,
        offline: false,
      });
      this.#context.setDefaultTimeout(this.#opts.navigationTimeoutMs);
      await this.#context.addInitScript(MUTATION_COUNTER_SCRIPT);
      await this.#context.route('**/*', (route) => this.#onRoute(route));
      await this.#context.routeWebSocket(/.*/, (ws) => this.#onWebSocket(ws));
      // Popups / extra tabs are not supported: close anything that is not our page.
      this.#context.on('page', (p) => {
        if (this.#page && p !== this.#page) this.#onPopup(p);
      });
      this.#page = await this.#context.newPage();
      if (profile) await this.#repairIdentity(this.#page, profile, browser);
      this.#hookPage(this.#page);
      this.#browser = browser;
      browser.on('disconnected', this.#onDisconnected);
      // The first view: identity (scene = base = the window). Applying it now puts the identity's screen into the override, so that
      // later switches never fall back to window.screen = 800x600, and makes #cdp the one authority over the emulation.
      this.#screen = profile
        ? { W: profile.screen.width, H: profile.screen.height }
        : await this.#page.evaluate(() => ({ W: screen.width, H: screen.height })).catch(() => null);
      this.#base = { W: this.W, H: this.H };
      this.#zoom = 1;
      this.#view = computeView({ scene: this.#base, base: this.#base, zoom: 1, screen: this.#screen });
      this.#viewApplied = this.#view;
      await this.#sendOverride(await this.#cdpSession(false), this.#view);
      if (this.#opts.screencast) await this.#startScreencast().catch(() => {});
      this.#armTimers();
      this.#status('');
    } catch (err) {
      await this.close('start failed');
      throw err;
    }
    this.#markDirty();
  }

  /**
   * Normally the browser-wide switches already give every page the right identity and nothing is injected. If the
   * browser still says "headless" (it was started without them, or it is the old headless shell whose client hints say
   * "HeadlessChrome") fall back to a CDP override of this page (right for the page and its same-process frames, not
   * for workers) plus an init script that fills in what the old build lacks. Only needed when something is wrong.
   */
  async #repairIdentity(page, profile, browser) {
    // (navigator.userAgentData does not exist on about:blank, so the client hints cannot be inspected here.)
    const userAgent = await page.evaluate(() => navigator.userAgent);
    const shell = headlessShells.has(browser) || looksHeadless({ userAgent });
    if (shell) {
      const cdp = await this.#cdpSession();
      await cdp.send('Emulation.setUserAgentOverride', {
        userAgent: this.#opts.userAgent ?? profile.userAgent,
        acceptLanguage: profile.acceptLanguage,
        platform: profile.platform,
        userAgentMetadata: profile.uaMetadata,
      });
    }
    if (needsInitScript(profile, { shell })) await this.#context.addInitScript(initScript(profile, { shell }));
  }

  // -------------------------------------------------------------------------------------------
  // Policy enforcement
  // -------------------------------------------------------------------------------------------

  async #check(url, fresh = false) {
    // fresh = the ONE retry a transient DNS failure gets: the TTL cache bypassed, the raw resolver asked again
    return checkUrl(url, { resolve: fresh ? (this.#opts.resolve ?? defaultResolve) : this.#resolve, allowPrivate: this.#opts.allowPrivateNetworks });
  }

  /** #check with the one retry a transient DNS failure gets (used by every per-request path: route, websocket, proxy). */
  async #checkRetry(url) {
    let r = await this.#check(url);
    if (!r.ok && r.reason === 'could not resolve host') r = await this.#check(url, true);
    return r;
  }

  async #onRoute(route) {
    const url = route.request().url();
    try {
      // Requests that never touch the network.
      if (/^(data|blob):/i.test(url) || url === 'about:blank') return await route.continue();
      const r = await this.#checkRetry(url);
      if (!r.ok) {
        this.lastBlocked = { url, reason: r.reason };
        this.blockedCount++;
        return await route.abort('blockedbyclient');
      }
      // Abuse audit (opt-in ABUSE_LOG, abuse.js): exactly one line per request that was actually sent
      // out — no cookies, no bodies; blocked requests never reached a victim and are not logged.
      if (this.#opts.audit) {
        try {
          this.#opts.audit.request({
            sessionId: this.#opts.sessionId,
            user: this.#opts.user,
            host: new URL(url).hostname,
            method: route.request().method(),
            url,
            via: this.#mark !== null,
            ip: this.#opts.ip,
          });
        } catch {
          /* logging must never break the request */
        }
      }
      // Egress marking on EVERY request (this is the route that runs for top-level navigations,
      // subresources, workers and iframes — http AND https; the FilteringProxy additionally marks the
      // plain-HTTP hops this handler is not re-run for, i.e. redirect hops). Interception itself is
      // already paid for by the policy check above; only the header merge is new, and only when a
      // session id is known. The user-agent is deliberately not touched (ordinary Chromium identity).
      const headers = this.#mark
        ? { ...route.request().headers(), via: this.#mark.via, 'x-scratch-browser-session': this.#mark.session }
        : undefined;
      await route.continue(headers ? { headers } : undefined);
    } catch {
      // page closed or request already handled; make sure nothing slips through
      route.abort('blockedbyclient').catch(() => {});
    }
  }

  async #onWebSocket(ws) {
    try {
      const u = new URL(ws.url());
      const httpUrl = (u.protocol === 'wss:' ? 'https:' : 'http:') + u.href.slice(u.protocol.length);
      const r = await this.#checkRetry(httpUrl);
      if (!r.ok) {
        this.lastBlocked = { url: ws.url(), reason: r.reason };
        this.blockedCount++;
        await ws.close({ code: 1008, reason: 'blocked' });
        return;
      }
      ws.connectToServer();
    } catch {
      ws.close({ code: 1008, reason: 'blocked' }).catch(() => {});
    }
  }

  // -------------------------------------------------------------------------------------------
  // Page wiring, dirty tracking, timers
  // -------------------------------------------------------------------------------------------

  #hookPage(page) {
    page.on('dialog', (d) => d.dismiss().catch(() => {}));
    page.on('crash', () => this.close('page crashed'));
    page.on('download', (d) => d.cancel().catch(() => {}));
    // Navigations started by the page itself (a clicked link, location.href) are "loading" too; progress counts requests.
    page.on('request', (r) => {
      if (this.#closed) return;
      if (!this.#loading && r.isNavigationRequest() && r.frame() === page.mainFrame()) this.#beginLoading(r.url());
      else if (this.#loading) {
        this.#loadTotal++;
      }
    });
    const settled = () => {
      if (this.#loading) {
        this.#loadDone++;
        this.#loadProgress();
      }
    };
    page.on('requestfinished', settled);
    page.on('requestfailed', settled);
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) {
        this.#navUrl = f.url(); // committed navigation target: what a nav line's title belongs to
        this.#refreshTitle();
        this.#markDirty();
      }
    });
    page.on('domcontentloaded', () => {
      this.#endLoading(true);
      this.#refreshTitle();
      this.#markDirty();
    });
    page.on('load', () => {
      this.#refreshTitle();
      this.#markDirty();
    });
  }

  #beginLoading(url) {
    this.#loading = url;
    this.#loadTotal = 0;
    this.#loadDone = 0;
    this.#loadPct = 0;
    clearTimeout(this.#loadTimer);
    // Safety: a navigation that never commits (HTTP 204, an aborted download) fires no load event; do not show "loading" for ever.
    this.#loadTimer = setTimeout(() => this.#endLoading(true), this.#opts.navigationTimeoutMs + 2000);
    this.#loadTimer.unref?.();
    this.#status();
  }

  #endLoading(announce = false) {
    clearTimeout(this.#loadTimer);
    this.#loadTimer = null;
    if (!this.#loading) return;
    this.#loading = null;
    this.#loadPct = 0;
    if (announce && !this.#closed) this.#status();
  }

  #loadProgress() {
    if (!this.#loading || this.#loadTotal === 0) return;
    const pct = Math.min(90, Math.floor((100 * this.#loadDone) / this.#loadTotal / 5) * 5);
    if (pct > this.#loadPct) {
      this.#loadPct = pct;
      this.#status();
    }
  }

  #refreshTitle() {
    const page = this.#page;
    if (!page || this.#closed) return;
    const navUrl = this.#navUrl; // captured NOW: the title read below belongs to this navigation
    page
      .title()
      .then((t) => {
        if (this.#closed) return;
        this.#title = t;
        this.#status();
        this.#logNav(navUrl);
      })
      .catch(() => {});
  }

  /**
   * The opt-in audit log's "nav" line (abuse.js): the completed navigation as a browser-history
   * entry. The title arrives asynchronously after the load events, so the line is written HERE —
   * once BOTH the title and the URL it belongs to are known: the url is remembered from the
   * navigation itself (#navUrl, the committed target) and captured when the title refresh is
   * requested; the read itself is ONE page evaluation (location.href + document.title in the same
   * tick of the same document), so a title can never be paired with another page's url — not with
   * Chromium's provisional "Loading <url>" title, and not when a further navigation overtook the
   * read (that page's own refresh logs it instead). Requests of the same page are deduped by
   * url+title; subresources never produce a line. Gated on ABUSE_LOG (this.#opts.audit is null
   * without it) and never allowed to break anything.
   *
   * @param {string} navUrl the committed navigation url captured when this title refresh was requested
   */
  #logNav(navUrl) {
    const audit = this.#opts.audit;
    if (!audit || typeof audit.nav !== 'function') return;
    const page = this.#page;
    if (!page || this.#closed || !navUrl) return;
    const pair = page
      .evaluate(() => ({ url: location.href, title: document.title }))
      .catch(() => null); // context destroyed mid-navigation (or page gone): the next refresh retries
    // A hung renderer must not pile up pending evaluations: give the read 2 s, then give up.
    Promise.race([pair, new Promise((r) => setTimeout(() => r(null), 2000).unref?.())])
      .then((p) => {
        if (!p || this.#closed) return;
        const { url, title } = p;
        // The page has moved on since this refresh was requested (a faster navigation overtook the
        // read): its own refresh logs that pair, this one is dropped rather than mis-paired.
        if (!url || url !== navUrl) return;
        if (url === 'about:blank' || url.startsWith('chrome-error:') || /^(data|blob):/i.test(url)) return;
        const last = this.#lastNav;
        if (last && last.url === url && last.title === title) return; // unchanged page re-read (load + navigation end + ...)
        this.#lastNav = { url, title };
        try {
          audit.nav({ sessionId: this.#opts.sessionId, url, title });
        } catch {
          /* logging must never break the session */
        }
      })
      .catch(() => {});
  }

  #markDirty() {
    if (this.#closed || this.#dirtyTimer) return;
    this.#dirtyTimer = setTimeout(() => {
      this.#dirtyTimer = null;
      if (!this.#closed) this.emit('dirty');
    }, this.#opts.debounceMs);
    this.#dirtyTimer.unref?.();
  }

  #armTimers() {
    const { maxLifetimeMs, maxHeapBytes, screencastWatchdogMs } = this.#opts;
    this.#armPoll();
    if (this.#opts.screencast && screencastWatchdogMs > 0) {
      this.#scWatchdog = setInterval(() => this.#watchdog(), screencastWatchdogMs);
      this.#scWatchdog.unref?.();
    }
    if (maxLifetimeMs > 0) {
      this.#lifeTimer = setTimeout(() => this.close('max lifetime reached'), maxLifetimeMs);
      this.#lifeTimer.unref?.();
    }
    if (maxHeapBytes > 0) {
      this.#heapTimer = setInterval(() => this.#checkHeap(), 5000);
      this.#heapTimer.unref?.();
    }
    this.#touch();
  }

  /** Polling is only needed when frames are not pushed to us (screencast off, or it could not be started). */
  #armPoll() {
    const { pollMs } = this.#opts;
    const needed = pollMs > 0 && !this.#scMode();
    if (needed && !this.#pollTimer) {
      this.#pollTimer = setInterval(() => this.#poll(), pollMs);
      this.#pollTimer.unref?.();
    } else if (!needed && this.#pollTimer) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = null;
    }
  }

  #touch() {
    if (this.#opts.idleTimeoutMs > 0) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = setTimeout(() => this.close('idle timeout'), this.#opts.idleTimeoutMs);
      this.#idleTimer.unref?.();
    }
  }

  #polling = false;
  async #poll() {
    if (this.#closed || this.#polling || !this.#page) return;
    this.#polling = true;
    try {
      // patchright evaluates in an isolated world by default; the mutation counter lives in the page's own world.
      // patchright also strips ALL init scripts (measured: the addInitScript of MUTATION_COUNTER_SCRIPT never runs),
      // so the poll (re)installs the counter whenever it is missing -- that is one extra evaluate right after a
      // navigation, where the old document (and its counter) is gone anyway.
      const sig = await this.#page.evaluate(() => {
        if (window.__sbm === undefined) {
          try {
            window.__sbm = 0;
            new MutationObserver(() => {
              window.__sbm++;
            }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
            const sheet = new CSSStyleSheet();
            sheet.replaceSync('*{caret-color:transparent!important}');
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
          } catch {}
        }
        return `${window.__sbm | 0}|${window.scrollX}|${window.scrollY}|${document.readyState}`;
      }, undefined, { isolatedContext: false });
      if (this.#closed) return;
      const [m] = sig.split('|');
      const changed = sig !== this.#lastScroll || Number(m) !== this.#lastMutations;
      this.#lastScroll = sig;
      this.#lastMutations = Number(m);
      if (changed || this.#opts.pollAlways) this.#markDirty();
    } catch {
      /* page is navigating or closing */
    } finally {
      this.#polling = false;
    }
  }

  async #checkHeap() {
    if (this.#closed || !this.#page) return;
    try {
      const { metrics } = await (await this.#cdpSession()).send('Performance.getMetrics');
      const heap = metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;
      if (heap > this.#opts.maxHeapBytes) await this.close('page memory limit exceeded');
    } catch {
      /* ignore */
    }
  }

  // -------------------------------------------------------------------------------------------
  // Status
  // -------------------------------------------------------------------------------------------

  #status() {
    const s = this.status();
    if (s !== this.#lastStatus) {
      this.#lastStatus = s;
      this.emit('status', s);
    }
  }

  /**
   * `"<title> - <url>"`, or `"loading [<pct>% ]<url>"`, at most 200 chars, no control characters. While a navigation is in progress the text
   * STARTS WITH `loading ` (the project shows a progress bar); the optional percentage is finished/total requests since the navigation
   * began in steps of 5, monotonic, capped at 90 until the page has loaded (Playwright request events, no CDP Network domain).
   */
  status() {
    let s;
    const url = this.#page?.url?.() ?? '';
    if (this.#loading) s = `loading ${this.#loadPct > 0 ? `${this.#loadPct}% ` : ''}${this.#loading}`;
    else if (url.startsWith('chrome-error:')) s = `failed to load ${this.#requestedUrl}`;
    else if (!url || url === 'about:blank') s = this.#title ? this.#title : 'about:blank';
    else s = `${this.#title} - ${url}`;
    // eslint-disable-next-line no-control-regex
    s = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u00a6]/g, ' ');
    return s.length > LIMITS.maxStatusLength ? s.slice(0, LIMITS.maxStatusLength) : s;
  }

  // -------------------------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------------------------

  /** Throws when the session is gone. `user` = this call is a user action (resets the idle timer); captures are not and must not keep an unattended session alive. */
  #ready(user = true) {
    if (this.#closed || !this.#page) throw new Error('session not running');
    if (user) this.#touch();
    return this.#page;
  }

  // Popups (target=_blank, window.open): there is only ever one page. The popup's URL is taken, the popup closed and the MAIN page
  // navigates there (the normal navigate() path: policy, status, loading). Guards: only within popupGestureMs of a user action
  // (a page cannot navigate the session away on its own timers), one popup at a time, then popupCooldownMs of silence (a storm of
  // window.open calls: the first one wins, the rest are closed), and none while a navigation is in flight (that navigation wins).
  #popupBusy = false;
  #popupUntil = 0;
  #userAt = 0; // last input gesture (button press / release, key, typed text); navigating by itself is not one
  #onPopup(p) {
    const now = Date.now();
    const ok = !this.#closed && !this.#popupBusy && !this.#navigating && now >= this.#popupUntil && now - this.#userAt <= this.#opts.popupGestureMs;
    if (!ok) {
      p.close().catch(() => {});
      return;
    }
    this.#popupBusy = true;
    this.#popupUntil = now + this.#opts.popupCooldownMs;
    void (async () => {
      let target = '';
      try {
        target = await new Promise((resolve) => {
          const done = (u) => {
            clearTimeout(timer);
            resolve(u);
          };
          const timer = setTimeout(() => done(''), 2000);
          const known = p.url();
          if (known && known !== 'about:blank') return done(known);
          // the first navigation request of the popup (before it commits, and even if policy refuses it later)
          p.on('request', (r) => r.isNavigationRequest() && r.frame() === p.mainFrame() && r.url() !== 'about:blank' && done(r.url()));
          p.on('close', () => done(''));
        });
      } catch {
        /* the popup is gone */
      }
      await p.close().catch(() => {});
      this.#popupBusy = false;
      if (this.#closed || !/^https?:\/\//i.test(target) || this.#navigating) return;
      try {
        const r = await this.navigate(target);
        if (!r.ok) this.#status();
      } catch {
        /* session closed meanwhile */
      }
    })();
  }

  /** Run a history / reload / goto navigation under the one-at-a-time lock. */
  async #navigation(label, fn) {
    this.#ready();
    if (this.#navigating) return { ok: false, error: 'busy: another navigation is in progress' };
    this.#navigating = true;
    this.lastBlocked = null;
    try {
      await this.#releaseMouse(); // a held button must not survive a navigation
      await this.#releaseKeys(); // neither may a held key
      await fn(this.#page);
      return { ok: true, url: this.#page.url() };
    } catch (err) {
      if (this.#closed) return { ok: false, error: 'session closed' };
      const blocked = this.lastBlocked ? `blocked: ${this.lastBlocked.reason} (${this.lastBlocked.url})` : null;
      return { ok: false, error: blocked ?? String(err?.message ?? err).split('\n')[0] };
    } finally {
      this.#navigating = false;
      this.#endLoading();
      if (!this.#closed) {
        this.#refreshTitle();
        this.#status();
        this.#markDirty();
      }
    }
  }

  /**
   * Navigate to what the user typed (URL, host or search text).
   * @returns {Promise<{ok:boolean, url?:string, error?:string}>} never throws for refusals / load failures.
   */
  async navigate(text) {
    this.#ready();
    const target = normaliseInput(text);
    if (target === null) return { ok: false, error: 'empty input' };
    const checked = await this.#checkRetry(target);
    if (!checked.ok) {
      this.lastBlocked = { url: target, reason: checked.reason };
      this.blockedCount++;
      return { ok: false, error: `blocked: ${checked.reason}` };
    }
    return this.#navigation('goto', async (page) => {
      this.#requestedUrl = checked.url;
      this.#navUrl = checked.url; // a nav line's title belongs to this navigation (framenavigated re-sets it on redirect)
      this.#beginLoading(checked.url);
      await page.goto(checked.url, { timeout: this.#opts.navigationTimeoutMs, waitUntil: 'domcontentloaded' });
    });
  }

  back() {
    return this.#navigation('back', (p) => p.goBack({ timeout: this.#opts.navigationTimeoutMs, waitUntil: 'domcontentloaded' }));
  }

  forward() {
    return this.#navigation('forward', (p) => p.goForward({ timeout: this.#opts.navigationTimeoutMs, waitUntil: 'domcontentloaded' }));
  }

  reload() {
    return this.#navigation('reload', (p) => p.reload({ timeout: this.#opts.navigationTimeoutMs, waitUntil: 'domcontentloaded' }));
  }

  // -------------------------------------------------------------------------------------------
  // View: resolution and zoom (docs/view-model.md, docs/view-integration.md)
  // -------------------------------------------------------------------------------------------

  /** The one CDP session that owns the emulation override. A recreated session gets the current view again (a detach clears it). */
  #cdpMaking = null;
  #cdpSession(reapply = true) {
    if (this.#cdp) return Promise.resolve(this.#cdp);
    return (this.#cdpMaking ??= (async () => {
      try {
        const cdp = await this.#context.newCDPSession(this.#page);
        this.#cdp = cdp;
        if (reapply && this.#viewApplied) await this.#sendOverride(cdp, this.#viewApplied);
        return cdp;
      } finally {
        this.#cdpMaking = null;
      }
    })());
  }

  #sendOverride(cdp, view) {
    return cdp.send('Emulation.setDeviceMetricsOverride', view.override);
  }

  #dropCdp() {
    const dead = this.#cdp;
    this.#cdp = null;
    dead?.detach().catch(() => {});
  }

  /** The current view ({scene, base, zoom, layout, deviceScaleFactor, ...}, see view.js) or null before start(). */
  get view() {
    return this.#view;
  }

  get zoom() {
    return this.#view?.zoom ?? 1;
  }

  /** Full-mode scene size {W,H} (the `h` size); the resolution divisor of a scene is base.W / scene.W. */
  get base() {
    return this.#base ? { ...this.#base } : null;
  }

  /** Resolution 1 and zoom 1 and no cropping: the only view whose screencast frames are exactly the scene. */
  #identity() {
    const v = this.#view;
    return !v || (v.divisor === 1 && v.zoom === 1 && !v.crop && v.layout.W === v.scene.W && v.layout.H === v.scene.H);
  }

  /** Are screencast frames the capture source right now? */
  #scMode() {
    return this.#opts.screencast && !this.#scBroken && this.#identity();
  }

  /**
   * Atomically switch the view: scene size W x H (what screenshots come out as), base (Full mode size; the layout at zoom 100 %) and zoom.
   * Omitted fields keep their value. Applies page.setViewportSize(layout) and Emulation.setDeviceMetricsOverride on #cdp, waits until the
   * page reports the new layout, clears the cached frame, and bumps a generation counter so no screenshot of the previous view is ever
   * accepted. Requests that arrive while one is applying are coalesced (the newest wins). Resolves with the requested view once the page
   * has settled in the newest one.
   */
  async setView({ W, H, base, zoom } = {}) {
    this.#ready();
    const scene = BrowserSession.clampSize(W ?? this.W, H ?? this.H);
    if (base) this.#base = BrowserSession.clampSize(base.W, base.H);
    if (zoom !== undefined && zoom !== null) this.#zoom = Number(zoom) > 0 ? Number(zoom) : 1;
    const view = computeView({ scene, base: this.#base ?? scene, zoom: this.#zoom, screen: this.#screen });
    this.#viewGen++;
    this.#latest = null; // a frame of the previous view must never be returned
    this.W = view.scene.W;
    this.H = view.scene.H;
    this.#view = view;
    this.#lastCss = null;
    void this.#releaseMouse(); // a drag cannot survive a change of geometry
    void this.#releaseKeys(); // a held key neither
    this.#viewTarget = view;
    this.#viewRunning ??= this.#applyLoop().finally(() => (this.#viewRunning = null));
    await this.#viewRunning;
    return view;
  }

  /** Legacy window resize: the scene IS the layout (resolution 1), zoom is kept. */
  async resize(W, H) {
    this.#ready();
    const size = BrowserSession.clampSize(W, H);
    return this.setView({ W: size.W, H: size.H, base: size });
  }

  /**
   * Video mode (docs/video-mode.md): switch the capture wire format ('png' | 'jpeg') and, for JPEG, its quality. BOTH the
   * screencast and the captureScreenshot path read it (screenshot() still returns {W, H, rgb}). A change while the screencast
   * is the capture source restarts the stream so the new format takes effect at once; the caller (LiveSession) forces a full
   * resync separately. @returns {Promise<boolean>} true when the format actually changed.
   */
  async setCaptureFormat(format, quality) {
    const fmt = format === 'jpeg' ? 'jpeg' : 'png';
    const q = Number.isFinite(quality) ? quality : this.#opts.jpegQuality;
    const changed = fmt !== this.#opts.captureFormat || (fmt === 'jpeg' && q !== this.#opts.jpegQuality);
    this.#opts.captureFormat = fmt;
    this.#opts.jpegQuality = q;
    if (changed && this.#scMode()) await this.#restartScreencast().catch(() => {});
    return changed;
  }

  /** The current capture wire format ('png' | 'jpeg') and, for JPEG, its quality. */
  get captureFormat() {
    return { format: this.#opts.captureFormat, quality: this.#opts.jpegQuality };
  }

  async #applyLoop() {
    try {
      while (this.#viewTarget && this.#viewTarget !== this.#viewApplied) {
        const v = this.#viewTarget;
        const page = this.#page;
        if (this.#closed || !page) return;
        // Playwright's own bookkeeping first (window bounds, page.viewportSize()), our override last: it is the authority.
        await page.setViewportSize({ width: v.layout.W, height: v.layout.H });
        const cdp = await this.#cdpSession(false);
        await this.#sendOverride(cdp, v);
        this.#viewApplied = v;
        await this.#settleView(v);
        if (this.#viewTarget === v) this.#viewTarget = null;
      }
    } finally {
      this.#viewTarget = null;
      if (!this.#closed) {
        await this.#syncScreencast().catch(() => {});
        this.#armPoll();
        this.#markDirty();
      }
    }
  }

  /** Wait until the page reports the new layout size and device pixel ratio and has painted twice (bounded: a navigating page may not answer). */
  async #settleView(v) {
    const f32 = Math.fround(v.deviceScaleFactor);
    const deadline = Date.now() + this.#opts.viewSettleMs;
    while (!this.#closed && Date.now() < deadline) {
      try {
        const ok = await Promise.race([
          this.#page.evaluate(
            ([w, h, d]) =>
              innerWidth === w && innerHeight === h && Math.abs(devicePixelRatio - d) < 1e-4 * Math.max(1, d) &&
              new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))),
            [v.layout.W, v.layout.H, f32],
          ),
          new Promise((r) => setTimeout(r, 500, false)),
        ]);
        if (ok) return;
      } catch {
        /* the page is navigating: look again */
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  /** Screencast frames are layout-sized, so the screencast only runs for the identity view; other views poll and use captureScreenshot. */
  async #syncScreencast() {
    if (!this.#opts.screencast || this.#closed || !this.#page) return;
    if (this.#identity()) {
      if (!this.#scRunning || this.#scBroken) await this.#startScreencast().catch(() => {});
    } else if (this.#scRunning) {
      await this.#stopScreencast();
    }
  }

  async #stopScreencast() {
    await this.#scStarting?.catch(() => {});
    this.#scRunning = false;
    this.#latest = null;
    try {
      await Promise.race([this.#sc?.send('Page.stopScreencast'), new Promise((r) => setTimeout(r, 1000))]);
    } catch {
      /* the session may be dead */
    }
  }

  // -------------------------------------------------------------------------------------------
  // Mouse
  // -------------------------------------------------------------------------------------------

  /** Mouse operations run strictly one after the other (a drag is a sequence of moves between a down and an up). */
  #mouseOp(fn) {
    const run = this.#mouseChain.then(fn);
    this.#mouseChain = run.catch(() => {});
    return run;
  }

  #armHold() {
    clearTimeout(this.#holdTimer);
    this.#holdTimer = null;
    if (!this.#held || this.#opts.mouseHoldMs <= 0) return;
    this.#holdTimer = setTimeout(() => {
      this.#holdTimer = null;
      void this.#releaseMouse();
    }, this.#opts.mouseHoldMs);
    this.#holdTimer.unref?.();
  }

  /** Release a held button (safety: lost `u`, resize, navigation, close). No-op when nothing is held. */
  #releaseMouse() {
    if (!this.#held) return Promise.resolve();
    clearTimeout(this.#holdTimer);
    this.#holdTimer = null;
    const held = this.#held;
    this.#held = null; // synchronously: a `u` that follows finds nothing to release
    return this.#mouseOp(async () => {
      const page = this.#page;
      if (this.#closed || !page) return;
      try {
        await page.mouse.up({ button: 'left', clickCount: held.count });
      } catch {
        /* page gone */
      }
      this.#markDirty();
    });
  }

  /** Move the (Playwright) mouse to scene px (x, y), with intermediate moves while the button is down so drag handlers see motion. */
  async #moveTo(x, y) {
    const page = this.#page;
    const p = sceneToCss(x, y, this.#view);
    let steps = 1;
    if (this.#held) {
      const d = Math.hypot(x - this.#held.x, y - this.#held.y);
      steps = clamp(Math.ceil(d / 16), 1, 30);
    }
    // A move to where the pointer already is changes nothing (the press that follows carries the position): skip it.
    if (steps > 1 || !this.#lastCss || this.#lastCss.x !== p.x || this.#lastCss.y !== p.y) await page.mouse.move(p.x, p.y, { steps });
    this.#lastCss = p;
    if (this.#held) {
      this.#held.x = x;
      this.#held.y = y;
    }
    return p;
  }

  /** Button down at scene px (x, y). A down while one is held releases first; two downs within 400 ms / 4 px are a double click. */
  async mouseDown(x, y, { quiet = false } = {}) {
    this.#ready();
    const sx = toInt(x);
    const sy = toInt(y);
    return this.#mouseOp(async () => {
      const page = this.#ready();
      if (this.#held) {
        const h = this.#held;
        this.#held = null;
        await page.mouse.up({ button: 'left', clickCount: h.count }).catch(() => {});
      }
      await this.#moveTo(sx, sy);
      this.#userAt = Date.now();
      const now = Date.now();
      const prev = this.#lastDown;
      const again = now - prev.t <= 400 && Math.abs(sx - prev.x) <= 4 && Math.abs(sy - prev.y) <= 4;
      const count = again ? Math.min(3, prev.count + 1) : 1;
      this.#lastDown = { t: now, x: sx, y: sy, count };
      this.#held = { x: sx, y: sy, count };
      this.#armHold();
      try {
        await page.mouse.down({ button: 'left', clickCount: count });
      } finally {
        if (!quiet) this.#markDirty();
      }
    });
  }

  /** Pointer moved to scene px (x, y): hover, or a drag while the button is down. */
  async mouseMove(x, y) {
    this.#ready();
    const sx = toInt(x);
    const sy = toInt(y);
    return this.#mouseOp(async () => {
      this.#ready();
      try {
        await this.#moveTo(sx, sy);
      } finally {
        if (this.#held) this.#armHold();
        this.#markDirty(); // hover / drag effects often change CSS only, which the mutation counter does not see
      }
    });
  }

  /** Button up at scene px (x, y). Without a button down it is just a move. */
  async mouseUp(x, y) {
    this.#ready();
    const sx = toInt(x);
    const sy = toInt(y);
    return this.#mouseOp(async () => {
      const page = this.#ready();
      try {
        await this.#moveTo(sx, sy);
        const h = this.#held;
        if (!h) return;
        this.#userAt = Date.now();
        this.#held = null;
        clearTimeout(this.#holdTimer);
        this.#holdTimer = null;
        await page.mouse.up({ button: 'left', clickCount: h.count });
      } finally {
        this.#markDirty();
      }
    });
  }

  /** Legacy `c,x,y`: a press and a release. */
  async click(x, y) {
    await this.mouseDown(x, y, { quiet: true });
    await this.mouseUp(x, y);
  }

  async scroll(x, y, dy) {
    const page = this.#ready();
    const p = sceneToCss(x, y, this.#view);
    const d = clamp(scrollSceneToCss(toInt(dy), this.#view), -LIMITS.maxWheel, LIMITS.maxWheel);
    await this.#mouseOp(async () => {
      await page.mouse.move(p.x, p.y);
      await page.mouse.wheel(0, d);
    });
    this.#markDirty();
  }

  /** @returns {Promise<boolean>} false if the key name is unknown */
  async press(scratchKeyName) {
    const page = this.#ready();
    const key = mapKey(scratchKeyName);
    if (key === null) return false;
    this.#userAt = Date.now();
    await page.keyboard.press(key);
    this.#markDirty();
    return true;
  }

  /**
   * Key DOWN (v1.3, games): the key stays down until the matching keyUp, so a game can hold two keys at
   * once. Dedupe: a kd for a key that is already down is a no-op (TurboWarp's rolling event list may repeat
   * the last snapshot). A lost ku must never stick, so every held key is released on resize, navigation and
   * session end (see #releaseKeys). @returns {Promise<boolean>} false if the key name is unknown
   */
  async keyDown(scratchKeyName) {
    const page = this.#ready();
    const key = mapKey(scratchKeyName);
    if (key === null) return false;
    if (this.#heldKeys.has(key)) return true;
    this.#userAt = Date.now();
    this.#heldKeys.add(key);
    try {
      await page.keyboard.down(key);
    } catch (e) {
      this.#heldKeys.delete(key);
      throw e;
    }
    this.#markDirty();
    return true;
  }

  /** Key UP (v1.3): only for a key actually held (a lone ku is a no-op). @returns {Promise<boolean>} false if the key name is unknown */
  async keyUp(scratchKeyName) {
    const page = this.#ready();
    const key = mapKey(scratchKeyName);
    if (key === null) return false;
    if (!this.#heldKeys.delete(key)) return true;
    this.#userAt = Date.now();
    try {
      await page.keyboard.up(key);
    } finally {
      this.#markDirty();
    }
    return true;
  }

  /** Release every key held with keyDown (safety: a lost ku is as bad as a lost mouse u). No-op when nothing is held. */
  #releaseKeys() {
    if (!this.#heldKeys.size) return Promise.resolve();
    const keys = [...this.#heldKeys];
    this.#heldKeys.clear(); // synchronously: a ku that follows finds nothing to release
    return (async () => {
      const page = this.#page;
      if (this.#closed || !page) return;
      for (const k of keys) {
        try {
          await page.keyboard.up(k);
        } catch {
          /* page gone */
        }
      }
      this.#markDirty();
    })();
  }

  async type(text) {
    const page = this.#ready();
    const s = String(text ?? '').slice(0, LIMITS.maxTypeLength);
    if (s === '') return;
    this.#userAt = Date.now();
    await page.keyboard.type(s);
    this.#markDirty();
  }

  // -------------------------------------------------------------------------------------------
  // Capture
  // -------------------------------------------------------------------------------------------

  /** One CDP capture of the CURRENT view (on #cdp, the session that holds the override); {png} or null when the reply is lost. */
  async #cdpShot(view) {
    // A screenshot requested while the page reloads / navigates to the same URL can lose its reply: the CDP promise then NEVER
    // settles and the whole session freezes (docs/latency-findings.md, Result 2). Give up after 3 s and use Playwright's own path.
    let timer;
    try {
      if (this.#opts.noCdpShot) return null; // TESTS ONLY: exercise the page.screenshot fallback
      const cdp = await this.#cdpSession();
      // CDP PNG with optimizeForSpeed: pixel-identical to page.screenshot but 1.2x to 2.1x faster (docs/perf.md section 2).
      // `clip` makes Chromium return exactly the scene when the device size is a little larger (non-integer base / zoom).
      // JPEG (video mode) is the same call with format/quality: the compositor encodes it off our process, cheaper than PNG on video.
      const jpeg = this.#opts.captureFormat === 'jpeg';
      const shot = await Promise.race([
        cdp.send('Page.captureScreenshot', {
          format: jpeg ? 'jpeg' : 'png',
          ...(jpeg ? { quality: this.#opts.jpegQuality } : { optimizeForSpeed: true }),
          fromSurface: true,
          captureBeyondViewport: false,
          ...(view.clip ? { clip: view.clip } : {}),
        }),
        new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('CDP screenshot timed out')), 3000))),
      ]);
      return Buffer.from(shot.data, 'base64');
    } catch (err) {
      if (!/timed out/.test(String(err?.message))) this.#dropCdp(); // a dead session is recreated (and the view re-applied) next time
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fallback when the CDP reply is lost: Playwright's page.screenshot with scale 'css' (sized by ITS session, i.e. layout CSS px, whatever
   * the device scale factor of our override), cropped to the scene area and resampled to exactly W x H. Degraded, but never a frozen session.
   */
  async #playwrightShot(view) {
    const png = await this.#page.screenshot({ type: 'png', timeout: 5000, animations: 'allow', caret: 'hide', scale: 'css' });
    const size = pngSize(png);
    if (size && size.W === view.scene.W && size.H === view.scene.H) return png;
    if (!size) return png;
    const k = size.W / view.layout.W;
    const w = clamp(Math.round(view.scene.W * view.cssPerScenePx * k), 1, size.W);
    const h = clamp(Math.round(view.scene.H * view.cssPerScenePx * k), 1, size.H);
    return sharp(png).extract({ left: 0, top: 0, width: w, height: h }).resize(view.scene.W, view.scene.H, { fit: 'fill', kernel: 'nearest' }).png().toBuffer();
  }

  /**
   * One real capture of the current view: {W, H, rgb, png}, EXACTLY the scene size. Never touches the screencast. A capture that raced
   * with a view change (generation counter, checked after the CDP reply and after the decode) or has the wrong size is thrown away and
   * taken again; after a few tries StaleCapture is thrown (the caller looks again later).
   */
  async #captureShot() {
    this.#ready(false);
    let err;
    for (let tries = 0; tries < 5; tries++) {
      if (this.#viewRunning) await this.#viewRunning.catch(() => {});
      this.#ready(false);
      const gen = this.#viewGen;
      const view = this.#view;
      let png = await this.#cdpShot(view);
      if (gen !== this.#viewGen) {
        err = new StaleCapture('view changed while capturing');
        continue;
      }
      png ??= await this.#playwrightShot(view);
      const decoded = await decodeImage(png);
      if (gen !== this.#viewGen) {
        err = new StaleCapture('view changed while decoding');
        continue;
      }
      if (decoded.W !== view.scene.W || decoded.H !== view.scene.H) {
        err = new StaleCapture(`got ${decoded.W}x${decoded.H}, want ${view.scene.W}x${view.scene.H}`);
        await new Promise((r) => setTimeout(r, 20));
        continue;
      }
      return { ...decoded, png };
    }
    throw err;
  }

  /**
   * Viewport-sized RGB screenshot (3 bytes per pixel, row-major, no alpha): {W, H, rgb}, always exactly the scene size.
   * In screencast mode (identity view only) this is the newest frame Chromium pushed (waiting briefly for one of the CURRENT size after a
   * resize, `frame` = its counter); the returned `rgb` may be shared with other callers, treat it as read-only.
   */
  async screenshot() {
    this.#ready(false); // a capture is not a user action: an unattended page that animates must not keep the session alive
    if (this.#viewRunning) await this.#viewRunning.catch(() => {});
    if (this.#scMode()) {
      for (let tries = 0; tries < 3 && !this.#closed; tries++) {
        const frame = (await this.#waitFrame(this.#opts.screencastWaitMs)) && (await this.latestFrame());
        if (frame && frame.W === this.W && frame.H === this.H && this.#identity()) return frame; // (a resize can overtake the decode)
        if (!frame) break;
      }
      if (this.#closed) throw new Error('session closed');
      if (this.#scMode()) {
        // No usable frame in time (lost, or the screencast died): take a real screenshot and start the screencast over.
        this.scStats.fallbacks++;
        this.#restartScreencast().catch(() => {});
      }
    }
    const { W, H, rgb } = await this.#captureShot();
    return { W, H, rgb };
  }

  /**
   * Screencast mode only: the newest frame of the current viewport size as {W, H, rgb, frame} (`frame` counts accepted frames and
   * grows by one for each picture that differs from the previous one), or null when there is none yet (right after start / resize).
   */
  async latestFrame() {
    const f = this.#latest;
    if (!f) return null;
    f.decoded ??= decodeImage(f.png).catch((err) => {
      f.decoded = null;
      throw err;
    });
    const { W, H, rgb } = await f.decoded;
    if (this.#latest !== f && (W !== this.W || H !== this.H)) return null;
    return { W, H, rgb, frame: f.no };
  }

  /** Number of distinct frames accepted from the screencast so far (0 when the mode is off). */
  get frameCount() {
    return this.#frameNo;
  }

  // -------------------------------------------------------------------------------------------
  // Screencast (push-based capture)
  // -------------------------------------------------------------------------------------------

  /** Resolves true as soon as a frame of the current size is available, false after `ms`. */
  #waitFrame(ms) {
    if (this.#latest) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer;
      const done = (v) => {
        clearTimeout(timer);
        this.#waiters.delete(done);
        resolve(v);
      };
      timer = setTimeout(() => done(false), ms);
      this.#waiters.add(done);
    });
  }

  #startScreencast() {
    return (this.#scStarting ??= (async () => {
      try {
        if (!this.#identity()) return; // frames are layout-sized: only the identity view can use them (see #identity)
        const page = this.#page;
        if (!this.#sc) {
          const cdp = await this.#context.newCDPSession(page);
          cdp.on('Page.screencastFrame', (ev) => this.#onFrame(cdp, ev));
          this.#sc = cdp;
        }
        this.#latest = null;
        // The maximum is the largest viewport we allow, so frames are never scaled down: they are exactly the viewport size.
        // Video mode (docs/video-mode.md) streams JPEG instead of PNG; the size check below reads either format.
        const jpeg = this.#opts.captureFormat === 'jpeg';
        this.#scRunning = true;
        await this.#sc.send('Page.startScreencast', { format: jpeg ? 'jpeg' : 'png', ...(jpeg ? { quality: this.#opts.jpegQuality } : {}), maxWidth: LIMITS.maxW, maxHeight: LIMITS.maxH, everyNthFrame: 1 });
        this.#scBroken = false;
      } catch (err) {
        this.#scRunning = false;
        this.#scBroken = true;
        throw err;
      } finally {
        this.#scStarting = null;
        if (!this.#closed) this.#armPoll();
      }
    })());
  }

  /** Stop and start again (a fresh first frame follows at once even on a static page). A broken session gets a new CDP session. */
  async #restartScreencast() {
    if (this.#closed || !this.#page || !this.#identity()) return;
    await this.#scStarting?.catch(() => {});
    this.scStats.restarts++;
    try {
      await Promise.race([this.#sc?.send('Page.stopScreencast'), new Promise((r) => setTimeout(r, 1000))]);
    } catch {
      /* the session may be dead */
    }
    if (this.#closed) return;
    this.#latest = null;
    try {
      await this.#startScreencast();
    } catch {
      const dead = this.#sc;
      this.#sc = null;
      dead?.detach().catch(() => {});
      if (!this.#closed) await this.#startScreencast();
    }
  }

  #onFrame(cdp, ev) {
    // Ack at once so Chromium keeps sending (we only keep the newest picture, so nothing needs protecting), but no faster than
    // screencastMinFrameMs: Chromium produces the next frame only after the ack.
    const ack = () => cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
    const t = performance.now();
    const at = Math.max(t, this.#lastAckAt + this.#opts.screencastMinFrameMs);
    this.#lastAckAt = at;
    if (at - t < 1) ack();
    else {
      const timer = setTimeout(() => (this.#ackTimers.delete(timer), ack()), at - t);
      this.#ackTimers.add(timer);
    }
    if (this.#closed || cdp !== this.#sc || !this.#scRunning || !this.#identity() || this.#opts.dropFrames?.()) return;
    this.scStats.frames++;
    const png = Buffer.from(ev.data, 'base64');
    const size = imageSize(png); // PNG or JPEG (video mode), without a full decode
    // Only frames of the current viewport size count: right after a resize Chromium still delivers frames of the old size (and
    // sometimes a transient one, e.g. 161x113 for a 161x121 viewport). They are dropped here and never returned.
    if (!size || size.W !== this.W || size.H !== this.H) {
      this.scStats.stale++;
      return;
    }
    const prev = this.#latest;
    if (prev && prev.png.equals(png)) {
      this.scStats.same++;
      return;
    }
    this.#latest = { no: ++this.#frameNo, png, W: size.W, H: size.H, decoded: null };
    this.scStats.dirty++;
    for (const w of [...this.#waiters]) w(true);
    this.emit('dirty');
  }

  /**
   * Safety net, only in screencast mode: if the DOM changed but no frame arrived during the interval, take a real capture and
   * compare it with the newest frame. A difference means the stream stalled: restart it and ask for a capture. (Invisible DOM
   * changes are normal and cost one extra capture per interval at most.) A screencast that could not be restarted is retried here.
   */
  #scVerifying = false;
  async #watchdog() {
    if (this.#closed || !this.#page || this.#scVerifying || this.#viewRunning || !this.#identity()) return;
    this.#scVerifying = true;
    try {
      if (this.#scBroken) {
        await this.#restartScreencast();
        this.emit('dirty');
        return;
      }
      const sig = await this.#page.evaluate(() => {
        if (window.__sbm === undefined) {
          // patchright strips init scripts: install the counter here too (see #poll)
          try {
            window.__sbm = 0;
            new MutationObserver(() => {
              window.__sbm++;
            }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
          } catch {}
        }
        return `${window.__sbm | 0}|${window.scrollX}|${window.scrollY}`;
      }, undefined, { isolatedContext: false });
      const frameNo = this.#frameNo;
      const moved = sig !== this.#wdSig;
      this.#wdSig = sig;
      const quiet = frameNo === this.#wdFrameNo;
      this.#wdFrameNo = frameNo;
      if (!moved || !quiet) return;
      await new Promise((r) => setTimeout(r, 150)); // a frame may simply be on its way
      if (this.#closed || this.#frameNo !== frameNo) return;
      const real = await this.#captureShot();
      const mine = this.#frameNo === frameNo ? await this.latestFrame() : null;
      if (this.#closed || !mine || this.#frameNo !== frameNo) return;
      if (real.W === mine.W && real.H === mine.H && Buffer.compare(real.rgb, mine.rgb) === 0) return;
      this.scStats.missed++;
      await this.#restartScreencast();
      this.emit('dirty');
    } catch {
      /* page navigating or closing */
    } finally {
      this.#scVerifying = false;
    }
  }

  /** Idempotent. Closes the context (the shared browser stays up) and emits 'close' once. */
  async close(reason = 'closed') {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#dirtyTimer);
    clearInterval(this.#pollTimer);
    clearInterval(this.#heapTimer);
    clearInterval(this.#scWatchdog);
    clearTimeout(this.#idleTimer);
    clearTimeout(this.#holdTimer);
    clearTimeout(this.#loadTimer);
    this.#held = null;
    this.#heldKeys.clear(); // the page is going away: nothing can be stuck afterwards
    this.#latest = null;
    for (const t of this.#ackTimers) clearTimeout(t);
    this.#ackTimers.clear();
    for (const w of [...this.#waiters]) w(false);
    this.#sc?.send('Page.stopScreencast').catch(() => {}); // best effort; closing the context detaches the session anyway
    this.#sc = null;
    clearTimeout(this.#lifeTimer);
    this.#browser?.off('disconnected', this.#onDisconnected);
    const ctx = this.#context;
    this.#context = null;
    const proxy = this.#proxy;
    this.#proxy = null;
    try {
      await Promise.race([ctx?.close(), new Promise((r) => setTimeout(r, 5000).unref?.())]);
    } catch {
      /* browser already gone */
    }
    proxy?.close().catch(() => {});
    this.emit('close', reason);
  }
}
