#!/usr/bin/env node
// 4 concurrent sessions against the REAL server process (server/src/index.js, ephemeral port) with fake projects (ws clients that speak the
// protocol: handshake, `h` event, cumulative acks). The page repaints most of its pixels every 400 ms, so every session streams big frames
// all the time. RSS of the server's node process (and of the whole tree) is sampled over the run, with WS_DEFLATE off / on and SCREENCAST off / on.
//   node tools/perf2/membench.mjs [--seconds 40] [--sessions 4] [--configs off,deflate,deflate-takeover]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import WebSocket from 'ws';
import { cpuTicks, median, rssKB, sleep, startFixtures } from './lib.mjs';

const arg = (n, d) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : d);
const secs = Number(arg('seconds', 40));
const N = Number(arg('sessions', 4));
const configs = arg('configs', 'off,deflate').split(',');
const ENVS = {
  off: {},
  deflate: { WS_DEFLATE: '1' },
  screencast: { SCREENCAST: '1' },
  'deflate+screencast': { WS_DEFLATE: '1', SCREENCAST: '1' },
};
const fx = await startFixtures();

function fakeProject(port, id) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { perMessageDeflate: true });
  const st = { frames: 0, bytes: 0, closed: false, ws, ext: '' };
  let evId = 0;
  const events = [];
  const sendEv = (e) => {
    events.push(`${++evId},${e}`);
    if (events.length > 8) events.shift();
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: events.join('¦') }) + '\n');
  };
  ws.on('open', () => {
    st.ext = ws.extensions;
    ws.send(JSON.stringify({ method: 'handshake', project_id: String(1000 + id), user: 'u' }) + '\n');
    sendEv('h,1,960,672');
  });
  ws.on('message', (d) => {
    const text = d.toString();
    for (const line of text.split('\n')) {
      if (!line.includes('"☁ seq"')) continue;
      const m = JSON.parse(line);
      st.frames++;
      st.bytes += text.length;
      setTimeout(() => sendEv(`a,${m.value}`), 30); // "drawing" time
    }
  });
  ws.on('close', () => (st.closed = true));
  ws.on('error', () => (st.closed = true));
  return st;
}

async function run(name) {
  const env = { ...process.env, PORT: '0', HOST: '127.0.0.1', MAX_SESSIONS: String(N), START_URL: fx.url('/flash?ms=400'), ALLOW_PRIVATE: '1', SETTLE_MS: '600', STEALTH: process.env.STEALTH ?? '', ...ENVS[name] };
  delete env.WS_DEFLATE_DUMMY;
  if (!ENVS[name].WS_DEFLATE) delete env.WS_DEFLATE;
  if (!ENVS[name].SCREENCAST) delete env.SCREENCAST;
  const child = spawn(process.execPath, ['server/src/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let port = 0;
  let log = '';
  child.stdout.on('data', (d) => { log += d; const m = /listening on [\d.]+:(\d+)/.exec(log); if (m) port = Number(m[1]); });
  child.stderr.on('data', (d) => (log += d));
  while (!port) await sleep(50);
  const rss = (pid) => { try { return Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))[1]) / 1024; } catch { return NaN; } };
  const samples = [];
  const base = rss(child.pid);
  const t0 = Date.now();
  const clients = Array.from({ length: N }, (_, i) => fakeProject(port, i));
  const c0 = cpuTicks(child.pid);
  while (Date.now() - t0 < secs * 1000) {
    await sleep(2000);
    samples.push({ t: (Date.now() - t0) / 1000, node: rss(child.pid), tree: rssKB(child.pid) / 1024 });
  }
  const c1 = cpuTicks(child.pid);
  const frames = clients.reduce((n, c) => n + c.frames, 0);
  const bytes = clients.reduce((n, c) => n + c.bytes, 0);
  const ext = clients[0].ext;
  for (const c of clients) c.ws.close();
  await sleep(500);
  const after = rss(child.pid);
  child.kill('SIGTERM');
  await new Promise((r) => child.once('exit', r));
  const dur = (Date.now() - t0) / 1000;
  const last = samples.slice(Math.floor(samples.length / 2));
  return {
    name, ext: ext || '(none)', base, peakNode: Math.max(...samples.map((s) => s.node)), endNode: samples.at(-1).node, afterClose: after,
    medianNodeSecondHalf: median(last.map((s) => s.node)), treeMax: Math.max(...samples.map((s) => s.tree)), frames, mb: bytes / 1048576,
    nodeCpu: ((c1.node - c0.node) / 100 / secs) * 100, treeCpu: ((c1.tree - c0.tree) / 100 / secs) * 100, samples: samples.map((s) => s.node.toFixed(0)).join(' '),
  };
}

console.log(`${N} sessions, ${secs} s each, page repaints ~all pixels every 400 ms`);
console.log('| config | negotiated ws extension | server node RSS MB: start / median 2nd half / peak / after close | whole tree peak MB | frames (all sessions) | text MB to clients (uncompressed) | server node CPU % | chromium CPU % |\n|---|---|---|---|---|---|---|---|');
const all = [];
for (let r = 0; r < Number(arg('reps', 1)); r++) {
  for (const c of configs) {
    const x = await run(c);
    all.push(x);
    console.log(`| ${x.name} | ${x.ext} | ${x.base.toFixed(0)} / ${x.medianNodeSecondHalf.toFixed(0)} / ${x.peakNode.toFixed(0)} / ${x.afterClose.toFixed(0)} | ${x.treeMax.toFixed(0)} | ${x.frames} | ${x.mb.toFixed(1)} | ${x.nodeCpu.toFixed(0)} | ${x.treeCpu.toFixed(0)} |`);
    console.error(x.name, 'node RSS samples (MB):', x.samples);
  }
}
fx.close();
process.exit(0);
