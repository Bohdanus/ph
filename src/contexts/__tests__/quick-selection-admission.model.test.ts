import { afterEach, describe, expect, it } from 'vitest';

import { admitQuickSelectionStroke, quickSelectionWorkingSetBytes } from '../quick-selection-admission.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import type { Selection } from '../general-types.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  createQuickSelectionAccumulator,
  growAlongStroke,
  MAX_QUICK_SELECTION_PREVIEW_PIXELS,
  quickSelectionPreviewSize,
} from '../../tools/quickSelection.ts';
import { readCanvasImageDataAtLogicalSize } from '../../util/canvas-image-data.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';

/**
 * The stroke's working-set figure against what a stroke really allocates, and the admission against a real ledger.
 *
 * The figure is a planning estimate, so the model here is not a second formula. It asks what the stroke ends up holding
 * (the byte length of every typed array the real accumulator and the real growth allocate, plus the layer's ImageData
 * and the starting mask) and requires the figure to cover that, and not to exceed it by more than the bounded extras
 * (the trace and outline structures of the preview and of the commit, which cannot grow past a few tens of MiB at the
 * edge-count limit). The admission is then driven through a real ledger in every state a caller can meet.
 */

const drains: (() => void)[] = [];
/** Gives back whatever the test parked on the ledger, which the policy slot requires before it is replaced. */
const clearPolicy = () => {
  for (const drain of drains.splice(0)) drain();
  setExportMemoryPolicy(null);
};
afterEach(clearPolicy);

const MiB = 1024 * 1024;

const rng = (seed: number) => () => {
  seed = (Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x6d2b79f5) | 0;
  return ((seed >>> 0) % 1_000_003) / 1_000_003;
};
const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

const need = (width: number, height: number, hiDpiReadback = false, baseSelection: Selection | null = null) =>
  quickSelectionWorkingSetBytes({ width, height }, { hiDpiReadback, baseSelection });

/** A flat picture, so a zero-tolerance stroke from any pixel reaches every pixel and allocates every workspace. */
const flat = (width: number, height: number) =>
  ({ width, height, data: new Uint8ClampedArray(width * height * 4).fill(128), colorSpace: 'srgb' }) as ImageData;

const heldBy = (image: ImageData, accumulator: ReturnType<typeof createQuickSelectionAccumulator>) =>
  image.data.byteLength +
  accumulator.mask.byteLength +
  (accumulator.preview.mask === accumulator.mask ? 0 : accumulator.preview.mask.byteLength) +
  (accumulator.preview.pixelCounts?.byteLength ?? 0) +
  (accumulator.floodFillWorkspace
    ? accumulator.floodFillWorkspace.visited.byteLength + accumulator.floodFillWorkspace.queue.byteLength
    : 0) +
  (accumulator.exactFilledPixels?.byteLength ?? 0);

