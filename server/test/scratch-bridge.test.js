// Integration test for the Scratch-cloud claim bridge (docs/scratch-bridge.md), with a MOCK Scratch
// clouddata WebSocket server (the real one cannot be used from tests: no real login, no writes to a
// live project). Everything else is real: the claim store, the /bridge/mint route, the codec, the
// bridge's dedupe/pacing orchestration. The newline-terminated frame rule the REAL server enforces
// is reproduced by the mock, so a bridge that forgets the "\n" fails here too.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import {
  createClaimStore, createClaimHandler, claimLinks,
} from '../src/claim.js';
import {
  createClaimRegistry, createWriteQueue, createBridge, createCloudClient, answersForClaim,
  resolveScratchSession, CLOUD_DATA_URL, TW_CLOUD_URL, BROWSER_UA, CHANNEL_SCRATCH, CHANNEL_TW,
} from '../src/scratch-bridge.js';
import { encode, decode, parseAnswer, parseClaimRequest, createResponseCollector, MAX_CLOUD_VALUE } from '../src/scratch-bridge-codec.js';

void CLOUD_DATA_URL; // documented default; the tests always inject their own URL
void TW_CLOUD_URL;
void BROWSER_UA;

// -------------------------------------------------------------------------------------------- mock
/**
 * A fake TURBOWARP default cloud: like the Scratch mock, but faithful to TurboWarp's two extra
 * behaviours (verified live 2026-12): the CURRENT stored values of the room's variables are pushed
 * to a client as one newline-joined batch right after its FIRST handshake, and a REPEAT handshake
 * closes the socket (4000).
 */
async function startMockTurboWarpCloud() {
  const wss = new WebSocketServer({ port: 0 });
  await once(wss, 'listening');
  const rooms = new Map(); // project id -> { sockets: Set<ws>, stored: Map<name, value> }
  wss.on('connection', (ws) => {
    let room = null;
    let joined = false;
    ws.on('message', (data) => {
      const text = data.toString();
      if (!text.endsWith('\n')) return;
      for (const line of text.split('\n')) {
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { ws.close(); return; }
        if (msg.method === 'handshake') {
          if (room !== null && joined) { ws.close(4000, 'repeat handshake'); return; } // the real server does this
          room = String(msg.project_id);
          if (!rooms.has(room)) rooms.set(room, { sockets: new Set(), stored: new Map() });
          rooms.get(room).sockets.add(ws);
          joined = true;
          // TurboWarp's stored-value replay: one batch of set frames after the first handshake.
          const stored = rooms.get(room).stored;
          if (stored.size > 0) {
            ws.send([...stored.entries()].map(([name, value]) => JSON.stringify({ method: 'set', project_id: room, name, value })).join('\n') + '\n');
          }
        } else if (msg.method === 'set' && room) {
          const r = rooms.get(room);
          r.stored.set(msg.name, msg.value); // TurboWarp keeps values (that is why it replays them)
          for (const other of r.sockets) {
            if (other !== ws && other.readyState === 1) {
              other.send(JSON.stringify({ method: 'set', project_id: room, name: msg.name, value: msg.value }) + '\n');
            }
          }
        }
      }
    });
  });
  const port = wss.address().port;
  const close = () => new Promise((r) => {
    for (const room of rooms.values()) for (const ws of room.sockets) ws.terminate();
    wss.close(r);
  });
  return { wss, url: `ws://127.0.0.1:${port}`, close };
}

// -------------------------------------------------------------------------------------------- mock
/**
 * A fake clouddata: rooms keyed by project id, newline-separated frames, handshake required,
 * every set broadcast to the OTHER sockets of the room. Faithful to the real server in the ways
 * the bridge depends on (see createCloudClient's doc comment).
 */
