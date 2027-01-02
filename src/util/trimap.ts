/**
 * Signed distance field, smart-radius trimap and Refine Hair brush painting for the matting solver.
 * Section 3 of the "Browser-Native Select & Mask, Refine Hair Matting & Color Decontamination" spec.
 * New util, CPU reference, no callers, no GPU (the spec's WebGPU jump flooding is not reproduced; the
 * spec itself offers the linear-time Felzenszwalb envelope as the CPU path, which is exact).
 *
 * SIGNED DISTANCE. `signedDistanceField` is the EXACT Euclidean distance (Felzenszwalb and
 * Huttenlocher parabola envelope, O(N)). A pixel is inside when its value is >= `threshold`
 * (default 0.5, so a tie goes to the foreground). phi < 0 inside, phi > 0 outside, measured from the
 * pixel centre to the nearest pixel centre of the other class minus 0.5, so a straight edge between
 * two pixel columns gives phi = -0.5 and +0.5 for the two columns next to it. A mask with no
 * boundary (all inside or all outside) has no contour to measure from: phi is +-(width + height).
 * Jump flooding is only approximate (it can leave a few pixels with a wrong nearest seed); this one
 * is not.
 *
 * SMART RADIUS (spec: "Measure local 9x9 Oklab gradient variance ... sharp hard edges receive 1.5 px,
 * diffuse boundaries expand up to smartRadiusPx"). The spec gives no formula, so this is a documented
 * choice: the 2x2 structure tensor J of the plane's gradient over a (2w+1)^2 window gives the energy
 * e = trace(J) and the coherence c = ((Jxx - Jyy)^2 + 4 Jxy^2) / e^2 in [0, 1] (1 = one direction,
 * a clean edge; 0 = isotropic, hair or fur). The band is
 *     R = lo + (maxRadius - lo) * (1 - c) * smoothstep(0, energyScale, e)
 * so a flat region stays at the tight radius (nothing to refine), a clean edge stays tight, and a
 * textured boundary expands. A caller passes Oklab L (or any luminance-like plane); chroma-only
 * boundaries need the a/b planes added by the caller.
 * The spec evaluates R at the pixel itself, which is what `buildTrimap` does: a textured interior
 * region therefore stays Unknown out to maxRadius from the contour even when it is far from the
 * actual edge. That is bounded by maxRadius but wider than "along the boundary"; see the review notes.
 */

import { TRIMAP_BACKGROUND, TRIMAP_FOREGROUND, TRIMAP_UNKNOWN } from './matting-laplacian.ts';

const INFINITY_SQUARED = 1e20;

const assertSize = (length: number, width: number, height: number, name: string): void => {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError('trimap: width and height must be non-negative integers');
  }
  if (length !== width * height) throw new RangeError(`trimap: ${name} length must be width * height`);
};

/** One-dimensional squared distance transform of `f` (Felzenszwalb and Huttenlocher 2012). */
const distanceTransform1d = (f: Float64Array, n: number, out: Float64Array, v: Int32Array, z: Float64Array): void => {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const dq = q - v[k];
    out[q] = dq * dq + f[v[k]];
  }
};

/** The buffers one distance pass needs. The two passes of a signed distance field share one set. */
interface DistanceScratch {
  grid: Float64Array;
  f: Float64Array;
  d: Float64Array;
  v: Int32Array;
  z: Float64Array;
}

/** Fills `grid` with the squared distance from every pixel to the nearest pixel of the `targetClass` side. */
const squaredDistanceTo = (
  inside: Uint8Array,
  targetClass: boolean,
  width: number,
  height: number,
  { grid, f, d, v, z }: DistanceScratch
): void => {
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) f[y] = Boolean(inside[y * width + x]) === targetClass ? 0 : INFINITY_SQUARED;
    distanceTransform1d(f, height, d, v, z);
    for (let y = 0; y < height; y++) grid[y * width + x] = d[y];
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) f[x] = grid[y * width + x];
    distanceTransform1d(f, width, d, v, z);
    for (let x = 0; x < width; x++) grid[y * width + x] = d[x];
  }
};

/** Exact signed distance to the `threshold` contour of the coarse selection (negative inside). */
export const signedDistanceField = (
  selection: ArrayLike<number>,
  width: number,
  height: number,
  threshold = 0.5
): Float32Array => {
  assertSize(selection.length, width, height, 'selection');
  const count = width * height;
  const inside = new Uint8Array(count);
  let insideCount = 0;
  for (let i = 0; i < count; i++) {
    if (selection[i] >= threshold) {
      inside[i] = 1;
      insideCount++;
    }
  }
  const phi = new Float32Array(count);
  if (count === 0) return phi;
  const far = width + height;
  if (insideCount === 0) return phi.fill(far);
  if (insideCount === count) return phi.fill(-far);
  const size = Math.max(width, height);
  const scratch: DistanceScratch = {
    grid: new Float64Array(count),
    f: new Float64Array(size),
    d: new Float64Array(size),
    v: new Int32Array(size),
    z: new Float64Array(size + 1),
  };
  // A pixel only needs its distance to the other class, so one grid serves both sides in turn.
  squaredDistanceTo(inside, true, width, height, scratch);
  for (let i = 0; i < count; i++) if (!inside[i]) phi[i] = Math.sqrt(scratch.grid[i]) - 0.5;
  squaredDistanceTo(inside, false, width, height, scratch);
  for (let i = 0; i < count; i++) if (inside[i]) phi[i] = -(Math.sqrt(scratch.grid[i]) - 0.5);
  return phi;
};

