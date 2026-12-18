import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { applyFilterStackV2Cpu, type FilterStackV2 } from '../filter-contract.ts';
import {
  FILTER_REGISTRY,
  registeredFilterTypes,
  type FilterAlgorithm,
  type FilterDefinition,
  type FilterParams,
  type FilterRaster,
} from '../filter-registry.ts';
import { decodeQ20Table, fringeGateQ12, linearQ16, linearToOklabQ16, reduceColorFringingInt } from '../defringe-int.ts';
import type { ReduceColorFringingParams } from '../reduce-color-fringing.ts';
import { gaussianBlurRgba8, gaussianWeights } from '../gaussian.ts';
import { runSliced } from '../sliced-runner.ts';

/**
 * PEWORK-1030 (audit C slice G-INV, finding M4): the invariants EVERY registered filter algorithm
 * keeps, checked by one parameterised suite over the whole registry, every stored algorithm of
 * every entry, at its default, all-minimum and all-maximum parameters and one hand-picked interior
 * setting (`MID`).
 *
 * 1. Coverage. Every registered type has either an independent oracle here (`ORACLES`, written from
 *    the formula in the module header, not copied from the code) or a row in `UNCOVERED` with the
 *    reason, a row in `BEHAVIOUR` and, if it has parameters, in `MID`. Registering a filter without
 *    them turns this file red. Each oracle is also compared on 40 seeded random images and settings.
 * 2. Output shape: a new `Uint8ClampedArray` of the input's length; the input is not touched; the
 *    same input twice gives the same bytes.
 * 3. Halo sufficiency: the output at a pixel equals the output of the filter run on just the
 *    pixel's ±halo window cropped out of the image (so nothing past the declared halo is read),
 *    and changing a pixel just outside the halo changes nothing there. Halo tightness, where it
 *    should hold: cropping one pixel less DOES change some output.
 * 4. Transparency: a transparent black image maps to the pinned `transparentBlack` pixel; the
 *    colour hidden under alpha 0 never changes a visible output pixel (premultiplied averaging);
 *    a flat image of any colour and alpha, semi-transparent included, is a fixed point of every
 *    averaging filter and maps to the hand-computed pixel for the others.
 * 5. Alpha: kept exactly, or within the window's alpha range, as `BEHAVIOUR` says.
 * 6. Selection: through `applyFilterStackV2Cpu`, coverage is applied exactly once, after the
 *    stack, as the premultiplied masked replacement of `filter-contract.ts` (oracle below): mask 0
 *    is the original bytes, 255 the filter's bytes, anything between the documented blend.
 * 7. Identity: wherever `isIdentity` says so, the bytes come back unchanged.
 * 8. Forms: the sliced form joins to `cpu`'s bytes; a `run` GPU form, given a runner whose
 *    `gaussianBlur` is the CPU Gaussian (the GPU passes are proved byte-identical to it in
 *    `webgl2-gaussian.test.ts` and in Chrome), gives `cpu`'s bytes.
 * 9. A sha256 pin per (type, algo, parameter set) on one fixed synthetic image.
 *
 * HOW THE PINS ARE JUSTIFIED, AND HOW TO RE-PIN. A pin is not "whatever the code printed": for a
 * type in `ORACLES`, the same run is first asserted equal, byte for byte, to the independent
 * oracle, so the pin is the hash of the oracle's output and records the arithmetic the formula
 * defines. For a type in `UNCOVERED` the pin is a self-pin (a regression tripwire only), as its row
 * says. A stored algo never changes its bytes, so a failing pin is never fixed by editing it:
 * - the arithmetic changed on purpose: register it as a NEW algo (the old one stays, with its pins)
 *   and add pins for the new one;
 * - the fixture image or a parameter set changed on purpose: run this file, check that every oracle
 *   assertion passes, and copy the printed hashes into `PINS` in the same commit, saying why.
 */

type Raster = { width: number; height: number; data: Uint8ClampedArray };
type Oracle = (raster: FilterRaster, params: FilterParams) => Uint8ClampedArray;

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** A seeded LCG; the high byte of each state. */
const lcg = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 24;
  };
};

/** Random colour, and alpha of every kind: 0 (a quarter), 1..254 (a quarter), 255 (half). */
const noiseImage = (width: number, height: number, seed: number): Raster => {
  const next = lcg(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = next();
    data[i + 1] = next();
    data[i + 2] = next();
    const kind = next() & 3;
    data[i + 3] = kind === 0 ? 0 : kind === 1 ? 1 + (next() % 254) : 255;
  }
  return { width, height, data };
};

/** Ramps with a little noise and a few transparent pixels: neighbours are close in tone. */
const smoothImage = (width: number, height: number, seed: number): Raster => {
  const next = lcg(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = 40 + x * 2 + (next() & 3);
      data[i + 1] = 30 + y * 2 + (next() & 3);
      data[i + 2] = 90 + ((x + y) & 7) + (next() & 3);
      const kind = next() & 15;
      data[i + 3] = kind === 0 ? 0 : kind === 1 ? 128 + (next() & 63) : 255;
    }
  }
  return { width, height, data };
};

/** The fixed image every pin and oracle comparison runs on. Changing it re-pins (see header). */
const FIXED = noiseImage(24, 20, 0x1030);

const flat = (width: number, height: number, pixel: readonly number[]): Raster => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(pixel, i);
  return { width, height, data };
};

const copy = (raster: Raster): Raster => ({ ...raster, data: raster.data.slice() });

const crop = (raster: Raster, x0: number, y0: number, width: number, height: number): Raster => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const from = ((y0 + y) * raster.width + x0) * 4;
    data.set(raster.data.subarray(from, from + width * 4), y * width * 4);
  }
  return { width, height, data };
};

const pixelAt = (raster: Raster | Uint8ClampedArray, width: number, x: number, y: number) => {
  const data = raster instanceof Uint8ClampedArray ? raster : raster.data;
  const o = (y * width + x) * 4;
  return [data[o], data[o + 1], data[o + 2], data[o + 3]];
};

