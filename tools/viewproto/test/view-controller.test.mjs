// Integration test: ViewController against local fixtures in real Chromium. Run: node --test tools/viewproto/test/
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launch, startFixtures } from '../lib.mjs';
import { makeController, zoomReport, clickMapping, wheelRule, rapid, BASE } from '../checks.mjs';
import { sceneForDivisor, ZOOM_LEVELS } from '../../../server/src/view.js';

let browser, fx;
before(async () => {
  fx = await startFixtures();
  browser = await launch();
});
after(async () => {
  await browser?.close();
  await fx?.close();
});

test('layout viewport is BASE / Z, dpr is Z / r, media queries follow the layout, the identity screen survives', async () => {
  const { vc, page, close } = await makeController(browser, fx, '/probe');
  try {
    for (const r of [1, 2]) {
      for (const z of [0.5, 1, 1.5, 2]) {
        const view = await vc.apply({ scene: sceneForDivisor(BASE, r), zoom: z });
        const p = await page.evaluate(() => window.probe(), undefined, { isolatedContext: false });
        assert.equal(p.innerWidth, Math.ceil(BASE.W / z));
        assert.equal(p.innerHeight, Math.ceil(BASE.H / z));
        assert.ok(Math.abs(p.dpr - z / r) < 1e-4 * Math.max(1, z / r), `dpr ${p.dpr} for z=${z} r=${r}`);
        assert.equal(p.rulerCssW, 100); // a 100 CSS px element is still 100 CSS px: only its device size changes
        for (const [w, on] of Object.entries(p.bps)) assert.equal(on, p.innerWidth >= Number(w), `min-width ${w} at innerWidth ${p.innerWidth}`);
        assert.equal(p.screenW, 1920);
        assert.equal(p.screenH, 1080);
        assert.equal(p.vv.scale, 1);
        const shot = await vc.screenshot();
        assert.equal(`${shot.W}x${shot.H}`, `${view.scene.W}x${view.scene.H}`);
      }
    }
  } finally {
    await close();
  }
});

test('Small keeps the layout of Full: only the number of pixels changes', async () => {
  const { vc, page, close } = await makeController(browser, fx, '/probe');
  try {
    await vc.apply({ scene: BASE, zoom: 1 });
    const full = await page.evaluate(() => window.probe(), undefined, { isolatedContext: false });
    await vc.apply({ scene: sceneForDivisor(BASE, 2), zoom: 1 });
    const small = await page.evaluate(() => window.probe(), undefined, { isolatedContext: false });
    assert.equal(small.innerWidth, full.innerWidth);
    assert.equal(small.innerHeight, full.innerHeight);
    assert.deepEqual(small.bps, full.bps);
    assert.equal(small.dpr, 0.5);
  } finally {
    await close();
  }
});

test('every (r, Z) combination gives a screenshot of exactly the scene size, incl. odd scenes and non-integer BASE / Z', async () => {
  const { vc, close } = await makeController(browser, fx, '/small');
  try {
    const scenes = [...[1, 1.5, 2, 3, 4].map((r) => sceneForDivisor(BASE, r)), { W: 481, H: 337 }, { W: 333, H: 211 }, { W: 641, H: 449 }];
    for (const scene of scenes) {
      for (const z of [...ZOOM_LEVELS, 1.05, 3.3]) {
        const view = await vc.apply({ scene, zoom: z });
        const shot = await vc.screenshot();
        assert.deepEqual([shot.W, shot.H], [scene.W, scene.H], `scene ${scene.W}x${scene.H} Z=${z} (layout ${view.layout.W}x${view.layout.H} d=${view.deviceScaleFactor}, crop=${view.crop})`);
        assert.equal(shot.rgb.length, scene.W * scene.H * 3);
      }
    }
  } finally {
    await close();
  }
});

test('click at scene pixel (sx, sy) lands on the element visible there, for every r and Z (incl. odd sizes)', async () => {
  const { vc, page, close } = await makeController(browser, fx, '/grid-60-40');
  try {
    const res = await clickMapping(vc, page, { rs: [1, 1.5, 2, 4], zs: [0.5, 0.9, 1, 1.1, 1.75, 2, 3, 5], samples: 12 });
    const odd = await clickMapping(vc, page, { scenes: [{ r: 'odd', scene: { W: 481, H: 337 } }, { r: 'odd', scene: { W: 333, H: 211 } }], zs: [0.9, 1.1, 2.5, 5], samples: 12 });
    const all = [...res, ...odd];
    const tried = all.reduce((a, r) => a + r.tried, 0);
    assert.ok(tried > 500, `only ${tried} clicks tried`);
    assert.deepEqual(all.flatMap((r) => r.wrong.map((w) => ({ r: r.r, z: r.z, ...w }))), []);
  } finally {
    await close();
  }
});

test('wheel: N scene px scrolls the page by N on-screen px (N * r / Z CSS px)', async () => {
  const { vc, page, close } = await makeController(browser, fx, '/tall');
  try {
    const rows = await wheelRule(vc, page, [
      { scene: BASE, zoom: 1 }, { scene: BASE, zoom: 2 }, { scene: BASE, zoom: 0.5 }, { scene: sceneForDivisor(BASE, 2), zoom: 1 }, { scene: sceneForDivisor(BASE, 2), zoom: 2 },
    ], 100);
    for (const r of rows) assert.ok(Math.abs(r.mappedScenePx - 100) <= 1.5, `${JSON.stringify({ z: r.zoom, scene: r.scene.W, got: r.mappedScenePx })}`);
  } finally {
    await close();
  }
});

for (const awaited of [true, false]) {
  test(`rapid view switches (${awaited ? 'awaited' : 'fire and forget'}): never a wrong-size or stale-content screenshot`, async () => {
    const { vc, page, close } = await makeController(browser, fx, '/grid-10-10');
    try {
      const res = await rapid(vc, page, { n: 30, awaited, seed: awaited ? 11 : 5 });
      assert.deepEqual(res.bad, []);
      assert.ok(res.shots >= 10);
    } finally {
      await close();
    }
  });
}
