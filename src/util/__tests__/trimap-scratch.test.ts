import { describe, expect, it, vi } from 'vitest';

import { signedDistanceField, smartRadiusMap, type SmartRadiusOptions } from '../trimap.ts';

// PEWORK-2336: the two functions reuse their scratch buffers. The oracle below is the code as it was before, and
// every output must match it bit for bit.

const INFINITY_SQUARED = 1e20;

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

/** Squared distance from every pixel to the nearest pixel whose `target` byte is 1. */
const squaredDistanceTo = (target: Uint8Array, width: number, height: number): Float64Array => {
  const size = Math.max(width, height);
  const f = new Float64Array(size);
  const d = new Float64Array(size);
  const v = new Int32Array(size);
  const z = new Float64Array(size + 1);
  const grid = new Float64Array(width * height);
  for (let i = 0; i < grid.length; i++) grid[i] = target[i] ? 0 : INFINITY_SQUARED;
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) f[y] = grid[y * width + x];
    distanceTransform1d(f, height, d, v, z);
    for (let y = 0; y < height; y++) grid[y * width + x] = d[y];
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) f[x] = grid[y * width + x];
    distanceTransform1d(f, width, d, v, z);
    for (let x = 0; x < width; x++) grid[y * width + x] = d[x];
  }
  return grid;
};

/** Exact signed distance to the `threshold` contour of the coarse selection (negative inside). */
const oldSignedDistanceField = (
  selection: ArrayLike<number>,
  width: number,
  height: number,
  threshold = 0.5
): Float32Array => {
  const count = width * height;
  const inside = new Uint8Array(count);
  const outside = new Uint8Array(count);
  let insideCount = 0;
  for (let i = 0; i < count; i++) {
    if (selection[i] >= threshold) {
      inside[i] = 1;
      insideCount++;
    } else {
      outside[i] = 1;
    }
  }
  const phi = new Float32Array(count);
  if (count === 0) return phi;
  const far = width + height;
  if (insideCount === 0) return phi.fill(far);
  if (insideCount === count) return phi.fill(-far);
  const toInside = squaredDistanceTo(inside, width, height);
  const toOutside = squaredDistanceTo(outside, width, height);
  for (let i = 0; i < count; i++) {
    phi[i] = inside[i] ? -(Math.sqrt(toOutside[i]) - 0.5) : Math.sqrt(toInside[i]) - 0.5;
  }
  return phi;
};

const smoothstep01 = (edge0: number, edge1: number, x: number): number => {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

/** Per-pixel band radius in [min(minRadius, maxRadius), maxRadius] from the local gradient structure. */
const oldSmartRadiusMap = (
  plane: ArrayLike<number>,
  width: number,
  height: number,
  options: SmartRadiusOptions
): Float32Array => {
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
  const box = (source: Float64Array): Float64Array => {
    const tmp = new Float64Array(count);
    const result = new Float64Array(count);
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
        result[y * width + x] = sum / n;
      }
    }
    return result;
  };
  const jxx = box(ixx);
  const jxy = box(ixy);
  const jyy = box(iyy);
  for (let i = 0; i < count; i++) {
    const energy = jxx[i] + jyy[i];
    if (!(energy > 1e-12)) continue;
    const difference = jxx[i] - jyy[i];
    const coherence = Math.min(1, (difference * difference + 4 * jxy[i] * jxy[i]) / (energy * energy));
    out[i] = lo + (maxRadius - lo) * (1 - coherence) * smoothstep01(0, energyScale, energy);
  }
  return out;
};

/** Float32 bytes, so that -0, NaN and the infinities are compared exactly. */
const bytes = (a: Float32Array) => Array.from(new Uint8Array(a.buffer));

const seeded = (seed: number) => {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state / 2 ** 32;
  };
};

const SIZES = [
  [0, 0],
  [1, 1],
  [1, 9],
  [9, 1],
  [2, 2],
  [13, 7],
  [16, 16],
];
const ODD = [NaN, Infinity, -Infinity, 0, -0, 1, 0.5];

const plane = (count: number, seed: number) => {
  const random = seeded(seed);
  return Array.from({ length: count }, () => {
    const r = random();
    return r < 0.1 ? ODD[Math.floor(random() * ODD.length)] : r;
  });
};

describe('signedDistanceField after sharing one grid', () => {
  it.each(SIZES)('matches the predecessor at %ix%i', (width, height) => {
    for (let seed = 1; seed <= 12; seed++) {
      const values = plane(width * height, seed * 7 + width);
      for (const threshold of [0.5, 0, 1, 0.99, NaN, -Infinity]) {
        expect(bytes(signedDistanceField(values, width, height, threshold))).toEqual(
          bytes(oldSignedDistanceField(values, width, height, threshold))
        );
      }
    }
  });

  it('allocates one distance grid for a mixed mask and none for a flat one', () => {
    const real = Float64Array;
    const lengths: number[] = [];
    vi.stubGlobal(
      'Float64Array',
      class extends real {
        constructor(length: number) {
          super(length);
          lengths.push(length);
        }
      }
    );
    try {
      signedDistanceField(new Float32Array(35), 7, 5);
      expect(lengths).toEqual([]);
      signedDistanceField([1, ...new Array(34).fill(0)], 7, 5);
      expect(lengths.filter((n) => n === 35)).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('smartRadiusMap after reusing its planes', () => {
  const options: SmartRadiusOptions[] = [
    { maxRadius: 20 },
    { maxRadius: 8, windowRadius: 0, energyScale: 0 },
    { maxRadius: 8, windowRadius: 1, minRadius: 0 },
    { maxRadius: 5, windowRadius: 50, energyScale: 0.2 },
    { maxRadius: 1 },
  ];

  it.each(SIZES)('matches the predecessor at %ix%i', (width, height) => {
    for (let seed = 1; seed <= 8; seed++) {
      const values = plane(width * height, seed * 11 + height);
      for (const option of options) {
        expect(bytes(smartRadiusMap(values, width, height, option))).toEqual(
          bytes(oldSmartRadiusMap(values, width, height, option))
        );
      }
    }
  });
});

describe('smartRadiusMap allocations', () => {
  it('keeps three gradient planes and one shared pass buffer', () => {
    const real = Float64Array;
    const lengths: number[] = [];
    vi.stubGlobal(
      'Float64Array',
      class extends real {
        constructor(length: number) {
          super(length);
          lengths.push(length);
        }
      }
    );
    try {
      smartRadiusMap(plane(35, 3), 7, 5, { maxRadius: 20 });
      expect(lengths).toEqual([35, 35, 35, 35]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