const sha256 = (bytes: Uint8ClampedArray) =>
  createHash('sha256')
    .update(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    .digest('hex');

// ---------------------------------------------------------------------------------------------
// Independent oracles, from the formulas in each module's header (clamp-to-edge throughout)
// ---------------------------------------------------------------------------------------------

/** How many of the offsets -r..r land on each index of a clamped axis of `size` from `position`. */
const clampedCounts = (position: number, radius: number, size: number): Int32Array => {
  const counts = new Int32Array(size);
  for (let offset = -radius; offset <= radius; offset++) {
    counts[Math.min(size - 1, Math.max(0, position + offset))] += 1;
  }
  return counts;
};

/** The window of (x, y) as a weighted multiset of source pixels: [pixel index, multiplicity]. */
const clampedWindow = (raster: FilterRaster, x: number, y: number, radius: number): [number, number][] => {
  const cx = clampedCounts(x, radius, raster.width);
  const cy = clampedCounts(y, radius, raster.height);
  const window: [number, number][] = [];
  for (let sy = 0; sy < raster.height; sy++) {
    if (cy[sy] === 0) continue;
    for (let sx = 0; sx < raster.width; sx++) {
      if (cx[sx] !== 0) window.push([sy * raster.width + sx, cx[sx] * cy[sy]]);
    }
  }
  return window;
};

const forEachPixel = (raster: FilterRaster, body: (x: number, y: number, offset: number) => void) => {
  for (let y = 0; y < raster.height; y++) {
    for (let x = 0; x < raster.width; x++) body(x, y, (y * raster.width + x) * 4);
  }
};

/** Invert (`tools/invert.ts`, version 1): each of R, G, B becomes 255 - v, alpha kept. */
const invertOracle: Oracle = ({ data }) => {
  const out = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i += 4) {
    out.set([255 - data[i], 255 - data[i + 1], 255 - data[i + 2], data[i + 3]], i);
  }
  return out;
};

/**
 * Box Blur (`box-blur.ts` header): over the (2r+1)^2 clamped window, SA = sum of alpha and
 * SC = sum of colour * alpha; alpha = floor((SA + floor(n/2)) / n); colour = floor((SC + floor(SA/2))
 * / SA), or the centre's colour when SA = 0.
 */
const boxOracle: Oracle = (raster, { radius }) => {
  const { data } = raster;
  const out = new Uint8ClampedArray(data.length);
  const n = (2 * radius + 1) * (2 * radius + 1);
  forEachPixel(raster, (x, y, o) => {
    let sa = 0;
    const sc = [0, 0, 0];
    for (const [pixel, weight] of clampedWindow(raster, x, y, radius)) {
      const a = data[pixel * 4 + 3];
      sa += weight * a;
      for (let c = 0; c < 3; c++) sc[c] += weight * data[pixel * 4 + c] * a;
    }
    out[o + 3] = Math.floor((sa + Math.floor(n / 2)) / n);
    for (let c = 0; c < 3; c++) out[o + c] = sa === 0 ? data[o + c] : Math.floor((sc[c] + Math.floor(sa / 2)) / sa);
  });
  return out;
};

/**
 * Gaussian Blur (`gaussian.ts` header, the card's arithmetic). The 14-bit weights are
 * `gaussianWeights`, which `gaussian-weights.digest.test.ts` matches against an independent Python
 * implementation. Pass 1, along each row: Tc = round(sum w * c * a / 2^14) and
 * Ta = round(sum w * a / 2^6), half up. Pass 2, down each column of those: S. Then
 * D = round(Sa / 2^8), alpha = round(Sa / 2^22), colour = round(Sc / D) half up (floor((Sc +
 * floor(D/2)) / D)), saturated, or the source colour when D = 0.
 */
const gaussianOracle: Oracle = (raster, { radius }) => {
  const { width, height, data } = raster;
  const weights = gaussianWeights(radius);
  const h = (weights.length - 1) / 2;
  const at = (v: number, size: number) => Math.min(size - 1, Math.max(0, v));
  const pass1 = new Float64Array(width * height * 4); // Tr, Tg, Tb, Ta
  forEachPixel(raster, (x, y, o) => {
    const sums = [0, 0, 0, 0];
    for (let i = -h; i <= h; i++) {
      const s = (y * width + at(x + i, width)) * 4;
      const w = weights[i + h];
      for (let c = 0; c < 3; c++) sums[c] += w * data[s + c] * data[s + 3];
      sums[3] += w * data[s + 3];
    }
    for (let c = 0; c < 3; c++) pass1[o + c] = Math.floor((sums[c] + 8192) / 16384);
    pass1[o + 3] = Math.floor((sums[3] + 32) / 64);
  });
  const out = new Uint8ClampedArray(data.length);
  forEachPixel(raster, (x, y, o) => {
    const sums = [0, 0, 0, 0];
    for (let i = -h; i <= h; i++) {
      const s = (at(y + i, height) * width + x) * 4;
      for (let c = 0; c < 4; c++) sums[c] += weights[i + h] * pass1[s + c];
    }
    const d = Math.floor((sums[3] + 128) / 256);
    for (let c = 0; c < 3; c++) out[o + c] = d > 0 ? Math.floor((sums[c] + Math.floor(d / 2)) / d) : data[o + c];
    out[o + 3] = Math.floor((sums[3] + 2097152) / 4194304);
  });
  return out;
};

/**
 * Unsharp Mask (`unsharp-mask.ts` header): per colour channel, d = s - b with b the Gaussian; when
 * |d| >= threshold the channel becomes s + sign(d) * floor((|d| * amount + 50) / 100), saturated;
 * alpha kept.
 */
const unsharpOracle: Oracle = (raster, { amount, radius, threshold }) => {
  const blur = gaussianOracle(raster, { radius });
  const { data } = raster;
  const out = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i++) {
    if (i % 4 === 3) {
      out[i] = data[i];
      continue;
    }
    const d = data[i] - blur[i];
    const boost = Math.abs(d) >= threshold ? Math.floor((Math.abs(d) * amount + 50) / 100) : 0;
    out[i] = data[i] + (d < 0 ? -boost : boost);
  }
  return out;
};

/** High Pass (`unsharp-mask.ts` header): s - b + 128 per colour channel, saturated; alpha kept. */
const highPassOracle: Oracle = (raster, { radius }) => {
  const blur = gaussianOracle(raster, { radius });
  const out = new Uint8ClampedArray(raster.data.length);
  for (let i = 0; i < out.length; i++) out[i] = i % 4 === 3 ? raster.data[i] : raster.data[i] - blur[i] + 128;
  return out;
};

/** The value of rank `rank` (0-based) in a weighted multiset of bytes, by counting. */
const weightedRank = (values: [number, number][], rank: number): number => {
  const histogram = new Float64Array(256);
  for (const [value, weight] of values) histogram[value] += weight;
  let seen = 0;
  for (let v = 0; v < 256; v++) {
    seen += histogram[v];
    if (seen > rank) return v;
  }
  throw new Error('rank past the multiset');
};

/**
 * Median, 'ignore-transparent' (`util/studio-filters.ts` header): the LOWER median, rank
 * floor((n - 1) / 2) of n values, per channel over the (2r+1)^2 clamped window. Alpha over the whole
 * window; each colour channel over the window pixels with alpha > 0 only, keeping the pixel's own
 * colour when there is none.
 */
