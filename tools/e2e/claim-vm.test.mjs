// The Scratch-cloud claim flow (docs/scratch-bridge.md), driven in a HEADLESS scratch-vm: the
// headless VM is NOT TurboWarp, so $tw_is_turbowarp is false and the project runs its SCRATCH
// mode -- which since the claim-flow DROP is a static instruction screen (the full TurboWarp link
// in the copy_link monitor, no cq writes at all). The claim machinery (cq/cr, the bridge's
// handshake) survives ONLY on PLAIN TurboWarp, so those scenarios are driven by setting tw_ok = 1
// (as the headless-VM stand-in for turbowarp.org/<id> with no cloud_host) and playing the
// BRIDGE's side: read the encoded `cq` claim request, answer on `cr` (TurboWarp link chunks, then
// mirror chunks), and assert the two decoded links land in `copy_link` in order, the busy answer
// shows, and a stale answer for a different nonce is ignored.
//
// Needs a scratch-vm install (no npm dep of this repo): SCRATCHVM_MODULES (default
// /tmp/scratchvm-test/node_modules, the path scripts/run-local.sh and /tmp/probe/checkload.cjs
// use). The whole file is SKIPPED when it is missing -- the codec/bridge side of the contract is
// covered by server/test regardless.
import test from 'node:test';
import { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildBrowserProject } from './sb3.mjs';

const VM_MODULES = process.env.SCRATCHVM_MODULES ?? '/tmp/scratchvm-test/node_modules';
const vmAvailable = fs.existsSync(path.join(VM_MODULES, 'scratch-vm'));

// A headless scratch-vm keeps handles open even after stopAll + dispose (its stepping interval and
// worker pool survive), so the node --test child never exits on its own and the suite hangs AFTER
// the last result is printed. Once the tests are done, leave explicitly.
after(() => setTimeout(() => process.exit(0), 100));

const runClaimFlow = async (t) => {
  // scratch-vm is a CommonJS install; anchor a require at its node_modules (like /tmp/probe/checkload.cjs).
  const vmRequire = createRequire(path.join(VM_MODULES, 'scratch-vm', 'package.json'));
  const VirtualMachine = vmRequire('scratch-vm');
  const JSZip = vmRequire('/home/lewis/orca/workspaces/scratch-browser/manta-2/tools/package/node_modules/@turbowarp/jszip');
  const codec = await import('../../server/src/scratch-bridge-codec.js');
  let sb3 = await buildBrowserProject({});
  // The goboscript BUILD carries no monitor entries: the DELIVERABLE bake adds the copy_link list
  // monitor (the one selectable-text place, /tmp/probe/bake-scratch.cjs showCopyLinkMonitor). The
  // show/hide blocks only act on a monitor that exists, so the test loads the project the way the
  // baked deliverable ships: monitor injected, visible, at the bottom of the stage.
  {
    const zip = await JSZip.loadAsync(sb3);
    const proj = new Function(`return (${await zip.file('project.json').async('string')})`)();
    const main = proj.targets.find((sp) => sp.name === 'main');
    if (!main?.lists?.copy_link) throw new Error('claim-vm: the build has no copy_link list');
    proj.monitors = (proj.monitors ?? []).filter((m) => !(m.params && m.params.LIST === 'copy_link'));
    proj.monitors.push({
      id: 'copy_link',
      mode: 'list',
      opcode: 'data_listcontents',
      params: { LIST: 'copy_link' },
      spriteName: 'main',
      value: [],
      width: 280,
      height: 76,
      x: 8,
      y: 276,
      visible: true,
      sliderMin: 0,
      sliderMax: 100,
      isDiscrete: true,
    });
    zip.file('project.json', JSON.stringify(proj));
    sb3 = await zip.generateAsync({ type: 'nodebuffer' });
  }
  const vm = new VirtualMachine();
  t.after(() => {
    // stopAll stops the threads; dispose ALSO clears the runtime's stepping interval, which would
    // otherwise keep the node --test child process alive forever (the suite hung at exit without it).
    try { vm.stopAll(); } catch { /* already stopped */ }
    try { vm.dispose(); } catch { /* already disposed */ }
  });
  await vm.loadProject(sb3);
  vm.start();
  vm.greenFlag();

  const findVar = (name) => {
    for (const target of vm.runtime.targets) {
      for (const v of Object.values(target.variables)) if (v.name === name) return v;
    }
    return undefined;
  };
  const get = (name) => {
    const v = findVar(name)?.value;
    return v?.contents ?? v; // newer scratch-vm wraps list contents in an object
  };
  const set = (name, value) => {
    const v = findVar(name);
    if (v) v.value = value;
    return !!v;
  };
  // The copy_link monitor's VISIBILITY: `show list` / `hide list` flip the isMonitored flag of the
  // monitor block scratch-vm keeps in runtime.monitorBlocks (keyed by the monitor id, which is the
  // list's id here), which is what the renderer shows.
  const monitorVisible = () => {
    const mb = vm.runtime.monitorBlocks.getBlock('copy_link');
    return mb ? !!mb.isMonitored : undefined;
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  return { vm, codec, get, set, monitorVisible, wait };
};

// SCRATCH mode (tw_ok == 0): the instruction screen. NO claiming at all -- no cq write, the
// monitor carries the PLAIN TurboWarp link (no cloud host: opening it auto-claims via the
// bridge on TurboWarp's default cloud) from the flag, visible.
test('scratch mode: the instruction screen carries the plain link in the monitor and never writes cq', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { get, monitorVisible, wait } = await runClaimFlow(t);
  await wait(1000);
  assert.equal(monitorVisible(), true, 'the copy_link monitor is SHOWN on the instruction screen');
  assert.deepEqual(
    [...(get('copy_link') ?? [])],
    ['turbowarp.org/1452639247'],
    'the monitor holds the PLAIN TurboWarp link (no cloud host) -- copy, open, auto-claim there',
  );
  const cq = get('☁ cq');
  assert.ok(String(cq) === '0' || cq === '' || cq == null, `no claim request was written (cq = ${JSON.stringify(cq)})`);
});

