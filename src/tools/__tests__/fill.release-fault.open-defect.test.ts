import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAllLayersFillMask } from '../fill.ts';
import { installTrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * Open defect, not fixed: the surface the All Layers readback draws into is given back in a `finally` with no guard, so a
 * surface that cannot be resized replaces the answer of a read that succeeded. The release of the other scratch surface in
 * the same change (`readLayerImageData`) is best effort and keeps the answer.
 *
 * `it.fails` turns green when the defect is fixed and this file must then be flipped to `it`.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createAllLayersFillMask when its readback surface cannot be given back', () => {
  it.fails('still answers the region the read found', () => {
    installTrackedCanvas({ throwOnResize: true });
    const pixels = new Uint8ClampedArray(4 * 3 * 4).fill(255);
    const sample = { bitmap: { width: 4, height: 3, pixels } as unknown as ImageBitmap, x: 0, y: 0 };

    const match = createAllLayersFillMask(
      sample,
      { x: 0, y: 0, width: 4, height: 3 },
      { width: 4, height: 3 },
      { pos: { x: 0, y: 0 }, tolerance: 0, contiguous: true }
    );

    expect(match).not.toBeNull();
  });
});
