import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import {
  stealthEnabled,
  languagesFor,
  brandList,
  buildProfile,
  identityArgs,
  looksHeadless,
  needsInitScript,
  initScript,
  validTimezone,
  validLocale,
  linuxPlatformVersion,
} from '../src/stealth.js';
import { BrowserSession, getBrowser, closeBrowser, isHeadlessShell } from '../src/session.js';

// ---------------------------------------------------------------------------------------------
// Pure profile logic (no browser)
// ---------------------------------------------------------------------------------------------

test('STEALTH=0 (and false/off/no) turns the feature off, anything else leaves it on', () => {
  assert.equal(stealthEnabled({}), true);
  assert.equal(stealthEnabled({ STEALTH: '1' }), true);
  assert.equal(stealthEnabled({ STEALTH: '' }), true);
  for (const v of ['0', 'false', 'OFF', 'no']) assert.equal(stealthEnabled({ STEALTH: v }), false, v);
});

test('languagesFor puts the locale first and ends with the English fallbacks real browsers have', () => {
  assert.deepEqual(languagesFor('en-US'), ['en-US', 'en']);
  assert.deepEqual(languagesFor('en-GB'), ['en-GB', 'en-US', 'en']);
  assert.deepEqual(languagesFor('de-DE'), ['de-DE', 'de', 'en-US', 'en']);
  assert.deepEqual(languagesFor('fr'), ['fr', 'en-US', 'en']);
});

test('brandList reproduces the GREASE brand list Chromium itself reports', () => {
  // verified against the real browser: Chromium 160 reports [Not)A;Brand 99, Chromium 160]
  assert.deepEqual(brandList(160), [
    { brand: 'Not)A;Brand', version: '99' },
    { brand: 'Chromium', version: '160' },
  ]);
  assert.deepEqual(brandList(160, true, '160.0.8195.19'), [
    { brand: 'Not)A;Brand', version: '99.0.0.0' },
    { brand: 'Chromium', version: '160.0.8195.19' },
  ]);
  for (const major of [140, 141, 150, 161]) {
    const brands = brandList(major);
    assert.equal(brands.length, 2);
    assert.ok(brands.some((b) => b.brand === 'Chromium' && b.version === String(major)));
    assert.ok(brands.every((b) => !/headless/i.test(b.brand)));
  }
});

