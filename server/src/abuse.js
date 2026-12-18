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
//    request plus one line per session start/end. See the long header comment on createAbuseLog
//    for what it stores and what it deliberately does not.

/** Where abuse reports should go: env ABUSE_CONTACT, or the honest default. */
export function abuseContact() {
  const v = String(process.env.ABUSE_CONTACT ?? '').trim();
  return v || 'the operator of this service';
}

/** The Via header value every outbound page request carries (see the file comment). */
export function viaValue(contact = abuseContact()) {
  return `ScratchBrowser/1.5 (claim-gated proxy; report abuse to ${contact})`;
}
