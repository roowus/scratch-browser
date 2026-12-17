// probe-small: how many ms between two bar clicks before BOTH register? (small mode, zoom-in button)
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { FakeServer, launchBrowser, openPlayer, sleep } from '../e2e/harness.mjs';

const browser = await launchBrowser();
const sb3 = buildBrowserProject({ out: '/tmp/probe-small/browser.sb3' });
const server = new FakeServer();
await server.start();
const player = await openPlayer(browser, sb3, server.port);
const box = await player.canvas.boundingBox();
await server.waitFor(() => server.acked >= 1, 30000, 'first frame');
await sleep(500);
// to small mode
await player.page.mouse.click(box.x + 870, box.y + 24);
await sleep(1500);
await server.waitFor(() => server.acked >= server.seq && server.viewport.W === 480, 10000, 'small').catch((e) => console.log('warn', e.message));
await sleep(400);

for (const gap of [0, 15, 30, 50, 80]) {
  // reset to 100 first
  await player.page.mouse.click(box.x + 767, box.y + 24);
  await sleep(400);
  const cur = server.events.length;
  await player.page.mouse.click(box.x + 814, box.y + 24); // zin -> 110
  await sleep(gap);
  await player.page.mouse.click(box.x + 814, box.y + 24); // zin -> 125 (if both register)
  await sleep(900);
  const zs = server.events.slice(cur).filter((e) => e.type === 'z').map((e) => e.args[0]);
  console.log(`gap ${gap} ms -> z events: ${JSON.stringify(zs)}`);
}
await player.context.close();
await server.stop();
await browser.close();
process.exit(0);
