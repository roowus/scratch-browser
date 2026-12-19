// Pure unit tests for the view model (server/src/view.js). No browser needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ZOOM_LEVELS,
  zoomSteps,
  VIEW_LIMITS,
  computeView,
  deviceExtent,
  sceneToCss,
  cssToScene,
  scrollSceneToCss,
  nextZoom,
  snapZoom,
  zoomLabel,
  sceneForDivisor,
  sameView,
} from '../src/view.js';

const FULL = { W: 960, H: 672 };
const SMALL = { W: 480, H: 336 };
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test('Full at zoom 100: layout = scene, dsf 1, no crop', () => {
  const v = computeView({ scene: FULL, base: FULL, zoom: 1 });
  assert.deepEqual(v.layout, FULL);
  assert.equal(v.deviceScaleFactor, 1);
  assert.equal(v.divisor, 1);
  assert.equal(v.cssPerScenePx, 1);
  assert.equal(v.crop, false);
  assert.equal(v.clip, null);
  assert.deepEqual(v.clamped, []);
  assert.deepEqual(v.override, { width: 960, height: 672, deviceScaleFactor: 1, mobile: false });
});

test('the override carries the identity screen (without it Chromium reports 800x600)', () => {
  const v = computeView({ scene: SMALL, base: FULL, zoom: 2, screen: { W: 1920, H: 1080 } });
  assert.deepEqual(v.override, { width: 480, height: 336, deviceScaleFactor: 1, mobile: false, screenWidth: 1920, screenHeight: 1080 });
  assert.ok(!sameView(v, computeView({ scene: SMALL, base: FULL, zoom: 2 })));
  assert.equal(computeView({ scene: SMALL, screen: { W: 0, H: 5 } }).override.screenWidth, undefined);
  assert.equal(computeView({ scene: SMALL, screen: { W: NaN, H: 5 } }).override.screenWidth, undefined);
});

test('Small = same layout as Full, half the pixels (NOT a zoom)', () => {
  const full = computeView({ scene: FULL, base: FULL });
  const small = computeView({ scene: SMALL, base: FULL });
  assert.deepEqual(small.layout, full.layout);
  assert.equal(small.deviceScaleFactor, 0.5);
  assert.equal(small.divisor, 2);
  assert.equal(small.cssPerScenePx, 2);
  assert.deepEqual(small.device, SMALL);
  assert.equal(small.crop, false);
});

test('zoom changes the layout, not the scene', () => {
  const v = computeView({ scene: FULL, base: FULL, zoom: 2 });
  assert.deepEqual(v.layout, { W: 480, H: 336 });
  assert.equal(v.deviceScaleFactor, 2);
  assert.equal(v.cssPerScenePx, 0.5);
  assert.deepEqual(v.device, FULL);
  const z50 = computeView({ scene: FULL, base: FULL, zoom: 0.5 });
  assert.deepEqual(z50.layout, { W: 1920, H: 1344 });
  assert.equal(z50.deviceScaleFactor, 0.5);
});

test('resolution and zoom combine: dsf = Z / r, layout = base / Z', () => {
  const v = computeView({ scene: SMALL, base: FULL, zoom: 2 });
  assert.deepEqual(v.layout, { W: 480, H: 336 });
  assert.equal(v.deviceScaleFactor, 1);
  assert.equal(v.cssPerScenePx, 1);
  const w = computeView({ scene: SMALL, base: FULL, zoom: 0.5 });
  assert.deepEqual(w.layout, { W: 1920, H: 1344 });
  assert.equal(w.deviceScaleFactor, 0.25);
  assert.equal(w.cssPerScenePx, 4);
});

