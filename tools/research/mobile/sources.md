# Mobile research: primary sources collected 2026-12-16

Raw evidence backing docs/research-mobile.md. Nothing here is edited product code.

## 1. Touch = mouse, in TurboWarp's own stage container

Source: https://github.com/TurboWarp/scratch-gui (develop, commit 4dfc882),
`src/containers/stage.jsx` (same file/behaviour as LLK scratch-gui; LLK removed the tw:
markers only). Verbatim excerpts:

```js
attachMouseEvents (canvas) {
    document.addEventListener('mousemove', this.onMouseMove);
    document.addEventListener('mouseup', this.onMouseUp);
    document.addEventListener('touchmove', this.onMouseMove);
    document.addEventListener('touchend', this.onMouseUp);
    canvas.addEventListener('mousedown', this.onMouseDown);
    canvas.addEventListener('touchstart', this.onMouseDown);
    ...
}

onMouseDown (e) {
    ...
    const isTouchEvent = window.TouchEvent && e instanceof TouchEvent;
    if (e.button === 0 || isTouchEvent) { this.setState({ mouseDown: true, ... }); }
    const data = { isDown: true, button: e.button, x: ..., y: ..., canvasWidth, canvasHeight };
    this.props.vm.postIOData('mouse', data);
    if (isTouchEvent && e.preventDefault) {
        e.preventDefault();
        // But we do want any active input to be blurred
        if (document.activeElement && document.activeElement.blur) {
            document.activeElement.blur();
        }
    }
}
```

`onMouseMove` always ends with `this.props.vm.postIOData('mouse', coordinates)` — so while a
touch is down, `mouse x` / `mouse y` keep following the finger (dragging works); `onMouseUp`
posts `isDown: false` on `touchend`. The VM (`scratch-vm/src/io/mouse.js`) stores these in the
mouse io device, which is exactly what `mouse_down?` / `mouse x` / `mouse y` reporters read.
=> our `mouse_poll` loop works unchanged on touch.

Multi-touch: `src/lib/touch-utils.js`:

```js
const getEventXY = e => {
    if (e.touches && e.touches[0]) {
        return {x: e.touches[0].clientX, y: e.touches[0].clientY};
    } else if (e.changedTouches && e.changedTouches[0]) {
        return {x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY};
    }
    ...
};
```

Only the FIRST touch is ever read (`touches[0]` for move, `changedTouches[0]` for end, so
lifting finger 1 sends mouse-up even if finger 2 is still down). Two-finger gestures cannot be
seen from inside a project through the standard blocks.

`onWheel` posts `mouseWheel` — no touch event maps to it: there is NO wheel on touch, so touch
drag is a mouse drag, never a scroll.

## 2. ask / keyboard on mobile

- TurboWarp/scratch-render PR #76 (merged 2023-04-17, release v35): "Add answer element
  directly to the canvas to focus it on mobile" — the question box is moved into the canvas on
  mobile so the browser will focus it; a second hidden input (`question-element-2`) exists
  because Safari requires the element to be visible when focused.
  https://github.com/TurboWarp/scratch-render/pull/76
- TurboWarp/scratch-gui issue #5282 (open, Nov 2024): "The question box on mobile doesn't pop
  up the keyboard" — iOS Safari: works after tapping the answer box (sometimes twice);
  iOS Chrome: keyboard never opens; iOS Firefox: works.
  https://github.com/TurboWarp/scratch-gui/issues/5282
- scratch-vm issue #214 (closed 2024): the original iPad-Safari report.
  https://github.com/TurboWarp/scratch-vm/issues/214
- Old LLK claim that touch is broken (LLK/scratch-gui#2425, 2017) predates touch support in
  scratch-gui and does NOT describe current TurboWarp. Same for the 2017 forum threads
  (scratch.mit.edu/discuss/topic/732038/).

## 3. Cloud connection lifecycle

- TurboWarp provider `src/lib/cloud-provider.js` (commit 4dfc882): `onclose` ->
  `this.setTimeout(this.openConnection.bind(this), randomizedTimeout)` — auto-reconnect with
  randomized backoff; no reconnect on close codes 4002 (username), 4003 (overloaded),
  4004 (project unavailable). Nothing reacts to `visibilitychange`; reconnect relies on the
  close event firing.
  ```js
  const anonymizeUsername = username => {
      if (/^player\d{2,7}$/i.test(username)) { return 'player******'; }
      ...
  ```
- TurboWarp/cloud-server `src/config.js`:
  `anonymizeGeneratedUsernames: true, // anonymize generated usernames like "player123456"`
  — so a non-logged-in browser gets a random `playerNNNNNN` username per page load. Our
  project never uses the username block; the server keys sessions per connection.
- TurboWarp/cloud-server `src/server.js`: `maxPayload: 1024 * 1024` per WebSocket message —
  consistent with our 1,000,000-digit payload. docs.turbowarp.org/cloud-variables mentions a
  100000-character variable limit which I could not find in the client or server source;
  worth one test against the real clouddata.turbowarp.org before relying on 1M-digit
  payloads there (affects desktop equally, not mobile-specific).
- iOS backgrounding: Safari pauses the page after ~5 s in the background and drops active
  WebSockets (Apple's own guidance: "the browser will pause the page and drop all active
  connections, including WebSockets"; reconnect on `visibilitychange`). References:
  https://stackoverflow.com/questions/56579660 ,
  https://stackoverflow.com/questions/14273279 ,
  https://malcolmrowe.com/cross-browser-testing-websockets ,
  https://blog.keraslabs.dev/javascript/visibilitychange-event
- Our session/lifecycle code: `server/src/live.js` `#hello` (the browser session is created
  by the FIRST `h` on a connection; there is none until it arrives) and the project's
  hello-retry loop in `scratch/browser/main.gs` (re-sends `h` every ~3 s only until
  `got_frame = 1`).

## 4. Fullscreen

iPhone Safari does not implement `Element.requestFullscreen` (only `<video>`); Android
Chrome does. The scratch-gui fullscreen button is therefore a no-op on iPhones. Workaround:
TurboWarp Packager "add to home screen" web app. (Long-standing; e.g. LLK/scratch-gui
fullscreen-on-iOS reports.)

## 5. What I did NOT verify on real hardware

No phone was available. Everything above is either read from source or quoted from issues.
The two claims that deserve a real-device check before we rely on them:
1. `player/bench.html` stroke rate on a mid-range phone (my 0.3-3M strokes/s is an estimate).
2. That TurboWarp's reconnect actually fires promptly after iOS foregrounding (it relies on
   the close event; a zombie socket could delay it — the keep-alive hello fixes us either way).
