// Minimal implementation of the Scratch/TurboWarp cloud-variable WebSocket protocol,
// with per-connection state (no shared rooms) so every client gets a private session.
//
// Protocol reference: https://github.com/TurboWarp/cloud-server/blob/master/doc/protocol.md
//   client -> server  {"method":"handshake","project_id":"..","user":".."}   (first message)
//   client -> server  {"method":"set"|"create","name":"☁ x","value":".."}
//   client -> server  {"method":"rename"|"delete", ...}
//   server -> client  {"method":"set","name":"☁ x","value":".."}  (several per frame, "\n"-separated)

import { EventEmitter } from 'node:events';
import http from 'node:http';
import { WebSocketServer } from 'ws';

const CLOSE_GENERIC = 4000;

/** Liveness defaults; overridable per server (tests use short values). Two missed pongs = client gone (sleep, dropped wifi). */
const PING_INTERVAL_MS = 20_000;
const PING_TIMEOUT_MS = 45_000;

/**
 * Coerce a cloud value to the string the protocol expects, or null when it is not a primitive.
 * JSON can carry objects with a non-callable own `toString`, and plain `String(value)` would then throw
 * ("Cannot convert object to primitive value") from inside a WebSocket message handler, taking the whole
 * server process down. Malformed values must only affect their own connection.
 */
function cloudString(value) {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
    case 'bigint':
      return String(value);
    default:
      return null;
  }
}

/** One connected project. Emits 'ready' ({projectId,user}), 'set' (name,value), 'close'. */
export class CloudConnection extends EventEmitter {
  constructor(ws, request, { pingIntervalMs = PING_INTERVAL_MS, pingTimeoutMs = PING_TIMEOUT_MS } = {}) {
    super();
    this.pingIntervalMs = pingIntervalMs;
    this.pingTimeoutMs = pingTimeoutMs;
    this.ws = ws;
    this.request = request;
    // The visitor's IP address, from the upgrade request's socket (abuse.js audit log). Proxy-agnostic
    // on purpose: behind a TLS proxy this is the proxy's address unless the operator also reads a
    // forwarded header — the raw socket address is the one that cannot be spoofed by the client.
    this.remoteIp = request?.socket?.remoteAddress ?? null;
    this.ready = false;
    this.projectId = null;
    this.user = null;
    /** Last known value of every variable, from either side. */
    this.vars = new Map();

    // A malformed message (or a listener throwing on one) must close only this connection, never the process.
    ws.on('message', (data, isBinary) => {
      try {
        this.#onMessage(data, isBinary);
      } catch {
        this.#fail('invalid message');
      }
    });
    ws.on('close', () => {
      try {
        this.emit('close');
      } catch {
        /* a close listener must not crash the server either */
      }
    });
    ws.on('error', () => {}); // 'close' follows; nothing else to do
    // Half-open sockets (client slept / dropped wifi) never emit 'close' on their own and would hold the session slot for
    // hours. Ping periodically; if nothing (not even a pong) comes back within the timeout, terminate.
    this.#lastSeen = Date.now();
    ws.on('pong', () => (this.#lastSeen = Date.now()));
    this.#pingTimer = setInterval(() => {
      if (ws.readyState !== ws.OPEN) return this.#stopLiveness();
      if (Date.now() - this.#lastSeen > this.pingTimeoutMs) {
        this.ws.terminate(); // fires 'close' -> the session and its slot are freed
        return;
      }
      ws.ping();
    }, this.pingIntervalMs);
    this.#pingTimer.unref?.();
  }

  #pingTimer = null;
  #lastSeen = Date.now();

  #stopLiveness() {
    clearInterval(this.#pingTimer);
    this.#pingTimer = null;
  }

