// Browser-audio side channel (server/src/audio.js, env AUDIO=1): framing, drop policy, hub
// routing, the extension's pure scheduling logic, and an end-to-end capture test against a real
// Chromium (fixture page with an <audio> element playing a generated tone; the WebSocket client
// must receive chunks whose decoded PCM is non-silent). The end-to-end part skips when Chromium
// cannot launch or when ffmpeg (used only to decode the received opus) is not on PATH.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { AudioHub, DropPolicy, attachAudioCapture, frameChunk, parseFrame, startAudioServer } from '../src/audio.js';
import { BrowserSession } from '../src/session.js';

const execFileP = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const require = createRequire(import.meta.url);
const EXTENSION = require.resolve('../../scratch/audio/audio-extension.js');

// ----------------------------------------------------------------------------- framing

test('frameChunk / parseFrame round trip', () => {
  const payload = Buffer.from([0x1a, 0x2b, 0x3c, 0x4d, 0x5e]);
  const frame = frameChunk(7, 1234, payload, { header: true });
  const parsed = parseFrame(frame);
  assert.equal(parsed.seq, 7);
  assert.equal(parsed.ts, 1234);
  assert.equal(parsed.header, true);
  assert.deepEqual(Buffer.from(parsed.payload), payload);
  // without the header flag
  const plain = parseFrame(frameChunk(1, 2, payload));
  assert.equal(plain.header, false);
  assert.deepEqual(Buffer.from(plain.payload), payload);
});

test('parseFrame rejects malformed frames', () => {
  assert.equal(parseFrame(Buffer.alloc(0)), null);
  assert.equal(parseFrame(Buffer.from([0, 1, 0])), null); // too short for any control line
  assert.equal(parseFrame(Buffer.from([0, 40, 123, 125])), null); // claims 38 JSON bytes, has 1
  assert.equal(parseFrame(Buffer.concat([Buffer.from([0, 9]), Buffer.from('{"s":"x"}'), Buffer.alloc(4)])), null); // bad ctrl
  const big = frameChunk(1, 2, Buffer.alloc(100));
  assert.notEqual(parseFrame(big), null);
  // a frame whose control line is not JSON
  const notJson = Buffer.concat([Buffer.from([0, 5]), Buffer.from('hello'), Buffer.from([1, 2, 3])]);
  assert.equal(parseFrame(notJson), null);
});

test('frameChunk guards its invariants', () => {
  // A zero-length payload frames fine (a silent timeslice chunk).
  const empty = parseFrame(frameChunk(3, 4, Buffer.alloc(0)));
  assert.equal(empty.seq, 3);
  assert.equal(empty.payload.length, 0);
  // An oversized control line cannot be produced by frameChunk itself (the JSON is built here),
  // but parseFrame must reject anything whose length prefix lies about its size.
  const lying = Buffer.from([0xff, 0xff, 1, 2, 3]);
  assert.equal(parseFrame(lying), null);
});

// ----------------------------------------------------------------------------- drop policy

test('DropPolicy: fresh chunks on an empty socket are sent, stale or backlogged ones dropped', () => {
  const p = new DropPolicy({ maxBufferedBytes: 1000, maxLagMs: 500 });
  const now = 10_000;
  assert.equal(p.decide(now, 0, now), 'send');
  assert.equal(p.decide(now - 400, 900, now), 'send'); // old-ish but within the lag budget, socket drains
  assert.equal(p.decide(now - 501, 0, now), 'drop'); // chunk too old on the wire
  assert.equal(p.decide(now, 1001, now), 'drop'); // consumer socket behind
  assert.equal(p.dropped, 2);
  assert.equal(p.sent, 2);
});

test('DropPolicy: a non-finite receive time drops', () => {
  const p = new DropPolicy();
  assert.equal(p.decide(NaN, 0, 5), 'drop');
});

// ----------------------------------------------------------------------------- hub routing

/** A minimal fake consumer socket (the hub only needs readyState/OPEN/bufferedAmount/send/close). */
const fakeConsumer = () => {
  const ws = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    closed: null,
    send(b) {
      ws.sent.push(b);
    },
    close(code, reason) {
      ws.closed = { code, reason };
    },
  };
  return ws;
};

