// View model: how the SCENE (what the project draws, W x H pixels) relates to the page (CSS layout) through RESOLUTION and ZOOM.
// Pure functions, no I/O. See docs/view-model.md for the measurements behind every rule.
//
//   scene   W x H pixels: exactly the size of the screenshot handed to the codec (the Scratch project draws it with k = base/scene).
//   base    BW x BH: the scene size of "Full" mode (960x672 at start). It defines the layout size at zoom 100 %.
//   r       resolution divisor = BW / W. 1 = Full, 2 = "Small" (480x336 scene, drawn 2x), 1.5, 4 ...: FEWER PIXELS of the SAME page.
//   Z       browser zoom factor (Chrome's Ctrl+ / Ctrl-): the page lays out in BW/Z x BH/Z CSS px (text reflows, media queries change).
//   d       deviceScaleFactor = Z / r: device pixels per CSS pixel. Device px are what the screenshot is made of.
//
//   layout viewport (CSS px) = ceil(W*r/Z) x ceil(H*r/Z)        <- Emulation.setDeviceMetricsOverride width/height
//   deviceScaleFactor        = Z / r                            <- Emulation.setDeviceMetricsOverride deviceScaleFactor
//   Chromium paints round32(layout * d) device px; that is >= the scene and equals it unless BW/Z is not an integer.
//   When it is larger, the top-left W x H pixels are the scene (clip {x:0,y:0,width:W/d,height:H/d,scale:1} or a crop in Node).
//   scene pixel (sx,sy) -> CSS point (floor((sx+0.5)*r/Z), floor((sy+0.5)*r/Z))   (whole CSS px containing the pixel's centre)
//   wheel / scroll of N scene px (= N on-screen px) -> N*r/Z CSS px

/** Chrome's preset browser zoom levels (blink kPresetBrowserZoomFactors): 25 33 50 67 75 80 90 100 110 125 150 175 200 250 300 400 500 %. */
export const ZOOM_LEVELS = Object.freeze([0.25, 1 / 3, 0.5, 2 / 3, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]);
/** Same list under the name the task used. */
export const zoomSteps = ZOOM_LEVELS;

export const VIEW_LIMITS = Object.freeze({
  minZoom: 0.25,
  maxZoom: 5,
  minScene: 16, // per side
  maxScene: 9999, // codec MAX_DIMENSION
  minLayoutW: 64, // CSS px. A smaller layout viewport is useless for any page; zoom is reduced until the layout is at least this big.
  minLayoutH: 48,
  maxLayout: 8192, // CSS px per side (Chromium accepts far more, but a 40000 px wide layout is not a page anyone wants to look at)
  minDivisor: 0.25, // r = BW / W
  maxDivisor: 16,
  minDsf: 0.05, // d = Z / r. Chromium accepts 0.25 and 5 (measured); the range is kept inside what was tested
  maxDsf: 8,
});

const EPS = 1e-9;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
/** ceil that tolerates float noise: 960 / 0.8 = 1200.0000000000002 must give 1200, not 1201. */
const ceilEps = (x) => Math.ceil(x - EPS * Math.max(1, Math.abs(x)));

/** The pixel count Chromium produces for `cssPx` layout px at deviceScaleFactor `d` (single precision, round half up; verified 206/206). */
export function deviceExtent(cssPx, d) {
  return Math.round(Math.fround(cssPx * Math.fround(d)));
}

function sizeOf(v, what, limits) {
  if (!v || !isNum(v.W) || !isNum(v.H)) throw new RangeError(`${what} must be {W,H} with finite numbers`);
  const W = Math.round(v.W);
  const H = Math.round(v.H);
  if (W < 1 || H < 1) throw new RangeError(`${what} must be positive, got ${v.W}x${v.H}`);
  return { W: clamp(W, limits.minScene, limits.maxScene), H: clamp(H, limits.minScene, limits.maxScene) };
}

