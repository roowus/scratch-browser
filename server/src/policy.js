// URL safety for a hosted, multi-user browser server (SSRF protection).
//
// Threat: anybody who can open the Scratch project can make this server fetch arbitrary URLs. They must
// not be able to reach loopback, the LAN, or cloud metadata endpoints (169.254.169.254) through us.
//
// IMPORTANT, read before relying on this module:
//  * `checkUrl` only judges ONE url. Redirects and subresources (images, scripts, iframes, XHR/fetch,
//    WebSockets...) are fresh requests and MUST each be checked too. BrowserSession (session.js) does this
//    with a context-wide `route` handler that calls `checkUrl` for every request, including every redirect hop.
//  * DNS rebinding is only PARTLY mitigated. We resolve the host ourselves and reject if ANY address is
//    blocked, but Chromium resolves again when it connects, so an attacker-controlled DNS server can answer
//    differently the second time (TOCTOU). Per-request re-checking narrows but does not close the window
//    (and the short resolution cache below widens it slightly). The robust fix is network-level: run the
//    server in a network namespace / container whose egress firewall drops private ranges and metadata IPs.
//    Treat this module as defence in depth, not the only wall.
//  * Chromium also has its own resolver features (DoH, hosts file, proxy settings). Run it without a proxy.

import dns from 'node:dns/promises';
import net from 'node:net';

export const SEARCH_URL = 'https://duckduckgo.com/?q=';
export const MAX_URL_LENGTH = 8192;

// ---------------------------------------------------------------------------------------------
// IP classification
// ---------------------------------------------------------------------------------------------

// [base, prefixLength] IPv4 ranges that are never allowed.
const BLOCKED_V4 = [
  ['0.0.0.0', 8], // "this network", 0.0.0.0 reaches localhost on Linux
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + 255.255.255.255 broadcast
];

