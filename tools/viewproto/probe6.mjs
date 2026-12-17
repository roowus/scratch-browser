import { launch, startFixtures } from './lib.mjs';
import { makeController, BASE } from './checks.mjs';
const fx = await startFixtures(); const b = await launch();
const { vc, page, close } = await makeController(b, fx, '/grid-60-40');
const main = (fn, a) => page.evaluate(fn, a, { isolatedContext: false });
for (const [scene, zoom] of [[BASE, 1], [BASE, 5], [{ W: 480, H: 336 }, 1], [BASE, 1.5], [BASE, 0.5], [BASE, 2]]) {
  const v = await vc.apply({ scene, zoom });
  // find the css x where the hit flips from button 0 to button 1 (boundary at css 20), y fixed mid-button
  const hits = [];
  for (let x = 19.0; x <= 21.0; x += 0.125) {
    await main(() => (window.clicks.length = 0));
    await page.mouse.click(x, 5.3);
    const c = await main(() => window.clicks.slice());
    hits.push(`${x.toFixed(3)}:${c[0]?.id}/${c[0]?.cx}`);
  }
  const flip = hits.findIndex((h) => h.split(':')[1].startsWith('2/')); // id 2 = second button
  console.log(`r=${v.divisor} Z=${v.zoom} d=${v.deviceScaleFactor}: flips to button 2 at css x=${19 + flip * 0.125} (device ${(19 + flip * 0.125) * v.deviceScaleFactor}); samples around: ${hits.slice(Math.max(0, flip - 2), flip + 2).join(' ')}`);
}
await close(); await b.close(); await fx.close();
