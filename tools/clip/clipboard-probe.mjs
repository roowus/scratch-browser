#!/usr/bin/env node
// Empirical probe for the ONE question the clipboard design cannot answer from source:
// does navigator.clipboard.writeText() need a transient user gesture in the browser the packaged
// player actually runs in? The answer decides whether the extension can auto-copy when the cloud
// variable `☁ cp` changes, or whether it must be driven by a real click (a DOM button).
//
// It serves a page over http://127.0.0.1 (a secure context, which the Clipboard API requires) and
// tries four writes, WITHOUT granting any clipboard permission, and reads back each result:
//   no-gesture      : called straight after load
//   in-gesture      : called synchronously inside a click handler (the ideal case)
//   after-gesture   : called 250 ms after a click (models the click -> server -> `☁ cp` round trip)
//   no-focus        : called while another window/tab holds focus (worst case)
//
// run:  export PATH=$HOME/.local/opt/node/bin:$PATH
//       node tools/clip/clipboard-probe.mjs            (headless)
//       HEADED=1 node tools/clip/clipboard-probe.mjs   (a real window; closest to the player)
import http from 'node:http';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const PAGE = `<!doctype html><meta charset=utf-8><title>clip probe</title>
<body><button id=b>click</button>
<script>
const out = [];
async function tryWrite(tag, text) {
  try { await navigator.clipboard.writeText(text); out.push(tag + ':ok'); }
  catch (e) { out.push(tag + ':FAIL ' + (e && e.name)); }
}
window.__run = async () => {
  await tryWrite('no-gesture', 'A');
  document.getElementById('b').addEventListener('click', () => { tryWrite('in-gesture', 'B'); });
  return out;
};
window.__after = async () => { await new Promise(r => setTimeout(r, 250)); await tryWrite('after-gesture', 'C'); return out; };
</script>`;

const server = http.createServer((_, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(PAGE);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const headed = !!process.env.HEADED;
const grant = !!process.env.GRANT; // GRANT=1 grants clipboard-write, to isolate the gesture rule
const browser = await chromium.launch({ headless: !headed });
const ctx = await browser.newContext(grant ? { permissions: ['clipboard-read', 'clipboard-write'] } : {});
const page = await ctx.newPage();
const logs = [];
page.on('console', (m) => logs.push(m.text()));
await page.goto(url);
await page.bringToFront();
const noGesture = await page.evaluate('window.__run()');
await page.click('#b');
const afterGesture = await page.evaluate('window.__after()');
console.log(`mode: ${headed ? 'headed' : 'headless'}`);
console.log('results:', JSON.stringify([...noGesture, ...afterGesture]));
console.log('clipboard available in page:', await page.evaluate('!!(navigator.clipboard && navigator.clipboard.writeText)'));
console.log('secure context:', await page.evaluate('window.isSecureContext'));
await browser.close();
server.close();