const medianOracle: Oracle = (raster, { radius }) => {
  const { data } = raster;
  const out = new Uint8ClampedArray(data.length);
  forEachPixel(raster, (x, y, o) => {
    const window = clampedWindow(raster, x, y, radius);
    const n = window.reduce((sum, [, weight]) => sum + weight, 0);
    out[o + 3] = weightedRank(
      window.map(([pixel, weight]) => [data[pixel * 4 + 3], weight]),
      Math.floor((n - 1) / 2)
    );
    const visible = window.filter(([pixel]) => data[pixel * 4 + 3] > 0);
    const nc = visible.reduce((sum, [, weight]) => sum + weight, 0);
    for (let c = 0; c < 3; c++) {
      out[o + c] =
        nc === 0
          ? data[o + c]
          : weightedRank(
              visible.map(([pixel, weight]) => [data[pixel * 4 + c], weight]),
              Math.floor((nc - 1) / 2)
            );
    }
  });
  return out;
};

/**
 * Dust & Scratches (`util/studio-filters.ts` header): M = the median above; a pixel becomes M when
 * its tonal distance from M is >= threshold, and keeps its own bytes otherwise. Tonal distance is
 * max(|dR|, |dG|, |dB|, |dA|), or |dA| alone when either pixel has alpha 0.
 */
const dustOracle: Oracle = (raster, params) => {
  const median = medianOracle(raster, { radius: params.radius });
  const { data } = raster;
  const out = new Uint8ClampedArray(data.length);
  for (let o = 0; o < data.length; o += 4) {
    let d = Math.abs(data[o + 3] - median[o + 3]);
    if (data[o + 3] !== 0 && median[o + 3] !== 0) {
      for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(data[o + c] - median[o + c]));
    }
    out.set((d >= params.threshold ? median : data).subarray(o, o + 4), o);
  }
  return out;
};

/**
 * The selection step of `filter-contract.ts` (`replaceByCoverage` header), written again from its
 * words: k = 0 is the original, k = 255 the filtered bytes; otherwise A = a0 (255 - k) + a1 k,
 * alpha = floor((A + 127) / 255), colour = floor((c0 a0 (255 - k) + c1 a1 k + floor(A / 2)) / A),
 * or c0 when A = 0.
 */
const coverageOracle = (original: Uint8ClampedArray, filtered: Uint8ClampedArray, mask: Uint8Array) => {
  const out = new Uint8ClampedArray(original.length);
  mask.forEach((k, pixel) => {
    const o = pixel * 4;
    if (k === 0 || k === 255) {
      out.set((k === 0 ? original : filtered).subarray(o, o + 4), o);
      return;
    }
    const w0 = original[o + 3] * (255 - k);
    const w1 = filtered[o + 3] * k;
    const total = w0 + w1;
    out[o + 3] = Math.floor((total + 127) / 255);
    for (let c = 0; c < 3; c++) {
      out[o + c] =
        total === 0
          ? original[o + c]
          : Math.floor((original[o + c] * w0 + filtered[o + c] * w1 + Math.floor(total / 2)) / total);
    }
  });
  return out;
};

// ---------------------------------------------------------------------------------------------
// The per-type tables. Every registered type must appear in BEHAVIOUR and in exactly one of
// ORACLES or UNCOVERED; a new registration without them fails 'covers every registered filter'.
// ---------------------------------------------------------------------------------------------

/** Independent oracles, by type; each applies to every algo listed in `ORACLE_ALGOS`. */
const ORACLES: Readonly<Record<string, Oracle>> = {
  'adjustment.invert': invertOracle,
  'blur.box': boxOracle,
  'blur.gaussian': gaussianOracle,
  'sharpen.unsharp-mask': unsharpOracle,
  'other.high-pass': highPassOracle,
  'noise.median': medianOracle,
  'noise.dust-and-scratches': dustOracle,
};

/** The algos the oracles above define. A new algo of a covered type needs its own oracle. */
const ORACLE_ALGOS: Readonly<Record<string, readonly number[]>> = {
  'adjustment.invert': [1],
  'blur.box': [1],
  'blur.gaussian': [1],
  'sharpen.unsharp-mask': [1],
  'other.high-pass': [1],
  'noise.median': [1],
  'noise.dust-and-scratches': [1],
};

/** Registered types with no byte-exact independent oracle here, and why. Pins for these are self-pins. */
const UNCOVERED: Readonly<Record<string, string>> = {
  'blur.surface':
    'Surface Blur weights neighbours by 1 - sqrt(d2) / (r + 1) in doubles, so a byte-exact oracle would ' +
    'transcribe the implementation; its independent bilateral oracle (`studio-filters.test.ts`) agrees within ' +
    '±1 level only. Byte identity rests on the self-pin below and the util’s tiling/apron tests.',
  'other.fringe-reduction':
    'Reduce Color Fringing algo 1 IS an integer design defined by its tables (sRGB, cube root, hue, weights): a ' +
    'byte-exact oracle here would transcribe `defringe-int.ts`. Its stages are pinned by table and output digests ' +
    'and hand ties in `defringe-int.test.ts`, its quality is measured against the float version within the ' +
    'contract (`defringe-quality.test.ts`), and the shader equals it in `webgl2-defringe.test.ts`. Self-pins here.',
};

type Behaviour = Readonly<{
  /** 'kept': out alpha = in alpha. 'window': out alpha within the min..max of in alpha over the halo window. */
  alpha: 'kept' | 'window';
  /** What a flat image of colour c and alpha a becomes: itself, inverted colour, or 128 grey. */
  flat: 'fixed' | 'invert' | 'grey';
  /** What (0, 0, 0, 0) everywhere becomes. */
  transparentBlack: readonly [number, number, number, number];
}>;

const BEHAVIOUR: Readonly<Record<string, Behaviour>> = {
  'adjustment.invert': { alpha: 'kept', flat: 'invert', transparentBlack: [255, 255, 255, 0] },
  'blur.box': { alpha: 'window', flat: 'fixed', transparentBlack: [0, 0, 0, 0] },
  'blur.gaussian': { alpha: 'window', flat: 'fixed', transparentBlack: [0, 0, 0, 0] },
  'sharpen.unsharp-mask': { alpha: 'kept', flat: 'fixed', transparentBlack: [0, 0, 0, 0] },
  'other.high-pass': { alpha: 'kept', flat: 'grey', transparentBlack: [128, 128, 128, 0] },
  // A flat image has no edge, so no pixel is gated and every byte stays; alpha is never touched.
  'other.fringe-reduction': { alpha: 'kept', flat: 'fixed', transparentBlack: [0, 0, 0, 0] },
  'noise.median': { alpha: 'window', flat: 'fixed', transparentBlack: [0, 0, 0, 0] },
  'blur.surface': { alpha: 'window', flat: 'fixed', transparentBlack: [0, 0, 0, 0] },
  'noise.dust-and-scratches': { alpha: 'window', flat: 'fixed', transparentBlack: [0, 0, 0, 0] },
};