test('the screenshot is exactly the scene for every preset zoom x divisor (device >= scene, crop iff different)', () => {
  for (const r of [1, 1.5, 2, 3, 4]) {
    const scene = sceneForDivisor(FULL, r);
    for (const z of ZOOM_LEVELS) {
      const v = computeView({ scene, base: FULL, zoom: z });
      assert.ok(v.device.W >= scene.W && v.device.H >= scene.H, `${r} ${z}`);
      assert.equal(v.crop, v.device.W !== scene.W || v.device.H !== scene.H);
      // the layout viewport is the base / Z within one CSS px, never smaller
      assert.ok(v.layout.W >= FULL.W / z - 1e-6 && v.layout.W < FULL.W / z + 1, `${r} ${z} ${v.layout.W}`);
      assert.ok(v.layout.H >= (scene.H * v.divisor) / z - 1e-6 && v.layout.H < (scene.H * v.divisor) / z + 1);
      // at most one device px of slack per axis per ceil'd CSS px
      assert.ok(v.device.W - scene.W <= Math.ceil(v.deviceScaleFactor), `${r} ${z} dev ${v.device.W}`);
      assert.ok(v.device.H - scene.H <= Math.ceil(v.deviceScaleFactor));
      if (v.crop) {
        assert.equal(v.clip.x, 0);
        assert.equal(v.clip.y, 0);
        near(v.clip.width * v.deviceScaleFactor, scene.W);
        near(v.clip.height * v.deviceScaleFactor, scene.H);
        assert.equal(v.clip.scale, 1);
      }
    }
  }
});

test('known crop cases: 500 % of 672 is 134.4 CSS px -> 135 px layout, 675 device px, clip to 672', () => {
  const v = computeView({ scene: FULL, base: FULL, zoom: 5 });
  assert.deepEqual(v.layout, { W: 192, H: 135 });
  assert.deepEqual(v.device, { W: 960, H: 675 });
  assert.equal(v.crop, true);
  near(v.clip.height, 134.4);
  const z110 = computeView({ scene: FULL, base: FULL, zoom: 1.1 });
  assert.deepEqual(z110.layout, { W: 873, H: 611 });
  assert.deepEqual(z110.device, FULL); // 873 * 1.1 = 960.3 rounds to 960: no crop needed although BW/Z is not an integer
  assert.equal(z110.crop, false);
});

test('float noise never adds a pixel: layout = exact integer ceil of base / Z', () => {
  // exact rational check with integer arithmetic: ceil(B * 100 / percent)
  const pct = { 0.5: 50, 0.8: 80, 0.9: 90, 1.1: 110, 1.25: 125, 1.5: 150, 1.75: 175, 2: 200, 2.5: 250, 3: 300, 4: 400, 5: 500 };
  for (const [z, p] of Object.entries(pct)) {
    for (let W = 700; W <= 1920; W += 7) {
      const scene = { W, H: 600 };
      for (const k of [1, 2, 3]) {
        const v = computeView({ scene, base: { W: W * k, H: 600 * k }, zoom: Number(z) });
        const want = Math.floor((W * k * 100 + p - 1) / p);
        if (want <= VIEW_LIMITS.maxLayout) assert.equal(v.layout.W, want, `W=${W} k=${k} z=${z}`);
      }
    }
  }
  assert.equal(computeView({ scene: FULL, base: FULL, zoom: 0.8 }).layout.W, 1200);
  assert.equal(computeView({ scene: FULL, base: FULL, zoom: 0.8 }).layout.H, 840);
  assert.equal(computeView({ scene: { W: 481, H: 337 }, base: FULL, zoom: 1 }).layout.W, 960); // 481 * (960 / 481) must not become 961
  assert.deepEqual(computeView({ scene: FULL, base: FULL, zoom: 1 / 3 }).layout, { W: 2880, H: 2016 });
  assert.deepEqual(computeView({ scene: FULL, base: FULL, zoom: 2 / 3 }).layout, { W: 1440, H: 1008 });
});

test('deviceExtent matches the single precision rounding measured in Chromium', () => {
  assert.equal(deviceExtent(873, 1.1), 960);
  assert.equal(deviceExtent(100, 1.005), 101); // 100.49999999999999 in double, 100.5 in single: Chromium paints 101
  assert.equal(deviceExtent(192, 5), 960);
  assert.equal(deviceExtent(135, 5), 675);
  assert.equal(deviceExtent(1920, 0.5), 960);
});

