import { describe, expect, it } from 'vitest';
import { quickSelectionWorkingSetBytes } from '../quick-selection-admission.ts';
import type { Selection } from '../general-types.ts';

const TWELVE_MEGAPIXELS = { width: 4000, height: 3000 };
const PIXELS = 12_000_000;
/** Readback, mask, preview mask and counts on the 572x429 grid, flood workspace, packed seed marks, seed caches. */
const STROKE = 48_000_000 + PIXELS + 245_388 * 5 + PIXELS * 5 + PIXELS / 8 + 524_288;
/** The last preview, the next outline canvas, its edge map, its decoded bits and its ImageData strip. */
const PREVIEW = 8_388_608 + 574 * 431 * 4 + 8_388_608 + 30_674 * 3 + 574 * 64 * 4;

const bytes = (
  size: { width: number; height: number },
  hiDpiReadback = false,
  baseSelection: Selection | null = null
) => quickSelectionWorkingSetBytes(size, { hiDpiReadback, baseSelection });

describe('the Quick Selection working set (PEWORK-1482)', () => {
  it('is the largest phase of a 12 MP stroke', () => {
    expect(bytes(TWELVE_MEGAPIXELS)).toBe(STROKE + PREVIEW);
    expect(bytes(TWELVE_MEGAPIXELS)).toBe(141_256_986);
  });

  it('counts the 4 MiB strip only on the resampling readback, and only beside the image', () => {
    const small = { width: 40, height: 30 };
    expect(bytes(small)).toBe(3_010_616);
    expect(bytes(small, true)).toBe(4800 + 4 * 1024 * 1024);
    // By the time a large stroke peaks the strip is gone.
    expect(bytes(TWELVE_MEGAPIXELS, true)).toBe(bytes(TWELVE_MEGAPIXELS));
  });

  it('adds the starting mask and the decode of a packed selection larger than the document', () => {
    const packed = { rasterMask: { width: 4096, height: 4096, data: '' } } as unknown as Selection;
    expect(bytes(TWELVE_MEGAPIXELS, false, packed)).toBe(STROKE + PIXELS + 2_097_152 * 3);
  });

  it('adds the point copies of a vector selection', () => {
    const contour = Array.from({ length: 1_000_000 }, () => ({ x: 0, y: 0 }));
    const vector = { points: [contour] } as unknown as Selection;
    expect(bytes(TWELVE_MEGAPIXELS, false, vector)).toBe(STROKE + PIXELS + 1_000_000 * 128);
  });
});
