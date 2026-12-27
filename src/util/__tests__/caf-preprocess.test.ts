import { describe, expect, it } from 'vitest';
import { dilateCafHole, initializeCafHoleColors } from '../caf-preprocess.ts';

function naiveDilation(mask: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  return Uint8Array.from({ length: w * h }, (_, i) => {
    const x = i % w;
    const y = Math.floor(i / w);
    for (let j = 0; j < mask.length; j++) {
      if (mask[j] && Math.max(Math.abs((j % w) - x), Math.abs(Math.floor(j / w) - y)) <= radius) return 1;
    }
    return 0;
  });
}

// Independent full-scan, immutable-per-wave oracle for the reference's onion semantics.
function naiveOnion(hole: Uint8Array, w: number, h: number, input: Float32Array): Float32Array {
  const values = input.slice();
  const filled = Uint8Array.from(hole, (x) => (x === 0 ? 1 : 0));
  for (;;) {
    const next = values.slice();
    const nextFilled = filled.slice();
    let changes = 0;
    for (let i = 0; i < hole.length; i++) {
      if (filled[i]) continue;
      const x = i % w;
      const y = Math.floor(i / w);
      let count = 0;
      const sums = [0, 0, 0, 0];
      for (let ny = Math.max(0, y - 1); ny <= Math.min(y + 1, h - 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(x + 1, w - 1); nx++) {
          const j = ny * w + nx;
          if (!filled[j]) continue;
          count++;
          for (let c = 0; c < 4; c++) sums[c]! += values[j * 4 + c]!;
        }
      }
      if (!count) continue;
      for (let c = 0; c < 4; c++) next[i * 4 + c] = sums[c]! / count;
      nextFilled[i] = 1;
      changes++;
    }
    if (!changes) return values;
    values.set(next);
    filled.set(nextFilled);
  }
}

function random(seed: number) {
  let x = seed;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x;
  };
}

describe('CAF sampling-mask dilation', () => {
  it('matches inclusive Chebyshev distance for all 3 x 3 binary masks and clipped radii', () => {
    for (let bits = 0; bits < 512; bits++) {
      const mask = Uint8Array.from({ length: 9 }, (_, i) => (bits >>> i) & 1);
      const before = mask.slice();
      for (const radius of [0, 1, 2, 3, Number.MAX_SAFE_INTEGER]) {
        expect(dilateCafHole(mask, 3, 3, radius)).toEqual(naiveDilation(mask, 3, 3, radius));
      }
      expect(mask).toEqual(before);
    }
  });

  it.each([
    [1, 11],
    [11, 1],
    [4, 9],
    [9, 4],
  ] as const)('matches a naive oracle for asymmetric %i x %i masks', (w, h) => {
    const next = random(w * 100 + h);
    for (let seed = 0; seed < 24; seed++) {
      const mask = Uint8Array.from({ length: w * h }, () => (next() % 7 === 0 ? 1 : 0));
      for (const radius of [0, 1, 2, w, h]) {
        expect(dilateCafHole(mask, w, h, radius)).toEqual(naiveDilation(mask, w, h, radius));
      }
    }
  });

  it('reads the input a linear number of times even when the radius spans a long strip', () => {
    const n = 4096;
    const mask = new Uint8Array(n);
    mask[n - 1] = 1;
    let reads = 0;
    const counted = new Proxy(mask, {
      get(target, key) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, target);
      },
    });
    const output = dilateCafHole(counted, n, 1, n);
    expect(output.every((value) => value === 1)).toBe(true);
    expect(reads).toBeLessThanOrEqual(3 * n);
  });
});

describe('CAF onion initialization', () => {
  it('matches simultaneous old-wave averages bit-exactly for all 3 x 3 masks', () => {
    const known = Float32Array.from({ length: 36 }, (_, i) => (i % 7 === 0 ? -i / 9 : i / 37));
    for (let bits = 0; bits < 512; bits++) {
      const hole = Uint8Array.from({ length: 9 }, (_, i) => (bits >>> i) & 1);
      const after = known.slice();
      initializeCafHoleColors(3, 3, hole, after);
      expect(after).toEqual(naiveOnion(hole, 3, 3, known));
    }
  });

  it.each([
    [1, 13],
    [13, 1],
    [7, 9],
    [9, 7],
  ] as const)('matches seeded disconnected and asymmetric %i x %i waves', (w, h) => {
    const next = random(w * 100 + h);
    for (let seed = 0; seed < 30; seed++) {
      const hole = Uint8Array.from({ length: w * h }, () => (next() % 5 === 0 ? 0 : 1));
      const known = Float32Array.from({ length: w * h * 4 }, () => (next() / 2 ** 32) * 2 - 1);
      const beforeMask = hole.slice();
      const after = known.slice();
      initializeCafHoleColors(w, h, hole, after);
      expect(after).toEqual(naiveOnion(hole, w, h, known));
      expect(hole).toEqual(beforeMask);
    }
  });

  it('keeps competing wave values out of the current distance layer', () => {
    const hole = Uint8Array.of(0, 1, 1, 0);
    const lab = Float32Array.from([1, 2, 3, 4, 99, 99, 99, 99, 99, 99, 99, 99, 5, 6, 7, 8]);
    initializeCafHoleColors(4, 1, hole, lab);
    expect(lab).toEqual(Float32Array.from([1, 2, 3, 4, 1, 2, 3, 4, 5, 6, 7, 8, 5, 6, 7, 8]));
  });

  it('propagates one known pixel over a long strip with exact values and unchanged mask', () => {
    const n = 16_384;
    const hole = new Uint8Array(n).fill(1);
    hole[n - 1] = 0;
    const lab = new Float32Array(n * 4);
    const known = [0.25, -0.5, 0.125, 1];
    lab.set(known, (n - 1) * 4);
    initializeCafHoleColors(n, 1, hole, lab);
    expect(lab.every((value, i) => value === known[i % 4])).toBe(true);
    expect(hole[n - 1]).toBe(0);
    expect(hole.subarray(0, n - 1).every((value) => value === 1)).toBe(true);
  });
});