test('odd scene sizes and odd bases', () => {
  const v = computeView({ scene: { W: 481, H: 337 }, base: FULL, zoom: 1 });
  near(v.divisor, 960 / 481);
  assert.ok(v.device.W >= 481 && v.device.H >= 337);
  assert.ok(v.layout.W >= 960 && v.layout.W <= 961);
  // a base whose aspect differs from the scene: pixels stay square, layout height follows the scene
  const w = computeView({ scene: { W: 480, H: 300 }, base: FULL });
  assert.deepEqual(w.layout, { W: 960, H: 600 });
  assert.deepEqual(w.device, { W: 480, H: 300 });
});

test('base defaults to the scene (r = 1)', () => {
  const v = computeView({ scene: { W: 640, H: 480 } });
  assert.equal(v.divisor, 1);
  assert.deepEqual(v.layout, { W: 640, H: 480 });
});

test('zoom validation and clamping', () => {
  assert.equal(computeView({ scene: FULL, base: FULL, zoom: 99 }).zoom, 5);
  assert.deepEqual(computeView({ scene: FULL, base: FULL, zoom: 99 }).clamped, ['zoom']);
  assert.equal(computeView({ scene: FULL, base: FULL, zoom: 0.01 }).zoom, 0.25);
  for (const bad of [NaN, Infinity, -1, 0, undefined, null, 'x']) {
    const v = computeView({ scene: FULL, base: FULL, zoom: bad });
    assert.equal(v.zoom, 1, String(bad));
  }
  assert.equal(computeView({ scene: FULL, base: FULL, zoom: 1.05 }).zoom, 1.05); // arbitrary zooms are allowed, only presets are stepped
  assert.equal(computeView({ scene: FULL, base: FULL, zoom: 0.25 }).clamped.length, 0);
  assert.equal(computeView({ scene: FULL, base: FULL, zoom: 5 }).clamped.length, 0);
});

test('layout limits reduce the zoom: a tiny scene cannot be zoomed to a 20 px wide page', () => {
  const v = computeView({ scene: { W: 160, H: 120 }, base: { W: 160, H: 120 }, zoom: 5 });
  assert.ok(v.layout.W >= VIEW_LIMITS.minLayoutW && v.layout.H >= VIEW_LIMITS.minLayoutH);
  assert.ok(v.zoom < 5);
  assert.ok(v.clamped.includes('zoom'));
  // and a huge scene cannot be zoomed out to a 40000 px layout
  const big = computeView({ scene: { W: 9999, H: 5000 }, base: { W: 9999, H: 5000 }, zoom: 0.25 });
  assert.ok(big.layout.W <= VIEW_LIMITS.maxLayout && big.layout.H <= VIEW_LIMITS.maxLayout);
  assert.ok(big.zoom > 0.25);
});

test('scene limits', () => {
  assert.throws(() => computeView({ scene: { W: 0, H: 100 } }), RangeError);
  assert.throws(() => computeView({ scene: { W: -5, H: 100 } }), RangeError);
  assert.throws(() => computeView({ scene: { W: NaN, H: 100 } }), RangeError);
  assert.throws(() => computeView({ scene: { W: 100 } }), RangeError);
  assert.throws(() => computeView({}), RangeError);
  assert.throws(() => computeView({ scene: FULL, base: { W: 'a', H: 3 } }), RangeError);
  const huge = computeView({ scene: { W: 20000, H: 20000 }, base: { W: 20000, H: 20000 } });
  assert.deepEqual(huge.scene, { W: 9999, H: 9999 });
  assert.ok(huge.clamped.includes('scene'));
  const tiny = computeView({ scene: { W: 1, H: 1 }, base: { W: 1, H: 1 } });
  assert.deepEqual(tiny.scene, { W: VIEW_LIMITS.minScene, H: VIEW_LIMITS.minScene });
  const frac = computeView({ scene: { W: 480.4, H: 335.6 }, base: FULL });
  assert.deepEqual(frac.scene, { W: 480, H: 336 });
  assert.deepEqual(frac.clamped, []); // rounding to whole pixels is not a clamp
});

