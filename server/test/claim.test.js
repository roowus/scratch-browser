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
import { claimFromProject, claimLinks, createClaimStore, createClaimHandler, admitConnection, linkBaseUrl, mintToken, RESERVED_HOST_LABEL, TOKEN_BYTES, wildcardKey } from '../src/claim.js';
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

function harness({
  capacity = 1,
  ttlMs = 3_600_000,
  graceMs = 60_000,
  closeDelayMs = 40,
  wildcardBase = null,
  autoTtlMs = 0,
  publicUrl = undefined,
  turboProjectId = null,
  bridgeSecret = undefined,
} = {}) {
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
      bridgeSecret,
    }),
    onConnection: (conn) => {
      if (!admitConnection(store, conn, { closeDelayMs, wildcardBase, autoTtlMs, publicUrl, turboProjectId })) return;
      state.admits++;
      state.live = new LiveSession(conn, {
        makeSession: () => fake,
        settleMs: 0,
        // the `c` claim wiring, exactly as index.js does it (docs/claiming.md "Claim from within the project")
        onClaim: () => claimFromProject(store, conn, conn.request, { publicUrl: state.publicUrl, wildcardBase, turboProjectId }),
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
    wsUrlWithHost: (host, token) => `ws://127.0.0.1:${server.port}/${token ? `?t=${token}` : ''}`,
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
    assert.match(body, /0 of 1 free/, 'the full page says the slot counts, not just "busy"');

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
  assert.match(sent[0][0][1], /all sessions are busy right now/);
  assert.match(sent[0][0][1], /try again in ~\d+ s/);
  assert.match(sent[0][0][1], /\(0\/1 sessions free\)/, 'the busy status carries the slot counts the server KNOWS');
});

test('/bridge/mint when full: the busy JSON carries the slot counts for the busy answer', async () => {
  const h = await harness({ capacity: 2, bridgeSecret: 'sekrit' });
  try {
    const t = h.store.allocate().token;
    const conn = new WebSocket(h.wsUrl(t));
    await once(conn, 'open');
    await until(() => h.store.stats().live === 1);
    const mint = async () => {
      const res = await fetch(`${h.base}/bridge/mint`, { method: 'POST', headers: { 'x-bridge-secret': 'sekrit' } });
      assert.equal(res.status, 200);
      return res.json();
    };
    // One slot left: the mint succeeds, the JSON shape is unchanged.
    const free1 = await mint();
    assert.equal(free1.ok, true);
    assert.match(free1.token, /^[A-Za-z0-9_-]+$/);
    // An unspent token holds no slot, so the next mint fits too -- then binding both fills the store.
    h.store.use(free1.token, { id: 'A' });
    h.store.use(t, conn);
    const busy = await mint();
    assert.equal(busy.ok, false);
    assert.equal(busy.free, 0, '0 slots free when the store refuses');
    assert.equal(busy.capacity, 2, 'the store capacity travels with the refusal');
    assert.ok(busy.retryMs > 0, 'the retry hint is still there');
    conn.close();
  } finally {
    await h.close();
  }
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

// --- the key IN THE HOSTNAME + the auto-claim (docs/claiming.md) ---

test('wildcardKey: the first label under the wildcard base is the claim candidate; the apex and plain hosts are not keys', () => {
  const BASE = 'scratch-browser.roow.us';
  assert.equal(wildcardKey('abc123.scratch-browser.roow.us', BASE), 'abc123', 'the first label is the key');
  assert.equal(wildcardKey('scratch-browser.roow.us', BASE), null, 'the APEX is never a key');
  assert.equal(wildcardKey('scratch-browser.roow.us.', BASE), null, 'the apex with a trailing FQDN dot either');
  assert.equal(wildcardKey('scratch-browser.roow.us:443', BASE), null, 'the apex behind a port either');
  assert.equal(wildcardKey('example.com', BASE), null, 'a plain host is not under the base at all');
  assert.equal(wildcardKey('127.0.0.1:9080', BASE), null, 'an IP host with a port');
  assert.equal(wildcardKey('a.b.scratch-browser.roow.us', BASE), null, 'deeper subdomains are not first-label keys');
  assert.equal(wildcardKey('cloud.scratch-browser.roow.us', BASE), 'cloud', 'the reserved label is returned as a candidate... ');
  assert.equal(RESERVED_HOST_LABEL, 'cloud', '...and admitConnection is what refuses it');
  assert.equal(wildcardKey('ABC123.Scratch-Browser.Roow.Us', BASE), 'ABC123', 'the base matches case-insensitively, but the key keeps its case (tokens are case-sensitive base64url)');
  assert.equal(wildcardKey('abc123.scratch-browser.roow.us:8443', BASE), 'abc123', 'a port is stripped');
  assert.equal(wildcardKey('abc123.scratch-browser.roow.us', null), null, 'no base configured: no keys');
  assert.equal(wildcardKey(null, BASE), null, 'no Host header: no keys');
});

test('store: allocate({ ttlMs }) gives ONE token its own (shorter) lifetime; others keep the store TTL', () => {
  const c = clock();
  const store = createClaimStore({ capacity: 2, ttlMs: 3_600_000, now: c.now });
  const short = store.allocate({ ttlMs: 1000 }).token;
  const normal = store.allocate().token;
  c.tick(1500);
  assert.equal(store.check(short).ok, false, 'the per-token TTL ran out');
  assert.equal(store.check(normal).ok, true, 'the store-wide TTL still governs the others');
});

test('claimLinks: one frame with the mirror link, the TurboWarp tokened-hostname link, and the status', () => {
  const frame = claimLinks('tok_123', { linkBase: 'https://browser.example.com', wildcardBase: 'scratch-browser.roow.us', turboProjectId: '1452639247' });
  assert.deepEqual(frame, [
    ['☁ link', 'https://browser.example.com/play/tok_123'],
    [
      '☁ l2',
      // The TurboWarp link also hands TurboWarp the custom extensions (server/src/ext.js).
      'https://turbowarp.org/1452639247?cloud_host=wss://tok_123.scratch-browser.roow.us' +
        '&extension=https://browser.example.com/ext/audio-extension.js' +
        '&extension=https://browser.example.com/ext/clipboard-extension.js',
    ],
    ['☁ st', 'your link: https://browser.example.com/play/tok_123'],
  ]);
  const noBase = claimLinks('t', { linkBase: null, wildcardBase: 'scratch-browser.roow.us', turboProjectId: '9' });
  assert.match(noBase[1][1], /^https:\/\/turbowarp\.org\/9\?cloud_host=wss:\/\/t\.scratch-browser\.roow\.us&extension=https:\/\/scratch-browser\.roow\.us\/ext\//, 'no known origin: the https wildcard base serves the extensions');
  const minimal = claimLinks('t', { linkBase: null, wildcardBase: null, turboProjectId: null });
  assert.deepEqual(minimal, [['☁ link', '/play/t'], ['☁ st', 'your link: /play/t']], 'without a wildcard base there is no tokened hostname to point at, so no ☁ l2');
});

/** Open a socket with a FORGED Host header (the ws client sends it verbatim on the upgrade). */
function refusedConnectionWithHost(host, url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { host } });
    const messages = [];
    ws.on('message', (d) => messages.push(d.toString()));
    ws.on('close', (code) => resolve({ code, messages }));
  });
}