test('AudioHub routes chunks by ?session, resends the webm header to a late consumer, and honours the drop policy', () => {
  const hub = new AudioHub();
  const t0 = Date.now(); // chunk timestamps are on the server clock (the page runs on the same host)
  const a = hub.addSource('a');
  const b = hub.addSource('b');

  const wsA = fakeConsumer();
  assert.equal(hub.addConsumer('/audio?session=a', wsA).id, 'a');

  // First chunk is the webm header (isFirst = true): stored and forwarded.
  a.push(0, t0, Buffer.from('header'), true);
  // No header yet at connect time for b: a late consumer gets the stored one first (seq -1).
  const wsB = fakeConsumer();
  hub.addConsumer('/audio?session=b', wsB);
  b.push(0, t0, Buffer.from('headerB'), true);
  const late = fakeConsumer();
  hub.addConsumer('/audio?session=b', late);
  assert.equal(late.sent.length, 1);
  assert.equal(parseFrame(late.sent[0]).seq, -1);
  assert.deepEqual(Buffer.from(parseFrame(late.sent[0]).payload), Buffer.from('headerB'));

  // Live chunks go only to their own source's consumers.
  a.push(1, t0, Buffer.from('chunk-a1'));
  b.push(1, t0, Buffer.from('chunk-b1'));
  assert.equal(wsA.sent.length, 2);
  assert.deepEqual(Buffer.from(parseFrame(wsA.sent[1]).payload), Buffer.from('chunk-a1'));
  assert.deepEqual(Buffer.from(parseFrame(wsB.sent[1]).payload), Buffer.from('chunk-b1'));

  // No ?session -> the most recently started capture.
  const wsAny = fakeConsumer();
  assert.equal(hub.addConsumer('/audio', wsAny).id, 'b');
  b.push(2, t0, Buffer.from('chunk-b2'));
  assert.equal(wsAny.sent.length, 2);

  // An unknown session id never plays someone else's audio.
  const wsNope = fakeConsumer();
  assert.equal(hub.addConsumer('/audio?session=zzz', wsNope), null);
  assert.equal(wsNope.closed.code, 4004);

  // A chunk older than the lag budget is dropped, even for a healthy socket.
  // (push(2) above already went to wsB as well: header, chunk-b1, chunk-b2 = 3.)
  b.push(3, t0 - 10_000, Buffer.from('stale'));
  assert.equal(wsB.sent.length, 3);
  assert.equal(wsAny.sent.length, 2);
  // A lagging consumer (bufferedAmount over the cap) loses chunks; the healthy one does not.
  wsB.bufferedAmount = 10 * 1024 * 1024;
  b.push(4, t0, Buffer.from('chunk-b4'));
  assert.equal(wsB.sent.length, 3); // dropped
  assert.equal(wsAny.sent.length, 3); // still flowing
  // Malformed chunks (empty / oversize) are refused outright.
  assert.equal(b.push(5, t0, Buffer.alloc(0)), false);
  assert.equal(b.push(6, t0, Buffer.alloc(3 * 1024 * 1024)), false);

  // Removing the source closes its consumers.
  hub.removeSource('a');
  assert.equal(wsA.closed.code, 1000);
});

// ----------------------------------------------------------------------------- extension logic (pure parts, in Node)

const extensionModule = require(EXTENSION);

test('extension Scheduler chains chunks gaplessly and corrects drift', () => {
  const { Scheduler } = extensionModule;
  let now = 100;
  const played = [];
  const s = new Scheduler({
    now: () => now,
    play: (buffer, when) => played.push([buffer.length, when]),
  });
  // Chunk of 0.1 s arriving on time: starts at now + minLead, head advances by its duration.
  const mk = (seconds) => ({ length: seconds * 1000, duration: seconds });
  assert.ok(Math.abs(s.push(mk(0.1)) - 100.06) < 1e-9);
  now = 100.1; // next chunk arrives on time
  assert.ok(Math.abs(s.push(mk(0.1)) - 100.16) < 1e-9);
  assert.equal(played.length, 2);
  // A LATE chunk (the play head is behind now + minLead): the head jumps to now + minLead
  // instead of scheduling silence.
  now = 110;
  assert.ok(Math.abs(s.push(mk(0.1)) - 110.06) < 1e-9);
  // A head that ran far ahead (burst) is pulled back to the lead.
  now = 110.2;
  s.push(mk(5));
  now = 110.3;
  assert.ok(Math.abs(s.push(mk(0.1)) - 110.36) < 1e-9);
  assert.ok(s.buffered > 0);
  s.reset();
  assert.equal(s.buffered, 0);
  assert.throws(() => new Scheduler({}));
});

test('extension parseFrame accepts exactly the server framing', () => {
  const { parseFrame: extParse } = extensionModule;
  const frame = frameChunk(42, 999, Buffer.from([9, 9, 9]), { header: true });
  const parsed = extParse(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength));
  assert.equal(parsed.seq, 42);
  assert.equal(parsed.ts, 999);
  assert.equal(parsed.header, true);
  assert.deepEqual(parsed.chunk, new Uint8Array([9, 9, 9]));
  assert.equal(extParse(new ArrayBuffer(3)), null);
  assert.equal(extParse(new TextEncoder().encode('hello world, not a frame')), null);
});

