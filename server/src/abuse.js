// Abuse attribution (docs/hosting.md, section "Abuse attribution and response").
//
// 1. EGRESS MARKING (this file, viaValue): every outbound page request of every session carries
//
//      Via: ScratchBrowser/1.5 (claim-gated proxy; report abuse to <ABUSE_CONTACT>)
//      X-Scratch-Browser-Session: <sessionId>
//
//    so a site that receives abuse can see the requests came from a hosted Scratch Browser and
//    tell the operator WHICH session to look at (the operator correlates the session id to the
//    visitor through the audit log below, or through the connection log). The user-agent is left
//    alone: it stays the ordinary-Chromium identity stealth.js builds.
//
//    ABUSE_CONTACT (a URL or mailto:) names where a victim should report abuse; the default is
//    the honest "the operator of this service".
//
// 2. THE AUDIT LOG (createAbuseLog, below): an opt-in JSONL forensics log, one line per page
//    request, one "nav" line per completed navigation (with the page's title, for the operator's
//    browser-history view) and one line per session start/end. See the long header comment on
//    createAbuseLog for what it stores and what it deliberately does not.

import fs from 'node:fs';

/** Where abuse reports should go: env ABUSE_CONTACT, or the honest default. */
export function abuseContact() {
  const v = String(process.env.ABUSE_CONTACT ?? '').trim();
  return v || 'the operator of this service';
}

/** The Via header value every outbound page request carries (see the file comment). */
export function viaValue(contact = abuseContact()) {
  return `ScratchBrowser/1.5 (claim-gated proxy; report abuse to ${contact})`;
}

/**
 * The opt-in abuse audit log (env ABUSE_LOG=<path>; index.js creates it). ONE JSON object per line:
 *
 *   {"event":"session","sessionId":"k3x9f","user":"somevisitor","token":"AbC12x","ip":"203.0.113.7","ts":1730000000000}
 *   {"event":"request","sessionId":"k3x9f","user":"somevisitor","host":"victim.example","method":"GET","url":"https://victim.example/spam","via":true,"ip":"203.0.113.7","ts":1730000000123}
 *   {"event":"nav","sessionId":"k3x9f","url":"https://victim.example/spam","title":"Victim - all about spam","ts":1730000001500}
 *   {"event":"session_end","sessionId":"k3x9f","user":"somevisitor","ts":1730000600000}
 *
 * It exists for ONE purpose: after an abuse report (the victim's timestamp + URL), correlate the
 * request to the session and the session to the visitor (the self-reported TurboWarp username from
 * the cloud handshake + the first 6 characters of the claim token), then terminate (docs/hosting.md).
 *
 * PRIVACY — read before enabling. The log is a record of what visitors DID with the browser, and it
 * is deliberately minimal: no cookies, no request/response bodies, no auth headers. But a full URL
 * is still browsing history: every session's requests land in the SAME file, so a deployment that
 * turns ABUSE_LOG on records where ALL of its visitors browsed, not just the eventual abuser. That
 * is the accepted trade-off — the log is OFF by default, opt-in per deployment, the operator is the
 * only reader, and on an abuse report only the relevant excerpts (one sessionId) should be handed
 * over, never the whole file. Rotate by size (maxBytes -> path.1, one generation) and delete old
 * generations on a schedule you can defend. If your jurisdiction or your users expect browsing
 * privacy, leave it off and correlate through the Via header + the connection console log instead.
 *
 * Never lets a logging failure take the server down: every write is best-effort.
 *
 * @param filePath where the JSONL is appended
 * @param maxBytes rotate to filePath.1 when the file would exceed this (default 25 MB; 0 = never rotate
 *   here — for deployments that hand the file to logrotate/copytruncate instead)
 */
export const ABUSE_LOG_MAX_BYTES = 25 * 1024 * 1024;

/** Handshake usernames are attacker-chosen strings; keep them short in the log. */
const capUser = (u) => (typeof u === 'string' ? u.slice(0, 100) : u);

/** Page titles are page-chosen strings (<title>); keep them short in the nav lines. */
const capTitle = (t) => (typeof t === 'string' ? t.slice(0, 200) : t);

/**
 * The visitor's IP (the ws connection's socket remote address, cloud.js remoteIp). IPv4-mapped IPv6
 * ("::ffff:203.0.113.7", what Node reports on dual-stack listeners) is collapsed to the plain IPv4
 * so the log reads the same either way; anything but a string is null.
 */
const normIp = (ip) => (typeof ip === 'string' && ip ? ip.replace(/^::ffff:/, '') : null);

export function createAbuseLog(filePath, { maxBytes = ABUSE_LOG_MAX_BYTES, now = Date.now } = {}) {
  let fd = null;
  const open = () => {
    if (fd === null) fd = fs.openSync(filePath, 'a');
  };
  const rotate = () => {
    if (!maxBytes || fs.fstatSync(fd).size < maxBytes) return; // maxBytes 0 = never rotate here (external logrotate owns the file)
    fs.closeSync(fd);
    fd = null;
    try {
      fs.renameSync(filePath, `${filePath}.1`); // one generation: the previous one is overwritten
    } catch {
      /* a failed rotation must not stop the logging */
    }
    open();
  };
  const write = (line) => {
    try {
      open();
      rotate();
      fs.writeSync(fd, line + '\n');
    } catch {
      try {
        if (fd !== null) fs.closeSync(fd);
      } catch {}
      fd = null; // reopen (or re-rotate) on the next line
    }
  };
  return {
    /** One line when a connection is admitted (the handshake `user` is known then). */
    sessionStart({ sessionId, user, token, ip }) {
      write(
        JSON.stringify({
          event: 'session',
          sessionId,
          user: capUser(user),
          token: typeof token === 'string' && token ? token.slice(0, 6) : null,
          ip: normIp(ip),
          ts: now(),
        }),
      );
    },
    /** One line per page request that was actually sent out (policy-passed; data:/blob: never logged). */
    request({ sessionId, user, host, method, url, via, ip }) {
      write(
        JSON.stringify({
          event: 'request',
          sessionId,
          user: capUser(user),
          host,
          method,
          url,
          via: via === true,
          ip: normIp(ip),
          ts: now(),
        }),
      );
    },
    /**
     * One line per completed navigation, written when the page's title is known (session.js logs it
     * from the title refresh after the load events): the browser-history view of the operator's
     * /private page reads these. The url is the committed page URL read together with the title, so
     * the pair always belongs to the same navigation (redirects resolve to the final URL). Not every
     * request line has a nav (subresources never do), and a reload of an unchanged page is deduped
     * (same url + title as the previous nav = no line).
     */
    nav({ sessionId, url, title }) {
      write(JSON.stringify({ event: 'nav', sessionId, url, title: capTitle(title), ts: now() }));
    },
    /** One line when the connection (and with it the browser session) ends. */
    sessionEnd({ sessionId, user }) {
      write(JSON.stringify({ event: 'session_end', sessionId, user: capUser(user), ts: now() }));
    },
    close() {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
        fd = null;
      }
    },
  };
}