test('divisor limits: absurd bases are pulled back', () => {
  const v = computeView({ scene: { W: 100, H: 100 }, base: { W: 9999, H: 9999 } });
  assert.equal(v.divisor, VIEW_LIMITS.maxDivisor);
  assert.ok(v.clamped.includes('divisor'));
  const w = computeView({ scene: { W: 9000, H: 9000 }, base: { W: 100, H: 100 } });
  assert.equal(w.divisor, VIEW_LIMITS.minDivisor);
});

test('sceneToCss: whole CSS px containing the centre of the scene pixel, for every (r, Z), always inside the layout', () => {
  for (const r of [1, 1.5, 2, 4]) {
    const scene = sceneForDivisor(FULL, r);
    for (const z of [0.25, 0.5, 0.9, 1, 1.1, 1.75, 2, 5]) {
      const v = computeView({ scene, base: FULL, zoom: z });
      const c = v.cssPerScenePx;
      near(c, v.divisor / v.zoom);
      for (const [sx, sy] of [[0, 0], [1, 1], [scene.W - 1, scene.H - 1], [Math.floor(scene.W / 2), 7]]) {
        const p = sceneToCss(sx, sy, v);
        assert.ok(Number.isInteger(p.x) && Number.isInteger(p.y));
        assert.equal(p.x, Math.floor((sx + 0.5) * c));
        assert.equal(p.y, Math.floor((sy + 0.5) * c));
        assert.ok(p.x >= 0 && p.x < v.layout.W && p.y >= 0 && p.y < v.layout.H, `${r} ${z} ${sx},${sy}`);
        // it is the CSS px that contains the centre: less than one CSS px below it
        assert.ok(p.x <= (sx + 0.5) * c && (sx + 0.5) * c - p.x < 1, `${r} ${z}`);
      }
    }
  }
});

test('sceneToCss: Small (r = 2) clicks the second CSS px of the 2x2 block; zoom 2 maps two scene px to one CSS px', () => {
  const small = computeView({ scene: SMALL, base: FULL });
  assert.deepEqual(sceneToCss(10, 20, small), { x: 21, y: 41 });
  const z2 = computeView({ scene: FULL, base: FULL, zoom: 2 });
  assert.deepEqual(sceneToCss(10, 11, z2), { x: 5, y: 5 });
  assert.deepEqual(sceneToCss(11, 12, z2), { x: 5, y: 6 });
});

test('sceneToCss clamps, floors fractions, maps junk to 0', () => {
  const v = computeView({ scene: SMALL, base: FULL });
  assert.deepEqual(sceneToCss(-5, -5, v), { x: 1, y: 1 });
  assert.deepEqual(sceneToCss(9999, 9999, v), { x: 959, y: 671 });
  assert.deepEqual(sceneToCss(10.9, 10.2, v), sceneToCss(10, 10, v));
  assert.deepEqual(sceneToCss(NaN, undefined, v), { x: 1, y: 1 });
  assert.deepEqual(sceneToCss('7', 7, v), sceneToCss(0, 7, v)); // strings are not numbers: junk
});

test('cssToScene is the continuous inverse (the CSS point of a pixel centre comes back as sx + 0.5)', () => {
  const v = computeView({ scene: SMALL, base: FULL, zoom: 1.5 });
  const s = cssToScene(100 * v.cssPerScenePx + v.cssPerScenePx / 2, 50 * v.cssPerScenePx + v.cssPerScenePx / 2, v);
  near(s.x, 100.5);
  near(s.y, 50.5);
});

