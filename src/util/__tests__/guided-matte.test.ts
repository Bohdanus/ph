import { describe, expect, it } from 'vitest';

import { linearToSrgbByte, srgbByteToLinear } from '../edge-decontaminate.ts';
import {
  MAX_GUIDED_REFINE_PIXELS,
  colourLocks,
  guidedFilterRgb,
  refineCoverageGuided,
  type GuidedImage,
} from '../guided-matte.ts';

type Rgb = readonly [number, number, number];

function makeImage(width: number, height: number, colourAt: (x: number, y: number) => Rgb): GuidedImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      data.set(colourAt(x, y), index);
      data[index + 3] = 255;
    }
  }
  return { data, width, height };
}

function makeCoverage(width: number, height: number, valueAt: (x: number, y: number) => number): Uint8Array {
  const coverage = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) coverage[y * width + x] = valueAt(x, y);
  }
  return coverage;
}

describe('refineCoverageGuided', () => {
  /** Dark object with its true edge at x = 20, selection stopping `offset` pixels short of it. */
  function edgeScene(offset: number) {
    const width = 40;
    const height = 16;
    const image = makeImage(width, height, (x) => (x < 20 ? [30, 30, 30] : [230, 230, 230]));
    const coarse = makeCoverage(width, height, (x) => (x < 20 - offset ? 255 : 0));
    const truth = (x: number) => (x < 20 ? 1 : 0);
    const squaredError = (coverage: Uint8Array) => {
      let total = 0;
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) total += (coverage[y * width + x] / 255 - truth(x)) ** 2;
      }
      return total;
    };
    return { image, coarse, squaredError, at: (coverage: Uint8Array, x: number) => coverage[8 * width + x] };
  }

  it.each([
    [1, { radius: 4 }],
    [2, { radius: 4 }],
    [3, { radius: 8 }],
  ])('clears the backdrop and cuts the error when the edge is %i px off', (offset, options) => {
    const scene = edgeScene(offset);
    const refined = refineCoverageGuided(scene.image, scene.coarse, options)!;
    // The bright backdrop beside the true edge is excluded, which a coarse selection cannot do.
    expect(scene.at(refined, 20)).toBeLessThan(10);
    expect(scene.at(refined, 21)).toBeLessThan(10);
    // Missed object pixels gain coverage.
    expect(scene.at(refined, 19)).toBeGreaterThan(100);
    expect(scene.squaredError(refined)).toBeLessThan(scene.squaredError(scene.coarse) * 0.5);
  });

  it('keeps pixels that are plainly foreground at full coverage next to the edge (colour lock)', () => {
    const scene = edgeScene(2);
    const locked = refineCoverageGuided(scene.image, scene.coarse)!;
    // Dark pixels inside the band that the coarse mask already selects stay at 255 ...
    for (const x of [14, 15, 16, 17]) expect(scene.at(locked, x)).toBe(255);
    // ... while the missed dark pixels are still recovered and the backdrop is still cleared.
    expect(scene.at(locked, 19)).toBeGreaterThan(100);
    expect(scene.at(locked, 20)).toBeLessThan(10);

    // Switching the lock off restores the plain guided fit, which averages those pixels down.
    const plain = refineCoverageGuided(scene.image, scene.coarse, { lockTolerance: 0 })!;
    expect(scene.at(plain, 17)).toBeLessThan(255);
    expect(scene.at(plain, 17)).toBeGreaterThan(100);
    expect(scene.squaredError(locked)).toBeLessThan(scene.squaredError(plain));
  });

  it('does not lock a pixel whose colour contradicts the coarse mask (over-selected backdrop)', () => {
    const width = 40;
    const height = 16;
    const image = makeImage(width, height, (x) => (x < 20 ? [30, 30, 30] : [230, 230, 230]));
    // The selection leaks two bright backdrop pixels past the true edge at x = 20.
    const coarse = makeCoverage(width, height, (x) => (x < 22 ? 255 : 0));
    const locked = refineCoverageGuided(image, coarse)!;
    const plain = refineCoverageGuided(image, coarse, { lockTolerance: 0 })!;
    const at = (coverage: Uint8Array, x: number) => coverage[8 * width + x];
    expect(at(locked, 19)).toBe(255);
    // The leaked pixels are refined exactly as without the lock (reach is limited: only partly corrected) ...
    for (const x of [20, 21]) {
      expect(at(locked, x)).toBe(at(plain, x));
      expect(at(locked, x)).toBeLessThan(160);
    }
    // ... and backdrop pixels the coarse mask correctly left out are no longer pulled up by the fit.
    for (const x of [22, 23]) {
      expect(at(locked, x)).toBe(0);
      expect(at(plain, x)).toBeGreaterThan(40);
    }
  });

  it('does not lock a mixed pixel that is nearer the foreground but not close enough to count as pure', () => {
    const width = 40;
    const height = 16;
    const hair = srgbByteToLinear(30);
    const sky = srgbByteToLinear(230);
    // x = 20 is 85% hair, 15% sky: closer to the foreground than to the backdrop, yet clearly mixed.
    const mixed = linearToSrgbByte(0.85 * hair + 0.15 * sky);
    const image = makeImage(width, height, (x) => {
      const v = x < 20 ? 30 : x === 20 ? mixed : 230;
      return [v, v, v];
    });
    const coarse = makeCoverage(width, height, (x) => (x <= 20 ? 255 : 0));
    const locked = refineCoverageGuided(image, coarse)!;
    const plain = refineCoverageGuided(image, coarse, { lockTolerance: 0 })!;
    expect(locked[8 * width + 20]).toBe(plain[8 * width + 20]);
    expect(locked[8 * width + 20]).toBeLessThan(255);
  });

  it('does not lock when a pixel is no closer to its own class than to the other (low contrast)', () => {
    const width = 40;
    const height = 16;
    // Foreground 50, background 60: both classes within the tolerance of every pixel.
    const image = makeImage(width, height, (x) => (x < 20 ? [50, 50, 50] : [60, 60, 60]));
    const coarse = makeCoverage(width, height, (x) => (x < 22 ? 255 : 0));
    const refined = refineCoverageGuided(image, coarse)!;
    // x = 21 has exactly the background colour but the coarse mask says foreground: it must stay refinable.
    expect(refined[8 * width + 21]).toBeLessThan(255);
  });

  it.each([
    ['lockTolerance', { lockTolerance: -0.1 }],
    ['lockTolerance', { lockTolerance: Number.NaN }],
    ['lockRadius', { lockRadius: 0 }],
    ['lockRadius', { lockRadius: 1000 }],
  ])('declines an invalid %s', (_name, options) => {
    const image = makeImage(8, 8, () => [10, 10, 10]);
    const coarse = makeCoverage(8, 8, (x) => (x < 4 ? 255 : 0));
    expect(refineCoverageGuided(image, coarse, options)).toBeNull();
  });

  it('keeps every pixel outside the unknown band exactly as it was', () => {
    const width = 40;
    const height = 16;
    const image = makeImage(width, height, (x) => (x < 20 ? [30, 30, 30] : [230, 230, 230]));
    const coarse = makeCoverage(width, height, (x) => (x < 17 ? 255 : 0));
    const refined = refineCoverageGuided(image, coarse)!;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (x <= 12 || x >= 22) expect(refined[y * width + x]).toBe(coarse[y * width + x]);
      }
    }
  });

  it('recovers a thin semi-transparent strand next to the selection (error against ground truth falls)', () => {
    const width = 40;
    const height = 24;
    const sky: Rgb = [0.35, 0.55, 0.9];
    const hair: Rgb = [0.05, 0.03, 0.02];
    // Ground truth: solid hair body for x < 20, a 1 px strand at x = 21 (alpha .7) and one at x = 23 (alpha .5).
    const truthAlpha = (x: number) => (x < 20 ? 1 : x === 21 ? 0.7 : x === 23 ? 0.5 : 0);
    const image = makeImage(width, height, (x, y) => {
      const a = truthAlpha(x);
      const texture = 0.03 * Math.sin(y * 0.9 + x * 0.4);
      return [0, 1, 2].map((channel) =>
        linearToSrgbByte(a * hair[channel] + (1 - a) * (sky[channel] + texture))
      ) as unknown as Rgb;
    });
    const coarse = makeCoverage(width, height, (x) => (x < 20 ? 255 : 0));
    const refined = refineCoverageGuided(image, coarse, { radius: 4, bandRadius: 6, epsilon: 1e-4 })!;

    let coarseError = 0;
    let refinedError = 0;
    for (let y = 0; y < height; y += 1) {
      for (let x = 20; x <= 26; x += 1) {
        const truth = truthAlpha(x);
        coarseError += (coarse[y * width + x] / 255 - truth) ** 2;
        refinedError += (refined[y * width + x] / 255 - truth) ** 2;
      }
    }
    expect(refinedError).toBeLessThan(coarseError * 0.6);
    // The strand pixel itself must have gained real coverage.
    expect(refined[12 * width + 21]).toBeGreaterThan(60);
  });

  it('returns an untouched copy when the coverage has no unknown band', () => {
    const width = 12;
    const height = 12;
    const image = makeImage(width, height, () => [100, 120, 140]);
    const coarse = makeCoverage(width, height, () => 255);
    const refined = refineCoverageGuided(image, coarse)!;
    expect(Array.from(refined)).toEqual(Array.from(coarse));
    expect(refined).not.toBe(coarse);
  });

  it('does not modify its inputs and is deterministic', () => {
    const width = 24;
    const height = 12;
    const image = makeImage(width, height, (x) => (x < 12 ? [30, 60, 90] : [220, 200, 180]));
    const coarse = makeCoverage(width, height, (x) => (x < 10 ? 255 : 0));
    const dataBefore = Array.from(image.data);
    const coverageBefore = Array.from(coarse);
    const first = refineCoverageGuided(image, coarse)!;
    const second = refineCoverageGuided(image, coarse)!;
    expect(Array.from(first)).toEqual(Array.from(second));
    expect(Array.from(image.data)).toEqual(dataBefore);
    expect(Array.from(coarse)).toEqual(coverageBefore);
  });

  it.each([
    ['radius', { radius: 0 }],
    ['radius', { radius: Number.NaN }],
    ['radius', { radius: 1000 }],
    ['epsilon', { epsilon: 0 }],
    ['epsilon', { epsilon: -1 }],
    ['bandRadius', { bandRadius: 0 }],
  ])('declines an invalid %s', (_name, options) => {
    const image = makeImage(8, 8, () => [10, 10, 10]);
    const coarse = makeCoverage(8, 8, (x) => (x < 4 ? 255 : 0));
    expect(refineCoverageGuided(image, coarse, options)).toBeNull();
  });

  it('declines mismatched buffers and oversized inputs', () => {
    const image = makeImage(8, 8, () => [10, 10, 10]);
    expect(refineCoverageGuided(image, new Uint8Array(10))).toBeNull();
    expect(refineCoverageGuided({ ...image, width: 9 }, new Uint8Array(72))).toBeNull();
    const width = MAX_GUIDED_REFINE_PIXELS + 1;
    expect(
      refineCoverageGuided({ data: new Uint8ClampedArray(width * 4), width, height: 1 }, new Uint8Array(width))
    ).toBeNull();
  });
});

