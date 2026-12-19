# Copy: the selection and the URL (design + prototype)

The user drag-selects text on the remote page (mouse `d`/`m`/`u` already work) and wants it — and the
page URL — in THEIR clipboard. This file is the design; the runnable parts live in
[`tools/clip/`](../tools/clip/) (a pure reference of the server side, a test, a browser probe) and
[`scratch/clip/clipboard-extension.js`](../scratch/clip/clipboard-extension.js) (the unsandboxed
extension prototype). **Nothing here edits the files another agent owns**
(`server/src/{session,live,events}.js`, `scratch/browser/*`, `tools/e2e/*`, `docs/protocol.md`); the
rows below are proposed for `docs/protocol.md` and the project patch is written for that agent to apply.

## 0. The honest UX: what actually works, and where

The user's OS clipboard can only be written from THEIR browser. The project is pen on a canvas, so the
only "real" HTML the user can interact with is TurboWarp's ask box — and it turns out to be a dead end.
Three source-verified facts decide this:

1. **The ask box cannot be pre-filled.** `scratch-gui`'s `Question` container
   (`src/containers/question.jsx`) is a *controlled* input whose state starts at `''`, and the VM
   (`scratch-vm` `scratch3_sensing.js`) sets `_answer` ONLY from the `ANSWER` runtime event — there is no
   block, opcode or event that writes the input's value. So the project cannot put text where the user's
   Ctrl+C would find it.
2. **The ask box's question LABEL cannot be selected either.** `<Question>` renders inside
   `.stage-canvas-wrapper` (`src/components/stage-wrapper/stage-wrapper.jsx` →
   `stage-wrapper.css`), which sets `user-select: none`. The label inherits it (no override in
   `question.css`). A "put the text in the question, select it" trick therefore fails.
3. **The stage is pen** — not selectable text.

So the ranked, honest options are:

| # | Where it works | Mechanism | Verdict |
|---|---|---|---|
| **A** | Packaged player, TurboWarp Desktop | **The unsandboxed extension** writes `navigator.clipboard.writeText(☁ cp)` on change (or on its DOM button) | **The real one-click copy. Recommended.** |
| **B** | turbowarp.org / Desktop with no extension | Show `☁ cp` in a **shown Scratch LIST monitor**; its rows are `user-select: text` (`monitor.css` `.value-inner`), so the user drag-selects the item and Ctrl+C | **Best non-extension fallback** — works, a bit clumsy. |
| **C** | any | Draw the text in the project's own overlay / status field | **Read-and-retype only** (pen is not selectable). Last resort. |
| ~~D~~ | — | Ask box pre-filled with the text | **Impossible** (facts 1–2). Rejected. |

`scratch.mit.edu` is moot: the project needs TurboWarp cloud variables, so on scratch.mit.edu it already
shows the "open in TurboWarp" screen and never connects — the extension being absent there is not a new
regression.

## 1. Protocol (proposed rows for `docs/protocol.md`)

### New upstream event: `y,<what>`

| type | args | meaning |
|---|---|---|
| `y` | `what` | COPY request. `what` = `1` selection, `2` URL, `3` selection-else-URL. The server reads the remote page (`getSelection().toString()` / `page.url()`) and publishes the result in `☁ cp`. A page READ, not a capture. |

Add to `EVENT_TYPES` in `server/src/events.js`:

```js
y: [{ name: 'what', kind: INT, min: 1, max: 3 }],
```

`what = 3` is "the selection if it has any non-space character, else the URL" — the one-Copy-button
default (see §2). Unknown `what` values are rejected like any other malformed event.

**Rate limiting:** none needed beyond what exists. It is a `page.evaluate` of a string and a
`page.url()` — no screenshot, no navigation — so it is far cheaper than a frame. The `☁ ev` list already
coalesces (TurboWarp keeps only the newest write) and `EventDeduper` drops repeats. A cheap belt-and-braces
guard is fine: if a `y` arrives within ~100 ms of the previous one, drop it (the project only sends on a
button click, so this should never fire).

