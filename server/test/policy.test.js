import test from 'node:test';
import assert from 'node:assert/strict';
import { checkUrl, isBlockedAddress, isBlockedHostname, normaliseInput, cachedResolver } from '../src/policy.js';

const PUBLIC = '93.184.216.34';
const dnsFor = (map) => async (host) => {
  if (!(host in map)) throw new Error('ENOTFOUND');
  return map[host];
};
const resolvePublic = async () => [PUBLIC];
const allowed = async (u, resolve = resolvePublic) => (await checkUrl(u, { resolve })).ok;
const refused = async (u, resolve = resolvePublic) => !(await checkUrl(u, { resolve })).ok;

test('isBlockedAddress: IPv4 blocked ranges', () => {
  const blocked = [
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.255.255.254',
    '169.254.169.254', '169.254.0.1', '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.0.2.5', '192.168.1.1',
    '198.18.0.1', '198.19.255.255', '198.51.100.1', '203.0.113.9', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
  ];
  for (const ip of blocked) assert.equal(isBlockedAddress(ip), true, ip);
});

test('isBlockedAddress: public IPv4 is allowed (including range edges)', () => {
  const ok = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '126.255.255.255',
    '128.0.0.1', '169.253.255.255', '169.255.0.0', '172.15.255.255', '172.32.0.0', '192.167.255.255', '192.169.0.0', '198.17.255.255', '198.20.0.0', '223.255.255.255'];
  for (const ip of ok) assert.equal(isBlockedAddress(ip), false, ip);
});

test('isBlockedAddress: IPv6', () => {
  const blocked = [
    '::', '::1', '0:0:0:0:0:0:0:1', '[::1]', '::0001', 'fe80::1', 'fe80::1%eth0', 'febf::1', 'fc00::1', 'fd12:3456::1', 'fec0::1',
    'ff02::1', 'ff00::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:10.0.0.1', '::ffff:192.168.0.1',
    '0:0:0:0:0:ffff:7f00:0001', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '64:ff9b::10.0.0.1', '64:ff9b:1::1',
    '2002:7f00:1::', '2002:a9fe:a9fe::1', '2002:0a00:0001::', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:db8::1', '100::1',
  ];
  for (const ip of blocked) assert.equal(isBlockedAddress(ip), true, ip);
  const ok = ['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:5db8:d822', '64:ff9b::808:808', '2002:0808:0808::1', '2a00:1450:4001::1'];
  for (const ip of ok) assert.equal(isBlockedAddress(ip), false, ip);
});

test('isBlockedAddress: exotic IPv4 spellings and garbage fail closed', () => {
  for (const ip of ['2130706433', '0x7f000001', '0x7f.1', '0177.0.0.1', '127.1', '017700000001', '0', '0x0', '2852039166', '3232235777', 'localhost', 'example.com', '', ' ', 'not an ip', '256.1.1.1', '1:2:3', ':::', null, undefined, 5, {}]) {
    assert.equal(isBlockedAddress(ip), true, String(ip));
  }
  // exotic spellings of public addresses are not blocked (0x08080808 = 8.8.8.8)
  assert.equal(isBlockedAddress('0x08080808'), false);
  assert.equal(isBlockedAddress('134744072'), false);
});

test('isBlockedHostname', () => {
  for (const h of ['localhost', 'LOCALHOST', 'localhost.', 'foo.localhost', 'a.b.localhost', 'metadata.google.internal', 'x.internal', 'internal', 'printer.local',
    'router.lan', 'host.localdomain', 'x.home.arpa', 'intranet', 'metadata', 'db', '']) {
    assert.equal(isBlockedHostname(h), true, h);
  }
  for (const h of ['example.com', 'sub.example.co.uk', 'notlocalhost.com', 'localhost.example.com', 'internal.example.com', 'xn--bcher-kva.example']) {
    assert.equal(isBlockedHostname(h), false, h);
  }
});