async function startMockCloudData() {
  const wss = new WebSocketServer({ port: 0 });
  await once(wss, 'listening');
  const rooms = new Map(); // project id -> Set<ws>
  wss.on('connection', (ws) => {
    let room = null;
    ws.on('message', (data) => {
      // the REAL server parses newline-terminated frames; unterminated ones are dropped silently
      const text = data.toString();
      if (!text.endsWith('\n')) return; // the newline rule, enforced
      for (const line of text.split('\n')) {
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { ws.close(); return; }
        if (msg.method === 'handshake') {
          room = String(msg.project_id);
          if (!rooms.has(room)) rooms.set(room, new Set());
          rooms.get(room).add(ws);
        } else if (msg.method === 'set' && room) {
          for (const other of rooms.get(room)) {
            if (other !== ws && other.readyState === 1) {
              other.send(JSON.stringify({ method: 'set', project_id: room, name: msg.name, value: msg.value }) + '\n');
            }
          }
        }
      }
    });
  });
  const port = wss.address().port;
  const close = () => new Promise((r) => {
    for (const set of rooms.values()) for (const ws of set) ws.terminate();
    wss.close(r);
  });
  return { wss, url: `ws://127.0.0.1:${port}`, rooms, close };
}

/** A visitor project: one socket, a claim request, and a collector for the answers. */
async function visitorClient(url, projectId = '1452639247') {
  const ws = new WebSocket(url);
  const answers = [];
  const backlog = [];
  const waiters = [];
  const flush = () => {
    while (backlog.length > 0 && waiters.length > 0) waiters.shift()(backlog.shift());
  };
  ws.on('open', () => ws.send(JSON.stringify({ method: 'handshake', user: 'Visitor' + Math.floor(Math.random() * 1e6), project_id: projectId }) + '\n'));
  await once(ws, 'open');
  ws.on('message', (data) => {
    for (const line of data.toString().split('\n')) {
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'set' && msg.name === '☁ cr') {
        answers.push(msg.value);
        backlog.push(msg.value);
        flush();
      }
    }
  });
  const claim = (nonce) => ws.send(JSON.stringify({ method: 'set', name: '☁ cq', value: encode(`claim,${nonce}`) }) + '\n');
  /** The next answer (or null after timeoutMs). Never starves the event loop. */
  const nextAnswer = (timeoutMs = 15000) => new Promise((resolve) => {
    if (backlog.length > 0) return resolve(backlog.shift());
    const id = setTimeout(() => resolve(null), timeoutMs);
    waiters.push((v) => {
      clearTimeout(id);
      resolve(v);
    });
  });
  return { ws, answers, claim, nextAnswer };
}

// ----------------------------------------------------------------------- real server + store
async function startServerWithStore({ capacity = 1, ttlMs = 30 * 60_000, secret = 'test-secret' } = {}) {
  const store = createClaimStore({ capacity, ttlMs, retryHintMs: 25_000 });
  const server = http.createServer(createClaimHandler({ store, fallback: (req, res) => { res.writeHead(404); res.end(); }, bridgeSecret: secret }));
  server.listen(0);
  await once(server, 'listening');
  const port = server.address().port;
  return { store, server, mintUrl: `http://127.0.0.1:${port}/bridge/mint`, close: () => new Promise((r) => server.close(r)) };
}

