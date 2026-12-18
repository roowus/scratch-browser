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
  const tw = 'turbowarp.org/1452639247?cloud_host=wss://abc123.scratch-browser.roow.us&extension=https://scratch-browser.roow.us/ext/audio-extension.js';
  const mirror = 'scratch-browser.roow.us/play/AbCdEfGhIjKlMnOpQrStUv';
  for (const value of [...codec.chunkAnswer('link', nonce, tw), ...codec.chunkAnswer('mirror', nonce, mirror)]) {
    set('☁ cr', value);
    await wait(300); // the claim loop polls every 0.1 s
  }
  await wait(300);
  const copy = get('copy_link');
  assert.deepEqual([...(copy ?? [])], [tw, mirror], 'both links, TurboWarp first, byte for byte');
  assert.equal(get('cq_state'), 2, 'the screen shows the success state');
});

test('scratch claim: the busy answer sets the busy state, nothing in the list', { skip: !vmAvailable && 'no scratch-vm install (SCRATCHVM_MODULES)' }, async (t) => {
  const { codec, get, set, wait } = await runClaimFlow(t);
  await wait(1500);
  const { nonce } = codec.parseClaimRequest(get('☁ cq'));
  set('☁ cr', codec.encode(`busy,${nonce}`));
  await wait(400);
  assert.equal(get('cq_state'), 3, 'the screen shows "all sessions are busy - try later"');
  assert.deepEqual([...(get('copy_link') ?? [])], ['claiming a session...'], 'no links were invented');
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