  /**
   * Push variable updates to the project. `updates` is an object or an iterable of
   * [name, value] pairs. All updates travel in ONE WebSocket frame, and the client
   * applies a frame's updates in a single task, so a reader never sees a half-applied
   * batch. Put the "frame ready" variable last.
   */
  send(updates) {
    if (this.ws.readyState !== this.ws.OPEN) return false;
    const pairs = Symbol.iterator in Object(updates) ? updates : Object.entries(updates);
    const lines = [];
    for (const [name, value] of pairs) {
      const v = cloudString(value);
      if (v === null) continue; // internal values are strings, but never serialise an invalid one
      this.vars.set(name, v);
      lines.push(JSON.stringify({ method: 'set', name, value: v }));
    }
    if (lines.length === 0) return true;
    this.ws.send(lines.join('\n'));
    return true;
  }

  close(code = 1000, reason = '') {
    this.#stopLiveness();
    try {
      this.ws.close(code, reason);
    } catch {
      /* already closing */
    }
  }

  #fail(reason) {
    this.close(CLOSE_GENERIC, reason);
  }

  #onMessage(data, isBinary) {
    if (isBinary) return this.#fail('binary frames not supported');
    // The Scratch client appends "\n" to each message; tolerate batching anyway.
    for (const line of data.toString('utf8').split('\n')) {
      if (line === '') continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return this.#fail('invalid json');
      }
      if (msg === null || typeof msg !== 'object') return this.#fail('invalid message');
      if (!this.#handle(msg)) return;
    }
  }

  #handle(msg) {
    if (!this.ready) {
      if (msg.method !== 'handshake') {
        this.#fail('expected handshake');
        return false;
      }
      this.projectId = cloudString(msg.project_id ?? '');
      this.user = cloudString(msg.user ?? '');
      if (this.projectId === null || this.user === null) {
        this.#fail('invalid handshake');
        return false;
      }
      this.ready = true;
      this.emit('ready', { projectId: this.projectId, user: this.user });
      return true;
    }
    switch (msg.method) {
      case 'set':
      case 'create': {
        if (typeof msg.name !== 'string' || msg.name.length === 0 || msg.name.length > 256) {
          this.#fail('invalid variable name');
          return false;
        }
        const value = cloudString(msg.value);
        if (value === null) return true; // invalid value: ignore
        this.vars.set(msg.name, value);
        this.emit('set', msg.name, value);
        return true;
      }
      case 'rename':
        if (typeof msg.name !== 'string' || typeof msg.new_name !== 'string') {
          this.#fail('invalid rename');
          return false;
        }
        if (this.vars.has(msg.name)) {
          this.vars.set(msg.new_name, this.vars.get(msg.name));
          this.vars.delete(msg.name);
        }
        return true;
      case 'delete':
        if (typeof msg.name !== 'string') {
          this.#fail('invalid delete');
          return false;
        }
        this.vars.delete(msg.name);
        return true;
      case 'handshake':
        this.#fail('duplicate handshake');
        return false;
      default:
        this.#fail('unknown method');
        return false;
    }
  }
}

/**
 * permessage-deflate settings used when `perMessageDeflate: true` is passed to startCloudServer (WS_DEFLATE=1 in index.js).
 * Chosen from the measurements in docs/capture-and-compression.md (real frames of Hacker News, Wikipedia and a local page):
 *  * a 1 MB frame message shrinks to 0.29 MB (3.5x) at level 1 with a 1 KB window; level 6 gets 4.1x but costs 3 to 5x the CPU;
 *  * threshold 1024: input events, acks and tiny diffs are not worth a zlib call;
 *  * serverMaxWindowBits 10: pixel runs only repeat at short distances, so a 1 KB window compresses 11% better than the 32 KB default
 *    and needs less memory (negotiated with the browser: `server_max_window_bits=10`);
 *  * concurrencyLimit 2: ws runs zlib on libuv's thread pool; at most 2 compressions run at a time (the rest queue), which bounds the CPU
 *    and memory burst when several sessions send a full frame together;
 *  * serverNoContextTakeover: every message is compressed on its own and the compressor is freed right after, so nothing stays allocated
 *    per connection and nothing fragments (the cloud-server README warning). Keeping the context gave no better ratio on this data
 *    (consecutive frames are far apart, and a diff has little in common with the previous one). clientNoContextTakeover: the same for the
 *    tiny client -> server messages.
 */
