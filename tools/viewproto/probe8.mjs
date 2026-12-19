// (1) screencast frame size when the screencast session itself holds the override; (2) naive "override then screenshot at once": how often is the
// picture stale; (3) apply cost with and without syncing Playwright's viewport.
import { launch, newPage, startFixtures, sleep, median } from './lib.mjs';
import { makeController, BASE } from './checks.mjs';
import { computeView, sceneForDivisor } from '../../server/src/view.js';
const fx = await startFixtures(); const b = await launch();
{
  const { context, page, cdp } = await newPage(b);
  await page.goto(fx.base + '/grid-10-10');
  const sc = await context.newCDPSession(page);
  const frames = [];
  sc.on('Page.screencastFrame', (ev) => { const p = Buffer.from(ev.data, 'base64'); frames.push([p.readUInt32BE(16), p.readUInt32BE(20)].join('x')); sc.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {}); });
  await sc.send('Page.startScreencast', { format: 'png', maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
  const v = computeView({ scene: sceneForDivisor(BASE, 2), base: BASE, zoom: 1.1, screen: { W: 1920, H: 1080 } }); // layout 873x611, d=0.55 -> device 480x336
  for (const [label, s] of [['override on #cdp only', cdp], ['override on the screencast session too', sc], ['override on the screencast session only', null]]) {
    frames.length = 0;
    if (s === null) { await cdp.send('Emulation.clearDeviceMetricsOverride'); await sc.send('Emulation.setDeviceMetricsOverride', v.override); }
    else await s.send('Emulation.setDeviceMetricsOverride', v.override);
    await page.evaluate(() => { document.body.style.outline = Math.random() + 'px solid red'; });
    await sleep(600);
    console.log(`screencast (${label}); view device ${v.device.W}x${v.device.H}, layout ${v.layout.W}x${v.layout.H}:`, [...new Set(frames)].join(', '));
  }
  await context.close();
}
{
  // naive: override, then screenshot immediately (no settle), content marker check
  const { context, page, cdp } = await newPage(b);
  await page.goto(fx.base + '/grid-10-10');
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;left:0;top:0;width:100px;height:50px;background:#00f;z-index:99"></div>'));
  let stale = 0, wrongSize = 0, n = 0;
  for (let i = 0; i < 60; i++) {
    const z = [0.5, 1, 2, 1.5, 0.9, 3][i % 6];
    const v = computeView({ scene: BASE, base: BASE, zoom: z, screen: { W: 1920, H: 1080 } });
    await cdp.send('Emulation.setDeviceMetricsOverride', v.override);
    const r = await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: false, ...(v.clip ? { clip: v.clip } : {}) });
    const png = Buffer.from(r.data, 'base64'); n++;
    if (png.readUInt32BE(16) !== BASE.W || png.readUInt32BE(20) !== BASE.H) { wrongSize++; continue; }
    const { data, info } = await (await import('./lib.mjs')).sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const mw = Math.round(100 * v.deviceScaleFactor), mh = Math.round(50 * v.deviceScaleFactor);
    const at = (x, y) => { const k = (y * info.width + x) * 3; return data[k] === 0 && data[k + 1] === 0 && data[k + 2] === 255; };
    if (!(at(mw - 2, mh - 2) && !at(mw + 3, 1))) stale++;
  }
  console.log(`naive override+immediate screenshot (no settle wait): ${n} switches, wrong size ${wrongSize}, stale content ${stale}`);
  await context.close();
}
{
  const t = { sync: [], nosync: [] };
  for (const sync of [true, false]) {
    const { vc, close } = await makeController(b, fx, '/small', { syncPlaywright: sync });
    for (let i = 0; i < 12; i++) {
      const z = [0.5, 1, 2, 1.5][i % 4];
      const t0 = performance.now();
      await vc.apply({ scene: i % 2 ? BASE : sceneForDivisor(BASE, 2), zoom: z });
      t[sync ? 'sync' : 'nosync'].push(performance.now() - t0);
    }
    await close();
  }
  console.log(`apply() ms median: with page.setViewportSize ${median(t.sync).toFixed(0)}, override only ${median(t.nosync).toFixed(0)}`);
}
await b.close(); await fx.close();