describe('guidedFilterRgb numerical stability', () => {
  it('stays finite and inside the input range on clipped white with sensor noise', () => {
    const width = 48;
    const height = 48;
    const count = width * height;
    let seed = 7;
    const noise = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed / 0x100000000 - 0.5) * 2e-4;
    };
    // After the global-mean shift a clipped white backdrop is pure noise around zero.
    const guide = [new Float32Array(count), new Float32Array(count), new Float32Array(count)] as const;
    const p = new Float32Array(count);
    for (let index = 0; index < count; index += 1) {
      guide[0][index] = noise();
      guide[1][index] = noise();
      guide[2][index] = noise();
      p[index] = (index % width) / (width - 1);
    }
    for (const radius of [1, 4, 16]) {
      const result = guidedFilterRgb(guide, p, width, height, radius, 1e-4);
      for (const value of result) {
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThan(-0.05);
        expect(value).toBeLessThan(1.05);
      }
    }
  });

  it('falls back to a flat fit instead of NaN when the guide covariance is singular', () => {
    const width = 16;
    const height = 16;
    const count = width * height;
    const guide = [new Float32Array(count), new Float32Array(count), new Float32Array(count)] as const;
    const p = new Float32Array(count).map((_, index) => (index % width < 8 ? 1 : 0));
    const result = guidedFilterRgb(guide, p, width, height, 3, 1e-30);
    for (const value of result) expect(Number.isFinite(value)).toBe(true);
  });

  it('reduces to a plain box mean of the input when the guide carries no structure', () => {
    const width = 16;
    const height = 1;
    const count = width * height;
    const guide = [new Float32Array(count), new Float32Array(count), new Float32Array(count)] as const;
    const p = Float32Array.from({ length: count }, (_, index) => (index < 8 ? 1 : 0));
    const result = guidedFilterRgb(guide, p, width, height, 1, 1e-4);
    // Window 3 over the step, filtered twice: the centre of the step lands at 0.5.
    expect((result[7] + result[8]) / 2).toBeCloseTo(0.5, 2);
    expect(srgbByteToLinear(0)).toBe(0);
  });
});