test('checkUrl allows ordinary public http(s) urls and returns the normalised href', async () => {
  const r = await checkUrl('https://Example.com/a b?q=1#x', { resolve: resolvePublic });
  assert.deepEqual(r, { ok: true, url: 'https://example.com/a%20b?q=1#x', hostname: 'example.com', addresses: [PUBLIC] });
  assert.ok(await allowed('http://example.com:8080/'));
  assert.ok(await allowed('  https://example.com/  '));
  assert.ok(await allowed('http://8.8.8.8/'));
  assert.ok(await allowed('http://[2606:4700:4700::1111]/'));
  assert.ok(await allowed('https://xn--bcher-kva.example/'));
  assert.ok(await allowed('https://bücher.example/'));
});

test('checkUrl rejects non-http(s) schemes', async () => {
  for (const u of ['file:///etc/passwd', 'ftp://example.com/', 'javascript:alert(1)', 'data:text/html,<h1>x</h1>', 'about:blank', 'chrome://settings',
    'view-source:https://example.com', 'blob:https://example.com/uuid', 'ws://example.com/', 'wss://example.com/', 'gopher://example.com', 'HTTP-X://a.com', 'mailto:a@b.c']) {
    assert.ok(await refused(u), u);
  }
});

test('checkUrl rejects garbage and over-long urls without throwing', async () => {
  for (const u of ['', '   ', 'example.com', '//example.com', 'http://', 'https://:80', 'http://exa mple.com/', 'http://a..b/', '%%%', null, undefined, 5, {}, 'http://' + 'a'.repeat(9000) + '.com']) {
    assert.ok(await refused(u), String(u).slice(0, 40));
  }
});

test('checkUrl rejects credentials in the url', async () => {
  for (const u of ['http://user:pass@example.com/', 'https://user@example.com/', 'https://:pw@example.com/', 'https://@example.com/', 'http://example.com@evil.com/',
    'https://example.com%40evil.com@evil.com/', 'https://user@8.8.8.8/']) {
    const r = await checkUrl(u, { resolve: resolvePublic });
    assert.equal(r.ok, false, u);
  }
  // an @ after the authority is fine
  assert.ok(await allowed('https://example.com/path@x?mail=a@b.c#@y'));
});

test('checkUrl rejects localhost and internal names without resolving them', async () => {
  const resolve = async () => assert.fail('must not resolve');
  for (const u of ['http://localhost/', 'http://LOCALHOST:3000/', 'http://localhost./', 'http://foo.localhost/', 'http://a.b.localhost:8080/x',
    'http://metadata.google.internal/computeMetadata/v1/', 'http://x.internal/', 'http://printer.local/', 'http://intranet/', 'http://db/', 'http://router.lan/', 'http://x.home.arpa/']) {
    assert.ok(await refused(u, resolve), u);
  }
});

test('checkUrl rejects every spelling of loopback / private IPv4 literals', async () => {
  const resolve = async () => assert.fail('must not resolve');
  const urls = [
    'http://127.0.0.1/', 'http://127.1/', 'http://127.0.1/', 'http://127.255.255.254/', 'http://0.0.0.0/', 'http://0/', 'http://0x0/',
    'http://2130706433/', 'http://0x7f000001/', 'http://0X7F.0.0.1/', 'http://0x7f.1/', 'http://0177.0.0.1/', 'http://0177.0.0.01/', 'http://017700000001/',
    'http://127.0.0.1./', 'http://127。0。0。1/', 'http://１２７.０.０.１/', 'http://%31%32%37.0.0.1/', 'http://127.0.0.1:8080/x',
    'http://10.0.0.1/', 'http://10.1/', 'http://167772161/', 'http://172.16.0.1/', 'http://172.31.255.255/', 'http://192.168.0.1/', 'http://3232235521/', 'http://0xc0a80001/',
    'http://100.64.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://169.254.169.254.:80/', 'http://2852039166/', 'http://0xa9fea9fe/', 'http://0251.0376.0251.0376/',
    'http://224.0.0.1/', 'http://255.255.255.255/', 'http://240.0.0.1/', 'https://198.18.0.1/', 'http://192.0.0.192/',
  ];
  for (const u of urls) assert.ok(await refused(u, resolve), u);
});

