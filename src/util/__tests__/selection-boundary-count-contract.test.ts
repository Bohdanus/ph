import { describe, expect, it } from 'vitest';
import { countSelectionBoundaryEdges } from '../selection-mask.ts';

describe('countSelectionBoundaryEdges input contract', () => {
  const bounds = { x: 0, y: 0, width: 2, height: 2 };

  it('counts all four sides of a native 2x2 one-pixel selection', () => {
    expect(countSelectionBoundaryEdges(Uint8Array.from([1, 0, 0, 0]), 2, 2, bounds)).toBe(4);
  });

  it('returns the exact edge count at the cap and the first count above it', () => {
    const mask = Uint8Array.from([1, 0, 0, 0]);

    expect(countSelectionBoundaryEdges(mask, 2, 2, bounds, 4)).toBe(4);
    expect(countSelectionBoundaryEdges(mask, 2, 2, bounds, 3)).toBe(4);
  });

  it('accepts a clipped empty selection without scanning the mask', () => {
    expect(countSelectionBoundaryEdges(new Uint8Array(4), 2, 2, { x: 3, y: 3, width: 1, height: 1 })).toBe(0);
    expect(countSelectionBoundaryEdges(new Uint8Array(4), 2, 2, { x: 0, y: 0, width: 0, height: 2 })).toBe(0);
  });

  it('rejects short and extra dense mask buffers before tracing', () => {
    expect(() => countSelectionBoundaryEdges(new Uint8Array(3), 2, 2, bounds)).toThrow(RangeError);
    expect(() => countSelectionBoundaryEdges(new Uint8Array(5), 2, 2, bounds)).toThrow(RangeError);
  });

  it('rejects non-finite or negative bounds before tracing', () => {
    for (const invalidBounds of [
      { x: Number.NaN, y: 0, width: 1, height: 1 },
      { x: Number.POSITIVE_INFINITY, y: 0, width: 1, height: 1 },
      { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 1 },
      { x: Number.MAX_VALUE, y: 0, width: Number.MAX_VALUE, height: 1 },
      { x: 0, y: 0, width: -1, height: 1 },
    ]) {
      expect(() => countSelectionBoundaryEdges(new Uint8Array(4), 2, 2, invalidBounds)).toThrow(RangeError);
    }
  });

  it('rejects invalid caps and permits the explicit unbounded control', () => {
    for (const invalidCap of [Number.NaN, Number.NEGATIVE_INFINITY, -1, 1.5]) {
      expect(() => countSelectionBoundaryEdges(new Uint8Array([1, 0, 0, 0]), 2, 2, bounds, invalidCap)).toThrow(
        RangeError
      );
    }

    expect(countSelectionBoundaryEdges(new Uint8Array([1, 0, 0, 0]), 2, 2, bounds, Number.POSITIVE_INFINITY)).toBe(4);
  });
});
