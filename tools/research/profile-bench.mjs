#!/usr/bin/env node
// CPU-profile the renderer main thread while a bench project runs; prints top self-time functions.
// usage: node profile-bench.mjs <bench.sb3> [--secs 40]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '../node_modules/playwright/index.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { secs: { type: 'string', default: '40' } } });
const sb3 = fs.readFileSync(positionals[0]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cors = { 'access-control-allow-origin': '*' };
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
await context.addInitScript({ path: path.join(here, 'gl-probe.js') });
await context.route('https://trampoline.turbowarp.org/api/projects/*', (route) =>
  route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ id: 1000000002, title: 'bench', description: '', instructions: '', visibility: 'visible', public: true, comments_allowed: true, is_published: true, author: { id: 1, username: 'tester', scratchteam: false, history: { joined: '2020-01-01T00:00:00.000Z' }, profile: { id: null, images: {} } }, image: '', images: {}, history: { created: '2020-01-01T00:00:00.000Z', modified: '2020-01-01T00:00:00.000Z', shared: '2020-01-01T00:00:00.000Z' }, stats: { views: 0, loves: 0, favorites: 0, remixes: 0 }, remix: { parent: null, root: null }, project_token: 'faketoken' }) }));
await context.route('https://projects.scratch.mit.edu/*', (route) => route.fulfill({ status: 200, contentType: 'application/octet-stream', headers: cors, body: sb3 }));
const page = await context.newPage();
await page.goto('https://turbowarp.org/1000000002/embed', { waitUntil: 'load' });
await page.locator('canvas').first().waitFor({ state: 'visible', timeout: 60000 });
await sleep(1500);
const cdp = await context.newCDPSession(page);
await cdp.send('Profiler.enable');
await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
await cdp.send('Profiler.start');
await page.locator('[class*=green-flag_green-flag_]').first().click();
await sleep(+o.secs * 1000);
const { profile } = await cdp.send('Profiler.stop');
const self = new Map();
const byId = new Map(profile.nodes.map((n) => [n.id, n]));
const total = profile.timeDeltas.reduce((a, b) => a + b, 0);
profile.samples.forEach((id, i) => {
  const n = byId.get(id);
  const cf = n.callFrame;
  const key = `${cf.functionName || '(anon)'} ${cf.url.split('/').pop().slice(0, 40)}:${cf.lineNumber}`;
  self.set(key, (self.get(key) || 0) + profile.timeDeltas[i]);
});
const rows = [...self].sort((a, b) => b[1] - a[1]).slice(0, 25);
console.log('total profiled ms', Math.round(total / 1000));
for (const [k, v] of rows) console.log(String(Math.round(v / 1000)).padStart(7), 'ms', k);
await browser.close();