/** Open a socket expected to be ADMITTED, carrying its claim key in the Host header. */
function connectWithHost(host, url) {
  const ws = new WebSocket(url, { headers: { host } });
  return ws;
}

test('admission via the Host header: a LIVE claim in the hostname connects and gets a session', async () => {
  const h = await harness({ capacity: 1, wildcardBase: 'scratch-browser.roow.us' });
  try {
    const token = h.store.allocate().token;
    const ws = connectWithHost(`${token}.scratch-browser.roow.us`, h.wsUrlWithHost()); // NO ?t=: the hostname carries it
    await once(ws, 'open');
    ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 'visitor' }) + '\n');
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: '1,h,1,64,48,3' }) + '\n');
    const t0 = Date.now();
    while (h.fake.started === 0 && Date.now() - t0 < 4000) await sleep(10);
    assert.equal(h.fake.started, 1, 'the hostname key admitted the connection: the browser session started');
    assert.equal(h.store.stats().live, 1, 'the token is bound live');
    ws.close();
  } finally {
    await h.close();
  }
});

test('admission via the Host header: a LOWERCASED hostname (a real browser lowercases the Host) matches a mixed-case token', async () => {
  // Browsers send the Host header LOWERCASED (hostnames are case-insensitive on the wire), so the
  // key from `wss://<token>.<base>` always arrives lowercased. The hostname path must therefore
  // match the stored token case-INSENSITIVELY -- an exact match refused every real browser
  // (verified live 2026-12; the older tests only passed synthetic mixed-case Host headers).
  const h = await harness({ capacity: 1, wildcardBase: 'scratch-browser.roow.us' });
  try {
    const token = h.store.allocate().token;
    assert.notEqual(token, token.toLowerCase(), 'the minted token is mixed-case (base64url)');
    const ws = connectWithHost(`${token.toLowerCase()}.scratch-browser.roow.us`, h.wsUrlWithHost());
    await once(ws, 'open');
    ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 'visitor' }) + '\n');
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: '1,h,1,64,48,3' }) + '\n');
    const t0 = Date.now();
    while (h.fake.started === 0 && Date.now() - t0 < 4000) await sleep(10);
    assert.equal(h.fake.started, 1, 'the lowercased hostname key admitted the connection');
    assert.equal(h.store.stats().live, 1);
    ws.close();
  } finally {
    await h.close();
  }
});