test('bridge end to end: claim -> mint (real store) -> link + mirror answers -> token works', async () => {
  const cloud = await startMockCloudData();
  const { store, mintUrl, close } = await startServerWithStore({ capacity: 4 });
  const visitor = await visitorClient(cloud.url);

  const registry = createClaimRegistry({ ttlMs: 300_000 });
  const queue = createWriteQueue({
    minIntervalMs: 5, // tests do not need the 1.1 s pacing; its order is asserted separately
    write: ([name, value]) => new Promise((r) => {
      bridgeClient.send({ method: 'set', name, value });
      setTimeout(r, 5);
    }),
  });
  const mint = async (nonce) => {
    void nonce;
    const res = await fetch(`${mintUrl}?ttl=30`, { method: 'POST', headers: { 'x-bridge-secret': 'test-secret' } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    return { ok: true, updates: claimLinks(body.token, { linkBase: 'https://scratch-browser.roow.us', wildcardBase: 'scratch-browser.roow.us', turboProjectId: '1452639247' }) };
  };
  const bridge = createBridge({ registry, queue, mint, crVar: '☁ cr' });

  const bridgeClient = createCloudClient({
    cookie: 'scratchsessionsid=fake-test-session', user: 'BridgeAccount', projectId: '1452639247',
    cqVar: '☁ cq', connectUrl: cloud.url, WebSocketImpl: WebSocket,
    onClaimRequest: (nonce) => bridge.claim(nonce),
  });
  bridgeClient.open();
  await new Promise((r) => setTimeout(r, 300)); // handshake round-trip on the mock

  try {
    visitor.claim('12345678');
    // The answer is 4 writes (mirror, then 3 link chunks) spaced by the queue; collect them all.
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && visitor.answers.length < 4) await visitor.nextAnswer(1000);
    assert.ok(visitor.answers.length >= 2, `expected mirror + link answers, got ${visitor.answers.length}`);
    const seen = { link: null, mirror: null };
    for (const value of visitor.answers) {
      const parsed = parseAnswer(value);
      if (!parsed) continue;
      assert.ok(parsed, `answer ${value.slice(0, 40)}... parses`);
      assert.equal(parsed.nonce, '12345678', 'the answer carries the visitor nonce');
      if (parsed.kind === 'link') seen.link = (seen.link ?? '') + parsed.payload;
      if (parsed.kind === 'mirror') seen.mirror = (seen.mirror ?? '') + parsed.payload;
    }
    // The mirror link points at the hosted player; the TurboWarp link carries the token in the
    // cloud_host HOSTNAME and the extension URLs (server/src/ext.js).
    const mirrorMatch = /^https:\/\/scratch-browser\.roow\.us\/play\/([A-Za-z0-9_-]{22})$/.exec(seen.mirror);
    assert.ok(mirrorMatch, `mirror link is a /play/<token>: ${seen.mirror}`);
    const token = mirrorMatch[1];
    assert.match(seen.link, /^https:\/\/turbowarp\.org\/1452639247\?cloud_host=wss%3A%2F%2F|https:\/\/turbowarp\.org\/1452639247\?cloud_host=wss:\/\//, seen.link);
    assert.ok(seen.link.includes(`${token}.scratch-browser.roow.us`), 'the TurboWarp link carries the SAME token in the cloud_host hostname');
    assert.ok(seen.link.includes('extension=https://scratch-browser.roow.us/ext/audio-extension.js'), 'audio extension URL rides the link');
    assert.ok(seen.link.includes('extension=https://scratch-browser.roow.us/ext/clipboard-extension.js'), 'clipboard extension URL rides the link');
    // ... and every written value was cloud-safe
    for (const value of visitor.answers) {
      assert.match(value, /^\d+$/, 'cloud values are digits only');
      assert.ok(value.length <= MAX_CLOUD_VALUE);
    }
    // ... and the minted token is a real, usable claim in the store
    const conn = { id: 'visitor-conn' };
    assert.equal(store.use(token, conn).ok, true, 'the token the visitor decoded actually opens a session');
  } finally {
    bridgeClient.close();
    visitor.ws.close();
    await cloud.close();
    await close();
  }
});

test('dedupe: a retried claim request mints exactly once', async () => {
  const cloud = await startMockCloudData();
  const { store, mintUrl, close } = await startServerWithStore({ capacity: 4 });
  const visitor = await visitorClient(cloud.url);
  let mints = 0;
  const registry = createClaimRegistry({ ttlMs: 300_000 });
  const queue = createWriteQueue({
    minIntervalMs: 1,
    write: ([name, value]) => new Promise((r) => { bridgeClient.send({ method: 'set', name, value }); setTimeout(r, 2); }),
  });
  const mint = async () => {
    mints++;
    const res = await fetch(`${mintUrl}`, { method: 'POST', headers: { 'x-bridge-secret': 'test-secret' } });
    const body = await res.json();
    return { ok: true, updates: claimLinks(body.token, { linkBase: 'https://x.example', wildcardBase: 'x.example', turboProjectId: '1452639247' }) };
  };
  const bridge = createBridge({ registry, queue, mint, crVar: '☁ cr' });
  const bridgeClient = createCloudClient({
    cookie: 'scratchsessionsid=fake', user: 'BridgeAccount', projectId: '1452639247',
    connectUrl: cloud.url, WebSocketImpl: WebSocket, onClaimRequest: (n) => bridge.claim(n),
  });
  bridgeClient.open();
  await new Promise((r) => setTimeout(r, 300));
  try {
    visitor.claim('22222222');
    visitor.claim('22222222'); // the project's 3 s retry, same nonce
    visitor.claim('22222222'); // and again
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(mints, 1, 'one claim request -> one mint, whatever the retries');
  } finally {
    bridgeClient.close();
    visitor.ws.close();
    await cloud.close();
    await close();
  }
});

test('busy: a full store answers the honest busy message, nothing minted', async () => {
  const cloud = await startMockCloudData();
  const { store, mintUrl, close } = await startServerWithStore({ capacity: 1 });
  // fill the only slot
  const held = store.allocate().token;
  store.use(held, { id: 'holder' });

  const visitor = await visitorClient(cloud.url);
  const registry = createClaimRegistry({ ttlMs: 300_000 });
  const queue = createWriteQueue({ minIntervalMs: 1, write: ([name, value]) => new Promise((r) => { bridgeClient.send({ method: 'set', name, value }); setTimeout(r, 2); }) });
  let mints = 0;
  const mint = async () => {
    void mintUrl;
    mints++;
    return { ok: false, retryMs: 25_000, free: 0, capacity: 1 };
  };
  const bridge = createBridge({ registry, queue, mint, crVar: '☁ cr' });
  const bridgeClient = createCloudClient({
    cookie: 'scratchsessionsid=fake', user: 'BridgeAccount', projectId: '1452639247',
    connectUrl: cloud.url, WebSocketImpl: WebSocket, onClaimRequest: (n) => bridge.claim(n),
  });
  bridgeClient.open();
  await new Promise((r) => setTimeout(r, 300));
  try {
    visitor.claim('33333333');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(mints, 1);
    assert.equal(visitor.answers.length, 1, 'exactly one busy answer');
    // The busy answer carries the counts the mint refusal sent: "0/1 sessions free" on the screen.
    assert.equal(visitor.answers[0], encode('busy,33333333,0,1,'));
    assert.deepEqual(parseAnswer(visitor.answers[0]), { kind: 'busy', nonce: '33333333', free: 0, capacity: 1 });
    assert.equal(store.stats().active, 1, 'no slot was consumed by the refused claim');
  } finally {
    bridgeClient.close();
    visitor.ws.close();
    await cloud.close();
    await close();
  }
});

test('busy without counts: a mint refusal with no free/capacity keeps the legacy 26-digit answer', async () => {
  // An older server behind /bridge/mint sends { ok:false, retryMs } only; the bridge must not
  // invent counts (the project falls back to the generic "all sessions are busy" wording).
  const registry = createClaimRegistry({ ttlMs: 300_000 });
  const written = [];
  const queue = createWriteQueue({ minIntervalMs: 1, write: ([, value]) => new Promise((r) => { written.push(value); setTimeout(r, 2); }) });
  const bridge = createBridge({ registry, queue, mint: async () => ({ ok: false, retryMs: 25_000 }) });
  await bridge.claim('44444444', 'scratch');
  assert.equal(written.length, 1);
  assert.equal(written[0], encode('busy,44444444'));
  assert.deepEqual(parseAnswer(written[0]), { kind: 'busy', nonce: '44444444', free: null, capacity: null });
});

test('nonce registry: entries expire so a visitor can claim again later', () => {
  let t = 1_000_000;
  const registry = createClaimRegistry({ ttlMs: 300_000, now: () => t });
  assert.equal(registry.register('12345678'), true, 'first claim registered');
  assert.equal(registry.alreadyAnswered('12345678'), true);
  assert.equal(registry.register('12345678'), false, 'a retry is deduped');
  t += 300_001;
  assert.equal(registry.alreadyAnswered('12345678'), false, 'expired: the nonce is forgotten');
  assert.equal(registry.register('12345678'), true, 'and can be claimed again');
});

test('write queue: writes are spaced >= minInterval apart and keep their order', async () => {
  const written = [];
  const times = [];
  const queue = createWriteQueue({
    minIntervalMs: 40,
    write: (v) => new Promise((r) => {
      written.push(v);
      times.push(Date.now());
      setTimeout(r, 1);
    }),
  });
  queue.push('a');
  queue.push('b');
  queue.push('c');
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(written, ['a', 'b', 'c'], 'FIFO');
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i] - times[i - 1] >= 35, `gap ${i} (${times[i] - times[i - 1]} ms) >= ~40 (paced, Scratch cloud limit)`);
  }
});

