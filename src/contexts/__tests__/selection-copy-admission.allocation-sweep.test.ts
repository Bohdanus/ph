// PEWORK-1538: what a selection copy really allocates (canvases, readbacks, typed arrays), against what the admission asks
// the ledger for, over seeded selections of every kind. The probe answers for the allocation that follows, so its figure
// must be the allocation: never below it, and (for the kinds the copy builds from a contour or a rectangle) equal to it
// byte for byte. A packed raster mask adds its decode, which the spies see only in part (not the string `atob` makes, nor
// the `.slice()`): see the mask-decode file for that term. Lives under src/, so no meta-test registration is needed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  copySelectionToCanvas,
  selectionCopySize,
  createCommittedRectangleSelection,
  createCommittedPolygonSelectionFromContours,
  createCommittedRasterSelection,
} from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { probeSelectionCopy, selectionCopyBytesPerPixel } from '../selection-copy-admission.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { Point, Selection, SelectionSourceTool } from '../general-types.ts';
import {
  installPixelCanvasElement,
  PixelContext,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const spy = { canvas: 0, readback: 0, arrays: 0, on: false };
const fromFixture = () => /pixelCanvas|pathPixelCanvas/.test(new Error().stack ?? '');
const realGetImageData = PixelContext.prototype.getImageData;

function install() {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  const Pixel = globalThis.OffscreenCanvas;
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Pixel {
      constructor(width: number, height: number) {
        super(width, height);
        if (spy.on) {
          spy.canvas += width * height * 4;
        }
      }
    }
  );
  PixelContext.prototype.getImageData = function (this: PixelContext, x: number, y: number, w: number, h: number) {
    if (spy.on) spy.readback += w * h * 4;
    return realGetImageData.call(this, x, y, w, h);
  };
  for (const name of [
    'Uint8Array',
    'Uint8ClampedArray',
    'Float32Array',
    'Uint16Array',
    'Uint32Array',
    'Float64Array',
    'Int32Array',
  ] as const) {
    const Real = (globalThis as unknown as Record<string, new (...a: unknown[]) => { byteLength: number }>)[name]!;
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
}
beforeEach(install);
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
const DOC = { width: 37, height: 23 };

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
function makeSelection(rng: Rng, kind: Kind): Selection | null {
  const feather = kind.endsWith('feathered') ? pick(rng, [0.3, 1, 2.5, 6, 40]) : pick(rng, [undefined, 0, -1]);
  const antiAlias = pick(rng, [undefined, true, false]);
  const metadata = {
    ...(feather === undefined ? {} : { featherRadius: feather }),
    ...(antiAlias === undefined ? {} : { antiAlias }),
  } as Selection['metadata'];
  const pt = (): Point => ({ x: Math.round((rng() * 55 - 8) * 2) / 2, y: Math.round((rng() * 36 - 6) * 2) / 2 });
  const poly = (n: number): Point[] => Array.from({ length: n }, pt);
  if (kind === 'rect' || kind === 'rect-feathered') {
    const x1 = Math.round((rng() * 45 - 4) * 2) / 2;
    const y1 = Math.round((rng() * 30 - 3) * 2) / 2;
    return createCommittedRectangleSelection({
      id: 's',
      rect: { x1, y1, x2: x1 + 1 + Math.round(rng() * 40), y2: y1 + 1 + Math.round(rng() * 25) },
      imageSize: DOC,
      metadata,
    });
  }
  if (kind === 'raster' || kind === 'raster-feathered') {
    const x = Math.floor(rng() * 20);
    const y = Math.floor(rng() * 12);
    const w = 1 + Math.floor(rng() * (DOC.width - x));
    const h = 1 + Math.floor(rng() * (DOC.height - y));
    const mask = new Uint8Array(DOC.width * DOC.height);
    for (let j = 0; j < h; j += 1)
      for (let i = 0; i < w; i += 1) mask[(y + j) * DOC.width + x + i] = rng() < 0.6 ? 1 : 0;
    mask[y * DOC.width + x] = 1;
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

const KINDS: Kind[] = [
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

const PER_KIND = Number(process.env.COPY_SWEEP_SEEDS ?? 60);
/** Bytes a pixel of every kind the copy allocates, as the admission's table gives them. */
const BYTES_PER_PIXEL: Record<Kind, number[]> = {
  rect: [4],
  'rect-feathered': [28],
  'wand-polygon': [4],
  'wand-polygon-feathered': [28],
  lasso: [18],
  'lasso-feathered': [28],
  'multi-lasso': [4],
  raster: [10],
  'raster-feathered': [20],
};
/** What the admission of a plain Copy asks the ledger to hold at once. */
function asked(selection: Selection, size: { width: number; height: number }): number {
  const ledger = new WorkspaceMemoryLedger(Number.MAX_SAFE_INTEGER);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const reserve = vi.spyOn(ledger, 'tryReserve');
  probeSelectionCopy(selection, size, 'keeps-the-snapshot');
  const [final, extra = 0] = reserve.mock.calls[0]!;
  setExportMemoryPolicy(null);
  return final + extra;
}

describe('the copy admission figure against what the copy allocates', () => {
  it.each(KINDS)('%s: the size is the snapshot canvas size and the figure covers the allocation', (kind) => {
    let counted = 0;
    const seen = new Set<number>();
    for (let seed = 1; seed <= PER_KIND; seed += 1) {
      const rng = mulberry32(seed * 7919 + KINDS.indexOf(kind));
      const selection = makeSelection(rng, kind);
      if (!selection) continue;
      const source = document.createElement('canvas');
      source.width = DOC.width;
      source.height = DOC.height;
      const size = selectionCopySize(selection, DOC);
      spy.canvas = spy.readback = spy.arrays = 0;
      spy.on = true;
      let snapshot: ReturnType<typeof copySelectionToCanvas>;
      try {
        snapshot = copySelectionToCanvas(source, selection, DOC, { x: 1, y: 1 });
      } finally {
        spy.on = false;
      }
      if (!size) {
        expect(snapshot, `${kind} seed ${seed}: no size, no snapshot`).toBeNull();
        continue;
      }
      expect(snapshot, `${kind} seed ${seed}`).not.toBeNull();
      expect(
        { width: snapshot!.bitmap.width, height: snapshot!.bitmap.height },
        `${kind} seed ${seed}: the size is the snapshot's`
      ).toEqual(size);
      const bpp = selectionCopyBytesPerPixel(selection);
      seen.add(bpp);
      const slack = asked(selection, size) - (spy.canvas + spy.readback + spy.arrays);
      if (kind === 'raster' || kind === 'raster-feathered') {
        const { width, height } = selection.rasterMask!;
        expect(slack, `${kind} seed ${seed}: the figure covers the allocation`).toBeGreaterThanOrEqual(0);
        expect(slack, `${kind} seed ${seed}: by no more than the decode`).toBeLessThanOrEqual(
          3 * Math.ceil((width * height) / 8)
        );
      } else {
        expect(slack, `${kind} seed ${seed}: the figure is the allocation, byte for byte`).toBe(0);
      }
      counted += 1;
    }
    expect(counted, `${kind}: enough selections reached the copy`).toBeGreaterThan(PER_KIND / 2);
    expect([...seen].sort((a, b) => a - b)).toEqual(BYTES_PER_PIXEL[kind]);
  });
});
