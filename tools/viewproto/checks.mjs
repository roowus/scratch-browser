// Experiment bodies shared by the CLI reports and the integration test.
import { computeView, sceneForDivisor, sceneToCss, ZOOM_LEVELS } from '../../server/src/view.js';
import { ViewController } from './view-controller.mjs';
import { newPage, sleep } from './lib.mjs';

const main = (page, fn, arg) => page.evaluate(fn, arg, { isolatedContext: false }); // patchright: page scripts live in the main world

export const BASE = { W: 960, H: 672 };

export async function makeController(browser, fx, path = '/probe', opts = {}) {
  const { context, page, cdp } = await newPage(browser, BASE);
  await page.goto(fx.base + path);
  const vc = new ViewController(page, cdp, { base: BASE, ...opts });
  return { vc, page, cdp, context, close: () => context.close() };
}

/** (b) what the page sees at zoom Z (r = 1) */
export async function zoomReport(vc, page, zooms = [0.5, 1, 1.5, 2]) {
  const rows = [];
  for (const z of zooms) {
    const view = await vc.apply({ scene: BASE, zoom: z });
    const p = await main(page, () => window.probe());
    rows.push({ z, view, p });
  }
  return rows;
}

/** (c) click mapping: every (r, Z) combination, a grid of 20x20 CSS px buttons with unique colours; returns failures. */
export async function clickMapping(vc, page, { rs = [1, 1.5, 2, 4], zs = [0.25, 0.5, 0.9, 1, 1.1, 1.5, 1.75, 2, 3, 5], samples = 24, scenes = null, rule = null } = {}) {
  const out = [];
  const sceneList = scenes ?? rs.map((r) => ({ r, scene: sceneForDivisor(BASE, r) }));
  for (const { r, scene } of sceneList) {
    for (const z of zs) {
      const view = await vc.apply({ scene, zoom: z });
      const shot = await vc.screenshot();
      const res = { r, z, scene, layout: view.layout, d: view.deviceScaleFactor, shot: `${shot.W}x${shot.H}`, tried: 0, ok: 0, ambiguous: 0, wrong: [] };
      // deterministic spread of sample pixels + the four corners of the visible grid
      const pts = [];
      let seed = 12345 + Math.round(z * 100) * 7 + Math.round(r * 10);
      const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      for (let i = 0; i < samples; i++) pts.push([Math.floor(rnd() * scene.W), Math.floor(rnd() * scene.H)]);
      pts.push([0, 0], [scene.W - 1, 0], [0, scene.H - 1], [scene.W - 1, scene.H - 1]);
      for (const [sx, sy] of pts) {
        // ground truth = the colour of the scene pixel in the screenshot; the button id is encoded in it
        const i = (sy * shot.W + sx) * 3;
        const [R, G, B] = [shot.rgb[i], shot.rgb[i + 1], shot.rgb[i + 2]];
        const id = B === 128 ? (R << 8) | G : 0; // black background = 0, anti-aliased mixes do not decode
        const exact = B === 128 && id > 0;
        const bg = R === 0 && G === 0 && B === 0;
        if (!exact && !bg) { res.ambiguous++; continue; }
        await main(page, () => (window.clicks.length = 0));
        if (rule) { const p = rule(sx, sy, view); await page.mouse.click(p.x, p.y); } else await vc.click(sx, sy);
        const got = await main(page, () => window.clicks.slice());
        res.tried++;
        if (got.length === 1 && got[0].id === (exact ? id : 0)) res.ok++;
        else res.wrong.push({ sx, sy, want: exact ? id : 0, got });
      }
      out.push(res);
    }
  }
  return out;
}

/** (c) wheel: scroll by D scene px at each view; returns measured page scroll in CSS px and in scene px */
export async function wheelRule(vc, page, combos, D = 100) {
  const rows = [];
  for (const { scene, zoom } of combos) {
    const view = await vc.apply({ scene, zoom });
    await page.evaluate(() => scrollTo(0, 0));
    await sleep(30);
    await vc.scroll(Math.floor(scene.W / 2), Math.floor(scene.H / 2), D);
    let y = 0;
    for (let i = 0; i < 40; i++) { await sleep(25); const n = await page.evaluate(() => scrollY); if (n === y && n > 0) break; y = n; }
    // wheel in CSS px, N raw (no mapping) for comparison
    await page.evaluate(() => scrollTo(0, 0)); await sleep(30);
    await page.mouse.wheel(0, D);
    let y2 = 0;
    for (let i = 0; i < 40; i++) { await sleep(25); const n = await page.evaluate(() => scrollY); if (n === y2 && n > 0) break; y2 = n; }
    rows.push({ scene, zoom, view, mappedCss: y, mappedScenePx: y * view.deviceScaleFactor, rawWheelCss: y2, rawScenePx: y2 * view.deviceScaleFactor });
  }
  return rows;
}

/** (d) rapid sequences: apply random views back to back (with and without awaiting); every screenshot must be the size of the view
 *  that is current when it resolves, and its CONTENT must match the layout (a marker box at CSS 0,0 of known size). */
export async function rapid(vc, page, { n = 40, awaited = false, seed = 1, scenes, zooms = ZOOM_LEVELS } = {}) {
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<div id=mk style="position:fixed;left:0;top:0;width:100px;height:50px;background:#00f;z-index:99"></div>');
  });
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const bad = [];
  let shots = 0;
  const pending = [];
  const check = async (label) => {
    const shot = await vc.screenshot();
    shots++;
    const v = shot.view;
    // marker box: 100x50 CSS px -> (100*d) x (50*d) device px in blue at the top-left (blue pixel at (1,1); not at 100*d+2)
    const mw = Math.round(100 * v.deviceScaleFactor);
    const mh = Math.round(50 * v.deviceScaleFactor);
    const at = (x, y) => { const i = (y * shot.W + x) * 3; return shot.rgb[i] === 0 && shot.rgb[i + 1] === 0 && shot.rgb[i + 2] === 255; };
    const inside = mw > 3 && mh > 3 ? at(mw - 2, mh - 2) : true;
    const outside = mw + 3 < shot.W ? !at(mw + 3, 1) : true;
    if (!(shot.W === v.scene.W && shot.H === v.scene.H) || !inside || !outside) bad.push({ label, got: `${shot.W}x${shot.H}`, want: `${v.scene.W}x${v.scene.H}`, zoom: v.zoom, d: v.deviceScaleFactor, inside, outside });
  };
  for (let i = 0; i < n; i++) {
    const r = pick([1, 1, 2, 1.5, 4]);
    const req = { scene: sceneForDivisor(BASE, r), zoom: pick(zooms) };
    if (awaited) { await vc.apply(req); await check(`#${i} r=${r} z=${req.zoom}`); }
    else { pending.push(vc.apply(req)); if (rnd() < 0.5) await check(`#${i} (no wait) r=${r} z=${req.zoom}`); }
  }
  await Promise.all(pending);
  await check('final');
  return { n, shots, bad, stats: vc.stats };
}
