/**
 * Selection overlay reference (PEWORK-214): the marching-ants line of a soft selection mask at any zoom, the
 * ants phase, the redraw policy, and the hover tint. Pure functions, nothing in the app imports it yet; it is
 * the oracle a Canvas2D or GPU overlay is measured against. See docs/briefs/selection-overlay.md.
 *
 * THE LINE, EXACTLY. A mask `m` in 0..1 is the bilinear surface through its texel centres (a hard mask sampled
 * with nearest filtering steps at texel borders and draws a one-quad line, or none, at 6400%), and zero outside
 * the canvas. Its boundary is the isoline `m = level` (0.5), found by marching squares on the texel grid. The
 * line is that polyline mapped to the screen; the coverage of a screen pixel is `clamp(w / 2 + 1/2 - d, 0, 1)`
 * for `d` the distance from the pixel centre to the polyline and `w` the line width. A line drawn this way is
 * `w` pixels wide at every zoom, whatever the mask. This is the oracle.
 *
 * THE LINE, ESTIMATED. A shader cannot walk an isoline, so `antsLineEstimate` takes one filtered sample per
 * pixel and the distance `(m - level) / |grad m|`, with the gradient ANALYTIC from the bilinear weights, not
 * `fwidth` (one value per 2x2 quad, which varies the width by up to a pixel inside a quad, and a compile error
 * in non-uniform control flow). It is first order: exact on a ramp, off where the filtered mask curves. The
 * tests measure how far, against the oracle.
 *
 * Text_14's own shader is not in this checkout; this is a specification, not a copy of it.
 */

/** A mask: `width * height` values in 0..1, row-major, texel `(i, j)` centred at `(i + 1/2, j + 1/2)`. */
export type Mask = Readonly<{ data: ArrayLike<number>; width: number; height: number }>;

/** Document position `(originX, originY)` at the top-left of the screen, and screen pixels per document pixel. */
export type View = Readonly<{ originX: number; originY: number; zoom: number }>;

export type AntsOptions = Readonly<{
  /** Line width in screen pixels. Default 1, as `LINE_WIDTH` in `useAnts.ts`. */
  lineWidth?: number;
  /** The isoline of the mask that is the boundary. Default 0.5. */
  level?: number;
  /** Most taps per axis in the filter box of the estimate. Default 64. */
  maxTaps?: number;
}>;

/** The dash, gap and line width of the Canvas2D ants (`useAnts.ts`), in CSS pixels; a test pins the equality. */
export const ANTS_DASH = 6;
export const ANTS_GAP = 6;
export const ANTS_LINE_WIDTH = 1;
/** CSS px per frame the dash offset advances (`SPEED` in `useAnts.ts`). */
export const ANTS_SPEED = 0.4;

export type MaskSample = { value: number; gx: number; gy: number };

/**
 * The bilinear value of the mask at document position `(x, y)` and its gradient per document pixel. Outside the
 * mask the value is 0 (an unselected border), so a selection touching the edge of the canvas still has a line
 * half a texel outside it.
 */
export function sampleMask(mask: Mask, x: number, y: number, out: MaskSample = { value: 0, gx: 0, gy: 0 }): MaskSample {
  const fx = x - 0.5;
  const fy = y - 0.5;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const at = (i: number, j: number): number =>
    i < 0 || j < 0 || i >= mask.width || j >= mask.height ? 0 : mask.data[j * mask.width + i]!;
  const a = at(x0, y0);
  const b = at(x0 + 1, y0);
  const c = at(x0, y0 + 1);
  const d = at(x0 + 1, y0 + 1);
  out.value = a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
  out.gx = (b - a) * (1 - ty) + (d - c) * ty;
  out.gy = (c - a) * (1 - tx) + (d - b) * tx;
  return out;
}