// ----------------------------------------------------------------------------- end to end (needs Chromium)

let fixtureServer;
let audioServer;
let browser;
let launchError = null;
let ffmpegPath = null;

/** 16-bit PCM mono WAV of a sine. */
function toneWav({ seconds = 1.5, freq = 440, rate = 44100 } = {}) {
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 20000), 44 + i * 2);
  return buf;
}

before(async () => {
  // Fixture: a page whose <audio> element plays a generated tone (autoplay allowed by the launch flag).
  fixtureServer = http.createServer((req, res) => {
    if (req.url === '/tone.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(toneWav());
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><body style="margin:0"><audio id="a" src="/tone.wav" loop></audio><script>document.getElementById("a").play().catch(function(){})</script></body>');
  });
  await new Promise((r) => fixtureServer.listen(0, '127.0.0.1', r));
  audioServer = await startAudioServer({ port: 0, host: '127.0.0.1' });
  for (const p of ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    if (fs.existsSync(p)) ffmpegPath = p;
  }
  const { chromium } = await import('playwright');
  try {
    // A browser of our own (the shared stealth browser cannot run Playwright init scripts, AND its
    // media stack currently never starts playback at all -- see docs/audio-impl.md), with autoplay
    // allowed so the fixture starts without a gesture. Kept small: the suite runs several chromium
    // test files in parallel and we add one more.
    browser = await chromium.launch({
      args: [
        '--disable-dev-shm-usage', '--disable-gpu', '--disable-sync', '--no-first-run',
        '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required',
      ],
    });
  } catch (err) {
    launchError = err;
  }
});

after(async () => {
  if (browser) await browser.close().catch(() => {});
  if (audioServer) await audioServer.close();
  if (fixtureServer) fixtureServer.close();
});

const url = (p) => `http://127.0.0.1:${fixtureServer.address().port}${p}`;

test('end to end: a fixture page plays a tone and a WebSocket consumer receives non-silent opus chunks', { timeout: 60_000 }, async (t) => {
  if (launchError) return t.skip(`Chromium cannot launch: ${String(launchError.message).split('\n')[0]}`);
  if (!ffmpegPath) return t.skip('ffmpeg is not available to decode the received opus chunks');

  const session = new BrowserSession({ browser, allowPrivateNetworks: true, stealth: false });
  t.after(() => session.close().catch(() => {}));
  await session.start({ W: 160, H: 120 });
  const attach = await attachAudioCapture({ session, sessionId: 'e2e', hub: audioServer.hub });
  t.after(() => attach.stop());

  const consumer = new WebSocket(`ws://127.0.0.1:${audioServer.port}/audio?session=e2e`);
  consumer.binaryType = 'nodebuffer';
  t.after(() => consumer.close());
  const received = [];
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`only ${received.length} audio chunks arrived in time`)), 30_000);
    consumer.on('message', (data) => {
      received.push(data);
      if (received.length >= 10) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  consumer.on('error', (e) => {
    // a consumer error must not hang the test
  });
  await new Promise((r) => consumer.once('open', r));
  await session.navigate(url('/'));

  await done;
  assert.ok(received.length >= 10, 'expected a stream of chunks');

  const frames = received.map(parseFrame).filter(Boolean);
  const headerFrame = frames.find((f) => f.header && f.seq >= 0);
  assert.ok(headerFrame, 'the stream must contain the webm header chunk');
  const bodyFrame = frames.filter((f) => !f.header && f.seq >= 0).at(-1);
  assert.ok(bodyFrame && bodyFrame.payload.length > 32, 'later chunks must carry opus data');

  // Decode the last chunk (header + body, exactly what the extension does) and check the PCM is loud.
  const blob = Buffer.concat([Buffer.from(headerFrame.payload), Buffer.from(bodyFrame.payload)]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-audio-'));
  const file = path.join(dir, 'chunk.webm');
  fs.writeFileSync(file, blob);
  const pcm = await execFileP(ffmpegPath, ['-v', 'error', '-i', file, '-f', 's16le', '-ac', '1', '-'], { maxBuffer: 1 << 24, encoding: 'buffer' });
  fs.rmSync(dir, { recursive: true, force: true });
  const samples = new Int16Array(pcm.stdout.buffer, pcm.stdout.byteOffset, Math.floor(pcm.stdout.length / 2));
  assert.ok(samples.length > 1000, `expected ~100 ms of PCM, got ${samples.length} samples`);
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i++) sumSquares += samples[i] * samples[i];
  const rms = Math.sqrt(sumSquares / samples.length) / 32768;
  assert.ok(rms > 0.05, `decoded audio is silent (rms ${rms.toFixed(4)})`);
});