test('admission via the Host header: an UNKNOWN or BOGUS label is refused exactly like a bad token', async () => {
  const h = await harness({ capacity: 2, wildcardBase: 'scratch-browser.roow.us' });
  try {
    for (const label of ['AAAA-not-a-token', 'neverminted00000000000000']) {
      const { code, messages } = await refusedConnectionWithHost(`${label}.scratch-browser.roow.us`, h.wsUrlWithHost());
      assert.equal(code, 4003, `${label} refused`);
      assert.ok(messages.some((m) => m.includes('☁ st') && m.includes('needs a fresh session')), 'the bad-token wording, not busy');
      assert.equal(h.state.admits, 0, 'no session for an unknown hostname key');
      assert.equal(h.store.stats().held, 0, 'nothing was minted either');
    }
  } finally {
    await h.close();
  }
});

test('the reserved "cloud" hostname is NEVER a claim key: refused like a bad token even with a slot free', async () => {
  const h = await harness({ capacity: 1, wildcardBase: 'scratch-browser.roow.us' });
  try {
    const { code, messages } = await refusedConnectionWithHost('cloud.scratch-browser.roow.us', h.wsUrlWithHost());
    assert.equal(code, 4003);
    assert.ok(messages.some((m) => m.includes('needs a fresh session')));
    assert.equal(h.state.admits, 0);
    assert.equal(h.store.stats().held, 0, 'no auto-claim for the reserved label either');
  } finally {
    await h.close();
  }
});

test('an explicit ?t= token wins over the hostname when both are present', async () => {
  const h = await harness({ capacity: 2, wildcardBase: 'scratch-browser.roow.us' });
  try {
    const live = h.store.allocate().token;
    // A live claim in the hostname, but a BOGUS token in the query: the query is explicit, so the
    // bogus one is judged and the connection is refused.
    const { code, messages } = await refusedConnectionWithHost(`${live}.scratch-browser.roow.us`, h.wsUrlWithHost(`${live}.scratch-browser.roow.us`, 'bogus-token'));
    assert.equal(code, 4003);
    assert.ok(messages.some((m) => m.includes('needs a fresh session')));
    assert.equal(h.store.stats().live, 0, 'the live hostname claim was not consumed');
    assert.equal(h.state.admits, 0);
  } finally {
    await h.close();
  }
});

test('auto-claim: a tokenless visitor via the apex host is minted a SHORT-TTL claim and admitted at once', async () => {
  const h = await harness({ capacity: 1, wildcardBase: 'scratch-browser.roow.us', autoTtlMs: 30 * 60_000, turboProjectId: '1452639247' });
  try {
    const ws = connectWithHost('scratch-browser.roow.us', h.wsUrlWithHost()); // the apex: no key, no ?t=
    const messages = [];
    ws.on('message', (d) => messages.push(...d.toString().split('\n').filter(Boolean)));
    await once(ws, 'open');
    await until(() => h.state.admits === 1, 4000);
    assert.equal(h.store.stats().live, 1, 'the minted token is bound to this connection');

    // The two links travel in the same frame, before the handshake even completes.
    await until(() => messages.some((m) => m.includes('☁ l2')), 4000);
    const link = messages.map((m) => JSON.parse(m)).find((m) => m.name === '☁ link');
    const l2 = messages.map((m) => JSON.parse(m)).find((m) => m.name === '☁ l2');
    const st = messages.map((m) => JSON.parse(m)).find((m) => m.name === '☁ st' && m.value.startsWith('your link: '));
    const token = link.value.slice(link.value.lastIndexOf('/') + 1);
    assert.match(link.value, /^http:\/\/scratch-browser\.roow\.us\/play\/[A-Za-z0-9_-]+$/, 'the mirror link, built from the request Host');
    assert.ok(
      l2.value.startsWith(`https://turbowarp.org/1452639247?cloud_host=wss://${token}.scratch-browser.roow.us&extension=http://scratch-browser.roow.us/ext/`),
      'the TurboWarp link puts the MINTED token in the hostname and carries the extension URLs',
    );
    assert.equal(st.value, `your link: ${link.value}`);
    assert.match(token, /^[A-Za-z0-9_-]{22}$/, 'a fresh 128-bit token');

    // The session runs with zero clicks.
    ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 'visitor' }) + '\n');
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: '1,h,1,64,48,3' }) + '\n');
    await until(() => h.fake.started === 1, 4000);
    ws.close();
  } finally {
    await h.close();
  }
});

