// The Scratch-cloud claim flow (docs/scratch-bridge.md), driven in a HEADLESS scratch-vm: the
// headless VM is NOT TurboWarp, so $tw_is_turbowarp is false and the project's claim thread runs
// exactly like it will on scratch.mit.edu. The test plays the BRIDGE's side: reads the encoded
// `cq` claim request, answers on `cr` (TurboWarp link chunks, then mirror chunks), and asserts
// the two decoded links land in `copy_link` in order, the busy answer shows, and a stale answer
// for a different nonce is ignored.
//
// Needs a scratch-vm install (no npm dep of this repo): SCRATCHVM_MODULES (default
// /tmp/scratchvm-test/node_modules, the path scripts/run-local.sh and /tmp/probe/checkload.cjs
// use). The whole file is SKIPPED when it is missing -- the codec/bridge side of the contract is
// covered by server/test regardless.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildBrowserProject } from './sb3.mjs';

const VM_MODULES = process.env.SCRATCHVM_MODULES ?? '/tmp/scratchvm-test/node_modules';
const vmAvailable = fs.existsSync(path.join(VM_MODULES, 'scratch-vm'));

const runClaimFlow = async (t) => {
  // scratch-vm is a CommonJS install; anchor a require at its node_modules (like /tmp/probe/checkload.cjs).
  const vmRequire = createRequire(path.join(VM_MODULES, 'scratch-vm', 'package.json'));
  const VirtualMachine = vmRequire('scratch-vm');
  const codec = await import('../../server/src/scratch-bridge-codec.js');
  const sb3 = await buildBrowserProject({});
  const vm = new VirtualMachine();
  t.after(() => {
    try { vm.stopAll(); } catch { /* already stopped */ }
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
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  return { vm, codec, get, set, wait };
};

test('scratch claim: cq carries a valid encoded claim request the bridge can parse', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { codec, get, wait } = await runClaimFlow(t);
  await wait(1500);
  const claim = codec.parseClaimRequest(get('☁ cq'));
  assert.ok(claim, `cq is a parseable claim request: ${JSON.stringify(get('☁ cq'))}`);
  assert.match(claim.nonce, /^[1-9][0-9]{7}$/);
});

test('scratch claim: link + mirror answers decode into copy_link in order, state -> 2', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { codec, get, set, wait } = await runClaimFlow(t);
  await wait(1500);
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

test('scratch claim: the busy answer sets the busy state and the monitor says so (no links invented)', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { codec, get, set, wait } = await runClaimFlow(t);
  await wait(1500);
  const { nonce } = codec.parseClaimRequest(get('☁ cq'));
  set('☁ cr', codec.encode(`busy,${nonce}`));
  await wait(400);
  assert.equal(get('cq_state'), 3, 'the screen shows "all sessions are busy - try later"');
  assert.deepEqual([...(get('copy_link') ?? [])], ['all sessions are busy - try later'], 'the monitor says busy, never a link');
});

test('scratch claim: an answer for ANOTHER visitor nonce is ignored while we wait', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { codec, get, set, wait } = await runClaimFlow(t);
  await wait(1500);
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
  await wait(500);      // let the flag-time scratch-mode burst start (the headless VM is scratch-like)
  set('tw_ok', 1);      // NOW pretend this run is on PLAIN turbowarp.org (a real plain-TW load has
  set('cq_state', 0);   // tw_ok = 1 from the flag; resetting here simulates that fresh load exactly)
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