export interface SmartRadiusOptions {
  /** Tight radius for clean edges, in pixels. Default 1.5. */
  minRadius?: number;
  /** Upper bound for diffuse boundaries (the spec's `smartRadiusPx`). */
  maxRadius: number;
  /** Half-size of the gradient window; 4 gives the spec's 9x9. */
  windowRadius?: number;
  /** Gradient energy at which a boundary counts as fully textured. Default 0.01. */
  energyScale?: number;
}

const smoothstep01 = (edge0: number, edge1: number, x: number): number => {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

/** Per-pixel band radius in [min(minRadius, maxRadius), maxRadius] from the local gradient structure. */
export const smartRadiusMap = (
  plane: ArrayLike<number>,
  width: number,
  height: number,
  options: SmartRadiusOptions
): Float32Array => {
  assertSize(plane.length, width, height, 'plane');
  const count = width * height;
  const maxRadius = Math.max(0, options.maxRadius);
  const lo = Math.min(options.minRadius ?? 1.5, maxRadius);
  const windowRadius = Math.max(0, Math.floor(options.windowRadius ?? 4));
  const energyScale = options.energyScale ?? 0.01;
  const out = new Float32Array(count).fill(lo);
  if (count === 0 || maxRadius <= lo) return out;

  const at = (x: number, y: number): number =>
    plane[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))];
  const ixx = new Float64Array(count);
  const ixy = new Float64Array(count);
  const iyy = new Float64Array(count);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const gx = (at(x + 1, y) - at(x - 1, y)) / 2;
      const gy = (at(x, y + 1) - at(x, y - 1)) / 2;
      const i = y * width + x;
      ixx[i] = gx * gx;
      ixy[i] = gx * gy;
      iyy[i] = gy * gy;
    }
  }
  // The window mean of `plane`, written back into it: the vertical pass reads only `tmp`.
  const tmp = new Float64Array(count);
  const box = (source: Float64Array): void => {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sum = 0;
        let n = 0;
        for (let k = -windowRadius; k <= windowRadius; k++) {
          const xx = x + k;
          if (xx < 0 || xx >= width) continue;
          sum += source[y * width + xx];
          n++;
        }
        tmp[y * width + x] = sum / n;
      }
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sum = 0;
        let n = 0;
        for (let k = -windowRadius; k <= windowRadius; k++) {
          const yy = y + k;
          if (yy < 0 || yy >= height) continue;
          sum += tmp[yy * width + x];
          n++;
        }
        source[y * width + x] = sum / n;
      }
    }
  };
  box(ixx);
  box(ixy);
  box(iyy);
  for (let i = 0; i < count; i++) {
    const energy = ixx[i] + iyy[i];
    if (!(energy > 1e-12)) continue;
    const difference = ixx[i] - iyy[i];
    const coherence = Math.min(1, (difference * difference + 4 * ixy[i] * ixy[i]) / (energy * energy));
    out[i] = lo + (maxRadius - lo) * (1 - coherence) * smoothstep01(0, energyScale, energy);
  }
  return out;
};

/** Trimap from a signed distance field and a band radius (a number, or one value per pixel). */
export const buildTrimap = (
  phi: ArrayLike<number>,
  width: number,
  height: number,
  radius: number | ArrayLike<number>
): Uint8Array => {
  assertSize(phi.length, width, height, 'phi');
  if (typeof radius !== 'number' && radius.length !== phi.length) {
    throw new RangeError('trimap: radius map length must be width * height');
  }
  const trimap = new Uint8Array(phi.length);
  for (let i = 0; i < phi.length; i++) {
    const r = typeof radius === 'number' ? radius : radius[i];
    trimap[i] = phi[i] < -r ? TRIMAP_FOREGROUND : phi[i] > r ? TRIMAP_BACKGROUND : TRIMAP_UNKNOWN;
  }
  return trimap;
};

export interface DirtyRect {
  readonly x0: number;
  readonly y0: number;
  /** Exclusive. */
  readonly x1: number;
  readonly y1: number;
}

/**
 * One Refine Hair dab. `unknown` marks the disc as Unknown; `restore` (Alt) puts it back to
 * Definite FG or BG by the side of the original contour (`phi` < 0 is foreground). The trimap is
 * edited in place; the return value is the bounding box of the pixels that actually changed (what an
 * incremental solve needs), or null if nothing changed.
 */
export const paintTrimap = (
  trimap: Uint8Array,
  phi: ArrayLike<number>,
  width: number,
  height: number,
  centreX: number,
  centreY: number,
  radius: number,
  mode: 'unknown' | 'restore'
): DirtyRect | null => {
  assertSize(trimap.length, width, height, 'trimap');
  assertSize(phi.length, width, height, 'phi');
  // A radius must be a finite positive number BEFORE anything is written. `Infinity` passes `radius > 0`, clips the box
  // to the whole raster and `d² > Infinity` is never true, so one bad value used to repaint every cell and report the
  // whole bounds; a string or array was coerced into a working radius and a bigint threw. Number.isFinite does not
  // coerce, so all of those are refused the same way as NaN, zero and negative: null, no write.
  if (!Number.isFinite(radius) || !(radius > 0) || !Number.isFinite(centreX) || !Number.isFinite(centreY)) return null;
  const x0 = Math.max(0, Math.floor(centreX - radius));
  const x1 = Math.min(width - 1, Math.ceil(centreX + radius));
  const y0 = Math.max(0, Math.floor(centreY - radius));
  const y1 = Math.min(height - 1, Math.ceil(centreY + radius));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - centreX;
      const dy = y + 0.5 - centreY;
      if (dx * dx + dy * dy > radius * radius) continue;
      const i = y * width + x;
      const next = mode === 'unknown' ? TRIMAP_UNKNOWN : phi[i] < 0 ? TRIMAP_FOREGROUND : TRIMAP_BACKGROUND;
      if (trimap[i] === next) continue;
      trimap[i] = next;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  return minX === Infinity ? null : { x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1 };
};