test('auto-claim: the minted token dies with its short TTL while a hand-claimed link lives on', async () => {
  const h = await harness({ capacity: 2, wildcardBase: 'scratch-browser.roow.us', autoTtlMs: 500, graceMs: 60_000 });
  try {
    const handClaimed = h.store.allocate().token; // full TTL
    const ws = connectWithHost('scratch-browser.roow.us', h.wsUrlWithHost());
    const messages = [];
    ws.on('message', (d) => messages.push(...d.toString().split('\n').filter(Boolean)));
    await once(ws, 'open');
    await until(() => messages.some((m) => m.includes('☁ link')), 4000);
    const link = messages.map((m) => JSON.parse(m)).find((m) => m.name === '☁ link');
    const minted = link.value.slice(link.value.lastIndexOf('/') + 1);
    assert.equal(h.store.stats().live, 1, 'the minted token is bound to the connection');
    ws.close();
    await until(() => h.store.stats().live === 0); // the server released it (the grace keeps the slot)
    assert.equal(h.store.check(minted).ok, true, 'still alive: in its reload grace, within its short TTL');
    await sleep(600); // past the 500 ms auto-claim TTL
    assert.equal(h.store.check(minted).ok, false, 'the auto-claimed token expired with its short TTL');
    assert.equal(h.store.check(handClaimed).ok, true, 'the hand-claimed token keeps its full TTL');
    // And the DEAD token's hostname form is now refused exactly like any bad token.
    const { code, messages: refused } = await refusedConnectionWithHost(`${minted}.scratch-browser.roow.us`, h.wsUrlWithHost());
    assert.equal(code, 4003);
    assert.ok(refused.some((m) => m.includes('needs a fresh session')));
  } finally {
    await h.close();
  }
});

test('auto-claim skipped when full: the busy status, nothing minted, and the socket closed 4003', async () => {
  const h = await harness({ capacity: 1, wildcardBase: 'scratch-browser.roow.us', autoTtlMs: 30 * 60_000 });
  try {
    const t = h.store.allocate().token;
    const busy = new WebSocket(h.wsUrl(t));
    await once(busy, 'open');
    await until(() => h.store.stats().live === 1); // the only slot is taken by a hand-claimed connection

    const { code, messages } = await refusedConnectionWithHost('scratch-browser.roow.us', h.wsUrlWithHost());
    assert.equal(code, 4003);
    assert.ok(messages.some((m) => m.includes('☁ st') && m.includes('all sessions are busy right now')), 'the polite busy status');
    assert.equal(h.store.stats().held, 1, 'nothing was minted: only the hand-claimed token exists');
    assert.equal(h.state.admits, 1, 'no second session');
    busy.close();
  } finally {
    await h.close();
  }
});

test('auto-claim OFF (AUTO_CLAIM_TTL_MIN=0): a tokenless connection is refused exactly as before', async () => {
  const h = await harness({ capacity: 1, wildcardBase: 'scratch-browser.roow.us', autoTtlMs: 0 });
  try {
    const { code, messages } = await refusedConnectionWithHost('scratch-browser.roow.us', h.wsUrlWithHost());
    assert.equal(code, 4003);
    assert.ok(messages.some((m) => m.includes('needs a fresh session')));
    assert.equal(h.state.admits, 0);
    assert.equal(h.store.stats().held, 0);
  } finally {
    await h.close();
  }
});

test('the `c` event also replies with the TurboWarp tokened-hostname link when the wildcard base is set', async () => {
  const h = await harness({ capacity: 2, wildcardBase: 'scratch-browser.roow.us', turboProjectId: '1452639247' });
  try {
    const token = h.store.allocate().token;
    const ws = new WebSocket(h.wsUrl(token));
    const messages = [];
    ws.on('message', (d) => messages.push(...d.toString().split('\n').filter(Boolean)));
    await once(ws, 'open');
    ws.send(JSON.stringify({ method: 'handshake', project_id: '1', user: 'visitor' }) + '\n');
    ws.send(JSON.stringify({ method: 'set', name: '☁ ev', value: '1,c' }) + '\n');
    await until(() => messages.some((m) => m.includes('☁ l2')), 4000);
    const link = messages.map((m) => JSON.parse(m)).find((m) => m.name === '☁ link');
    const l2 = messages.map((m) => JSON.parse(m)).find((m) => m.name === '☁ l2');
    const fresh = link.value.slice(link.value.lastIndexOf('/') + 1);
    assert.ok(
      l2.value.startsWith(`https://turbowarp.org/1452639247?cloud_host=wss://${fresh}.scratch-browser.roow.us&extension=http://127.0.0.1:`),
      'the TurboWarp link carries the fresh token in the hostname',
    );
    assert.notEqual(fresh, token, 'a FRESH token, not the connected project\'s own');
    ws.close();
  } finally {
    await h.close();
  }
});

