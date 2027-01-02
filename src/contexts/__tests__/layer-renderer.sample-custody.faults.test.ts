/**
 * The composite `composeDocumentSample` makes is either handed to the caller or given back, each side once, on every
 * way a step after it can fail: no 2D context, a 2D context that throws, the smoothing flag, a draw. The value that
 * stopped the composite is the value the caller receives, whether or not the canvas agrees to be reset, and the layers'
 * own rasters are never touched. A composite that is returned is neither reset nor used after a reset.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  armSentinel,
  disarmSentinel,
  installSentinelCanvas,
  resetAttempts,
  sentinel,
  wasResized,
  type SentinelCleanup,
  type SentinelStep,
} from '../../__tests__/fixtures/sentinelCanvas.ts';
import type { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';
import { composeDocumentSample } from '../layer-renderer.ts';
import { pageView } from '../open-physical-scope.ts';
import type { Layer } from '../layer-types.ts';

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installSentinelCanvas();
});
afterEach(() => {
  disarmSentinel();
  // A reset this test refused is owed to the page, which refuses the next sample: heal the canvas and settle it here.
  expect(pageView().retryUnsettledMemory()).toBe(false);
  vi.unstubAllGlobals();
});

const FRAME = { x: 0, y: 0, width: 4, height: 3 };
const CLEANUPS: readonly SentinelCleanup[] = ['none', 'both', 'width', 'height'];

/** Layers whose own rasters are canvases, so a reset of one of them would be seen. */
function stack(count: number) {
  const bitmaps = Array.from({ length: count }, (_, index) => {
    const canvas = new OffscreenCanvas(4, 3) as unknown as TrackedCanvas;
    for (let at = 0; at < 4 * 3; at++) canvas.ctx.pixels.set([40 + index * 50, 10, 20, 255], at * 4);
    return canvas;
  });
  const layers: Layer[] = bitmaps.map((bitmap, index) => ({
    id: `l${index}`,
    name: `l${index}`,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: bitmap as unknown as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: index,
    pos: { x: 0, y: 0, width: 4, height: 3 },
    presentationBounds: null,
    operations: [],
  }));
  return { bitmaps, layers };
}

const attempt = <T>(call: () => T): { value?: T; thrown?: unknown; threw: boolean } => {
  try {
    return { value: call(), threw: false };
  } catch (error) {
    return { thrown: error, threw: true };
  }
};

describe('composeDocumentSample, a step after the composite was made fails', () => {
  const STEPS: readonly SentinelStep[] = ['contextThrows', 'smoothing', 'draw'];

  it.each(STEPS.flatMap((step) => CLEANUPS.map((cleanup) => [step, cleanup] as const)))(
    'rethrows the value that stopped it and gives the composite back once per side (%s, reset %s)',
    (step, cleanup) => {
      const { bitmaps, layers } = stack(2);
      const mark = made.length;
      armSentinel({ step, ordinal: 0, cleanup });

      const outcome = attempt(() => composeDocumentSample(layers, FRAME));
      disarmSentinel();

      expect(outcome.threw).toBe(true);
      expect(outcome.thrown).toBe(sentinel());
      const fresh = made.slice(mark);
      expect(fresh).toHaveLength(1);
      expect(resetAttempts(fresh[0]!)).toEqual({ width: 1, height: 1 });
      expect(bitmaps.some(wasResized)).toBe(false);
      expect(usesAfterRelease(made)).toEqual([]);
    }
  );

  it.each(CLEANUPS)(
    'answers null and gives the composite back once per side when there is no context (reset %s)',
    (cleanup) => {
      const { bitmaps, layers } = stack(1);
      const mark = made.length;
      armSentinel({ step: 'nullContext', ordinal: 0, cleanup });

      const outcome = attempt(() => composeDocumentSample(layers, FRAME));
      disarmSentinel();

      expect(outcome).toEqual({ value: null, threw: false });
      const fresh = made.slice(mark);
      expect(fresh).toHaveLength(1);
      expect(resetAttempts(fresh[0]!)).toEqual({ width: 1, height: 1 });
      expect(bitmaps.some(wasResized)).toBe(false);
    }
  );

  it('makes nothing to give back when the canvas itself cannot be made', () => {
    const { bitmaps, layers } = stack(1);
    const mark = made.length;
    armSentinel({ step: 'construct', ordinal: 0 });

    const outcome = attempt(() => composeDocumentSample(layers, FRAME));
    disarmSentinel();

    expect(outcome.thrown).toBe(sentinel());
    expect(made.slice(mark)).toHaveLength(0);
    expect(bitmaps.some(wasResized)).toBe(false);
  });
});

describe('composeDocumentSample, nothing fails', () => {
  it.each(CLEANUPS)('hands the composite over untouched, with the layers drawn in (reset %s)', (cleanup) => {
    const { bitmaps, layers } = stack(2);
    const mark = made.length;
    armSentinel({ step: null, cleanup });

    const sample = composeDocumentSample(layers, FRAME);
    disarmSentinel();

    const fresh = made.slice(mark);
    expect(fresh).toHaveLength(1);
    expect(sample?.bitmap).toBe(fresh[0]);
    expect(resetAttempts(fresh[0]!)).toEqual({ width: 0, height: 0 });
    expect(bitmaps.some(wasResized)).toBe(false);
    expect(usesAfterRelease(made)).toEqual([]);
    // The second layer is drawn over the first, so the composite carries its bytes.
    expect(Array.from(readPixelSource(sample!.bitmap)!.data.slice(0, 4))).toEqual([90, 10, 20, 255]);
  });
});
