import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAllLayersFillMask } from '../fill.ts';
import type { DocumentSample } from '../documentSample.ts';
import { bitmapFrom, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

/**
 * OPEN DEFECT (tripwire): the document point of an All Layers click is rebuilt from the raster's bounds origin and the
 * stored click, `origin + (point - origin)`, and for fractional bounds that sum can come back one unit in the last place
 * below the whole number it started from, so the fill asks about the neighbouring document pixel. A layer carrying a
 * retained rotation or scale has fractional bounds; a click at a whole document coordinate is ordinary at 100% zoom.
 *
 * `it.fails` pins the wrong answer. When the seed is stored or rebuilt exactly (keep the document point in the record, or
 * floor with a tolerance), this test starts passing, vitest reports it, and `.fails` comes off.
 */

const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];

const strip = (): DocumentSample => {
  const width = 8;
  const data = new Uint8ClampedArray(width * 4);
  for (let x = 0; x < width; x++) data.set(x < 4 ? RED : BLUE, x * 4);
  return { bitmap: bitmapFrom({ data, width, height: 1, colorSpace: 'srgb' } as unknown as ImageData), x: 0, y: 0 };
};

const FRACTIONAL = -2.15685424949238;
const asked = (originX: number) => {
  const click = 4;
  // What FillToolArea records: the click minus the origin of the raster, by plain subtraction.
  const pos = { x: click - originX, y: 0 };
  return createAllLayersFillMask(
    strip(),
    { x: originX, y: 0, width: 8, height: 1 },
    { width: 8, height: 1 },
    { pos, tolerance: 0, contiguous: true }
  );
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the click of an All Layers record, rebuilt in document space', () => {
  it('lands on the document pixel that was clicked when the raster starts on a whole number', () => {
    // The click at document x = 4 is the first blue pixel; the raster pixel i lies over document pixel i + 2.
    expect(Array.from(asked(-2)!.mask)).toEqual([0, 0, 0, 0, 0, 0, 1, 1]);
  });

  it('shows the sum that goes wrong', () => {
    expect(FRACTIONAL + (4 - FRACTIONAL)).not.toBe(4);
  });

  it.fails('lands on the document pixel that was clicked when the raster starts on a fraction', () => {
    // Raster pixel i is over document pixel floor(i - 1.657) = i - 2, so the blue region, from document pixel 4, is raster 6..7.
    expect(Array.from(asked(FRACTIONAL)!.mask)).toEqual([0, 0, 0, 0, 0, 0, 1, 1]);
  });
});
