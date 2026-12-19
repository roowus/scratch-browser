// HEAP_MB: the per-page JS heap budget (YouTube "something went wrong" root cause). The V8 cap (--max-old-space-size)
// is 1.25x the watchdog budget so the GRACEFUL close (the project reconnects to a fresh session) wins the race with
// the hard renderer abort; 0 = both off. See server/src/session.js heapMb() and docs/hosting notes in protocol.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { heapMb, LAUNCH_ARGS, v8CapMb } from '../src/session.js';

test('heapMb defaults to 1536 and reads HEAP_MB live', () => {
  const old = process.env.HEAP_MB;
  try {
    delete process.env.HEAP_MB;
    assert.equal(heapMb(), 1536, 'no env: 1536 MB (media pages grow past the old 768 MB default)');
    for (const [env, want] of [['2048', 2048], ['1024', 1024], ['0', 0], ['-5', 1536], ['nonsense', 1536]]) {
      process.env.HEAP_MB = env;
      assert.equal(heapMb(), want, `HEAP_MB=${env}`);
    }
  } finally {
    if (old === undefined) delete process.env.HEAP_MB;
    else process.env.HEAP_MB = old;
  }
});

test('v8CapMb is 1.25x the budget (rounded), 0 when the budget is 0', () => {
  assert.equal(v8CapMb(1536), 1920);
  assert.equal(v8CapMb(1024), 1280);
  assert.equal(v8CapMb(0), 0);
});

test('LAUNCH_ARGS carries the V8 cap derived from HEAP_MB (module-load time), and no flag when disabled', () => {
  // This test file is imported with the env this process was started with; only assert the INVARIANT, not a value.
  const cap = v8CapMb(heapMb());
  const flags = LAUNCH_ARGS.filter((a) => a.startsWith('--js-flags='));
  if (cap > 0) {
    assert.equal(flags.length, 1);
    assert.equal(flags[0], `--js-flags=--max-old-space-size=${cap}`);
    assert.ok(cap > heapMb(), 'the V8 cap is ABOVE the watchdog budget: the graceful close wins the race');
  } else {
    assert.deepEqual(flags, [], 'HEAP_MB=0 removes the V8 cap as well');
  }
});
