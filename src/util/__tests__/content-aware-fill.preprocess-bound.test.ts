import { describe, expect, it } from 'vitest';
import {
  CAF_BYTES_PER_PIXEL,
  CAF_MAX_PIXELS,
  CafError,
  estimateCafMemory,
  fillContentAware,
} from '../content-aware-fill.ts';

const image = { width: 3, height: 2, data: Uint8ClampedArray.from({ length: 24 }, (_, i) => i * 7) };
const empty = new Uint8Array(6);

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (!(error instanceof CafError)) throw error;
    return error.code;
  }
}

describe('CAF pre-allocation contract', () => {
  it.each([NaN, Infinity, -Infinity, 0, -1, 6.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid maxPixels %s',
    (maxPixels) => {
      expect(code(() => fillContentAware(image, empty, { maxPixels }))).toBe('invalid-input');
    }
  );

  it('keeps the explicit cap and structural index limit separate', () => {
    expect(code(() => fillContentAware(image, empty, { maxPixels: 5 }))).toBe('too-large');
    expect(fillContentAware(image, empty, { maxPixels: 6 }).filled).toBe(0);
    expect(fillContentAware(image, empty, { maxPixels: CAF_MAX_PIXELS + 1 }).filled).toBe(0);
    expect(
      code(() =>
        fillContentAware({ width: 2 ** 31, height: 1, data: new Uint8Array(0) }, new Uint8Array(0), {
          maxPixels: Number.MAX_SAFE_INTEGER,
        })
      )
    ).toBe('too-large');
  });

  it('refuses non-finite scale and unsafe integer preprocessing options', () => {
    for (const options of [
      { maxScale: Infinity },
      { samplingMargin: Number.MAX_SAFE_INTEGER + 1 },
      { levels: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(code(() => fillContentAware(image, empty, options))).toBe('invalid-input');
    }
  });

  it('makes the no-hole path independent of mask contents, after checking lengths and options', () => {
    let reads = 0;
    const include = new Proxy(new Uint8Array(6), {
      get(target, key) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, target);
      },
    });
    const result = fillContentAware(image, empty, { include, samplingMargin: Number.MAX_SAFE_INTEGER });
    expect(result.image.data).toEqual(image.data);
    expect(result.image.data).not.toBe(image.data);
    expect(result.filled).toBe(0);
    expect(result.nnf.scale).toEqual(new Float32Array(6).fill(1));
    expect(result.levels).toEqual([]);
    expect(reads).toBe(0);
    expect(code(() => fillContentAware(image, empty, { include: new Uint8Array(5) }))).toBe('invalid-input');
  });

  it('retains the inclusive sampling margin refusal even at the largest safe integer', () => {
    const hole = Uint8Array.of(0, 0, 0, 1, 0, 0);
    expect(code(() => fillContentAware(image, hole, { samplingMargin: Number.MAX_SAFE_INTEGER }))).toBe(
      'empty-sampling-area'
    );
  });

  it('rejects invalid or overflowing memory estimates without changing ordinary estimates', () => {
    expect(estimateCafMemory(100, 100)).toBe(100 * 100 * CAF_BYTES_PER_PIXEL);
    expect(estimateCafMemory(0, 10)).toBe(0);
    for (const [w, h] of [
      [-1, 2],
      [1.5, 1],
      [NaN, 1],
      [Infinity, 1],
      [Number.MAX_SAFE_INTEGER, 2],
    ]) {
      expect(code(() => estimateCafMemory(w!, h!))).toBe('invalid-input');
    }
  });
});