/**
 * The largest `maxTaps` admitted: the greatest integer whose square (the taps per pixel, `n` below) is still an
 * exactly representable integer. It is a numeric-safety bound only, not a visual-quality cap: no caller passes
 * `maxTaps` (the default 64 is the only value in the tree), so there is no approved work ceiling to enforce.
 * REMAINING LIMITATION (PEWORK-381): a huge but admitted `maxTaps` at a tiny `zoom` costs `maxTaps^2` samples per
 * pixel and is slow rather than rejected; a caller that needs one must approve a bound (or pass its own).
 */
export const MAX_TAPS_PER_AXIS = Math.floor(Math.sqrt(Number.MAX_SAFE_INTEGER));

const DEFAULT_MAX_TAPS = 64;

/** A message-safe rendering of any value: `String` throws for a Symbol-free but hostile value (null prototype, throwing toString). */
function show(value: unknown): string {
  try {
    return String(value);
  } catch {
    return typeof value;
  }
}

/**
 * Reject, before any loop or allocation, the view and tap count that cannot be sampled: `zoom` finite and positive
 * (and `2 / zoom` finite, so the tap count and the per-pixel gradient scale stay finite), finite origins, and
 * `maxTaps` a positive integer no larger than `MAX_TAPS_PER_AXIS` (so 0, fractional, NaN and Infinity are
 * refused; 1..3 stay legal and give that many taps). Fails closed with a `RangeError`.
 */
function assertTapContract(who: string, view: View, maxTaps: number): void {
  const { zoom, originX, originY } = view;
  if (!(Number.isFinite(zoom) && zoom > 0 && Number.isFinite(2 / zoom))) {
    throw new RangeError(`${who}: view.zoom must be a finite number > 0 with a finite 2 / zoom, got ${show(zoom)}`);
  }
  if (!Number.isFinite(originX) || !Number.isFinite(originY)) {
    throw new RangeError(`${who}: view origin must be finite, got (${show(originX)}, ${show(originY)})`);
  }
  if (!Number.isInteger(maxTaps) || maxTaps < 1 || maxTaps > MAX_TAPS_PER_AXIS) {
    throw new RangeError(`${who}: maxTaps must be an integer in 1..${MAX_TAPS_PER_AXIS}, got ${show(maxTaps)}`);
  }
}

/**
 * Reject screen pixels whose tap positions leave the finite range. The document position of a tap is
 * `originX + (sx - 1/2 + 2 (i + 1/2) / taps) / zoom`, monotone in `sx` and `i`, so the finiteness of its two
 * extremes over the box (`sx - 1/2` and `sx + 3/2`) decides the whole box. A nonfinite position would make
 * `sampleMask` return NaN (floor(Infinity) - Infinity). Fail closed, not "treat as outside the mask": at such a
 * zoom or coordinate the line is not representable, and a silent zero would hide the caller's bug.
 */
function assertScreenDomain(who: string, view: View, minSx: number, maxSx: number, minSy: number, maxSy: number): void {
  const { zoom, originX, originY } = view;
  const finite = (origin: number, lo: number, hi: number): boolean =>
    Number.isFinite(lo) &&
    Number.isFinite(hi) &&
    Number.isFinite(origin + (lo - 0.5) / zoom) &&
    Number.isFinite(origin + (hi + 1.5) / zoom);
  if (!finite(originX, minSx, maxSx) || !finite(originY, minSy, maxSy)) {
    throw new RangeError(
      `${who}: screen pixel (${show(minSx)}..${show(maxSx)}, ${show(minSy)}..${show(maxSy)}) maps outside the finite document range at zoom ${show(zoom)}`
    );
  }
}

/**
 * The filtered mask of one screen pixel `(sx, sy)`: the mean of the bilinear taps inside a box two screen
 * pixels wide centred on the pixel, and the mean of their gradients, converted to per screen pixel.
 *
 * The box is two pixels wide, not one, so that a boundary falling exactly between two pixels (or on a texel
 * node) still gives both neighbours a nonzero gradient and the same distance. With one-pixel footprints such a
 * boundary measured half a pixel wide at 100% and not at all at 6%. Taps per axis: enough to place about one
 * per document pixel across the box, at least 4 and at most `maxTaps` (so a `maxTaps` of 1..3 gives that many).
 *
 * Throws a `RangeError`, before sampling, for a nonpositive or nonfinite zoom, nonfinite origin or screen
 * coordinate, a `maxTaps` that is not an integer in 1..`MAX_TAPS_PER_AXIS`, or a pixel whose taps would land at a
 * nonfinite document position (zoom so small that `1 / zoom` overflows).
 */
