import { launch, startFixtures } from './lib.mjs';
import { makeController, BASE } from './checks.mjs';
const fx = await startFixtures(); const b = await launch();
const { vc, page, close } = await makeController(b, fx, '/grid-60-40');
const main = (fn, a) => page.evaluate(fn, a, { isolatedContext: false });
for (const [scene, zoom] of [[BASE, 1], [BASE, 5]]) {
  const v = await vc.apply({ scene, zoom });
  const row = [];
  for (const x of [18.9, 19, 19.01, 19.5, 19.99, 20, 20.01, 20.5, 39, 39.01, 39.5, 40]) {
    await main(() => (window.clicks.length = 0));
    await page.mouse.click(x, 5.3);
    const c = await main(() => window.clicks.slice());
    row.push(`${x}->id${c[0]?.id}(cx${c[0]?.cx})`);
  }
  console.log(`d=${v.deviceScaleFactor}:`, row.join('  '));
  // same via elementFromPoint (no input pipeline)
  const efp = await main(() => [19, 19.01, 19.5, 20, 20.5].map((x) => x + ':' + document.elementFromPoint(x, 5.3)?.dataset.id));
  console.log('  elementFromPoint', efp.join(' '));
}
await close(); await b.close(); await fx.close();
