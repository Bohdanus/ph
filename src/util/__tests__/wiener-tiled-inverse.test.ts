import { describe, expect, it } from 'vitest';

import { convolve2d, resolveBoundaryIndex } from '../convolve2d.ts';
import { fft2d, nextPowerOfTwo, psfToOtf } from '../fft2d.ts';
import type { FloatImage } from '../frequency-separation.ts';
import { gaussianPsf, identityPsf, normalizePsf, type Psf } from '../psf.ts';
import {
  DEFAULT_NOISE_TO_SIGNAL,
  defaultWienerPadding,
  wienerDeconvolve,
  wienerPaddedSize,
} from '../wiener-deconvolution.ts';
import {
  executeTiledWienerInverse,
  planTiledWienerInverse,
  TILED_WIENER_DC_POLICY,
  TILED_WIENER_GATE_MAX,
  TILED_WIENER_GATE_RMS,
  TILED_WIENER_INVERSE_ALGORITHM,
  TILED_WIENER_MAX_SIDE,
  TILED_WIENER_NOISE_TO_SIGNAL_MAX,
  TILED_WIENER_NOISE_TO_SIGNAL_MIN,
  TILED_WIENER_PSF_MAX_DIMENSION,
  TILED_WIENER_SUPPORT_RADIUS_DEFAULT,
  TILED_WIENER_SUPPORT_RADIUS_MAX,
  TILED_WIENER_SUPPORT_RADIUS_MIN,
  TILED_WIENER_TAIL_BOUND_LIMIT,
  TILED_WIENER_TILE_CORE_DEFAULT,
  TILED_WIENER_TILE_CORE_MAX,
  TILED_WIENER_TILE_CORE_MIN,
  TiledWienerError,
  tiledWienerKernelGrid,
  tiledWienerTileRect,
  type TiledWienerErrorCode,
  type TiledWienerOptions,
  type TiledWienerPlan,
} from '../wiener-tiled-inverse.ts';
import {
  asymPsf,
  buildImage,
  caseById,
  CASES,
  harnessPadding,
  IMAGE_IDS,
  MEASURE_CORE,
  measure,
  regionCounts,
  regionRows,
  REGIONS,
  rowGate,
  texture,
  type CaseId,
  type ImageId,
  type MeasureRow,
} from './wiener-tiled-inverse.fixtures.ts';

// Frozen gates, written as literals (the constants test pins the module's values to the same literals).
const GATE_MAX = 2 ** -9;
const GATE_RMS = 2 ** -10;
const TAU = 2 ** -10;

// ---------------------------------------------------------------------------------------------------------
// Independent references (written from the design formulas, not from the module).

/** Inverse response on G = nextPowerOfTwo(8R + 1), read at signed offsets. */
const inverseResponse = (psf: Psf, K: number, G: number): ((dx: number, dy: number) => number) => {
  const { re, im } = psfToOtf(psf, G, G, 'convolution');
  for (let i = 0; i < re.length; i++) {
    const hr = re[i];
    const hi = im[i];
    const den = hr * hr + hi * hi + K;
    re[i] = hr / den;
    im[i] = -hi / den;
  }
  fft2d(re, im, G, G, { inverse: true });
  return (dx, dy) => re[(((dy % G) + G) % G) * G + (((dx % G) + G) % G)];
};

/** Sum of |g| outside the (2R+1)^2 support on a G x G grid, raster order. */
const independentTail = (psf: Psf, K: number, R: number, G: number): number => {
  const g = inverseResponse(psf, K, G);
  let t = 0;
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      const dy = y < G / 2 ? y : y - G;
      const dx = x < G / 2 ? x : x - G;
      if (Math.max(Math.abs(dx), Math.abs(dy)) > R) t += Math.abs(g(dx, dy));
    }
  }
  return t;
};

/** Mean of the oracle's padded reflect grid by separable visit counts. */
const referenceMu = (img: FloatImage, c: number, padding: number): number => {
  const { width: w, height: h, channels } = img;
  const g = wienerPaddedSize(w, h, padding);
  const offX = Math.floor((g.width - w) / 2);
  const offY = Math.floor((g.height - h) / 2);
  const colCount = new Float64Array(w);
  const rowCount = new Float64Array(h);
  for (let X = 0; X < g.width; X++) colCount[resolveBoundaryIndex(X - offX, w, 'reflect')] += 1;
  for (let Y = 0; Y < g.height; Y++) rowCount[resolveBoundaryIndex(Y - offY, h, 'reflect')] += 1;
  let sum = 0;
  for (let y = 0; y < h; y++) {
    let r = 0;
    for (let x = 0; x < w; x++) r += colCount[x] * img.data[(y * w + x) * channels + c];
    sum += rowCount[y] * r;
  }
  return sum / (g.width * g.height);
};

/** Brute force: materialise the oracle's padded reflect grid and average it. */
const bruteGridMean = (img: FloatImage, c: number, padding: number): number => {
  const { width: w, height: h, channels } = img;
  const g = wienerPaddedSize(w, h, padding);
  const offX = Math.floor((g.width - w) / 2);
  const offY = Math.floor((g.height - h) / 2);
  const grid = new Float64Array(g.width * g.height);
  for (let Y = 0; Y < g.height; Y++) {
    for (let X = 0; X < g.width; X++) {
      const sx = resolveBoundaryIndex(X - offX, w, 'reflect');
      const sy = resolveBoundaryIndex(Y - offY, h, 'reflect');
      grid[Y * g.width + X] = img.data[(sy * w + sx) * channels + c];
    }
  }
  let s = 0;
  for (const v of grid) s += v;
  return s / grid.length;
};

/** Untiled reference FIR: per pixel, per tap, through resolveBoundaryIndex. */
const referenceFir = (
  img: FloatImage,
  psf: Psf,
  K: number,
  R: number,
  padding: number,
  strength: number,
  alpha: number | null
): Float32Array => {
  const { width: w, height: h, channels } = img;
  const G = nextPowerOfTwo(8 * R + 1);
  const g = inverseResponse(psf, K, G);
  const S = 2 * R + 1;
  const taps = new Float64Array(S * S);
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) taps[(dy + R) * S + (dx + R)] = g(dx, dy);
  const out = new Float32Array(img.data.length);
  for (let c = 0; c < channels; c++) {
    if (c === alpha) {
      for (let p = c; p < out.length; p += channels) out[p] = img.data[p];
      continue;
    }
    const mu = referenceMu(img, c, padding);
    // sys[dy + R] / sxs[dx + R]: the reflect-resolved source row / column of (x - dx, y - dy).
    const sys = new Int32Array(S);
    const sxs = new Int32Array(S);
    for (let y = 0; y < h; y++) {
      for (let dy = -R; dy <= R; dy++) sys[dy + R] = resolveBoundaryIndex(y - dy, h, 'reflect');
      for (let x = 0; x < w; x++) {
        for (let dx = -R; dx <= R; dx++) sxs[dx + R] = resolveBoundaryIndex(x - dx, w, 'reflect');
        let acc = 0;
        for (let dy = -R; dy <= R; dy++) {
          const rowBase = sys[dy + R] * w;
          for (let dx = -R; dx <= R; dx++) {
            acc += taps[(dy + R) * S + (dx + R)] * (img.data[(rowBase + sxs[dx + R]) * channels + c] - mu);
          }
        }
        const p = (y * w + x) * channels + c;
        const original = img.data[p];
        out[p] = original + strength * (mu + acc - original);
      }
    }
  }
  return out;
};

// ---------------------------------------------------------------------------------------------------------
// Helpers.

const codeOf = (fn: () => unknown): TiledWienerErrorCode | 'none' | 'other' => {
  try {
    fn();
    return 'none';
  } catch (e) {
    return e instanceof TiledWienerError ? e.code : 'other';
  }
};

const errorOf = (fn: () => unknown): TiledWienerError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof TiledWienerError) return e;
    throw e;
  }
  throw new Error('expected a TiledWienerError');
};

const bitEqual = (a: ArrayLike<number>, b: ArrayLike<number>): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
};

const firstDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return i;
  return -1;
};

type SpiedCtor = 'Float32Array' | 'Float64Array' | 'Int32Array' | 'Uint32Array';
interface Allocation {
  readonly type: SpiedCtor;
  readonly length: number;
  readonly bytes: number;
}

/** Runs `fn` with the four typed-array constructors wrapped in a recording proxy; restores them in finally. */
const withAllocationSpy = (fn: () => unknown): { allocations: Allocation[]; error: unknown; result: unknown } => {
  const g = globalThis as unknown as Record<SpiedCtor, unknown>;
  const names: SpiedCtor[] = ['Float32Array', 'Float64Array', 'Int32Array', 'Uint32Array'];
  const originals = names.map((n) => g[n]);
  const allocations: Allocation[] = [];
  names.forEach((name, k) => {
    const target = originals[k] as new (...args: unknown[]) => ArrayBufferView & { length: number };
    g[name] = new Proxy(target, {
      construct(t, args) {
        const o = Reflect.construct(t, args, t) as ArrayBufferView & { length: number };
        allocations.push({ type: name, length: o.length, bytes: o.byteLength });
        return o;
      },
    });
  });
  let error: unknown;
  let result: unknown;
  try {
    result = fn();
  } catch (e) {
    error = e;
  } finally {
    names.forEach((name, k) => {
      g[name] = originals[k];
    });
  }
  return { allocations, error, result };
};