export function sampleScreenPixel(
  mask: Mask,
  view: View,
  sx: number,
  sy: number,
  maxTaps = DEFAULT_MAX_TAPS
): MaskSample {
  assertTapContract('sampleScreenPixel', view, maxTaps);
  assertScreenDomain('sampleScreenPixel', view, sx, sx, sy, sy);
  const taps = Math.min(maxTaps, Math.max(4, Math.ceil(2 / view.zoom)));
  const tap: MaskSample = { value: 0, gx: 0, gy: 0 };
  let value = 0;
  let gx = 0;
  let gy = 0;
  for (let j = 0; j < taps; j++) {
    for (let i = 0; i < taps; i++) {
      const x = view.originX + (sx - 0.5 + (2 * (i + 0.5)) / taps) / view.zoom;
      const y = view.originY + (sy - 0.5 + (2 * (j + 0.5)) / taps) / view.zoom;
      sampleMask(mask, x, y, tap);
      value += tap.value;
      gx += tap.gx;
      gy += tap.gy;
    }
  }
  const n = taps * taps;
  return { value: value / n, gx: gx / n / view.zoom, gy: gy / n / view.zoom };
}

/** The coverage of a line of `lineWidth` pixels at signed distance `distance` from its centre. */
export function lineCoverage(distance: number, lineWidth: number): number {
  return Math.min(1, Math.max(0, lineWidth / 2 + 0.5 - Math.abs(distance)));
}

/**
 * The coverage of the estimated ants line over a `screenWidth x screenHeight` screen, row-major, 0..1. Pixels where
 * the filtered mask is flat (no gradient) have no line.
 */
export function antsLineEstimate(
  mask: Mask,
  view: View,
  screenWidth: number,
  screenHeight: number,
  options: AntsOptions = {}
): Float32Array {
  const lineWidth = options.lineWidth ?? ANTS_LINE_WIDTH;
  const level = options.level ?? 0.5;
  const maxTaps = options.maxTaps ?? DEFAULT_MAX_TAPS;
  assertTapContract('antsLineEstimate', view, maxTaps);
  if (
    !Number.isSafeInteger(screenWidth) ||
    screenWidth < 0 ||
    !Number.isSafeInteger(screenHeight) ||
    screenHeight < 0
  ) {
    throw new RangeError(
      `antsLineEstimate: screen extents must be non-negative safe integers, got ${show(screenWidth)} x ${show(screenHeight)}`
    );
  }
  if (!Number.isSafeInteger(screenWidth * screenHeight)) {
    throw new RangeError(
      `antsLineEstimate: screen area ${show(screenWidth)} x ${show(screenHeight)} is not a safe integer`
    );
  }
  if (screenWidth > 0 && screenHeight > 0) {
    assertScreenDomain('antsLineEstimate', view, 0, screenWidth - 1, 0, screenHeight - 1);
  }
  const out = new Float32Array(screenWidth * screenHeight);
  // An empty screen has nothing to sample: do not walk a huge zero-width (or zero-height) extent row by row.
  if (out.length === 0) return out;
  for (let sy = 0; sy < screenHeight; sy++) {
    for (let sx = 0; sx < screenWidth; sx++) {
      const s = sampleScreenPixel(mask, view, sx, sy, maxTaps);
      const slope = Math.hypot(s.gx, s.gy);
      if (!(slope > 1e-9)) continue;
      out[sy * screenWidth + sx] = lineCoverage((s.value - level) / slope, lineWidth);
    }
  }
  return out;
}

