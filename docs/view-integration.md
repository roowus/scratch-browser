# View model, mouse input and loading signal in the server (protocol v1.2)

What `server/src/session.js`, `live.js` and `events.js` do for the v1.2 events. The contract is `docs/protocol.md`
("Mouse input", "View: resolution and zoom", "Status"); the maths and measurements are `docs/view-model.md` and `server/src/view.js`.
Tests: `server/test/session-view.test.js` (real Chromium), `server/test/live-view.test.js` (fake session), `events.test.js`.

## BrowserSession

### View (`setView`, `resize`)

* State: `#view` (newest requested `computeView` result), `#viewGen` (generation counter), `#base`, `#zoom`, `#screen`, `#viewApplied`.
  `start()` takes the identity's screen (`profile.screen`, or `window.screen` when stealth is off) and applies the first view (scene = base
  = window, zoom 1) through `#cdp`, so the override always carries `screenWidth/Height` and `window.screen` never becomes 800x600.
* `setView({W,H,base,zoom})`: clamps the scene (`clampSize`, 160x120..1920x1080), `computeView`, then **synchronously**: `#viewGen++`,
  `#latest = null` (cached screencast frame), `W/H` and `#view` updated (clicks and screenshots map with the newest request at once),
  a held mouse button is released. Then the coalescing apply loop (`#applyLoop`, the prototype's `_run`): `page.setViewportSize(layout)`,
  `Emulation.setDeviceMetricsOverride(view.override)` on the single `#cdp` session, wait (bounded, `viewSettleMs`, 2 s) until the page
  reports the new `innerWidth/innerHeight/devicePixelRatio` and has painted two frames, then screencast mode sync, poll re-arm and
  `markDirty`. A request arriving while the loop runs only replaces the target; every caller resolves when the loop has settled in the newest
  view. Omitted fields keep their value; `h` passes `base` and `zoom: 1`, `z` passes only `zoom`, `x` passes only the scene.
* `resize(W,H)` = `setView({W, H, base: {W,H}})` (a window resize: resolution 1, zoom kept). `#base` is whatever the last `base` was.
* `#cdpSession()` is the only way to get `#cdp`; a session that is (re)created gets the applied view again (a detach clears the override for
  everybody). A CDP error other than the 3 s timeout drops the session so the next use recreates it.
* **Screenshots always come out exactly scene W x H.** `#captureShot` waits for a running apply, takes `Page.captureScreenshot` on `#cdp`
  with `view.clip` when device size differs from the scene, checks the generation after the CDP reply AND after `decodePng`, and checks
  the decoded size; a stale or wrong-size result is thrown away and retaken (5 tries, then `StaleCapture`, which `LiveSession` retries).
  The fallback when the CDP reply is lost (3 s) is `page.screenshot({scale:'css'})` (sized by Playwright's own session = layout CSS px),
  cropped to the scene area and resampled with `sharp.resize(W,H,{fit:'fill',kernel:'nearest'})`. Test option `noCdpShot` forces it.
* **Screencast** only for the identity view (resolution 1, zoom 1, layout == scene): frames come out at layout CSS size, not device size
  (docs/view-model.md d). Any other view stops the screencast (`#stopScreencast`), drops frames, and the session polls
  (`#armPoll` is re-evaluated: `needed = pollMs > 0 && !#scMode()`) and uses `captureScreenshot`; going back to identity starts the screencast
  again. `screenshot()` waits for a pending apply first, so a screencast frame is never mixed with another view. The watchdog is idle outside
  the identity view. Not adopted: `maxWidth/maxHeight` = scene, because exactness of the pixels was not verified (zoom > 1 would gain no
  detail either); the polling fallback is simple and safe.

### Mouse

`mouseDown(x,y)`, `mouseMove(x,y)`, `mouseUp(x,y)` (scene px, mapped with `sceneToCss`; all async, so errors reject), serialised on an
internal chain; `click(x,y)` = down + up (legacy `c`); `scroll` converts with `scrollSceneToCss`.

* A move to the CSS point the pointer is already at is skipped (the press carries its position); with a button down a move of d scene px
  is interpolated with `steps = clamp(ceil(d/16), 1, 30)`.
* clickCount: a down within 400 ms and 4 scene px of the previous down is the next count (max 3); `up` repeats the count.
* A `d` while a button is held releases first. A button held `mouseHoldMs` (5 s) without any `d/m/u` is released (each `m` restarts the
  clock). Release also happens on `setView` (resize/zoom), on every navigation (`#navigation`, i.e. navigate/back/forward/reload) and `close()`
  (timer cleared, flag dropped, the context is going away anyway). A `u` without a button down is only a move.
* Every mouse event marks the page dirty (the `click()` pair marks once, after the up, so a burst of clicks still debounces to few events).

### Loading signal

`status()` is `loading <url>` or `loading <pct>% <url>` (no trailing dots) while `#loading` is set, otherwise `<title> - <url>` as before.
`#loading` starts with `session.navigate()` and also with any main-frame navigation REQUEST (a clicked link, `location.href`), and ends at
`domcontentloaded`, at the end of `#navigation`, or after `navigationTimeoutMs + 2 s` (safety, e.g. HTTP 204). The percentage is
finished/total Playwright `request/requestfinished/requestfailed` events since the navigation began, in steps of 5, monotonic, capped at
90 (no CDP Network domain, no extra detectable surface); it is absent (indeterminate) until the first step. It is bounded to <= 18 extra status
messages per navigation.

## LiveSession

* State: `base` (the W,H of the last non-ignored `h`), `zoom` (percent, 100), `viewKey`, `viewGen`, `mouseQueue`.
* `h`: base = (W,H), zoom 100, then the usual hello path (`session.start` or `setView` when the view differs, even at the same size: a project
  restarted while zoomed). `x,W,H[,last]`: scene size; the base and zoom are kept; an unchanged size goes through the unchanged echo
  logic (`last`, `fullQueued`, `forceFull`). `z,P`: ignored when P equals the current zoom, else `setView` at the same scene size. Both `x` and
  `z` run on `resizeChain` (never behind a navigation) and finish like the old resize path: queue dropped, settle cleared, `forceFull`,
  `needCapture`, `#captureSoon(150/600)`; frames in flight are NOT forgotten.
* **Zoom keeps the scene size, so the size check cannot catch a stale capture.** `viewGen` is bumped before and after every view change (also
  `start`); `#capture` remembers it and DISCARDS a screenshot taken across a change (the capture is repeated at once). The size check,
  the 80 ms retry, the nudge (`setView` again at the 4th/20th mismatch) and the capture timeout are unchanged. A session object without
  `setView` (old fakes) is driven with `resize(W,H)`.
* `d`, `m`, `u` go to their own ordered queue (never behind a navigation or the resize chain). Entries run one after another; a pending
  `m` is replaced by a newer `m` (only the newest position matters, and a backlog behind a slow page action would otherwise replay old moves).
  `c`, `s`, `k`, `t`, `n`, `b`, `f`, `r` stay on the main chain.
* `events.js`: `z` = `INT 25..500`.

## Popups, idle, keep-alive hello (added later)

* **Popups** (`#onPopup`, from `context.on('page')`): the popup's URL is taken (`p.url()` or its first navigation request), the popup is closed
  and the MAIN page `navigate()`s there (policy, status and loading as usual), so `target=_blank` links and `window.open` work. Guards: only
  within `popupGestureMs` (5 s) of an input gesture (button press/release, key, typed text; navigating by itself is not one, so a page cannot steer the
  session from its own timers), one popup at a time, a 1 s cool-down after each (a storm: the first wins, the rest are closed), none while a
  navigation is in flight (the navigation wins, the popup is closed), only `http(s)` targets.
* **Idle**: the idle timer is reset by user actions only (`#ready(true)`: navigation, mouse, keys, scroll, view change). Captures
  (`screenshot()`, `#captureShot`) use `#ready(false)`: before, every capture reset it, so an unattended page that keeps changing (animation,
  `pollAlways`, screencast frames) never idled out. A session that closes for idle or lifetime closes its `LiveSession` and with it the cloud
  connection (`conn.close()`), so `index.js` releases its slot on the connection's `close` event (test: connect, hello, go silent -> the
  connection closes by itself). With a half-open client the websocket close handshake needs cloud.js liveness (ws ping) to finish.
* **Keep-alive `h`** (`#hello`): same size (the hello's size equals the current scene or the base) on a started session is ignored
  (no repaint of a static page, no view change, no renumbering), whether frames are in flight or not. Work is done only for (1) a fresh
  session (not started: start, full frame, seq from 1), (2) a project restart, detected by the event-id regression already in
  `#onEvents` and passed to `#hello` as a flag (reset seq, `seq 0` announcement for rings, full frame; also when a frame is in flight), and
  (3) a different size. A browser session that died while the connection is alive (reason other than idle timeout / max lifetime /
  connection closed: page crash, browser disconnected, memory limit) no longer closes the connection: `#sessionGone` resets the numbering and
  the next keep-alive `h` creates a fresh session and a full frame (the project is told `browser session ended; reconnecting...`).

## Tests (new)

* `session-view.test.js` (runs in both capture modes): Small keeps `innerWidth` 960 with a 480x336 shot and an identity screen; zoom
  50/150/200 gives `innerWidth = ceil(960/Z)` and a 960x672 shot whose 100x50 CSS marker measures 100d x 50d; every scene x zoom combination
  (incl. 481x337, 333x211) is exactly the scene; clicks land on the visible element of a 2400-cell colour grid at 4 scenes x 6 zooms (> 200
  verified clicks); scroll distance; 40 un-awaited toggles with interleaved screenshots; the `page.screenshot` fallback; screencast/polling
  switching; hover (`:hover` + `mouseenter`), drag with interpolation, double click, `d` while down, stuck button, release on view change /
  navigation / close, ordering; loading status (monotonic percent, capped at 90, ends) including a link click.
* `live-view.test.js`: `z`, `x` with base/zoom, `h` resetting zoom, the same-size stale capture across a zoom change (verified to fail with
  the generation check removed), stale old-size shots, 40 quick toggles ending in the right view, d/m/u order, no waiting behind a navigation,
  move coalescing, echo suppression.

## Notes and risks

* Detaching `#cdp` clears the override; only `#dropCdp` does it and the next `#cdpSession()` re-applies the applied view.
* While the view is not identity in screencast mode the CPU cost is that of polling + `captureScreenshot`, not of the screencast.
* A drag lost because of a resize/zoom is released, not resumed.
* Smooth scroll animations only advance with compositor frames; headless idle pages therefore reach the final scroll offset once a frame is
  produced (the next capture does that).
