import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeDocumentSample } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * Open defect, not fixed: when a layer draw throws, the composite is given back before the error is rethrown, with no
 * guard, so a surface that cannot be resized replaces the draw error with its own and hides what ended the composite.
 *
 * `it.fails` turns green when the defect is fixed and this file must then be flipped to `it`.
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
  it.fails('still ends with the error that stopped the composite', () => {
    installTrackedCanvas({ throwOnResize: true });
    vi.spyOn(PixelContext.prototype, 'drawImage').mockImplementation(() => {
      throw new Error('draw refused');
    });

    expect(() => composeDocumentSample([layer], { x: 0, y: 0, width: 4, height: 3 })).toThrow('draw refused');
  });
});
