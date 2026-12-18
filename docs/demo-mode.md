# Demo mode: a canned tour for scratch.mit.edu

On scratch.mit.edu the project can NEVER reach a companion server: Scratch's cloud variables are 256-digit numeric
values on Scratch's own servers (no text, no arbitrary sockets), so browsing is impossible there. Instead of the old
"open this project in TurboWarp" fallback screen, the project plays a self-contained DEMO TOUR: a few pre-baked
frames that look like a tiny web browser session, ending with the call to action (the real browser needs TurboWarp +
a companion server, and the link text lives in the `tw_link` variable).

In TurboWarp (`$tw_is_turbowarp` true) everything demo is INERT: the tour is only entered when `tw_ok == 0`, the
"waiting for the browser server" fallback is unchanged, and no demo code touches the cloud variables.

## What the tour shows

Four hand-drawn SYNTHETIC pages of 240x168 scene px (k = 4 on the 960x720 stage: the scene maps 1:4 onto the page
area, 240 x (672/4 = 168)). No real brands, no logos, no screenshots: generic shapes and a chunky 3x5 pixel font,
clearly a mock-up.

| frame | fake URL (shown in the URL field) | content |
|---|---|---|
| 1 | `demo:start` | title page: nav bar, hero "DEMO BROWSER", a START button |
| 2 | `demo:search` | a search page: generic logo, query field, GO button |
| 3 | `demo:results` | a results page: four results (green URL, blue title, grey snippet bars) |
| 4 | `demo:article` | an article page: heading, text bars, a picture placeholder |

The frames ride the REAL wire format (docs/protocol.md "Frame payload"): each one is a full frame (`flags` bit0
set) encoded offline by `tools/demo/gen.mjs` with the production pipeline — `server/src/diff.js` `fullFrameRuns` +
`server/src/codec.js` `encodeFrames` — so `draw_frame` (the same proc that renders live frames) decodes and draws
them unchanged. The demo is therefore also a decoder conformance test, and the e2e screenshot of the tour is a
pixel check of the whole decode path.

Playback: on green flag with `tw_ok == 0`, `demo_run` replaces the main loop (it never returns). Each frame: set
`demo_st`, point `fdata` at the payload, `draw_frame` (its clear flag does erase-all + chrome), then `demo_field`
repaints the URL field with the fake URL — the demo never writes the cloud variable `st`. Space or a click advances
(the click hat and `on_key` set `demo_go` while `demo == 1`); after the last frame a code-drawn end card appears
("This was a recording." + "Open it in TurboWarp:" + `tw_link`) and the tour loops.

## The test seam

The e2e runs IN TurboWarp, where the tour never plays on its own. The project exposes exactly one seam: a `"demo"`
BROADCAST whose handler starts the tour when `tw_ok == 1`. Nothing in the project ever broadcasts it; the e2e
(`tools/e2e/e2e.test.mjs`, describe "demo mode forced in TurboWarp") fires it with
`window.vm.runtime.startHats('event_whenbroadcastreceived', { BROADCAST_OPTION: 'demo' })` on the player page
(the TurboWarp player exposes `window.vm`; note the match is on the hat FIELD `BROADCAST_OPTION`, not `NAME`).
The seam's thread runs alongside the main loop, so `demo_run` sets `fallback = 1` to keep the loop's drawing off
the screen. A green-flag restart does not kill the seam's thread — only ever relevant in tests.

## Regenerating the frames

    node tools/demo/gen.mjs        # rewrites scratch/browser/lib/demo-frames.gs (committed)

`demo-frames.gs` is a HEADER (`%include lib/demo-frames` in main.gs): a root-level .gs file would be compiled as a
sprite of its own. The scenes live in `tools/demo/gen.mjs` (`buildScenes`, plain fillRect + pixel font helpers);
edit them there and re-run. `tools/demo/demo.test.mjs` fails with a clear message when the committed file is stale.

## Size budget

The sb3 must stay uploadable to Scratch (< 5 MB). Measured: the 4 frames are 72,806 digits total (17k + 14k + 26k +
16k), the committed list file is ~73 kB, and the built browser.sb3 is ~99 kB total (was ~82 kB without the demo).
Budget checked by `tools/demo/demo.test.mjs`: all frames together < 400k digits, built sb3 < 5 MB.

## Tests

- `node --test tools/demo/demo.test.mjs` (offline, no browser): the committed file matches the generator; every
  frame parses with the reference decoder (`server/src/refdecode.js`) at 240x168 with the clear flag; every scene
  rasterises back pixel-exact through encode -> decode; ink coverage is page-like (not blank, not noise); the
  payload and sb3 size budgets hold.
- `tools/e2e/e2e.test.mjs` describe "demo mode forced in TurboWarp": in the REAL player (dead cloud port, like
  scratch.mit.edu is dead for the browser), the seam starts the tour; screenshots land in `/tmp/e2e-out/demo-*.png`
  (`demo-frame1..4.png`, `demo-cta.png`, `demo-restarted.png`). Asserts each frame has page ink, the field shows
  the fake URL, every advance changes the picture, the CTA screen appears at the end, and a click restarts the tour.
- The TurboWarp path is covered by the standing 45-test e2e suite: no test touches the demo lists, and `demo` stays
  0 there.
