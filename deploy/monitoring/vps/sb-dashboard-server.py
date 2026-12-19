#!/usr/bin/env python3
"""Scratch Browser status dashboards (VPS).

Runs as a plain host service (systemd sb-dashboard-server.service) — NOT a container,
so the public Caddy needs no new mount or container change. It reaches this server
through the docker bridge gateway IP (default 172.18.0.1), which containers use to
reach host sockets, plus loopback for local curl checks.

    handle /status*  { reverse_proxy 172.18.0.1:9098 }     # PUBLIC, static, no visitor data
    handle /private* { basic_auth ... ; reverse_proxy 172.18.0.1:9098 { header_up X-SB-Private-Token <secret> } }

TWO routes, TWO gates:

  /status*  — the PUBLIC ops page: static files from /var/www/sb-status (allowlist below).
              Must NEVER contain visitor IPs, usernames or URLs (see docs/hosting.md 6b/6d).

  /private* — the OPERATOR-ONLY visitor analytics page (docs/hosting.md 6d), generated live
              from /var/lib/sb-analytics/abuse.jsonl (the app's audit log: sessions + the
              URLs visitors browsed + the page titles they saw) and caddy-access.jsonl
              (the Caddy access-log collector).
              Gated twice: Caddy basic_auth in front of it, and THIS server refuses any
              /private request that did not arrive from Caddy (shared-secret header
              X-SB-Private-Token, set by Caddy's `header_up`; set via SB_PRIVATE_SECRET in
              the unit's EnvironmentFile). No secret configured -> /private answers 404,
              fail closed.

PRIVACY (docs/hosting.md 6d): /private shows visitors' browsing history. Operator-only:
never share it, prune the underlying logs >30 days, and keep it out of /status.
"""
import glob
import gzip
import html
import json
import os
import re
import sys
import time
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

ROOT = "/var/www/sb-status"
PORT = int(os.environ.get("SB_STATUS_PORT", "9098"))
BIND_IPS = [ip for ip in os.environ.get("SB_STATUS_BIND", "127.0.0.1,172.18.0.1").split(",") if ip]

ALLOWED = {"/", "/index.html", "/stats.json", "/history.json"}

# The operator-only gate: Caddy (and only Caddy) knows this and stamps it on proxied /private requests.
PRIVATE_SECRET = os.environ.get("SB_PRIVATE_SECRET", "").strip()

ANALYTICS = "/var/lib/sb-analytics"
CACHE_TTL = 10  # seconds the parsed abuse log is reused between /private renders
MAX_URLS_PER_SESSION = 2000  # drill-down cap (most recent kept)
MAX_CADDY_LINES = 60  # recent HTTP requests shown on the main page

# /play/<token> carries the claim token: only the first 6 characters are ever shown.
RE_PLAY_TOKEN = re.compile(r"(/play/)([A-Za-z0-9_-]+)([/?#].*)?$")


def mask_play(path_or_url):
    """/play/<token>... -> /play/<first-6>…  (the private page shows token prefixes, never whole tokens)."""
    if not path_or_url:
        return path_or_url

    def sub(m):
        n = min(6, len(m.group(2)))
        return m.group(1) + m.group(2)[:n] + "…" + (m.group(3) or "")

    return RE_PLAY_TOKEN.sub(sub, path_or_url)


def esc(s):
    return html.escape(str(s), quote=True)


def fmt_ts(ms):
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ms / 1000))


def fmt_clock(ms):
    """Time-of-day only, for the history view (a session's drill-down is one day-ish long)."""
    return time.strftime("%H:%M:%S", time.localtime((ms or 0) / 1000))


def fmt_dur(sec):
    sec = max(0, int(sec))
    if sec < 90:
        return f"{sec}s"
    if sec < 7200:
        return f"{sec // 60}m {sec % 60}s"
    return f"{sec // 3600}h {(sec % 3600) // 60}m"


def read_abuse_lines():
    """Every abuse-log line we have (live file + rotated generations, oldest first)."""
    out = []
    paths = sorted(glob.glob(os.path.join(ANALYTICS, "abuse.jsonl*")))
    for p in paths:
        try:
            if p.endswith(".gz"):
                with gzip.open(p, "rt", errors="replace") as f:
                    for line in f:
                        out.append(line)
            else:
                with open(p, "r", errors="replace") as f:
                    for line in f:
                        out.append(line)
        except OSError:
            continue
    return out