/**
 * (type @ algo : parameter set) where cropping to halo - 1 is expected NOT to change any output on
 * the smooth fixture, and why. Every other checked set must be tight.
 */
const NOT_TIGHT: Readonly<Record<string, string>> = {
  'blur.gaussian@1:min':
    'At radius 0.1 the halo is ceil(3 * 0.1) = 1 but both outer taps quantize to weight 0 (the filter is the ' +
    'identity there), so the declared halo is one more than the reach. Safe: over-declaring only costs apron.',
  'sharpen.unsharp-mask@1:min': 'Its blur is Gaussian radius 0.1: see blur.gaussian@1:min.',
  'other.high-pass@1:min': 'Its blur is Gaussian radius 0.1: see blur.gaussian@1:min.',
  'other.fringe-reduction@1:min':
    'Both amounts are 0 at the minimum: no pixel is gated, the filter is the identity, as its isIdentity says.',
  'blur.surface@1:min':
    'Threshold 1 gives weight 1 - d to a neighbour at tonal distance d < 1, i.e. only to identical pixels, ' +
    'whose mean is the pixel itself: the filter is the identity at threshold 1, as its isIdentity says.',
};

/**
 * Types whose output at a visible pixel DOES depend on the colour hidden under alpha 0, and why. The invariant is
 * checked the other way round for them (some visible pixel must move), so a row that is no longer true fails.
 */
const READS_HIDDEN_COLOUR: Readonly<Record<string, string>> = {
  'other.fringe-reduction':
    'Algo 1 (DF-2, as landed) detects edges on the straight linear RGB of every pixel: the luminance window ' +
    '(max - min) and the Sobel magnitudes read the colour of alpha-0 pixels, so a hidden colour can open or close ' +
    'the gate of a visible neighbour. Only the gate: the chroma it propagates is weighted by alpha, so a hidden ' +
    'colour is never copied into a visible pixel. Accepted for algo 1 because it is not reachable: the filter ' +
    'processor (src/tools/filter.ts) reads its input from a 2D canvas (drawImage, then getImageData), and canvas ' +
    'storage is premultiplied, so RGB under alpha 0 reads back as (0, 0, 0). A future input path that does not go ' +
    'through a canvas must bring algo 2.',
};

/** Algo 1's fringe gate (Q12) for a raster, set up exactly as `reduceColorFringingInt` sets it up. */
const fringeGateOf = (raster: Raster, params: ReduceColorFringingParams): Int32Array => {
  const count = raster.width * raster.height;
  const decode = decodeQ20Table();
  const linear = new Int32Array(count * 3);
  const alpha = new Uint8Array(count);
  const lab = new Int32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const [r, g, b, a] = raster.data.subarray(i * 4, i * 4 + 4);
    linear.set([linearQ16(r!), linearQ16(g!), linearQ16(b!)], i * 3);
    alpha[i] = a!;
    linearToOklabQ16(decode[r!]!, decode[g!]!, decode[b!]!, lab, i * 3);
  }
  return fringeGateQ12(raster.width, raster.height, linear, alpha, lab, params);
};

/** Parameter sets that are not an identity but leave `FIXED` unchanged, and why. */
const STILL_ON_FIXTURE: Readonly<Record<string, string>> = {
  'sharpen.unsharp-mask@1:max':
    'Threshold 255 moves a channel only where it is exactly 255 from its blur (0 beside 255 everywhere ' +
    'around), which a blur of radius 64 over this noise never is.',
};

/**
 * sha256 of `cpu` on `FIXED`, per type @ algo and parameter set. For types in ORACLES the bytes are
 * first asserted equal to the oracle's, so these are the oracle's hashes; for UNCOVERED types they
 * are self-pins. Never edit one to make a run pass: see the header.
 */
const FIXED_SHA = '6e1adfccb8aae6d00c4b9a38f833fe4b0eec27441e5a6d67585a7da829d9d72d';
/** Median radius 1 = Dust & Scratches radius 1 at threshold 0 (every pixel replaced by the median). */
const MEDIAN_R1_SHA = '10cc5f2cdc14ece0c82addc48f20ebd8088879a7c20f098233ad15883ab63778';
const PINS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'adjustment.invert@1': { default: 'c4e9826086abacc657298422f358a639b7d5e5f4a0f0d44fabea03da08940c34' },
  'blur.box@1': {
    default: 'aefc1c29ebebb6758727307309c115c8ae15eb194c088bb4af352bd80739ee30',
    max: 'a5b1ee443681b39de7a99da9e562c1c4928afa1fd3b08ca1969a946ee014bb71',
    mid: 'fb5055da1cf5ba3628961a31767da515c8144269f89e7d60f77a529f7ef324fe',
  },
  'blur.gaussian@1': {
    default: 'c56e03e0fb62d21b4c1601448b27f18b924d84b8483a995562980b86eeb530e4',
    min: FIXED_SHA, // radius 0.1 is the identity
    max: '0456b31e7525c11502776b8bbbd6ff91b1f882531c00127e5d41fe3e2277648a',
    mid: 'df2bd6ab983d24aa391af1207d7f1b5655cc71ac4cc52769fca469c3cd7fb629',
  },
  'sharpen.unsharp-mask@1': {
    default: '8c399b706b47f93a2dcfc06d4a600f931eca57ef5be0fcf806de46aec974a5d7',
    min: FIXED_SHA, // radius 0.1: the blur is the source
    max: FIXED_SHA, // see STILL_ON_FIXTURE
    mid: '4e3cee04f8eea9ad594b6f69a9af8bfa0f238a9d8e389155c0105a2ed0814872',
  },
  'other.high-pass@1': {
    default: '9645643ac242f7fb878da53b30f2528a93f531cf27bbf5fa311793ae939d9865',
    min: 'e5187c85cd603b3d9bed6ff161740e86f2b2a59a319ecf09fb7081ee18c4d156',
    max: 'c8859b4f2ecd265214aae1427b0c5592afcdde6cf5f7788e64e4e281121b10f6',
    mid: 'd8939747b811e4f4fd276bac18ab7f825da280959de343f7206f96a3d3aa6449',
  },
  'other.fringe-reduction@1': {
    // Self-pins (UNCOVERED).
    default: '69b4a03cb35e0b453f4b8b7da7ab42fa17e85075df016635b87d2ff2d1106032',
    min: FIXED_SHA, // both amounts 0 is the identity
    max: 'cac345fc06f31cd4b389b286865034c5ad825fe495ca66108ae1886393c5e760',
    mid: '51ccb781acf55f2bf9fd5414a979f11eb45650bf41106b35314f643ebd8bd7f5',
  },
  'noise.median@1': {
    default: MEDIAN_R1_SHA,
    max: 'c17152c96eb579335ad1324da876555f8038444a75c91f2fe842a1237e48a8c6',
    mid: '279511eb52152e0656b9ce74bcafe71631d69f981f6718f94a3b839b53613658',
  },
  'blur.surface@1': {
    // Self-pins (UNCOVERED).
    default: '3db5bbee432fd879cdc0b29220f4f57f67a6c538ace9944e9ad58334f4d2f76d',
    min: FIXED_SHA, // threshold 1 is the identity
    max: '50fd1b3f6607b66d2e1960e5959cd2592206e1eb0bc9da2b9d8f28a84875aae0',
    mid: '4a5a39e5799134f038b6182c1a385f169dbfc3ee868824d7e9199e03dc7cc0c3',
  },
  'noise.dust-and-scratches@1': {
    default: MEDIAN_R1_SHA,
    max: 'f1e9fabc047a6b0fcab96ee0cfc185a6d769e3ba46f8892a8951b59a2d38ed1e',
    mid: 'b9d279fc43097fa6efb3f6dadfe7c0f7e790f75a1c70ea7731d9f74e9abdb90c',
  },
};

