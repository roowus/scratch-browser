// Capture REAL frames for the compression benchmarks: render pages with BrowserSession, diff with server/src/diff.js, encode with
// server/src/codec.js and wrap each payload in the exact WebSocket text message CloudConnection.send() produces.
// Saves /tmp/perf2-frames/<page>.json = [{kind, runs, text}] and returns the same.   usage: node tools/perf2/frames.mjs [--refresh]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserSession, closeBrowser } from '../../server/src/session.js';
import { diffToRuns, fullFrameRuns } from '../../server/src/diff.js';
import { encodeFrames } from '../../server/src/codec.js';
import { sleep, startFixtures } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const FRAME_DIR = path.join(os.tmpdir(), 'perf2-frames');

/** The text message CloudConnection.send([['☁ f0', payload], ['☁ seq', n]]) writes. */
export const wireMessage = (payload, seq) =>
  [['☁ f0', payload], ['☁ seq', seq]].map(([name, value]) => JSON.stringify({ method: 'set', name, value: String(value) })).join('\n');

const W = 960, H = 672;
const OVERLAY = (n) => {
  let o = document.getElementById('__ov');
  if (!o) {
    o = document.createElement('div');
    o.id = '__ov';
    o.style.cssText = 'position:fixed;right:20px;top:20px;font:bold 40px monospace;background:#fff;color:#c00;padding:6px;z-index:9999';
    document.body.appendChild(o);
  }
  o.textContent = String(n);
};

async function render(sess, url, label) {
  await sess.navigate(url);
  await sleep(2500); // load + settle (images, fonts)
  const msgs = [];
  let seq = 0;
  let prev = null;
  const grab = async (kind, clear = false) => {
    const shot = await sess.screenshot();
    const runs = clear || !prev ? fullFrameRuns(shot.rgb, shot.W, shot.H) : diffToRuns(prev, shot.rgb, shot.W, shot.H);
    const payloads = encodeFrames({ W: shot.W, H: shot.H, runs, clear: clear || !prev });
    for (const p of payloads) msgs.push({ kind, runs: runs.length, digits: p.length, text: wireMessage(p, ++seq) });
    prev = shot.rgb;
    return runs.length;
  };
  const log = [];
  log.push(`${label} full ${await grab('full', true)} runs`);
  for (let i = 1; i <= 3; i++) {
    await sess.page.evaluate(OVERLAY, i * 111, { isolatedContext: false }).catch(() => {});
    await sleep(150);
    log.push(`small ${await grab('small')} runs`);
  }
  for (let i = 0; i < 3; i++) {
    await sess.scroll(W / 2, H / 2, 100);
    await sleep(700);
    log.push(`scroll ${await grab('scroll')} runs`);
  }
  console.error(log.join(' | '));
  return msgs;
}

export async function captureFrames({ refresh = false } = {}) {
  fs.mkdirSync(FRAME_DIR, { recursive: true });
  const fx = await startFixtures();
  const pages = {
    hackernews: 'https://news.ycombinator.com/',
    wikipedia: 'https://en.wikipedia.org/wiki/Scratch_(programming_language)',
    fixture: `file-less`,
  };
  const out = {};
  const sess = new BrowserSession({ allowPrivateNetworks: true, pollMs: 0 });
  let started = false;
  try {
    for (const [name, url] of Object.entries(pages)) {
      const f = path.join(FRAME_DIR, `${name}.json`);
      if (!refresh && fs.existsSync(f)) {
        out[name] = JSON.parse(fs.readFileSync(f, 'utf8'));
        continue;
      }
      if (!started) (await sess.start({ W, H }), (started = true));
      const u = name === 'fixture' ? `http://127.0.0.1:${fx.port}/pf/long.html` : url;
      try {
        out[name] = await render(sess, u, name);
        fs.writeFileSync(f, JSON.stringify(out[name]));
      } catch (err) {
        console.error(`could not render ${name}: ${err.message}`);
      }
    }
  } finally {
    await sess.close();
    fx.close();
    await closeBrowser();
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const o = await captureFrames({ refresh: process.argv.includes('--refresh') });
  for (const [n, m] of Object.entries(o)) console.log(n, m.map((x) => `${x.kind}:${(x.text.length / 1024).toFixed(0)}KB`).join(' '));
  process.exit(0);
}
void here;
