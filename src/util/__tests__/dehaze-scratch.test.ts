import { describe, expect, it, vi } from 'vitest';

import { bakeDehaze, darkChannel, guidedFilter } from '../dehaze.ts';

// PEWORK-2346: the dark channel filters in place and the bake hands its own rough plane to the guided filter.
// The digests were taken from the code before that change, so any changed output bit fails here.

const seeded = (seed: number) => {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state / 2 ** 32;
  };
};

const image = (width: number, height: number, seed: number) => {
  const random = seeded(seed);
  return Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) =>
    i % 4 === 3 && random() < 0.2 ? 0 : Math.floor(random() * 256)
  );
};

const floats = (count: number, seed: number) => {
  const random = seeded(seed);
  return Float32Array.from({ length: count }, () => {
    const r = random();
    return r < 0.02 ? NaN : r < 0.04 ? Infinity : random();
  });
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

const SIZES = [
  [1, 1],
  [1, 11],
  [11, 1],
  [19, 13],
  [40, 30],
];

describe('dehaze with fewer planes', () => {
  it('computes the same dark channel, transmission and atmosphere bits as before', () => {
    const digests = SIZES.map(([width, height]) => {
      const rgba = image(width, height, width * 13 + height);
      const before = rgba.slice();
      const out: ArrayBufferView[] = [];
      for (const patchSize of [1, 3, 15, 101]) {
        out.push(darkChannel(rgba, width, height, patchSize));
        for (const guidedRadius of [1, 4, 200]) {
          const bake = bakeDehaze(rgba, width, height, { patchSize, guidedRadius });
          out.push(bake.transmission, new Float64Array(bake.atmosphere));
        }
      }
      expect(rgba).toEqual(before);
      return digest(...out);
    });
    expect(digests).toEqual(['2af2c225', 'ed7e30e5', 'e024fc3b', '9801c8f0', 'a8acc75c']);
  });

  it('leaves the arrays of a direct guided filter call alone, even when the guide is the input', () => {
    const digests = SIZES.map(([width, height]) => {
      const guide = floats(width * height, width);
      const input = floats(width * height, height + 100);
      const [guideBefore, inputBefore] = [guide.slice(), input.slice()];
      const out = [
        guidedFilter(guide, input, width, height, 3, 1e-4),
        guidedFilter(guide, guide, width, height, 3, 1e-4),
      ];
      expect(guide).toEqual(guideBefore);
      expect(input).toEqual(inputBefore);
      expect(out[0]).not.toBe(input);
      return digest(...out);
    });
    expect(digests).toEqual(['880c3171', 'bd1683ab', '241b797d', 'cfdad4f5', '3ad50596']);
  });

  it('allocates no second dark-channel plane and no copy of the rough input', () => {
    const count = 40 * 30;
    const real = Float32Array;
    let planes = 0;
    vi.stubGlobal(
      'Float32Array',
      class extends real {
        constructor(length: number) {
          super(length);
          if (this.length === count) planes++;
        }
      }
    );
    try {
      const rgba = image(40, 30, 7);
      bakeDehaze(rgba, 40, 30);
      // Two dark channels (atmosphere and rough), gray, and the filter's tmp, mean guide and two products.
      expect(planes).toBe(7);
      planes = 0;
      bakeDehaze(rgba, 40, 30, { atmosphere: [1, 1, 1] });
      expect(planes).toBe(6);
      planes = 0;
      guidedFilter(new real(count), new real(count), 40, 30);
      expect(planes).toBe(5);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