test('buildProfile: every piece of the identity tells the same story', () => {
  const p = buildProfile({ browserVersion: '160.0.8195.19', env: {}, timezoneId: 'Europe/Berlin', platformVersion: '6.8.0' });
  assert.equal(p.major, 160);
  assert.match(p.userAgent, /^Mozilla\/5\.0 \(X11; Linux x86_64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/160\.0\.0\.0 Safari\/537\.36$/);
  assert.doesNotMatch(p.userAgent, /headless|scratchbrowser/i);
  assert.equal(p.platform, 'Linux x86_64');
  assert.equal(p.uaMetadata.platform, 'Linux');
  assert.equal(p.uaMetadata.platformVersion, '6.8.0');
  assert.equal(p.uaMetadata.mobile, false);
  assert.equal(p.uaMetadata.architecture, 'x86');
  assert.equal(p.uaMetadata.bitness, '64');
  assert.ok(p.uaMetadata.brands.every((b) => !/headless/i.test(b.brand)));
  const chromium = p.uaMetadata.fullVersionList.find((b) => b.brand === 'Chromium');
  assert.equal(chromium.version, '160.0.8195.19');
  assert.equal(p.uaMetadata.brands.find((b) => b.brand === 'Chromium').version, String(p.major));
  assert.equal(p.locale, 'en-US');
  assert.deepEqual(p.languages, ['en-US', 'en']);
  assert.equal(p.acceptLanguage, 'en-US,en');
  assert.equal(p.timezoneId, 'Europe/Berlin');
  assert.ok(p.screen.width >= 1920 && p.screen.height >= 1080, 'a screen at least as large as the largest viewport we allow');
  assert.equal(p.deviceScaleFactor, 1);
  assert.equal(p.webgl, null, 'WebGL strings are left alone unless asked for');
});

test('buildProfile: locale and timezone come from env, bad values fall back to defaults', () => {
  const p = buildProfile({ browserVersion: '150.0.1.2', env: { BROWSER_LOCALE: 'de-DE', BROWSER_TIMEZONE: 'Asia/Tokyo' } });
  assert.equal(p.locale, 'de-DE');
  assert.deepEqual(p.languages, ['de-DE', 'de', 'en-US', 'en']);
  assert.equal(p.timezoneId, 'Asia/Tokyo');

  const bad = buildProfile({ browserVersion: '150.0.1.2', env: { BROWSER_LOCALE: 'not a locale!', BROWSER_TIMEZONE: 'Mars/Olympus' } });
  assert.equal(bad.locale, 'en-US');
  assert.equal(validTimezone(bad.timezoneId), true);
  assert.equal(bad.timezoneId, Intl.DateTimeFormat().resolvedOptions().timeZone);

  assert.equal(validLocale('en-US'), true);
  assert.equal(validLocale('x'), false);
  assert.equal(validTimezone('Europe/Berlin'), true);
  assert.equal(validTimezone(''), false);
});

test('buildProfile: WebGL strings are opt-in and then look like an Intel Linux desktop', () => {
  assert.equal(buildProfile({ browserVersion: '160.0.0.1', env: { WEBGL_SPOOF: '0' } }).webgl, null);
  const on = buildProfile({ browserVersion: '160.0.0.1', env: { WEBGL_SPOOF: '1' } });
  assert.match(on.webgl.vendor, /Intel/);
  assert.doesNotMatch(on.webgl.renderer, /swiftshader/i);
  assert.match(on.webgl.renderer, /^ANGLE \(Intel, .*OpenGL/);
  const custom = buildProfile({ browserVersion: '160.0.0.1', env: { WEBGL_RENDERER: 'ANGLE (X)' } });
  assert.equal(custom.webgl.renderer, 'ANGLE (X)');
});

test('buildProfile copes with odd browser versions', () => {
  assert.equal(buildProfile({ browserVersion: undefined, env: {} }).major, 120);
  assert.equal(buildProfile({ browserVersion: '161', env: {} }).userAgent.includes('Chrome/161.0.0.0'), true);
});

test('linuxPlatformVersion reduces a kernel release to major.minor.patch', () => {
  assert.equal(linuxPlatformVersion('6.8.0-151-generic'), '6.8.0');
  assert.equal(linuxPlatformVersion('5.15.153.1-microsoft-standard-WSL2'), '5.15.153');
  assert.equal(linuxPlatformVersion('weird'), '6.0.0');
});

test('identityArgs are browser-wide switches carrying UA and languages; looksHeadless spots leftovers', () => {
  const p = buildProfile({ browserVersion: '160.0.0.0', env: {} });
  assert.deepEqual(identityArgs(p), [`--user-agent=${p.userAgent}`, '--lang=en-US', '--accept-lang=en-US,en']);
  assert.equal(looksHeadless({ userAgent: 'Mozilla/5.0 HeadlessChrome/160.0.0.0' }), true);
  assert.equal(looksHeadless({ brands: [{ brand: 'HeadlessChrome', version: '160' }] }), true);
  assert.equal(looksHeadless({ userAgent: p.userAgent, brands: brandList(160) }), false);
});

test('the init script is only needed (and generated) when something must be patched, and is valid JavaScript', () => {
  const plain = buildProfile({ browserVersion: '160.0.0.0', env: {} });
  const withGl = buildProfile({ browserVersion: '160.0.0.0', env: { WEBGL_SPOOF: '1' } });
  assert.equal(needsInitScript(plain), false, 'nothing is injected into pages in the normal case');
  assert.equal(needsInitScript(plain, { shell: true }), true);
  assert.equal(needsInitScript(withGl), true);
  for (const src of [initScript(plain, { shell: true }), initScript(withGl)]) {
    assert.doesNotThrow(() => new vm.Script(src));
    assert.doesNotMatch(src, /scratch|automation|webdriver/i);
  }
  // running it where there is no browser must not throw (it swallows everything)
  assert.doesNotThrow(() => vm.runInNewContext(initScript(withGl), { Function, Proxy, Reflect, WeakMap, Object, window: {}, navigator: { plugins: [] } }));
});

// ---------------------------------------------------------------------------------------------
// In the browser: a fixture page reads everything it can about the identity
// ---------------------------------------------------------------------------------------------

const PROBE_HTML = `<!doctype html><title>probe</title><body>probe<script>
const read = () => ({
  ua: navigator.userAgent, platform: navigator.platform, languages: [...navigator.languages], language: navigator.language,
  webdriver: navigator.webdriver, tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  brands: navigator.userAgentData && navigator.userAgentData.brands,
  mobile: navigator.userAgentData && navigator.userAgentData.mobile,
  uaPlatform: navigator.userAgentData && navigator.userAgentData.platform,
  screen: [screen.width, screen.height], inner: [innerWidth, innerHeight], dpr: devicePixelRatio,
  plugins: navigator.plugins.length, chrome: typeof window.chrome, pdf: navigator.pdfViewerEnabled,
  gl: (() => { try { const c = document.createElement('canvas').getContext('webgl'); const e = c.getExtension('WEBGL_debug_renderer_info'); return [c.getParameter(e.UNMASKED_VENDOR_WEBGL), c.getParameter(e.UNMASKED_RENDERER_WEBGL)]; } catch { return null; } })(),
});
window.read = read;
window.readWorker = () => new Promise((resolve) => {
  const body = () => postMessage({
    ua: navigator.userAgent, platform: navigator.platform, languages: [...navigator.languages], webdriver: navigator.webdriver,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone, brands: navigator.userAgentData && navigator.userAgentData.brands,
  });
  const w = new Worker(URL.createObjectURL(new Blob(['(' + body.toString() + ')()'])));
  w.onmessage = (e) => resolve(e.data);
});
</script></body>`;

let server;
let base;
let altBase;
const headersSeen = [];
let launchError = null;

before(async () => {
  server = http.createServer((req, res) => {
    headersSeen.push({ url: req.url, ...req.headers });
    res.setHeader('content-type', 'text/html');
    if (req.url.startsWith('/outer')) return res.end(`<!doctype html><body><iframe src="${altBase}/probe"></iframe></body>`);
    res.end(PROBE_HTML);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  altBase = `http://localhost:${server.address().port}`; // a different site: its iframe is a separate (out-of-process) frame
  try {
    await getBrowser();
  } catch (err) {
    launchError = err;
  }
});

after(async () => {
  await closeBrowser();
  await new Promise((r) => server.close(r));
});

function bt(name, fn) {
  test(name, async (t) => {
    if (!stealthEnabled()) return t.skip('STEALTH=0 in the environment');
    if (launchError) return t.skip(`Chromium cannot launch: ${String(launchError.message).split('\n')[0]}`);
    await fn(t);
  });
}

const world = { isolatedContext: false }; // patchright: evaluate in the page's own world, as a page script would see it

async function open(t, opts = {}) {
  const s = new BrowserSession({ allowPrivateNetworks: true, pollMs: 0, ...opts });
  t.after(() => s.close());
  await s.start({ W: 800, H: 600 });
  return s;
}

bt('a session presents one coherent ordinary desktop Chrome on Linux', async (t) => {
  const s = await open(t, { timezoneId: 'Europe/Berlin' });
  assert.equal((await s.navigate(base + '/probe')).ok, true);
  const r = await s.page.evaluate(() => window.read(), undefined, world);

  assert.equal(r.webdriver, false, 'navigator.webdriver');
  assert.doesNotMatch(r.ua, /headless|scratchbrowser/i);
  assert.match(r.ua, /^Mozilla\/5\.0 \(X11; Linux x86_64\) .* Chrome\/(\d+)\.0\.0\.0 Safari\/537\.36$/);
  const major = /Chrome\/(\d+)\./.exec(r.ua)[1];
  assert.equal(major, String(s.page.context().browser().version().split('.')[0]), 'UA version is the engine version');

  assert.equal(r.platform, 'Linux x86_64');
  assert.equal(r.uaPlatform, 'Linux');
  assert.equal(r.mobile, false);
  assert.ok(r.brands.length >= 2);
  assert.ok(r.brands.every((b) => !/headless/i.test(b.brand)), JSON.stringify(r.brands));
  assert.equal(r.brands.find((b) => b.brand === 'Chromium').version, major);

  assert.deepEqual(r.languages, ['en-US', 'en']);
  assert.equal(r.language, r.languages[0]);
  assert.equal(r.tz, 'Europe/Berlin');

  assert.ok(r.screen[0] >= r.inner[0] && r.screen[1] >= r.inner[1], 'screen is at least as big as the window');
  assert.equal(r.dpr, 1);
  assert.ok(r.plugins >= 1, 'has a PDF viewer plugin like Chrome');
  assert.equal(r.chrome, 'object');
  assert.equal(r.pdf, true);
  if (r.gl) assert.doesNotMatch(r.gl.join(' '), /headless/i);

  // what the server saw on the wire agrees
  const seen = headersSeen.findLast((h) => h.url === '/probe');
  assert.equal(seen['user-agent'], r.ua);
  assert.match(seen['accept-language'], /^en-US,en(;q=0\.9)?$/);
  assert.doesNotMatch(seen['sec-ch-ua'] ?? '', /headless/i);
  assert.equal(seen['sec-ch-ua-platform'], '"Linux"');
});

bt('a worker and a cross-origin iframe report the same identity as the page', async (t) => {
  const s = await open(t, { timezoneId: 'Asia/Tokyo' });
  assert.equal((await s.navigate(base + '/probe')).ok, true);
  const page = await s.page.evaluate(() => window.read(), undefined, world);
  const worker = await s.page.evaluate(() => window.readWorker(), undefined, world);
  assert.equal(worker.ua, page.ua);
  assert.equal(worker.platform, page.platform);
  assert.deepEqual(worker.languages, page.languages);
  assert.equal(worker.tz, 'Asia/Tokyo');
  assert.equal(worker.tz, page.tz);
  assert.notEqual(worker.webdriver, true); // (WorkerNavigator has no webdriver property at all, as in ordinary Chrome)
  // client hints in workers: only the new headless build gets these browser-wide; the old shell is patched per page.
  if (!isHeadlessShell(s.page.context().browser())) assert.deepEqual(worker.brands, page.brands);

  assert.equal((await s.navigate(base + '/outer')).ok, true);
  const frame = await waitForFrame(s.page, altBase);
  const inner = await frame.evaluate(() => window.read(), undefined, world);
  assert.equal(inner.ua, page.ua);
  assert.deepEqual(inner.languages, page.languages);
  assert.equal(inner.webdriver, false);
  const outerReq = headersSeen.findLast((h) => h.url === '/probe' && h.host.startsWith('localhost'));
  assert.equal(outerReq['user-agent'], page.ua);
});

async function waitForFrame(page, origin) {
  const end = Date.now() + 5000;
  for (;;) {
    const f = page.frames().find((fr) => fr.url().startsWith(origin) && fr !== page.mainFrame());
    if (f) {
      try {
        await f.evaluate(() => typeof window.read, undefined, world);
        return f;
      } catch {
        /* not ready */
      }
    }
    if (Date.now() > end) throw new Error('iframe did not load');
    await new Promise((r) => setTimeout(r, 50));
  }
}

bt('WebGL strings can be replaced on request and then no longer say software renderer', async (t) => {
  process.env.WEBGL_SPOOF = '1';
  t.after(() => delete process.env.WEBGL_SPOOF);
  const s = await open(t);
  assert.equal((await s.navigate(base + '/probe')).ok, true);
  const r = await s.page.evaluate(() => window.read(), undefined, world);
  if (r.gl === null) return t.skip('WebGL unavailable here');
  assert.match(r.gl[0], /Intel/);
  assert.doesNotMatch(r.gl[1], /swiftshader/i);
  const toString = await s.page.evaluate(() => Function.prototype.toString.call(WebGLRenderingContext.prototype.getParameter), undefined, world);
  assert.equal(toString, 'function getParameter() { [native code] }');
});

bt('stealth: false keeps the previous behaviour (plain UA with our token)', async (t) => {
  const s = await open(t, { stealth: false });
  assert.equal((await s.navigate(base + '/probe')).ok, true);
  const r = await s.page.evaluate(() => window.read(), undefined, world);
  assert.match(r.ua, /ScratchBrowser\/1\.0$/);
});

bt('the mutation counter (page world) still works under the patched driver, even with a strict CSP', async (t) => {
  const csp = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'nonce-abc'");
    res.end('<!doctype html><body>x<script nonce="abc">document.body.append("y")</script></body>');
  });
  await new Promise((r) => csp.listen(0, '127.0.0.1', r));
  t.after(() => csp.close());
  const s = await open(t);
  assert.equal((await s.navigate(`http://127.0.0.1:${csp.address().port}/`)).ok, true);
  const n = await s.page.evaluate(() => window.__sbm, undefined, world);
  assert.ok(n >= 1, `counter is ${n}`);
});
