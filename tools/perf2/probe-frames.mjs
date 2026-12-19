// How many screencast frames does one page change produce, and when? usage: node tools/perf2/probe-frames.mjs [minFrameMs]
import { BrowserSession, launchBrowser } from '../../server/src/session.js';
import { now, sleep, startFixtures } from './lib.mjs';
const fx = await startFixtures();
const browser = await launchBrowser();
const s = new BrowserSession({ browser, allowPrivateNetworks: true, screencast: true, screencastMinFrameMs: Number(process.argv[2] || 0) });
await s.start({ W: 960, H: 672 });
await s.navigate(fx.url('/counter?ms=100'));
await sleep(1000);
const ev = [];
s.on('dirty', () => ev.push(now()));
const st0 = { ...s.scStats };
await sleep(3000);
const tt = await s.page.evaluate(() => Object.values(window.__t), undefined, { isolatedContext: false });
const mine = tt.filter((t) => t > ev[0] - 500).slice(-12);
console.log('stats delta', Object.fromEntries(Object.entries(s.scStats).map(([k, v]) => [k, v - st0[k]])));
console.log('dirty - tick (ms) for last ticks:', ev.slice(-12).map((t) => mine.length ? (t - mine.filter((m) => m <= t).at(-1)).toFixed(0) : '?').join(' '));
await s.close(); await browser.close(); fx.close(); process.exit(0);
