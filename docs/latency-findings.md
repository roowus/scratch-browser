# Latency investigation: "Full leaves the zoomed-in Small picture"

Independent investigation, done without relying on the earlier conclusions. Everything here was run with the real stack
(real `LiveSession`, headless Chromium, the real `scratch/browser` project in the real turbowarp.org player) and a delay
proxy between player and cloud server.

## Tools

* `tools/live/delayproxy.mjs`: TCP proxy, both directions, base latency +/- jitter, occasional stalls (head-of-line
  blocking, no reordering), optional bandwidth limit. `startDelayProxy({targetPort, latencyMs, jitterMs, stallMs, stallEveryMs, downKBps})`
  or CLI (`--target <port> --latency 80 --jitter 40 --stall 300 --stall-every 4000 --down-kbps 150`).
* `tools/live/latency-stress.mjs`: runs scenarios (single clicks, double, triple, bursts of random gaps, toggle while a big page
  is still drawing, toggle right after navigating, slow page whose image arrives late, click+navigate mixes) on the local
  fixture pages (static, `slow`, `anim` = something changes 20x per second) and on news.ycombinator.com, at several
  latencies. After every scenario it waits for quiet and checks
  1. stage pixels vs what the server believes it sent (2x NN upscale in small mode),
  2. scene size the PROJECT asked for (read from the Small/Full button label it drew, compared to templates learnt at
     start-up) vs the size the server renders vs the last frame header,
  3. ground truth: a fresh screenshot of the page vs what the server believes it sent (catches a server that settled on
     a stale capture),
  4. liveness (nothing in flight / queued).
  A failure prints and saves a timeline (clicks, upstream events with ids, frame headers `seq WxH flags`, server log lines,
  screenshot watchdog) plus stage-vs-belief images in `--out`.
  Options that matter: `--latencies 0,80,200`, `--shot-delay 300` (see below), `--down-kbps`, `--server-src` and
  `--project-dir` (run another checkout, e.g. `git archive bb52948 server/src scratch/browser`, as a control).

## Result 1: the reported bug IS reproducible, and it is not about network latency

Control: the server and project from `bb52948` (before the "never trust a wrong-size screenshot" fix).

| server | screenshot delay | latency 0 / 80 / 200 ms | result |
|---|---|---|---|
| bb52948 (pre-fix) | none (this machine) | 80 ms: 0/24 | cannot reproduce: same as the earlier tests |
| bb52948 (pre-fix) | +150..450 ms between taking and receiving a screenshot (`--shot-delay 300`) | 2/24, 2/24, 3/24 (7/72 = 9.7%) | `SCENE SIZE: project asked for full but server renders 480x336` |
| current (cbd8bcf+) | same | 0/34, 0/34, 0/34 (0/102) | fixed |

All 7 failures are double clicks, triple clicks or random bursts, never a single click. Latency made no difference
(8% at 0 ms). What matters is how long one capture is in flight: on a loaded or slow server host (PNG encode + sharp decode of
960x672, a shared VPS) a capture takes a few hundred ms, and the second click of a Small->Full double click lands inside it.
With 0 ms of extra delay the window is ~30 ms wide and the old tests never hit it. That is why local tests passed.

Timeline of a failure (pre-fix, lat 80), `x,480` then `x,960` 190 ms apart:

```
52.37 click TOGGLE (Small)         52.57 click TOGGLE (Full)
52.49 ev #43 x,480,336
52.51 capture: full  -> frame seq=36 960x672 flags=1   <- screenshot was taken BEFORE the resize (960 wide), adopted: W := 960
52.64 ev #44 x,960,672                                 <- treated as an echo ("W == this.W and a full frame was just queued"): IGNORED
53.17 capture: full  -> frame seq=37 480x336 flags=1   <- the viewport is still 480: this screenshot is adopted too: W := 480
```
The project asked for Full, the viewport and the server stay in Small mode for good, frames carry W=480, the project draws them
at k=2: "zoomed in, only a corner of the page", while its button says "Small" (= it believes it is in Full mode).
Root cause = three things together in the old `#capture` / `x` handler (all in `server/src/live.js`):
1. a capture whose screenshot size disagreed with `this.W` made the SCREENSHOT the truth (`this.W = shot.W`),
2. the `x` echo-suppression (`W === this.W && (forceFull || < 3 s since the last full frame)`) then swallowed the real
   second request because step 1 had made `this.W` equal to it,