describe('the working-set figure covers what a stroke holds', () => {
  const SEEDS = Number(process.env.QUICK_SELECTION_ADMISSION_SEEDS ?? 40);

  it.each(Array.from({ length: SEEDS }, (_, index) => index + 1))(
    'seed %i: at least what the real arrays hold, at most that plus the bounded extras',
    (seed) => {
      const random = rng(seed);
      // Small sizes mostly, and every few seeds one past the preview limit (250,000 pixels), where the preview grid coarsens.
      const large = seed % 5 === 0;
      const width = large ? 480 + Math.floor(random() * 220) : 1 + Math.floor(random() * 90);
      const height = large ? 480 + Math.floor(random() * 220) : 1 + Math.floor(random() * 90);
      const image = flat(width, height);
      const accumulator = createQuickSelectionAccumulator({ width, height });
      growAlongStroke(accumulator, image, [{ x: 0, y: 0 }], { tolerance: 0, mode: 'add' });
      // The stroke reached everything and allocated the flood workspace and the packed marks.
      expect(accumulator.selectedPixelCount).toBe(width * height);
      expect(accumulator.floodFillWorkspace).not.toBeNull();
      expect(accumulator.exactFilledPixels).not.toBeNull();

      const held = heldBy(image, accumulator);
      const figure = need(width, height);

      expect(figure).toBeGreaterThanOrEqual(held);
      expect(figure).toBeLessThanOrEqual(held + 40 * MiB);
      // A starting selection adds at least its own mask, which the stroke holds beside everything else.
      const withBase = need(width, height, false, { rasterMask: { width, height, data: '' } } as unknown as Selection);
      expect(withBase).toBeGreaterThanOrEqual(held + width * height);
      expect(withBase).toBeGreaterThanOrEqual(figure);
    }
  );

  it('is symmetric in the two sides up to the outline strip, and does not fall when the picture doubles in one side', () => {
    const random = rng(7);
    for (let n = 0; n < 1000; n++) {
      const width = 1 + Math.floor(random() * 4096);
      const height = 1 + Math.floor(random() * 4096);
      if (width * height > MAX_RASTER_SELECTION_PIXELS) continue;
      // Only the strip an outline is painted through is as wide as the preview and 64 rows high, so it is not symmetric.
      expect(Math.abs(need(width, height) - need(height, width)), `${width}x${height}`).toBeLessThanOrEqual(
        4 * 64 * (Math.max(width, height) + 2)
      );
      if (width * 2 * height <= MAX_RASTER_SELECTION_PIXELS) {
        expect(need(width * 2, height), `${width}x${height} doubled`).toBeGreaterThanOrEqual(need(width, height));
      }
      expect(need(width, height, true), `${width}x${height} hidpi`).toBeGreaterThanOrEqual(need(width, height));
    }
  });

  it('is exact on the arrays it can count: 12 MP minus 1 MP differs by the per-pixel bytes that the layer, mask, flood and marks hold', () => {
    // Between two large pictures the preview grid and constants cancel in the difference of whole rows at the same
    // preview scale, leaving the per-pixel cost: 4 (image) + 1 (mask) + 5 (visited, queue) + 1/8 (marks).
    const a = need(4000, 3000);
    const b = need(4000, 2000);
    const perPixel = 4 + 1 + 5 + 1 / 8;
    const previewPixels = (width: number, height: number) => {
      const area = width * height;
      let scale = 1;
      while (Math.ceil(width / scale) * Math.ceil(height / scale) > 250_000 && area > 250_000) scale += 1;
      return { scale, pixels: Math.ceil(width / scale) * Math.ceil(height / scale) };
    };
    const pa = previewPixels(4000, 3000);
    const pb = previewPixels(4000, 2000);
    const expected = perPixel * 4000 * 1000 + 5 * (pa.pixels - pb.pixels);
    // The two figures may differ in their trace terms (a few MiB), never by a per-pixel cost.
    expect(Math.abs(a - b - expected)).toBeLessThan(10 * MiB);
  });

  it('covers the readback itself: the picture and the largest strip a resampled read asks for', () => {
    const random = rng(11);
    for (let n = 0; n < 12; n++) {
      const width = 20 + Math.floor(random() * 300);
      const height = 20 + Math.floor(random() * 300);
      const ratio = pick(random, [1.25, 1.5, 2, 3]);
      const backing = { width: Math.round(width * ratio), height: Math.round(height * ratio) };
      let largestStrip = 0;
      const context = {
        createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        getImageData: (_x: number, _y: number, w: number, h: number) => {
          largestStrip = Math.max(largestStrip, w * h * 4);
          return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
        },
      };
      const canvas = {
        ...backing,
        getContext: () => context,
        getAttribute: () => null,
      } as unknown as HTMLCanvasElement;

      const read = readCanvasImageDataAtLogicalSize(canvas, { width, height });

      expect(read).not.toBeNull();
      expect(need(width, height, true)).toBeGreaterThanOrEqual(read!.data.byteLength + largestStrip);
    }
  });
});

