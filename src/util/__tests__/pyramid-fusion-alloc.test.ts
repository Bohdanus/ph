import { describe, expect, it, vi } from 'vitest';

import {
  blendWithWeights,
  buildGaussianPyramid,
  buildLaplacianPyramid,
  collapseLaplacianPyramid,
  expandPlane,
  type FloatImage,
  type Plane,
} from '../pyramid-fusion.ts';

// PEWORK-2339: the pyramid is planned without pixels and the expanded planes hold the bands and the collapse.
// The digests were taken from the code before that change, so any changed output bit fails here.

const seeded = (seed: number) => {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state / 2 ** 32;
  };
};
const ODD = [NaN, -0.5, 1.5, 0];
const values = (count: number, seed: number, odd: boolean) => {
  const random = seeded(seed);
  return Float32Array.from({ length: count }, () =>
    odd && random() < 0.05 ? ODD[Math.floor(random() * 4)] : random()
  );
};

const layer = (width: number, height: number, seed: number, odd: boolean): FloatImage => {
  const random = seeded(seed + 99);
  return {
    width,
    height,
    channels: 3,
    data: values(width * height * 3, seed, odd),
    valid: Uint8Array.from({ length: width * height }, () => (random() < 0.15 ? 0 : 1)),
  };
};

/** 32-bit FNV-1a over the bytes of the arrays. */
const digest = (...arrays: ArrayBufferView[]) => {
  let hash = 0x811c9dc5;
  for (const array of arrays) {
    for (const byte of new Uint8Array(array.buffer, array.byteOffset, array.byteLength)) {
      hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    }
  }
  return hash.toString(16);
};

const plane = (width: number, height: number, seed: number): Plane => ({
  width,
  height,
  data: values(width * height, seed, true),
});

describe('pyramid fusion with reused planes', () => {
  it('blends to the same bits as before', () => {
    const digests = [
      [1, 1, 1, 3, false],
      [1, 9, 2, 4, false],
      [13, 7, 2, 4, true],
      [32, 24, 3, 1, false],
      [33, 31, 4, 7, true],
    ].map(([width, height, count, levels, odd]) => {
      const layers = Array.from({ length: count as number }, (_, k) =>
        layer(width as number, height as number, 7 * k + 3, odd as boolean)
      );
      const weights = layers.map((_, k) => values((width as number) * (height as number), k + 41, odd as boolean));
      const result = blendWithWeights(layers, weights, { levels: levels as number, clamp: odd ? false : undefined });
      return digest(result.data, result.coverage);
    });
    expect(digests).toEqual(['1c98a701', 'c58a3cad', 'c5c73007', '861ce262', '290d12bd']);
  });

  it('builds and collapses what a separate output plane would, without writing its inputs', () => {
    const base = plane(21, 13, 5);
    const before = base.data.slice();
    const gaussian = buildGaussianPyramid(base, 4);
    const pyramid = buildLaplacianPyramid(base, 4);
    for (let level = 0; level < 3; level++) {
      const fine = gaussian[level];
      const up = expandPlane(gaussian[level + 1], fine.width, fine.height).data;
      expect(pyramid[level].data).toEqual(Float32Array.from(fine.data, (v, i) => v - up[i]));
    }
    const bands = pyramid.map((level) => level.data.slice());
    let expected = pyramid[3];
    for (let level = 2; level >= 0; level--) {
      const band = pyramid[level];
      const up = expandPlane(expected, band.width, band.height).data;
      expected = { ...band, data: Float32Array.from(band.data, (v, i) => v + up[i]) };
    }
    expect(collapseLaplacianPyramid(pyramid).data).toEqual(expected.data);
    pyramid.forEach((level, i) => expect(level.data).toEqual(bands[i]));
    expect(base.data).toEqual(before);
    expect(buildLaplacianPyramid(base, 1)[0]).toBe(base);
  });

  it('allocates no zero pyramid to learn the level sizes', () => {
    const real = Float32Array;
    let bytes = 0;
    const layers = [layer(64, 48, 1, false), layer(64, 48, 2, false)];
    const weights = [values(64 * 48, 3, false), values(64 * 48, 4, false)];
    vi.stubGlobal(
      'Float32Array',
      class extends real {
        constructor(source: number) {
          super(source);
          bytes += this.byteLength;
        }
      }
    );
    try {
      blendWithWeights(layers, weights, { levels: 4 });
    } finally {
      vi.unstubAllGlobals();
    }
    // 758,208 bytes before: a zero pyramid with its scratch, and a second plane for every band and collapse step.
    expect(bytes).toBe(588_672);
  });
});
