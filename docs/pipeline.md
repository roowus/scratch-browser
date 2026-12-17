# The pipelined frame protocol (ring buffer, K = 3)

Why this exists: the project can draw a whole busy 80,000-run page in about 20 ms on a real GPU, so drawing is not what the user waits for.
What they wait for is the **pipeline**. With "one frame in flight" the server wrote a frame, waited for the project to draw it and for the
ack to come back through TurboWarp's upstream throttle (one write per ~50 ms, intermediate values dropped), and only then looked at the page
again. Every frame paid a full round trip; a big first paint split into several frames paid it several times.
The design is `docs/perf.md` section 3 ("protocol C"); the wire rules are in `docs/protocol.md` ("Ring buffer"). This file says what is
implemented, why it is lossless, how the server decides when to capture, and what it measured.

## The rules (all of them are enforced by `server/src/live.js` and `scratch/browser/main.gs`)

* Cloud variables: `f0 f1 f2 seq ev st` = 6 of the 10 Scratch allows. The project announces its ring size in the hello, `h,1,W,H,3`; no `K`
  means an old single-slot project (window 1, slot f0, behaviour unchanged).
* Frame `n` is written to slot `f<n mod 3>` with `seq = n` in ONE WebSocket frame, slot value first, `seq` last.
* At most **K-1 = 2** frames unacked: frame `m` is written only if `acked >= m - 2`. `acked` is the highest cumulative ack (`a,N`).
* The project processes **every** seq from `last+1` to the `seq` it sees, in order, reading slot `i mod 3`, and acks after each frame.
* A jump larger than 2 (the in-between slots are gone) makes it draw nothing, skip to `seq`, ack it and send `x,W,H,last`. The server answers with a
  full frame. `seq` going backwards means "the numbering restarted" (server restart or green flag): `last = 0`, no resync.
* Resize, restart, ack timeout, settle pass, wrong-size screenshot handling, event de-duplication: unchanged in meaning. A resize does not forget
  frames in flight (its full frame waits for room in the window, behind them). The ack timeout gives up on everything unacked at once, and
  any ack progress restarts its clock.

### Why it cannot lose a pixel

Frame `m` overwrites the slot of frame `m-3`. The server writes `m` only after `acked >= m-2`, so frames `<= m-2`, including `m-3`, are drawn. The
project reads slot `i mod 3` at the moment it draws frame `i`, and while it draws a batch `last+1 .. seq` (at most 2 frames) the server can at most write
frame `acked + 2`, whose slot belongs to a frame `<= last`: never to one of the batch. If something does break the rule (a lost write, a restarted
server) the project sees `jump > 2` and resyncs instead of drawing diffs it knows are incomplete. `server/test/live-ring.test.js` has a model of the
project's loop that follows exactly these rules, a test that the page ends up identical when the model is slow, and a negative control in which the
server is made to keep 4 frames unacked: the model then resyncs, so the checks can fail.

### Why capture is pipelined only while the window has room

A new screenshot may start while up to K-2 = 1 frame is in flight, never while the window is full:

* The diff is against `sent` (what the project will show once everything written has been drawn), so overlapping a capture with the frame in flight
  is safe, and a capture starts only when nothing is waiting in `queue` (so a slow project never gets a backlog, changes made meanwhile are folded
  into the next diff: coalescing).
* A capture finished while the window is full would have to sit in `queue` until an ack frees a slot, and would be drawn that much staler than a
  capture started at the ack. Measured (below): same frame rate, higher latency. So the server waits and captures at the ack. `new LiveSession(conn,
  { speculate: true })` turns the speculative capture on (it won the frame rate by 5 to 10% and lost 10 to 20% latency on a loaded box; kept as a switch).
* With a one-frame window (old project) the rule is exactly the old "capture after the ack".

`{ maxWindow: n }` caps the unacked frames whatever the project announces (`maxWindow: 1` = never pipeline, the project still uses its slots).

## State kept by the server (`LiveSession`)

`K` (from the hello), `seq` (last written), `acked`, `queue` (payloads not yet written), `sent`, `forceFull`, plus for the resync decision `fullQueued`
(payloads of a full capture still in `queue`) and `fullEndSeq` (seq of the last payload of the last full capture written). `inFlight` is now the getter
`seq - acked`. An `x,W,H,last` with an unchanged size is an echo if a full frame is still coming (`forceFull`, `fullQueued`) or was written after
`last` (`fullEndSeq > last`); otherwise the project consumed or skipped every full frame we have written and a new one is sent. (Before, a time rule
"a full frame was queued < 3 s ago" decided this, and could swallow the request for a full frame the project had skipped.)

## Measurements

`tools/e2e/pipeline-bench.mjs` runs the real `LiveSession` and the real project of one or more source trees in the real turbowarp.org player.
Only the browser page is synthetic (a picture with a fixed capture delay), so what it measures is the pipeline. "Before" is `git archive HEAD` of
the commit before this change. Software WebGL on 4 shared cores: the player's own loop runs at only ~20 Hz here, so the absolute numbers are
pessimistic; compare the ratios.