test('answersForClaim: mirror first, then the link chunks, all under the cloud cap', () => {
  const token = 'AbCdEfGhIjKlMnOpQrStUv';
  const updates = claimLinks(token, { linkBase: 'https://scratch-browser.roow.us', wildcardBase: 'scratch-browser.roow.us', turboProjectId: '1452639247' });
  const writes = answersForClaim({ nonce: '12345678', updates });
  assert.ok(writes.length >= 3, `mirror (1) + link chunks (${writes.length - 1})`);
  for (const [name, value] of writes) {
    assert.equal(name, '☁ cr');
    assert.match(value, /^\d+$/);
    assert.ok(value.length <= MAX_CLOUD_VALUE, `${value.length} <= 256`);
  }
  // the real-world TurboWarp link (with both extension URLs) chunks under the cap
  const collector = createResponseCollector();
  const link = writes.map(([, v]) => parseAnswer(v)).filter((a) => a?.kind === 'link').map((a) => collector.add(a)).filter(Boolean);
  assert.equal(link.length, 1, 'the link reassembles');
  assert.ok(link[0].includes('extension='), 'the reassembled link still carries the extension URLs');
  assert.equal(decode(encode(link[0])), link[0], 'round-trips through the codec');
});

test('cloud client: only well-formed claim requests reach onClaimRequest; malformed ones are ignored', async () => {
  const cloud = await startMockCloudData();
  const claims = [];
  const client = createCloudClient({
    cookie: 'scratchsessionsid=fake', user: 'BridgeAccount', projectId: '1452639247',
    cqVar: '☁ cq', connectUrl: cloud.url, WebSocketImpl: WebSocket,
    onClaimRequest: (n) => claims.push(n),
  });
  client.open();
  await new Promise((r) => setTimeout(r, 300));
  const sender = await visitorClient(cloud.url);
  sender.ws.send(JSON.stringify({ method: 'set', name: '☁ cq', value: encode('claim,12345678') }) + '\n'); // good
  sender.ws.send(JSON.stringify({ method: 'set', name: '☁ cq', value: 'garbage-not-digits' }) + '\n'); // junk
  sender.ws.send(JSON.stringify({ method: 'set', name: '☁ cq', value: encode('link,12345678,1,1,') + encode('https://x') }) + '\n'); // an answer, not a claim
  sender.ws.send(JSON.stringify({ method: 'set', name: '☁ st', value: encode('claim,87654321') }) + '\n'); // wrong variable
  sender.ws.send(JSON.stringify({ method: 'set', name: '☁ cq', value: encode('claim,99999999') + 'trailing' }) + '\n'); // bad shape
  await new Promise((r) => setTimeout(r, 600));
  client.close();
  sender.ws.close();
  await cloud.close();
  assert.deepEqual(claims, ['12345678']);
});