// ---------------------------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------------------------

type ParamSetName = 'default' | 'min' | 'max' | 'mid';
type ParamSet = Readonly<{ name: ParamSetName; params: FilterParams }>;

/**
 * One hand-picked interior setting per type with parameters, chosen to land on the rounding ties the
 * end points miss: Unsharp Mask's Amount 250 makes |d| * amount + 50 a multiple of 100 for every
 * odd |d|, so a change to its half-up rounding shows; the radii are not on a whole sigma. A type
 * with parameters and no row fails 'covers every registered filter'.
 */
const MID: Readonly<Record<string, FilterParams>> = {
  'blur.box': { radius: 3 },
  'blur.gaussian': { radius: 2.5 },
  'sharpen.unsharp-mask': { amount: 250, radius: 2.5, threshold: 5 },
  'other.high-pass': { radius: 7.3 },
  // Amounts off the ends (the mix's rounding), a width and a reach that neither end reaches.
  'other.fringe-reduction': { purpleAmount: 40, greenAmount: 70, fringeWidth: 2, reach: 3 },
  'noise.median': { radius: 3 },
  'blur.surface': { radius: 4, threshold: 40 },
  'noise.dust-and-scratches': { radius: 3, threshold: 25 },
};

/** The default, all-minimum, all-maximum and `MID` parameters, without repeats (a filter with none has one). */
const paramSets = (definition: FilterDefinition): ParamSet[] => {
  const pick = (key: 'default' | 'min' | 'max') =>
    Object.fromEntries(definition.params.map((schema) => [schema.key, schema[key]]));
  const sets: ParamSet[] = [];
  const candidates: [ParamSetName, FilterParams | undefined][] = [
    ['default', pick('default')],
    ['min', pick('min')],
    ['max', pick('max')],
    ['mid', MID[definition.type]],
  ];
  for (const [name, params] of candidates) {
    if (params && !sets.some((set) => JSON.stringify(set.params) === JSON.stringify(params)))
      sets.push({ name, params });
  }
  return sets;
};

type Case = Readonly<{
  label: string;
  type: string;
  algo: number;
  definition: FilterDefinition;
  algorithm: FilterAlgorithm;
  set: ParamSet;
}>;

const casesOf = (registry: Readonly<Record<string, FilterDefinition>>): Case[] =>
  Object.entries(registry).flatMap(([type, definition]) =>
    Object.entries(definition.algorithms).flatMap(([algo, algorithm]) =>
      paramSets(definition).map((set) => ({
        label: `${type}@${algo}:${set.name}`,
        type,
        algo: Number(algo),
        definition,
        algorithm,
        set,
      }))
    )
  );

const REGISTRY: Readonly<Record<string, FilterDefinition>> = FILTER_REGISTRY;
const CASES = casesOf(REGISTRY);

const run = (c: Case, raster: Raster) => c.algorithm.cpu(raster, c.set.params, 'clamp');

/** The types a table is missing, and the rows it holds for no registered type. */
const coverageGaps = (types: readonly string[]) => {
  const problems: string[] = [];
  for (const type of types) {
    const oracle = Object.prototype.hasOwnProperty.call(ORACLES, type);
    const uncovered = Object.prototype.hasOwnProperty.call(UNCOVERED, type);
    if (oracle === uncovered) problems.push(`${type}: needs exactly one of ORACLES or UNCOVERED`);
    if (!Object.prototype.hasOwnProperty.call(BEHAVIOUR, type)) problems.push(`${type}: no BEHAVIOUR row`);
    const hasParams = (REGISTRY[type]?.params.length ?? 1) > 0;
    if (hasParams !== Object.prototype.hasOwnProperty.call(MID, type)) problems.push(`${type}: MID row`);
  }
  for (const table of [ORACLES, UNCOVERED, BEHAVIOUR, ORACLE_ALGOS, MID]) {
    for (const type of Object.keys(table)) if (!types.includes(type)) problems.push(`${type}: not registered`);
  }
  return problems;
};

/** Both fixtures: close tones (edge-aware filters weigh neighbours) and noise (sharpeners move bytes). */
const HALO_IMAGES = [smoothImage, noiseImage];

/**
 * The pixels where the output differs from the output of the filter run on the pixel's ±reach
 * window alone. Geometry: a square image when the halo is small, else a strip along each axis
 * (the reach along the other axis is then the whole strip, identical in both runs). Also changes
 * the pixels just past the halo (reach + 1) and reports any output change at the checked pixel.
 */
