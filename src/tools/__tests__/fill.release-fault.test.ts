import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAllLayersFillMask } from '../fill.ts';
import { installTrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * A readback surface that cannot be resized does not replace the answer of a read that succeeded (PEWORK-1542).
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createAllLayersFillMask when its readback surface cannot be given back', () => {
  it('still answers the region the read found', () => {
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
