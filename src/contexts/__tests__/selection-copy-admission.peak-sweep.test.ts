// PEWORK-1538: the figure a plain Copy asks the ledger for, against everything the copy really allocates, the buffers of a
// packed mask's decode included, over seeded selections of all nine kinds.
//
// What is measured: every canvas, every read-back, every typed array made with `new` or by `slice`, `map` or `filter`, and
// the string `atob` makes. They are summed, which is at least the most that is live at once, so a figure at or above the sum
// is safe whenever the memory is not yet collected. A packed mask is measured twice: with the decode cache emptied of it (a
// miss, which makes both decode buffers) and straight after (a hit, which makes neither). The figure does not
// depend on the cache, so it has to cover the miss, and may be above the hit.
//
// The mask is decoded at whatever size it has, the snapshot at whatever the document leaves of it, so both are swept.
// Lives under src/, so no meta-test registration is needed. `PEAK_SWEEP_SEEDS` raises the number of selections of each kind.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  copySelectionToCanvas,
  selectionCopySize,
  createCommittedRectangleSelection,
  createCommittedPolygonSelectionFromContours,
  createCommittedRasterSelection,
} from '../../util/selection.ts';
import { decodeRasterSelectionMask, encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { probeSelectionCopy } from '../selection-copy-admission.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { Point, Selection, SelectionSourceTool } from '../general-types.ts';
import {
  installPixelCanvasElement,
  PixelContext,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

// This file observes `atob`, so packed masks are decoded through it here, also on an engine that needs no string
// (PEWORK-2094).
Reflect.deleteProperty(Uint8Array, 'fromBase64');

const DOC = { width: 160, height: 130 };
const spy = { canvas: 0, readback: 0, arrays: 0, strings: 0, on: false };
const total = () => spy.canvas + spy.readback + spy.arrays + spy.strings;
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
const TypedArray = Object.getPrototypeOf(Uint8Array) as { prototype: Record<string, (...args: unknown[]) => unknown> };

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
  // What is made without `new`: copies and mapped arrays, and the binary string of a base64 decode.
  for (const method of ['slice', 'map', 'filter'] as const) {
    const real = TypedArray.prototype[method]!;
    vi.spyOn(TypedArray.prototype, method).mockImplementation(function (this: unknown, ...args: unknown[]) {
      const made = real.apply(this, args) as { byteLength: number };
      if (spy.on && !fromFixture()) spy.arrays += made.byteLength;
      return made;
    });
  }
  const realAtob = globalThis.atob;
  vi.stubGlobal('atob', (data: string) => {
    const made = realAtob(data);
    if (spy.on) spy.strings += made.length;
    return made;
  });
});
afterEach(() => {
  setExportMemoryPolicy(null);
  PixelContext.prototype.getImageData = realGetImageData;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rng = () => number;
const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;

type Kind =
  | 'rect'
  | 'rect-feathered'
  | 'wand-polygon'
  | 'wand-polygon-feathered'
  | 'lasso'
  | 'lasso-feathered'
  | 'multi-lasso'
  | 'raster'
  | 'raster-feathered';
const KINDS: readonly Kind[] = [
  'rect',
  'rect-feathered',
  'wand-polygon',
  'wand-polygon-feathered',
  'lasso',
  'lasso-feathered',
  'multi-lasso',
  'raster',
  'raster-feathered',
];

/** A mask of its own contents, so that no two selections of a run decode the same one. */
let maskSerial = 0;
function rasterOf(
  rng: Rng,
  w: number,
  h: number,
  x: number,
  y: number,
  metadata: Selection['metadata']
): Selection | null {
  maskSerial += 1;
  const mask = new Uint8Array(DOC.width * DOC.height);
  for (let j = 0; j < h; j += 1) for (let i = 0; i < w; i += 1) mask[(y + j) * DOC.width + x + i] = rng() < 0.6 ? 1 : 0;
  mask[y * DOC.width + x] = 1;
  mask[(y + h - 1) * DOC.width + x + w - 1] = maskSerial % 2;
  mask[y * DOC.width + x + w - 1] = 1;
  const encoded = encodeRasterSelectionMask(mask, DOC.width, DOC.height, { x, y, width: w, height: h });
  if (!encoded) return null;
  return createCommittedRasterSelection({
    id: 's',
    pos: { x, y, width: w, height: h },
    rasterMask: encoded,
    sourceTool: pick(rng, ['magic-wand', 'quick-selection'] as const),
    metadata,
  });
}

function makeSelection(rng: Rng, kind: Kind): Selection | null {
  const feather = kind.endsWith('feathered') ? pick(rng, [0.3, 1, 2.5, 6, 40]) : pick(rng, [undefined, 0, -1]);
  const antiAlias = pick(rng, [undefined, true, false]);
  const metadata = {
    ...(feather === undefined ? {} : { featherRadius: feather }),
    ...(antiAlias === undefined ? {} : { antiAlias }),
  } as Selection['metadata'];
  const pt = (): Point => ({ x: Math.round((rng() * 90 - 8) * 2) / 2, y: Math.round((rng() * 70 - 6) * 2) / 2 });
  const poly = (n: number): Point[] => Array.from({ length: n }, pt);
  if (kind === 'rect' || kind === 'rect-feathered') {
    const x1 = Math.round((rng() * 120 - 4) * 2) / 2;
    const y1 = Math.round((rng() * 90 - 3) * 2) / 2;
    return createCommittedRectangleSelection({
      id: 's',
      rect: { x1, y1, x2: x1 + 1 + Math.round(rng() * 60), y2: y1 + 1 + Math.round(rng() * 40) },
      imageSize: DOC,
      metadata,
    });
  }
  if (kind === 'raster' || kind === 'raster-feathered') {
    const x = Math.floor(rng() * 80);
    const y = Math.floor(rng() * 60);
    return rasterOf(
      rng,
      1 + Math.floor(rng() * (DOC.width - x)),
      1 + Math.floor(rng() * (DOC.height - y)),
      x,
      y,
      metadata
    );
  }
  const sourceTool: SelectionSourceTool =
    kind === 'wand-polygon' || kind === 'wand-polygon-feathered'
      ? pick(rng, ['magic-wand', 'quick-selection'] as const)
      : pick(rng, ['polygonal-lasso', 'freehand-lasso', 'feather-magnetic-lasso'] as const);
  const contours =
    kind === 'multi-lasso'
      ? [poly(3 + Math.floor(rng() * 5)), poly(3 + Math.floor(rng() * 5))]
      : [poly(3 + Math.floor(rng() * 6))];
  return createCommittedPolygonSelectionFromContours({
    id: 's',
    points: contours,
    sourceTool: sourceTool as never,
    metadata,
  });
}

/** What the admission of a plain Copy asks the ledger to hold at once, read from the ledger. */
function asked(selection: Selection, size: { width: number; height: number }): number {
  const ledger = new WorkspaceMemoryLedger(Number.MAX_SAFE_INTEGER);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const reserve = vi.spyOn(ledger, 'tryReserve');
  expect(probeSelectionCopy(selection, size, 'keeps-the-snapshot')).toBeNull();
  const [final, extra = 0] = reserve.mock.calls[0]!;
  reserve.mockRestore();
  setExportMemoryPolicy(null);
  return final + extra;
}

/** What one copy allocates, or null when it copies nothing. */
function measure(selection: Selection): number | null {
  const source = document.createElement('canvas');
  source.width = DOC.width;
  source.height = DOC.height;
  spy.canvas = spy.readback = spy.arrays = spy.strings = 0;
  spy.on = true;
  let snapshot: ReturnType<typeof copySelectionToCanvas>;
  try {
    snapshot = copySelectionToCanvas(source, selection, DOC, { x: 1, y: 1 });
  } finally {
    spy.on = false;
  }
  return snapshot ? total() : null;
}
/** Two masks that are not the selection's, so that the decode cache no longer holds it. */
function emptyDecodeCache() {
  for (const side of [3, 5]) {
    const rng = mulberry32(side);
    const decoy = rasterOf(rng, side, side, 0, 0, undefined)!;
    decodeRasterSelectionMask(decoy.rasterMask!);
  }
}
const isRaster = (kind: Kind) => kind === 'raster' || kind === 'raster-feathered';
const decodeOf = (selection: Selection) =>
  2 * Math.ceil((selection.rasterMask!.width * selection.rasterMask!.height) / 8);

const PER_KIND = Number(process.env.PEAK_SWEEP_SEEDS ?? 30);

describe('the copy figure against everything the copy allocates', () => {
  it.each(KINDS)('%s: never below the allocation, and exactly it unless a mask is decoded', (kind) => {
    let counted = 0;
    let largestMissSlack = 0;
    let smallestHitSlack = Infinity;
    for (let seed = 1; seed <= PER_KIND; seed += 1) {
      const rng = mulberry32(seed * 7919 + KINDS.indexOf(kind) + 1000);
      const selection = makeSelection(rng, kind);
      if (!selection) continue;
      const size = selectionCopySize(selection, DOC);
      if (isRaster(kind)) emptyDecodeCache();
      const first = measure(selection);
      if (!size) {
        expect(first, `${kind} seed ${seed}: no size, no snapshot`).toBeNull();
        continue;
      }
      expect(first, `${kind} seed ${seed}: copied`).not.toBeNull();
      const figure = asked(selection, size);
      const slack = figure - first!;
      if (isRaster(kind)) {
        // The first copy missed the decode cache and made both buffers; the second finds the mask cached.
        const second = measure(selection)!;
        expect(second, `${kind} seed ${seed}: the second copy is a hit and makes less`).toBeLessThan(first!);
        expect(figure, `${kind} seed ${seed}: the figure covers a hit as well`).toBeGreaterThanOrEqual(second);
        expect(slack, `${kind} seed ${seed}: the figure covers the miss`).toBeGreaterThanOrEqual(0);
        largestMissSlack = Math.max(largestMissSlack, slack);
        smallestHitSlack = Math.min(smallestHitSlack, figure - second);
      } else {
        expect(slack, `${kind} seed ${seed}: the figure is the allocation, byte for byte`).toBe(0);
      }
      counted += 1;
    }
    expect(counted, `${kind}: enough selections reached the copy`).toBeGreaterThan(PER_KIND / 2);
    // Recorded so a change to the figure or to the decode shows here: nothing is spare on a miss.
    if (isRaster(kind)) expect(largestMissSlack, `${kind}: slack on a miss`).toBe(0);
  });

  it.each([
    [1, 1],
    [7, 9],
    [8, 8],
    [9, 9],
    [33, 31],
    [61, 61],
    [62, 62],
    [64, 64],
    [127, 101],
  ] as const)('a %s x %s mask: the figure is the miss to the byte, feathered or not', (w, h) => {
    for (const feather of [undefined, 2]) {
      const selection = rasterOf(
        mulberry32(w * 1000 + h),
        w,
        h,
        3,
        2,
        feather === undefined ? undefined : ({ featherRadius: feather } as Selection['metadata'])
      )!;
      const size = selectionCopySize(selection, DOC)!;
      emptyDecodeCache();
      const miss = measure(selection)!;
      const hit = measure(selection)!;
      const figure = asked(selection, size);
      expect(figure - miss, `${w}x${h} feather ${feather}: the miss`).toBe(0);
      // A hit has no string and no unpacked plane to make: two of the three buffers are not made.
      expect(figure - hit, `${w}x${h} feather ${feather}: the hit`).toBe(2 * Math.ceil((w * h) / 8));
      void decodeOf;
    }
  });

  it('a mask the document clips is still decoded whole, and the figure counts it whole', () => {
    const selection = rasterOf(mulberry32(5), 60, 50, 0, 0, undefined)!;
    const clipped = { ...selection, pos: { ...selection.pos, x: 2 - 60 } };
    const size = selectionCopySize(clipped, DOC)!;
    expect(size.width).toBe(2);
    emptyDecodeCache();
    const miss = measure(clipped)!;
    expect(asked(clipped, size) - miss).toBe(0);
  });
});

describe('a rectangle that carries a packed mask', () => {
  // The copy of a rectangle clips straight from the source, or builds its coverage from the rectangle's own outline when it
  // is feathered: it never decodes the mask, so the figure is a rectangle's, not a mask's.
  it.each([
    ['not feathered', undefined, 4],
    ['feathered', { featherRadius: 2 } as Selection['metadata'], 26],
  ] as const)('%s: is charged as a rectangle, byte for byte, with no decode', (_label, metadata, perPixel) => {
    const raster = rasterOf(mulberry32(99), 20, 10, 5, 4, metadata)!;
    const selection = { ...raster, geometry: 'rectangle' } as Selection;
    const size = selectionCopySize(selection, DOC)!;
    emptyDecodeCache();
    const allocated = measure(selection)!;
    expect(allocated).not.toBeNull();
    const figure = asked(selection, size);
    expect(figure).toBe(size.width * size.height * perPixel);
    expect(figure - allocated).toBe(0);
  });
});

describe('at the largest mask the app accepts', () => {
  const CAP = 16_777_216;
  const mask = (width: number, height: number, metadata?: Selection['metadata']): Selection =>
    ({
      id: 's',
      geometry: 'polygon',
      sourceTool: 'magic-wand',
      pos: { x: 0, y: 0, width, height },
      rasterMask: { width, height, data: '' },
      metadata,
    }) as unknown as Selection;

  it.each([
    ['not feathered', undefined, 10],
    ['feathered', { featherRadius: 2 } as Selection['metadata'], 18],
  ] as const)(
    '%s: the figure is arithmetic on the mask, with nothing allocated for it',
    (_label, metadata, perPixel) => {
      const side = 4096;
      expect(side * side).toBe(CAP);
      const selection = mask(side, side, metadata);
      const size = { width: side, height: side };
      const wanted = CAP * perPixel + 2 * (CAP / 8);
      const before = spy.canvas + spy.readback + spy.arrays;
      expect(asked(selection, size)).toBe(wanted);
      expect(spy.canvas + spy.readback + spy.arrays).toBe(before);

      // It is the whole of what the ledger is asked, to the byte, on a ledger of exactly that size.
      const exact = new WorkspaceMemoryLedger(wanted);
      setExportMemoryPolicy({ ledger: exact, canvasCopies: 1, encoderCopies: 0, qualified: true });
      expect(probeSelectionCopy(selection, size, 'keeps-the-snapshot')).toBeNull();
      expect(exact.snapshot()).toMatchObject({
        liveBytes: 0,
        unmaterializedBytes: 0,
        headroomBytes: 0,
        openReservations: 0,
      });
      setExportMemoryPolicy(null);
      const short = new WorkspaceMemoryLedger(wanted - 1);
      setExportMemoryPolicy({ ledger: short, canvasCopies: 1, encoderCopies: 0, qualified: true });
      expect(probeSelectionCopy(selection, size, 'keeps-the-snapshot')).toMatchObject({ code: 'over-memory-budget' });
      expect(short.snapshot()).toMatchObject({ unmaterializedBytes: 0, headroomBytes: 0, openReservations: 0 });
    }
  );
});