/**
 * Everything the browser side and the click/scroll mapping need for one (scene, base, zoom) triple.
 *
 * @param {{scene:{W:number,H:number}, base?:{W:number,H:number}, zoom?:number, limits?:object}} o
 *   base defaults to the scene (r = 1). zoom defaults to 1; a non-finite zoom counts as 1.
 *   screen: the identity's window.screen size {W,H}. The override MUST carry it: an override without screenWidth/screenHeight resets
 *   screen.width/height to Chromium's 800x600 (measured), which breaks the stealth identity. Omit it only when nothing emulates a screen.
 * @returns {{
 *   scene:{W,H}, base:{W,H}, divisor:number, zoom:number, requestedZoom:number,
 *   layout:{W,H},            CSS px of the layout viewport (override width/height)
 *   deviceScaleFactor:number, override: the Emulation.setDeviceMetricsOverride params (mobile false),
 *   cssPerScenePx:number,    = divisor / zoom
 *   device:{W,H},            pixels Chromium paints for a full screenshot (>= scene)
 *   crop:boolean,            device differs from scene: take the top-left scene.W x scene.H
 *   clip:object|null,        Page.captureScreenshot clip that yields exactly the scene (null when no crop is needed)
 *   clamped:string[],        what had to be adjusted ('scene','base','zoom','divisor','layout','dsf'), [] when the request is honoured
 *   key:string               equal keys <=> same emulation
 * }}
 * @throws {RangeError} scene/base that are not positive finite sizes
 */
export function computeView({ scene, base, zoom = 1, screen, limits = VIEW_LIMITS } = {}) {
  const L = { ...VIEW_LIMITS, ...limits };
  const clamped = [];
  const s = sizeOf(scene, 'scene', L);
  if (s.W !== Math.round(scene.W) || s.H !== Math.round(scene.H)) clamped.push('scene');
  let b = base == null ? { ...s } : sizeOf(base, 'base', L);
  if (base != null && (b.W !== Math.round(base.W) || b.H !== Math.round(base.H))) clamped.push('base');

  // Resolution divisor from the WIDTH; the height follows from square pixels (layout H = scene H * r / Z), so a base whose aspect
  // differs from the scene's cannot distort the page.
  let r = b.W / s.W;
  const r0 = r;
  r = clamp(r, L.minDivisor, L.maxDivisor);
  if (r !== r0) {
    clamped.push('divisor');
    b = { W: Math.round(s.W * r), H: Math.round(s.H * r) };
  }

  const requestedZoom = isNum(zoom) && zoom > 0 ? zoom : 1;
  let Z = clamp(requestedZoom, L.minZoom, L.maxZoom);
  // Zoom range allowed by the layout limits and the device scale factor range (the upper bound wins on a conflict).
  const cssW = r === r0 ? b.W : s.W * r; // layout width at zoom 1 (b.W itself: s.W * (b.W / s.W) can be off by an ulp)
  const cssH = s.H * r;
  const lo = Math.max(L.minZoom, cssW / L.maxLayout, cssH / L.maxLayout, L.minDsf * r);
  const hi = Math.min(L.maxZoom, cssW / L.minLayoutW, cssH / L.minLayoutH, L.maxDsf * r);
  if (Z < lo || Z > hi) {
    Z = Math.min(hi, Math.max(lo, Z));
    clamped.push('zoom');
  } else if (Z !== requestedZoom) clamped.push('zoom');

  const d = Z / r;
  let LW = Math.max(1, ceilEps(cssW / Z));
  let LH = Math.max(1, ceilEps(cssH / Z));
  // Float32 arithmetic inside Chromium can land one pixel under the scene (e.g. 1000 * f32(0.9) = 899.99997 -> still rounds to 900, but be safe).
  while (deviceExtent(LW, d) < s.W) LW++;
  while (deviceExtent(LH, d) < s.H) LH++;
  const device = { W: deviceExtent(LW, d), H: deviceExtent(LH, d) };
  const crop = device.W !== s.W || device.H !== s.H;
  const view = {
    scene: s,
    base: b,
    divisor: r,
    zoom: Z,
    requestedZoom,
    layout: { W: LW, H: LH },
    deviceScaleFactor: d,
    override: { width: LW, height: LH, deviceScaleFactor: d, mobile: false },
    cssPerScenePx: r / Z,
    device,
    crop,
    clip: crop ? { x: 0, y: 0, width: s.W / d, height: s.H / d, scale: 1 } : null,
    clamped,
  };
  if (screen && isNum(screen.W) && isNum(screen.H) && screen.W >= 1 && screen.H >= 1) {
    view.override.screenWidth = Math.round(screen.W);
    view.override.screenHeight = Math.round(screen.H);
  }
  view.key = `${s.W}x${s.H}|${LW}x${LH}|${d}|${view.override.screenWidth ?? ''}x${view.override.screenHeight ?? ''}`;
  return Object.freeze(view);
}