def tail_lines(path, nbytes=200_000):
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - nbytes))
            raw = f.read().decode("utf8", "replace")
        return raw.split("\n")[1 if size > nbytes else 0:]  # drop the partial first line
    except OSError:
        return []


def parse_abuse():
    """sessions: {id -> {...}}; requests: {id -> [(ts, method, url, host)]}; navs: {id -> [(ts, url, title)]}
    (files are read newest-last, the lists are returned most recent first). navs are the "nav" event
    lines the app writes when a navigation completes and the page title is known — the browser-history
    view; sessions logged by an app build before that (or with no title yet) have none."""
    sessions, requests, navs = {}, {}, {}
    for line in read_abuse_lines():
        try:
            e = json.loads(line)
        except Exception:
            continue
        sid = e.get("sessionId")
        if not sid:
            continue
        ev = e.get("event")
        if ev == "session":
            s = sessions.setdefault(sid, {})
            s.update(ts=e.get("ts"), user=e.get("user"), ip=e.get("ip"), token=e.get("token"))
            requests.setdefault(sid, [])
        elif ev == "session_end":
            s = sessions.setdefault(sid, {})
            s["end"] = e.get("ts")
        elif ev == "request":
            sessions.setdefault(sid, {})
            reqs = requests.setdefault(sid, [])
            reqs.append((e.get("ts"), e.get("method"), e.get("url"), e.get("host")))
        elif ev == "nav":
            sessions.setdefault(sid, {})
            ns = navs.setdefault(sid, [])
            ns.append((e.get("ts"), e.get("url"), e.get("title")))
    for sid, reqs in requests.items():
        reqs.reverse()  # most recent first
    for sid, ns in navs.items():
        ns.reverse()  # most recent first
    return sessions, requests, navs


CACHE = {"at": 0.0, "data": None}


def abuse_data():
    if CACHE["data"] is not None and time.time() - CACHE["at"] < CACHE_TTL:
        return CACHE["data"]
    data = parse_abuse()
    CACHE["at"] = time.time()
    CACHE["data"] = data
    return data


def caddy_entries():
    """Recent Caddy access lines (collector format), newest last -> returned newest first."""
    out = []
    for line in tail_lines(os.path.join(ANALYTICS, "caddy-access.jsonl")):
        try:
            out.append(json.loads(line))
        except Exception:
            continue
    out.reverse()
    return out


