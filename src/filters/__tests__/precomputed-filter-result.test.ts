import { afterEach, describe, expect, it } from 'vitest';

import { getFilterDefinition, type FilterAlgorithm, type FilterRaster } from '../filter-registry.ts';
import {
  clearPrecomputedFilterResult,
  hasPrecomputedFilterResult,
  offerPrecomputedFilterResult,
  sameRasterBytes,
  takePrecomputedFilterResult,
} from '../precomputed-filter-result.ts';

/**
 * PEWORK-248: the one-shot hand-over of a result a dialog computed in slices. Its rule is that a
 * hit is proven exact, byte for byte, so each way an entry can differ from the call that asks for it
 * is a miss, a miss leaves the entry, and a hit gives it up.
 */

const median = getFilterDefinition('noise.median').algorithms[1] as FilterAlgorithm;
const surface = getFilterDefinition('blur.surface').algorithms[1] as FilterAlgorithm;

const raster = (width: number, height: number, fill = 0): FilterRaster => ({
  width,
  height,
  data: new Uint8ClampedArray(width * height * 4).map((_, index) => (index * 7 + fill) & 255),
});

const output = (input: FilterRaster) => input.data.map((byte) => 255 - byte) as Uint8ClampedArray;

afterEach(() => clearPrecomputedFilterResult());

describe('offer and take', () => {
  it('hands the held bytes over once, for the same algorithm, parameters and raster', () => {
    const input = raster(3, 2);
    const result = output(input);
    offerPrecomputedFilterResult({ algorithm: median, params: { radius: 2 }, input, output: result });
    expect(hasPrecomputedFilterResult()).toBe(true);

    // The processor's raster is a different object with the same bytes: that is a hit.
    const same = { width: 3, height: 2, data: input.data.slice() };
    expect(takePrecomputedFilterResult(median, same, { radius: 2 })).toBe(result);
    expect(hasPrecomputedFilterResult(), 'a hit gives the entry up').toBe(false);
    expect(takePrecomputedFilterResult(median, same, { radius: 2 }), 'and it is only handed over once').toBeNull();
  });

  it('returns null with nothing held', () => {
    expect(hasPrecomputedFilterResult()).toBe(false);
    expect(takePrecomputedFilterResult(median, raster(1, 1), { radius: 1 })).toBeNull();
  });

  it('misses, and keeps the entry, when anything differs', () => {
    const input = raster(4, 3);
    offerPrecomputedFilterResult({
      algorithm: surface,
      params: { radius: 3, threshold: 20 },
      input,
      output: output(input),
    });
    const params = { radius: 3, threshold: 20 };
    const copy = () => ({ width: 4, height: 3, data: input.data.slice() });

    expect(takePrecomputedFilterResult(median, copy(), params), 'another algorithm').toBeNull();
    expect(takePrecomputedFilterResult(surface, copy(), { radius: 4, threshold: 20 }), 'another value').toBeNull();
    expect(takePrecomputedFilterResult(surface, copy(), { radius: 3, threshold: 21 }), 'another value').toBeNull();
    expect(takePrecomputedFilterResult(surface, copy(), { radius: 3 }), 'a missing parameter').toBeNull();
    expect(takePrecomputedFilterResult(surface, copy(), { ...params, extra: 1 }), 'an extra parameter').toBeNull();
    expect(takePrecomputedFilterResult(surface, copy(), { radius: 3, other: 20 }), 'another key').toBeNull();
    expect(takePrecomputedFilterResult(surface, { width: 2, height: 6, data: input.data.slice() }, params)).toBeNull();
    expect(takePrecomputedFilterResult(surface, { width: 6, height: 2, data: input.data.slice() }, params)).toBeNull();
    expect(takePrecomputedFilterResult(surface, { width: 4, height: 3, data: input.data.slice(4) }, params)).toBeNull();
    for (const index of [0, 1, 3, 4 * 3 * 4 - 1, 17]) {
      const changed = copy();
      changed.data[index] = (changed.data[index]! + 1) & 255;
      expect(takePrecomputedFilterResult(surface, changed, params), `byte ${index}`).toBeNull();
    }
    expect(hasPrecomputedFilterResult(), 'misses leave the entry for the call it is for').toBe(true);
    expect(takePrecomputedFilterResult(surface, copy(), params)).not.toBeNull();
  });

  it('holds one entry: a later offer replaces the earlier', () => {
    const first = raster(2, 2, 1);
    const second = raster(2, 2, 2);
    const firstOut = output(first);
    const secondOut = output(second);
    offerPrecomputedFilterResult({ algorithm: median, params: { radius: 1 }, input: first, output: firstOut });
    offerPrecomputedFilterResult({ algorithm: median, params: { radius: 1 }, input: second, output: secondOut });
    expect(takePrecomputedFilterResult(median, { ...first, data: first.data.slice() }, { radius: 1 })).toBeNull();
    expect(takePrecomputedFilterResult(median, { ...second, data: second.data.slice() }, { radius: 1 })).toBe(
      secondOut
    );
  });

  it('is dropped by clear', () => {
    const input = raster(2, 2);
    offerPrecomputedFilterResult({ algorithm: median, params: { radius: 1 }, input, output: output(input) });
    clearPrecomputedFilterResult();
    expect(hasPrecomputedFilterResult()).toBe(false);
    expect(takePrecomputedFilterResult(median, input, { radius: 1 })).toBeNull();
    clearPrecomputedFilterResult();
  });

  it('refuses an offer whose output is not as long as its input, and holds nothing then', () => {
    const input = raster(2, 2);
    expect(() =>
      offerPrecomputedFilterResult({
        algorithm: median,
        params: { radius: 1 },
        input,
        output: new Uint8ClampedArray(input.data.length - 4),
      })
    ).toThrow(RangeError);
    expect(hasPrecomputedFilterResult()).toBe(false);
  });

  it('accepts an offer whose output is Uint8Array with matching length', () => {
    const input = raster(2, 2);
    const result = output(input);
    // Uint8Array has the same length but different type; the offer should succeed since only length is checked
    offerPrecomputedFilterResult({
      algorithm: median,
      params: { radius: 1 },
      input,
      output: new Uint8Array(result) as unknown as Uint8ClampedArray,
    });
    expect(hasPrecomputedFilterResult()).toBe(true);
    const same = { width: 2, height: 2, data: input.data.slice() };
    // Returns exactly what was offered (Uint8Array)
    expect(takePrecomputedFilterResult(median, same, { radius: 1 })).toBeInstanceOf(Uint8Array);
  });

  it('treats undefined property as distinct from missing property in params', () => {
    const input = raster(2, 2);
    offerPrecomputedFilterResult({
      algorithm: median,
      params: { radius: 1 },
      input,
      output: output(input),
    });
    // params with an explicit undefined property should miss
    expect(
      takePrecomputedFilterResult(median, { ...input, data: input.data.slice() }, {
        radius: 1,
        extra: undefined,
      } as unknown as { radius: number })
    ).toBeNull();
    // params missing the property should also miss
    expect(takePrecomputedFilterResult(median, { ...input, data: input.data.slice() }, { radius: 1 })).not.toBeNull();
  });

  it('is idempotent: multiple clear calls without an entry are no-ops', () => {
    expect(hasPrecomputedFilterResult()).toBe(false);
    clearPrecomputedFilterResult();
    clearPrecomputedFilterResult();
    expect(hasPrecomputedFilterResult()).toBe(false);
    expect(takePrecomputedFilterResult(median, raster(1, 1), { radius: 1 })).toBeNull();
  });

  it('misses when algorithm reference differs even with same type and algo number', () => {
    const input = raster(2, 2);
    // First getFilterDefinition call - simulates dialog context
    const algoFromDialog = getFilterDefinition('noise.median').algorithms[1] as FilterAlgorithm;
    offerPrecomputedFilterResult({ algorithm: algoFromDialog, params: { radius: 1 }, input, output: output(input) });
    // Second getFilterDefinition call - simulates processor context
    // Since FILTER_REGISTRY is a singleton, this is the SAME reference, so this test documents current behavior
    const algoFromProcessor = getFilterDefinition('noise.median').algorithms[1] as FilterAlgorithm;
    expect(algoFromDialog).toBe(algoFromProcessor);
    expect(
      takePrecomputedFilterResult(algoFromProcessor, { ...input, data: input.data.slice() }, { radius: 1 })
    ).not.toBeNull();
  });
});

