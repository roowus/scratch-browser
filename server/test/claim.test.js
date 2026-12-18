// The claim-a-slot gate (docs/claiming.md): /claim hands out single-use tokens, /play/<token> serves
// the player with the token baked into its cloud URL, and the WebSocket server refuses everything
// else. Fake session, real cloud server + real claim store, like the live tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once, EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { startCloudServer } from '../src/cloud.js';
import { LiveSession } from '../src/live.js';
import { claimFromProject, createClaimStore, createClaimHandler, admitConnection, linkBaseUrl, mintToken, TOKEN_BYTES } from '../src/claim.js';
import { createPlayerHandler, renderPlayer } from '../src/player.js';

// A tiny fake clock for the pure store tests; integration tests just use short real times.
function clock() {
  let t = 0;
  return { now: () => t, tick: (ms) => (t += ms) };
}

test('tokens are 128-bit URL-safe and never repeat', () => {
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const t = mintToken();
    assert.match(t, /^[A-Za-z0-9_-]+$/, 'base64url: safe in a URL path and a query');
    assert.equal(Buffer.from(t, 'base64url').length, TOKEN_BYTES, '16 bytes = 128 bits');
    seen.add(t);
  }
  assert.equal(seen.size, 2000, 'no collision in 2000 draws');
});

test('store: claim under capacity, and a full store answers with the retry hint', () => {
  const c = clock();
  const store = createClaimStore({ capacity: 2, now: c.now });
  const a = store.allocate().token;
  const b = store.allocate().token;
  store.use(a, { id: 'A' });
  store.use(b, { id: 'B' });
  const full = store.allocate();
  assert.equal(full.ok, false);
  assert.ok(full.retryMs > 0, 'the friendly page gets its "retry in ~N s" hint');
});

test('store: an unspent token holds no slot; a connected one does, until grace runs out', () => {
  const c = clock();
  const store = createClaimStore({ capacity: 1, ttlMs: 3_600_000, graceMs: 60_000, now: c.now });
  const a = store.allocate().token;
  assert.ok(store.allocate().ok, 'unclaimed tokens do not block anyone');
  const connA = { id: 'A' };
  assert.equal(store.use(a, connA).ok, true);
  assert.equal(store.allocate().ok, false, 'a live tokened connection is at capacity');

  // Connection closes: the token keeps its slot through the reload grace, then frees it.
  store.release(a, connA);
  assert.equal(store.allocate().ok, false, 'in grace the slot is still held');
  c.tick(60_001);
  assert.equal(store.allocate().ok, true, 'after the grace the slot is free again');
});

test('store: one live connection per token; only the bound connection can release it', () => {
  const c = clock();
  const store = createClaimStore({ capacity: 3, now: c.now });
  const token = store.allocate().token;
  const connA = { id: 'A' };
  const connB = { id: 'B' };
  assert.equal(store.use(token, connA).ok, true);
  const again = store.use(token, connB);
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'live');
  store.release(token, connB, 'wrong releaser must be ignored');
  assert.equal(store.use(token, connB).reason, 'live', 'still bound to A');
  store.release(token, connA);
  assert.equal(store.use(token, connB).ok, true, 'grace rebind: B took over after A closed');
});

test('store: the reload grace rebinds the same token, and expires after graceMs', () => {
  const c = clock();
  const store = createClaimStore({ capacity: 2, graceMs: 10_000, now: c.now });
  const token = store.allocate().token;
  const connA = { id: 'A' };
  const connB = { id: 'B' };
  assert.equal(store.use(token, connA).ok, true);
  store.release(token, connA);
  c.tick(9_000);
  assert.equal(store.use(token, connB).ok, true, 'just inside the grace window: the reload reconnects');
  assert.equal(store.use(token, connB).reason, 'live', 'and it is bound to B now');
  store.release(token, connB);
  c.tick(10_001);
  assert.equal(store.use(token, { id: 'C' }).ok, false, 'the grace window has passed (pruned: the token is simply gone)');
});