`node tools/e2e/pipeline-bench.mjs --roots /tmp/ring-before,. --scenarios stream,first` (synthetic page, real LiveSession, real project, real player).

**Stream of small diffs** (a striped box moves every 20 ms = 50 changes/s offered, ~20 rects per frame, 5 ms capture). "Visible" = a rAF probe in the
player page reads the stage canvas back and sees the change. Acked frames/s is what the project actually drew:

| run (box load) | before (1 frame in flight) | after (K=3, 2 in flight) |
|---|---|---|
| frames/s, three quiet-box runs | 19.4, 20.6, 21.2 | 28.8, 28.8 (final policy; 24 to 29 with the earlier speculative variant) |
| change -> visible, median | 63 to 77 ms | 73 ms |
| frames/s, box at load 12 | 8.5 | 13.7 |
| change -> visible, median, load 12 | 252 ms | 87 ms |
| upstream ack messages per frame | 1.0 | 0.6 |
| final stage vs server picture (mean abs err, the pen's own error) | 0.43 | 0.43 |

So: about **1.4x to 1.6x frames/s**, i.e. the 20 acks/s ceiling is gone (one ack message now covers 1.7 frames). Latency is not worse on a quiet box
and was much better on the loaded one (the old loop paid every stall of the ack round trip on every frame). The box's player loop runs at only ~20 Hz,
so the ring cannot show its whole ceiling (`20 x (K-1)` per ack message, up to the loop rate); on a real machine at 60 Hz it has more room.
With a slower capture the loop becomes capture-bound (final policy: 20.5 frames/s at 40 ms, 10.5 at 90 ms; the old tree was not measured at those
delays), and the ring then only buys what overlapping one capture with the ack buys: **the ring is a ceiling-raiser, fix capture time first** (as
docs/perf.md says).

**Speculative capture** (`speculate: true`, capture also while the window is full) measured 31.0 frames/s but 88 ms latency at 5 ms capture and
22.5 vs 20.5 frames/s at 40 ms: a few percent more frames, 10 to 20% more latency, so it is off.

**Big first paint** (160,000 runs, 4 payloads of ~1 MB, 5 ms capture, software GL): first send -> last ack 6.5 s before, 6.3 s after (one run each, load 12).
The server writes frames 1 and 2 at once (0 and 21 ms instead of 0 and 561 ms) and frame 3 after the first ack; the project's pen drawing (software
WebGL, ~25k strokes/s here) is the whole cost, so there is nothing to win on THIS box. The ack round trips that used to sit between the payloads
(about 0.5 s each under the user's 50 ms throttle plus the load) are now overlapped with drawing; on a GPU where a 1 MB payload draws in ~20 ms the saved
round trips are what is left. Not measured on a GPU here.


## Tests

* `server/test/live-ring.test.js` (12 tests): K-1 in-flight rule and slot rotation with a fake session, no frame lost with a slow project (model of
  `main.gs`: draws every 40 ms, acks 80 ms late, page changes every 7 ms), negative control (window K+1), resync on a jump > K-1 and the echo rule for
  `x,W,H,last`, old project without K, resize with frames in flight, ack timeout and ack progress, project restart (`seq = 0` first), K clamping.
* `server/test/live.test.js`, `live-latency.test.js`: unchanged and green with an old (K = 1) project; `events.test.js`: optional `K` / `last` arguments.
* `tools/e2e/e2e.test.mjs` (real player): the FakeServer in `tools/e2e/harness.mjs` is an independent ring encoder (K from the hello, window K-1,
  slot `n mod K`). New test: 60 small diffs written back to back (2 in flight) give a stage byte-identical to the same 60 frames sent one at a time,
  and no `x` event; the skipped-seq test now skips 3 (a jump of 2 is legal) and checks the `last` argument.
* `tools/live/latency-stress.mjs --latencies 80 --shot-delay 300`: **0/60 checks failed** on this code. The unmodified script reports 7/60 "last frame
  header != server scene" failures only because it looks for the frame header in the `f0` write, and 2 of 3 frames now go to `f1` / `f2`; with that one
  line changed to match `f\d` (run from a temporary copy, not committed) the result is 0/60. `tools/live/` was read-only for this change: please apply the
  one-line change (`n === '☁ f0'` -> `/^☁ f\d$/.test(n)` in `latency-stress.mjs`).
* `tools/live/fidelity.mjs` default and `--stress`: all steps mean error <= 1.02 (small mode, 2x upscale), `bad` 0.00% everywhere.

## Not done / risks

* The ring size is fixed at 3 in the project (`RING_K` in `main.gs`, `cloud f0..f2` in `stage.gs`); growing it needs a branch in `load_slot` and a
  `cloud f<n>;` (the server follows whatever the hello says, up to 7).
* A project restarted while 2 frames are in flight is not detected until they are acked or time out (as before with 1); the `h` retry every 3 s does
  not help because a repeated hello while frames are outstanding is ignored by design.
* An old (single slot) project against the new server works (K = 1); a new project against an old server does not: the old server rejects a 4-argument `h`.
  Deploy server and project together.
* A resync draws nothing: if the full frame that answers it is lost too, the project waits for the ack timeout / its own size self-heal (2 s).