// --- the slot-LEAK regression (live 2026-12: 7 connect/close visits left the store 4/4 busy forever) ---

test('store: useWildcard returns the STORED token, and releasing with it frees the slot', () => {
  const c = clock();
  const store = createClaimStore({ capacity: 1, now: c.now });
  const token = store.allocate().token; // mixed-case base64url
  const conn = { id: 'A' };
  const verdict = store.useWildcard(token.toLowerCase(), conn); // the browser-lowercased form
  assert.equal(verdict.ok, true);
  assert.equal(verdict.token, token, 'the verdict names the STORED key, not the lowercased candidate');
  store.release(verdict.token, conn);
  assert.equal(store.stats().live, 0, 'released: the claim no longer holds a live slot');
});

test('THE LEAK: a lowercase-hostname connection RELEASES its claim on close (live 2026-12 slot leak)', async () => {
  const h = await harness({ capacity: 2, wildcardBase: 'scratch-browser.roow.us', graceMs: 60_000 });
  try {
    const token = h.store.allocate().token;
    const ws = connectWithHost(`${token.toLowerCase()}.scratch-browser.roow.us`, h.wsUrlWithHost());
    await once(ws, 'open');
    await until(() => h.store.stats().live === 1);
    ws.close();
    // The 108a711 leak: the close hook released the LOWERCASED host key, release() looked it up
    // exactly, missed, and the claim stayed live forever -- 4/4 busy with no sockets at all.
    await until(() => h.store.stats().live === 0);
    assert.equal(h.store.stats().active, 1, 'released, but the reload grace still holds the slot');
  } finally {
    await h.close();
  }
});

test('THE LEAK: ten connect/close cycles leave every slot free again', async () => {
  const h = await harness({ capacity: 2, wildcardBase: 'scratch-browser.roow.us', graceMs: 100 });
  try {
    for (let i = 0; i < 10; i++) {
      const minted = h.store.allocate();
      assert.equal(minted.ok, true, `cycle ${i + 1}: a slot is still free to mint (a leaked claim would have dried up by cycle 3)`);
      const ws = connectWithHost(`${minted.token.toLowerCase()}.scratch-browser.roow.us`, h.wsUrlWithHost());
      await once(ws, 'open');
      await until(() => h.store.stats().live === 1);
      ws.close();
      await until(() => h.store.stats().live === 0); // the server noticed the close and released
      await sleep(120); // past the 100 ms grace
      assert.equal(h.store.stats().active, 0, `cycle ${i + 1}: all slots free after the grace`);
    }
    assert.equal(h.store.stats().active, 0, 'the store ended where it started: nothing held');
  } finally {
    await h.close();
  }
});

test('the ?t= path still releases on close, and the slot is reusable after the grace', async () => {
  const h = await harness({ graceMs: 100 });
  try {
    const token = h.store.allocate().token;
    const ws = new WebSocket(h.wsUrl(token));
    await once(ws, 'open');
    await until(() => h.store.stats().live === 1);
    ws.close();
    await until(() => h.store.stats().live === 0);
    await sleep(120);
    assert.equal(h.store.stats().active, 0, 'the original path was never broken: the slot frees after the grace');
  } finally {
    await h.close();
  }
});

test('the auto-mint path releases on close too, and the slot is reusable after the grace', async () => {
  const h = await harness({ capacity: 1, wildcardBase: 'scratch-browser.roow.us', autoTtlMs: 30 * 60_000, graceMs: 100 });
  try {
    const ws = connectWithHost('scratch-browser.roow.us', h.wsUrlWithHost()); // tokenless: auto-mint
    await once(ws, 'open');
    await until(() => h.state.admits === 1, 4000);
    await until(() => h.store.stats().live === 1);
    ws.close();
    await until(() => h.store.stats().live === 0);
    await sleep(120);
    assert.equal(h.store.stats().active, 0, 'the minted claim freed its slot after the grace');
    assert.equal(h.store.allocate().ok, true, 'and the freed slot can be minted again');
  } finally {
    await h.close();
  }
});