/** The highest value of the mask; the isoline exists only when it reaches the level (the bilinear peak is at a texel). */
export function maskPeak(mask: Mask): number {
  let peak = 0;
  for (let k = 0; k < mask.width * mask.height; k++) peak = Math.max(peak, mask.data[k]!);
  return peak;
}

export type Segment = Readonly<{ x0: number; y0: number; x1: number; y1: number }>;

/**
 * The isoline `m = level` of the bilinear mask as segments in document coordinates, by marching squares over
 * the texel centres with one texel of zeros around the canvas (so a selection touching the edge still closes).
 * A saddle is resolved by the mean of the four corners.
 */
export function maskIsoline(mask: Mask, level = 0.5): Segment[] {
  const at = (i: number, j: number): number =>
    i < 0 || j < 0 || i >= mask.width || j >= mask.height ? 0 : mask.data[j * mask.width + i]!;
  const segments: Segment[] = [];
  for (let j = -1; j < mask.height; j++) {
    for (let i = -1; i < mask.width; i++) {
      const tl = at(i, j);
      const tr = at(i + 1, j);
      const bl = at(i, j + 1);
      const br = at(i + 1, j + 1);
      const inside = [tl >= level, tr >= level, br >= level, bl >= level];
      if (inside.every(Boolean) || !inside.some(Boolean)) continue;
      const x = i + 0.5;
      const y = j + 0.5;
      const along = (a: number, b: number): number => (level - a) / (b - a);
      // The crossing point on each edge of the cell, in document coordinates.
      const top = (): [number, number] => [x + along(tl, tr), y];
      const bottom = (): [number, number] => [x + along(bl, br), y + 1];
      const left = (): [number, number] => [x, y + along(tl, bl)];
      const right = (): [number, number] => [x + 1, y + along(tr, br)];
      const add = (a: [number, number], b: [number, number]): void => {
        segments.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1] });
      };
      const code = (inside[0] ? 1 : 0) | (inside[1] ? 2 : 0) | (inside[2] ? 4 : 0) | (inside[3] ? 8 : 0);
      const centreInside = (tl + tr + bl + br) / 4 >= level;
      switch (code) {
        case 1:
        case 14:
          add(left(), top());
          break;
        case 2:
        case 13:
          add(top(), right());
          break;
        case 3:
        case 12:
          add(left(), right());
          break;
        case 4:
        case 11:
          add(right(), bottom());
          break;
        case 6:
        case 9:
          add(top(), bottom());
          break;
        case 7:
        case 8:
          add(left(), bottom());
          break;
        case 5: // top-left and bottom-right inside
          if (centreInside) {
            add(top(), right());
            add(left(), bottom());
          } else {
            add(left(), top());
            add(right(), bottom());
          }
          break;
        default: // 10: top-right and bottom-left inside
          if (centreInside) {
            add(left(), top());
            add(right(), bottom());
          } else {
            add(top(), right());
            add(left(), bottom());
          }
      }
    }
  }
  return segments;
}

const distanceToSegment = (px: number, py: number, s: Segment): number => {
  const dx = s.x1 - s.x0;
  const dy = s.y1 - s.y0;
  const length2 = dx * dx + dy * dy;
  const t = length2 === 0 ? 0 : Math.min(1, Math.max(0, ((px - s.x0) * dx + (py - s.y0) * dy) / length2));
  return Math.hypot(px - (s.x0 + t * dx), py - (s.y0 + t * dy));
};

/** The segments in screen coordinates. */
export function toScreen(segments: readonly Segment[], view: View): Segment[] {
  return segments.map((s) => ({
    x0: (s.x0 - view.originX) * view.zoom,
    y0: (s.y0 - view.originY) * view.zoom,
    x1: (s.x1 - view.originX) * view.zoom,
    y1: (s.y1 - view.originY) * view.zoom,
  }));
}

/**
 * The oracle: the coverage of the ants line over a `screenWidth x screenHeight` screen, row-major, 0..1, from
 * the distance of each pixel centre to the isoline of the mask.
 */