test('store: an expired token is refused (TTL, and grace gone)', () => {
  const c = clock();
  const store = createClaimStore({ capacity: 2, ttlMs: 1_000, graceMs: 500, now: c.now });
  const spent = store.allocate().token;
  const unspent = store.allocate().token;
  assert.equal(store.use(spent, {}).ok, true);
  store.release(spent, {});

  c.tick(1_200); // TTL gone for both; the spent one's grace is gone too
  assert.equal(store.use(spent, {}).ok, false);
  assert.equal(store.use(unspent, {}).ok, false, 'an unspent token dies with its TTL');
  assert.equal(store.stats().held, 0, 'pruned: expired tokens are swept, they hold nothing');
});

test('store: busy is distinct from invalid - a race of unspent tokens is refused at connect time', () => {
  const c = clock();
  const store = createClaimStore({ capacity: 1, now: c.now });
  const a = store.allocate().token;
  const b = store.allocate().token; // both claimed while nothing was live
  assert.equal(store.use(a, {}).ok, true);
  const verdict = store.use(b, {});
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'busy');
  assert.equal(store.use('no-such-token', {}).reason, 'invalid');
});

test('store: release after grace expiry does not resurrect anything, and re-release is a no-op', () => {
  const c = clock();
  const store = createClaimStore({ capacity: 1, graceMs: 100, now: c.now });
  const token = store.allocate().token;
  const conn = {};
  assert.equal(store.use(token, conn).ok, true);
  store.release(token, conn);
  store.release(token, conn); // double close (ws can emit once, but be safe)
  c.tick(101);
  assert.equal(store.check(token).ok, false);
});

// --- HTTP + WebSocket integration: real cloud server, claim handler in front, fake session behind ---

const PAGE = '<script>new WebSocketProvider("ws://__CLOUD_HOST__", "1")</script>';

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.started = 0;
    this.closed = 0;
  }
  async start() {
    this.started++;
  }
  async resize() {}
  async setView(v) {
    return this.resize(v);
  }
  async setCaptureFormat() {
    return true;
  }
  async screenshot() {
    return { W: 8, H: 8, rgb: new Uint8Array(8 * 8 * 3) };
  }
  async navigate() {
    return { ok: true };
  }
  async close() {
    this.closed++;
    this.emit('close');
  }
}