// PLAIN-TurboWarp mode (tw_ok == 1): the claim thread runs. The scenarios below pin the answer
// side (decoding, chunking, busy shapes, nonce matching) through that surviving path.
const runPlainClaim = async (t) => {
  const ctx = await runClaimFlow(t);
  await ctx.wait(500);   // let the flag-time scratch-mode screen settle (the headless VM is scratch-like)
  ctx.set('tw_ok', 1);   // NOW pretend this run is on PLAIN turbowarp.org (a real plain-TW load has
  ctx.set('cq_state', 0); // tw_ok = 1 from the flag; resetting here simulates that fresh load exactly)
  ctx.set('☁ cq', '0');
  ctx.set('☁ st', '0');  // idle: no server has ever said anything on TurboWarp's default cloud
  await ctx.wait(1000);  // the claim thread writes the request at once
  const parsed = ctx.codec.parseClaimRequest(ctx.get('☁ cq'));
  assert.ok(parsed, `cq was written on plain TurboWarp: ${JSON.stringify(ctx.get('☁ cq'))}`);
  return ctx;
};

test('plain TurboWarp claim: link + mirror answers decode into copy_link in order, state -> 2', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { codec, get, set, wait } = await runPlainClaim(t);
  const { nonce } = codec.parseClaimRequest(get('☁ cq'));
  // The link is LONG on purpose: long enough that chunks 1 and 2 are BOTH exactly 256 digits.
  // That is the real bridge's shape for the production link, and it once exposed a live bug: the
  // claim poll's bare `cr == cq_seen` change detection goes through Scratch's NUMERIC comparison,
  // under which two 256-digit strings differing only at digit 29 are the SAME double -- chunk 2 was
  // silently "unchanged", never parsed, and the TurboWarp link never assembled (mirror only). The
  // poll now compares with a "x" & prefix (string comparison), which this length regression-pins.
  const tw = 'turbowarp.org/1452639247?cloud_host=wss://abc123.scratch-browser.roow.us&extension=https://scratch-browser.roow.us/ext/audio-extension.js&x=' + 'r'.repeat(110);
  const mirror = 'scratch-browser.roow.us/play/AbCdEfGhIjKlMnOpQrStUv';
  const linkChunks = codec.chunkAnswer('link', nonce, tw);
  assert.equal(linkChunks.filter((c) => c.length === 256).length, 2, `chunks 1+2 are both max-length (256): ${linkChunks.map((c) => c.length)}`);
  for (const value of [...linkChunks, ...codec.chunkAnswer('mirror', nonce, mirror)]) {
    set('☁ cr', value);
    await wait(300); // the claim loop polls every 0.1 s
  }
  await wait(300);
  const copy = get('copy_link');
  assert.deepEqual([...(copy ?? [])], [tw, mirror], 'both links, TurboWarp first, byte for byte');
  assert.equal(get('cq_state'), 2, 'the screen shows the success state');
});

