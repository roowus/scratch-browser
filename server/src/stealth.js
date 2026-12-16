// "Look like an ordinary person's Chrome" profile for the remote browser.
//
// Scope: normal-browser fidelity only. We remove automation tells (the `--enable-automation` switch, `navigator.webdriver`,
// the `Runtime.enable` CDP side effect: all handled by the patchright driver, see session.js) and make everything the page
// can read about the browser tell ONE coherent story: a current stable desktop Chrome on Linux (what this machine really
// is; we do not pretend to be Windows/macOS because fonts, WebGL and input behaviour would then contradict the UA).
//
// Deliberately NOT here: CAPTCHA solving, proxy/IP rotation, behaviour randomisation or anything meant to hide abuse.
// Network reputation (data-centre or flagged home IPs) cannot be fixed in code and is not attempted.
//
// Environment: STEALTH=0 turns all of it off (stock Playwright, old UA with the ScratchBrowser token).
//   BROWSER_LOCALE (en-US) | BROWSER_TIMEZONE (the server's) | BROWSER_CHANNEL (chromium; "chrome" = installed Google Chrome)
//   WEBGL_SPOOF=1 / WEBGL_VENDOR / WEBGL_RENDERER (opt-in, see buildProfile)
//
// Everything here is pure so it can be unit-tested without a browser (see test/stealth.test.js).

import os from 'node:os';

const truthyOff = (v) => v !== undefined && /^(0|false|off|no)$/i.test(String(v).trim());

/** STEALTH=0 (or false/off/no) switches the whole feature off. Anything else, including unset, means on. */
export function stealthEnabled(env = process.env) {
  return !truthyOff(env.STEALTH);
}

export const DEFAULT_LOCALE = 'en-US';

/** The timezone of this machine (IANA name). */
export function systemTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function validTimezone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function validLocale(l) {
  if (typeof l !== 'string' || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(l)) return false;
  try {
    return Intl.getCanonicalLocales(l).length === 1;
  } catch {
    return false;
  }
}

/** navigator.languages for a primary locale, in the order a real browser configured for it usually has. */
export function languagesFor(locale) {
  const base = locale.split('-')[0].toLowerCase();
  const list = [locale];
  if (base !== 'en' && base !== locale.toLowerCase()) list.push(base);
  if (base === 'en') {
    if (locale !== 'en-US' && locale.toLowerCase() !== 'en') list.push('en-US');
    if (!list.includes('en')) list.push('en');
  } else {
    list.push('en-US', 'en');
  }
  return [...new Set(list)];
}

const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASE_VERSIONS = ['8', '99', '24'];

/**
 * navigator.userAgentData.brands exactly as Chromium itself builds them: a deliberately odd "GREASE" brand and
 * "Chromium", in a seed-dependent order (new headless Chromium reports precisely this; nothing says "Headless").
 * `full` gives the fullVersionList flavour.
 */
export function brandList(major, full = false, fullVersion = `${major}.0.0.0`) {
  const seed = Number(major);
  const grease = { brand: `Not${GREASE_CHARS[seed % GREASE_CHARS.length]}A${GREASE_CHARS[(seed + 1) % GREASE_CHARS.length]}Brand`, version: GREASE_VERSIONS[seed % 3] };
  const chromium = { brand: 'Chromium', version: String(major) };
  const list = seed % 2 === 0 ? [grease, chromium] : [chromium, grease];
  return list.map((b) => ({ brand: b.brand, version: full ? (b === grease ? `${b.version}.0.0.0` : fullVersion) : b.version }));
}

/** The "platformVersion" Chrome reports on Linux is the kernel version (major.minor.patch). */
export function linuxPlatformVersion(release = os.release()) {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(release);
  return m ? `${m[1]}.${m[2]}.${m[3] ?? 0}` : '6.0.0';
}

// What the GPU strings look like on a typical Linux desktop with an integrated Intel GPU under Chrome/ANGLE.
// Used only to replace the "SwiftShader" software-renderer strings that no real person's Chrome reports.
export const DEFAULT_WEBGL = {
  vendor: 'Google Inc. (Intel)',
  renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)',
};

/**
 * @param browserVersion  e.g. "160.0.8195.19" (browser.version())
 * @param env             environment (BROWSER_LOCALE, BROWSER_TIMEZONE, WEBGL_SPOOF=1, WEBGL_VENDOR, WEBGL_RENDERER)
 * @returns a plain object describing the whole identity; see session.js for how it is applied.
 */