const haloMismatches = (
  cpu: (raster: Raster) => Uint8ClampedArray,
  halo: number,
  reach: number,
  makeImage: (width: number, height: number, seed: number) => Raster = smoothImage
): string[] => {
  const mismatches: string[] = [];
  const geometries: [number, number, 'x' | 'y' | 'xy'][] =
    halo <= 10
      ? [[2 * halo + 5, 2 * halo + 5, 'xy']]
      : [
          [2 * halo + 5, 3, 'x'],
          [3, 2 * halo + 5, 'y'],
        ];
  for (const [width, height, axes] of geometries) {
    const image = makeImage(width, height, 0x5eed + width * 7 + height);
    const full = cpu(image);
    const inX = axes !== 'y';
    const inY = axes !== 'x';
    // Interior pixels (the whole window inside the image) and the first three on each side, whose
    // window clamps at the image edge: there the crop runs from the edge to reach past the pixel.
    const along = (size: number) => [
      ...new Set([0, 1, 2, halo, halo + 1, halo + 2, halo + 3, halo + 4, size - 3, size - 2, size - 1]),
    ];
    const xs = inX ? along(width) : [1];
    const ys = inY ? along(height) : [1];
    for (const y of ys) {
      for (const x of xs) {
        const x0 = inX ? Math.max(0, x - reach) : 0;
        const y0 = inY ? Math.max(0, y - reach) : 0;
        const x1 = inX ? Math.min(width - 1, x + reach) : width - 1;
        const y1 = inY ? Math.min(height - 1, y + reach) : height - 1;
        const window = crop(image, x0, y0, x1 - x0 + 1, y1 - y0 + 1);
        const cropped = cpu(window);
        const got = pixelAt(cropped, window.width, x - x0, y - y0);
        const want = pixelAt(full, width, x, y);
        if (got.join() !== want.join()) mismatches.push(`(${x},${y}) crop ${got} != full ${want}`);
      }
    }
    if (reach !== halo) continue;
    // Just outside: change every pixel at distance halo + 1 from the centre pixel that exists.
    const cx = inX ? halo + 2 : 1;
    const cy = inY ? halo + 2 : 1;
    const perturbed = copy(image);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (Math.max(inX ? Math.abs(x - cx) : 0, inY ? Math.abs(y - cy) : 0) !== halo + 1) continue;
        const o = (y * width + x) * 4;
        perturbed.data.set([255 - image.data[o], 255 - image.data[o + 1], 255 - image.data[o + 2], 255], o);
      }
    }
    const after = pixelAt(cpu(perturbed), width, cx, cy);
    const before = pixelAt(full, width, cx, cy);
    if (after.join() !== before.join()) mismatches.push(`(${cx},${cy}) moved when only pixels past the halo changed`);
  }
  return mismatches;
};