PAGE = """<!doctype html>
<html><head><meta charset="utf-8"><title>sb private analytics</title><style>
:root {{ --ink:#1c1e21; --mut:#6f7680; --line:#e8e8e4; --paper:#fbfbfa; --accent:#1a5fb4;
        --warnbg:#fbf5e4; --warnline:#e3cf94; }}
* {{ box-sizing: border-box; }}
body {{ font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0 auto;
        padding: 2.4rem 2rem 4rem; color: var(--ink); max-width: 78rem; background: var(--paper); }}
h1 {{ font-size: 1.3rem; font-weight: 650; letter-spacing: -0.012em; margin: 0 0 .35rem; }}
h2 {{ font-size: .95rem; font-weight: 650; margin: 2.4rem 0 .5rem; }}
table {{ border-collapse: collapse; width: 100%; margin-top: .2rem; }}
td, th {{ padding: .42rem .9rem .42rem 0; text-align: left; vertical-align: top;
          border-bottom: 1px solid var(--line); }}
th {{ font-size: .74rem; font-weight: 600; color: var(--mut); letter-spacing: .02em;
      border-bottom: 1px solid #d8d8d3; padding-bottom: .35rem; }}
tbody tr:hover {{ background: #f3f3f0; }}
td.n, th.n {{ text-align: right; font-variant-numeric: tabular-nums; }}
td.num {{ text-align: right; font-variant-numeric: tabular-nums; font-weight: 600; }}
code, .mono {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .82rem; }}
.warn {{ background: var(--warnbg); border: 1px solid var(--warnline); border-radius: 6px;
         padding: .55rem .85rem; max-width: 58rem; font-size: .84rem; color: #5c5230; margin-top: 1.1rem; }}
a {{ color: var(--accent); text-decoration: none; }}
a:hover {{ text-decoration: underline; text-underline-offset: 2px; }}
a.u {{ word-break: break-all; }}
.mut {{ color: var(--mut); }}
.stat {{ font-variant-numeric: tabular-nums; font-weight: 650; }}
.s-ok {{ color: #3d7a3d; }} .s-warn {{ color: #a06a1f; }}
::selection {{ background: #ffe8cc; }}
</style></head><body>
<h1>Scratch Browser — private visitor analytics</h1>
<div class="warn"><b>Operator-only.</b> This page shows what visitors browsed (URLs), their
session usernames (self-reported Scratch/TurboWarp names) and IP addresses. Never share it or
its screenshots. Prune the underlying logs at {analytics_dir} to &gt;30 days. The public
<a href="/status">/status</a> page must never contain any of this (checked: no IPs, usernames or
URLs there). See docs/hosting.md §6d.</div>

<h2>Traffic today ({today})</h2>
<table>
<tr><th>sessions served</th><th>unique client IPs (caddy)</th><th>top 10 hosts visited</th></tr>
<tr><td class="stat">{sessions_today}</td><td class="stat">{unique_ips}</td>
<td>{top_hosts}</td></tr>
</table>

<h2>Recent sessions (last {n_sessions}, newest first)</h2>
<table>
<tr><th>start</th><th>user</th><th>IP (proxy)</th><th>client IP (caddy)</th><th>token</th><th class="n">duration</th><th class="n">requests</th><th>last page</th><th></th></tr>
{session_rows}
</table>

<h2>Recent HTTP requests at Caddy (last {n_caddy})</h2>
<table>
<tr><th>time</th><th>remote IP</th><th>method</th><th>path</th><th class="n">status</th><th>user agent</th></tr>
{caddy_rows}
</table>
<p class="mut">Collected by sb-caddylog.timer from the Caddy container's stdout access log
(host scratch-browser.roow.us only); /play tokens are masked to their first 6 characters.</p>

<h2>Retention / housekeeping</h2>
<ul>
<li>abuse.jsonl: logrotate daily / 25 MB, keep 4 (copytruncate). The app writes it with
    ABUSE_LOG_MAX_BYTES=0, so logrotate is the only rotator.</li>
<li>caddy-access.jsonl: logrotate daily, keep 4 (copytruncate).</li>
<li>Suggested: prune (delete) generations older than 30 days — browsing history should not
    outlive its usefulness. A weekly <code>find /var/lib/sb-analytics -name '*.gz' -mtime +30 -delete</code>
    (plus the .1 files) is enough.</li>
</ul>
</body></html>"""

DRILL = """<!doctype html>
<html><head><meta charset="utf-8"><title>sb session {sid}</title><style>
:root {{ --ink:#1c1e21; --mut:#6f7680; --line:#e8e8e4; --paper:#fbfbfa; --accent:#1a5fb4; }}
* {{ box-sizing: border-box; }}
body {{ font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0 auto;
        padding: 2.4rem 2rem 4rem; color: var(--ink); max-width: 78rem; background: var(--paper); }}
h1 {{ font-size: 1.3rem; font-weight: 650; letter-spacing: -0.012em; margin: 0 0 1.2rem; }}
table {{ border-collapse: collapse; width: 100%; margin-top: .2rem; }}
td, th {{ padding: .42rem .9rem .42rem 0; text-align: left; vertical-align: top;
          border-bottom: 1px solid var(--line); }}
th {{ font-size: .74rem; font-weight: 600; color: var(--mut); letter-spacing: .02em;
      border-bottom: 1px solid #d8d8d3; padding-bottom: .35rem; }}
tbody tr:hover {{ background: #f3f3f0; }}
td.n {{ text-align: right; font-variant-numeric: tabular-nums; }}
code, .mono {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .82rem; }}
a {{ color: var(--accent); text-decoration: none; }}
a:hover {{ text-decoration: underline; text-underline-offset: 2px; }}
a.u {{ word-break: break-all; }}
.back {{ font-size: .85rem; margin-bottom: 1rem; }}
::selection {{ background: #ffe8cc; }}
</style></head><body>
<p class="back"><a href="/private">&larr; all sessions</a></p>
<h1>Session {sid}</h1>
<table>
<tr><th>start</th><td>{start}</td></tr>
<tr><th>end</th><td>{end}</td></tr>
<tr><th>user (self-reported)</th><td>{user}</td></tr>
<tr><th>IP (proxy)</th><td>{ip}</td></tr>
<tr><th>client IP (caddy, via token link)</th><td>{client_ips}</td></tr>
<tr><th>token (first 6)</th><td class="mono">{token}</td></tr>
<tr><th class="n">requests sent out</th><td class="n">{count}</td></tr>
</table>
<h2>{history_heading}{cap_note}</h2>
<table>
{history_head}
{history_rows}
</table>
</body></html>"""


