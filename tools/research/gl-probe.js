// Init script (runs in every page before any page script). Counts WebGL work and frame timing; read via window.__probe.snapshot().
// Written for tools/research; no network, no dependencies.
(() => {
  const P = (window.__probe = {
    t0: performance.now(),
    calls: Object.create(null), // name -> count
    drawFbo: 0, drawDefault: 0, // draw calls with a framebuffer bound / the canvas bound
    drawVerts: 0,
    fboVerts: 0, // vertices drawn with a framebuffer bound by non-instanced drawArrays (pen strokes without instancing: 6 vertices each)
    instances: 0, // sum of instanceCount of instanced draws (TurboWarp batches pen lines: 1 instance = 1 pen stroke)
    maxInstancesPerDraw: 0,
    bufBytes: 0,
    frames: [], // one entry per default-framebuffer clear (= one stage redraw): {t, inst, draws}
    _inst: 0, _draws: 0,
    fboClears: [], // every clear with a framebuffer bound: {t, inst since the previous such clear}; for TurboWarp pen projects pen_clear is one of these
    _instF: 0, _vF: 0,
    clearsFbo: 0, clearsDefault: 0,
    fboDrawsByProg: Object.create(null),
    rafTimes: [],
    glMs: 0, // JS-side time spent inside wrapped gl calls
    gl: null,
    // Block until the GPU process has executed everything issued so far (readPixels is a sync point). Returns ms spent waiting.
    sync() {
      if (!this.gl) return 0;
      const t = performance.now();
      this.gl.readPixels(0, 0, 1, 1, this.gl.RGBA, this.gl.UNSIGNED_BYTE, new Uint8Array(4));
      return performance.now() - t;
    },
    snapshot() {
      this._vp = { fbo: this.fboViewport, def: this.defViewport };
      return JSON.parse(JSON.stringify({ vp: this._vp, t: performance.now() - this.t0, calls: this.calls, drawFbo: this.drawFbo, drawDefault: this.drawDefault, drawVerts: this.drawVerts, clearsFbo: this.clearsFbo, clearsDefault: this.clearsDefault, instances: this.instances, fboVerts: this.fboVerts, maxInstancesPerDraw: this.maxInstancesPerDraw, bufBytes: this.bufBytes, nFrames: this.frames.length, glMs: this.glMs, rafN: this.rafTimes.length }));
    },
  });
  const NAMES = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'clear', 'bufferData', 'bufferSubData', 'texImage2D', 'texSubImage2D', 'readPixels', 'useProgram', 'bindFramebuffer', 'bindTexture', 'bindBuffer', 'viewport', 'scissor', 'enable', 'disable', 'blendFunc', 'blendFuncSeparate', 'flush', 'finish', 'vertexAttribPointer', 'enableVertexAttribArray', 'activeTexture', 'framebufferTexture2D', 'copyTexSubImage2D', 'blitFramebuffer', 'createTexture', 'createFramebuffer', 'uniform1f', 'uniform1i', 'uniform2f', 'uniform3f', 'uniform4f', 'uniform1fv', 'uniform2fv', 'uniform3fv', 'uniform4fv', 'uniformMatrix2fv', 'uniformMatrix3fv', 'uniformMatrix4fv'];
  const isDraw = (n) => n.startsWith('draw');
  for (const Ctx of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!Ctx) continue;
    for (const name of NAMES) {
      const orig = Ctx.prototype[name];
      if (typeof orig !== 'function') continue;
      Ctx.prototype[name] = function (...a) {
        P.calls[name] = (P.calls[name] || 0) + 1;
        if (isDraw(name)) { if (!P.gl) P.gl = this; P.lastDrawT = performance.now(); P.dirty = true; }
        if (name === 'bindFramebuffer') this.__fbo = a[1];
        else if (name === 'viewport' && this.__fbo) P.fboViewport = a.slice();
        else if (name === 'viewport') P.defViewport = a.slice();
        else if (isDraw(name)) {
          if (this.__fbo) P.drawFbo++;
          else P.drawDefault++;
          if (name === 'drawArrays' || name === 'drawArraysInstanced') P.drawVerts += a[2] | 0;
          if (name === 'drawArrays' && this.__fbo) { P.fboVerts += a[2] | 0; P._vF += a[2] | 0; }
          if (name === 'drawArraysInstanced' || name === 'drawElementsInstanced') {
            const n = a[name === 'drawArraysInstanced' ? 3 : 4] | 0;
            P.instances += n;
            P._inst += n;
            P._instF += n;
            if (n > P.maxInstancesPerDraw) P.maxInstancesPerDraw = n;
          }
          P._draws++;
        } else if (name === 'clear') {
          if (this.__fbo) {
            P.clearsFbo++;
            P.fboClears.push({ t: performance.now() - P.t0, inst: P._instF, verts: P._vF });
            P._instF = 0;
            P._vF = 0;
          }
          else {
            P.clearsDefault++;
            P.frames.push({ t: performance.now() - P.t0, inst: P._inst, draws: P._draws });
            P._inst = 0;
            P._draws = 0;
          }
        }
        if (name === 'bufferData' && a[1] && a[1].byteLength) P.bufBytes += a[1].byteLength;
        const t = performance.now();
        const r = orig.apply(this, a);
        P.glMs += performance.now() - t;
        return r;
      };
    }
  }
  // main-thread stalls: heartbeat gaps > 150 ms and long tasks (P.stalls: {t, ms, kind})
  // Drain monitor: when no draw call happened for 200 ms, block on a GPU sync and log when the GPU actually finished.
  P.drains = []; P.lastDrawT = 0; P.dirty = false;
  setInterval(() => {
    const n = performance.now();
    if (P.dirty && n - P.lastDrawT > 200 && P.gl) {
      const ms = P.sync();
      P.drains.push({ startT: n - P.t0, syncMs: Math.round(ms), endT: performance.now() - P.t0 });
      P.dirty = false;
    }
  }, 100);
  P.stalls = [];
  let lastBeat = performance.now();
  setInterval(() => {
    const n = performance.now();
    if (n - lastBeat > 250) P.stalls.push({ t: lastBeat - P.t0, ms: Math.round(n - lastBeat), kind: 'beat' });
    lastBeat = n;
  }, 50);
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) P.stalls.push({ t: e.startTime - P.t0, ms: Math.round(e.duration), kind: 'longtask' }); }).observe({ entryTypes: ['longtask'] });
  } catch {}
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => raf((ts) => { P.rafTimes.push(performance.now()); cb(ts); });
})();
