// Init script for tools/research experiments ONLY: hide WebGL2 and ANGLE_instanced_arrays from the page so that TurboWarp's pen
// renderer falls back to its non-instanced path (6 vertices per line, one plain drawArrays(TRIANGLES) per batch).
(() => {
  const orig = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type === 'webgl2' || type === 'experimental-webgl2') return null;
    return orig.call(this, type, attrs);
  };
  const ge = WebGLRenderingContext.prototype.getExtension;
  WebGLRenderingContext.prototype.getExtension = function (n) {
    if (n === 'ANGLE_instanced_arrays') return null;
    return ge.call(this, n);
  };
})();