describe('every registered filter keeps the registry’s invariants (G-INV)', () => {
  it('covers every registered filter: an oracle or an UNCOVERED reason, and a BEHAVIOUR row', () => {
    expect(coverageGaps(registeredFilterTypes())).toEqual([]);
    for (const [type, algos] of Object.entries(ORACLE_ALGOS)) {
      expect(Object.keys(REGISTRY[type].algorithms).map(Number), `${type}: an algo with no oracle`).toEqual(algos);
    }
    for (const [type, reason] of Object.entries(UNCOVERED)) expect(reason.length, type).toBeGreaterThan(40);
  });

  it('the coverage check bites: a registered filter with no row is reported', () => {
    expect(coverageGaps([...registeredFilterTypes(), 'test.unlisted'])).toEqual([
      'test.unlisted: needs exactly one of ORACLES or UNCOVERED',
      'test.unlisted: no BEHAVIOUR row',
      'test.unlisted: MID row',
    ]);
    // And a row for a filter that is no longer registered is reported too.
    expect(coverageGaps(registeredFilterTypes().filter((type) => type !== 'blur.box'))).toEqual([
      'blur.box: not registered',
      'blur.box: not registered',
      'blur.box: not registered',
      'blur.box: not registered',
    ]);
  });

  it.each(CASES)('$label: new bytes of the same length, input untouched, the same bytes twice', (c) => {
    const input = copy(FIXED);
    const first = run(c, input);
    expect(first).toBeInstanceOf(Uint8ClampedArray);
    expect(first).not.toBe(input.data);
    expect(first.length).toBe(input.data.length);
    expect(input.data).toEqual(FIXED.data);
    const second = run(c, copy(FIXED));
    expect(sha256(second)).toBe(sha256(first));
    // A raster of one pixel, and a single row and column, are sizes too.
    for (const [width, height] of [
      [1, 1],
      [5, 1],
      [1, 5],
    ]) {
      const small = noiseImage(width, height, width * 31 + height);
      expect(run(c, small).length, `${width}x${height}`).toBe(width * height * 4);
    }
  });

  it.each(CASES.filter((c) => Object.prototype.hasOwnProperty.call(ORACLES, c.type)))(
    '$label: equals its independent oracle byte for byte',
    (c) => {
      const got = run(c, FIXED);
      const want = ORACLES[c.type](FIXED, c.set.params);
      const differing = [];
      for (let i = 0; i < got.length; i++) if (got[i] !== want[i]) differing.push(i);
      expect(differing.slice(0, 8), `${differing.length} bytes differ`).toEqual([]);
      // The fixture is a real test of the filter: it moves bytes, unless the parameters are an
      // identity or `STILL_ON_FIXTURE` says why they leave this image alone.
      const still = c.definition.isIdentity?.(c.set.params) || Object.hasOwn(STILL_ON_FIXTURE, c.label);
      expect(sha256(got) === sha256(FIXED.data), 'the fixture is left as it was').toBe(Boolean(still));
    }
  );

  it('pins exactly the cases there are, and FIXED_SHA is the fixture itself', () => {
    expect(sha256(FIXED.data)).toBe(FIXED_SHA);
    expect(Object.entries(PINS).flatMap(([key, sets]) => Object.keys(sets).map((name) => `${key}:${name}`))).toEqual(
      CASES.map((c) => c.label)
    );
  });

  it.each(Object.keys(ORACLES))('%s: equals its oracle on 40 seeded random images and settings', (type) => {
    const definition = REGISTRY[type];
    const next = lcg(type.length * 7919);
    for (let draw = 0; draw < 40; draw++) {
      // A grid value of each parameter, uniformly over its steps, and an image of 1..12 x 1..9.
      const params = Object.fromEntries(
        definition.params.map((schema) => {
          const scale = schema.type === 'integer' ? 1 : 10 ** schema.decimals;
          const steps = Math.round(((schema.max - schema.min) * scale) / Math.round(schema.step * scale));
          const pick = Math.floor(((next() << 8) | next()) / (65536 / (steps + 1)));
          return [schema.key, Math.round(schema.min * scale + pick * Math.round(schema.step * scale)) / scale];
        })
      );
      // Every other draw nearly transparent: low alpha is where a rounding change in the
      // premultiplied sums reaches the colour bytes.
      const image = noiseImage(1 + (next() % 12), 1 + (next() % 9), next() * 257 + draw);
      if (draw % 2 === 1) for (let i = 3; i < image.data.length; i += 4) image.data[i] = image.data[i] % 9;
      for (const algo of ORACLE_ALGOS[type]) {
        const got = definition.algorithms[algo].cpu(image, params, 'clamp');
        expect(got, `${type}@${algo} ${JSON.stringify(params)} ${image.width}x${image.height}`).toEqual(
          ORACLES[type](image, params)
        );
      }
    }
  });

  it.each(CASES)('$label: pinned output on the fixed image', (c) => {
    expect(sha256(run(c, FIXED)), 'see the header before changing a pin').toBe(
      PINS[`${c.type}@${c.algo}`]?.[c.set.name]
    );
  });

  it.each(CASES)(
    '$label: reads nothing past its declared halo',
    (c) => {
      const halo = c.definition.halo(c.set.params);
      expect(Number.isSafeInteger(halo) && halo >= 0).toBe(true);
      for (const image of HALO_IMAGES) {
        expect(
          haloMismatches((raster) => run(c, raster), halo, halo, image),
          image.name
        ).toEqual([]);
      }
      // Hosted unit shards run with coverage on two cores: this case takes about 4 s alone and measured 23 to 43 s
      // there (blur.surface@1:max timed out at 30 s on two runs of the same commit), so it gets the 120 s budget the
      // other exhaustive property tests use.
    },
    120_000
  );

  const tightCases = CASES.filter((c) => c.definition.halo(c.set.params) > 0 && c.definition.halo(c.set.params) <= 10);
  it.each(tightCases)('$label: needs all of its declared halo, unless NOT_TIGHT says why not', (c) => {
    const halo = c.definition.halo(c.set.params);
    const short = HALO_IMAGES.flatMap((image) => haloMismatches((raster) => run(c, raster), halo, halo - 1, image));
    if (Object.prototype.hasOwnProperty.call(NOT_TIGHT, c.label)) expect(short).toEqual([]);
    else expect(short.length, 'cropping one pixel less changed nothing').toBeGreaterThan(0);
  });

  it('NOT_TIGHT names only checked cases', () => {
    for (const label of Object.keys(NOT_TIGHT)) expect(tightCases.map((c) => c.label)).toContain(label);
  });

  it('the halo check covers the border: a filter that reads too far only at the edge fails it', () => {
    // Box Blur, except that the first pixel of each row copies the pixel halo + 1 to its right: the
    // interior is untouched, so only the clamped-window border check can see it.
    const c = CASES.find((candidate) => candidate.label === 'blur.box@1:default')!;
    const halo = c.definition.halo(c.set.params);
    const leaky = (raster: Raster) => {
      const out = run(c, raster);
      for (let y = 0; y < raster.height; y++) {
        const from = (y * raster.width + Math.min(raster.width - 1, halo + 1)) * 4;
        out.set(raster.data.subarray(from, from + 4), y * raster.width * 4);
      }
      return out;
    };
    expect(haloMismatches(leaky, halo, halo, noiseImage).length).toBeGreaterThan(0);
    expect(haloMismatches((raster) => run(c, raster), halo, halo, noiseImage)).toEqual([]);
  });

  it('the halo check bites: the same filter declaring one pixel less fails it', () => {
    for (const label of ['blur.box@1:default', 'blur.gaussian@1:default', 'noise.median@1:max', 'blur.box@1:max']) {
      const c = CASES.find((candidate) => candidate.label === label)!;
      const halo = c.definition.halo(c.set.params);
      expect(haloMismatches((raster) => run(c, raster), halo - 1, halo - 1, noiseImage).length, label).toBeGreaterThan(
        0
      );
    }
  });

  it.each(CASES)('$label: transparent black maps to its pinned pixel', (c) => {
    const out = run(c, flat(6, 5, [0, 0, 0, 0]));
    const want = BEHAVIOUR[c.type].transparentBlack;
    for (let i = 0; i < out.length; i += 4) expect([...out.subarray(i, i + 4)]).toEqual([...want]);
  });

  it.each(CASES)('$label: the colour hidden under alpha 0 never reaches a visible pixel', (c) => {
    const repainted = copy(FIXED);
    const next = lcg(77);
    for (let i = 0; i < repainted.data.length; i += 4) {
      if (repainted.data[i + 3] === 0) repainted.data.set([next(), next(), next()], i);
    }
    const before = run(c, FIXED);
    const after = run(c, repainted);
    let visible = 0;
    let moved = 0;
    const reads = Object.hasOwn(READS_HIDDEN_COLOUR, c.type) && !c.definition.isIdentity?.(c.set.params);
    for (let i = 0; i < before.length; i += 4) {
      if (before[i + 3] === 0 && after[i + 3] === 0) continue;
      visible++;
      if (after.subarray(i, i + 4).join() !== before.subarray(i, i + 4).join()) moved++;
      if (!reads) expect([...after.subarray(i, i + 4)], `pixel ${i / 4}`).toEqual([...before.subarray(i, i + 4)]);
    }
    expect(visible).toBeGreaterThan(0);
    if (!reads) return;
    // An exempt type must still show it (else its READS_HIDDEN_COLOUR row is stale), and only through the gate:
    // alpha never moves, and every visible pixel that moved is gated (G > 0) in one of the two runs and has a gate
    // that differs between the runs within its reach (its own or a neighbour's, whose weight is 1 - G). A pixel
    // whose whole window has the same gates must not move: the hidden colour changes where the filter acts, never
    // what it copies (a hidden neighbour's weight is 0 through its alpha).
    expect(moved, READS_HIDDEN_COLOUR[c.type]).toBeGreaterThan(0);
    const params = c.set.params as unknown as ReduceColorFringingParams;
    const gateBefore = fringeGateOf(FIXED, params);
    const gateAfter = fringeGateOf(repainted, params);
    for (let i = 0; i < before.length; i += 4) {
      expect(after[i + 3], `alpha of pixel ${i / 4}`).toBe(before[i + 3]);
      expect(before[i + 3], `alpha of pixel ${i / 4} against the input`).toBe(FIXED.data[i + 3]);
      // A hidden pixel keeps its own (repainted) colour: only visible pixels are asked about.
      if (before[i + 3] === 0 || after.subarray(i, i + 4).join() === before.subarray(i, i + 4).join()) continue;
      const k = i / 4;
      expect(Math.max(gateBefore[k]!, gateAfter[k]!), `gate of moved pixel ${k}`).toBeGreaterThan(0);
      const [x, y] = [k % FIXED.width, Math.floor(k / FIXED.width)];
      let gateMoved = false;
      for (let ny = Math.max(0, y - params.reach); ny <= Math.min(FIXED.height - 1, y + params.reach); ny++) {
        for (let nx = Math.max(0, x - params.reach); nx <= Math.min(FIXED.width - 1, x + params.reach); nx++) {
          const j = ny * FIXED.width + nx;
          if (gateBefore[j] !== gateAfter[j]) gateMoved = true;
        }
      }
      expect(gateMoved, `pixel ${k} moved with every gate in its window unchanged`).toBe(true);
    }
  });

  it.each(CASES)('$label: a flat image, semi-transparent included, maps to the hand-computed pixel', (c) => {
    const rule = BEHAVIOUR[c.type].flat;
    for (const pixel of [
      [200, 100, 50, 255],
      [200, 100, 50, 128],
      [7, 250, 129, 1],
      [0, 255, 0, 254],
    ]) {
      const want =
        rule === 'fixed'
          ? pixel
          : rule === 'invert'
            ? [255 - pixel[0], 255 - pixel[1], 255 - pixel[2], pixel[3]]
            : [128, 128, 128, pixel[3]];
      const out = run(c, flat(7, 6, pixel));
      for (let i = 0; i < out.length; i += 4) expect([...out.subarray(i, i + 4)], `${pixel}`).toEqual(want);
    }
  });

  it.each(CASES)('$label: alpha is kept, or stays within its window’s alpha range', (c) => {
    const out = run(c, FIXED);
    const halo = c.definition.halo(c.set.params);
    const { width, height, data } = FIXED;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        if (BEHAVIOUR[c.type].alpha === 'kept') {
          expect(out[o + 3], `(${x},${y})`).toBe(data[o + 3]);
          continue;
        }
        let low = 255;
        let high = 0;
        for (let sy = Math.max(0, y - halo); sy <= Math.min(height - 1, y + halo); sy++) {
          for (let sx = Math.max(0, x - halo); sx <= Math.min(width - 1, x + halo); sx++) {
            low = Math.min(low, data[(sy * width + sx) * 4 + 3]);
            high = Math.max(high, data[(sy * width + sx) * 4 + 3]);
          }
        }
        expect(out[o + 3] >= low && out[o + 3] <= high, `(${x},${y}) alpha ${out[o + 3]} not in ${low}..${high}`).toBe(
          true
        );
      }
    }
  });

  it.each(CASES)('$label: the selection is applied once, after the stack, by premultiplied replacement', (c) => {
    const { width, height, data } = FIXED;
    const levels = [0, 255, 1, 64, 127, 128, 200, 254];
    const mask = new Uint8Array(width * height).map(
      (_, p) => levels[((p % width) * 3 + Math.floor(p / width) * 5) % 8]
    );
    const entry = (id: string) => ({ id, type: c.type, algo: c.algo, enabled: true, params: c.set.params });
    const stack = (n: number) =>
      ({ version: 2, edge: 'clamp', filters: ['a', 'b'].slice(0, n).map(entry) }) as FilterStackV2;
    const once = run(c, FIXED);
    expect(applyFilterStackV2Cpu(data, width, height, stack(1), null)).toEqual(once);
    expect(applyFilterStackV2Cpu(data, width, height, stack(1), mask)).toEqual(coverageOracle(data, once, mask));
    // Two filters, one selection step: coverage is not applied per filter.
    const twice = c.algorithm.cpu({ width, height, data: once }, c.set.params, 'clamp');
    expect(applyFilterStackV2Cpu(data, width, height, stack(2), mask)).toEqual(coverageOracle(data, twice, mask));
    // Mask 0 everywhere is the original bytes; 255 everywhere is the filter's bytes.
    expect(applyFilterStackV2Cpu(data, width, height, stack(1), new Uint8Array(width * height))).toEqual(data);
    expect(applyFilterStackV2Cpu(data, width, height, stack(1), new Uint8Array(width * height).fill(255))).toEqual(
      once
    );
    expect(FIXED.data).toEqual(data);
  });

  it.each(Object.entries(REGISTRY).filter(([, definition]) => definition.isIdentity))(
    '%s: where isIdentity holds, every byte comes back unchanged',
    (_type, definition) => {
      const candidates = new Set<string>();
      const values = definition.params.map((schema) =>
        [schema.min, schema.min + schema.step, schema.min + 2 * schema.step, schema.default, schema.max].map(
          (value) => Math.round(value * 10) / 10
        )
      );
      const product = (index: number, acc: FilterParams): void => {
        if (index === definition.params.length) {
          candidates.add(JSON.stringify(acc));
          return;
        }
        for (const value of values[index]) product(index + 1, { ...acc, [definition.params[index].key]: value });
      };
      product(0, {});
      let identities = 0;
      for (const json of candidates) {
        const params = JSON.parse(json) as FilterParams;
        if (!definition.isIdentity!(params)) continue;
        identities++;
        for (const algorithm of Object.values(definition.algorithms)) {
          expect(algorithm.cpu(FIXED, params, 'clamp'), json).toEqual(FIXED.data);
        }
      }
      expect(identities, 'no candidate is an identity, so isIdentity is untested').toBeGreaterThan(0);
    }
  );

  const slicedCases = CASES.filter((c) => c.algorithm.sliced);
  it.each(slicedCases)('$label: the sliced form joins to cpu’s bytes', async (c) => {
    const job = c.algorithm.sliced!.plan(FIXED, c.set.params, 'clamp');
    const outcome = await runSliced(job, { sliceBudgetMs: 0.0001, yieldToEventLoop: () => Promise.resolve() });
    if (outcome.status !== 'done') throw new Error(`${c.label} did not finish`);
    expect(outcome.value).toEqual(run(c, FIXED));
  });

  const runFormCases = CASES.filter((c) => c.algorithm.gpu && 'run' in c.algorithm.gpu);
  // For blur.gaussian itself this is a tautology (the fake runner IS its cpu): it only checks that
  // the run form calls the runner with the stored radius. For Unsharp Mask and High Pass it checks
  // that the GPU form's combine over the runner's blur is the cpu's.
  it.each(runFormCases)(
    '$label: the GPU run form, on a runner whose blur is the CPU Gaussian, gives cpu’s bytes',
    (c) => {
      // Reduce Color Fringing's form calls `defringe`; given the oracle, this checks it passes the stored integers.
      const runner = {
        gaussianBlur: gaussianBlurRgba8,
        defringe: (data: Uint8ClampedArray, width: number, height: number, params: never) =>
          reduceColorFringingInt({ width, height, data }, params),
      };
      const gpu = c.algorithm.gpu as { run: NonNullable<Extract<FilterAlgorithm['gpu'], { run: unknown }>>['run'] };
      expect(gpu.run(runner as never, FIXED, c.set.params)).toEqual(run(c, FIXED));
    }
  );
});

describe('Surface Blur Threshold 1 (found by these invariants, PEWORK-1030)', () => {
  it('is the identity, and its definition says so', () => {
    // A neighbour gets weight 1 - d / 1 > 0 only at tonal distance d = 0, i.e. when it is the same
    // pixel value, so the mean is the pixel itself. Threshold 1 stays a valid stored value (stored
    // history may hold it); `isIdentity` makes the dialog's OK record nothing for it.
    const definition = REGISTRY['blur.surface'];
    for (const image of [FIXED, smoothImage(20, 16, 3)]) {
      for (const radius of [1, 5, 16]) {
        expect(definition.isIdentity?.({ radius, threshold: 1 }), `${radius}`).toBe(true);
        expect(definition.algorithms[1].cpu(image, { radius, threshold: 1 }, 'clamp'), `${radius}`).toEqual(image.data);
      }
    }
    expect(definition.isIdentity?.({ radius: 5, threshold: 2 })).toBe(false);
  });
});