/** An AbortSignal stand-in whose `aborted` getter counts reads and turns true from read `abortAt` on. */
const countingSignal = (abortAt = Infinity): { signal: AbortSignal; reads: () => number } => {
  let n = 0;
  const signal = {
    get aborted() {
      n++;
      return n >= abortAt;
    },
  } as unknown as AbortSignal;
  return { signal, reads: () => n };
};

const nextUpFloat32 = (v: number): number => {
  const f = new Float32Array([v]);
  const u = new Uint32Array(f.buffer);
  u[0] += 1;
  return f[0];
};

const SHAPE_97 = { width: 97, height: 61, channels: 1 };

// Memoised measurement runs and reference FIR outputs (identical inputs across tests).
const measured = new Map<string, ReturnType<typeof measure>>();
const measuredRun = (c: CaseId, i: ImageId, strength = 1): ReturnType<typeof measure> => {
  const key = `${c}/${i}/${strength}`;
  let r = measured.get(key);
  if (!r) {
    r = measure(c, i, strength);
    measured.set(key, r);
  }
  return r;
};
const references = new Map<string, Float32Array>();
const referenceFor = (c: CaseId, i: ImageId, strength = 1): Float32Array => {
  const key = `${c}/${i}/${strength}`;
  let r = references.get(key);
  if (!r) {
    const tc = caseById(c);
    const psf = tc.psf();
    const fx = buildImage(i, psf);
    r = referenceFir(
      fx.image,
      psf,
      tc.noiseToSignal,
      tc.supportRadius,
      harnessPadding(psf, tc.supportRadius),
      strength,
      fx.alphaChannel
    );
    references.set(key, r);
  }
  return r;
};

const runCase = (c: CaseId, i: ImageId, core: number, strength = 1): Float32Array => {
  const tc = caseById(c);
  const psf = tc.psf();
  const fx = buildImage(i, psf);
  return executeTiledWienerInverse(fx.image, psf, {
    noiseToSignal: tc.noiseToSignal,
    supportRadius: tc.supportRadius,
    tileCore: core,
    padding: harnessPadding(psf, tc.supportRadius),
    alphaChannel: fx.alphaChannel,
    strength,
  }).image.data;
};

const assertGates = (rows: readonly MeasureRow[]): void => {
  for (const row of rows) {
    const g = rowGate(row, GATE_MAX, GATE_RMS);
    const where = `${row.caseId}/${row.imageId}/s${row.strength}/ch${row.channel}/${row.region}: max ${row.max} rms ${row.rms} tail ${row.tailBound}`;
    expect(g.maxOk, where).toBe(true);
    expect(g.rmsOk, where).toBe(true);
    expect(g.boundOk, where).toBe(true);
  }
};

// ---------------------------------------------------------------------------------------------------------

describe('contract', () => {
  it('constants have their frozen values', () => {
    expect(TILED_WIENER_INVERSE_ALGORITHM).toBe(1);
    expect(TILED_WIENER_DC_POLICY).toBe('oracle-grid-mean');
    expect(TILED_WIENER_NOISE_TO_SIGNAL_MIN).toBe(1e-3);
    expect(TILED_WIENER_NOISE_TO_SIGNAL_MAX).toBe(1e-1);
    expect(TILED_WIENER_PSF_MAX_DIMENSION).toBe(15);
    expect(TILED_WIENER_SUPPORT_RADIUS_MIN).toBe(4);
    expect(TILED_WIENER_SUPPORT_RADIUS_MAX).toBe(32);
    expect(TILED_WIENER_SUPPORT_RADIUS_DEFAULT).toBe(16);
    expect(TILED_WIENER_TILE_CORE_MIN).toBe(16);
    expect(TILED_WIENER_TILE_CORE_MAX).toBe(256);
    expect(TILED_WIENER_TILE_CORE_DEFAULT).toBe(128);
    expect(TILED_WIENER_MAX_SIDE).toBe(65536);
    expect(TILED_WIENER_TAIL_BOUND_LIMIT).toBe(9.765625e-4);
    expect(TILED_WIENER_GATE_MAX).toBe(2 ** -9);
    expect(TILED_WIENER_GATE_RMS).toBe(2 ** -10);
    expect(DEFAULT_NOISE_TO_SIGNAL).toBe(0.01);
    expect([4, 8, 16, 24, 32].map(tiledWienerKernelGrid)).toEqual([64, 128, 256, 256, 512]);
    expect(() => tiledWienerKernelGrid(3)).toThrow(RangeError);
    expect(() => tiledWienerKernelGrid(33)).toThrow(RangeError);
    const plan = planTiledWienerInverse(SHAPE_97, asymPsf());
    expect(plan.algorithm).toBe(1);
    expect(plan.supportRadius).toBe(16);
    expect(plan.tileCore).toBe(128);
    expect(plan.noiseToSignal).toBe(0.01);
    expect(plan.kernelGrid).toBe(256);
    expect(plan.taps).toBe(33 * 33);
    expect(plan.tailBoundLimit).toBe(2 ** -10);
    expect(plan.padding).toBe(defaultWienerPadding(asymPsf()));
  });

  it('metrics report the algorithm, DC policy, boundary, radius, tiles and work done', () => {
    const img = texture(97, 61, 2, true);
    const r = executeTiledWienerInverse(img, asymPsf(), { tileCore: 32, alphaChannel: 2 });
    const m = r.metrics;
    expect(r.status).toBe('ok');
    expect(Object.isFrozen(r)).toBe(true);
    expect(Object.isFrozen(r.image)).toBe(true);
    expect(Object.isFrozen(m)).toBe(true);
    expect(m.algorithm).toBe(1);
    expect(m.dcPolicy).toBe('oracle-grid-mean');
    expect(m.boundary).toBe('reflect');
    expect(m.supportRadius).toBe(16);
    expect(m.strength).toBe(1);
    expect(m.noiseToSignal).toBe(0.01);
    expect(m.padding).toBe(defaultWienerPadding(asymPsf()));
    expect(m.taps).toBe(1089);
    expect(m.kernelGrid).toBe(256);
    expect(m.tileCore).toBe(32);
    expect([m.tilesX, m.tilesY, m.tilesProcessed]).toEqual([4, 2, 8]);
    expect(m.channelsProcessed).toBe(2);
    expect(m.workUnits).toBe(12887226);
    expect(m.workUnitsDone).toBe(m.workUnits);
    expect(m.scratchBytes).toBe(1099400);
    expect(m.outputBytes).toBe(71004);
    expect(m.tailBound).toBeGreaterThan(0);
    expect(m.tailBound).toBeLessThanOrEqual(TAU);
    expect(m.kernelSum).toBeCloseTo(1 / 1.01, 3);
    expect(m.meanGridWidth).toBe(wienerPaddedSize(97, 61, m.padding).width);
    expect(m.meanGridHeight).toBe(wienerPaddedSize(97, 61, m.padding).height);
  });
});

describe('geometry', () => {
  it('tile rects are hand-computed for 97x61 at core 32 and 48', () => {
    const p32 = planTiledWienerInverse(SHAPE_97, asymPsf(), { tileCore: 32 });
    expect([p32.tilesX, p32.tilesY, p32.tileCount]).toEqual([4, 2, 8]);
    expect(tiledWienerTileRect(p32, 0)).toEqual({ x: 0, y: 0, width: 32, height: 32 });
    expect(tiledWienerTileRect(p32, 1)).toEqual({ x: 32, y: 0, width: 32, height: 32 });
    expect(tiledWienerTileRect(p32, 3)).toEqual({ x: 96, y: 0, width: 1, height: 32 });
    expect(tiledWienerTileRect(p32, 4)).toEqual({ x: 0, y: 32, width: 32, height: 29 });
    expect(tiledWienerTileRect(p32, 7)).toEqual({ x: 96, y: 32, width: 1, height: 29 });
    const p48 = planTiledWienerInverse(SHAPE_97, asymPsf(), { tileCore: 48 });
    expect([p48.tilesX, p48.tilesY, p48.tileCount]).toEqual([3, 2, 6]);
    expect(tiledWienerTileRect(p48, 1)).toEqual({ x: 48, y: 0, width: 48, height: 48 });
    expect(tiledWienerTileRect(p48, 2)).toEqual({ x: 96, y: 0, width: 1, height: 48 });
    expect(tiledWienerTileRect(p48, 5)).toEqual({ x: 96, y: 48, width: 1, height: 13 });
    for (const bad of [-1, 6, 1.5, Number.NaN]) expect(() => tiledWienerTileRect(p48, bad)).toThrow(RangeError);
    // The rects partition the image exactly once.
    const hits = new Uint8Array(97 * 61);
    for (let i = 0; i < p32.tileCount; i++) {
      const r = tiledWienerTileRect(p32, i);
      for (let y = r.y; y < r.y + r.height; y++) for (let x = r.x; x < r.x + r.width; x++) hits[y * 97 + x]++;
    }
    expect(hits.every((v) => v === 1)).toBe(true);
  });
});

