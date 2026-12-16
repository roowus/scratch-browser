#!/usr/bin/env node
// TCP delay proxy for latency experiments. Sits between the TurboWarp player and the cloud server (the player's
// `cloud_host=ws://127.0.0.1:<proxy port>`), so WebSocket traffic in BOTH directions gets
//   * a base one-way latency plus uniform jitter (+/- jitterMs),
//   * occasional stalls: with probability stallProb per chunk (default: roughly one stall per `stallEveryMs`) the direction
//     is frozen for stallMs. Chunks are never reordered, so a stall delays everything behind it (like TCP head-of-line blocking).
// Bytes are forwarded unparsed (a WebSocket frame may be split or merged exactly as on a real link).
//
// Library:  const p = await startDelayProxy({ targetPort, latencyMs: 80, jitterMs: 40, stallMs: 300, stallEveryMs: 4000 });
//           p.port, p.setProfile({latencyMs, ...}), p.stats, await p.close()
// CLI:      node tools/live/delayproxy.mjs --target 9080 [--listen 0] [--latency 80] [--jitter 40] [--stall 300] [--stall-every 4000]
//             [--down-kbps N --up-kbps N] (bandwidth, KiB/s, 0 = unlimited)
//             [--up-latency N --down-latency N] to make the two directions different (client->server is "up")
import net from 'node:net';
import { fileURLToPath } from 'node:url';

// downKBps / upKBps (0 = unlimited) serialises the bytes of one direction: a chunk occupies the link for len / bandwidth, which is
// what makes an 8 MB full frame take seconds on a real WAN link (latency alone does not model that).
const DEFAULTS = { latencyMs: 0, jitterMs: 0, stallMs: 0, stallEveryMs: 4000, upLatencyMs: null, downLatencyMs: null, downKBps: 0, upKBps: 0 };

class Pipe {
  /** Copies bytes from `from` to `to`, releasing each chunk at its due time, never before an earlier chunk. */
  constructor(from, to, dir, proxy) {
    this.from = from;
    this.to = to;
    this.dir = dir; // 'up' (player -> server) or 'down'
    this.proxy = proxy;
    this.queue = [];
    this.lastDue = 0;
    this.timer = null;
    this.ended = false;
    from.on('data', (buf) => this.#push(buf));
    from.on('end', () => {
      this.ended = true;
      this.#flushSoon();
    });
  }

  #push(buf) {
    const p = this.proxy.profile;
    const now = performance.now();
    const base = (this.dir === 'up' ? p.upLatencyMs : p.downLatencyMs) ?? p.latencyMs;
    let delay = base + (Math.random() * 2 - 1) * p.jitterMs;
    if (p.stallMs > 0 && now >= this.nextStallAt()) {
      delay += p.stallMs;
      this.proxy.stats.stalls++;
      this.stallDue = now + (p.stallEveryMs > 0 ? -Math.log(1 - Math.random()) * p.stallEveryMs : Infinity); // exponential gaps
    }
    const kbps = (this.dir === 'up' ? p.upKBps : p.downKBps) || 0;
    let start = now;
    if (kbps > 0) {
      start = Math.max(now, this.linkFree ?? 0);
      this.linkFree = start + (buf.length / (kbps * 1024)) * 1000;
      start = this.linkFree; // the last byte has left the sender when linkFree is reached
    }
    const due = Math.max(this.lastDue, start + Math.max(0, delay));
    this.lastDue = due;
    this.queue.push({ due, buf });
    this.proxy.stats[this.dir + 'Bytes'] += buf.length;
    this.#flushSoon();
  }

  nextStallAt() {
    this.stallDue ??= performance.now() + (this.proxy.profile.stallEveryMs > 0 ? -Math.log(1 - Math.random()) * this.proxy.profile.stallEveryMs : Infinity);
    return this.stallDue;
  }

  #flushSoon() {
    if (this.timer) return;
    const head = this.queue[0];
    if (!head) {
      if (this.ended) this.to.end();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      const now = performance.now();
      while (this.queue.length && this.queue[0].due <= now + 0.5) {
        const { buf } = this.queue.shift();
        if (!this.to.destroyed) this.to.write(buf);
      }
      this.#flushSoon();
    }, Math.max(0, head.due - performance.now()));
  }

  stop() {
    clearTimeout(this.timer);
    this.queue = [];
  }
}

export function startDelayProxy({ targetPort, targetHost = '127.0.0.1', port = 0, host = '127.0.0.1', ...profile } = {}) {
  const proxy = {
    profile: { ...DEFAULTS, ...profile },
    stats: { connections: 0, upBytes: 0, downBytes: 0, stalls: 0 },
    setProfile(p) {
      Object.assign(proxy.profile, p);
    },
  };
  const sockets = new Set();
  const server = net.createServer((client) => {
    proxy.stats.connections++;
    const upstream = net.connect(targetPort, targetHost);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    const pipes = [new Pipe(client, upstream, 'up', proxy), new Pipe(upstream, client, 'down', proxy)];
    sockets.add(client).add(upstream);
    const kill = () => {
      for (const p of pipes) p.stop();
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on('error', kill).on('close', kill);
    upstream.on('error', kill).on('close', kill);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      proxy.port = server.address().port;
      proxy.close = () =>
        new Promise((res) => {
          for (const s of sockets) s.destroy();
          server.close(() => res());
        });
      resolve(proxy);
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { parseArgs } = await import('node:util');
  const { values: o } = parseArgs({
    options: {
      target: { type: 'string' },
      listen: { type: 'string', default: '0' },
      latency: { type: 'string', default: '80' },
      jitter: { type: 'string', default: '40' },
      stall: { type: 'string', default: '300' },
      'stall-every': { type: 'string', default: '4000' },
      'down-kbps': { type: 'string', default: '0' },
      'up-kbps': { type: 'string', default: '0' },
      'up-latency': { type: 'string' },
      'down-latency': { type: 'string' },
    },
  });
  if (!o.target) {
    console.error('usage: delayproxy.mjs --target <port> [--listen <port>] [--latency ms] [--jitter ms] [--stall ms] [--stall-every ms]');
    process.exit(2);
  }
  const p = await startDelayProxy({
    targetPort: Number(o.target),
    port: Number(o.listen),
    latencyMs: Number(o.latency),
    jitterMs: Number(o.jitter),
    stallMs: Number(o.stall),
    stallEveryMs: Number(o['stall-every']),
    downKBps: Number(o['down-kbps']),
    upKBps: Number(o['up-kbps']),
    upLatencyMs: o['up-latency'] === undefined ? null : Number(o['up-latency']),
    downLatencyMs: o['down-latency'] === undefined ? null : Number(o['down-latency']),
  });
  console.log(`delay proxy on 127.0.0.1:${p.port} -> ${o.target}  ${JSON.stringify(p.profile)}`);
}