3. nothing re-checked the viewport (a resize changes no DOM, so no `dirty`).
cbd8bcf removes 1 (discard + recapture) which also makes 2 and 3 unreachable (viewport == `this.W` is now an invariant outside of
`#resize`). I confirmed the fix against the same stress (0/102).

Deterministic regression test: `server/test/live-latency.test.js`, "Small then Full again while a slow capture of the old
picture is in flight". It fails on bb52948 (`sizes = 64,64,32`, the last frame is Small although Full was asked last) and passes on
the current tree.

## Result 2 (new): a lost CDP screenshot reply freezes the session for good

Found by accident (the stress hung for 60+ s with no capture at all after a navigation) and isolated with a plain
`BrowserSession`: a `Page.captureScreenshot` issued while the page reloads or navigates to the same URL can lose its reply,
the CDP promise never settles. 4 of 20 `reload()`+screenshot pairs hang. A later screenshot works again, only that one call is lost.
`LiveSession.#capture` awaits it forever (`capturing` stays true), so nothing is ever captured again: later clicks, scrolls and
Small/Full toggles change the label but never the picture. The project keeps showing whatever it had, which from the user's chair
looks the same as "the Small picture is still shown after Full". Trigger in normal use: Reload button / re-entering the same URL
while the page is changing (any animated page). I also saw one unexplained permanent stall in ~430 checks of the stress itself
(lat 80, after `nav anim`, before screenshot tracing was added); it has the same signature.