export function buildProfile({ browserVersion, env = process.env, locale, timezoneId, platformVersion = linuxPlatformVersion() } = {}) {
  const full = /^\d+\.\d+\.\d+\.\d+$/.test(browserVersion ?? '') ? browserVersion : `${String(browserVersion ?? '120').split('.')[0]}.0.0.0`;
  const major = full.split('.')[0];

  const wantLocale = locale ?? env.BROWSER_LOCALE;
  const loc = validLocale(wantLocale) ? Intl.getCanonicalLocales(wantLocale)[0] : DEFAULT_LOCALE;
  const wantTz = timezoneId ?? env.BROWSER_TIMEZONE;
  const tz = validTimezone(wantTz) ? wantTz : systemTimezone();
  const languages = languagesFor(loc);

  // Chrome's "reduced" user agent: the minor/build parts are always 0 and the platform is a fixed string.
  const userAgent = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;

  // WebGL strings are only replaced on request (WEBGL_SPOOF=1, or WEBGL_VENDOR/WEBGL_RENDERER set). Replacing them is
  // visible to a detector that compares the page with a worker (workers cannot be patched), which scores worse than the
  // honest "SwiftShader" string on CreepJS; so the default is to leave them alone. Use it on hosts where a site refuses
  // software renderers outright.
  let webgl = null;
  if (/^(1|true|on|yes)$/i.test(String(env.WEBGL_SPOOF ?? '').trim()) || env.WEBGL_VENDOR || env.WEBGL_RENDERER) {
    webgl = { vendor: env.WEBGL_VENDOR || DEFAULT_WEBGL.vendor, renderer: env.WEBGL_RENDERER || DEFAULT_WEBGL.renderer };
  }

  return {
    major: Number(major),
    fullVersion: full,
    userAgent,
    platform: 'Linux x86_64',
    locale: loc,
    languages,
    acceptLanguage: languages.join(','),
    timezoneId: tz,
    // A plausible physical display; the viewport (the browser window) is whatever the Scratch player asked for.
    screen: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
    uaMetadata: {
      brands: brandList(major),
      fullVersionList: brandList(major, true, full),
      fullVersion: full,
      platform: 'Linux',
      platformVersion,
      architecture: 'x86',
      bitness: '64',
      model: '',
      mobile: false,
      wow64: false,
    },
    webgl,
  };
}

/**
 * Browser-wide command line switches for the identity. Process level on purpose: unlike Playwright's per-context
 * userAgent/locale overrides these also reach dedicated workers, cross-origin iframes and every request header, so
 * every place a page can read the identity from agrees (verified in test/stealth.test.js).
 */
export function identityArgs(profile) {
  return [`--user-agent=${profile.userAgent}`, `--lang=${profile.locale}`, `--accept-lang=${profile.acceptLanguage}`];
}

/** True if what a page sees still says "headless" (a browser started without identityArgs, or the old headless shell). */
export function looksHeadless({ userAgent = '', brands = [] } = {}) {
  return /headless/i.test(userAgent) || brands.some((b) => /headless/i.test(b.brand));
}

/** Does this session need any page-visible patch at all? (If not, nothing is injected: no JS footprint.) */
export function needsInitScript(profile, { shell = false } = {}) {
  return Boolean(profile.webgl) || shell;
}

/**
 * Script injected before any page script, only when needsInitScript() says so.
 *  * `webgl` (opt-in): the unmasked vendor/renderer strings.
 *  * `shell`: the old headless build (chrome-headless-shell) lacks what the full browser has: window.chrome, the PDF
 *    plugins, navigator.pdfViewerEnabled, and reports a connection RTT of exactly 0.
 * Replaced functions keep printing as native code.
 */