### New downstream cloud variable: `☁ cp`

| Variable | Direction | Content |
|---|---|---|
| `☁ cp` | server -> project | the copied text (the selection or the URL), RAW (not base64). Display only; the project never sends it back. |

Add `cloud cp;` to `stage.gs` (this is the 8th cloud variable; Scratch allows 10, so the frame ring can
still grow). Read it somewhere in `main.gs` or goboscript deletes it (the same trap as the frame slots).

**RAW, not base64.** `☁ cp` is a standalone cloud variable, not an entry in the `☁ ev` rolling list, so
the event separator `¦` (U+00A6) never appears in it; and `CloudConnection.send` frames the value through
`JSON.stringify`, which escapes newlines and control characters so they survive to the project intact.
Raw text stays readable in the Scratch variable monitor (a real debugging win) and is what the fallbacks
in §0-B need to show a human. Base64 would only help if the transport mangled bytes — it does not.
`tools/clip/cp-encode.mjs` normalises defensively anyway: CRLF/CR → LF, `¦` → space, C0 controls and DEL
(except LF/TAB) → space, trailing whitespace trimmed.

**Size cap.** The selection can be megabytes; the project has to draw/ask with the value. Cap at
`COPY_MAX = 8000` characters (constant in `cp-encode.mjs`). The server does not annotate the truncation —
**the project detects it**: it compares `length(cp)` against its own `COPY_MAX` and, when equal, shows a
`(truncated)` note next to the text. This keeps the copied bytes clean.

Server wiring (the owning agent): in the `y` case of `LiveSession`'s event switch, call
`encodeClipboard({ what, selection: await page.evaluate(() => window.getSelection().toString()), url: page.url() })`
and `conn.send([['☁ cp', result.text]])`. **Never log `result.text`** (§4).

## 2. Project UX (exact changes for the owning agent)

**One button, not a menu.** A "Copy" bar button that sends `y,3` (selection-else-URL) is the smallest
change to an already-full bar and does the obvious thing in one click: copy what I selected, or the
address if I selected nothing. A two-button or menu design costs more bar space and more thought for a
rare "I want the URL while text is selected" case.

### Bar patch (`scratch/browser/main.gs`, the single-source-of-truth lists)

The bar is full (buttons end at x = 954, `docs/project-ui.md`). Shrink the URL field by 48 px and put
Copy in the freed gap — the field loses ~6 status characters (61 → 55), acceptable.

- `%define B_COPY 11` (next free id).
- `btn_w`: index 4 (FIELD) `516` → **`468`** (still `btn_x[4] = 116`, ends 584).
- Append to the three lists: `btn_x` `…, 590`, `btn_w` `…, 44`, `btn_label` `…, "Copy"`.
  (Gaps stay 6 px: 584→590 and 634→640. "Copy" is 32 px of glyph, centred in 44 px.)
- In `bar_click`, add: `if hit == B_COPY { send_event "y,3"; }`.

### `☁ cp` handling (render loop)

Add `var cp_seen = "";`, `var cp_ext = 0;` and a list `clip_rows;` (used by fallback B).

- Read `cp_ext` (the extension sets it to `1` while loaded, §3) and `cp` once per pass.
- On `cp != cp_seen`: `cp_seen = cp`.
  - `cp_ext == 1`: **do nothing** — the extension has already copied it (one-click, no UI).
  - `cp_ext == 0`: fallback B — `delete clip_rows; add cp to clip_rows; show_list clip_rows;` so the user
    can select the item and Ctrl+C. If `length(cp) >= COPY_MAX`, draw the `(truncated)` note. (The `ask`
    box is NOT used: §0 facts 1–2.)
- If `cp_ext` flips to `1` later, hide the list (`hide_list clip_rows`).

