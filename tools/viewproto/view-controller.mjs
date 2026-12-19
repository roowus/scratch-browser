// ViewController: the recommended way to apply a view (scene size + resolution divisor + zoom) to a Playwright/patchright page.
// A prototype of what BrowserSession.resize()/screenshot()/click()/scroll() should do; see docs/view-model.md ("session.js patch").
//
// The rules it embodies (all measured, see docs/view-model.md):
//  1. ONE authority for the emulation: Emulation.setDeviceMetricsOverride on OUR CDP session (`cdp`), always sent last. Playwright's own
//     override (context `viewport`, page.setViewportSize) is only kept in step (same CSS size) so page.screenshot()/viewportSize() are sane.
//  2. Screenshots are taken on the SAME session that holds the override (Chromium sizes a screenshot by the calling session's DSF).
//  3. apply() is serialised and coalescing (the newest request wins), and bumps `generation` before touching the page; a screenshot
//     is only accepted when the generation did not change while it was taken AND it has exactly the scene size.
//  4. After the override the controller waits until the page itself reports the new layout (innerWidth, devicePixelRatio) and a
//     rendered frame (two rAFs), because a resize changes no DOM and nothing else would tell us.
import { computeView, sceneToCss, scrollSceneToCss } from '../../server/src/view.js';
import { createRequire } from 'node:module';
const sharp = createRequire(new URL('../../server/package.json', import.meta.url))('sharp');

export class StaleCapture extends Error {}

export class ViewController {
  /**
   * @param page   Playwright page
   * @param cdp    a CDP session of that page (created by the caller; the same one used for Page.captureScreenshot)
   * @param opts   {base:{W,H}, screen:{W,H}, syncPlaywright=true, settleTimeoutMs=2000}
   */
  constructor(page, cdp, { base = { W: 960, H: 672 }, screen = { W: 1920, H: 1080 }, syncPlaywright = true, settleTimeoutMs = 2000 } = {}) {
    this.screen = screen; // window.screen of the identity: the override must carry it or screen.width becomes 800x600
    this.page = page;
    this.cdp = cdp;
    this.base = base;
    this.syncPlaywright = syncPlaywright;
    this.settleTimeoutMs = settleTimeoutMs;
    this.view = null; // the view being (or already) applied
    this.applied = null; // the view the page is known to be in
    this.generation = 0;
    this.stats = { applies: 0, coalesced: 0, retries: 0, settleMs: [] };
    this._target = null;
    this._running = null;
  }

  /** Ask for a view; resolves with the view that is applied when the page has settled (a later request may have replaced yours). */
  apply({ scene, zoom = 1, base = this.base }) {
    const view = computeView({ scene, base, zoom, screen: this.screen });
    this.base = base;
    this.view = view; // clicks/scrolls map with the newest request at once
    this.generation++;
    if (this._target) this.stats.coalesced++;
    this._target = view;
    this._running ??= this._run().finally(() => (this._running = null));
    return this._running;
  }

  async _run() {
    let last = null;
    while (this._target && this._target !== this.applied) {
      const v = this._target;
      const t0 = performance.now();
      if (this.syncPlaywright) await this.page.setViewportSize({ width: v.layout.W, height: v.layout.H });
      await this.cdp.send('Emulation.setDeviceMetricsOverride', v.override);
      await this._settle(v);
      this.stats.applies++;
      this.stats.settleMs.push(performance.now() - t0);
      this.applied = v;
      last = v;
      if (this._target === v) this._target = null;
    }
    return last ?? this.applied;
  }

  /** Wait until the page reports the new layout size and DPR and has painted twice. */
  async _settle(v) {
    const f32 = Math.fround(v.deviceScaleFactor);
    const deadline = performance.now() + this.settleTimeoutMs;
    for (;;) {
      const ok = await this.page.evaluate(
        ([w, h, d]) => innerWidth === w && innerHeight === h && Math.abs(devicePixelRatio - d) < 1e-4 * Math.max(1, d)
          && new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))),
        [v.layout.W, v.layout.H, f32],
      );
      if (ok) return;
      if (performance.now() > deadline) throw new Error(`page did not reach layout ${v.layout.W}x${v.layout.H} @${f32}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  /** {W,H,rgb,png}: a screenshot of EXACTLY the scene of the current view, or throws StaleCapture. */
  async screenshotOnce() {
    const v = this.applied;
    const gen = this.generation;
    if (!v || this._target) throw new StaleCapture('view change in progress');
    const params = { format: 'png', optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: false };
    if (v.clip) params.clip = v.clip;
    const r = await this.cdp.send('Page.captureScreenshot', params);
    if (gen !== this.generation) throw new StaleCapture('view changed while capturing');
    const { data, info } = await sharp(Buffer.from(r.data, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    if (gen !== this.generation) throw new StaleCapture('view changed while decoding');
    if (info.width !== v.scene.W || info.height !== v.scene.H) throw new StaleCapture(`got ${info.width}x${info.height}, want ${v.scene.W}x${v.scene.H}`);
    return { W: info.width, H: info.height, rgb: new Uint8Array(data.buffer, data.byteOffset, data.length), view: v };
  }

  /** screenshotOnce, waiting for a pending apply and retrying a stale capture. */
  async screenshot(maxTries = 5) {
    let err;
    for (let i = 0; i < maxTries; i++) {
      try {
        if (this._running) await this._running;
        return await this.screenshotOnce();
      } catch (e) {
        if (!(e instanceof StaleCapture)) throw e;
        err = e;
        this.stats.retries++;
      }
    }
    throw err;
  }

  /** Click on scene pixel (sx, sy). */
  async click(sx, sy) {
    const p = sceneToCss(sx, sy, this.view);
    await this.page.mouse.click(p.x, p.y);
    return p;
  }

  /** Wheel scroll of `dyScene` on-screen (scene) pixels at scene point (sx, sy). */
  async scroll(sx, sy, dyScene) {
    const p = sceneToCss(sx, sy, this.view);
    await this.page.mouse.move(p.x, p.y);
    await this.page.mouse.wheel(0, scrollSceneToCss(dyScene, this.view));
  }
}