test('plain TurboWarp claim: the busy answer sets the busy state and the monitor says so (no links invented)', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { codec, get, set, monitorVisible, wait } = await runPlainClaim(t);
  const { nonce } = codec.parseClaimRequest(get('☁ cq'));
  // The COUNTED busy answer (the 36-digit shape the bridge now sends, docs/scratch-bridge.md):
  // the screen says the server's own slot counts plus the ~30 s retry hint.
  set('☁ cr', codec.encodeBusyAnswer(nonce, 0, 2));
  await wait(400);
  assert.equal(get('cq_state'), 3, 'the screen shows the busy state');
  assert.deepEqual([...(get('copy_link') ?? [])], ['0/2 sessions free - try again in ~30 s'], 'the monitor says the counts');
  assert.equal(monitorVisible(), true, 'the monitor stays SHOWN on the busy screen (it is the status)');
  // The legacy 26-digit shape (an older bridge) still parses and falls back to the generic wording.
  set('cq_state', 1);
  set('☁ cr', codec.encode(`busy,${nonce}`));
  await wait(400);
  assert.equal(get('cq_state'), 3);
  assert.deepEqual([...(get('copy_link') ?? [])], ['all sessions are busy - try later'], 'legacy busy: the old generic wording');
});

test('plain TurboWarp claim: a malformed counted busy answer is ignored, never half-parsed', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { codec, get, set, wait } = await runPlainClaim(t);
  const { nonce } = codec.parseClaimRequest(get('☁ cq'));
  // keyword + nonce + only ONE count field + trailing comma: wrong length, no branch matches.
  set('☁ cr', codec.encode(`busy,${nonce},2,`));
  await wait(400);
  assert.equal(get('cq_state'), 1, 'still waiting: the malformed busy answer was ignored');
  // And a well-formed counted answer still lands afterwards (the poll watches for changes).
  set('☁ cr', codec.encodeBusyAnswer(nonce, 1, 4));
  await wait(400);
  assert.equal(get('cq_state'), 3);
  assert.deepEqual([...(get('copy_link') ?? [])], ['1/4 sessions free - try again in ~30 s']);
});

test('plain TurboWarp claim: an answer for ANOTHER visitor nonce is ignored while we wait', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { codec, get, set, wait } = await runPlainClaim(t);
  const { nonce } = codec.parseClaimRequest(get('☁ cq'));
  const stale = nonce === '11111111' ? '22222222' : '11111111';
  set('☁ cr', codec.encode(`busy,${stale}`));
  await wait(400);
  assert.equal(get('cq_state'), 1, 'still waiting: the stale answer was not ours');
  // and our own busy answer, arriving later, still works (the poll watches for changes)
  set('☁ cr', codec.encode(`busy,${nonce}`));
  await wait(400);
  assert.equal(get('cq_state'), 3, 'our own answer is taken');
});

// The PLAIN-TurboWarp claim (docs/scratch-bridge.md, the claim interfaces in docs/claiming.md):
// turbowarp.org/<id> with NO cloud_host. The headless VM has tw_ok = 0 (it is not TurboWarp), so
// the test SETS tw_ok = 1 and lets the fallback screen appear (FALLBACK_SECS = 6 with no frames):
// there the variables ride TurboWarp's DEFAULT cloud, which the bridge listens to, so the SAME
// claim thread must run while the server has said NOTHING (st still idle). When st DOES say
// something (a busy/needs-a-fresh-link refusal from OUR cloud host), the thread must stay inert.
test('plain TurboWarp claim: no session + idle st runs the same claim thread; a server refusal keeps it inert', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { codec, get, set, wait } = await runClaimFlow(t);
  await wait(500);      // the flag-time scratch-mode screen settles (the headless VM is scratch-like;
  set('tw_ok', 1);      // there is no claim burst there any more). NOW pretend this run is on PLAIN
  set('cq_state', 0);   // turbowarp.org (a real plain-TW load has tw_ok = 1 from the flag; resetting
                        // here simulates that fresh load exactly)
  set('☁ cq', '0');
  set('☁ st', '0');     // idle: no server has ever said anything on TurboWarp's default cloud
  await wait(1000);     // the claim thread's elif branch (fallback == 1, st idle) must fire
  const claim = codec.parseClaimRequest(get('☁ cq'));
  assert.ok(claim, `cq was written on plain TurboWarp too: ${JSON.stringify(get('☁ cq'))}`);
  const { nonce } = claim;
  const tw = 'turbowarp.org/1452639247?cloud_host=wss://abc123.scratch-browser.roow.us';
  const mirror = 'scratch-browser.roow.us/play/AbCdEfGhIjKlMnOpQrStUv';
  for (const value of [...codec.chunkAnswer('link', nonce, tw), ...codec.chunkAnswer('mirror', nonce, mirror)]) {
    set('☁ cr', value);
    await wait(300);
  }
  await wait(300);
  assert.deepEqual([...(get('copy_link') ?? [])], [tw, mirror], 'the links land in the monitor, TurboWarp first');
  assert.equal(get('cq_state'), 2);
});

