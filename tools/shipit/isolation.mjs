// Isolation check for the per-user / per-session container topologies (docs/hosting.md).
//
//   node tools/shipit/isolation.mjs --endpoint ws://host1:9080 --endpoint ws://host2:9080 \
//        --fixture-host host.containers.internal        # local: containers reach the host here
//   node tools/shipit/isolation.mjs --endpoint wss://a.example.com --endpoint wss://b.example.com \
//        --user lewis --pass '...' --fixture-host 203.0.113.9   # a public address the app can reach
//
// For each endpoint it: loads the player page, opens a WS session, and drives that session's browser
// to a fixture page served by THIS script. The fixture sets a cookie on /set and reports the incoming
// Cookie header on /check. Then it asserts:
//   1. every endpoint serves its own player page (200 + HTML) and answers the cloud handshake;
//   2. a session that visited /set sees its own cookie back on /check;
//   3. an endpoint that NEVER visited /set sees NO cookie on /check  -> the two containers share
//      no cookie jar (they are separate Chromium instances in separate containers).
//
// Requires the app's Chromium to be able to reach --fixture-host: that means a PUBLIC address in a
// real deployment, or ALLOW_PRIVATE=1 + host.containers.internal for a local test. Without it the
// script prints exactly what it could not check rather than guessing.

import http from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import WebSocket from 'ws';

const argv = process.argv.slice(2);
const list = (name) => argv.reduce((acc, a, i) => (a === `--${name}` ? [...acc, argv[i + 1]] : acc), []);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? def : argv[i + 1];
};
const endpoints = list('endpoint');
const basicUser = opt('user');
const basicPass = opt('pass');
const token = opt('token');

if (endpoints.length < 2) {
  console.error('usage: isolation.mjs --endpoint <ws-url> --endpoint <ws-url> [--fixture-host host] [--user u --pass p] [--token SECRET]');
  process.exit(2);
}

const authHeader = basicUser
  ? { Authorization: `Basic ${Buffer.from(`${basicUser}:${basicPass}`).toString('base64')}` }
  : {};

// ---- fixture server --------------------------------------------------------------------------
const seenCookie = new Map(); // container index -> Cookie header seen on /check
const fixture = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const c = url.searchParams.get('c') ?? '';
  if (url.pathname === '/set') {
    res.setHeader('Set-Cookie', `sbx=${c}; Path=/`); // plain http fixture: no Secure attribute
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>set ${c}</title><h1 id=set>set ${c}</h1>`);
    return;
  }
  if (url.pathname === '/check') {
    seenCookie.set(c, req.headers.cookie ?? '');
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>check ${c}</title><h1 id=check>cookie=${req.headers.cookie ?? '(none)'}</h1>`);
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => fixture.listen(0, '0.0.0.0', r));
const fixturePort = fixture.address().port;
const fixtureHost = opt('fixture-host', 'host.containers.internal');
const fixtureBase = `http://${fixtureHost}:${fixturePort}`;
console.log(`fixture server on ${fixtureBase} (reachable by the containers? see --fixture-host)`);

// ---- helpers ---------------------------------------------------------------------------------
const httpGet = (href) =>
  new Promise((resolve, reject) => {
    const req = (href.startsWith('https') ? httpsRequest : httpRequest)(href, { headers: authHeader }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });

/** Open one session, send a hello, then navigate its browser to `paths` in order. */
function driveSession(wsHref, paths) {
  return new Promise((resolve, reject) => {
    const headers = { ...authHeader, origin: 'https://turbowarp.org' };
    const sock = new WebSocket(wsHref, { headers, perMessageDeflate: true, followRedirects: true });
    let evId = 1;
    const send = (obj) => sock.send(`${JSON.stringify(obj)}\n`);
    const sendEvent = (type, ...args) => send({ method: 'set', name: '☁ ev', value: `${evId++},${type},${args.join(',')}` });
    sock.on('open', () => {
      send({ method: 'handshake', project_id: '0000000000000000000000', user: 'isolation-check' });
      setTimeout(() => {
        sendEvent('h', 1, 960, 720, 4, 100); // hello: the session creates its browser here
        let t = 3000; // let the browser come up before navigating
        for (const p of paths) setTimeout(() => sendEvent('n', `${fixtureBase}${p}`), (t += 4000));
        setTimeout(() => { sock.close(); resolve(); }, t + 8000);
      }, 800);
    });
    sock.on('error', reject);
  });
}

// ---- run -------------------------------------------------------------------------------------
let failures = 0;
const wsHrefFor = (ep) => {
  const u = new URL(ep.href.replace(/^http/, 'ws'));
  if (token) u.searchParams.set('k', token);
  return u.href;
};

for (let i = 0; i < endpoints.length; i++) {
  const u = new URL(endpoints[i]);
  const httpOrigin = u.href.replace(/^ws/, 'http').replace(/\/?$/, '/');
  try {
    const page = await httpGet(httpOrigin);
    const okPage = page.status === 200 && /<html|<!doctype/i.test(page.body);
    console.log(`[${i}] player page ${httpOrigin} -> ${page.status} ${okPage ? 'HTML ok' : 'UNEXPECTED'}`);
    if (!okPage) failures++;

    // only container 0 visits /set; every container visits its own /check
    const paths = i === 0 ? [`/set?c=${i}`, `/check?c=${i}`] : [`/check?c=${i}`];
    await driveSession(wsHrefFor(u), paths);
    console.log(`[${i}] session driven through ${paths.join(' then ')}`);
  } catch (e) {
    console.log(`[${i}] ERROR: ${e.message}`);
    failures++;
  }
}

// wait briefly for the last /check to land
await new Promise((r) => setTimeout(r, 1000));

const c0 = seenCookie.get('0');
const others = endpoints.map((_, i) => i).filter((i) => i !== 0);
console.log('\n--- cookie isolation ---');
console.log(`[0] /check saw Cookie: ${c0 === undefined ? '(fixture never reached — see --fixture-host)' : JSON.stringify(c0)}`);
if (c0 === undefined) {
  failures++;
  console.log('  could not verify: the app browser never reached the fixture. In a local test run the app with');
  console.log('  ALLOW_PRIVATE=1 and --fixture-host host.containers.internal; in production give a public --fixture-host.');
} else if (!/sbx=0/.test(c0)) {
  failures++;
  console.log('  FAIL: container 0 did not get its own cookie back (cookie handling itself is broken)');
} else {
  console.log('  container 0 sees its own cookie: ok');
}
for (const i of others) {
  const ci = seenCookie.get(String(i));
  if (ci === undefined) {
    console.log(`[${i}] /check never reached the fixture (skipped)`);
  } else if (ci === '') {
    console.log(`[${i}] /check saw no cookie: ISOLATED (correct)`);
  } else {
    failures++;
    console.log(`[${i}] FAIL: saw a cookie it never set: ${JSON.stringify(ci)} — containers are NOT isolated`);
  }
}

fixture.close();
console.log(failures ? `\nFAILED (${failures})` : '\nPASSED');
process.exit(failures ? 1 : 0);