function harness({ capacity = 1, ttlMs = 3_600_000, graceMs = 60_000, closeDelayMs = 40 } = {}) {
  const fake = new FakeSession();
  const state = { live: null, admits: 0 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-test-'));
  const playerFile = path.join(dir, 'browser.html');
  fs.writeFileSync(playerFile, PAGE);
  const store = createClaimStore({ capacity, ttlMs, graceMs });
  const serverP = startCloudServer({
    port: 0,
    httpHandler: createClaimHandler({
      store,
      fallback: createPlayerHandler(playerFile),
      playerFile,
    }),
    onConnection: (conn) => {
      if (!admitConnection(store, conn, { closeDelayMs })) return;
      state.admits++;
      state.live = new LiveSession(conn, {
        makeSession: () => fake,
        settleMs: 0,
        // the `c` claim wiring, exactly as index.js does it (docs/claiming.md "Claim from within the project")
        onClaim: () => claimFromProject(store, conn, conn.request, { publicUrl: state.publicUrl }),
      });
    },
  });
  return serverP.then((server) => ({
    server,
    store,
    fake,
    state,
    base: `http://127.0.0.1:${server.port}`,
    wsUrl: (token) => `ws://127.0.0.1:${server.port}${token === undefined ? '' : `/?t=${token}`}`,
    close: async () => {
      fs.rmSync(dir, { recursive: true, force: true });
      await server.close().catch(() => {});
    },
  }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll a condition, bounded (the server notices a socket close a tick after the client does). */
async function until(pred, ms = 2000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}

/**
 * Open a socket expected to be REFUSED: collect every frame from construction (the refusal is sent
 * the moment the server accepts the upgrade, which can beat the client's 'open') and resolve with
 * the close code. The server closes refusals 4003 after closeDelayMs.
 */
function refusedConnection(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', (d) => messages.push(d.toString()));
    ws.on('close', (code) => resolve({ code, messages }));
  });
}
/** Wait for the server side to notice a close (the store's release), bounded. */
async function untilStoreQuiet(store, ms = 2000) {
  const t0 = Date.now();
  while (store.stats().active > 0 && Date.now() - t0 < ms) await sleep(10);
}

test('claim page: GET /claim is the form, POST /claim redirects to a personalised player page', async () => {
  const h = await harness();
  try {
    const get = await fetch(`${h.base}/claim`);
    assert.equal(get.status, 200);
    const page = await get.text();
    assert.match(page, /<form method="post" action="\/claim">/);
    assert.match(page, /Get my session/);
    assert.match(page, /Nothing you do there is saved/i);

    const post = await fetch(`${h.base}/claim`, { method: 'POST', redirect: 'manual' });
    assert.equal(post.status, 303);
    const location = post.headers.get('location');
    assert.match(location, /^\/play\/[A-Za-z0-9_-]+$/);

    const play = await fetch(`${h.base}${location}`);
    assert.equal(play.status, 200);
    const body = await play.text();
    assert.ok(body.includes(`"/?t=${location.slice('/play/'.length)}"`), 'the cloud URL carries the token');
    assert.ok(!body.includes('__CLOUD_HOST__'));

    // The landing page points visitors at the claim page; /bench and friends still fall through.
    const root = await fetch(`${h.base}/`, { redirect: 'manual' });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get('location'), '/claim');
    assert.equal((await fetch(`${h.base}/elsewhere`)).status, 404);
  } finally {
    await h.close();
  }
});

test('claim when full: the friendly busy page with a retry hint, and no token is minted', async () => {
  const h = await harness({ capacity: 1 });
  try {
    const t = h.store.allocate().token;
    const conn = new WebSocket(h.wsUrl(t));
    await once(conn, 'open');
    await until(() => h.store.stats().live === 1); // the token is now live: capacity is spent
    assert.equal(h.store.stats().active, 1);

    const res = await fetch(`${h.base}/claim`, { method: 'POST', redirect: 'manual' });
    assert.equal(res.status, 503);
    assert.equal(Number(res.headers.get('retry-after')) > 0, true, 'a Retry-After hint travels with the page');
    const body = await res.text();
    assert.match(body, /All slots are busy/);
    assert.match(body, /Try again in about <strong>\d+ seconds</);

    const get = await fetch(`${h.base}/claim`);
    assert.match(await get.text(), /All slots are busy right now/);
    conn.close();
  } finally {
    await h.close();
  }
});

test('a /play link for an unknown or dead token is a friendly dead end, not the player', async () => {
  const h = await harness();
  try {
    const dead = await fetch(`${h.base}/play/AAAA-not-a-token`);
    assert.equal(dead.status, 404);
    const body = await dead.text();
    assert.match(body, /Get a fresh session/);
    assert.ok(!body.includes('WebSocketProvider'), 'no player for a dead token');
  } finally {
    await h.close();
  }
});

test('the WS is refused without a token, and told why before the close', async () => {
  const h = await harness();
  try {
    const { code, messages } = await refusedConnection(h.wsUrl(undefined));
    assert.equal(code, 4003);
    assert.ok(messages.some((m) => m.includes('☁ st') && m.includes('needs a fresh session')), 'the project shows st: why it was refused');
    assert.equal(h.state.admits, 0);
    assert.equal(h.state.live, null, 'no session was created for a tokenless connection');
  } finally {
    await h.close();
  }
});

test('a valid token connects and gets a real session', async () => {
  const h = await harness();
  try {
    const token = h.store.allocate().token;
    const ws = new WebSocket(h.wsUrl(token));
    await once(ws, 'open');
    ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 'visitor' }) + '\n');
    // The private browser session starts when the project announces its scene size (the `h` event).
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: '1,h,1,64,48,3' }) + '\n');
    const t0 = Date.now();
    while (h.fake.started === 0 && Date.now() - t0 < 4000) await sleep(10);
    assert.equal(h.fake.started, 1, 'the private browser session started');
    assert.equal(h.store.stats().active, 1);
    ws.close();
  } finally {
    await h.close();
  }
});

