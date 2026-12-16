#!/usr/bin/env node
// Pure WebGL micro-benchmark, no Scratch: how fast does the headless (software, SwiftShader) GL stack draw N tiny quads?
// Compares instanced drawing (what TurboWarp's pen uses: 1 instance per line, up to ~16k instances per draw call) with plain
// non-instanced triangles (6 vertices per quad, what TurboWarp falls back to without instancing) and with one draw call per quad.
// usage: node gl-instancing-bench.mjs [--n 150000] [--reps 3] [--args "--use-angle=swiftshader"]
import { parseArgs } from 'node:util';
import { chromium } from '../node_modules/playwright/index.mjs';
const { values: o } = parseArgs({ options: { n: { type: 'string', default: '150000' }, reps: { type: 'string', default: '3' }, args: { type: 'string', default: '' } } });
const browser = await chromium.launch({ headless: true, args: o.args ? o.args.split(' ') : [] });
const page = await browser.newPage({ viewport: { width: 960, height: 720 } });
await page.setContent('<canvas id=c width=960 height=720></canvas>');
const res = await page.evaluate(async ({ N, reps }) => {
  const c = document.getElementById('c');
  const gl = c.getContext('webgl2', { antialias: false, alpha: true, premultipliedAlpha: true });
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'unknown';
  const mk = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const prog = (vs, fs) => { const p = gl.createProgram(); gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p); return p; };
  const FS = '#version 300 es\nprecision mediump float; in vec4 v_c; out vec4 o; void main(){ o = v_c; }';
  // instanced: per-instance start xy, length, size, colour. corner in [0,1]^2.
  const vsI = `#version 300 es
  in vec2 a_corner; in vec4 a_col; in vec4 a_geom; // x,y,len,size (pixels)
  out vec4 v_c; void main(){ vec2 p = a_geom.xy + vec2(a_corner.x*(a_geom.z+a_geom.w), (a_corner.y-0.5)*a_geom.w);
    gl_Position = vec4(p.x/480.0-1.0, 1.0-p.y/360.0, 0.0, 1.0); v_c = a_col; }`;
  const pI = prog(vsI, FS);
  const BATCH = 16380;
  const mkBuf = (data, usage = gl.STATIC_DRAW) => { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, data, usage); return b; };
  const corner = mkBuf(new Float32Array([1, 0, 0, 0, 1, 1, 0, 1]));
  const inst = gl.createBuffer();
  const rnd = (() => { let s = 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); })();
  const geom = new Float32Array(N * 4), col = new Float32Array(N * 4);
  const setup = (size) => { for (let i = 0; i < N; i++) { geom[i * 4] = rnd() * 940; geom[i * 4 + 1] = rnd() * 700 + 10; geom[i * 4 + 2] = 2 + rnd() * 10; geom[i * 4 + 3] = size; col[i * 4] = rnd(); col[i * 4 + 1] = rnd(); col[i * 4 + 2] = rnd(); col[i * 4 + 3] = 1; } };
  const sync = () => { const t = performance.now(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); return performance.now() - t; };
  const timeIt = (fn) => { gl.clear(gl.COLOR_BUFFER_BIT); sync(); const t0 = performance.now(); fn(); const tIssue = performance.now() - t0; sync(); return { issueMs: Math.round(tIssue), totalMs: Math.round(performance.now() - t0) }; };
  gl.viewport(0, 0, 960, 720); gl.clearColor(1, 1, 1, 1);
  const out = {};
  const instanced = (size, per) => () => {
    gl.useProgram(pI);
    const lc = gl.getAttribLocation(pI, 'a_corner'), lg = gl.getAttribLocation(pI, 'a_geom'), lk = gl.getAttribLocation(pI, 'a_col');
    gl.bindBuffer(gl.ARRAY_BUFFER, corner); gl.enableVertexAttribArray(lc); gl.vertexAttribPointer(lc, 2, gl.FLOAT, false, 8, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, inst);
    for (let i = 0; i < N; i += per) {
      const n = Math.min(per, N - i);
      const d = new Float32Array(n * 8);
      for (let j = 0; j < n; j++) { d.set(col.subarray((i + j) * 4, (i + j) * 4 + 4), j * 8); d.set(geom.subarray((i + j) * 4, (i + j) * 4 + 4), j * 8 + 4); }
      gl.bufferData(gl.ARRAY_BUFFER, d, gl.STREAM_DRAW);
      gl.enableVertexAttribArray(lk); gl.vertexAttribPointer(lk, 4, gl.FLOAT, false, 32, 0); gl.vertexAttribDivisor(lk, 1);
      gl.enableVertexAttribArray(lg); gl.vertexAttribPointer(lg, 4, gl.FLOAT, false, 32, 16); gl.vertexAttribDivisor(lg, 1);
      gl.bindBuffer(gl.ARRAY_BUFFER, corner); gl.vertexAttribPointer(lc, 2, gl.FLOAT, false, 8, 0); gl.bindBuffer(gl.ARRAY_BUFFER, inst);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    }
  };
  // non-instanced: 6 vertices per quad, per-vertex copies of colour+geom+corner
  const vsP = vsI; const pP = prog(vsP, FS);
  const plain = (size, per) => () => {
    gl.useProgram(pP);
    const lc = gl.getAttribLocation(pP, 'a_corner'), lg = gl.getAttribLocation(pP, 'a_geom'), lk = gl.getAttribLocation(pP, 'a_col');
    const corners = [1, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 1];
    const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
    for (let i = 0; i < N; i += per) {
      const n = Math.min(per, N - i);
      const d = new Float32Array(n * 6 * 10);
      for (let j = 0; j < n; j++) for (let v = 0; v < 6; v++) { const o = (j * 6 + v) * 10; d[o] = corners[v * 2]; d[o + 1] = corners[v * 2 + 1]; d.set(col.subarray((i + j) * 4, (i + j) * 4 + 4), o + 2); d.set(geom.subarray((i + j) * 4, (i + j) * 4 + 4), o + 6); }
      gl.bufferData(gl.ARRAY_BUFFER, d, gl.STREAM_DRAW);
      gl.enableVertexAttribArray(lc); gl.vertexAttribPointer(lc, 2, gl.FLOAT, false, 40, 0); gl.vertexAttribDivisor(lc, 0);
      gl.enableVertexAttribArray(lk); gl.vertexAttribPointer(lk, 4, gl.FLOAT, false, 40, 8); gl.vertexAttribDivisor(lk, 0);
      gl.enableVertexAttribArray(lg); gl.vertexAttribPointer(lg, 4, gl.FLOAT, false, 40, 24); gl.vertexAttribDivisor(lg, 0);
      gl.drawArrays(gl.TRIANGLES, 0, n * 6);
    }
    gl.deleteBuffer(b);
  };
  const cases = [
    ['instanced, 16380/draw, 3px quads', 3, instanced(3, BATCH)],
    ['instanced, 16380/draw, 24px quads', 24, instanced(24, BATCH)],
    ['non-instanced triangles, 16380 quads/draw, 3px', 3, plain(3, BATCH)],
    ['non-instanced triangles, 16380 quads/draw, 24px', 24, plain(24, BATCH)],
    ['instanced, 100 instances/draw (many small draws), 3px', 3, instanced(3, 100)],
    ['non-instanced triangles, 100 quads/draw, 3px', 3, plain(3, 100)],
  ];
  for (const [name, size, fn] of cases) {
    setup(size);
    const runs = [];
    for (let r = 0; r < reps; r++) runs.push(timeIt(fn));
    out[name] = runs;
  }
  return { renderer, N, out };
}, { N: +o.n, reps: +o.reps });
console.log(res.renderer, 'quads per run:', res.N);
for (const [k, runs] of Object.entries(res.out)) {
  const t = runs.map((r) => r.totalMs).sort((a, b) => a - b);
  console.log(k.padEnd(58), 'total ms', runs.map((r) => r.totalMs).join(' / '), ' issue ms', runs.map((r) => r.issueMs).join(' / '), ' => us per quad (median)', ((t[Math.floor(t.length / 2)] * 1000) / res.N).toFixed(2));
}
await browser.close();