export const DEFLATE_DEFAULTS = Object.freeze({
  threshold: 1024,
  concurrencyLimit: 2,
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
  serverMaxWindowBits: 10,
  zlibDeflateOptions: Object.freeze({ level: 1 }),
});

/** false -> false; true -> DEFLATE_DEFAULTS; an object overrides the defaults (zlibDeflateOptions is merged one level deep). */
export function deflateOptions(v) {
  if (!v) return false;
  if (v === true) return { ...DEFLATE_DEFAULTS, zlibDeflateOptions: { ...DEFLATE_DEFAULTS.zlibDeflateOptions } };
  return { ...DEFLATE_DEFAULTS, ...v, zlibDeflateOptions: { ...DEFLATE_DEFAULTS.zlibDeflateOptions, ...v.zlibDeflateOptions } };
}

/**
 * Start a cloud server. `perMessageDeflate` (default false): true, or an options object, turns on WebSocket compression for
 * messages to the browser (see DEFLATE_DEFAULTS). `onConnection(conn)` is called when a socket connects (before its
 * handshake); listen for `conn.on('ready', ...)` to start talking to it.
 * Resolves to { wss, port, close() }.
 */
export function startCloudServer({
  port = 9080,
  host = '127.0.0.1',
  onConnection,
  httpHandler,
  perMessageDeflate = false,
  pingIntervalMs = PING_INTERVAL_MS,
  pingTimeoutMs = PING_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    // One port for both: WebSocket upgrades go to the cloud protocol, plain HTTP requests go to `httpHandler`
    // (used to serve the player page from the same origin, so the page can connect back to where it came from).
    const handler = httpHandler ?? ((req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' });
      res.end('This is a cloud-variable WebSocket server.\n');
    });
    const httpServer = http.createServer((req, res) => {
      try {
        handler(req, res);
      } catch {
        // A request handler bug must fail this request, not the whole server.
        try {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('internal error\n');
        } catch {
          res.destroy();
        }
      }
    });
    // noServer + manual upgrade routing: other WebSocket services may share this port (the audio side channel at /audio);
    // everything else (the player's cloud connection) is the cloud protocol.
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: 1 << 20, // client->server messages are tiny (input events)
      perMessageDeflate: deflateOptions(perMessageDeflate), // off by default: can cause memory fragmentation on Linux (see cloud-server README)
    });
    httpServer.on('upgrade', (req, socket, head) => {
      const path = (req.url ?? '/').split('?')[0];
      if (path === '/audio') return; // an audio-route listener (attachAudioHub) handles it; none registered: the socket dies below
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
    httpServer.once('error', reject);
    httpServer.once('listening', () => {
      httpServer.off('error', reject);
      // A runtime server error must not become an unhandled 'error' event (which terminates Node).
      httpServer.on('error', (err) => console.error(`[cloud] http server error: ${err?.message ?? err}`));
      wss.on('error', (err) => console.error(`[cloud] websocket server error: ${err?.message ?? err}`));
      wss.on('connection', (ws, request) => {
        try {
          onConnection?.(new CloudConnection(ws, request, { pingIntervalMs, pingTimeoutMs }));
        } catch {
          // A failing session initialiser must not take down every other connection.
          try {
            ws.close(CLOSE_GENERIC, 'internal error');
          } catch {
            /* already closing */
          }
        }
      });
      const actualPort = httpServer.address().port;
      resolve({
        wss,
        httpServer,
        port: actualPort,
        close: () =>
          new Promise((res) => {
            for (const client of wss.clients) client.terminate();
            wss.close(() => httpServer.close(() => res()));
            httpServer.closeAllConnections?.();
          }),
      });
    });
    httpServer.listen(port, host);
  });
}