test('plain TurboWarp: when the server HAS spoken (busy refusal), the claim thread stays inert', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { get, set, wait } = await runClaimFlow(t);
  await wait(500);      // the flag-time scratch-mode burst
  set('tw_ok', 1);      // plain TurboWarp WITH a claimed link whose session was refused (busy):
  set('cq_state', 0);   // the claim thread must NOT start (cq would go to OUR cloud host, where no
  set('☁ cq', '0');     // bridge listens -- claiming never happens through the use interface)
  set('☁ st', 'all sessions are busy right now - grab a fresh link from the website in a moment');
  await wait(4000);
  assert.equal(get('cq_state'), 0, 'the claim thread never started');
  assert.ok(get('☁ cq') === '0', `cq stayed unwritten (got ${JSON.stringify(get('☁ cq'))})`);
});

// The MINT display (docs/claiming.md "The two links"): the server answers a mint (auto-claim or the
// bare `c`) with ☁ link = mirror AND ☁ l2 = the TurboWarp link IN ONE FRAME. The render loop's
// watcher must list BOTH in the copy_link monitor, TurboWarp FIRST, replacing whatever was there
// (the claim thread's status item) -- and fall back to the mirror alone when ☁ l2 never carries
// anything (no wildcard base configured). The shapes are claimLinks's real output (server/src/ext.js).
test('mint display: ☁ link + ☁ l2 rebuild the monitor as [turbowarp, mirror], mirror alone when l2 is empty', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { get, set, wait } = await runClaimFlow(t);
  await wait(500);      // the flag-time scratch-mode burst
  // A connected TurboWarp run whose server has spoken (st carries the mint status): the claim thread
  // sees a non-idle st and stays inert, so ONLY the render loop's link/l2 watcher manages the monitor.
  set('tw_ok', 1);
  set('☁ cq', '0');
  const mirror = 'https://scratch-browser.roow.us/play/AbCdEfGhIjKlMnOpQrStUv';
  set('☁ st', `your link: ${mirror}`);
  await wait(200);
  // The mint frame: TurboWarp link with the token in the hostname + both extension parameters
  // (claimLinks -> turboWarpLink, server/src/ext.js), and the mirror link.
  const tw = 'https://turbowarp.org/1452639247?cloud_host=wss://AbCdEfGhIjKlMnOpQrStUv.scratch-browser.roow.us&extension=https://scratch-browser.roow.us/ext/audio-extension.js&extension=https://scratch-browser.roow.us/ext/clipboard-extension.js';
  set('☁ link', mirror);
  set('☁ l2', tw);
  await wait(400);      // a render-loop pass picks the pair up
  assert.deepEqual([...(get('copy_link') ?? [])], [tw, mirror], 'both links, TurboWarp first, mirror second');
  // A server without a configured WILDCARD_BASE sends no ☁ l2 (the variable sits at its idle "0"):
  // a refreshed mint that carries only the mirror must collapse the monitor back to one item.
  set('☁ l2', '0');
  set('☁ link', 'https://scratch-browser.roow.us/play/NewTokenNewTokenNewToke');
  await wait(400);
  assert.deepEqual([...(get('copy_link') ?? [])], ['https://scratch-browser.roow.us/play/NewTokenNewTokenNewToke'], 'mirror alone when l2 carries nothing');
  // And a mint where only l2 is real (link reset to its idle "0" by a server restart) keeps the
  // TurboWarp link rather than putting junk ("0") in the monitor.
  set('☁ link', '0');
  set('☁ l2', tw);
  await wait(400);
  assert.deepEqual([...(get('copy_link') ?? [])], [tw], 'l2 alone when the mirror is idle, never a bare 0');
});