describe('harness', () => {
  it('region classifier counts match the hand count', () => {
    expect(regionCounts(97, 61, 32, 4)).toEqual({ corner: 64, border: 1136, seam: 1477, interior: 3240 });
  });
});

describe('references', () => {
  it('the separable grid mean equals the materialised oracle grid mean', () => {
    const imgs: [FloatImage, number][] = [
      [texture(13, 7, 1, false), 8],
      [texture(9, 9, 2, false), 32],
      [texture(37, 23, 1, false), 12],
      [texture(1, 61, 1, false), 16],
      [texture(61, 1, 1, false), 5],
    ];
    for (const [img, pad] of imgs) {
      for (let c = 0; c < img.channels; c++) {
        const a = referenceMu(img, c, pad);
        const b = bruteGridMean(img, c, pad);
        expect(Math.abs(a - b)).toBeLessThanOrEqual(1e-12 * Math.abs(b));
      }
    }
  });

  it('the plan tail bound equals an independent tail sum, and the grid G is wide enough', () => {
    for (const tc of CASES) {
      const psf = tc.psf();
      const plan = planTiledWienerInverse(SHAPE_97, psf, {
        noiseToSignal: tc.noiseToSignal,
        supportRadius: tc.supportRadius,
      });
      const G = nextPowerOfTwo(8 * tc.supportRadius + 1);
      expect(plan.kernelGrid).toBe(G);
      const tailG = independentTail(psf, tc.noiseToSignal, tc.supportRadius, G);
      expect(Math.abs(plan.tailBound - tailG)).toBeLessThanOrEqual(1e-12 * tailG);
      const tail2G = independentTail(psf, tc.noiseToSignal, tc.supportRadius, 2 * G);
      expect(Math.abs(tail2G - tailG), tc.id).toBeLessThanOrEqual(1e-9);
    }
  });
});

describe('execute', () => {
  // 7.1 s on a development machine. On the hosted Linux coverage shard, where every statement is instrumented, it did
  // not finish inside the 30 s default (run 50393044138, unit shard 2/4; the report records 34.4 s at the stop). The
  // 120 s budget is not a measurement of what it needs there; it is room over a figure that was cut off. The assertions
  // are unchanged.
  it('matches the reference FIR bit-exactly on every fixture and core size', () => {
    for (const tc of CASES) {
      for (const id of IMAGE_IDS) {
        const ref = referenceFor(tc.id, id);
        const out = measuredRun(tc.id, id).tiled.data;
        expect(firstDiff(out, ref), `${tc.id}/${id} core ${MEASURE_CORE}`).toBe(-1);
      }
    }
    // Other cores (including a core smaller than the radius) on the smallest fixture of each case.
    for (const tc of CASES) {
      for (const core of [16, 32, 256]) {
        expect(firstDiff(runCase(tc.id, 'I1', core), referenceFor(tc.id, 'I1')), `${tc.id}/I1 core ${core}`).toBe(-1);
      }
    }
    // Strength 0.5.
    expect(firstDiff(measuredRun('c1', 'I3', 0.5).tiled.data, referenceFor('c1', 'I3', 0.5))).toBe(-1);
    // Edge shapes: 1-pixel wide/tall, image smaller than R, odd tiny image.
    const vertical = (() => {
      const g = gaussianPsf(0.8);
      const col: number[] = [];
      for (let j = 0; j < g.height; j++) col.push(g.data[j * g.width + Math.floor(g.width / 2)]);
      return normalizePsf(1, g.height, col);
    })();
    const edges: [FloatImage, Psf, number][] = [
      [texture(1, 61, 1, false), vertical, 16],
      [texture(61, 1, 1, false), normalizePsf(5, 1, [1, 2, 4, 2, 1]), 16],
      [texture(9, 9, 1, false), gaussianPsf(0.8), 16],
      [texture(13, 7, 2, false), asymPsf(), 16],
      [texture(20, 17, 1, false), asymPsf(), 4 + 10],
    ];
    for (const [img, psf, R] of edges) {
      const padding = harnessPadding(psf, R);
      for (const core of [16, 17]) {
        const out = executeTiledWienerInverse(img, psf, { supportRadius: R, padding, tileCore: core }).image.data;
        const ref = referenceFir(img, psf, 0.01, R, padding, 1, null);
        expect(firstDiff(out, ref), `${img.width}x${img.height} core ${core}`).toBe(-1);
      }
      // ...and they agree with the oracle (harness padding) within the frozen max gate.
      const oracle = wienerDeconvolve(img, psf, { noiseToSignal: 0.01, padding }).image.data;
      const out = executeTiledWienerInverse(img, psf, { supportRadius: R, padding }).image.data;
      for (let i = 0; i < out.length; i++) expect(Math.abs(out[i] - oracle[i])).toBeLessThanOrEqual(GATE_MAX);
    }
  }, 120_000);

  it('output is bit-identical across tile cores 16, 32, 48, 64, 128 and 256', () => {
    for (const c of ['c1', 'c2'] as const) {
      for (const id of ['I1', 'I3'] as const) {
        const base = measuredRun(c, id).tiled.data;
        for (const core of [16, 32, 64, 128, 256]) {
          expect(firstDiff(runCase(c, id, core), base), `${c}/${id} core ${core}`).toBe(-1);
        }
      }
    }
  });
});

describe('gate', () => {
  it('an undersized support radius trips the frozen error gate', () => {
    const g15 = gaussianPsf(1.5);
    for (const R of [8, 12, 21]) {
      const e = errorOf(() => planTiledWienerInverse(SHAPE_97, g15, { noiseToSignal: 0.01, supportRadius: R }));
      expect(e.code).toBe('error-bound-exceeded');
      expect(e.detail?.tailBound as number).toBeGreaterThan(TAU);
      expect(e.detail?.limit).toBe(TAU);
      expect(e.detail?.supportRadius).toBe(R);
      expect(e.detail?.noiseToSignal).toBe(0.01);
    }
    expect(planTiledWienerInverse(SHAPE_97, g15, { noiseToSignal: 0.01, supportRadius: 22 }).tailBound).toBeLessThan(
      TAU
    );
    expect(codeOf(() => planTiledWienerInverse(SHAPE_97, asymPsf(), { supportRadius: 13 }))).toBe(
      'error-bound-exceeded'
    );
    expect(planTiledWienerInverse(SHAPE_97, asymPsf(), { supportRadius: 14 }).tailBound).toBeLessThan(TAU);

    // The measured gate is not vacuous: the R = 8 truncation (built by the reference) fails it.
    const R = 8;
    for (const id of ['I3', 'I1'] as const) {
      const fx = buildImage(id, g15);
      const padding = harnessPadding(g15, R);
      const ref = referenceFir(fx.image, g15, 0.01, R, padding, 1, fx.alphaChannel);
      const oracle = wienerDeconvolve(fx.image, g15, { noiseToSignal: 0.01, padding, alphaChannel: fx.alphaChannel });
      const rows = regionRows(
        { caseId: 'c2', imageId: id, strength: 1, tailBound: 0 },
        fx.image,
        { ...fx.image, data: ref },
        oracle.image,
        fx.alphaChannel,
        MEASURE_CORE,
        R
      );
      expect(rows.some((r) => !rowGate(r, GATE_MAX, GATE_RMS).maxOk)).toBe(true);
    }
  });
});