export function antsLineCoverage(
  mask: Mask,
  view: View,
  screenWidth: number,
  screenHeight: number,
  options: AntsOptions = {}
): Float32Array {
  const lineWidth = options.lineWidth ?? ANTS_LINE_WIDTH;
  // A pixel centre within `lineWidth / 2 + 1/2` of a segment has coverage; as indices, floor/ceil of this reach are exact.
  const reach = lineWidth / 2;
  const distance = new Float32Array(screenWidth * screenHeight).fill(Number.POSITIVE_INFINITY);
  for (const s of toScreen(maskIsoline(mask, options.level ?? 0.5), view)) {
    const x0 = Math.max(0, Math.floor(Math.min(s.x0, s.x1) - reach));
    const x1 = Math.min(screenWidth - 1, Math.ceil(Math.max(s.x0, s.x1) + reach));
    const y0 = Math.max(0, Math.floor(Math.min(s.y0, s.y1) - reach));
    const y1 = Math.min(screenHeight - 1, Math.ceil(Math.max(s.y0, s.y1) + reach));
    for (let sy = y0; sy <= y1; sy++) {
      for (let sx = x0; sx <= x1; sx++) {
        const d = distanceToSegment(sx + 0.5, sy + 0.5, s);
        if (d < distance[sy * screenWidth + sx]!) distance[sy * screenWidth + sx] = d;
      }
    }
  }
  return distance.map((d) => lineCoverage(d, lineWidth)); // no segment: infinite distance, coverage 0
}

/**
 * Whether the line is too small to read at this zoom: its screen extent is under `minimum` pixels in both
 * directions (a selection under 3 px). The caller then draws a minimum marker of `minimum` pixels centred on
 * the line, so a small selection is never invisible or a blot.
 */
export function needsMinimumMarker(mask: Mask, view: View, minimum = 3, level = 0.5): boolean {
  const segments = toScreen(maskIsoline(mask, level), view);
  if (segments.length === 0) return false;
  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const s of segments) {
    for (const [x, y] of [
      [s.x0, s.y0],
      [s.x1, s.y1],
    ] as const) {
      xMin = Math.min(xMin, x);
      xMax = Math.max(xMax, x);
      yMin = Math.min(yMin, y);
      yMax = Math.max(yMax, y);
    }
  }
  return xMax - xMin < minimum && yMax - yMin < minimum;
}

/**
 * The total coverage across a line, perpendicular to it: the width of the line in pixels as seen by the eye.
 * `along` selects a column for a horizontal line (`axis: 'y'`) or a row for a vertical one (`axis: 'x'`).
 */
export function crossSectionWidth(
  coverage: Float32Array,
  screenWidth: number,
  screenHeight: number,
  axis: 'x' | 'y',
  along: number,
  from = 0,
  to = axis === 'x' ? screenWidth : screenHeight
): number {
  let sum = 0;
  for (let k = from; k < to; k++)
    sum += axis === 'x' ? coverage[along * screenWidth + k]! : coverage[k * screenWidth + along]!;
  return sum;
}

// ---------------------------------------------------------------------------------------------
// Ants phase and redraw policy

/**
 * Whether the screen pixel `(sx, sy)` is on a dark dash (true) or a light one. The stripes run along the
 * anti-diagonal (pixels with the same `sx + sy` are the same shade), so that they cross a line of any
 * direction and march along it; the period is `dash + gap` screen pixels measured across the stripes, and the
 * pattern advances by `offset` pixels. A dash is `dash` pixels of each period.
 */
export function antsDashIsDark(sx: number, sy: number, offset: number, dash = ANTS_DASH, gap = ANTS_GAP): boolean {
  const period = dash + gap;
  const along = (sx + 0.5 + sy + 0.5) / Math.SQRT2 - offset;
  const phase = ((along % period) + period) % period;
  return phase < dash;
}

export type RedrawState = Readonly<{
  /** The overlay is on screen: a selection exists and the canvas is not hidden. */
  visible: boolean;
  /** The window or tab has focus. */
  focused: boolean;
  /** `prefers-reduced-motion: reduce`. */
  reducedMotion: boolean;
  /** Seconds since the last pointer, key or view change. */
  idleSeconds: number;
}>;