const canvasOf = (width: number, height: number) => ({ width, height }) as unknown as HTMLCanvasElement;
const install = (budget: number, held: number) => {
  clearPolicy();
  const ledger = new WorkspaceMemoryLedger(budget);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const parked = held > 0 ? ledger.tryReserve(held) : null;
  if (parked && !parked.ok) throw new Error('the held bytes did not fit');
  if (parked) drains.push(() => parked.reservation.state === 'pending' && parked.reservation.fail());
  return ledger;
};
const rasterBase = (width: number, height: number) =>
  ({ rasterMask: { width, height, data: '' } }) as unknown as Selection;

describe('the admission against a real ledger', () => {
  const SEEDS = Number(process.env.QUICK_SELECTION_ADMISSION_LEDGER_SEEDS ?? 1200);

  it(`asks for exactly the figure, refuses without a trace, and gives back once, over ${SEEDS} seeds`, () => {
    const outcomes = { ungated: 0, granted: 0, refused: 0, exactFit: 0, oneOver: 0 };
    for (let seed = 1; seed <= SEEDS; seed++) {
      const random = rng(seed * 31 + 5);
      const width = pick(random, [1 + Math.floor(random() * 64), 1 + Math.floor(random() * 2000), 4096, 4097, 3000]);
      const height = pick(random, [1 + Math.floor(random() * 64), 1 + Math.floor(random() * 2000), 4096, 1, 4000]);
      const ratio = pick(random, [1, 1, 1.25, 1.5, 2, 3]);
      const fractional = random() < 0.2 ? random() * 0.99 : 0;
      const logical = { width: width + fractional, height: height + fractional };
      const canvas =
        ratio === 1 ? canvasOf(width, height) : canvasOf(Math.round(width * ratio), Math.round(height * ratio));
      const base = pick<Selection | null>(random, [null, null, rasterBase(Math.min(width, 64), Math.min(height, 64))]);
      const state = pick(random, ['free', 'exact', 'over', 'pressure', 'parked', 'none'] as const);

      // The model: what the caller means by "this stroke", written from the stated rules.
      const w = Math.floor(logical.width);
      const h = Math.floor(logical.height);
      const gated = w > 0 && h > 0 && w * h <= MAX_RASTER_SELECTION_PIXELS;
      const hiDpi = canvas.width !== w || canvas.height !== h;
      const figure = gated ? need(w, h, hiDpi, base) : 0;

      let ledger: WorkspaceMemoryLedger | null = null;
      if (state !== 'none') {
        const parkedBytes = state === 'parked' ? 1000 + Math.floor(random() * 5000) : 0;
        const room =
          state === 'free'
            ? figure + Math.floor(random() * 1e6)
            : state === 'exact'
              ? figure
              : state === 'over'
                ? Math.max(0, figure - 1)
                : Math.floor(random() * Math.max(1, figure * 1.4));
        ledger = install(parkedBytes + room, parkedBytes);
      } else {
        clearPolicy();
      }
      const before = ledger?.snapshot();

      const admission = admitQuickSelectionStroke(canvas, logical, base);

      if (!ledger || !gated) {
        expect(admission, `seed ${seed} ${state} ${w}x${h}`).toBeNull();
        if (ledger) expect(ledger.snapshot(), `seed ${seed}`).toEqual(before);
        outcomes.ungated += 1;
        continue;
      }
      const available = before!.availableBytes;
      const fits = figure <= available;
      expect(admission?.ok, `seed ${seed} ${state} ${w}x${h} need ${figure} available ${available}`).toBe(fits);
      if (state === 'exact') outcomes.exactFit += 1;
      if (state === 'over' && figure > 0) outcomes.oneOver += 1;
      if (!admission!.ok) {
        outcomes.refused += 1;
        expect(admission!.refusal.code).toBe('over-memory-budget');
        expect(admission!.refusal.message).toBe(
          'Quick Selection did not start: not enough memory. Try again when other work finishes, or close a photo.'
        );
        // A refusal changes nothing in the ledger.
        expect(ledger.snapshot(), `seed ${seed}`).toEqual(before);
        ledger.assertConsistent();
        continue;
      }
      outcomes.granted += 1;
      const during = ledger.snapshot();
      expect(during.availableBytes, `seed ${seed}`).toBe(available - figure);
      expect(during.openReservations, `seed ${seed}`).toBe(before!.openReservations + 1);
      ledger.assertConsistent();

      admission!.release();
      expect(ledger.snapshot(), `seed ${seed}`).toEqual(before);
      // Once more, and a third time: nothing is given back twice.
      admission!.release();
      admission!.release();
      expect(ledger.snapshot(), `seed ${seed}`).toEqual(before);
      ledger.assertConsistent();
    }
    // The sweep reaches every outcome, including the exact fit and the byte over.
    expect(outcomes.granted).toBeGreaterThan(100);
    expect(outcomes.refused).toBeGreaterThan(100);
    expect(outcomes.exactFit).toBeGreaterThan(20);
    expect(outcomes.oneOver).toBeGreaterThan(20);
    expect(outcomes.ungated).toBeGreaterThan(20);
  });

  it.each([
    ['no canvas', null, { width: 40, height: 30 }],
    ['a canvas of no width', canvasOf(0, 30), { width: 40, height: 30 }],
    ['a canvas of no height', canvasOf(40, 0), { width: 40, height: 30 }],
    ['a size of no width', canvasOf(40, 30), { width: 0, height: 30 }],
    ['a size below one pixel', canvasOf(40, 30), { width: 0.9, height: 30 }],
    ['a negative size', canvasOf(40, 30), { width: -4, height: 30 }],
    ['a size that is not a number', canvasOf(40, 30), { width: Number.NaN, height: 30 }],
    ['a size of no height', canvasOf(40, 30), { width: 40, height: 0 }],
    ['a height below one pixel', canvasOf(40, 30), { width: 40, height: 0.9 }],
    ['a negative height', canvasOf(40, 30), { width: 40, height: -3 }],
    ['a height that is not a number', canvasOf(40, 30), { width: 40, height: Number.NaN }],
    ['a size past the raster limit', canvasOf(4097, 4096), { width: 4097, height: 4096 }],
  ])('asks nothing of the ledger for %s, which the readback turns away before it allocates', (_name, canvas, size) => {
    const ledger = install(1_000_000_000, 0);
    const before = ledger.snapshot();

    expect(admitQuickSelectionStroke(canvas, size, null)).toBeNull();

    expect(ledger.snapshot()).toEqual(before);
  });

  it('gates the largest picture the readback accepts, to the byte', () => {
    const side = 4096;
    const figure = need(side, side);
    const ledger = install(figure, 0);

    const granted = admitQuickSelectionStroke(canvasOf(side, side), { width: side, height: side }, null);
    expect(granted?.ok).toBe(true);
    // Nothing is left for a second stroke.
    const second = admitQuickSelectionStroke(canvasOf(side, side), { width: side, height: side }, null);
    expect(second?.ok).toBe(false);
    expect(ledger.snapshot().availableBytes).toBe(0);
    if (granted?.ok) granted.release();
    expect(ledger.snapshot().availableBytes).toBe(figure);
  });

  it('holds the figure of the largest picture the readback accepts to a stated number, so any change to a term is deliberate', () => {
    // 4096 x 4096 with no starting selection: the whole picture, its masks, the preview grid, the flood workspace, the
    // seed caches and the packed copies made to trace the finished mask.
    expect(need(4096, 4096)).toBe(190_307_648);
    expect(need(4096, 4096, true)).toBeGreaterThanOrEqual(need(4096, 4096));
  });

  it('charges a resampled read the strip beside the picture, and only when the backing differs from the logical size', () => {
    const logical = { width: 100, height: 60 };
    const ledger = install(10_000_000_000, 0);

    const flatRead = admitQuickSelectionStroke(canvasOf(100, 60), logical, null);
    const flatCharge = ledger.snapshot().headroomBytes + ledger.snapshot().unmaterializedBytes;
    if (flatRead?.ok) flatRead.release();
    const resampled = admitQuickSelectionStroke(canvasOf(200, 120), logical, null);
    const resampledCharge = ledger.snapshot().headroomBytes + ledger.snapshot().unmaterializedBytes;
    if (resampled?.ok) resampled.release();
    const transposed = admitQuickSelectionStroke(canvasOf(100, 61), logical, null);
    const transposedCharge = ledger.snapshot().headroomBytes + ledger.snapshot().unmaterializedBytes;
    if (transposed?.ok) transposed.release();

    expect(flatCharge).toBe(need(100, 60, false));
    expect(resampledCharge).toBe(need(100, 60, true));
    // One backing side that differs is enough to resample.
    expect(transposedCharge).toBe(need(100, 60, true));
  });
});

