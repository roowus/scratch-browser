// What device-pixel size does Chromium produce for (layout LWxLH, deviceScaleFactor d)? And what do screencast frames and clip do?
import { launch, newPage, startFixtures, sleep, decode } from './lib.mjs';
const fx = await startFixtures();
const b = await launch();
const { page, cdp, context } = await newPage(b);
await page.goto(fx.base + '/probe');
const shotSize = async () => {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: false });
  const png = Buffer.from(r.data, 'base64');
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
};
const f32 = Math.fround;
const modes = { round: Math.round, ceil: Math.ceil, floor: Math.floor };
const score = { round: 0, ceil: 0, floor: 0, 'round32': 0, 'ceil32': 0, 'floor32': 0 }; let n = 0; const bad = [];
const cases = [];
for (const d of [0.25, 1 / 3, 0.5, 0.55, 2 / 3, 0.75, 0.8, 0.9, 1, 1.005, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 0.4995, 0.9999]) {
  for (const L of [100, 101, 133, 134, 135, 192, 273, 480, 873, 1000, 1067, 2018, 3840]) cases.push([L, Math.max(100, L - 37), d]);
}
for (const [LW, LH, d] of cases.filter(([a, b, d]) => a * d <= 2000 && b * d <= 1100 && a * d >= 30)) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: LW, height: LH, deviceScaleFactor: d, mobile: false });
  let w, h; try { [w, h] = await shotSize(); } catch (e) { console.log('FAIL capture', LW, LH, d, LW * d, LH * d); continue; } n++;
  for (const [k, fn] of Object.entries(modes)) {
    if (fn(LW * d) === w && fn(LH * d) === h) score[k]++;
    if (fn(f32(LW * f32(d))) === w && fn(f32(LH * f32(d))) === h) score[k + '32']++;
  }
  if (Math.round(LW * d) !== w || Math.round(LH * d) !== h) bad.push([LW, LH, d, w, h, LW * d, LH * d]);
}
console.log('cases', n, score);
console.log('round-mismatches (LW,LH,d,w,h,LW*d,LH*d):'); for (const x of bad.slice(0, 25)) console.log(x.join(' '));
// clip + scale
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 192, height: 135, deviceScaleFactor: 5, mobile: false });
for (const clip of [{ x: 0, y: 0, width: 192, height: 134.4, scale: 1 }, { x: 0, y: 0, width: 192, height: 135, scale: 0.5 }]) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', clip });
  const png = Buffer.from(r.data, 'base64'); console.log('clip', JSON.stringify(clip), '->', png.readUInt32BE(16), png.readUInt32BE(20));
}
// screencast frame size from a different session while #cdp holds the override
const sc = await context.newCDPSession(page);
const frames = [];
sc.on('Page.screencastFrame', (ev) => { const p = Buffer.from(ev.data, 'base64'); frames.push([p.readUInt32BE(16), p.readUInt32BE(20)]); sc.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {}); });
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 873, height: 611, deviceScaleFactor: 1.1, mobile: false });
await sc.send('Page.startScreencast', { format: 'png', maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
await sleep(500);
console.log('screencast frames @873x611x1.1 (device 960x672):', JSON.stringify(frames.slice(0, 3)));
frames.length = 0;
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1344, deviceScaleFactor: 0.5, mobile: false });
await page.evaluate(() => { document.body.style.background = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0'); });
await sleep(500);
console.log('screencast frames @1920x1344x0.5:', JSON.stringify(frames.slice(0, 4)));
await b.close(); await fx.close();