describe('controls', () => {
  it('a flat field is reproduced bit-exactly', () => {
    for (const v of [0, 0.25, Math.fround(0.3), 1, -2.5]) {
      const img: FloatImage = { width: 37, height: 23, channels: 1, data: new Float32Array(37 * 23).fill(v) };
      const out = executeTiledWienerInverse(img, asymPsf(), { tileCore: 16 }).image.data;
      expect(bitEqual(out, img.data), `value ${v}`).toBe(true);
      const oracle = wienerDeconvolve(img, asymPsf(), { padding: harnessPadding(asymPsf(), 16) }).image.data;
      for (let i = 0; i < out.length; i++) expect(Math.abs(out[i] - oracle[i])).toBeLessThanOrEqual(GATE_MAX);
    }
    const run = measuredRun('c1', 'I2');
    expect(bitEqual(run.tiled.data, run.source.data)).toBe(true);
  });

  it('strength 0 is an exact bypass', () => {
    const img = texture(37, 23, 2, false);
    const data = new Float32Array(img.data);
    data[5] = Number.NaN;
    const src: FloatImage = { ...img, data };
    const psf = asymPsf();
    const { allocations, result, error } = withAllocationSpy(() =>
      executeTiledWienerInverse(src, psf, { strength: 0 })
    );
    expect(error).toBeUndefined();
    const r = result as ReturnType<typeof executeTiledWienerInverse>;
    expect(r.status).toBe('bypass');
    expect(bitEqual(r.image.data, src.data)).toBe(true);
    expect(Number.isNaN(r.image.data[5])).toBe(true);
    expect(r.image.data).not.toBe(src.data);
    expect(r.metrics.workUnits).toBe(0);
    expect(r.metrics.workUnitsDone).toBe(0);
    expect(r.metrics.scratchBytes).toBe(0);
    expect(r.metrics.channelsProcessed).toBe(0);
    expect(allocations.filter((a) => a.type !== 'Float32Array')).toEqual([]);
    const plan = planTiledWienerInverse(src, asymPsf(), { strength: 0 });
    expect(plan.kind).toBe('bypass');
    expect([plan.scratchBytes, plan.workUnits, plan.tailBound]).toEqual([0, 0, 0]);
    expect(plan.outputBytes).toBe(37 * 23 * 2 * 4);
    // The bypass skips kernel-too-large (like the oracle) but not the option and domain checks.
    const tiny: FloatImage = { width: 3, height: 3, channels: 1, data: new Float32Array(9) };
    expect(executeTiledWienerInverse(tiny, asymPsf(), { strength: 0 }).status).toBe('bypass');
    expect(codeOf(() => planTiledWienerInverse(tiny, asymPsf(), { strength: 0, noiseToSignal: 0 }))).toBe(
      'unsupported-noise-to-signal'
    );
  });

  it('strength 0.5 agrees with the oracle within the gate', () => {
    const run = measuredRun('c1', 'I3', 0.5);
    assertGates(run.rows);
    const m = executeTiledWienerInverse(texture(37, 23, 1, false), asymPsf(), { strength: 0.5, tileCore: 16 }).metrics;
    expect(m.strength).toBe(0.5);
    expect(planTiledWienerInverse(SHAPE_97, asymPsf(), { strength: 0.5 }).strength).toBe(0.5);
    const full = measuredRun('c1', 'I3');
    // It really is a blend: halfway between the source and the full-strength output (to Float32 rounding).
    for (let i = 0; i < run.tiled.data.length; i += 4) {
      const mid = (run.source.data[i] + full.tiled.data[i]) / 2;
      expect(Math.abs(run.tiled.data[i] - mid)).toBeLessThanOrEqual(1e-6);
    }
  });

  it('alpha passes through bit-exactly and is not filtered', () => {
    const run = measuredRun('c1', 'I3');
    let changed = 0;
    for (let i = 0; i < run.source.data.length; i++) {
      if (i % 4 === 3) expect(Object.is(run.tiled.data[i], run.source.data[i])).toBe(true);
      else if (!Object.is(run.tiled.data[i], run.source.data[i])) changed++;
    }
    expect(changed).toBeGreaterThan(0);
    // Alpha 0 on a 2-channel image: channel 1 is filtered like a 1-channel image, channel 0 copied.
    const two = texture(53, 41, 1, true); // channel 0 texture, channel 1 uniform noise
    const swapped = new Float32Array(two.data.length);
    for (let i = 0; i < 53 * 41; i++) {
      swapped[2 * i] = two.data[2 * i + 1];
      swapped[2 * i + 1] = two.data[2 * i];
    }
    const img: FloatImage = { width: 53, height: 41, channels: 2, data: swapped };
    const out = executeTiledWienerInverse(img, asymPsf(), { alphaChannel: 0, tileCore: 16 }).image.data;
    const single: FloatImage = { width: 53, height: 41, channels: 1, data: new Float32Array(53 * 41) };
    for (let i = 0; i < 53 * 41; i++) single.data[i] = swapped[2 * i + 1];
    const singleOut = executeTiledWienerInverse(single, asymPsf(), { tileCore: 16 }).image.data;
    for (let i = 0; i < 53 * 41; i++) {
      expect(Object.is(out[2 * i], swapped[2 * i])).toBe(true);
      expect(Object.is(out[2 * i + 1], singleOut[i])).toBe(true);
    }
    expect(
      codeOf(() => planTiledWienerInverse({ width: 9, height: 9, channels: 3 }, asymPsf(), { alphaChannel: 3 }))
    ).toBe('invalid-option');
  });

  it('the source image and PSF are never written', () => {
    const img = texture(61, 37, 3, true);
    const psf = asymPsf();
    const imgSnap = new Float32Array(img.data);
    const psfSnap = new Float32Array(psf.data);
    const unchanged = (): void => {
      expect(bitEqual(img.data, imgSnap)).toBe(true);
      expect(bitEqual(psf.data, psfSnap)).toBe(true);
    };
    executeTiledWienerInverse(img, psf, { alphaChannel: 3, tileCore: 16 });
    unchanged();
    const plan = planTiledWienerInverse(img, psf, { alphaChannel: 3, tileCore: 16 });
    executeTiledWienerInverse(img, psf, plan);
    unchanged();
    // Refused run (one below the work cap).
    expect(codeOf(() => executeTiledWienerInverse(img, psf, { maxWorkUnits: plan.workUnits - 1 }))).toBe(
      'budget-exceeded'
    );
    unchanged();
    // Aborted run, mid-way through the tiles.
    const { signal } = countingSignal(40);
    expect(codeOf(() => executeTiledWienerInverse(img, psf, plan, { signal }))).toBe('aborted');
    unchanged();
    // Refused non-finite output after partial work leaves the source intact as well.
    const hot: FloatImage = { width: 9, height: 9, channels: 1, data: new Float32Array(81) };
    hot.data[40] = 3.0e38;
    const hotSnap = new Float32Array(hot.data);
    expect(codeOf(() => executeTiledWienerInverse(hot, psf, {}))).toBe('non-finite-output');
    expect(bitEqual(hot.data, hotSnap)).toBe(true);
  });

  it('repeated runs are bit-identical', () => {
    const img = texture(61, 37, 3, true);
    const a = executeTiledWienerInverse(img, asymPsf(), { alphaChannel: 3, tileCore: 32 }).image.data;
    const b = executeTiledWienerInverse(img, asymPsf(), { alphaChannel: 3, tileCore: 32 }).image.data;
    const plan = planTiledWienerInverse(img, asymPsf(), { alphaChannel: 3, tileCore: 32 });
    const c = executeTiledWienerInverse(img, asymPsf(), plan).image.data;
    const d = executeTiledWienerInverse(img, asymPsf(), plan).image.data;
    expect(bitEqual(a, b) && bitEqual(a, c) && bitEqual(a, d)).toBe(true);
    expect(a).not.toBe(b);
  });

  it('an asymmetric PSF restores an impulse at its true position', () => {
    const src: FloatImage = { width: 97, height: 61, channels: 1, data: new Float32Array(97 * 61) };
    src.data[30 * 97 + 40] = 1;
    const blurred = convolve2d(src, asymPsf(), { boundary: 'reflect' });
    // The blur moved the centroid towards +x/+y, so the blurred argmax is not the truth.
    const argmax = (d: Float32Array): number => d.reduce((best, v, i) => (v > d[best] ? i : best), 0);
    const out = executeTiledWienerInverse(blurred, asymPsf(), { tileCore: 32 }).image.data;
    expect(argmax(out)).toBe(30 * 97 + 40);
    expect(out[30 * 97 + 40]).toBeGreaterThan(2 * blurred.data[argmax(blurred.data)]);
  });
});

describe('finite', () => {
  it('non-finite input is refused before the output is allocated', () => {
    const img = texture(41, 29, 2, true);
    const psf = asymPsf();
    const plan = planTiledWienerInverse(img, psf, { alphaChannel: 2, tileCore: 16 });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      for (const at of [17, 41 * 29 * 3 - 1]) {
        // the last sample is in the alpha channel: alpha is scanned too
        const data = new Float32Array(img.data);
        data[at] = bad;
        const { allocations, error } = withAllocationSpy(() => executeTiledWienerInverse({ ...img, data }, psf, plan));
        expect((error as TiledWienerError).code).toBe('non-finite-input');
        expect(allocations.filter((a) => a.length >= 41 * 29)).toEqual([]);
      }
    }
  });

  it('an output that overflows Float32 is refused', () => {
    const img: FloatImage = { width: 9, height: 9, channels: 1, data: new Float32Array(81) };
    img.data[4 * 9 + 4] = 3.0e38;
    const plan = planTiledWienerInverse(img, asymPsf(), { noiseToSignal: 0.01, supportRadius: 16 });
    expect(plan.tailBound).toBeLessThan(TAU);
    expect(codeOf(() => executeTiledWienerInverse(img, asymPsf(), plan))).toBe('non-finite-output');
  });
});