def client_ips_for(token, start_ms, end_ms, caddy):
    """Real visitor IPs from the caddy access log, joined by the /play/<token> link (first 6 chars)."""
    if not token:
        return "—"
    seen = []
    for e in caddy:
        ts = e.get("ts") or 0
        if start_ms and ts < start_ms / 1000 - 120:
            continue
        if end_ms and ts > end_ms / 1000 + 30:
            continue
        p = e.get("path") or ""
        if p.startswith(f"/play/{token[:6]}") or p.startswith("/play/" + str(token)[:6]):
            ip = e.get("remote_ip")
            if ip and ip not in seen:
                seen.append(ip)
    return ", ".join(seen) if seen else "—"


def trunc(s, n=40):
    s = str(s or "")
    return s if len(s) <= n else s[: n - 1] + "…"


def render_private(session_id=None):
    sessions, requests, navs = abuse_data()
    caddy = caddy_entries()
    if session_id is not None:
        s = sessions.get(session_id, {})
        start, end = s.get("ts"), s.get("end")
        # Browser-history view: the app's "nav" lines (time, page title, URL). Sessions logged by an
        # older app build (or with no title captured yet) fall back to the raw request lines.
        history = navs.get(session_id, [])[:MAX_URLS_PER_SESSION]
        if history:
            heading = "History (most recent first)"
            head = "<tr><th>time</th><th>page</th></tr>"
            rows = []
            for ts, url, title in history:
                rows.append(f"<tr><td class='mono'>{esc(fmt_clock(ts))}</td>"
                            f"<td><b>{esc(title or '(untitled)')}</b><br>"
                            f"<span class='mono u'>{esc(mask_play(url or ''))}</span></td></tr>")
            empty = "<tr><td colspan=2>none</td></tr>"
        else:
            heading = "URLs visited (most recent first)"
            head = "<tr><th>time</th><th>method</th><th>URL</th></tr>"
            reqs = requests.get(session_id, [])[:MAX_URLS_PER_SESSION]
            rows = []
            for ts, method, url, host in reqs:
                rows.append(f"<tr><td class='mono'>{esc(fmt_ts(ts) if ts else '?')}</td>"
                            f"<td>{esc(method or '')}</td>"
                            f"<td><a class='u'>{esc(mask_play(url or ''))}</a></td></tr>")
            empty = "<tr><td colspan=3>none</td></tr>"
        cap_note = "" if len(history if history else requests.get(session_id, [])) < MAX_URLS_PER_SESSION \
            else f" (capped at {MAX_URLS_PER_SESSION})"
        return DRILL.format(
            sid=esc(session_id), start=esc(fmt_ts(start) if start else "?"),
            end=esc(fmt_ts(end) + f" ({fmt_dur((end or time.time() * 1000) - (start or time.time() * 1000))})"
                  if end else "running"),
            user=esc(s.get("user") or "—"), ip=esc(s.get("ip") or "—"),
            client_ips=esc(client_ips_for(s.get("token"), start, end, caddy)),
            token=esc(s.get("token") or "—"), count=len(requests.get(session_id, [])),
            cap_note=cap_note, history_heading=heading, history_head=head,
            history_rows="\n".join(rows) or empty)

    now_ms = time.time() * 1000
    today = time.strftime("%Y-%m-%d")
    day_start = time.mktime(time.strptime(today, "%Y-%m-%d")) * 1000
    recent = sorted(
        ((sid, s) for sid, s in sessions.items() if s.get("ts")),
        key=lambda kv: kv[1]["ts"], reverse=True)[:50]
    rows = []
    for sid, s in recent:
        start, end = s.get("ts"), s.get("end")
        dur = fmt_dur(((end or now_ms) - start) / 1000) + ("" if end else " (running)")
        last_navs = navs.get(sid, [])
        # newest nav is first (reversed); an untitled page falls back to its url
        last_page = trunc((last_navs[0][2] or last_navs[0][1]) if last_navs else "", 40)
        rows.append(
            f"<tr><td class='mono'>{esc(fmt_ts(start))}</td><td>{esc(s.get('user') or '—')}</td>"
            f"<td class='mono'>{esc(s.get('ip') or '—')}</td>"
            f"<td class='mono'>{esc(client_ips_for(s.get('token'), start, end, caddy))}</td>"
            f"<td class='mono'>{esc(s.get('token') or '—')}</td>"
            f"<td class='n'>{esc(dur)}</td>"
            f"<td class='n'>{len(requests.get(sid, []))}</td>"
            f"<td class='mut'>{esc(last_page)}</td>"
            f"<td><a href='/private/session/{esc(sid)}'>URLs</a></td></tr>")

    today_sessions = sum(1 for _, s in sessions.items() if (s.get("ts") or 0) >= day_start)
    today_ips = {e.get("remote_ip") for e in caddy
                 if (e.get("ts") or 0) * 1000 >= day_start and e.get("remote_ip")}
    host_counts = {}
    for sid, reqs in requests.items():
        for ts, _m, _u, host in reqs:
            if ts and ts >= day_start and host:
                host_counts[host] = host_counts.get(host, 0) + 1
    top = sorted(host_counts.items(), key=lambda kv: -kv[1])[:10]
    top_html = "<br>".join(f"<a class='u'>{esc(h)}</a> <span class='n'>({c})</span>" for h, c in top) or "—"

    crows = []
    for e in caddy[:MAX_CADDY_LINES]:
        ua = e.get("user_agent") or ""
        status = int(e.get("status") or 0)
        scls = "s-ok" if 200 <= status < 300 else ("s-warn" if status >= 400 else "")
        crows.append(f"<tr><td class='mono'>{esc(time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(e.get('ts') or 0)))}</td>"
                     f"<td class='mono'>{esc(e.get('remote_ip') or '?')}</td><td>{esc(e.get('method') or '')}</td>"
                     f"<td class='mono'><a class='u'>{esc(mask_play(e.get('path') or ''))}</a></td>"
                     f"<td class='n {scls}'>{esc(e.get('status') or '')}</td>"
                     f"<td class='mono'>{esc(ua[:80])}</td></tr>")

    return PAGE.format(
        analytics_dir=esc(ANALYTICS), today=today, sessions_today=today_sessions,
        unique_ips=len(today_ips), top_hosts=top_html, n_sessions=len(recent),
        session_rows="\n".join(rows) or "<tr><td colspan=9>no sessions logged yet</td></tr>",
        n_caddy=min(len(caddy), MAX_CADDY_LINES),
        caddy_rows="\n".join(crows) or "<tr><td colspan=6>none</td></tr>")


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    # ---- the operator-only gate: only requests that Caddy proxied (and authenticated) get through
    def private_allowed(self):
        if not PRIVATE_SECRET:
            return False
        return self.headers.get("X-SB-Private-Token") == PRIVATE_SECRET

    def do_GET(self):
        path = self.path.split("?")[0].split("#")[0]
        if path == "/private" or path == "/private/" or path.startswith("/private/session/"):
            if not self.private_allowed():
                # 404, not 403: do not confirm the route exists to whoever bypassed Caddy
                self.send_error(404)
                return
            sid = None
            m = re.match(r"^/private/session/([A-Za-z0-9]+)$", path)
            if m:
                sid = m.group(1)
            body = render_private(sid).encode("utf8")
            self.send_response(200)
            self.send_header("content-type", "text/html; charset=utf-8")
            self.send_header("cache-control", "no-store")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        # Caddy forwards the public path (/status/...) verbatim; strip the prefix.
        if path == "/status" or path == "/status/":
            path = "/"
        elif path.startswith("/status/"):
            path = path[len("/status"):]
        if path not in ALLOWED:
            self.send_error(404)
            return
        self.path = path                   # super().do_GET() serves from self.path
        super().do_GET()

    def do_HEAD(self):
        self.do_GET()

    def log_message(self, fmt, *args):    # keep the journal terse
        sys.stderr.write("sb-dashboard: " + (fmt % args) + "\n")


def serve_on(ip):
    srv = ThreadingHTTPServer((ip, PORT), Handler)
    srv.daemon_threads = True
    return srv


def main():
    servers = []
    for ip in BIND_IPS:
        try:
            servers.append(serve_on(ip))
            sys.stderr.write(f"sb-dashboard: listening on {ip}:{PORT}\n")
        except OSError as e:
            # A bind that fails (e.g. the docker bridge gateway moved after a network
            # recreation) is logged loudly but must not take loopback down with it.
            sys.stderr.write(f"sb-dashboard: cannot bind {ip}:{PORT}: {e}\n")
    if not servers:
        sys.exit(1)
    try:
        for s in servers[1:]:
            import threading
            threading.Thread(target=s.serve_forever, daemon=True).start()
        servers[0].serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