/**
 * The scene pixel (sx, sy) as the point to send to Input.dispatchMouseEvent: the CSS pixel that contains the CENTRE of that scene pixel,
 * as a WHOLE number: floor((sx + 0.5) * r / Z). Fractions of the input are dropped (the pixel that contains the point) and it is clamped
 * into the scene, so the result is always inside the layout viewport. Non-finite input maps to 0.
 *
 * Why whole numbers: Chromium quantises the hit-test position of CDP mouse events to CSS pixels and does it upwards (measured at every
 * zoom: x in (19, 20] hits the element at css px 20, so (sx + 0.5) * c, which is the geometric centre, hits the NEIGHBOUR of the pixel you see
 * for about one pixel in five at 100 %). An integer CSS coordinate is not quantised at all. Verified: 1022 / 1022 clicks hit the element
 * visible at the clicked scene pixel over r in {1,2,4} x Z in {0.5 .. 5}, against 952 / 1022 for the geometric centre.
 */
export function sceneToCss(sx, sy, view) {
  const px = (v, n) => clamp(Math.floor(isNum(v) ? v : 0), 0, n - 1);
  const c = view.cssPerScenePx;
  return {
    x: Math.min(view.layout.W - 1, Math.floor((px(sx, view.scene.W) + 0.5) * c)),
    y: Math.min(view.layout.H - 1, Math.floor((px(sy, view.scene.H) + 0.5) * c)),
  };
}

/** Continuous inverse for geometry (no rounding): a CSS-px point -> scene coordinates, e.g. an element rect -> where to look for it in the picture. */
export function cssToScene(cx, cy, view) {
  return { x: cx / view.cssPerScenePx, y: cy / view.cssPerScenePx };
}

/**
 * Wheel distance in CSS px for a scroll of `dyScene` scene pixels. A wheel event of N CSS px moves the page N CSS px (measured, at every
 * zoom), which is N*d device px = N*d*(scene px per device px = 1) scene px: so "scroll by a fixed on-screen distance D" is D*r/Z CSS px.
 * Not rounded (scroll offsets snap to device pixels inside Chromium). Non-finite -> 0.
 */
export function scrollSceneToCss(dyScene, view) {
  return isNum(dyScene) ? dyScene * view.cssPerScenePx : 0;
}

/**
 * Next Chrome zoom level strictly above (direction > 0, 'in', '+') or below (direction < 0, 'out', '-') `current`. A current value that is
 * not a preset (1.05) goes to the neighbouring preset in that direction. At the ends it stays at the end.
 */
export function nextZoom(current, direction) {
  const dir = direction === 'in' || direction === '+' ? 1 : direction === 'out' || direction === '-' ? -1 : Math.sign(Number(direction));
  const cur = isNum(current) && current > 0 ? current : 1;
  const tol = 1e-4;
  if (dir > 0) return ZOOM_LEVELS.find((z) => z > cur * (1 + tol)) ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1];
  if (dir < 0) return [...ZOOM_LEVELS].reverse().find((z) => z < cur * (1 - tol)) ?? ZOOM_LEVELS[0];
  return cur;
}

/** The preset nearest to `z` (in log scale), or `z` clamped when it is not within 1 % of a preset and `strict` is false. */
export function snapZoom(z, { strict = true } = {}) {
  const v = clamp(isNum(z) && z > 0 ? z : 1, VIEW_LIMITS.minZoom, VIEW_LIMITS.maxZoom);
  let best = ZOOM_LEVELS[0];
  for (const p of ZOOM_LEVELS) if (Math.abs(Math.log(p / v)) < Math.abs(Math.log(best / v))) best = p;
  return strict || Math.abs(best / v - 1) < 0.01 ? best : v;
}

/** "110%" for 1.1, "33%" for 1/3. */
export const zoomLabel = (z) => `${Math.round(z * 100)}%`;

/** Scene size for resolution divisor `r` of a base: {W: round(BW/r), H: round(BH/r)}; clamped to the scene limits. */
export function sceneForDivisor(base, r) {
  const d = isNum(r) && r > 0 ? r : 1;
  return {
    W: clamp(Math.round(base.W / d), VIEW_LIMITS.minScene, VIEW_LIMITS.maxScene),
    H: clamp(Math.round(base.H / d), VIEW_LIMITS.minScene, VIEW_LIMITS.maxScene),
  };
}

/** True when two views produce the same emulation (nothing needs re-applying). */
export const sameView = (a, b) => !!a && !!b && a.key === b.key;
