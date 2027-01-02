import { describe, expect, it } from 'vitest';

import { offset } from '../offset.ts';

// PEWORK-2323: unmasked wrap copies whole rows. The oracle is the definition, with BigInt so that huge shifts are
// exact. A mask of 255 everywhere takes the per-pixel loop and must give the same bytes.
const source = (width: number, height: number) =>
  Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) => (i * 37 + (i >> 3)) & 255);

const wrap = (v: number, shift: number, size: number) => {
  const n = BigInt(size);
  return Number((((BigInt(v) - BigInt(shift)) % n) + n) % n);
};

const oracle = (data: Uint8ClampedArray, width: number, height: number, dx: number, dy: number) => {
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (wrap(y, dy, height) * width + wrap(x, dx, width)) * 4;
      out.set(data.subarray(s, s + 4), (y * width + x) * 4);
    }
  }
  return out;
};

const MAX = Number.MAX_SAFE_INTEGER;
const SHIFTS = [0, 1, -1, 2, 3, -3, 7, -7, 14, MAX, MAX - 1, -MAX, -MAX + 2];

describe('offset wrap by rows', () => {
  it.each([
    [1, 1],
    [1, 5],
    [5, 1],
    [7, 3],
  ])('matches the definition at %ix%i for every shift pair', (width, height) => {
    const data = source(width, height);
    const before = data.slice();
    const full = new Uint8Array(width * height).fill(255);
    for (const dx of SHIFTS) {
      for (const dy of SHIFTS) {
        const expected = oracle(data, width, height, dx, dy);
        const rows = offset({ width, height, data }, dx, dy, 'wrap').data;
        expect(rows, `${dx},${dy}`).toEqual(expected);
        expect(rows).not.toBe(data);
        expect(offset({ width, height, data }, dx, dy, 'wrap', full).data).toEqual(expected);
      }
    }
    expect(data).toEqual(before);
  });

  it('reads a view that starts inside its buffer', () => {
    const backing = source(6, 4);
    const data = backing.subarray(8, 8 + 5 * 3 * 4);
    expect(offset({ width: 5, height: 3, data }, 2, 1, 'wrap').data).toEqual(oracle(data, 5, 3, 2, 1));
  });
});