test('scroll: N scene px = N * r / Z CSS px (a fixed on-screen distance)', () => {
  const full = computeView({ scene: FULL, base: FULL });
  assert.equal(scrollSceneToCss(100, full), 100);
  const small = computeView({ scene: SMALL, base: FULL });
  assert.equal(scrollSceneToCss(100, small), 200);
  const z2 = computeView({ scene: FULL, base: FULL, zoom: 2 });
  assert.equal(scrollSceneToCss(100, z2), 50);
  assert.equal(scrollSceneToCss(-100, z2), -50);
  const both = computeView({ scene: SMALL, base: FULL, zoom: 0.5 });
  assert.equal(scrollSceneToCss(10, both), 40);
  assert.equal(scrollSceneToCss(NaN, both), 0);
  assert.equal(scrollSceneToCss(Infinity, both), 0);
  // on-screen distance in scene px comes back out
  for (const z of ZOOM_LEVELS) {
    const v = computeView({ scene: SMALL, base: FULL, zoom: z });
    near(scrollSceneToCss(37, v) * v.deviceScaleFactor, 37, 1e-9);
  }
});

test('zoom steps: Chrome preset list', () => {
  assert.equal(zoomSteps, ZOOM_LEVELS);
  assert.deepEqual(ZOOM_LEVELS.map((z) => Math.round(z * 100)), [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500]);
  assert.ok(ZOOM_LEVELS.every((z, i, a) => i === 0 || z > a[i - 1]));
  assert.ok(Object.isFrozen(ZOOM_LEVELS));
});

test('nextZoom walks the list and stops at the ends', () => {
  assert.equal(nextZoom(1, 1), 1.1);
  assert.equal(nextZoom(1, -1), 0.9);
  assert.equal(nextZoom(1, 'in'), 1.1);
  assert.equal(nextZoom(1, 'out'), 0.9);
  assert.equal(nextZoom(1, '+'), 1.1);
  assert.equal(nextZoom(1, '-'), 0.9);
  assert.equal(nextZoom(5, 1), 5);
  assert.equal(nextZoom(0.25, -1), 0.25);
  assert.equal(nextZoom(100, 1), 5);
  assert.equal(nextZoom(0.001, -1), 0.25);
  assert.equal(nextZoom(1.05, 1), 1.1); // between presets
  assert.equal(nextZoom(1.05, -1), 1);
  assert.equal(nextZoom(1 / 3, 1), 0.5);
  assert.equal(nextZoom(0.33, 1), 1 / 3); // 0.33 is below the 33 % preset (1/3)
});

test('nextZoom: full round trip in and out visits every preset', () => {
  let z = ZOOM_LEVELS[0];
  const up = [z];
  for (let i = 0; i < 30; i++) {
    const n = nextZoom(z, 1);
    if (n === z) break;
    up.push((z = n));
  }
  assert.deepEqual(up, [...ZOOM_LEVELS]);
  const down = [z];
  for (let i = 0; i < 30; i++) {
    const n = nextZoom(z, -1);
    if (n === z) break;
    down.push((z = n));
  }
  assert.deepEqual(down, [...ZOOM_LEVELS].reverse());
});

test('nextZoom: junk', () => {
  assert.equal(nextZoom(NaN, 1), 1.1);
  assert.equal(nextZoom(undefined, -1), 0.9);
  assert.equal(nextZoom(-3, 1), 1.1);
  assert.equal(nextZoom(1, 0), 1);
  assert.equal(nextZoom(1, 'sideways'), 1);
  // a value that is a preset up to float noise is that preset
  assert.equal(nextZoom(1.1 + 1e-12, 1), 1.25);
  assert.equal(nextZoom(1.1 - 1e-12, -1), 1);
});

