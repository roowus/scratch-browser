#!/usr/bin/env node
// Settles the open question of docs/audio-impl.md ("Media playback in the stealth browser"):
// does media actually PLAY in the CURRENT stealth session (patchright, STEALTH on, production
// launch args, --mute-audio included), or does a play() promise still pend forever?
//
//   node tools/audio/stealth-media-probe.mjs [--headed ...]
//
// What it does (all on ephemeral ports; its own browser process, never the production servers'):
//   1. serves a fixture page with a VISIBLE <audio controls> element playing a generated WAV,
//   2. opens a real BrowserSession (stealth: on) on an ephemeral HTTP server, navigates there,
//   3. CLICKS the element through the session's own click path (trusted mouse events), and
//   4. reports: does playback start (currentTime advancing / paused=false)? And separately, what
//      does a raw page.evaluate(() => el.play()) do -- resolve, reject, or PEND forever?
//
// Exit code 0 = media plays (the old "pends forever" finding is obsolete), 1 = it does not.
import http from 'node:http';
import assert from 'node:assert';
import { BrowserSession } from '../../server/src/session.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 16-bit PCM mono WAV of a sine (the same generator the server tests use). */
function toneWav({ seconds = 30, freq = 440, rate = 44100 } = {}) {
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 20000), 44 + i * 2);
  return buf;
}

const fixture = http.createServer((req, res) => {
  if (req.url === '/tone.wav') {
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(toneWav());
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  // A visible, clickable player AND a script that tries autoplay by itself.
  res.end(
    '<!doctype html><body style="margin:0">' +
      '<audio id="a" controls style="width:480px;height:60px;margin:100px" src="/tone.wav"></audio>' +
      '<script>document.getElementById("a").play().catch(function(e){window.__autoplayErr = String(e);});</script>' +
    '</body>',
  );
});
await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${fixture.address().port}`;

const session = new BrowserSession({ allowPrivateNetworks: true, stealth: true });
try {
  await session.start({ W: 960, H: 672 });
  await session.navigate(`${base}/`);
  await sleep(1500);

  const report = {};
  report.userAgent = await session.page.evaluate('navigator.userAgent');

  // (1) What does a BARE play() (no gesture) do? Pend, reject, or resolve?
  report.autoplayAttemptError = await session.page.evaluate('window.__autoplayErr ?? null');
  report.barePlay = await Promise.race([
    session.page
      .evaluate('document.getElementById("a").play().then(() => "resolved", (e) => "rejected: " + e.name)')
      .catch((e) => 'evaluate-failed: ' + String(e).split('\n')[0]),
    sleep(4000).then(() => 'PENDING after 4000 ms'),
  ]);

  // (2) A real click through the session's own click path (trusted events), then watch it play.
  const rect = await session.page.evaluate(
    '(() => { const r = document.getElementById("a").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()',
  );
  // The click coordinates are scene pixels of the page area (the page area starts below the 48px bar).
  await session.click(Math.round(rect.x), Math.round(rect.y - 48));
  await sleep(2500);
  const afterClick = await session.page.evaluate('(() => { const a = document.getElementById("a"); return { paused: a.paused, currentTime: a.currentTime, readyState: a.readyState, error: a.error && String(a.error.code) }; })()');
  report.afterClick = afterClick;
  report.currentTimeAfterClick = afterClick.currentTime;
  await sleep(1500);
  report.currentTimeLater = await session.page.evaluate('document.getElementById("a").currentTime');
  report.advancing = report.currentTimeLater > report.currentTimeAfterClick;
  report.verdict = afterClick.paused === false && report.advancing ? 'PLAYS' : 'DOES NOT PLAY';
  console.log(JSON.stringify(report, null, 2));
  assert.equal(report.verdict, 'PLAYS', 'stealth session media playback');
  console.log('VERDICT: the stealth session PLAYS media (the old "play() pends forever" finding is obsolete)');
} finally {
  // close() can hang after a verdict (a session teardown promise that never settles); never let
  // the probe die of old age AFTER it reported.
  await Promise.race([session.close().catch(() => {}), sleep(10_000)]);
  fixture.close();
  process.exit(0);
}