test('a spent token (connection closed, grace over) is refused; within the grace a reload keeps the slot', async () => {
  const h = await harness({ graceMs: 300 });
  try {
    const token = h.store.allocate().token;
    const first = new WebSocket(h.wsUrl(token));
    await once(first, 'open');
    await until(() => h.store.stats().live === 1);
    first.close();
    await until(() => h.store.stats().live === 0); // the server released it...
    assert.equal(h.store.stats().active, 1, '...but the grace keeps the slot');

    const reloaded = new WebSocket(h.wsUrl(token));
    await once(reloaded, 'open');
    await until(() => h.store.stats().live === 1);
    assert.ok(h.state.live, 'an accidental refresh inside the grace reconnected fine');
    reloaded.close();
    await until(() => h.store.stats().live === 0);

    await sleep(350); // past the 300 ms grace
    const admitsBefore = h.state.admits; // first connection + the reload were both legitimately admitted
    const { code, messages } = await refusedConnection(h.wsUrl(token));
    assert.equal(code, 4003);
    assert.ok(messages.some((m) => m.includes('needs a fresh session')));
    assert.equal(h.state.admits, admitsBefore, 'the spent token created no new session');
  } finally {
    await h.close();
  }
});

test('an expired token is refused, and a second live connection on a live token is refused', async () => {
  const h = await harness({ ttlMs: 250, graceMs: 60_000 });
  try {
    const token = h.store.allocate().token;
    await sleep(300); // TTL passes, nothing used it
    const expired = await refusedConnection(h.wsUrl(token));
    assert.equal(expired.code, 4003);
    assert.ok(expired.messages.some((m) => m.includes('needs a fresh session')));
    assert.equal(h.state.admits, 0);

    // One live connection per token: claim, connect, then try a second socket with the same token.
    const t2 = h.store.allocate().token;
    const a = new WebSocket(h.wsUrl(t2));
    await once(a, 'open');
    await until(() => h.store.stats().live === 1);
    const second = await refusedConnection(h.wsUrl(t2));
    assert.equal(second.code, 4003);
    assert.ok(second.messages.length > 0, 'the second socket is told why');
    assert.equal(h.state.admits, 1, 'only the first connection got a session');
    assert.ok(h.state.live, 'the first connection is untouched');
    a.close();
  } finally {
    await h.close();
  }
});

test('a token race (all claimed up front) is refused as busy at connect time with its own message', async () => {
  const h = await harness({ capacity: 1 });
  try {
    const a = h.store.allocate().token;
    const b = h.store.allocate().token; // claimed before either connected: allocation reserves nothing
    const wsa = new WebSocket(h.wsUrl(a));
    await once(wsa, 'open');
    await until(() => h.store.stats().live === 1);
    const { code, messages } = await refusedConnection(h.wsUrl(b));
    assert.equal(code, 4003);
    assert.ok(messages.some((m) => m.includes('all sessions are busy')), 'the busy wording, not "the link is bad"');
    wsa.close();
  } finally {
    await h.close();
  }
});

test('renderPlayer with a token produces a working wss expression that carries it', () => {
  const out = renderPlayer(PAGE, 'abc_123');
  assert.ok(!out.includes('__CLOUD_HOST__'));
  assert.ok(out.includes('+ "/?t=abc_123"'), 'appended to the location-based expression');
  assert.ok(out.includes('location.host'));
});

// --- the `c` event: claiming from WITHIN a connected project (docs/claiming.md) ---