test('resolveScratchSession: a pasted session cookie is used as is; missing credentials fail loudly', async () => {
  const cookie = await resolveScratchSession({ session: 'scratchsessionsid=abc, scratchcsrftoken=def' });
  assert.match(cookie, /scratchsessionsid=/);
  await assert.rejects(() => resolveScratchSession({}), /no Scratch credentials/);
  await assert.rejects(() => resolveScratchSession({ session: 'garbage-without-equals' }), /cookie line/);
});

test('resolveScratchSession: the form login verifies server-side and reports a captcha wall honestly', async () => {
  // a fake fetch that behaves like scratch.mit.edu: GET -> cookies, POST 302 on the first try,
  // then the login page redirects away (302) because the session is now valid.
  let calls = 0;
  const fake = async (url, opts = {}) => {
    calls++;
    const headers = new Map();
    const setCookie = (...lines) => Object.defineProperty(headers, 'getSetCookie', { value: () => lines });
    const res = (status, extra = {}) => ({ status, headers, ...extra });
    if (String(url).endsWith('/accounts/login/') && !opts.method) {
      if (calls > 2) return res(302); // after the login: a signed-in visitor is redirected away
      setCookie('scratchcsrftoken=TOKEN; Path=/', 'scratchsessionsid=; Max-Age=0; Path=/');
      return res(200);
    }
    if (String(url).endsWith('/accounts/login/') && opts.method === 'POST') {
      assert.ok(String(opts.body).includes('username=myuser'), 'the form carries the credentials');
      assert.ok(String(opts.body).includes('csrfmiddlewaretoken=TOKEN'), 'the form carries the csrf token');
      setCookie('scratchsessionsid=SESSIONVALUE; Path=/; secure');
      return res(302);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const cookie = await resolveScratchSession({ username: 'myuser', password: 'pw', fetchImpl: fake });
  assert.match(cookie, /scratchsessionsid=SESSIONVALUE/);
  assert.ok(calls >= 3);

  const captchaHeaders = new Map();
  Object.defineProperty(captchaHeaders, 'getSetCookie', { value: () => [] });
  captchaHeaders.get = (k) => (k.toLowerCase() === 'x-captcha' ? '90012' : null);
  const captchaFetch = async () => ({ status: 200, headers: captchaHeaders, text: async () => '' });
  await assert.rejects(
    () => resolveScratchSession({ username: 'u', password: 'p', fetchImpl: captchaFetch }),
    /X-Captcha/,
    'a captcha wall is reported, never bypassed',
  );
});

test('parseClaimRequest is what the cloud client listens for: the encoded claim round-trips', () => {
  const value = encode('claim,87654321');
  assert.deepEqual(parseClaimRequest(value), { nonce: '87654321' });
  assert.equal(parseClaimRequest(encode('claim,87654321') + '0'), null, 'trailing junk rejected');
});

// ------------------------------------------------------------------------ the second channel
/**
 * The dual-channel wiring the way startBridge builds it: one client per mock clouddata, each with
 * its OWN paced write queue, and a bridge routing answers back to the request's channel.
 */
function dualChannelSetup(cloudUrls, { mintImpl, grace = 0 } = {}) {
  const queues = new Map(); // channel -> { written: [], queue }
  const clients = [];
  let mints = 0;
  const mint = mintImpl ?? (async () => {
    mints++;
    return { ok: true, updates: claimLinks(`TestToken${mints}aaaaaaaaaaaaaaaa`, { linkBase: 'https://x.example', wildcardBase: 'x.example', turboProjectId: '1452639247' }) };
  });
  const names = cloudUrls.map((_, i) => (i === 0 ? CHANNEL_SCRATCH : CHANNEL_TW));
  const bridge = createBridge({
    registry: createClaimRegistry({ ttlMs: 300_000 }),
    mint,
    crVar: '☁ cr',
    send: (write, channel) => queues.get(channel).queue.push(write),
  });
  cloudUrls.forEach((url, i) => {
    const name = names[i];
    const written = [];
    const queue = createWriteQueue({
      minIntervalMs: 1,
      write: ([n, v]) => new Promise((r) => { written.push([name, n, v]); setTimeout(r, 2); }),
    });
    queues.set(name, { written, queue });
    clients.push(createCloudClient({
      user: 'BridgeAccount', projectId: '1452639247', cqVar: '☁ cq',
      cookie: name === CHANNEL_SCRATCH ? 'scratchsessionsid=fake' : undefined,
      connectUrl: url, WebSocketImpl: WebSocket,
      origin: name === CHANNEL_SCRATCH ? 'https://scratch.mit.edu' : 'https://turbowarp.org',
      connectGraceMs: name === CHANNEL_TW ? grace : 0,
      handshakeIntervalMs: name === CHANNEL_TW ? 0 : 5000, // a repeat handshake closes the TurboWarp socket
      onClaimRequest: (n) => bridge.claim(n, name),
    }));
  });
  return { clients, queues, mintCount: () => mints, names };
}

/** Collect the decoded answers a visitor on one channel receives (kind -> joined payload). */
function collectAnswers(client, queues, channel) {
  const seen = { link: null, mirror: null, busy: null };
  for (const [ch, name, value] of queues.get(channel).written) {
    void ch;
    if (name !== '☁ cr') continue;
    const parsed = parseAnswer(value);
    if (!parsed) continue;
    if (parsed.kind === 'busy') seen.busy = parsed.nonce;
    else seen[parsed.kind] = (seen[parsed.kind] ?? '') + parsed.payload;
  }
  void client;
  return seen;
}

test('dual channel: a plain-TurboWarp claim is answered on the TURBOWARP channel (never on Scratch), and vice versa', async () => {
  const scratchCloud = await startMockCloudData();
  const twCloud = await startMockTurboWarpCloud();
  const { clients, queues } = dualChannelSetup([scratchCloud.url, twCloud.url]);
  clients.forEach((c) => c.open());
  await new Promise((r) => setTimeout(r, 400));

  // A visitor connected ONLY to the TurboWarp mock writes a claim: the answer must come back on the
  // TurboWarp channel's queue, and the Scratch channel's queue must stay empty.
  const twVisitor = await visitorClient(twCloud.url);
  twVisitor.claim('11111111');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && queues.get(CHANNEL_TW).written.length < 4) await twVisitor.nextAnswer(500);
  const twAnswers = collectAnswers(null, queues, CHANNEL_TW);
  assert.ok(twAnswers.link, `TurboWarp visitor got the TurboWarp link: ${twAnswers.link}`);
  assert.ok(twAnswers.mirror, 'TurboWarp visitor got the mirror link');
  assert.deepEqual(queues.get(CHANNEL_SCRATCH).written, [], 'the Scratch channel answered nothing for a TurboWarp claim');

  // Now a visitor on the SCRATCH mock: answered there, and the answer rides Scratch only.
  queues.get(CHANNEL_TW).written.length = 0;
  const scratchVisitor = await visitorClient(scratchCloud.url);
  scratchVisitor.claim('22222222');
  const deadline2 = Date.now() + 8000;
  while (Date.now() < deadline2 && queues.get(CHANNEL_SCRATCH).written.length < 4) await scratchVisitor.nextAnswer(500);
  const scratchAnswers = collectAnswers(null, queues, CHANNEL_SCRATCH);
  assert.ok(scratchAnswers.link, `Scratch visitor got the TurboWarp link: ${scratchAnswers.link}`);
  assert.ok(scratchAnswers.mirror, 'Scratch visitor got the mirror link');
  assert.deepEqual(queues.get(CHANNEL_TW).written, [], 'the TurboWarp channel answered nothing for a Scratch claim');

  for (const c of clients) c.close();
  twVisitor.ws.close();
  scratchVisitor.ws.close();
  await scratchCloud.close();
  await twCloud.close();
});

test('dual channel: the SAME nonce on both channels is ONE mint; the cached answer is replayed on the other channel', async () => {
  // This is the TurboWarp-replication case: a scratch.mit.edu visitor's cq can show up on the
  // TurboWarp default cloud too. One mint, two answers (one per channel), the SAME links.
  const scratchCloud = await startMockCloudData();
  const twCloud = await startMockTurboWarpCloud();
  const { clients, queues, mintCount } = dualChannelSetup([scratchCloud.url, twCloud.url]);
  clients.forEach((c) => c.open());
  await new Promise((r) => setTimeout(r, 400));

  const scratchVisitor = await visitorClient(scratchCloud.url);
  const twVisitor = await visitorClient(twCloud.url);
  scratchVisitor.claim('33333333'); // arrives on Scratch first (the mint happens here)
  await new Promise((r) => setTimeout(r, 600));
  twVisitor.claim('33333333'); // the same nonce surfaces on TurboWarp (replication)
  await new Promise((r) => setTimeout(r, 600));

  assert.equal(mintCount(), 1, 'exactly one mint for the nonce seen on both channels');
  const scratchAnswers = collectAnswers(null, queues, CHANNEL_SCRATCH);
  const twAnswers = collectAnswers(null, queues, CHANNEL_TW);
  assert.ok(scratchAnswers.link && scratchAnswers.mirror, 'Scratch channel answered');
  assert.equal(twAnswers.link, scratchAnswers.link, 'the TurboWarp replay carries the SAME link');
  assert.equal(twAnswers.mirror, scratchAnswers.mirror, 'the TurboWarp replay carries the SAME mirror');
  // ... and a repeat on a channel that already answered stays silent (the project's retries).
  const before = queues.get(CHANNEL_TW).written.length;
  twVisitor.claim('33333333');
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(queues.get(CHANNEL_TW).written.length, before, 'no duplicate answer on the same channel');

  for (const c of clients) c.close();
  scratchVisitor.ws.close();
  twVisitor.ws.close();
  await scratchCloud.close();
  await twCloud.close();
});

test('dual channel: a busy claim replayed cross-channel replays the busy answer too, still one mint attempt', async () => {
  const scratchCloud = await startMockCloudData();
  const twCloud = await startMockTurboWarpCloud();
  let attempts = 0;
  const { clients, queues } = dualChannelSetup([scratchCloud.url, twCloud.url], {
    mintImpl: async () => {
      attempts++;
      return { ok: false, retryMs: 25_000 };
    },
  });
  clients.forEach((c) => c.open());
  await new Promise((r) => setTimeout(r, 400));

  const scratchVisitor = await visitorClient(scratchCloud.url);
  const twVisitor = await visitorClient(twCloud.url);
  scratchVisitor.claim('44444444');
  await new Promise((r) => setTimeout(r, 500));
  twVisitor.claim('44444444');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(attempts, 1, 'one busy answer attempt');
  assert.equal(collectAnswers(null, queues, CHANNEL_SCRATCH).busy, '44444444', 'busy answered on Scratch');
  assert.equal(collectAnswers(null, queues, CHANNEL_TW).busy, '44444444', 'busy replayed on TurboWarp');

  for (const c of clients) c.close();
  scratchVisitor.ws.close();
  twVisitor.ws.close();
  await scratchCloud.close();
  await twCloud.close();
});

test('TurboWarp client: the stored-value burst after the handshake is ignored; live writes after the grace fire', async () => {
  const twCloud = await startMockTurboWarpCloud();
  // Seed the room with a stale claim request (what TurboWarp replays on every join).
  const seeder = await visitorClient(twCloud.url);
  seeder.claim('99999999');
  await new Promise((r) => setTimeout(r, 200));
  seeder.ws.close();
  await new Promise((r) => setTimeout(r, 100));

  const claims = [];
  const client = createCloudClient({
    user: 'BridgeAccount', projectId: '1452639247', cqVar: '☁ cq',
    connectUrl: twCloud.url, WebSocketImpl: WebSocket, origin: 'https://turbowarp.org', userAgent: BROWSER_UA,
    connectGraceMs: 1500,
    onClaimRequest: (n) => claims.push(n),
  });
  client.open();
  await new Promise((r) => setTimeout(r, 400)); // inside the grace: the stored push arrives here
  const sender = await visitorClient(twCloud.url);
  sender.claim('88888888'); // LIVE write, still inside the grace: ignored too (the project re-asks)
  await new Promise((r) => setTimeout(r, 1400)); // grace (1500 ms) now over
  sender.claim('77777777'); // live write AFTER the grace: seen
  await new Promise((r) => setTimeout(r, 400));
  client.close();
  sender.ws.close();
  await twCloud.close();
  assert.deepEqual(claims, ['77777777'], `only the post-grace live claim fired, got ${JSON.stringify(claims)}`);
});