export function initScript(profile, { shell = false } = {}) {
  return `(${function stealthInit(cfg) {
    'use strict';
    try {
      const natives = new WeakMap();
      const nativeToString = Function.prototype.toString;
      const toStringProxy = new Proxy(nativeToString, {
        apply(target, thisArg, args) {
          const fake = natives.get(thisArg);
          return fake !== undefined ? fake : Reflect.apply(target, thisArg, args);
        },
      });
      natives.set(toStringProxy, nativeToString.call(nativeToString));
      Function.prototype.toString = toStringProxy;
      const disguise = (replacement, original) => {
        natives.set(replacement, nativeToString.call(original));
        return replacement;
      };
      const define = (obj, key, desc) => Object.defineProperty(obj, key, { configurable: true, enumerable: true, ...desc });

      if (cfg.webgl) {
        const UNMASKED_VENDOR = 0x9245;
        const UNMASKED_RENDERER = 0x9246;
        for (const name of ['WebGLRenderingContext', 'WebGL2RenderingContext']) {
          const proto = window[name] && window[name].prototype;
          if (!proto) continue;
          const original = proto.getParameter;
          const patched = new Proxy(original, {
            apply(target, thisArg, args) {
              const r = Reflect.apply(target, thisArg, args);
              if (args[0] === UNMASKED_VENDOR) return cfg.webgl.vendor;
              if (args[0] === UNMASKED_RENDERER) return cfg.webgl.renderer;
              return r;
            },
          });
          natives.set(patched, nativeToString.call(original));
          define(proto, 'getParameter', { value: patched, writable: true });
        }
      }

      if (cfg.shell) {
        const ni = window.NetworkInformation && window.NetworkInformation.prototype;
        const rttDesc = ni && Object.getOwnPropertyDescriptor(ni, 'rtt');
        if (rttDesc && rttDesc.get) {
          const origGet = rttDesc.get;
          define(ni, 'rtt', { get: disguise(function () { const v = Reflect.apply(origGet, this, []); return v === 0 ? 50 : v; }, origGet), set: undefined });
        }
        if (!window.chrome) {
          define(window, 'chrome', { value: { app: { isInstalled: false }, loadTimes() { return {}; }, csi() { return {}; } }, writable: true, enumerable: true, configurable: false });
        }
        if (navigator.plugins.length === 0 && window.PluginArray && window.Plugin && window.MimeType && window.MimeTypeArray) {
          const names = ['PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer', 'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'];
          const mimes = ['application/pdf', 'text/pdf'].map((type) => {
            const m = Object.create(MimeType.prototype);
            for (const [k, v] of Object.entries({ type, suffixes: 'pdf', description: 'Portable Document Format' })) define(m, k, { value: v });
            return m;
          });
          const plugins = names.map((name) => {
            const p = Object.create(Plugin.prototype);
            for (const [k, v] of Object.entries({ name, filename: 'internal-pdf-viewer', description: 'Portable Document Format', length: mimes.length })) define(p, k, { value: v });
            mimes.forEach((m, i) => define(p, i, { value: m }));
            define(p, 'item', { value: disguise(function item(i) { return mimes[i] || null; }, Plugin.prototype.item) });
            define(p, 'namedItem', { value: disguise(function namedItem(t) { return mimes.find((m) => m.type === t) || null; }, Plugin.prototype.namedItem) });
            return p;
          });
          mimes.forEach((m) => define(m, 'enabledPlugin', { value: plugins[0] }));
          const arrayLike = (proto, items, lookup) => {
            const a = Object.create(proto);
            define(a, 'length', { value: items.length });
            items.forEach((x, i) => define(a, i, { value: x }));
            define(a, 'item', { value: disguise(function item(i) { return items[i] || null; }, proto.item) });
            define(a, 'namedItem', { value: disguise(function namedItem(n) { return items.find((x) => lookup(x) === n) || null; }, proto.namedItem) });
            define(a, Symbol.iterator, { value: Array.prototype[Symbol.iterator], enumerable: false });
            return a;
          };
          const pluginArray = arrayLike(PluginArray.prototype, plugins, (x) => x.name);
          define(pluginArray, 'refresh', { value: disguise(function refresh() {}, PluginArray.prototype.refresh) });
          const mimeArray = arrayLike(MimeTypeArray.prototype, mimes, (x) => x.type);
          define(Navigator.prototype, 'plugins', { get: disguise(function () { return pluginArray; }, Object.getOwnPropertyDescriptor(Navigator.prototype, 'plugins').get), set: undefined });
          define(Navigator.prototype, 'mimeTypes', { get: disguise(function () { return mimeArray; }, Object.getOwnPropertyDescriptor(Navigator.prototype, 'mimeTypes').get), set: undefined });
          define(Navigator.prototype, 'pdfViewerEnabled', { get: disguise(function () { return true; }, Object.getOwnPropertyDescriptor(Navigator.prototype, 'pdfViewerEnabled').get), set: undefined });
        }
      }
    } catch {
      /* never break the page because of a fidelity patch */
    }
  }.toString()})(${JSON.stringify({ webgl: profile.webgl, shell })});`;
}
