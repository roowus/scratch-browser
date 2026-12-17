// Which click point inside scene pixel (sx,sy) hits the element that is VISIBLE at that pixel? Compares candidate rules over every (r,Z).
import { launch, startFixtures } from './lib.mjs';
import { makeController, clickMapping } from './checks.mjs';
const fx = await startFixtures(); const b = await launch();
const rules = {
  'E floor((sx+0.5)*c) (integer CSS px)': (sx, sy, v) => ({ x: Math.floor((sx + 0.5) * v.cssPerScenePx), y: Math.floor((sy + 0.5) * v.cssPerScenePx) }),
  'F floor(sx*c) (integer CSS px)': (sx, sy, v) => ({ x: Math.floor(sx * v.cssPerScenePx), y: Math.floor(sy * v.cssPerScenePx) }),
};
const { vc, page, close } = await makeController(b, fx, '/grid-60-40');
for (const [name, rule] of Object.entries(rules)) {
  const res = await clickMapping(vc, page, { rule, samples: 40, rs: [1, 2, 4], zs: [0.5, 0.9, 1, 1.1, 1.75, 2, 3, 5] });
  let tried = 0, ok = 0; const bad = [];
  for (const r of res) { tried += r.tried; ok += r.ok; if (r.wrong.length) bad.push(`r${r.r}z${r.z}:${r.wrong.length}`); }
  console.log(name.padEnd(34), `${ok}/${tried}`, bad.join(' '));
}
await close(); await b.close(); await fx.close();
