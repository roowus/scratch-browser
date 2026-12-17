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
//  * downloads, permissions, popups, dialogs and service workers are denied; WebRTC is restricted at launch.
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
import { checkUrl, normaliseInput, cachedResolver, defaultResolve } from './policy.js';
import { stealthEnabled, buildProfile, initScript, needsInitScript, identityArgs, looksHeadless } from './stealth.js';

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

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const toInt = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : fallback);

/** Width and height from a PNG's IHDR chunk (no decoding), or null. */
function pngSize(png) {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(12) !== 0x49484452) return null;
  return { W: png.readUInt32BE(16), H: png.readUInt32BE(20) };
}

/** PNG -> {W, H, rgb} (RGB, 3 bytes per pixel). */
async function decodePng(png) {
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
  // Cap the JS heap per renderer (MB).
  '--js-flags=--max-old-space-size=512',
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
  port = 0;

  /**
   * @param check async (hostname) => {ok, addresses?, hostname?, reason?}
   * @param onBlocked ({url, reason}) => void
   * @param dial (TESTS ONLY) (address, port) => [address, port] to actually connect to
   */
  constructor({ check, onBlocked = () => {}, dial = null, maxConnections = 128, socketTimeoutMs = 60_000 }) {
    this.#check = check;
    this.#dial = dial;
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
    const r = await this.#check(bareHost(host));
    if (!r.ok) this.onBlocked({ url: shownUrl, reason: r.reason });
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
          sock.setTimeout(15_000, () => sock.destroy(new Error('connect timeout')));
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
      const out = {};
      for (const [k, v] of Object.entries(ures.headers)) if (!HOP_BY_HOP.has(k)) out[k] = v;
      out.connection = 'close';
      res.writeHead(ures.statusCode, out);
      ures.pipe(res);
      ures.on('error', () => res.destroy());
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
  // Hide the blinking text caret: Playwright's page.screenshot({caret:'hide'}) did this per shot, the faster raw CDP capture does not,
  // and a blinking caret would count as a page change twice a second. An adopted stylesheet is not blocked by a page's CSP.
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('*{caret-color:transparent!important}');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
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
 *  maxHeapBytes       close if the page JS heap exceeds this (0 = never, default 768 MiB)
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
 *  debounceMs         coalesce 'dirty' events (default 40)
 *  userAgent          override the user agent string
 *  stealth            ordinary-Chrome identity (default: on unless env STEALTH=0, see stealth.js)
 *  timezoneId         override env BROWSER_TIMEZONE (default: the server's timezone). The locale is BROWSER_LOCALE (default en-US).
 *  dropFrames         TESTS ONLY. () => boolean; screencast frames are discarded while it returns true (simulates a stalled stream)
 *  dial               TESTS ONLY. (address, port) => [address, port]; lets the proxy connect somewhere else than the checked address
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
  /** Counters for diagnostics and tests. */
  scStats = { frames: 0, dirty: 0, same: 0, stale: 0, fallbacks: 0, restarts: 0, missed: 0 };
  /** Most recent request blocked by policy: {url, reason} (diagnostics and tests). */
  lastBlocked = null;
  blockedCount = 0;

  constructor(opts = {}) {
    super();
    this.#opts = {
      browser: null,
      resolve: defaultResolve,
      allowPrivateNetworks: false,
      navigationTimeoutMs: LIMITS.navigationTimeoutMs,
      idleTimeoutMs: 10 * 60_000,
      maxLifetimeMs: 60 * 60_000,
      maxHeapBytes: 768 * 1024 * 1024,
      pollMs: 50,
      pollAlways: false,
      screencast: process.env.SCREENCAST === '1',
      screencastMinFrameMs: 0,
      screencastWaitMs: 3000,
      screencastWatchdogMs: 2000,
      debounceMs: 40,
      userAgent: null,
      stealth: stealthEnabled(),
      timezoneId: undefined,
      dial: null,
      dropFrames: null,
      ...opts,
    };
    this.#resolve = cachedResolver(this.#opts.resolve);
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
        check: (host) => this.#check(`http://${host.includes(':') ? `[${host}]` : host}/`),
        onBlocked: (b) => {
          this.lastBlocked = b;
          this.blockedCount++;
        },
        dial: this.#opts.dial,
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
        if (this.#page && p !== this.#page) p.close().catch(() => {});
      });
      this.#page = await this.#context.newPage();
      if (profile) await this.#repairIdentity(this.#page, profile, browser);
      this.#hookPage(this.#page);
      this.#browser = browser;
      browser.on('disconnected', this.#onDisconnected);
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
      this.#cdp ??= await this.#context.newCDPSession(page);
      await this.#cdp.send('Emulation.setUserAgentOverride', {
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

  async #check(url) {
    return checkUrl(url, { resolve: this.#resolve, allowPrivate: this.#opts.allowPrivateNetworks });
  }

  async #onRoute(route) {
    const url = route.request().url();
    try {
      // Requests that never touch the network.
      if (/^(data|blob):/i.test(url) || url === 'about:blank') return await route.continue();
      const r = await this.#check(url);
      if (!r.ok) {
        this.lastBlocked = { url, reason: r.reason };
        this.blockedCount++;
        return await route.abort('blockedbyclient');
      }
      await route.continue();
    } catch {
      // page closed or request already handled; make sure nothing slips through
      route.abort('blockedbyclient').catch(() => {});
    }
  }

  async #onWebSocket(ws) {
    try {
      const u = new URL(ws.url());
      const httpUrl = (u.protocol === 'wss:' ? 'https:' : 'http:') + u.href.slice(u.protocol.length);
      const r = await this.#check(httpUrl);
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
    page.on('popup', (p) => p.close().catch(() => {}));
    page.on('download', (d) => d.cancel().catch(() => {}));
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) {
        this.#refreshTitle();
        this.#markDirty();
      }
    });
    page.on('domcontentloaded', () => {
      this.#refreshTitle();
      this.#markDirty();
    });
    page.on('load', () => {
      this.#refreshTitle();
      this.#markDirty();
    });
  }

  #refreshTitle() {
    const page = this.#page;
    if (!page || this.#closed) return;
    page
      .title()
      .then((t) => {
        if (this.#closed) return;
        this.#title = t;
        this.#status();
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
    const needed = pollMs > 0 && (!this.#opts.screencast || this.#scBroken);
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
      const sig = await this.#page.evaluate(() => `${window.__sbm | 0}|${window.scrollX}|${window.scrollY}|${document.readyState}`, undefined, { isolatedContext: false });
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
      this.#cdp ??= await this.#context.newCDPSession(this.#page);
      const { metrics } = await this.#cdp.send('Performance.getMetrics');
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

  /** `"<title> - <url>"`, or `"loading <url>..."`, at most 200 chars, no control characters. */
  status() {
    let s;
    const url = this.#page?.url?.() ?? '';
    if (this.#loading) s = `loading ${this.#loading}...`;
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

  #ready() {
    if (this.#closed || !this.#page) throw new Error('session not running');
    this.#touch();
    return this.#page;
  }

  /** Run a history / reload / goto navigation under the one-at-a-time lock. */
  async #navigation(label, fn) {
    this.#ready();
    if (this.#navigating) return { ok: false, error: 'busy: another navigation is in progress' };
    this.#navigating = true;
    this.lastBlocked = null;
    try {
      await fn(this.#page);
      return { ok: true, url: this.#page.url() };
    } catch (err) {
      if (this.#closed) return { ok: false, error: 'session closed' };
      const blocked = this.lastBlocked ? `blocked: ${this.lastBlocked.reason} (${this.lastBlocked.url})` : null;
      return { ok: false, error: blocked ?? String(err?.message ?? err).split('\n')[0] };
    } finally {
      this.#navigating = false;
      this.#loading = null;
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
    const checked = await this.#check(target);
    if (!checked.ok) {
      this.lastBlocked = { url: target, reason: checked.reason };
      this.blockedCount++;
      return { ok: false, error: `blocked: ${checked.reason}` };
    }
    return this.#navigation('goto', async (page) => {
      this.#requestedUrl = checked.url;
      this.#loading = checked.url;
      this.#status();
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

  async resize(W, H) {
    const page = this.#ready();
    const size = BrowserSession.clampSize(W, H);
    // A frame of the old size must never be returned once resize() was called: forget it now; new ones are accepted by size only.
    if (size.W !== this.W || size.H !== this.H) this.#latest = null;
    this.W = size.W;
    this.H = size.H;
    await page.setViewportSize({ width: this.W, height: this.H });
    this.#markDirty();
  }

  async click(x, y) {
    const page = this.#ready();
    const cx = clamp(toInt(x), 0, this.W - 1);
    const cy = clamp(toInt(y), 0, this.H - 1);
    await page.mouse.click(cx, cy);
    this.#markDirty();
  }

  async scroll(x, y, dy) {
    const page = this.#ready();
    const cx = clamp(toInt(x), 0, this.W - 1);
    const cy = clamp(toInt(y), 0, this.H - 1);
    const d = clamp(toInt(dy), -LIMITS.maxWheel, LIMITS.maxWheel);
    await page.mouse.move(cx, cy);
    await page.mouse.wheel(0, d);
    this.#markDirty();
  }

  /** @returns {Promise<boolean>} false if the key name is unknown */
  async press(scratchKeyName) {
    const page = this.#ready();
    const key = mapKey(scratchKeyName);
    if (key === null) return false;
    await page.keyboard.press(key);
    this.#markDirty();
    return true;
  }

  async type(text) {
    const page = this.#ready();
    const s = String(text ?? '').slice(0, LIMITS.maxTypeLength);
    if (s === '') return;
    await page.keyboard.type(s);
    this.#markDirty();
  }

  // -------------------------------------------------------------------------------------------
  // Capture
  // -------------------------------------------------------------------------------------------

  /** One real capture through CDP (or Playwright when the CDP reply is lost): {W, H, rgb, png}. Never touches the screencast. */
  async #captureShot() {
    const page = this.#ready();
    let png;
    try {
      // CDP PNG with optimizeForSpeed: pixel-identical to page.screenshot but 1.2x to 2.1x faster (docs/perf.md section 2)
      this.#cdp ??= await this.#context.newCDPSession(page);
      // A screenshot requested while the page reloads / navigates to the same URL can lose its reply: the CDP promise then NEVER
      // settles and the whole session freezes (docs/latency-findings.md, Result 2). Give up after 3 s and use Playwright's own path.
      let timer;
      const shot = await Promise.race([
        this.#cdp.send('Page.captureScreenshot', {
          format: 'png',
          optimizeForSpeed: true,
          fromSurface: true,
          captureBeyondViewport: false,
        }),
        new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('CDP screenshot timed out')), 3000))),
      ]).finally(() => clearTimeout(timer));
      png = Buffer.from(shot.data, 'base64');
    } catch {
      png = await page.screenshot({ type: 'png', timeout: 5000, animations: 'allow', caret: 'hide' });
    }
    return { ...(await decodePng(png)), png };
  }

  /**
   * Viewport-sized RGB screenshot (3 bytes per pixel, row-major, no alpha): {W, H, rgb}.
   * In screencast mode this is the newest frame Chromium pushed (waiting briefly for one of the CURRENT viewport size after a
   * resize, `frame` = its counter); the returned `rgb` may be shared with other callers, treat it as read-only.
   */
  async screenshot() {
    this.#ready();
    if (this.#opts.screencast && !this.#scBroken) {
      for (let tries = 0; tries < 3 && !this.#closed; tries++) {
        const frame = (await this.#waitFrame(this.#opts.screencastWaitMs)) && (await this.latestFrame());
        if (frame && frame.W === this.W && frame.H === this.H) return frame; // (a resize can overtake the decode)
        if (!frame) break;
      }
      if (this.#closed) throw new Error('session closed');
      // No usable frame in time (lost, or the screencast died): take a real screenshot and start the screencast over.
      this.scStats.fallbacks++;
      this.#restartScreencast().catch(() => {});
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
    f.decoded ??= decodePng(f.png).catch((err) => {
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
        const page = this.#page;
        if (!this.#sc) {
          const cdp = await this.#context.newCDPSession(page);
          cdp.on('Page.screencastFrame', (ev) => this.#onFrame(cdp, ev));
          this.#sc = cdp;
        }
        this.#latest = null;
        // The maximum is the largest viewport we allow, so frames are never scaled down: they are exactly the viewport size.
        await this.#sc.send('Page.startScreencast', { format: 'png', maxWidth: LIMITS.maxW, maxHeight: LIMITS.maxH, everyNthFrame: 1 });
        this.#scBroken = false;
      } catch (err) {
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
    if (this.#closed || !this.#page) return;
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
    if (this.#closed || cdp !== this.#sc || this.#opts.dropFrames?.()) return;
    this.scStats.frames++;
    const png = Buffer.from(ev.data, 'base64');
    const size = pngSize(png);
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
    if (this.#closed || !this.#page || this.#scVerifying) return;
    this.#scVerifying = true;
    try {
      if (this.#scBroken) {
        await this.#restartScreencast();
        this.emit('dirty');
        return;
      }
      const sig = await this.#page.evaluate(() => `${window.__sbm | 0}|${window.scrollX}|${window.scrollY}`, undefined, { isolatedContext: false });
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