test('claimFromProject: a connected project gets a fresh full link on ☁ link AND the status channel', () => {
  const store = createClaimStore({ capacity: 2 });
  const sent = [];
  const conn = { send: (updates) => sent.push(updates) };
  const link = claimFromProject(store, conn, { headers: { host: 'browser.example.com' } });
  assert.match(link, /^http:\/\/browser\.example\.com\/play\/[A-Za-z0-9_-]+$/, 'scheme + host from the Host header');
  assert.deepEqual(sent, [[['☁ link', link], ['☁ st', `your link: ${link}`]]], 'both replies in one frame, link variable first');
});

test('linkBaseUrl: PUBLIC_URL wins (trailing slash trimmed); x-forwarded-proto is honoured; no host -> null', () => {
  assert.equal(linkBaseUrl({ headers: { host: 'internal:9080' } }, 'https://browser.example.com/'), 'https://browser.example.com');
  assert.equal(linkBaseUrl({ headers: { host: 'internal:9080', 'x-forwarded-proto': 'https' } }, undefined), 'https://internal:9080');
  assert.equal(linkBaseUrl({ headers: { host: 'h', 'x-forwarded-proto': 'https, http' } }, undefined), 'https://h');
  assert.equal(linkBaseUrl({ headers: { host: 'h' } }, undefined), 'http://h', 'a plain local connection is http');
  assert.equal(linkBaseUrl({}, undefined), null);
});

test('claimFromProject: a full store answers with the honest busy status instead, and mints nothing', () => {
  const store = createClaimStore({ capacity: 1 });
  store.use(store.allocate().token, {}); // the only slot is live (our own connection's token)
  const sent = [];
  const conn = { send: (updates) => sent.push(updates) };
  assert.equal(claimFromProject(store, conn, { headers: { host: 'x' } }), null);
  assert.equal(sent.length, 1, 'one reply frame');
  assert.equal(sent[0].length, 1, 'no ☁ link when there is no slot');
  assert.match(sent[0][0][0], /☁ st/);
  assert.match(sent[0][0][1], /all sessions are busy right now/);
  assert.match(sent[0][0][1], /try again in ~\d+ s/);
});

test('the `c` event from a connected project mints a fresh link over the cloud connection', async () => {
  const h = await harness({ capacity: 2 });
  try {
    const token = h.store.allocate().token;
    const ws = new WebSocket(h.wsUrl(token));
    const messages = [];
    ws.on('message', (d) => messages.push(...d.toString().split('\n').filter(Boolean)));
    await once(ws, 'open');
    ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 'visitor' }) + '\n');
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: '1,c' }) + '\n'); // the bare claim
    await until(() => messages.some((m) => m.includes('☁ link')));
    const linkLine = messages.map((m) => JSON.parse(m)).find((m) => m.name === '☁ link');
    assert.match(
      linkLine.value,
      /^http:\/\/127\.0\.0\.1:\d+\/play\/[A-Za-z0-9_-]+$/,
      'a FULL personal url, built from the connection Host header',
    );
    assert.notEqual(linkLine.value, `/play/${token}`, 'a FRESH token, not the connected project\'s own');
    const status = messages.map((m) => JSON.parse(m)).find((m) => m.name === '☁ st' && m.value.startsWith('your link: '));
    assert.equal(status.value, `your link: ${linkLine.value}`, 'the status channel shows the link in the URL field');
    ws.close();
  } finally {
    await h.close();
  }
});

test('the `c` event when every slot is taken answers with the busy status and mints nothing', async () => {
  const h = await harness({ capacity: 1 });
  try {
    const token = h.store.allocate().token;
    const ws = new WebSocket(h.wsUrl(token)); // our own connection holds the only slot
    const messages = [];
    ws.on('message', (d) => messages.push(...d.toString().split('\n').filter(Boolean)));
    await once(ws, 'open');
    ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 'visitor' }) + '\n');
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: '1,c' }) + '\n');
    await until(() => messages.some((m) => m.includes('all sessions are busy right now')));
    assert.equal(messages.some((m) => m.includes('☁ link')), false, 'no link variable when there is no slot');
    assert.equal(h.store.stats().held, 1, 'no token was minted: only our own connection\'s exists');
    ws.close();
  } finally {
    await h.close();
  }
});