test('checkUrl rejects IPv6 loopback / private / mapped literals', async () => {
  const resolve = async () => assert.fail('must not resolve');
  for (const u of ['http://[::1]/', 'http://[0:0:0:0:0:0:0:1]/', 'http://[::]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[0:0:0:0:0:ffff:127.0.0.1]/',
    'http://[::ffff:169.254.169.254]/', 'http://[::ffff:a9fe:a9fe]/', 'http://[fe80::1]/', 'http://[fe80::1%25eth0]/', 'http://[fc00::1]/', 'http://[fd00:ec2::254]/', 'http://[ff02::1]/',
    'http://[::127.0.0.1]/', 'http://[64:ff9b::7f00:1]/', 'http://[2002:7f00:1::]/', 'http://[::1]:8080/', 'https://[::ffff:10.0.0.1]:443/']) {
    assert.ok(await refused(u, resolve), u);
  }
  assert.ok(await allowed('http://[::ffff:8.8.8.8]/'));
});

test('checkUrl rejects a hostname if ANY resolved address is blocked', async () => {
  assert.ok(await refused('http://evil.example/', dnsFor({ 'evil.example': ['127.0.0.1'] })));
  assert.ok(await refused('http://evil.example/', dnsFor({ 'evil.example': [PUBLIC, '10.0.0.5'] })));
  assert.ok(await refused('http://evil.example/', dnsFor({ 'evil.example': ['10.0.0.5', PUBLIC] })));
  assert.ok(await refused('http://evil.example/', dnsFor({ 'evil.example': [PUBLIC, '::1'] })));
  assert.ok(await refused('http://evil.example/', dnsFor({ 'evil.example': ['::ffff:169.254.169.254'] })));
  assert.ok(await refused('http://evil.example/', dnsFor({ 'evil.example': [PUBLIC, 'garbage'] })));
  assert.ok(await refused('http://metadata.evil.example/', dnsFor({ 'metadata.evil.example': ['169.254.169.254'] })));
  assert.ok(await allowed('http://good.example/', dnsFor({ 'good.example': [PUBLIC, '2606:4700:4700::1111'] })));
});

test('checkUrl: resolver may return {address} objects; failures and empty answers are refusals', async () => {
  assert.ok(await allowed('http://good.example/', async () => [{ address: PUBLIC, family: 4 }]));
  assert.ok(await refused('http://good.example/', async () => [{ address: '127.0.0.1', family: 4 }]));
  assert.ok(await refused('http://nx.example/', async () => { throw new Error('ENOTFOUND'); }));
  assert.ok(await refused('http://nx.example/', async () => []));
  assert.ok(await refused('http://nx.example/', async () => null));
  assert.ok(await refused('http://nx.example/', () => { throw new Error('sync throw'); }));
});

test('checkUrl resolves the canonical (lowercase, no trailing dot) host name', async () => {
  const seen = [];
  await checkUrl('HTTP://ExAmPlE.com./x', { resolve: async (h) => (seen.push(h), [PUBLIC]) });
  assert.deepEqual(seen, ['example.com']);
});

test('checkUrl returns the checked addresses so the caller can pin the connection', async () => {
  const lit = await checkUrl('http://8.8.8.8/');
  assert.deepEqual([lit.hostname, lit.addresses], ['8.8.8.8', ['8.8.8.8']]);
  const v6 = await checkUrl('http://[2606:4700:4700::1111]/');
  assert.deepEqual([v6.hostname, v6.addresses], ['2606:4700:4700::1111', ['2606:4700:4700::1111']]);
  const named = await checkUrl('http://good.example/', { resolve: async () => [PUBLIC, '2606:4700:4700::1111'] });
  assert.deepEqual(named.addresses, [PUBLIC, '2606:4700:4700::1111']);
});

test('checkUrl allowPrivate (tests only) skips address checks but keeps scheme and credential checks', async () => {
  assert.equal((await checkUrl('http://127.0.0.1:3000/', { allowPrivate: true })).ok, true);
  assert.equal((await checkUrl('http://localhost/', { allowPrivate: true })).ok, true);
  assert.equal((await checkUrl('file:///etc/passwd', { allowPrivate: true })).ok, false);
  assert.equal((await checkUrl('http://u:p@127.0.0.1/', { allowPrivate: true })).ok, false);
  assert.equal((await checkUrl('http://127.0.0.1/')).ok, false); // default is strict
});

test('default resolver is used when none is given (IP literals never hit DNS, localhost is refused)', async () => {
  assert.equal((await checkUrl('http://127.0.0.1/')).ok, false);
  assert.equal((await checkUrl('http://localhost/')).ok, false);
  assert.equal((await checkUrl('http://8.8.8.8/')).ok, true);
});

