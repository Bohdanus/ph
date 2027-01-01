// PEWORK-1538: the copy admission counts the decode of a packed raster mask.
//
// A selection made by Magic Wand or Quick Selection keeps its coverage as a packed bit mask. Copying it decodes that mask
// before the snapshot is built. On a miss of the two-entry decode cache that is two buffers of one byte for every eight
// mask pixels: the string `atob` makes and the plane unpacked from it and cached, which the copy reads where it lies.
// What the ledger is asked for is read from the ledger itself. Lives under src/, so no meta-test registration is needed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { copySelectionToCanvas, createCommittedRasterSelection, selectionCopySize } from '../../util/selection.ts';
import { decodedMaskCacheHoldings, encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { probeSelectionCopy } from '../selection-copy-admission.ts';
import type { Selection } from '../general-types.ts';
import {
  installPixelCanvasElement,
  PixelContext,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

// This file observes `atob`, so packed masks are decoded through it here, also on an engine that needs no string
// (PEWORK-2094).
Reflect.deleteProperty(Uint8Array, 'fromBase64');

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
  setExportMemoryPolicy(null);
  PixelContext.prototype.getImageData = realGetImageData;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** What the admission of a plain Copy of `selection` asks the ledger to hold at once. */
function asked(selection: Selection): number {
  const ledger = new WorkspaceMemoryLedger(Number.MAX_SAFE_INTEGER);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const reserve = vi.spyOn(ledger, 'tryReserve');
  expect(probeSelectionCopy(selection, selectionCopySize(selection, DOC)!, 'keeps-the-snapshot')).toBeNull();
  expect(reserve).toHaveBeenCalledTimes(1);
  const [final, extra = 0] = reserve.mock.calls[0]!;
  expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
  setExportMemoryPolicy(null);
  return final + extra;
}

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

function allocatedByCopy(selection: Selection): { allocated: number; copied: boolean } {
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
    allocated: spy.canvas + spy.readback + spy.arrays,
    copied: snapshot !== null && snapshot.bitmap.width === size.width && snapshot.bitmap.height === size.height,
  };
}

// Each mask is decoded for the first time by the one test that uses it: the decode cache keeps the two most recent
// masks, and a copy that hits it allocates less, so a mask shared between tests would measure differently by test order.
const COPIES = [
  ['not feathered', undefined, 21],
  ['feathered', 2, 22],
] as const;

describe('the copy figure of a packed raster mask', () => {
  it.each(COPIES)('%s: the ledger is asked for no less than the copy allocates', (_label, feather, salt) => {
    const selection = rasterSelection(feather, salt);
    const figure = asked(selection);
    const { allocated, copied } = allocatedByCopy(selection);
    expect(copied).toBe(true);
    expect(figure).toBeGreaterThanOrEqual(allocated);
  });

  it.each([
    ['not feathered', undefined, 31, 10],
    ['feathered', 2, 32, 20],
  ] as const)('%s: beside its pixels it asks for what the decode makes', (_label, feather, salt, bytesPerPixel) => {
    const selection = rasterSelection(feather, salt);
    const size = selectionCopySize(selection, DOC)!;
    const figure = asked(selection);
    const strings = vi.spyOn(globalThis, 'atob');
    const slices = vi.spyOn(Uint8Array.prototype, 'slice');

    expect(allocatedByCopy(selection).copied).toBe(true);

    const cached = decodedMaskCacheHoldings()[1] as Uint8Array;
    const string = strings.mock.results[0]!.value as string;
    expect(slices.mock.contexts).not.toContain(cached);
    expect(figure - size.width * size.height * bytesPerPixel).toBe(string.length + cached.byteLength);
  });

  it('a mask the document clips is charged whole, not by the pixels of its snapshot', () => {
    const whole = rasterSelection(undefined, 41);
    // All but a two-pixel strip of the mask lies left of the document, so the snapshot is small and the decode is not.
    const selection = { ...whole, pos: { ...whole.pos, x: 2 - whole.pos.width } };
    const size = selectionCopySize(selection, DOC)!;
    expect(size.width).toBe(2);
    const figure = asked(selection);

    const { allocated, copied } = allocatedByCopy(selection);

    expect(copied).toBe(true);
    const { width, height } = selection.rasterMask!;
    expect(figure).toBe(size.width * size.height * 10 + 2 * Math.ceil((width * height) / 8));
    expect(figure).toBeGreaterThanOrEqual(allocated);
  });
});
