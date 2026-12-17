// Helpers for tools/perf2 (capture mode and compression benchmarks). Nothing here edits server/src.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PF_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'perf', 'fixtures');

export const now = () => performance.timeOrigin + performance.now();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : NaN);
export const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((a.length * p) / 100))] : NaN);
export const f1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : '-');
export const f0 = (v) => (Number.isFinite(v) ? v.toFixed(0) : '-');
export const loadavg = () => os.loadavg().map((v) => v.toFixed(1)).join(' ');

/** Total CPU ticks (utime+stime, 100/s) of this process and all its descendants (the Chromium tree) from /proc. */
export function cpuTicks(rootPid = process.pid) {
  const procs = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const rest = st.slice(st.lastIndexOf(')') + 2).split(' ');
      procs.set(Number(d), { ppid: Number(rest[1]), ticks: Number(rest[11]) + Number(rest[12]) });
    } catch {
      /* gone */
    }
  }
  const mine = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, p] of procs) if (!mine.has(pid) && mine.has(p.ppid)) (mine.add(pid), (grew = true));
  }
  let node = 0;
  let tree = 0;
  for (const pid of mine) (pid === rootPid ? (node += procs.get(pid)?.ticks ?? 0) : (tree += procs.get(pid)?.ticks ?? 0));
  return { node, tree };
}

/** Resident memory (KB) of this process and its descendants. */
export function rssKB(rootPid = process.pid) {
  const procs = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const rest = st.slice(st.lastIndexOf(')') + 2).split(' ');
      procs.set(Number(d), { ppid: Number(rest[1]), rss: Number(rest[21]) * 4 });
    } catch {
      /* gone */
    }
  }
  const mine = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, p] of procs) if (!mine.has(pid) && mine.has(p.ppid)) (mine.add(pid), (grew = true));
  }
  let sum = 0;
  for (const pid of mine) sum += procs.get(pid)?.rss ?? 0;
  return sum;
}

/** Own-process RSS in MB (Node only, not Chromium). */
export const selfRssMB = () => process.memoryUsage().rss / 1048576;

// ------------------------------------------------------------------------------ fixture pages
// A 24-bit marker (id) is painted as the background colour of a 20x20 box at the top left: the server reads pixel (5,5) to know which
// state a capture shows, and the page records the wall-clock time at which it set it.
const MARK = `<div id=m style="position:absolute;left:0;top:0;width:20px;height:20px"></div>`;
const setMark = `const mark=(id)=>{m.style.background='rgb('+((id>>16)&255)+','+((id>>8)&255)+','+(id&255)+')';(window.__t=window.__t||{})[id]=performance.timeOrigin+performance.now()};`;
const BODY = 'body{margin:0;background:#fff;font:16px sans-serif}';
const LOREM = Array.from({ length: 40 }, (_, i) => `<div style="padding:1px 24px">${i + 1}. lorem ipsum dolor sit amet consectetur adipiscing elit ${'sed do eiusmod tempor '.repeat(2)}</div>`).join('');

export const PAGES = {
  // counter: a number and a coloured box change every ?ms (default 100); marker = tick id
  '/counter': (q) => `<!doctype html><meta charset=utf-8><style>${BODY}#n{position:absolute;left:40px;top:60px;font:bold 64px monospace;color:#c0392b}#b{position:absolute;left:400px;top:60px;width:80px;height:80px}</style>${MARK}<div id=n>0</div><div id=b></div><div style="position:absolute;top:200px">${LOREM}</div><script>${setMark}let n=0;setInterval(()=>{n++;document.getElementById('n').textContent=n;b.style.background=n%2?'#e67e22':'#2980b9';mark(n)},${Number(q.get('ms') || 100)})</script>`,
  // spinner: a CSS animation, no DOM mutations at all
  '/spinner': () => `<!doctype html><meta charset=utf-8><style>${BODY}@keyframes r{to{transform:rotate(360deg)}}#s{position:absolute;left:200px;top:100px;width:120px;height:120px;border:12px solid #ddd;border-top-color:#3498db;border-radius:50%;animation:r 1s linear infinite}</style><div id=s></div><div style="position:absolute;top:300px">${LOREM}</div>`,
  // typing: the input's value length is the marker
  '/typing': () => `<!doctype html><meta charset=utf-8><style>${BODY}input{position:absolute;left:30px;top:80px;width:600px;font:24px monospace}</style>${MARK}<input id=i autofocus><div style="position:absolute;top:200px">${LOREM}</div><script>${setMark}i.addEventListener('input',()=>mark(i.value.length))</script>`,
};

/** The page served at /load?id=N&chunks=K: marker colour N from the first byte of <body>, a long streamed list, K chunks 80 ms apart. */
function loadPage(q, res) {
  const id = Number(q.get('id') || 1);
  const color = `rgb(${(id >> 16) & 255},${(id >> 8) & 255},${id & 255})`;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.write(`<!doctype html><meta charset=utf-8><style>${BODY}</style><div style="position:absolute;left:0;top:0;width:20px;height:20px;background:${color}"></div><h1 style="margin:40px 24px">page ${id}</h1>`);
  let k = 0;
  const chunks = Number(q.get('chunks') || 3);
  const t = setInterval(() => {
    res.write(LOREM.repeat(4).replace(/lorem/g, `lorem${id}`));
    if (++k >= chunks) {
      clearInterval(t);
      res.end('<p>end</p>');
    }
  }, 80);
}

PAGES['/flash'] = (q) => `<!doctype html><meta charset=utf-8><style>${BODY}</style><body id=b><div style="padding:0">${LOREM}${LOREM}</div><script>let n=0;setInterval(()=>{n++;document.body.style.background=n%2?'#fdf6e3':'#eef3ff';document.body.style.color=n%2?'#333':'#115'},${Number(q.get('ms') || 400)})</script>`;

export function startFixtures() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/load') return loadPage(u.searchParams, res);
      if (u.pathname.startsWith('/pf/')) { // tools/perf/fixtures/*
        const f = path.join(PF_DIR, path.basename(u.pathname));
        if (!fs.existsSync(f)) return void res.writeHead(404).end('nf');
        return void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(fs.readFileSync(f));
      }
      const page = PAGES[u.pathname];
      if (!page) return void res.writeHead(404).end('nf');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page(u.searchParams));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, url: (p) => `http://127.0.0.1:${srv.address().port}${p}`, close: () => srv.close() }));
  });
}

export const markerAt = (rgb, W) => {
  const p = (5 * W + 5) * 3;
  return (rgb[p] << 16) | (rgb[p + 1] << 8) | rgb[p + 2];
};
