import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeDocumentSample } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * A composite that cannot be given back does not replace the error that stopped it, and one with no context is given
 * back before `null` is answered (PEWORK-1542).
 */

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const layer: Layer = {
  id: 'a',
  name: 'a',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: { width: 4, height: 3, pixels: new Uint8ClampedArray(48) } as unknown as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 4, height: 3 },
  presentationBounds: null,
  operations: [],
};

describe('composeDocumentSample when its canvas cannot be given back', () => {
  it('still ends with the error that stopped the composite', () => {
    installTrackedCanvas({ throwOnResize: true });
    vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(() => {
      throw new Error('draw refused');
    });

    expect(() => composeDocumentSample([layer], { x: 0, y: 0, width: 4, height: 3 })).toThrow('draw refused');
  });

  it('answers null and gives the canvas back when there is no 2D context', () => {
    const made = installTrackedCanvas({ nullContextAt: 0 });

    expect(composeDocumentSample([layer], { x: 0, y: 0, width: 4, height: 3 })).toBeNull();
    expect([made[0]!.width, made[0]!.height]).toEqual([0, 0]);
  });
});
