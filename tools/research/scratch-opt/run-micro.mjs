#!/usr/bin/env node
// Run a micro-benchmark project (gen-micro.mjs) and print seconds per test.
// usage: node run-micro.mjs <micro.sb3> <names.json> [--rounds 3] [--query '?stuck'] [--out f.json]
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { startCloudServer } from '../../../server/src/cloud.js';
import { launchBrowser, openPlayer, sleep } from './player.mjs';
const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { rounds: { type: 'string', default: '3' }, query: { type: 'string', default: '' }, out: { type: 'string' } } });
const sb3 = fs.readFileSync(positionals[0]);
const names = JSON.parse(fs.readFileSync(positionals[1], 'utf8'));
let result = null;
const server = await startCloudServer({ port: 0, onConnection: (c) => {
  c.on('ready', () => c.send([['☁ rounds', o.rounds], ['☁ res', ''], ['☁ go', '1']]));
  c.on('set', (n, v) => { if (n === '☁ res' && v) result = String(v); });
} });
const browser = await launchBrowser();
const player = await openPlayer(browser, sb3, server.port, { query: o.query });
const t0 = Date.now();
while (!result && Date.now() - t0 < 600000) await sleep(500);
await browser.close();
await server.close();
if (!result) { console.error('no result'); process.exit(1); }
const per = {};
for (const it of result.split(';').filter(Boolean)) { const [k, v] = it.split(','); (per[k] ??= []).push(+v); }
const N = names.N;
const label = (k) => (/^\d+$/.test(k) ? names.tests[+k - 1] : /^c\d+$/.test(k) ? names.calls[+k.slice(1) - 1] : k);
const rows = Object.entries(per).map(([k, xs]) => {
  const s = [...xs].sort((a, b) => a - b);
  const isIter = /^(nw_|\d+$|c\d+$)/.test(k);
  const per1 = (x) => (isIter ? ((x / (k.startsWith('nw_') ? N / 10 : N)) * 1e9).toFixed(1) : x);
  return { test: label(k), unit: isIter ? 'ns/iter' : 's or count', min: per1(s[0]), median: per1(s[Math.floor(s.length / 2)]), n: xs.length };
});
console.table(rows);
if (o.out) fs.writeFileSync(o.out, JSON.stringify({ rows, per }, null, 1));