/** The finest grid within the budget, found by trying every scale from the finest up, which is how it is defined. */
const finestScale = (width: number, height: number, budget: number) => {
  let scale = 1;
  while (Math.ceil(width / scale) * Math.ceil(height / scale) > budget) scale += 1;
  return scale;
};

describe('the preview grid the figure is built on is the finest one within the pixel budget', () => {
  it('is the picture itself up to the budget, and the first coarser grid that fits past it, at the exact boundaries', () => {
    const budget = MAX_QUICK_SELECTION_PREVIEW_PIXELS;
    // Exactly the budget is within it; a column more is not.
    expect(quickSelectionPreviewSize(500, 500)).toEqual({ scale: 1, width: 500, height: 500 });
    expect(quickSelectionPreviewSize(500, 501).scale).toBe(2);
    // Half the side lands exactly on the budget, which still fits.
    expect(quickSelectionPreviewSize(1000, 1000)).toEqual({ scale: 2, width: 500, height: 500 });
    expect(quickSelectionPreviewSize(1001, 1000).scale).toBe(finestScale(1001, 1000, budget));
    expect(quickSelectionPreviewSize(budget, 1)).toEqual({ scale: 1, width: budget, height: 1 });
    expect(quickSelectionPreviewSize(budget + 1, 1).scale).toBe(2);
  });

  it('gives the grid by rounding each side up, over seeded sizes and budgets, and a budget that is no count means the default', () => {
    for (let seed = 1; seed <= 600; seed++) {
      const random = rng(seed);
      const width = 1 + Math.floor(random() * 4096);
      const height = 1 + Math.floor(random() * 4096);
      if (width * height > MAX_RASTER_SELECTION_PIXELS) continue;
      const budget = pick(random, [1, 7, 1000, 65_536, MAX_QUICK_SELECTION_PREVIEW_PIXELS, 1_000_000]);
      const scale = finestScale(width, height, budget);
      expect(quickSelectionPreviewSize(width, height, budget), `seed ${seed}`).toEqual({
        scale,
        width: Math.ceil(width / scale),
        height: Math.ceil(height / scale),
      });
    }
    for (const nothing of [0, -1, -250_000, Number.NaN, 1.5, Number.POSITIVE_INFINITY, 2 ** 60]) {
      expect(quickSelectionPreviewSize(2000, 2000, nothing), String(nothing)).toEqual(
        quickSelectionPreviewSize(2000, 2000)
      );
    }
  });

  it('is the grid the real accumulator allocates, at the boundaries', () => {
    for (const [width, height] of [
      [500, 500],
      [500, 501],
      [1000, 1000],
      [1001, 1000],
    ] as const) {
      const real = createQuickSelectionAccumulator({ width, height }).preview;
      const grid = quickSelectionPreviewSize(width, height);
      expect([real.scale, real.width, real.height, real.mask.length]).toEqual([
        grid.scale,
        grid.width,
        grid.height,
        grid.width * grid.height,
      ]);
    }
  });
});
