import { decontaminateForeground } from '../color-decontaminate.ts';
import { describe, expect, it } from 'vitest';

import {
  decontaminateImageEdges,
  linearToSrgbByte,
  srgbByteToLinear,
  type DecontaminableImage,
} from '../edge-decontaminate.ts';
import { refineCoverageGuided } from '../guided-matte.ts';

/**
 * End to end: a rough selection of dark hair over sky is refined against the image, the rim colour is
 * decontaminated, and the cut-out is composited over a NEW backdrop. The error is the Oklab distance to
 * the composite built from the true alpha and the true hair colour. This is the situation the three
 * utilities exist for; the per-module tests only check each piece alone.
 */

const WIDTH = 96;
const HEIGHT = 48;
const EDGE = 40;
const HAIR = [0.06, 0.04, 0.02] as const;
const NEW_BACKDROP = [0.85, 0.3, 0.12] as const;

const toOklab = ([r, g, b]: readonly number[]): number[] => {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};
const deltaE = (a: readonly number[], b: readonly number[]): number => {
  const x = toOklab(a);
  const y = toOklab(b);
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
};

type Scene = { image: DecontaminableImage; truth: Float32Array; coarse: Uint8Array };

/** Dark hair body for x < EDGE, a soft fringe of `fringe` px, sky beyond. The coarse mask cuts mid-fringe. */
const buildScene = (fringe: number, offset: number): Scene => {
  let seed = 5;
  const noise = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000 - 0.5;
  };
  const data = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
  const truth = new Float32Array(WIDTH * HEIGHT);
  const coarse = new Uint8Array(WIDTH * HEIGHT);
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const index = y * WIDTH + x;
      const ramp =
        x < EDGE
          ? 1
          : x >= EDGE + fringe
            ? 0
            : Math.max(0, 1 - (x - EDGE + 0.5) / fringe) * (0.85 + 0.3 * (((y * 7) % 5) / 5));
      const alpha = Math.min(1, ramp);
      truth[index] = alpha;
      const sky = [
        0.3 + (0.2 * x) / WIDTH + 0.01 * noise(),
        0.5 + (0.2 * y) / HEIGHT + 0.01 * noise(),
        0.92 + 0.01 * noise(),
      ];
      for (let c = 0; c < 3; c += 1) {
        data[index * 4 + c] = linearToSrgbByte(alpha * HAIR[c] + (1 - alpha) * Math.min(1, Math.max(0, sky[c])));
      }
      data[index * 4 + 3] = 255;
      coarse[index] = x < EDGE + fringe / 2 - offset ? 255 : 0;
    }
  }
  return { image: { data, width: WIDTH, height: HEIGHT }, truth, coarse };
};

/** Mean Oklab error of the composite over the new backdrop, for columns [from, to). */
const compositeError = (
  scene: Scene,
  rgb: Uint8ClampedArray,
  coverage: Uint8Array,
  from: number,
  to: number
): number => {
  let total = 0;
  let count = 0;
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = from; x < to; x += 1) {
      const index = y * WIDTH + x;
      const a = coverage[index] / 255;
      const got = [0, 1, 2].map((c) => a * srgbByteToLinear(rgb[index * 4 + c]) + (1 - a) * NEW_BACKDROP[c]);
      const want = [0, 1, 2].map((c) => scene.truth[index] * HAIR[c] + (1 - scene.truth[index]) * NEW_BACKDROP[c]);
      total += deltaE(got, want);
      count += 1;
    }
  }
  return total / count;
};

type Outcome = {
  naive: number;
  refined: number;
  chain: number;
  chainInner: number;
  naiveInner: number;
  sameAsNaive: boolean;
};

const runChain = (fringe: number, offset: number, lockTolerance?: number): Outcome => {
  const scene = buildScene(fringe, offset);
  const { data, width, height } = scene.image;
  const refined = refineCoverageGuided(scene.image, scene.coarse, { radius: 4, bandRadius: 8, lockTolerance })!;
  const decontaminated = { data: new Uint8ClampedArray(data), width, height };
  decontaminateImageEdges(decontaminated, refined);

  // A binary mask has no rim: decontamination must leave the picture alone (it needs a real matte).
  const onCoarse = { data: new Uint8ClampedArray(data), width, height };
  const changed = decontaminateImageEdges(onCoarse, scene.coarse);

  const from = EDGE - 10;
  const to = EDGE + fringe + 10;
  return {
    naive: compositeError(scene, data, scene.coarse, from, to),
    refined: compositeError(scene, data, refined, from, to),
    chain: compositeError(scene, decontaminated.data, refined, from, to),
    chainInner: compositeError(scene, decontaminated.data, refined, EDGE - 4, EDGE),
    naiveInner: compositeError(scene, data, scene.coarse, EDGE - 4, EDGE),
    sameAsNaive: !changed && Array.from(onCoarse.data).every((value, index) => value === data[index]),
  };
};

describe('refine then decontaminate, composited over a new backdrop', () => {
  it.each([
    [6, 0],
    [6, 2],
    [10, 2],
    [6, 3],
  ])('beats the naive cut-out by a clear margin (fringe %i px, selection %i px off)', (fringe, offset) => {
    const outcome = runChain(fringe, offset);
    expect(outcome.chain).toBeLessThan(outcome.naive * 0.85);
    // Decontamination on top of the refined matte is never worse than the refined matte alone.
    expect(outcome.chain).toBeLessThanOrEqual(outcome.refined);
  });

  it('does not damage the opaque pixels just inside the true edge', () => {
    for (const offset of [0, 2, 3]) {
      const outcome = runChain(6, offset);
      expect(outcome.chainInner).toBeLessThan(0.004);
      expect(outcome.chainInner).toBeLessThan(outcome.naiveInner * 4);
    }
  });

  it('shows why the colour lock exists: without it a 3 px miss makes the refined matte worse than no refinement', () => {
    const withoutLock = runChain(6, 3, 0);
    const withLock = runChain(6, 3);
    expect(withoutLock.refined).toBeGreaterThan(withoutLock.naive * 1.2);
    expect(withLock.refined).toBeLessThan(withLock.naive);
  });

  it('leaves a binary selection untouched: decontamination needs the refined matte, not the rough one', () => {
    expect(runChain(6, 2).sameAsNaive).toBe(true);
  });
});

it('refuses negative dimensions even when their product matches the buffers', () => {
  const data = new Uint8ClampedArray([10, 20, 30, 255]);
  const image = { data, width: -1, height: -1 };
  const mask = new Uint8Array([128]);
  expect(decontaminateImageEdges(image, mask)).toBe(false);
  expect(refineCoverageGuided(image, mask)).toBeNull();
  expect([...data]).toEqual([10, 20, 30, 255]);
});

it('refuses unbounded geometry and malformed alpha before allocating scratch', () => {
  const rgb = new Float32Array([0.1, 0.2, 0.3]);
  const alpha = new Float32Array([NaN]);
  expect(() => decontaminateForeground({ width: 1, height: 1, rgb, alpha })).toThrow(/alpha/);
  expect(() => decontaminateForeground({ width: 5_000_000, height: 1, rgb, alpha })).toThrow(/budget/);
});
