// Like tools/e2e/harness.mjs openPlayer but with a query string (e.g. '?stuck' = warp timer on) and no stage-size fiddling.
import { launchBrowser, sleep } from '../../e2e/harness.mjs';
export { launchBrowser, sleep };
const cors = { 'access-control-allow-origin': '*' };
export async function openPlayer(browser, sb3, cloudPort, { query = '', start = true, initScripts = [] } = {}) {
  const context = await browser.newContext({ viewport: { width: 960, height: 780 } });
  for (const s of initScripts) await context.addInitScript(s);
  await context.route('https://trampoline.turbowarp.org/api/projects/*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ id: 1000000001, title: 'bench', description: '', instructions: '', visibility: 'visible', public: true, comments_allowed: true, is_published: true, author: { id: 1, username: 'tester', scratchteam: false, history: { joined: '2020-01-01T00:00:00.000Z' }, profile: { id: null, images: {} } }, image: '', images: {}, history: { created: '2020-01-01T00:00:00.000Z', modified: '2020-01-01T00:00:00.000Z', shared: '2020-01-01T00:00:00.000Z' }, stats: { views: 0, loves: 0, favorites: 0, remixes: 0 }, remix: { parent: null, root: null }, project_token: 'faketoken' }) }));
  await context.route('https://projects.scratch.mit.edu/*', (route) => route.fulfill({ status: 200, contentType: 'application/octet-stream', headers: cors, body: sb3 }));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`https://turbowarp.org/1000000001/embed${query}${query ? '&' : '?'}cloud_host=ws://127.0.0.1:${cloudPort}`, { waitUntil: 'load' });
  await page.locator('canvas').first().waitFor({ state: 'visible', timeout: 60000 });
  if (start) await page.locator('[class*=green-flag_green-flag_]').first().click();
  return { context, page, errors };
}