describe('budget', () => {
  it('planned bytes and work units match the formulas exactly', () => {
    const p = planTiledWienerInverse({ width: 97, height: 61, channels: 3 }, asymPsf(), {
      alphaChannel: 2,
      supportRadius: 16,
      tileCore: 32,
    });
    // 16*256^2 + 28*256 + 8*1089 + 4*129 + 4*93 + 8*64*64 + 8*158 + 8*3
    expect(p.scratchBytes).toBe(1099400);
    expect(p.outputBytes).toBe(71004);
    expect(p.workUnits).toBe(12887226);
    expect([p.tilesX, p.tilesY]).toEqual([4, 2]);
    expect(p.channelsProcessed).toBe(2);
    // The deterministic large-size receipt (plan only, nothing of that size is allocated).
    const big = planTiledWienerInverse({ width: 8192, height: 8192, channels: 4 }, asymPsf(), {
      alphaChannel: 3,
      noiseToSignal: 0.01,
      supportRadius: 16,
      tileCore: 128,
      maxWorkUnits: 2 ** 40,
    });
    expect([big.tilesX, big.tilesY, big.tileCount]).toEqual([64, 64, 4096]);
    expect(big.scratchBytes).toBe(1466152);
    expect(big.outputBytes).toBe(1073741824);
    expect(big.workUnits).toBe(219244658688);
    expect(big.tailBound).toBeCloseTo(2.2314e-4, 8);
    for (const v of [big.scratchBytes, big.outputBytes, big.workUnits]) expect(Number.isSafeInteger(v)).toBe(true);
  });

  it('the large-size plan is refused on work by default', () => {
    const psf = asymPsf();
    const { allocations, error } = withAllocationSpy(() =>
      planTiledWienerInverse({ width: 8192, height: 8192, channels: 4 }, psf, {
        alphaChannel: 3,
        supportRadius: 16,
        tileCore: 128,
      })
    );
    const e = error as TiledWienerError;
    expect(e.code).toBe('budget-exceeded');
    expect(e.detail).toEqual({ resource: 'work', planned: 219244658688, cap: 2 ** 33 });
    expect(allocations).toEqual([]);
  });

  it('each cap passes at exactly the planned value and refuses one below', () => {
    const shape = { width: 97, height: 61, channels: 3 };
    const opts: TiledWienerOptions = { alphaChannel: 2, tileCore: 32 };
    const p = planTiledWienerInverse(shape, asymPsf(), opts);
    const caps: [keyof TiledWienerOptions, number, string][] = [
      ['maxScratchBytes', p.scratchBytes, 'scratch'],
      ['maxOutputBytes', p.outputBytes, 'output'],
      ['maxWorkUnits', p.workUnits, 'work'],
    ];
    for (const [key, planned, resource] of caps) {
      expect(planTiledWienerInverse(shape, asymPsf(), { ...opts, [key]: planned }).kind).toBe('filter');
      const e = errorOf(() => planTiledWienerInverse(shape, asymPsf(), { ...opts, [key]: planned - 1 }));
      expect(e.code).toBe('budget-exceeded');
      expect(e.detail?.resource).toBe(resource);
      expect(e.detail?.planned).toBe(planned);
    }
    // The bypass still checks the output cap.
    expect(planTiledWienerInverse(shape, asymPsf(), { ...opts, strength: 0, maxOutputBytes: p.outputBytes }).kind).toBe(
      'bypass'
    );
    expect(
      errorOf(() =>
        planTiledWienerInverse(shape, asymPsf(), { ...opts, strength: 0, maxOutputBytes: p.outputBytes - 1 })
      ).detail?.resource
    ).toBe('output');
  });

  it('an over-budget plan is refused before any typed array is constructed', () => {
    const img = texture(97, 61, 1, false);
    const psf = asymPsf();
    for (const opts of [{ maxScratchBytes: 1000 }, { maxOutputBytes: 1000 }, { maxWorkUnits: 1000 }]) {
      const planned = withAllocationSpy(() => planTiledWienerInverse(img, psf, opts));
      expect((planned.error as TiledWienerError).code).toBe('budget-exceeded');
      expect(planned.allocations).toEqual([]);
      const executed = withAllocationSpy(() => executeTiledWienerInverse(img, psf, opts));
      expect((executed.error as TiledWienerError).code).toBe('budget-exceeded');
      expect(executed.allocations).toEqual([]);
    }
    // Sanity: with ample caps the spy does see the G x G kernel buffers, so the zeros above are meaningful.
    const ok = withAllocationSpy(() => planTiledWienerInverse(img, psf));
    expect(ok.error).toBeUndefined();
    expect(ok.allocations.filter((a) => a.type === 'Float64Array' && a.length === 256 * 256).length).toBeGreaterThan(0);
  });

  it('execute allocates nothing full-size except the output, and no more than planned', () => {
    const img = texture(97, 61, 2, true);
    const psf = asymPsf();
    const plan = planTiledWienerInverse(img, psf, { alphaChannel: 2, tileCore: 32 });
    const { allocations, error } = withAllocationSpy(() => executeTiledWienerInverse(img, psf, plan));
    expect(error).toBeUndefined();
    const large = allocations.filter((a) => a.length >= 97 * 61);
    expect(large).toEqual([{ type: 'Float32Array', length: 97 * 61 * 3, bytes: 97 * 61 * 3 * 4 }]);
    const total = allocations.reduce((s, a) => s + a.bytes, 0);
    expect(total).toBeLessThanOrEqual(plan.scratchBytes + plan.outputBytes);
  });

  it('options above the hard limits are invalid', () => {
    const limits: [keyof TiledWienerOptions, number][] = [
      ['maxScratchBytes', 2 ** 30],
      ['maxOutputBytes', 2 ** 32],
      ['maxWorkUnits', 2 ** 40],
    ];
    for (const [key, limit] of limits) {
      expect(planTiledWienerInverse(SHAPE_97, asymPsf(), { [key]: limit }).kind).toBe('filter');
      for (const bad of [limit + 1, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '4096', null]) {
        expect(
          codeOf(() => planTiledWienerInverse(SHAPE_97, asymPsf(), { [key]: bad } as unknown as TiledWienerOptions)),
          `${key}=${String(bad)}`
        ).toBe('invalid-option');
      }
    }
  });
});

describe('cancel', () => {
  const img = texture(97, 61, 2, true);
  const opts: TiledWienerOptions = { alphaChannel: 2, tileCore: 32 };

  it('an already-aborted signal throws before any allocation', () => {
    const ac = new AbortController();
    ac.abort();
    const psf = asymPsf();
    const plan = planTiledWienerInverse(img, psf, opts);
    for (const third of [opts, plan, { ...opts, strength: 0 }]) {
      const { allocations, error } = withAllocationSpy(() =>
        executeTiledWienerInverse(img, psf, third, { signal: ac.signal })
      );
      expect((error as TiledWienerError).code).toBe('aborted');
      expect(allocations).toEqual([]);
    }
  });

  it('the poll count of a completed run matches the formula', () => {
    const plan = planTiledWienerInverse(img, asymPsf(), opts);
    const a = countingSignal();
    executeTiledWienerInverse(img, asymPsf(), plan, { signal: a.signal });
    // 3 + cp + tiles + cp * tiles + cp * tilesX * h = 3 + 2 + 8 + 16 + 2 * 4 * 61
    expect(a.reads()).toBe(517);
    const b = countingSignal();
    executeTiledWienerInverse(img, asymPsf(), opts, { signal: b.signal });
    expect(b.reads()).toBe(517);
    const c = countingSignal();
    executeTiledWienerInverse(img, asymPsf(), { ...opts, strength: 0 }, { signal: c.signal });
    expect(c.reads()).toBe(3);
  });

  it('aborting at every poll throws aborted and returns nothing', () => {
    // Same geometry (poll count does not depend on the PSF or radius), cheap identity kernel at R = 4.
    const plan = planTiledWienerInverse(img, identityPsf(), { ...opts, supportRadius: 4 });
    const total = countingSignal();
    executeTiledWienerInverse(img, identityPsf(), plan, { signal: total.signal });
    expect(total.reads()).toBe(517);
    const snap = new Float32Array(img.data);
    for (let k = 1; k <= total.reads(); k++) {
      const { signal } = countingSignal(k);
      let result: unknown;
      let error: unknown;
      try {
        result = executeTiledWienerInverse(img, identityPsf(), plan, { signal });
      } catch (e) {
        error = e;
      }
      expect(result, `poll ${k}`).toBeUndefined();
      expect((error as TiledWienerError).code, `poll ${k}`).toBe('aborted');
    }
    expect(bitEqual(img.data, snap)).toBe(true);
  });

  it('an un-aborted signal does not change the output', () => {
    const plain = executeTiledWienerInverse(img, asymPsf(), opts).image.data;
    const ac = new AbortController();
    const signalled = executeTiledWienerInverse(img, asymPsf(), opts, { signal: ac.signal }).image.data;
    expect(bitEqual(plain, signalled)).toBe(true);
  });
});

