// PEWORK-1538 (open defect): the copy admission does not count the decode of a packed raster mask.
//
// A selection made by Magic Wand or Quick Selection keeps its coverage as a packed bit mask. Copying it decodes that mask
// before the snapshot is built: `decodeRasterSelectionMask` reads the base64 text, unpacks it, keeps the packed bytes in a
// two-entry cache, and hands the copy a `.slice()`. The figure `selectionCopyBytesPerPixel` gives (10 bytes a pixel, or 20
// when feathered) counts the snapshot, the readback, the coverage and the result, but not those bytes, so the figure is
// below what the copy allocates (here by about an eighth of a byte a pixel at the least; more on a decode that misses the
// cache). The gap is small and the figure errs the other way for every contour copy, so this is a follow-up and not a
// blocker. The test inverts when the figure counts the decode: delete `it.fails` then. Lives under src/, so no meta-test
// registration is needed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { copySelectionToCanvas, createCommittedRasterSelection, selectionCopySize } from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { selectionCopyBytesPerPixel } from '../selection-copy-admission.ts';
import type { Selection } from '../general-types.ts';
import {
  installPixelCanvasElement,
  PixelContext,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const DOC = { width: 96, height: 96 };
const spy = { canvas: 0, readback: 0, arrays: 0, on: false };
const fromFixture = () => /pixelCanvas|pathPixelCanvas/.test(new Error().stack ?? '');
const realGetImageData = PixelContext.prototype.getImageData;
const TYPED = [
  'Uint8Array',
  'Uint8ClampedArray',
  'Float32Array',
  'Uint16Array',
  'Uint32Array',
  'Float64Array',
  'Int32Array',
] as const;

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  const Pixel = globalThis.OffscreenCanvas;
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Pixel {
      constructor(width: number, height: number) {
        super(width, height);
        if (spy.on) spy.canvas += width * height * 4;
      }
    }
  );
  PixelContext.prototype.getImageData = function (this: PixelContext, x: number, y: number, w: number, h: number) {
    if (spy.on) spy.readback += w * h * 4;
    return realGetImageData.call(this, x, y, w, h);
  };
  for (const name of TYPED) {
    const Real = (globalThis as unknown as Record<string, new (...args: unknown[]) => { byteLength: number }>)[name]!;
    vi.stubGlobal(
      name,
      new Proxy(Real, {
        construct(target, args, newTarget) {
          const made = Reflect.construct(target, args, newTarget);
          if (spy.on && !fromFixture()) spy.arrays += made.byteLength;
          return made;
        },
      })
    );
  }
});
afterEach(() => {
  PixelContext.prototype.getImageData = realGetImageData;
  vi.unstubAllGlobals();
});

/** A wand-style selection whose coverage is a packed mask, with a hole pattern so that it is not a plain rectangle. */
function rasterSelection(feather: number | undefined, salt: number): Selection {
  // A side of its own for each salt, so that no two tests decode the same mask.
  const side = 40 + salt;
  const mask = new Uint8Array(DOC.width * DOC.height);
  for (let y = 4; y < 4 + side; y += 1)
    for (let x = 4; x < 4 + side; x += 1) mask[y * DOC.width + x] = (x * 7 + y * 3 + salt) % 5 === 0 ? 0 : 1;
  const encoded = encodeRasterSelectionMask(mask, DOC.width, DOC.height, { x: 4, y: 4, width: side, height: side })!;
  return createCommittedRasterSelection({
    id: 'selection',
    pos: { x: 4, y: 4, width: side, height: side },
    rasterMask: encoded,
    sourceTool: 'magic-wand',
    metadata: feather === undefined ? undefined : ({ featherRadius: feather } as Selection['metadata']),
  })!;
}

function allocatedByCopy(selection: Selection): { figure: number; allocated: number; copied: boolean } {
  const source = document.createElement('canvas');
  source.width = DOC.width;
  source.height = DOC.height;
  const size = selectionCopySize(selection, DOC)!;
  spy.canvas = spy.readback = spy.arrays = 0;
  spy.on = true;
  let snapshot: ReturnType<typeof copySelectionToCanvas>;
  try {
    snapshot = copySelectionToCanvas(source, selection, DOC, { x: 1, y: 1 });
  } finally {
    spy.on = false;
  }
  return {
    figure: size.width * size.height * selectionCopyBytesPerPixel(selection),
    allocated: spy.canvas + spy.readback + spy.arrays,
    copied: snapshot !== null && snapshot.bitmap.width === size.width && snapshot.bitmap.height === size.height,
  };
}

// Each mask is decoded for the first time by the one test that measures it: the decode cache keeps the two most recent
// masks, and a copy that hits it allocates less, so a mask shared between tests would measure differently by test order.
const SANITY = [
  ['not feathered', undefined, 11],
  ['feathered', 2, 12],
] as const;
const TRIPWIRE = [
  ['not feathered', undefined, 21],
  ['feathered', 2, 22],
] as const;

describe('the copy figure of a packed raster mask (open defect)', () => {
  // The tripwire below can only fail for the reason it names if the copy it measures really ran.
  it.each(SANITY)(
    '%s: the copy it measures succeeds, and the gap is below half a byte a pixel',
    (_label, feather, salt) => {
      const selection = rasterSelection(feather, salt);
      const size = selectionCopySize(selection, DOC)!;
      const { figure, allocated, copied } = allocatedByCopy(selection);
      expect(copied).toBe(true);
      expect(allocated - figure).toBeLessThan(0.5 * size.width * size.height);
    }
  );

  it.fails.each(TRIPWIRE)('%s: the figure is not below what the copy allocates', (_label, feather, salt) => {
    const { figure, allocated } = allocatedByCopy(rasterSelection(feather, salt));
    expect(figure).toBeGreaterThanOrEqual(allocated);
  });
});