function v4ToInt(s) {
  const p = s.split('.').map(Number);
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

const BLOCKED_V4_INT = BLOCKED_V4.map(([base, len]) => {
  const mask = len === 0 ? 0 : (0xffffffff << (32 - len)) >>> 0;
  return [(v4ToInt(base) & mask) >>> 0, mask];
});

function isBlockedV4Int(n) {
  for (const [base, mask] of BLOCKED_V4_INT) if (((n & mask) >>> 0) === base) return true;
  return false;
}

/** Expand an IPv6 string to 8 16-bit groups, or null. Handles "::" and an embedded dotted IPv4 tail. */
function parseV6(s) {
  let str = s;
  const pct = str.indexOf('%'); // zone id, e.g. fe80::1%eth0
  if (pct >= 0) str = str.slice(0, pct);
  if (str.startsWith('[') && str.endsWith(']')) str = str.slice(1, -1);
  if (!net.isIPv6(str)) return null;
  let tail = [];
  const lastColon = str.lastIndexOf(':');
  if (str.includes('.')) {
    const v4 = str.slice(lastColon + 1);
    if (!net.isIPv4(v4)) return null;
    const n = v4ToInt(v4);
    tail = [n >>> 16, n & 0xffff];
    str = str.slice(0, lastColon + 1) + '0:0';
  }
  const [head, rest, extra] = str.split('::');
  if (extra !== undefined) return null;
  const h = head ? head.split(':') : [];
  const r = rest === undefined ? null : rest ? rest.split(':') : [];
  let groups;
  if (r === null) {
    groups = h;
  } else {
    const fill = 8 - h.length - r.length;
    if (fill < 0) return null;
    groups = [...h, ...Array(fill).fill('0'), ...r];
  }
  if (groups.length !== 8) return null;
  const out = groups.map((g) => parseInt(g, 16));
  if (out.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  if (tail.length) {
    out[6] = tail[0];
    out[7] = tail[1];
  }
  return out;
}

const v4FromGroups = (hi, lo) => (((hi << 16) | lo) >>> 0);

function isBlockedV6(g) {
  const [a, b, c, d, e, f, g6, g7] = g;
  const embedded = v4FromGroups(g6, g7);
  const firstFiveZero = a === 0 && b === 0 && c === 0 && d === 0 && e === 0;
  if (firstFiveZero && f === 0) return true; // ::, ::1, and deprecated IPv4-compatible ::a.b.c.d (never legitimate)
  if (firstFiveZero && f === 0xffff) return isBlockedV4Int(embedded); // IPv4-mapped ::ffff:a.b.c.d
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return isBlockedV4Int(embedded); // NAT64 64:ff9b::/96
  if (a === 0x64 && b === 0xff9b && c === 1) return true; // 64:ff9b:1::/48 local-use NAT64
  if (a === 0x2002) return isBlockedV4Int(v4FromGroups(b, c)); // 6to4 embeds the v4 address
  if (a === 0x2001 && b === 0) return true; // Teredo
  if (a === 0x2001 && b === 0xdb8) return true; // documentation
  if (a === 0x0100 && b === 0 && c === 0 && d === 0) return true; // discard-only 100::/64
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((a & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((a & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/**
 * Parse the exotic IPv4 spellings that browsers accept (decimal "2130706433", hex "0x7f.1", octal "0177.0.0.1",
 * short "127.1") by asking the WHATWG URL parser, which canonicalises them exactly like Chromium does.
 * Returns the canonical dotted quad or null if `s` is not a numeric host.
 */
function canonicalV4(s) {
  if (!/^[0-9a-fx.]+$/i.test(s) || !/^(0x[0-9a-f]*|[0-9])/i.test(s)) return null;
  try {
    const h = new URL(`http://${s}/`).hostname;
    return net.isIPv4(h) ? h : null;
  } catch {
    return null;
  }
}

/**
 * true if `ip` (a string) is NOT safe to connect to. Accepts IPv4/IPv6 literals (optionally bracketed, with zone id)
 * and the exotic IPv4 spellings. Anything it cannot parse as an IP address returns true (fail closed).
 */
export function isBlockedAddress(ip) {
  if (typeof ip !== 'string') return true;
  const s = ip.trim();
  if (net.isIPv4(s)) return isBlockedV4Int(v4ToInt(s));
  const g = parseV6(s);
  if (g) return isBlockedV6(g);
  const v4 = canonicalV4(s);
  if (v4) return isBlockedV4Int(v4ToInt(v4));
  return true;
}

// ---------------------------------------------------------------------------------------------
// Host name classification
// ---------------------------------------------------------------------------------------------

const BLOCKED_SUFFIXES = ['localhost', 'internal', 'local', 'localdomain', 'home.arpa', 'lan', 'intranet', 'corp', 'private'];

/** true for host names that must never be fetched regardless of DNS (checked before resolving). */
export function isBlockedHostname(host) {
  const h = host.toLowerCase().replace(/\.+$/, '');
  if (h === '') return true;
  if (!h.includes('.')) return true; // single label: resolves via the host's search domains / hosts file
  return BLOCKED_SUFFIXES.some((suf) => h === suf || h.endsWith('.' + suf));
}

// ---------------------------------------------------------------------------------------------
// DNS
// ---------------------------------------------------------------------------------------------

/** Default resolver: every A/AAAA address of the host. */
export async function defaultResolve(hostname) {
  const res = await dns.lookup(hostname, { all: true, verbatim: true });
  return res.map((r) => r.address);
}

/**
 * Wrap a resolver with a tiny TTL cache (sessions load pages with dozens of subresources from the same hosts).
 * Failures are not cached. A longer TTL widens the DNS-rebinding window, so keep it short.
 */
export function cachedResolver(resolve = defaultResolve, ttlMs = 10_000, maxEntries = 500) {
  const cache = new Map();
  return (host) => {
    const now = Date.now();
    const hit = cache.get(host);
    if (hit && hit.expires > now) return hit.promise;
    const promise = Promise.resolve(resolve(host));
    cache.set(host, { promise, expires: now + ttlMs });
    promise.catch(() => cache.delete(host));
    if (cache.size > maxEntries) cache.delete(cache.keys().next().value);
    return promise;
  };
}

// ---------------------------------------------------------------------------------------------
// URL check
// ---------------------------------------------------------------------------------------------

/**
 * Decide whether the server may fetch `urlString`. Never throws.
 * @param {string} urlString
 * @param {{resolve?: (host:string)=>Promise<Array<string|{address:string}>>, allowPrivate?: boolean}} [opts]
 *   resolve: injectable DNS (tests). allowPrivate: skip host / address checks (TESTS ONLY; scheme and
 *   credential checks still apply).
 * @returns {Promise<{ok:true,url:string,hostname:string,addresses?:string[]}|{ok:false,reason:string}>}
 *   `url` is the normalised href; `addresses` are the checked IPs (the connection should be PINNED to one of them to
 *   avoid a second, different DNS answer; absent only with allowPrivate for host names).
 */
export async function checkUrl(urlString, { resolve = defaultResolve, allowPrivate = false } = {}) {
  const no = (reason) => ({ ok: false, reason });
  if (typeof urlString !== 'string') return no('not a string');
  const text = urlString.trim();
  if (text === '' || text.length > MAX_URL_LENGTH) return no('invalid length');

  let url;
  try {
    url = new URL(text);
  } catch {
    return no('invalid url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return no(`scheme not allowed: ${url.protocol}`);
  if (url.username !== '' || url.password !== '' || /^[a-z][a-z0-9+.-]*:(\/|\\){2}[^/\\?#]*@/i.test(text)) {
    return no('credentials in url');
  }
  const hostOf = url.hostname;
  const okWith = (addresses) => ({ ok: true, url: url.href, hostname: hostOf.replace(/^\[|\]$/g, ''), addresses });
  if (allowPrivate) return net.isIP(hostOf.replace(/^\[|\]$/g, '')) ? okWith([hostOf.replace(/^\[|\]$/g, '')]) : okWith(undefined);

  // WHATWG canonicalised the host: decimal/hex/octal/short IPv4 are now dotted quads, IPv6 is compressed lowercase.
  let host = url.hostname;
  if (host === '') return no('empty host');

  if (host.startsWith('[')) {
    // IPv6 literal
    return isBlockedAddress(host) ? no('blocked address') : okWith([host.slice(1, -1)]);
  }
  if (net.isIPv4(host)) {
    return isBlockedAddress(host) ? no('blocked address') : okWith([host]);
  }
  host = host.replace(/\.+$/, '');
  if (host.includes('..') || host.startsWith('.')) return no('invalid host');
  if (isBlockedHostname(host)) return no('blocked host name');

  let addrs;
  try {
    addrs = await resolve(host);
  } catch {
    return no('could not resolve host');
  }
  if (!Array.isArray(addrs) || addrs.length === 0) return no('could not resolve host');
  const list = [];
  for (const a of addrs) {
    const addr = typeof a === 'string' ? a : a?.address;
    if (isBlockedAddress(addr)) return no('host resolves to a blocked address');
    list.push(addr);
  }
  return okWith(list);
}

// ---------------------------------------------------------------------------------------------
// Address-bar input
// ---------------------------------------------------------------------------------------------

export function searchUrl(query) {
  return SEARCH_URL + encodeURIComponent(query);
}

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
// Schemes without "//" that a user could type; passed through so checkUrl rejects them (instead of searching for them).
const OPAQUE_SCHEME_RE = /^(javascript|data|file|about|blob|view-source|chrome|chrome-extension|ftp|mailto|tel|ws|wss):/i;

/**
 * Turn what the user typed into a URL: keep explicit URLs, add https:// to things that look like a host
 * ("example.com/x", "localhost:3000", "1.2.3.4"), and turn everything else into a search.
 * The result is NOT safe yet: always run it through `checkUrl`.
 * @returns {string|null} null for empty input
 */
export function normaliseInput(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (t === '') return null;
  if (SCHEME_RE.test(t) || OPAQUE_SCHEME_RE.test(t)) return t;
  if (!/\s/.test(t) && looksLikeHost(t)) return 'https://' + t;
  return searchUrl(t);
}

function looksLikeHost(t) {
  const m = /^(\[[0-9a-f:.]+\]|[^\s/?#:@\\]+)(:\d{1,5})?([/?#].*)?$/i.exec(t);
  if (!m) return false;
  const host = m[1];
  if (host.startsWith('[')) return true;
  if (host.toLowerCase() === 'localhost') return true;
  if (!/^[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+\.?$/u.test(host)) return false;
  const labels = host.replace(/\.$/, '').split('.');
  const last = labels[labels.length - 1];
  if (/^\d+$/.test(last)) return labels.length === 4 && labels.every((l) => /^\d{1,3}$/.test(l)); // dotted quad only
  return /^\p{L}[\p{L}\p{N}-]*$/u.test(last);
}