describe('refineCoverageGuided invariances', () => {
  const W = 40;
  const H = 24;
  let seed = 7;
  const noise = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000 - 0.5;
  };
  const texture = Array.from({ length: W * H }, () => Math.round(8 * noise()));
  const scene = () => {
    const image = makeImage(W, H, (x, y) => {
      const v = x < W / 2 ? 40 : 220;
      const n = texture[y * W + x];
      return [v + n, v + (n >> 1), v - n];
    });
    const coarse = makeCoverage(W, H, (x) => (x < W / 2 - 2 ? 255 : 0));
    return { image, coarse };
  };
  const mirror = <T extends Uint8Array | Uint8ClampedArray>(source: T, channels: number): T => {
    const output = new (source.constructor as new (length: number) => T)(source.length);
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        for (let c = 0; c < channels; c += 1)
          output[(y * W + (W - 1 - x)) * channels + c] = source[(y * W + x) * channels + c];
      }
    }
    return output;
  };

  it('is mirror-equivariant', () => {
    const { image, coarse } = scene();
    const direct = refineCoverageGuided(image, coarse)!;
    const flipped = refineCoverageGuided({ data: mirror(image.data, 4), width: W, height: H }, mirror(coarse, 1))!;
    expect(Array.from(flipped)).toEqual(Array.from(mirror(direct, 1)));
  });

  it('does not depend on the order of the colour channels', () => {
    const { image, coarse } = scene();
    const swapped = new Uint8ClampedArray(image.data);
    for (let index = 0; index < W * H; index += 1) {
      swapped[index * 4] = image.data[index * 4 + 2];
      swapped[index * 4 + 2] = image.data[index * 4];
    }
    expect(Array.from(refineCoverageGuided({ data: swapped, width: W, height: H }, coarse)!)).toEqual(
      Array.from(refineCoverageGuided(image, coarse)!)
    );
  });

  it('refines the complement of a mask to the complement of the refinement', () => {
    const { image, coarse } = scene();
    const direct = refineCoverageGuided(image, coarse)!;
    const complement = refineCoverageGuided(
      image,
      coarse.map((value) => 255 - value)
    )!;
    expect(Array.from(complement.map((value) => 255 - value))).toEqual(Array.from(direct));
  });

  it('does not throw and stays in range on degenerate sizes with windows larger than the image', () => {
    for (const [width, height] of [
      [1, 1],
      [1, 7],
      [7, 1],
      [2, 2],
      [3, 3],
      [5, 2],
    ]) {
      for (const radius of [1, 4, 64]) {
        const image = makeImage(width, height, (x, y) => [(x * 70 + y * 30) % 256, 120, (x * 11) % 256]);
        const coverage = makeCoverage(width, height, (x, y) => ((x + y) % 2 === 0 ? 0 : 255));
        const refined = refineCoverageGuided(image, coverage, { radius, bandRadius: radius });
        expect(refined).not.toBeNull();
        expect(refined).toHaveLength(width * height);
      }
    }
  });
});

