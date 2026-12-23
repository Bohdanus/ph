import { describe, expect, it } from 'vitest';
import { patchWorkingBytes } from '../patch-memory.ts';

describe('Patch working allocation estimate', () => {
  it('includes the full raster, padded solver box, and simultaneous staging and preview', () => {
    expect(patchWorkingBytes({ width: 8, height: 8 }, { x: 1, y: 1, width: 6, height: 6 })).toBe(4584);
    expect(patchWorkingBytes({ width: 8, height: 8 }, { x: 1, y: 1, width: 2, height: 2 }, 13, 17)).toBe(1478);
    expect(patchWorkingBytes({ width: 8, height: 8 }, { x: -1, y: -1, width: 3, height: 3 })).toBe(1298);
    expect(patchWorkingBytes({ width: 8, height: 8 }, { x: 20, y: 20, width: 2, height: 2 })).toBe(768);
  });

  it('rejects invalid or unsafe dimensions and coordinates', () => {
    expect(() =>
      patchWorkingBytes({ width: Number.MAX_SAFE_INTEGER, height: 2 }, { x: 0, y: 0, width: 1, height: 1 })
    ).toThrow();
    expect(() => patchWorkingBytes({ width: 8, height: 8 }, { x: Infinity, y: 0, width: 1, height: 1 })).toThrow();
    expect(() =>
      patchWorkingBytes({ width: 8, height: 8 }, { x: Number.MAX_SAFE_INTEGER, y: 0, width: 3, height: 1 })
    ).toThrow();
  });
});
