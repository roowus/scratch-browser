#!/usr/bin/env python3
"""Tiny static file server for the Scratch Browser status dashboard (VPS).

Runs as a plain host service (systemd sb-dashboard-server.service) — NOT a container,
so the public Caddy needs no new mount or container change. It reaches this server
through the docker bridge gateway IP (default 172.18.0.1), which containers use to
reach host sockets, plus loopback for local curl checks.

    handle /status* { reverse_proxy 172.18.0.1:9098 }   # added to the Caddy site block

Serves only the fixed allowlist of files from /var/www/sb-status; no directory
listing, no secrets.
"""
import os
import socket
import sys
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

ROOT = "/var/www/sb-status"
PORT = int(os.environ.get("SB_STATUS_PORT", "9098"))
BIND_IPS = [ip for ip in os.environ.get("SB_STATUS_BIND", "127.0.0.1,172.18.0.1").split(",") if ip]

ALLOWED = {"/", "/index.html", "/stats.json", "/history.json"}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def do_GET(self):
        path = self.path.split("?")[0].split("#")[0]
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