describe('colourLocks', () => {
  it('builds the class mean colours from definite pixels only, never from band pixels', () => {
    // 0-5 definite foreground (colour A), 6 a band pixel over-selected backdrop (B, coverage 255),
    // 7 a band probe with exactly A, 8-11 definite background (C).
    const A = 0.05;
    const B = 0.6;
    const C = 0.9;
    const values = [A, A, A, A, A, A, B, A, C, C, C, C];
    const width = values.length;
    const channels = [0, 1, 2].map(() => Float32Array.from(values)) as unknown as [
      Float32Array,
      Float32Array,
      Float32Array,
    ];
    const coverage = Uint8Array.from([255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 0]);
    const band = Uint8Array.from([0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0]);
    const locked = colourLocks(channels, coverage, band, width, 1, 12, 0.05);
    // The probe has exactly the foreground colour: it can only lock if the polluting band pixel B was
    // kept out of the foreground mean (with B included the mean drifts by about 0.08 and the lock is lost).
    expect(locked[7]).toBe(1);
    // The polluting pixel itself contradicts the foreground colour and must stay refinable.
    expect(locked[6]).toBe(0);
    // Pixels outside the band are never reported as locked.
    for (const index of [0, 1, 2, 3, 4, 5, 8, 9, 10, 11]) expect(locked[index]).toBe(0);
  });
});

it('does not lock a hard label in the band when both class colours are identical', () => {
  const plane = new Float32Array([0.25, 0.25, 0.25]);
  const coverage = new Uint8Array([0, 255, 255]);
  const band = new Uint8Array([0, 1, 0]);
  expect(colourLocks([plane, plane, plane], coverage, band, 3, 1, 2, 0.05)[1]).toBe(0);
});

it('refuses malformed direct guided filter inputs before scratch allocation', () => {
  const zero = new Float32Array([0]);
  const p = new Float32Array([1]);
  expect(guidedFilterRgb([zero, zero, zero], p, 1, 1, 1, 1e-4)[0]).toBe(1);
  expect(() => guidedFilterRgb([new Float32Array([NaN]), zero, zero], p, 1, 1, 1, 1e-4)).toThrow(/planes/);
  expect(() => guidedFilterRgb([new Float32Array(), zero, zero], p, 1, 1, 1, 1e-4)).toThrow(/planes/);
  expect(() => guidedFilterRgb([zero, zero, zero], p, 1, 1, NaN, 1e-4)).toThrow(/radius/);
  expect(() => guidedFilterRgb([zero, zero, zero], p, 3_000_000, 1, 1, 1e-4)).toThrow(/budget/);
});