The project must READ `cp`, `cp_ext` and `clip_rows` so goboscript keeps them.

## 3. Extension prototype (`scratch/clip/clipboard-extension.js`)

Unsandboxed only — packaged player / TurboWarp Desktop, never scratch.mit.edu or the sandboxed editor
(the same rule as `scratch/audio/audio-extension.js`). Bake it in with
`tools/package/package.mjs --extension scratch/clip/clipboard-extension.js` (repeatable flag), exactly
like the audio extension.

Blocks: `copy [TEXT]`, `copy selection`, `read clipboard` (reporter), `clipboard available?` (boolean).

**But goboscript cannot call these.** Verified: goboscript emits only core Scratch opcodes; a call to an
extension opcode fails to compile (`error: unrecognized procedure` for `scratchclipboard_copy "hi";`). So
the extension is **self-triggering**: on load it polls the VM's `☁ cp` (`CopyWatcher`, ~120 ms) and copies
each new non-empty value, and injects a small fixed "Copy page text" DOM button as a manual fallback. It
also re-asserts the stage variable `clip_ext = 1` every poll (goboscript resets it on the green flag), so
the project can skip fallback B. The Scratch blocks remain for manual/editor use and for any future
goboscript.

**Permissions / gesture — measured (`tools/clip/clipboard-probe.mjs`):**

| Environment | `writeText` with no gesture | in a click | 250 ms after a click |
|---|---|---|---|
| headed Chromium, **no** permission granted | **ok** | ok | ok |
| headless, no permission | FAIL `NotAllowedError` | FAIL | FAIL |
| headless, `clipboard-write` granted | ok | ok | ok |

So in the real packaged player (a focused tab) `writeText` needs **no gesture** — the auto-copy works.
Headless (CI) has no focused document and fails unless the permission is granted; the probe is the place
to assert this. `writeText` needs a secure context (https, or http on localhost). `readText` generally
needs the `clipboard-read` permission, so `read clipboard` is best-effort (returns the last successful
read; the reporter refreshes its cache for the next call).

**Graceful no-op:** the extension refuses to load sandboxed (throws, like audio), but the project never
calls its blocks, so the project runs unchanged everywhere — on turbowarp.org (no extension) fallback B
applies, and `clipboard available?` is simply absent.

## 4. Security / privacy

- The clipboard holds whatever the user copied; `☁ cp` carries page content. **The server must never log
  the value** (not in the status line, not in the event log, not in diagnostics) — add a note where the
  `y` case logs. `st` (the status text) must not be reused to carry it.
- The extension **reads** the clipboard only when the project calls `read clipboard` — never in the
  background — and only ever **writes** the value already on the wire to the project.
- The remote page's own Ctrl+C writes the REMOTE Chromium's clipboard (per-session, per-context, discarded
  with the session); it is not a bridge and the design does not use it.
- The cap (8000) bounds how much page text can be pushed to the project in one go.

## 5. Prototype status

- `tools/clip/cp-encode.mjs` — pure server-side reference (`y` → `☁ cp`): normalisation, the three
  `what` modes, the cap/truncation flag. Lift into `session.js`/`live.js` as-is.
- `tools/clip/clipboard.test.mjs` — `node --test`: 9 tests, all passing (the codec above + the
  extension's pure parts: `available`, `copyText`, `readCp`, `CopyWatcher`).
- `tools/clip/clipboard-probe.mjs` — the browser probe that produced the gesture table above.
- `scratch/clip/clipboard-extension.js` — the extension (blocks + self-trigger + DOM button + `clip_ext`).
- Not done (owned by the other agent): the `docs/protocol.md` rows, the `events.js` `y` type, the
  `LiveSession` `y` case, the `main.gs`/`stage.gs` project patch, and an e2e assertion (the packaged-player
  block in `tools/e2e/e2e.test.mjs` can open with the clipboard permission granted and assert the
  clipboard contains the fixture selection).
