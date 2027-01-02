/** PEWORK-2445: what the cached FFT plans hold, by buffer identity. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

let fft: typeof import('../fft2d.ts');

// The plan cache is module state: every test reads an empty one.
beforeEach(async () => {
  vi.resetModules();
  fft = await import('../fft2d.ts');
});

const held = () => fft.cachedFft1dPlanBuffers().reduce((sum, buffer) => sum + buffer.byteLength, 0);

/** Twiddle tables of n/2 doubles each and a 4 byte index per point. */
const radix2Bytes = (n: number) => (n === 1 ? 20 : 12 * n);
/** Two chirp arrays of n, four arrays of m, and the inner radix-2 plan of m. */
const bluesteinBytes = (n: number) =>
  16 * n + 32 * fft.nextPowerOfTwo(2 * n - 1) + radix2Bytes(fft.nextPowerOfTwo(2 * n - 1));

/** Seeded values, so that a run can be repeated. */
function seeded(length: number, seed: number) {
  let state = seed;
  return Float64Array.from({ length }, () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  });
}

describe('cached FFT plan holdings', () => {
  it('holds nothing before the first plan', () => {
    expect(fft.cachedFft1dPlanBuffers()).toEqual([]);
    expect(fft.hasCachedFft1dPlans()).toBe(false);
  });

  it.each([1, 2, 8, 1024, 4096])('counts a radix-2 plan of length %i', (length) => {
    fft.getFft1dPlan(length);

    expect(held()).toBe(radix2Bytes(length));
    expect(fft.cachedFft1dPlanBuffers()).toHaveLength(3);
  });

  it.each([3, 5, 100, 3000, 4000])('counts a Bluestein plan of length %i with its inner plan and scratch', (length) => {
    fft.getFft1dPlan(length);

    expect(held()).toBe(bluesteinBytes(length));
    expect(fft.cachedFft1dPlanBuffers()).toHaveLength(9);
  });

  it('counts the two plans of a 4000x3000 transform as 832,896 bytes', () => {
    fft.getFft1dPlan(4000);
    fft.getFft1dPlan(3000);

    expect(held()).toBe(832896);
  });

  it('counts the bytes of exactly the arrays a plan creates', () => {
    const Float64 = Float64Array;
    const Uint32 = Uint32Array;
    const created: ArrayBufferLike[] = [];
    const recording = <T extends Float64ArrayConstructor | Uint32ArrayConstructor>(kind: T): T =>
      new Proxy(kind, {
        construct(target, args, self) {
          const array = Reflect.construct(target, args, self) as Float64Array | Uint32Array;
          created.push(array.buffer);
          return array as object;
        },
      });
    vi.stubGlobal('Float64Array', recording(Float64));
    vi.stubGlobal('Uint32Array', recording(Uint32));
    try {
      fft.getFft1dPlan(16);
      fft.getFft1dPlan(21);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(new Set(fft.cachedFft1dPlanBuffers())).toEqual(new Set(created));
    expect(fft.cachedFft1dPlanBuffers()).toHaveLength(created.length);
  });

  it('adds nothing for a length asked for again, or for transforms', () => {
    const plan = fft.getFft1dPlan(6);
    const buffers = fft.cachedFft1dPlanBuffers();

    expect(fft.getFft1dPlan(6)).toBe(plan);
    plan.transform(seeded(6, 1), seeded(6, 2), false);
    plan.transform(seeded(6, 3), seeded(6, 4), true);

    const after = fft.cachedFft1dPlanBuffers();
    expect(after).toHaveLength(buffers.length);
    after.forEach((buffer, index) => expect(buffer).toBe(buffers[index]));
  });

  it.each([16, 15])('leaves a transform of length %i the same as the direct sum', (length) => {
    const re = seeded(length, 5);
    const im = seeded(length, 7);
    const wantRe = new Float64Array(length);
    const wantIm = new Float64Array(length);
    for (let k = 0; k < length; k++)
      for (let n = 0; n < length; n++) {
        const angle = (-2 * Math.PI * k * n) / length;
        wantRe[k]! += re[n]! * Math.cos(angle) - im[n]! * Math.sin(angle);
        wantIm[k]! += re[n]! * Math.sin(angle) + im[n]! * Math.cos(angle);
      }

    fft.fft1d(re, im);
    fft.cachedFft1dPlanBuffers();

    re.forEach((value, k) => expect(value).toBeCloseTo(wantRe[k]!, 10));
    im.forEach((value, k) => expect(value).toBeCloseTo(wantIm[k]!, 10));
  });

  it('is a frozen copy of the list, not the cache', () => {
    fft.getFft1dPlan(4);
    const before = fft.cachedFft1dPlanBuffers();
    fft.getFft1dPlan(8);

    expect(Object.isFrozen(before)).toBe(true);
    expect(before).toHaveLength(3);
    expect(fft.cachedFft1dPlanBuffers()).toHaveLength(6);
  });

  it('drops the plans a full cache drops, while a plan kept by a caller still works', () => {
    const kept = fft.getFft1dPlan(2);
    const keptBuffers = fft.cachedFft1dPlanBuffers();
    for (let length = 3; length <= 33; length++) fft.getFft1dPlan(length);
    expect(fft.cachedFft1dPlanBuffers()).toEqual(expect.arrayContaining([...keptBuffers]));

    // The thirty-third length empties the cache before it is stored.
    fft.getFft1dPlan(64);

    expect(held()).toBe(radix2Bytes(64));
    keptBuffers.forEach((buffer) => expect(fft.cachedFft1dPlanBuffers()).not.toContain(buffer));
    const re = Float64Array.of(1, 2);
    const im = new Float64Array(2);
    kept.transform(re, im, false);
    expect([...re]).toEqual([3, -1]);
  });
});