test('snapZoom / zoomLabel', () => {
  assert.equal(snapZoom(1.04), 1);
  assert.equal(snapZoom(1.06), 1.1);
  assert.equal(snapZoom(0.0001), 0.25);
  assert.equal(snapZoom(77), 5);
  assert.equal(snapZoom(NaN), 1);
  assert.equal(snapZoom(1.04, { strict: false }), 1.04);
  assert.equal(snapZoom(1.099, { strict: false }), 1.1);
  assert.equal(zoomLabel(1.1), '110%');
  assert.equal(zoomLabel(1 / 3), '33%');
  assert.equal(zoomLabel(2 / 3), '67%');
  assert.equal(zoomLabel(5), '500%');
});

test('sceneForDivisor', () => {
  assert.deepEqual(sceneForDivisor(FULL, 1), FULL);
  assert.deepEqual(sceneForDivisor(FULL, 2), SMALL);
  assert.deepEqual(sceneForDivisor(FULL, 1.5), { W: 640, H: 448 });
  assert.deepEqual(sceneForDivisor(FULL, 4), { W: 240, H: 168 });
  assert.deepEqual(sceneForDivisor({ W: 961, H: 673 }, 2), { W: 481, H: 337 }); // .5 rounds up
  assert.deepEqual(sceneForDivisor(FULL, 0), FULL);
  assert.deepEqual(sceneForDivisor(FULL, NaN), FULL);
  assert.equal(sceneForDivisor(FULL, 1000).W, VIEW_LIMITS.minScene);
});

test('sameView compares the emulation, not the request', () => {
  const a = computeView({ scene: FULL, base: FULL, zoom: 2 });
  const b = computeView({ scene: FULL, base: FULL, zoom: 2 });
  const c = computeView({ scene: SMALL, base: FULL, zoom: 1 });
  const d = computeView({ scene: FULL, base: FULL, zoom: 99 });
  const e = computeView({ scene: FULL, base: FULL, zoom: 5 });
  assert.ok(sameView(a, b));
  assert.ok(!sameView(a, c));
  assert.ok(sameView(d, e)); // 99 clamps to 5
  assert.ok(!sameView(a, null));
  // Small@zoom 2 and Full@zoom 1 share the same layout but not the scene: different
  assert.ok(!sameView(computeView({ scene: SMALL, base: FULL, zoom: 2 }), computeView({ scene: FULL, base: FULL, zoom: 2 })));
});

test('views are immutable', () => {
  const v = computeView({ scene: FULL });
  assert.throws(() => {
    'use strict';
    v.zoom = 3;
  }, TypeError);
});

test('an exhaustive sweep never produces a device smaller than the scene or a layout outside the limits', () => {
  let n = 0;
  for (const W of [160, 161, 333, 480, 481, 640, 960, 1280, 1920]) {
    for (const H of [120, 121, 336, 337, 480, 672, 1080]) {
      for (const base of [{ W: 960, H: 672 }, { W: 1920, H: 1080 }, { W: W * 2, H: H * 2 }, { W, H }]) {
        for (const z of [...ZOOM_LEVELS, 1.05, 3.3, 4.99]) {
          const v = computeView({ scene: { W, H }, base, zoom: z });
          n++;
          assert.ok(v.device.W >= v.scene.W && v.device.H >= v.scene.H);
          assert.ok(v.layout.W >= VIEW_LIMITS.minLayoutW && v.layout.H >= VIEW_LIMITS.minLayoutH, JSON.stringify([W, H, base, z]));
          assert.ok(v.layout.W <= VIEW_LIMITS.maxLayout && v.layout.H <= VIEW_LIMITS.maxLayout);
          assert.ok(v.deviceScaleFactor >= VIEW_LIMITS.minDsf && v.deviceScaleFactor <= VIEW_LIMITS.maxDsf);
          assert.ok(Number.isInteger(v.layout.W) && Number.isInteger(v.layout.H));
          assert.ok(v.device.W - v.scene.W <= Math.ceil(v.deviceScaleFactor) && v.device.H - v.scene.H <= Math.ceil(v.deviceScaleFactor));
          if (!v.crop) assert.deepEqual(v.device, v.scene);
        }
      }
    }
  }
  assert.ok(n > 3000);
});
