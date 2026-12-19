// Browser-fingerprint control: real Chromium, the same session cookie, a page-context WebSocket
// to clouddata.scratch.mit.edu (real browser TLS + Origin). If THIS write lands where the python
// and node-ws writes did not, the client stack is the differentiator; if it also fails, the drop
// is account-level or project-level, not stack-level.
//
// Usage: node phase2_browser_control.mjs <project-id> [ws-var-name]
// Uses the playwright package from the manta-2 checkout and the CDP browser already on :9223,
// or launches its own chromium.

import fs from 'node:fs';
import path from 'node:path';

const REPO = '/home/lewis/orca/workspaces/scratch-browser/manta-2/server';
const { chromium } = await import(path.join(REPO, 'node_modules/playwright/index.mjs'));

const pid = process.argv[2] ?? '654937628';
const varName = process.argv[3] ?? '☁ pytest';
const sid = fs.readFileSync(process.env.SESSION_FILE ?? '/tmp/sb-env-session.txt', 'utf8').trim().replace(/^"|"$/g, '');
const value = '55' + String(Date.now() % 10000000).padStart(8, '0');

const browser = await chromium.connectOverCDP('http://127.0.0.1:9223');
const ctx = browser.contexts()[0] ?? (await browser.newContext());
await ctx.addCookies([{ name: 'scratchsessionsid', value: sid, domain: '.scratch.mit.edu', path: '/', secure: true, httpOnly: true }]);
const page = await ctx.newPage();
await page.goto(`https://scratch.mit.edu/projects/${pid}/`, { waitUntil: 'domcontentloaded', timeout: 45000 });
await page.waitForTimeout(2000);
const who = await page.evaluate(async () => {
  const r = await fetch('/session/', { headers: { 'X-Requested-With': 'XMLHttpRequest' } });
  if (!r.ok) return 'HTTP ' + r.status;
  const d = await r.json();
  return d.user ? d.user.username : 'no-user';
});
console.log('signed in as (per /session/):', who);

const result = await page.evaluate(({ pid, varName, value }) => new Promise((resolve) => {
  const ws = new WebSocket('wss://clouddata.scratch.mit.edu');
  const log = [];
  ws.onopen = () => {
    log.push('open');
    ws.send(JSON.stringify({ method: 'handshake', user: process.env.WS_USER ?? 'BigBoyStudios798', project_id: String(pid) }) + '\n');
    setTimeout(() => {
      ws.send(JSON.stringify({ method: 'set', user: process.env.WS_USER ?? 'BigBoyStudios798', project_id: String(pid), name: varName, value }) + '\n');
      log.push('sent ' + varName + '=' + value);
    }, 800);
  };
  ws.onmessage = (m) => log.push('recv ' + String(m.data).slice(0, 100));
  ws.onerror = () => log.push('error');
  ws.onclose = (e) => log.push('close ' + e.code);
  setTimeout(() => { try { ws.close(); } catch {} resolve(log); }, 6000);
}), { pid, varName, value });
console.log('page-context WS:', result);
await page.close();

const res = await fetch(`https://clouddata.scratch.mit.edu/logs?projectid=${pid}&limit=10&offset=0`);
const events = await res.json();
console.log('log:', events.map((e) => [e.name, e.value, e.user]));
console.log(events.some((e) => e.value === value) ? `BROWSER WRITE LANDED (${value})` : `BROWSER WRITE DID NOT LAND (${value})`);
process.exit(0);