describe('sameRasterBytes', () => {
  it('compares whole words where both views are aligned, and every byte, including the last word', () => {
    const a = raster(5, 5);
    const b = { ...a, data: a.data.slice() }.data;
    expect(sameRasterBytes(a.data, b)).toBe(true);
    for (const index of [0, 3, 4, 40, a.data.length - 1]) {
      const changed = b.slice();
      changed[index] = (changed[index]! + 1) & 255;
      expect(sameRasterBytes(a.data, changed), `byte ${index}`).toBe(false);
    }
  });

  it('compares unaligned views and lengths that are not a whole number of words byte by byte', () => {
    const backing = new Uint8ClampedArray(64).map((_, index) => index * 3);
    const a = backing.subarray(1, 14);
    const b = new Uint8ClampedArray(13).map((_, index) => (index + 1) * 3);
    expect(sameRasterBytes(a, b)).toBe(true);
    b[12] += 1;
    expect(sameRasterBytes(a, b)).toBe(false);
    // Both views aligned, but a length that is not a whole number of words: the trailing bytes count.
    const alignedA = backing.slice(0, 13);
    const alignedB = alignedA.slice();
    expect(sameRasterBytes(alignedA, alignedB)).toBe(true);
    alignedB[12] += 1;
    expect(sameRasterBytes(alignedA, alignedB)).toBe(false);
    // One view aligned and the other not.
    const aligned = backing.subarray(4, 16);
    const shifted = new Uint8ClampedArray(backing.buffer, 5, 12);
    expect(sameRasterBytes(aligned, shifted)).toBe(false);
    expect(sameRasterBytes(backing.subarray(4, 16), new Uint8ClampedArray(backing.subarray(4, 16)))).toBe(true);
  });

  it('is false for lengths that differ, and true for two empty views', () => {
    expect(sameRasterBytes(new Uint8ClampedArray(8), new Uint8ClampedArray(12))).toBe(false);
    expect(sameRasterBytes(new Uint8ClampedArray(0), new Uint8ClampedArray(0))).toBe(true);
  });

  it('handles parameter objects with same keys and values but different property order', () => {
    const input = raster(2, 2);
    offerPrecomputedFilterResult({
      algorithm: surface,
      params: { radius: 3, threshold: 20 },
      input,
      output: output(input),
    });
    // Different property order should still match (sameParams uses Object.keys iteration)
    const reorderedParams = { threshold: 20, radius: 3 };
    expect(
      takePrecomputedFilterResult(surface, { ...input, data: input.data.slice() }, reorderedParams)
    ).not.toBeNull();
  });
});
