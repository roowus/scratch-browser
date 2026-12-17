// probe-small: click races around the Small/Full switch and fast clicks in small mode.
import fs from 'node:fs';
import path from 'node:path';
import { buildBrowserProject } from '../e2e/sb3.mjs';
import { FakeServer, launchBrowser, openPlayer, sleep } from '../e2e/harness.mjs';

const OUT = '/tmp/probe-small';
const BTN = { back: [6, 32], fwd: [42, 32], reload: [78, 32], zout: [704, 32], zpct: [739, 56], zin: [798, 32], small: [842, 56], full: [898, 56] };
const cx = (n) => BTN[n][0] + BTN[n][1] / 2;
const report = {};

const browser = await launchBrowser();
const sb3 = buildBrowserProject({ out: path.join(OUT, 'browser.sb3') });
const server = new FakeServer();
await server.start();
const player = await openPlayer(browser, sb3, server.port);
const box = await player.canvas.boundingBox();

const snap = (label, ms) => {
  const evs = server.events.slice(-ms ? undefined : undefined);
  return evs;
};
async function clickAt(x, y = 24) {
  const cur = server.events.length;
  await player.page.mouse.click(box.x + x, box.y + y);
  await sleep(350);
  return server.events.slice(cur).map((e) => `${e.type}:${e.args.join(',')}`);
}
async function switchTo(name) {
  const cur = server.events.length;
  await player.page.mouse.click(box.x + cx(name), box.y + 24);
  await sleep(300);
  const got = server.events.slice(cur).map((e) => e.raw.replace(/^\d+,/, ''));
  const want = name === 'small' ? 480 : 960;
  await server.waitFor(() => server.sentFrames.at(-1)?.clear && server.viewport.W === want, 10000, `full frame ${want}`);
  await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
  await sleep(300);
  return got;
}

await server.waitFor(() => server.acked >= 1, 30000, 'first frame');
await sleep(500);

// R1: click a bar button IMMEDIATELY after the switch click (before the small full frame arrives)
await switchTo('full');
{
  const cur = server.events.length;
  await player.page.mouse.click(box.x + cx('small'), box.y + 24); // switch to small
  await player.page.mouse.click(box.x + cx('back'), box.y + 24); // immediately: back
  await sleep(1200);
  await server.waitFor(() => server.acked >= server.seq, 20000, 'ack');
  await sleep(300);
  report.R1_switchThenBack = server.events.slice(cur).map((e) => e.raw.replace(/^\d+,/, ''));
}
// R2: bar button pressed while a page drag is in progress (m_page=1), released on the button
await switchTo('full');
await switchTo('small');
{
  const cur = server.events.length;
  await player.page.mouse.move(box.x + 300, box.y + 300);
  await sleep(150);
  await player.page.mouse.down();
  await sleep(100);
  await player.page.mouse.move(box.x + 90, box.y + 24, { steps: 6 }); // drag onto reload
  await sleep(120);
  await player.page.mouse.up();
  await sleep(500);
  report.R2_dragPageOntoReload = server.events.slice(cur).filter((e) => !['a'].includes(e.type)).map((e) => e.raw.replace(/^\d+,/, ''));
}
// R3: 10 fast clicks on zoom-in in small mode (faster than the render loop can draw a frame)
{
  const cur = server.events.length;
  for (let i = 0; i < 10; i++) await player.page.mouse.click(box.x + cx('zin'), box.y + 24);
  await sleep(1200);
  report.R3_fastZin = server.events.slice(cur).filter((e) => e.type === 'z').map((e) => e.args[0]);
}
// R4: press and hold a bar button >1 s, then release (poll sees down edge, hat fires after up)
{
  const cur = server.events.length;
  await player.page.mouse.move(box.x + cx('reload'), box.y + 24);
  await player.page.mouse.down();
  await sleep(1000);
  await player.page.mouse.up();
  await sleep(400);
  report.R4_holdReload = server.events.slice(cur).map((e) => e.raw.replace(/^\d+,/, ''));
}
// R5: page clicks at scene-px boundaries in small mode (odd stage coords, k=2 rounding)
{
  const out = [];
  for (const [sx, sy] of [[101, 201], [959, 719], [49, 97], [640, 672]]) {
    const cur = server.events.length;
    await player.page.mouse.move(box.x + sx, box.y + sy);
    await sleep(150);
    await player.page.mouse.down();
    await sleep(80);
    await player.page.mouse.up();
    await sleep(250);
    const d = server.events.slice(cur).find((e) => e.type === 'd');
    out.push(`stage(${sx},${sy}) -> ${d ? d.args.join(',') : 'NONE'} expect ${Math.floor(sx / 2)},${Math.floor((sy - 48) / 2)}`);
  }
  report.R5_boundaries = out;
}
// R6: zoom buttons in small mode then a page click (zoom must not shift the scene mapping)
{
  await clickAt(cx('zin'));
  const cur = server.events.length;
  await player.page.mouse.move(box.x + 600, box.y + 348);
  await sleep(150);
  await player.page.mouse.down();
  await sleep(80);
  await player.page.mouse.up();
  await sleep(300);
  const d = server.events.slice(cur).find((e) => e.type === 'd');
  report.R6_zoomThenClick = { zoom: server.zoom, d: d?.args };
  await clickAt(cx('zpct'));
}
console.log(JSON.stringify(report, null, 1));
fs.writeFileSync(path.join(OUT, 'races.json'), JSON.stringify(report, null, 1));
await player.context.close();
await server.stop();
await browser.close();
process.exit(0);