export type RedrawPolicy = Readonly<{
  /** Seconds of inactivity after which the animation stops and the ants are drawn static. Default 30. */
  idleLimitSeconds?: number;
}>;

export type RedrawDecision =
  /** Draw every frame, advancing the dash offset by `ANTS_SPEED` CSS px. */
  | 'animate'
  /** Draw once, with dashes at a fixed offset, and redraw only when the view or selection changes. */
  | 'static'
  /** Draw nothing and schedule nothing. */
  | 'none';

/**
 * Whether to animate. Only a visible selection in a focused window that is not idle animates; reduced motion,
 * a lost focus or idleness draw the dashes static; nothing visible draws nothing.
 */
export function antsRedrawDecision(state: RedrawState, policy: RedrawPolicy = {}): RedrawDecision {
  if (!state.visible) return 'none';
  if (state.reducedMotion || !state.focused) return 'static';
  const limit = policy.idleLimitSeconds ?? 30;
  if (!(state.idleSeconds < limit)) return 'static';
  return 'animate';
}

// ---------------------------------------------------------------------------------------------
// Hover tint

/** The hover fill colour, 8-bit sRGB, and its alpha; the stroke is the same colour at full alpha, 2 px wide. */
export const HOVER_COLOR = Object.freeze({ r: 255, g: 30, b: 138 });
export const HOVER_FILL_ALPHA = 0.35;
export const HOVER_STROKE_PX = 2;

const linear = (channel: number): number => {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

/** WCAG relative luminance of an 8-bit sRGB colour. */
export function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG contrast ratio between two relative luminances, at least 1. */
export function contrastRatio(a: number, b: number): number {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}

/** The contrast of the opaque hover stroke against a backdrop of the given relative luminance. */
export function hoverStrokeContrast(backdropLuminance: number): number {
  return contrastRatio(relativeLuminance(HOVER_COLOR.r, HOVER_COLOR.g, HOVER_COLOR.b), backdropLuminance);
}

/**
 * The backdrop luminances (0..1) over which the hover stroke contrasts by less than `minimum` (WCAG 1.4.11
 * asks 3:1 for the parts of a control needed to identify it), as `[low, high]`, or null when it never does.
 */
export function hoverWeakBackdrops(minimum = 3): [number, number] | null {
  const own = relativeLuminance(HOVER_COLOR.r, HOVER_COLOR.g, HOVER_COLOR.b);
  // contrast >= minimum above: (b + .05) >= minimum (own + .05); below: (own + .05) >= minimum (b + .05).
  const low = Math.max(0, (own + 0.05) / minimum - 0.05);
  const high = Math.min(1, minimum * (own + 0.05) - 0.05);
  return low < high ? [low, high] : null;
}

/** The hover fill composited over an opaque 8-bit backdrop, each channel in sRGB as Canvas2D does it, unrounded. */
export function hoverFill(backdrop: Readonly<{ r: number; g: number; b: number }>): {
  r: number;
  g: number;
  b: number;
} {
  const mix = (over: number, under: number): number => HOVER_FILL_ALPHA * over + (1 - HOVER_FILL_ALPHA) * under;
  return { r: mix(HOVER_COLOR.r, backdrop.r), g: mix(HOVER_COLOR.g, backdrop.g), b: mix(HOVER_COLOR.b, backdrop.b) };
}

/**
 * The least, over all backdrop luminances, of the better contrast of a black and a white dash: the ants are
 * two-tone so that one of them reads on any backdrop. About 4.6, at a backdrop luminance of about 0.18.
 */
export function antsWorstCaseContrast(): number {
  let worst = Infinity;
  for (let k = 0; k <= 1000; k++) {
    const b = k / 1000;
    worst = Math.min(worst, Math.max(contrastRatio(1, b), contrastRatio(0, b)));
  }
  return worst;
}
