// TurboWarp custom extension: "Browser Clipboard" for the Scratch Browser project.
//
// UNSANDBOXED only (same as scratch/audio/audio-extension.js): it works in the PACKAGED player
// (the sb3's extensionURLs load unsandboxed there) and in TurboWarp Desktop, NEVER on scratch.mit.edu
// or in the sandboxed editor. There it registers a graceful NO-OP instead of throwing: a throw
// inside TurboWarp's sandbox crashes the whole GUI ("page has crashed"); the no-op keeps getInfo
// so the GUI is stable while start()/copy() see this.sandboxed and do nothing. The project must
// run without a working extension there anyway (see "graceful no-op" and docs/clipboard.md).
//
// WHAT IT SOLVES
// The server holds the real text (the remote page's selection / its URL) and publishes it in the cloud
// variable `☁ cp` (docs/clipboard.md). The user's OS clipboard is only writable from THEIR browser, and
// the goboscript project CANNOT call an extension block (goboscript emits only core opcodes: calling an
// extension opcode is "unrecognized procedure"). So the extension must be SELF-TRIGGERING: it watches
// `☁ cp` through the VM and writes it to the clipboard when it changes, and offers a DOM button as a
// manual fallback. The Scratch blocks below are still provided (usable by hand in the editor, and by any
// future goboscript that learns to call extension opcodes).
//
// Blocks:
//   copy [TEXT]            write TEXT to the user's clipboard
//   copy selection         write the server's current `☁ cp` (the remote selection / URL) to the clipboard
//   read clipboard         reporter: the last text read from the clipboard (see the async caveat below)
//   clipboard available?   reporter: is navigator.clipboard.writeText usable in this page at all?
//
// PERMISSIONS / GESTURE (measured, tools/clip/clipboard-probe.mjs):
//   - navigator.clipboard.writeText needs a SECURE CONTEXT (https or http://localhost; the packaged
//     player served over http://<host> is fine only on localhost, else serve over https -- see docs).
//   - In a real, FOCUSED browser tab (headed Chromium) writeText succeeds with NO user gesture: Chrome
//     auto-grants clipboard-write to the active tab. The probe wrote from a bare load, from a click, and
//     250 ms after a click -- all succeeded.
//   - Headless Chromium has no focused document and fails with NotAllowedError unless the
//     clipboard-write permission is granted. So the auto-copy works for the user, and the probe/CI must
//     grant the permission (or run headed) to test it.
//   - navigator.clipboard.readText generally needs the clipboard-read permission (a prompt / gesture):
//     "read clipboard" is best-effort and returns the last successful read.
//
// PRIVACY (docs/clipboard.md "Security"): the extension only READS `☁ cp` (already on the wire to the
// project) and only WRITES the user's clipboard. It reads the clipboard ONLY when the project calls
// "read clipboard" -- never in the background. It never logs clipboard contents.

