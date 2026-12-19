import { launch, startFixtures, median, sleep } from './lib.mjs';
import { makeController, zoomReport, clickMapping, wheelRule, rapid, BASE } from './checks.mjs';
import { sceneForDivisor } from '../../server/src/view.js';
const which = process.argv[2] ?? 'bcd';
const fx = await startFixtures();
const b = await launch();
try {
  if (which.includes('b')) {
    const { vc, page, close } = await makeController(b, fx, '/probe');
    const rows = await zoomReport(vc, page, [0.5, 1, 1.5, 2]);
    for (const { z, view, p } of rows) {
      console.log(`Z=${z}: layout ${view.layout.W}x${view.layout.H} d=${view.deviceScaleFactor}`);
      console.log('  innerW/H', p.innerWidth, p.innerHeight, 'dpr', +p.dpr.toFixed(3), 'clientW', p.clientWidth, 'outer', p.outerWidth, p.outerHeight, 'screen', p.screenW, p.screenH, 'avail', p.availW);
      console.log('  visualViewport', JSON.stringify(p.vv), 'ruler(100css) width', p.rulerCssW, 'font', p.fontPx);
      console.log('  min-width breakpoints true:', Object.entries(p.bps).filter(([, v]) => v).map(([k]) => k).join(','), '| min-resolution 1dppx', p.mqResolution.dppx1, '2dppx', p.mqResolution.dppx2);
    }
    await close();
  }
  if (which.includes('c')) {
    const { vc, page, close } = await makeController(b, fx, '/grid-60-40');
    const t0 = Date.now();
    const res = await clickMapping(vc, page);
    let tried = 0, ok = 0, amb = 0; const fails = [];
    for (const r of res) { tried += r.tried; ok += r.ok; amb += r.ambiguous; if (r.wrong.length) fails.push(r); }
    console.log(`click mapping: ${res.length} (r,Z) combos, ${tried} clicks, ${ok} on the element visible at that pixel, ${amb} samples skipped (anti-aliased edge pixel), ${Date.now() - t0} ms`);
    for (const r of res) console.log(`  r=${r.r} Z=${r.z} scene=${r.scene.W}x${r.scene.H} layout=${r.layout.W}x${r.layout.H} d=${+r.d.toFixed(4)} shot=${r.shot} ${r.ok}/${r.tried}${r.ambiguous ? ` (+${r.ambiguous} edge)` : ''}`);
    for (const f of fails) console.log('  FAIL', JSON.stringify(f.wrong.slice(0, 3)));
    // odd scene sizes
    const odd = await clickMapping(vc, page, { scenes: [{ r: 'odd', scene: { W: 481, H: 337 } }, { r: 'odd', scene: { W: 333, H: 211 } }, { r: 'odd', scene: { W: 641, H: 449 } }], zs: [0.9, 1.1, 1.75, 2.5, 5] });
    console.log('odd sizes:', odd.map((r) => `${r.scene.W}x${r.scene.H}@${r.z}:${r.ok}/${r.tried}${r.wrong.length ? ' FAIL' : ''}`).join(' '));
    await close();
    const w = await makeController(b, fx, '/tall');
    const rows = await wheelRule(w.vc, w.page, [{ scene: BASE, zoom: 1 }, { scene: BASE, zoom: 2 }, { scene: BASE, zoom: 0.5 }, { scene: sceneForDivisor(BASE, 2), zoom: 1 }, { scene: sceneForDivisor(BASE, 2), zoom: 2 }, { scene: BASE, zoom: 5 }]);
    for (const r of rows) console.log(`wheel: scene ${r.scene.W} Z=${r.zoom} (d=${r.view.deviceScaleFactor}) scroll of 100 scene px via mapping -> scrollY ${r.mappedCss} css = ${r.mappedScenePx} scene px | raw wheel(100) -> ${r.rawWheelCss} css = ${r.rawScenePx} scene px`);
    await w.close();
  }
  if (which.includes('d')) {
    for (const awaited of [true, false]) {
      const { vc, page, close } = await makeController(b, fx, '/grid-10-10');
      const res = await rapid(vc, page, { n: 40, awaited, seed: awaited ? 3 : 7 });
      console.log(`rapid (${awaited ? 'awaited' : 'fire-and-forget'}): ${res.n} requests, ${res.shots} screenshots, bad=${res.bad.length}, applies=${res.stats.applies} coalesced=${res.stats.coalesced} stale-retries=${res.stats.retries} settle median ${median(res.stats.settleMs).toFixed(0)} ms`);
      for (const x of res.bad.slice(0, 5)) console.log('   BAD', JSON.stringify(x));
      await close();
    }
  }
} finally { await b.close(); await fx.close(); }