test('cachedResolver caches successes briefly and does not cache failures', async () => {
  let calls = 0;
  const r = cachedResolver(async () => (calls++, [PUBLIC]), 50);
  await r('a.example');
  await r('a.example');
  assert.equal(calls, 1);
  await new Promise((res) => setTimeout(res, 70));
  await r('a.example');
  assert.equal(calls, 2);

  let fails = 0;
  const f = cachedResolver(async () => { fails++; throw new Error('x'); }, 1000);
  await assert.rejects(f('b.example'));
  await new Promise((res) => setImmediate(res));
  await assert.rejects(f('b.example'));
  assert.equal(fails, 2);
});

test('normaliseInput: hosts get https://, explicit urls are kept', () => {
  assert.equal(normaliseInput('example.com'), 'https://example.com');
  assert.equal(normaliseInput('  example.com/path?q=1  '), 'https://example.com/path?q=1');
  assert.equal(normaliseInput('www.example.co.uk'), 'https://www.example.co.uk');
  assert.equal(normaliseInput('example.com:8080/x'), 'https://example.com:8080/x');
  assert.equal(normaliseInput('http://example.com'), 'http://example.com');
  assert.equal(normaliseInput('HTTPS://Example.com/A'), 'HTTPS://Example.com/A');
  assert.equal(normaliseInput('1.2.3.4'), 'https://1.2.3.4');
  assert.equal(normaliseInput('1.2.3.4:81/x'), 'https://1.2.3.4:81/x');
  assert.equal(normaliseInput('[::1]:8080'), 'https://[::1]:8080');
  assert.equal(normaliseInput('localhost:3000'), 'https://localhost:3000');
  assert.equal(normaliseInput('localhost'), 'https://localhost');
  assert.equal(normaliseInput('bücher.de'), 'https://bücher.de');
});

test('normaliseInput: everything else becomes a search', () => {
  assert.equal(normaliseInput('cats'), 'https://duckduckgo.com/?q=cats');
  assert.equal(normaliseInput('how to cook rice'), 'https://duckduckgo.com/?q=how%20to%20cook%20rice');
  assert.equal(normaliseInput('example.com is down?'), 'https://duckduckgo.com/?q=example.com%20is%20down%3F');
  assert.equal(normaliseInput('3.14'), 'https://duckduckgo.com/?q=3.14');
  assert.equal(normaliseInput('a&b=c#d'), 'https://duckduckgo.com/?q=a%26b%3Dc%23d');
  assert.equal(normaliseInput('hello.'), 'https://duckduckgo.com/?q=hello.');
  assert.equal(normaliseInput('user@example.com'), 'https://duckduckgo.com/?q=user%40example.com');
  assert.equal(normaliseInput('..'), 'https://duckduckgo.com/?q=..');
  assert.equal(normaliseInput('2130706433'), 'https://duckduckgo.com/?q=2130706433');
});

test('normaliseInput: empty is null; dangerous schemes are passed through so checkUrl refuses them', async () => {
  assert.equal(normaliseInput(''), null);
  assert.equal(normaliseInput('   '), null);
  assert.equal(normaliseInput(undefined), null);
  for (const s of ['javascript:alert(1)', 'JavaScript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'ftp://example.com', 'about:blank', 'view-source:https://example.com']) {
    assert.equal(normaliseInput(s), s);
    assert.ok(await refused(normaliseInput(s)), s);
  }
});

test('normaliseInput + checkUrl end to end', async () => {
  for (const s of ['localhost:3000', '127.0.0.1', '127.0.0.1:22/x', '169.254.169.254/latest/meta-data', '[::1]', 'http://2130706433', '0x7f.1', 'foo.localhost']) {
    const u = normaliseInput(s);
    const ok = (await checkUrl(u, { resolve: resolvePublic })).ok;
    // "0x7f.1" is not host-like and turns into a search, which is fine; everything else must be refused
    if (u.startsWith('https://duckduckgo.com/?q=')) assert.equal(ok, true, s);
    else assert.equal(ok, false, s);
  }
  assert.equal((await checkUrl(normaliseInput('cats'), { resolve: resolvePublic })).ok, true);
});