describe('plan', () => {
  it('the plan is frozen, holds no typed arrays, and forged or mismatched plans are refused', () => {
    const img = texture(41, 29, 1, false);
    const psf = asymPsf();
    const plan = planTiledWienerInverse(img, psf, { tileCore: 16 });
    expect(Object.isFrozen(plan)).toBe(true);
    for (const v of Object.values(plan)) expect(v === null || ['number', 'string'].includes(typeof v)).toBe(true);
    expect(executeTiledWienerInverse(img, psf, plan).status).toBe('ok');
    const forged: TiledWienerPlan[] = [{ ...plan }, { ...plan, algorithm: 2 as 1 }];
    for (const f of forged) expect(codeOf(() => executeTiledWienerInverse(img, psf, f))).toBe('invalid-plan');
    expect(codeOf(() => executeTiledWienerInverse(img, psf, { algorithm: 1 } as unknown as TiledWienerOptions))).toBe(
      'invalid-plan'
    );
    // Another shape.
    const other = texture(40, 29, 1, false);
    expect(codeOf(() => executeTiledWienerInverse(other, psf, plan))).toBe('invalid-plan');
    const otherChannels = texture(41, 29, 2, false);
    expect(codeOf(() => executeTiledWienerInverse(otherChannels, psf, plan))).toBe('invalid-plan');
    // A PSF whose one tap differs by one ulp.
    const nudged = new Float32Array(psf.data);
    nudged[12] = nextUpFloat32(nudged[12]);
    expect(codeOf(() => executeTiledWienerInverse(img, { ...psf, data: nudged }, plan))).toBe('invalid-plan');
    // A PSF of other dimensions.
    expect(codeOf(() => executeTiledWienerInverse(img, gaussianPsf(0.8), plan))).toBe('invalid-plan');
    // The bypass plan is checked too.
    const bypass = planTiledWienerInverse(img, psf, { strength: 0 });
    expect(codeOf(() => executeTiledWienerInverse(img, { ...psf, data: nudged }, bypass))).toBe('invalid-plan');
    // Execute re-checks the real image.
    expect(
      codeOf(() =>
        executeTiledWienerInverse({ ...img, data: new Float64Array(41 * 29) } as unknown as FloatImage, psf, plan)
      )
    ).toBe('invalid-image');
    expect(codeOf(() => executeTiledWienerInverse({ ...img, data: new Float32Array(10) }, psf, plan))).toBe(
      'invalid-image'
    );
  });

  it('the plan keeps a private PSF copy: mutating the caller PSF after planning is refused, the plan is unchanged', () => {
    const img = texture(41, 29, 1, false);
    const psf = asymPsf();
    const pristine = new Float32Array(psf.data);
    const plan = planTiledWienerInverse(img, psf, { tileCore: 16 });
    const before = executeTiledWienerInverse(img, { ...psf, data: new Float32Array(pristine) }, plan).image.data;
    psf.data[12] = nextUpFloat32(psf.data[12]);
    expect(codeOf(() => executeTiledWienerInverse(img, psf, plan))).toBe('invalid-plan');
    const after = executeTiledWienerInverse(img, { ...psf, data: new Float32Array(pristine) }, plan).image.data;
    expect(bitEqual(before, after)).toBe(true);
    expect(
      firstDiff(after, executeTiledWienerInverse(img, { ...psf, data: pristine }, { tileCore: 16 }).image.data)
    ).toBe(-1);
  });

  it('domain refusals', () => {
    const P = (opts: unknown, psf: unknown = asymPsf(), shape: unknown = SHAPE_97): string =>
      codeOf(() => planTiledWienerInverse(shape as typeof SHAPE_97, psf as Psf, opts as TiledWienerOptions));
    for (const K of [9.99e-4, 0.1001, 0])
      expect(P({ noiseToSignal: K, supportRadius: 24 })).toBe('unsupported-noise-to-signal');
    expect(P({ noiseToSignal: 1e-3, supportRadius: 24 })).toBe('none');
    expect(P({ noiseToSignal: 0.1 })).toBe('none');
    for (const K of [Number.NaN, -0.01, Number.POSITIVE_INFINITY, '0.01'])
      expect(P({ noiseToSignal: K })).toBe('invalid-option');
    expect(P({}, normalizePsf(4, 4, new Array(16).fill(1)))).toBe('unsupported-psf');
    expect(P({}, normalizePsf(5, 4, new Array(20).fill(1)))).toBe('unsupported-psf');
    expect(gaussianPsf(2).width).toBe(17);
    expect(P({}, gaussianPsf(2))).toBe('unsupported-psf');
    expect(P({}, { width: 3, height: 3, data: new Float32Array(9).fill(0.2) })).toBe('invalid-psf');
    expect(P({}, null)).toBe('invalid-psf');
    expect(P({}, { width: 1, height: 1, data: [1] })).toBe('invalid-psf');
    expect(P({}, asymPsf(), { width: 4, height: 61, channels: 1 })).toBe('kernel-too-large');
    expect(P({}, asymPsf(), { width: 97, height: 4, channels: 1 })).toBe('kernel-too-large');
    expect(P({}, asymPsf(), { width: 5, height: 5, channels: 1 })).toBe('none');
    expect(P({ clampRange: [0, 1] })).toBe('invalid-option');
    expect(P({ signal: new AbortController().signal })).toBe('invalid-option');
    expect(P({ boundary: 'replicate' })).toBe('invalid-option');
    expect(P({ boundary: 'reflect' })).toBe('none');
    for (const R of [3, 33, 16.5, '16']) expect(P({ supportRadius: R })).toBe('invalid-option');
    for (const C of [15, 257, 32.5]) expect(P({ tileCore: C })).toBe('invalid-option');
    expect(P({ tileCore: 16 })).toBe('none');
    expect(P({ tileCore: 256 })).toBe('none');
    for (const s of [-0.1, 1.1, Number.NaN]) expect(P({ strength: s })).toBe('invalid-option');
    for (const pad of [-1, 1.5, 2 ** 20 + 1]) expect(P({ padding: pad })).toBe('invalid-option');
    expect(P({ alphaChannel: 3 }, asymPsf(), { width: 97, height: 61, channels: 3 })).toBe('invalid-option');
    expect(P({ alphaChannel: -1 }, asymPsf(), { width: 97, height: 61, channels: 3 })).toBe('invalid-option');
    expect(P({ alphaChannel: 2 }, asymPsf(), { width: 97, height: 61, channels: 3 })).toBe('none');
    expect(P(null)).toBe('invalid-option');
    expect(P([])).toBe('invalid-option');
    expect(P({}, asymPsf(), { width: 0, height: 4, channels: 1 })).toBe('invalid-image');
    expect(P({}, asymPsf(), { width: 65537, height: 1, channels: 1 })).toBe('invalid-image');
    expect(P({}, asymPsf(), { width: 97, height: 61, channels: 5 })).toBe('invalid-image');
    expect(P({}, asymPsf(), null)).toBe('invalid-image');
    // First refusal wins in the documented order.
    expect(P({ supportRadius: 3 }, gaussianPsf(2), { width: 0, height: 1, channels: 1 })).toBe('invalid-image');
    expect(P({ supportRadius: 3, clampRange: 1 }, gaussianPsf(2))).toBe('unsupported-psf');
    expect(P({ supportRadius: 3, clampRange: 1 })).toBe('invalid-option');
    expect(P({ noiseToSignal: 0, supportRadius: 3 })).toBe('unsupported-noise-to-signal');
    expect(P({ maxWorkUnits: 1 }, asymPsf(), { width: 4, height: 4, channels: 1 })).toBe('kernel-too-large');
    expect(P({ maxWorkUnits: 1, supportRadius: 8 })).toBe('budget-exceeded');
    expect(P({ supportRadius: 8 })).toBe('error-bound-exceeded');
  });

  it('reads each option exactly once, through its own data descriptor', () => {
    const descriptorReads: Record<string, number> = {};
    let getReads = 0;
    const target = {
      noiseToSignal: 0.01,
      strength: 1,
      supportRadius: 16,
      tileCore: 32,
      alphaChannel: null,
      padding: 32,
      boundary: 'reflect',
      maxScratchBytes: 2 ** 26,
      maxOutputBytes: 2 ** 30,
      maxWorkUnits: 2 ** 33,
    };
    const opts = new Proxy(target, {
      get(t, k, r) {
        getReads++;
        return Reflect.get(t, k, r) as unknown;
      },
      getOwnPropertyDescriptor(t, k) {
        descriptorReads[String(k)] = (descriptorReads[String(k)] ?? 0) + 1;
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
    });
    planTiledWienerInverse(SHAPE_97, asymPsf(), opts as TiledWienerOptions);
    expect(Object.keys(descriptorReads).sort()).toEqual(Object.keys(target).sort());
    for (const k of Object.keys(target)) expect(descriptorReads[k], k).toBe(1);
    expect(getReads).toBe(0);
  });
});

describe('hostile', () => {
  const throwingToString = {
    toString: () => {
      throw new Error('boom');
    },
    valueOf: () => {
      throw new Error('boom');
    },
  };
  const huge = 'x'.repeat(1_000_000);
  const HOSTILE: [string, unknown][] = [
    ['null-prototype object', Object.create(null) as unknown],
    ['throwing toString', throwingToString],
    ['symbol', Symbol('s')],
    ['huge string', huge],
    ['bigint', 10n],
    [
      'throwing toPrimitive',
      {
        [Symbol.toPrimitive]: () => {
          throw new Error('boom');
        },
      },
    ],
  ];
  const expectSafe = (fn: () => unknown, codes: readonly string[], where: string): void => {
    let caught: unknown;
    try {
      fn();
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof TiledWienerError || caught instanceof RangeError, where).toBe(true);
    if (caught instanceof TiledWienerError) expect(codes, `${where}: ${caught.code}`).toContain(caught.code);
    else expect(codes, where).toContain('range');
    const message = (caught as Error).message;
    expect(message.length, where).toBeLessThanOrEqual(200);
    expect(message.includes('boom'), where).toBe(false);
  };
  const withGetter = <T extends object>(base: T, key: string, get: () => unknown): T => {
    const o = { ...base } as Record<string, unknown>;
    Object.defineProperty(o, key, { get, enumerable: true });
    return o as T;
  };
  const boom = (): never => {
    throw new Error('boom');
  };

  it('hostile option values are typed refusals with short, safe messages', () => {
    const psf = asymPsf();
    const keys = [
      'noiseToSignal',
      'strength',
      'supportRadius',
      'tileCore',
      'alphaChannel',
      'padding',
      'boundary',
      'maxScratchBytes',
      'maxOutputBytes',
      'maxWorkUnits',
    ];
    for (const key of keys) {
      for (const [label, v] of HOSTILE) {
        expectSafe(
          () => planTiledWienerInverse(SHAPE_97, psf, { [key]: v } as unknown as TiledWienerOptions),
          ['invalid-option'],
          `${key} = ${label}`
        );
      }
    }
    // Hostile option objects themselves.
    const throwingProxy = new Proxy({}, { ownKeys: boom, getPrototypeOf: boom });
    const descriptorProxy = new Proxy({ strength: 1 }, { getOwnPropertyDescriptor: boom });
    // A null-prototype object is a valid (empty) options object, so HOSTILE[0] is skipped here.
    for (const [label, v] of [
      ...HOSTILE.slice(1),
      ['throwing proxy', throwingProxy],
      ['descriptor proxy', descriptorProxy],
    ] as [string, unknown][]) {
      expectSafe(() => planTiledWienerInverse(SHAPE_97, psf, v as TiledWienerOptions), ['invalid-option'], label);
    }
    expectSafe(
      () => planTiledWienerInverse(SHAPE_97, psf, { [huge]: 1 } as TiledWienerOptions),
      ['invalid-option'],
      'huge key'
    );
  });

  it('hostile shape, image, PSF, tile index and run values are typed refusals', () => {
    const psf = asymPsf();
    const img = texture(41, 29, 1, false);
    for (const field of ['width', 'height', 'channels']) {
      for (const [label, v] of HOSTILE) {
        expectSafe(
          () => planTiledWienerInverse({ ...SHAPE_97, [field]: v } as typeof SHAPE_97, psf),
          ['invalid-image'],
          `shape.${field} = ${label}`
        );
        expectSafe(
          () => executeTiledWienerInverse({ ...img, [field]: v } as unknown as FloatImage, psf),
          ['invalid-image'],
          `image.${field} = ${label}`
        );
      }
      expectSafe(
        () => planTiledWienerInverse(withGetter(SHAPE_97, field, boom), psf),
        ['invalid-image'],
        `shape.${field} getter`
      );
      expectSafe(
        () => executeTiledWienerInverse(withGetter(img, field, boom), psf),
        ['invalid-image'],
        `image.${field} getter`
      );
    }
    // Image data that is not a genuine Float32Array: a Proxy, a subclass lying about its length, other arrays.
    const proxied = new Proxy(new Float32Array(img.data), {});
    class Liar extends Float32Array {
      get length(): number {
        return 41 * 29;
      }
    }
    for (const [label, data] of [
      ...HOSTILE,
      ['proxy', proxied],
      ['lying subclass', new Liar(5)],
      ['Float64Array', new Float64Array(41 * 29)],
      ['plain array', Array.from(img.data)],
    ] as [string, unknown][]) {
      expectSafe(
        () => executeTiledWienerInverse({ ...img, data } as FloatImage, psf),
        ['invalid-image'],
        `image.data = ${label}`
      );
    }
    expectSafe(
      () => executeTiledWienerInverse(withGetter(img, 'data', boom), psf),
      ['invalid-image'],
      'image.data getter'
    );
    for (const [label, v] of HOSTILE) {
      expectSafe(() => executeTiledWienerInverse(v as FloatImage, psf), ['invalid-image'], `image = ${label}`);
      expectSafe(() => planTiledWienerInverse(v as typeof SHAPE_97, psf), ['invalid-image'], `shape = ${label}`);
    }
    // PSF fields.
    for (const field of ['width', 'height', 'data']) {
      for (const [label, v] of HOSTILE) {
        expectSafe(
          () => planTiledWienerInverse(SHAPE_97, { ...psf, [field]: v } as Psf),
          ['invalid-psf'],
          `psf.${field} = ${label}`
        );
      }
      expectSafe(
        () => planTiledWienerInverse(SHAPE_97, withGetter(psf, field, boom)),
        ['invalid-psf'],
        `psf.${field} getter`
      );
    }
    expectSafe(
      () => planTiledWienerInverse(SHAPE_97, { ...psf, data: new Proxy(new Float32Array(psf.data), {}) }),
      ['invalid-psf'],
      'psf.data proxy'
    );
    for (const [label, v] of HOSTILE)
      expectSafe(() => planTiledWienerInverse(SHAPE_97, v as Psf), ['invalid-psf'], `psf = ${label}`);
    // With a plan, a hostile PSF is a plan mismatch.
    const plan = planTiledWienerInverse(img, psf, { tileCore: 16 });
    expectSafe(
      () => executeTiledWienerInverse(img, withGetter(psf, 'data', boom), plan),
      ['invalid-plan'],
      'plan psf getter'
    );
    // Tile index, kernel grid, unregistered plan.
    for (const [label, v] of HOSTILE) {
      expectSafe(() => tiledWienerTileRect(plan, v as number), ['range'], `tile index = ${label}`);
      expectSafe(() => tiledWienerKernelGrid(v as number), ['range'], `kernel grid = ${label}`);
    }
    expectSafe(() => tiledWienerTileRect({ ...plan }, 0), ['range'], 'unregistered plan');
    // run and run.signal.
    for (const [label, v] of HOSTILE) {
      // Any object is a valid run object and a duck-typed signal (a missing `aborted` reads as not aborted), so
      // only the non-object values must be refused here; throwing getters are covered below.
      if (typeof v === 'object') continue;
      expectSafe(
        () => executeTiledWienerInverse(img, psf, plan, v as { signal?: AbortSignal }),
        ['invalid-option'],
        `run = ${label}`
      );
      expectSafe(
        () => executeTiledWienerInverse(img, psf, plan, { signal: v as AbortSignal }),
        ['invalid-option'],
        `run.signal = ${label}`
      );
    }
    const throwingSignal = withGetter({}, 'aborted', boom) as AbortSignal;
    expectSafe(
      () => executeTiledWienerInverse(img, psf, plan, { signal: throwingSignal }),
      ['invalid-option'],
      'aborted getter'
    );
    expectSafe(
      () => executeTiledWienerInverse(img, psf, plan, withGetter({}, 'signal', boom)),
      ['invalid-option'],
      'signal getter'
    );
  });

  it('messages describe values safely: 32-char cap, articles, no echo of longer strings', () => {
    const msg = (opts: unknown): string =>
      errorOf(() => planTiledWienerInverse(SHAPE_97, asymPsf(), opts as TiledWienerOptions)).message;
    const s32 = 'abcdefghijklmnopqrstuvwxyz012345';
    const s33 = `${s32}6`;
    expect(s32.length).toBe(32);
    expect(msg({ boundary: s32 })).toContain(JSON.stringify(s32));
    const m33 = msg({ boundary: s33 });
    expect(m33).toContain('a string of length 33');
    expect(m33).not.toContain(s32);
    expect(msg({ noiseToSignal: {} })).toContain('got an object');
    expect(msg({ noiseToSignal: Symbol('k') })).toContain('got a symbol');
    expect(msg({ noiseToSignal: 1n })).toContain('got a bigint');
    expect(msg({ noiseToSignal: null })).toContain('got null');
    expect(msg({ supportRadius: 3 })).toContain('got 3');
  });

  it('a duck-typed signal aborts only on aborted === true', () => {
    const img = texture(41, 29, 1, false);
    const plain = executeTiledWienerInverse(img, asymPsf(), { tileCore: 16 }).image.data;
    for (const aborted of [1, 'yes', {}]) {
      const r = executeTiledWienerInverse(
        img,
        asymPsf(),
        { tileCore: 16 },
        { signal: { aborted } as unknown as AbortSignal }
      );
      expect(r.status).toBe('ok');
      expect(bitEqual(r.image.data, plain)).toBe(true);
    }
  });

  it('a source mutated during the call (alpha poisoned by a signal getter) is refused, not returned', () => {
    const img = texture(61, 37, 3, true);
    const psf = asymPsf();
    const plan = planTiledWienerInverse(img, psf, { alphaChannel: 3, tileCore: 16 });
    const clean = executeTiledWienerInverse(img, psf, plan).image.data;
    const data = new Float32Array(img.data);
    const victim: FloatImage = { ...img, data };
    let reads = 0;
    const signal = {
      get aborted() {
        reads++;
        // After a few tiles, overwrite every alpha sample of the caller's buffer with NaN.
        if (reads === 40) for (let i = 3; i < data.length; i += 4) data[i] = Number.NaN;
        return false;
      },
    } as unknown as AbortSignal;
    let result: unknown;
    let error: unknown;
    try {
      result = executeTiledWienerInverse(victim, psf, plan, { signal });
    } catch (e) {
      error = e;
    }
    expect(result).toBeUndefined();
    expect((error as TiledWienerError).code).toBe('non-finite-output');
    // Clean runs are unchanged, and alpha stays bit-exact for finite values including -0.
    const again = executeTiledWienerInverse(img, psf, plan).image.data;
    expect(bitEqual(again, clean)).toBe(true);
    const signed = new Float32Array(img.data);
    signed[3] = -0;
    signed[7] = Number.MIN_VALUE;
    const out = executeTiledWienerInverse({ ...img, data: signed }, psf, plan).image.data;
    expect(Object.is(out[3], -0)).toBe(true);
    expect(Object.is(out[7], signed[7])).toBe(true);
  });

  it('reads the image and PSF fields exactly once', () => {
    const counted = <T extends object>(base: T, reads: Record<string, number>, flip = false): T => {
      const o: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(base)) {
        Object.defineProperty(o, k, {
          enumerable: true,
          get: () => {
            reads[k] = (reads[k] ?? 0) + 1;
            // A getter that changes its answer after the first read: a second read would build a malformed result.
            if (flip && reads[k] > 1) return k === 'data' ? new Float32Array(2 * (v as Float32Array).length) : 16;
            return v;
          },
        });
      }
      return o as T;
    };
    const img = texture(41, 29, 2, false);
    const psf = asymPsf();
    const reference = executeTiledWienerInverse(img, psf, { tileCore: 16 }).image.data;
    // Execute with options.
    const imgReads: Record<string, number> = {};
    const psfReads: Record<string, number> = {};
    const r = executeTiledWienerInverse(counted(img, imgReads, true), counted(psf, psfReads, true), { tileCore: 16 });
    expect(imgReads).toEqual({ width: 1, height: 1, channels: 1, data: 1 });
    expect(psfReads).toEqual({ width: 1, height: 1, data: 1 });
    expect([r.image.width, r.image.height, r.image.channels]).toEqual([41, 29, 2]);
    expect(bitEqual(r.image.data, reference)).toBe(true);
    // Plan, then execute with the plan.
    const planPsfReads: Record<string, number> = {};
    const shapeReads: Record<string, number> = {};
    const plan = planTiledWienerInverse(
      counted({ width: 41, height: 29, channels: 2 }, shapeReads, true),
      counted(psf, planPsfReads, true),
      { tileCore: 16 }
    );
    expect(shapeReads).toEqual({ width: 1, height: 1, channels: 1 });
    expect(planPsfReads).toEqual({ width: 1, height: 1, data: 1 });
    const imgReads2: Record<string, number> = {};
    const psfReads2: Record<string, number> = {};
    const r2 = executeTiledWienerInverse(counted(img, imgReads2, true), counted(psf, psfReads2, true), plan);
    expect(imgReads2).toEqual({ width: 1, height: 1, channels: 1, data: 1 });
    expect(psfReads2).toEqual({ width: 1, height: 1, data: 1 });
    expect(bitEqual(r2.image.data, reference)).toBe(true);
  });

  it('options are own data properties of a plain object; inherited and hidden keys never act', () => {
    const img = texture(41, 29, 1, false);
    const psf = asymPsf();
    const proto = Object.prototype as Record<string, unknown>;
    try {
      proto.strength = 0;
      proto.noiseToSignal = 0.5;
      const r = executeTiledWienerInverse(img, psf, { tileCore: 16 });
      expect(r.status).toBe('ok');
      expect(r.metrics.strength).toBe(1);
      expect(r.metrics.noiseToSignal).toBe(0.01);
      expect(planTiledWienerInverse(img, psf, {}).kind).toBe('filter');
    } finally {
      delete proto.strength;
      delete proto.noiseToSignal;
    }
    const P = (opts: unknown): string => codeOf(() => planTiledWienerInverse(img, psf, opts as TiledWienerOptions));
    const E = (third: unknown): string =>
      codeOf(() => executeTiledWienerInverse(img, psf, third as TiledWienerOptions));
    expect(P(Object.create({ noiseToSignal: 0.05 }))).toBe('invalid-option');
    const hidden = {};
    Object.defineProperty(hidden, 'clampRange', { value: [0, 1], enumerable: false });
    expect(P(hidden)).toBe('invalid-option');
    expect(P({ [Symbol('strength')]: 0 })).toBe('invalid-option');
    expect(P(Object.defineProperty({}, 'strength', { get: () => 0, enumerable: true }))).toBe('invalid-option');
    // A known non-enumerable own data key is honoured, as is a null-prototype object.
    const quiet = Object.defineProperty({}, 'strength', { value: 0, enumerable: false });
    expect(planTiledWienerInverse(img, psf, quiet as TiledWienerOptions).kind).toBe('bypass');
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { strength: 0 });
    expect(planTiledWienerInverse(img, psf, bare as TiledWienerOptions).kind).toBe('bypass');
    // A plan is recognised only through the registry.
    const plan = planTiledWienerInverse(img, psf, { tileCore: 16 });
    expect(E(Object.create(plan))).toBe('invalid-option');
    expect(E({ ...plan })).toBe('invalid-plan');
    expect(E(new Map())).toBe('invalid-option');
    expect(E(plan)).toBe('none');
  });
});