Patch 1 (`server/src/session.js`): time out the CDP call after 3 s and fall back to the existing `page.screenshot` path.
Patch 2 (`server/src/live.js`): `captureTimeoutMs` (default 8 s) around `session.screenshot()` and a retry after a failed
capture (nothing else asks again: no DOM changed). Tests: `server/test/live-latency.test.js` (fake session, "a screenshot whose
reply is lost ...") and `server/test/session-capture-hang.test.js` (real Chromium). Both fail on the current tree and pass with the
patches (verified on a copy; the tree itself is untouched).

```diff
--- a/server/src/session.js
+++ b/server/src/session.js
@@ -845,12 +845,18 @@
     try {
       // CDP PNG with optimizeForSpeed: pixel-identical to page.screenshot but 1.2x to 2.1x faster (docs/perf.md section 2)
       this.#cdp ??= await this.#context.newCDPSession(page);
-      const shot = await this.#cdp.send('Page.captureScreenshot', {
-        format: 'png',
-        optimizeForSpeed: true,
-        fromSurface: true,
-        captureBeyondViewport: false,
-      });
+      // A screenshot requested while the page reloads / navigates to the same URL can lose its reply: the CDP promise then NEVER
+      // settles. Give up after 3 s and use Playwright's own path.
+      let timer;
+      const shot = await Promise.race([
+        this.#cdp.send('Page.captureScreenshot', {
+          format: 'png',
+          optimizeForSpeed: true,
+          fromSurface: true,
+          captureBeyondViewport: false,
+        }),
+        new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('CDP screenshot timed out')), 3000))),
+      ]).finally(() => clearTimeout(timer));
       png = Buffer.from(shot.data, 'base64');
     } catch {
       png = await page.screenshot({ type: 'png', timeout: 5000, animations: 'allow', caret: 'hide' });
```
```diff
--- a/server/src/live.js
+++ b/server/src/live.js
@@ constructor
     this.ackTimeoutMs = opts.ackTimeoutMs ?? 30_000;
+    this.captureTimeoutMs = opts.captureTimeoutMs ?? 8_000; // a lost CDP reply must not freeze the session
+    this.captureFailures = 0;
@@ async #capture()
-      const shot = await this.session.screenshot();
+      let timer;
+      const shot = await Promise.race([
+        this.session.screenshot(),
+        new Promise((_, rej) => (timer = setTimeout(() => rej(new Error(`screenshot timed out after ${this.captureTimeoutMs} ms`)), this.captureTimeoutMs))),
+      ]).finally(() => clearTimeout(timer));
+      this.captureFailures = 0;
       this.stats.captures++;
@@ catch (e) in #capture
       this.log('capture failed', e?.message);
+      // Nothing else would ask again (a lost screenshot changes no DOM): retry, with a back-off so a dead page cannot spin.
+      if (++this.captureFailures <= 20) this.#captureSoon(Math.min(2000, 100 * this.captureFailures));
```

## Result 3: the current server under latency

Current tree (cbd8bcf+), same stress, no pre-fix code:

| run | latencies | extra | checks | failures |
|---|---|---|---|---|
| all scenarios, fixture + anim | 0 / 80 / 200 ms (+/-50%, 300 ms stall every ~4 s) | none | 40 / 50 / 40 | 3 (one stalled capture, Result 2) |
| nav-heavy scenarios | 80 | none | 44 | 0 |
| all scenarios, fixture + anim | 80 / 200 | none | 40 / 40 | 0 |
| single, double, triple, random | 0 / 80 | `--shot-delay 300` | 66 | 0 |
| all scenarios, fixture + anim | 0 / 80 / 200 | `--shot-delay 300`, ground-truth check | 34 / 34 / 34 | 0 |
| single, double, triple, random, hn + fixture | 80 | server->player 150 KiB/s | 24 | 0 |

The server logged 37 discarded wrong-size screenshots in the 0 ms `--shot-delay 300` run alone, i.e. the window was hit
constantly and handled. Together ~370 checks, 0 wrong-size results, 0 size disagreements between project and server, 0
stale-belief hits (fresh screenshot vs what was sent).

## What I could NOT reproduce, ranked

If the user still sees it after deploying cbd8bcf (check that the server process was restarted: the fix is server-side; a rebuilt/re-uploaded
.sb3 is only needed for the project's own self-heal):

1. The server is still the old code (very likely the same symptom as above; the log of a fixed server prints
   `screenshot is WxH, expected WxH` on every discarded capture).
2. Frozen capture (Result 2): picture stops changing completely, label flips. Discriminator: does the status text keep
   updating while the picture is frozen? Does it come back by itself (it does not without the patch) or on reload/navigation?
3. Slow link: a 1 MB frame takes ~1 s at 1 MB/s, 10 s at 100 KB/s; the project shows the old picture until the new full frame
   has arrived and `ackTimeoutMs` (30 s) fires below ~35 KB/s and starts a storm of full frames. Discriminator: time from click to
   change, and server log `no ack for frame N`.
4. A capture of the right size but the wrong content right after a resize (half-reflowed page). Probe with a plain
   `BrowserSession` shows 0/60 on an idle page; the stress ground-truth check saw 0 under load. Not excluded on a slow host.
5. Project side: the `click` handler runs on the next frame and reads `mouse_x()` then; while a long `draw_frame` is
   running the toggle may read a moved mouse and miss the button (looks like "Full did nothing").
Information that would discriminate: the server log lines around a failure (`VERBOSE`/`log` output of LiveSession), what the
button label says when it happens, whether the picture is Small content at k=2 or frozen content, whether it recovers after
N seconds or after another click, and the size of a typical full frame on their pages (`digits` in the frame log).

## Smaller observations

* After 60 consecutive wrong-size screenshots (`#captureSoon(80)` x 60, about 5 s) the retries stop and nothing triggers another
  capture: on a very slow host the picture can stay stale. Keep retrying every 500 ms-1 s instead of giving up.
* `x` events wait in the serial event chain behind a navigation (up to 15 s); the toggle has no effect until then.