(function (Scratch) {
  'use strict';

  const EXT_ID = 'scratch-browser-clipboard'; // the extension's own id, mirrored to window for diagnostics

  /** Is the async Clipboard write API present and usable in this environment? */
  function available(nav) {
    const n = nav ?? (typeof navigator !== 'undefined' ? navigator : null);
    return !!(n && n.clipboard && typeof n.clipboard.writeText === 'function');
  }

  /**
   * Write text to the clipboard. Never throws: returns {ok:true} or {ok:false, reason}.
   * `nav` is injectable so the unit test can pass a fake.
   */
  async function copyText(text, nav) {
    const n = nav ?? (typeof navigator !== 'undefined' ? navigator : null);
    if (!available(n)) return { ok: false, reason: 'unavailable' };
    try {
      await n.clipboard.writeText(String(text ?? ''));
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: (e && e.name) || 'error' };
    }
  }

  /**
   * Copies a watched value whenever it CHANGES to a new, non-empty string. Pure: `read()` supplies the
   * current value and `copy()` performs the write, so it is unit-tested in Node. This is the bridge's
   * self-trigger: the project cannot call a block, so the extension polls `☁ cp` and copies the delta.
   */
  class CopyWatcher {
    constructor(read, copy, { onCopy } = {}) {
      this.read = read;
      this.copy = copy;
      this.onCopy = onCopy;
      this.last = null; // last value seen (null = nothing seen yet, so the FIRST value is copied too)
      this.busy = false;
    }
    /** One poll. Returns the value it copied, or null. */
    tick() {
      if (this.busy) return null;
      let v;
      try {
        v = String(this.read() ?? '');
      } catch {
        return null;
      }
      if (v === this.last) return null;
      this.last = v;
      if (v === '') return null; // nothing to copy (e.g. an empty selection)
      this.busy = true;
      Promise.resolve(this.copy(v))
        .then((r) => this.onCopy && this.onCopy(r, v))
        .finally(() => {
          this.busy = false;
        });
      return v;
    }
  }

  /** Read the cloud variable `☁ cp` from the stage, or '' when it is not there (older project / no vm). */
  function readCp(vm) {
    try {
      const stage = vm?.runtime?.getTargetForStage?.();
      const v = stage?.lookupVariableByNameAndType?.('☁ cp', '');
      return v ? String(v.value ?? '') : '';
    } catch {
      return '';
    }
  }

  class BrowserClipboard {
    constructor(vm) {
      this.vm = vm ?? null;
      this.cachedRead = ''; // last successful clipboard read (readText is async)
      this.lastResult = null;
      this.watcher = null;
      this.timer = null;
      this.button = null;
      // True when this instance was registered SANDBOXED (TurboWarp's sandbox worker): it is a
      // graceful no-op then -- start()/copy() return immediately, so nothing touches the DOM or
      // the clipboard and the GUI stays stable. See the dispatch at the bottom.
      this.sandboxed = false;
    }

    getInfo() {
      return {
        id: 'scratchbrowserclip',
        name: 'Browser Clipboard',
        color1: '#2f6f4f',
        color2: '#265c41',
        color3: '#1d4632',
        blocks: [
          {
            opcode: 'copy',
            blockType: Scratch.BlockType.COMMAND,
            text: 'copy [TEXT]',
            arguments: { TEXT: { type: Scratch.ArgumentType.STRING, defaultValue: 'hello' } },
          },
          { opcode: 'copySelection', blockType: Scratch.BlockType.COMMAND, text: 'copy selection' },
          { opcode: 'readClipboard', blockType: Scratch.BlockType.REPORTER, text: 'read clipboard' },
          { opcode: 'clipboardAvailable', blockType: Scratch.BlockType.BOOLEAN, text: 'clipboard available?' },
        ],
      };
    }

    async copy({ TEXT }) {
      if (this.sandboxed) return (this.lastResult = { ok: false, reason: 'sandboxed' });
      this.lastResult = await copyText(TEXT);
      return this.lastResult;
    }

    async copySelection() {
      if (this.sandboxed) return (this.lastResult = { ok: false, reason: 'sandboxed' });
      this.lastResult = await copyText(readCp(this.vm));
      return this.lastResult;
    }

    /**
     * Reporter. Scratch reporters are synchronous, but clipboard.readText() is a promise, so this returns
     * the LAST read and refreshes the cache for the next call (it converges over a couple of polls).
     * Requires the clipboard-read permission; without it the cache stays ''.
     */
    readClipboard() {
      if (this.sandboxed) return ''; // the sandboxed no-op: never touch the clipboard
      const nav = typeof navigator !== 'undefined' ? navigator : null;
      if (nav && nav.clipboard && typeof nav.clipboard.readText === 'function') {
        nav.clipboard.readText().then(
          (t) => {
            this.cachedRead = String(t ?? '');
          },
          () => {},
        );
      }
      return this.cachedRead;
    }

    clipboardAvailable() {
      return available();
    }

    // ---------------------------------------------------------------- self-trigger (no block needed)
    /** Poll `☁ cp` and copy it on change; also add a DOM fallback button. Called on register. */
    start() {
      if (this.sandboxed) return; // the sandboxed no-op: no watcher, no timer, no DOM button
      if (this.timer) return;
      this.watcher = new CopyWatcher(
        () => readCp(this.vm),
        (text) => copyText(text),
      );
      // Re-assert the presence flag on every poll: goboscript initialises `clip_ext` to 0 on the green
      // flag, so the extension keeps it at 1 while it is loaded. The project reads it to decide whether
      // to fall back to the shown list monitor (see docs/clipboard.md, "Project UX").
      const beat = () => {
        try {
          const v = this.vm?.runtime?.getTargetForStage?.()?.lookupVariableByNameAndType?.('clip_ext', '');
          if (v) v.value = 1;
        } catch {
          /* no vm / no variable: fine */
        }
        this.watcher.tick();
      };
      this.timer = setInterval(beat, 120);
      beat();
      this.addButton();
    }

    /** A small fixed "Copy" button; a real click is a guaranteed gesture if auto-copy is ever blocked. */
    addButton() {
      if (typeof document === 'undefined' || this.button) return;
      try {
        const b = document.createElement('button');
        b.textContent = 'Copy page text';
        b.title = 'Copy the text the browser server last sent (☁ cp)';
        b.style.cssText =
          'position:fixed;right:12px;bottom:12px;z-index:99999;padding:6px 10px;border-radius:6px;' +
          'border:1px solid #1d4632;background:#2f6f4f;color:#fff;font:12px system-ui;cursor:pointer;opacity:.85';
        b.addEventListener('click', () => copyText(readCp(this.vm)));
        document.body.appendChild(b);
        this.button = b;
      } catch {
        /* a page that forbids DOM injection: the blocks and the watcher still work */
      }
    }

    stop() {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      if (this.button && this.button.parentNode) this.button.parentNode.removeChild(this.button);
      this.button = null;
    }
  }

  // Environments, in order:
  //  - TurboWarp unsandboxed (the packaged player, Desktop): register the extension and start the watcher;
  //  - a SANDBOXED browser (scratch.mit.edu, the TurboWarp sandboxed editor, a ?extension= URL without
  //    the unsandboxed permission): register a graceful NO-OP -- getInfo keeps the GUI stable (a
  //    THROWING extension here crashes TurboWarp's React tree: "Script error." -> "page has crashed"),
  //    while start()/copy() see this.sandboxed and do nothing;
  //  - Node (the unit tests): export the pure parts on the CommonJS module. (The project is unaffected
  //    in every case: it never calls these blocks -- goboscript cannot.)
  if (Scratch && Scratch.extensions && Scratch.extensions.unsandboxed) {
    const ext = new BrowserClipboard(Scratch.vm);
    Scratch.extensions.register(ext);
    ext.start();
    try {
      window.__sbClipExtensionLoaded = true; // probe for packaging checks / debugging
    } catch {
      /* ignore */
    }
  } else if (typeof window !== 'undefined' && typeof document !== 'undefined' && Scratch && Scratch.extensions) {
    // Sandbox: a stable, silent no-op. __sbClipExtensionLoaded stays FALSE (it must mean
    // "actually unsandboxed and running"); __sbClipSandboxed marks this mode for diagnostics.
    const ext = new BrowserClipboard(Scratch.vm);
    ext.sandboxed = true;
    Scratch.extensions.register(ext);
    try {
      window.__sbClipSandboxed = true;
      window.__sbClipExtensionId = EXT_ID;
    } catch {
      /* ignore */
    }
  } else if (typeof module === 'object' && module && typeof module.exports !== 'undefined') {
    module.exports = { available, copyText, CopyWatcher, readCp, BrowserClipboard };
  }
})(typeof Scratch !== 'undefined' ? Scratch : globalThis.Scratch);