describe('harness gate', () => {
  const row = (over: Partial<MeasureRow>): MeasureRow => ({
    caseId: 'c1',
    imageId: 'I1',
    strength: 1,
    channel: 0,
    region: 'seam',
    n: 10,
    max: 0,
    rms: 0,
    scale: 1,
    range: 1,
    peak: 1,
    tailBound: 2 ** -12,
    ...over,
  });
  const up = (v: number): number => v + v * 2 ** -50;

  it('rowGate passes exactly at each threshold and fails just above it', () => {
    for (const scale of [1, 2]) {
      const border = { region: 'border' as const, scale, range: scale };
      expect(rowGate(row({ ...border, max: GATE_MAX * scale }), GATE_MAX, GATE_RMS).maxOk).toBe(true);
      expect(rowGate(row({ ...border, max: up(GATE_MAX * scale) }), GATE_MAX, GATE_RMS).maxOk).toBe(false);
      expect(rowGate(row({ ...border, rms: GATE_RMS * scale }), GATE_MAX, GATE_RMS).rmsOk).toBe(true);
      expect(rowGate(row({ ...border, rms: up(GATE_RMS * scale) }), GATE_MAX, GATE_RMS).rmsOk).toBe(false);
    }
    // Bound: tailBound * range + 2^-20 * (scale + peak), all exact binary fractions here.
    const b = { tailBound: 2 ** -12, range: 0.5, scale: 1, peak: 3 };
    const bound = 2 ** -13 + 2 ** -20 * 4;
    for (const region of ['seam', 'interior'] as const) {
      expect(rowGate(row({ ...b, region, max: bound }), GATE_MAX, GATE_RMS).boundOk).toBe(true);
      expect(rowGate(row({ ...b, region, max: up(bound) }), GATE_MAX, GATE_RMS).boundOk).toBe(false);
      // The additive term counts the peak: with peak 0 the same max is over the bound.
      expect(rowGate(row({ ...b, peak: 0, region, max: bound }), GATE_MAX, GATE_RMS).boundOk).toBe(false);
      expect(rowGate(row({ ...b, region, max: 2 ** -13 + 2 ** -19 }), GATE_MAX, GATE_RMS).boundOk).toBe(true);
    }
    // The bound is not applied at borders and corners (the oracle's own residual lives there).
    for (const region of ['border', 'corner'] as const) {
      expect(rowGate(row({ ...b, region, max: 1e-3 }), GATE_MAX, GATE_RMS).boundOk).toBe(true);
    }
  });
});

describe('measure', () => {
  for (const tc of CASES) {
    it(`frozen gates hold per region against the global oracle (${tc.id}: ${tc.label}, K ${tc.noiseToSignal}, R ${tc.supportRadius})`, () => {
      for (const id of IMAGE_IDS) {
        const run = measuredRun(tc.id, id);
        expect(run.rows.length).toBeGreaterThan(0);
        assertGates(run.rows);
        if (run.alphaChannel !== null) {
          for (let i = run.alphaChannel; i < run.source.data.length; i += run.source.channels) {
            expect(Object.is(run.tiled.data[i], run.source.data[i])).toBe(true);
            expect(Object.is(run.oracle.data[i], run.source.data[i])).toBe(true);
          }
        }
      }
    });
  }

  it('every region kind occurs across the measurement matrix', () => {
    const seen = new Set<string>();
    for (const tc of CASES) for (const id of IMAGE_IDS) for (const r of measuredRun(tc.id, id).rows) seen.add(r.region);
    expect([...seen].sort()).toEqual([...REGIONS].sort());
  });
});
