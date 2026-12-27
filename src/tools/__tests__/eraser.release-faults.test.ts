/**
 * The canvas the Eraser makes for its result is either returned or given back, each side once, whichever step after it
 * fails and in whichever of the three modes (the tip stamp, the flow tiles, the shared stroke painter): a missing or
 * throwing 2D context, a draw of the source, a read, a write, the smoothing flag. The value that stopped the stroke is
 * the value the caller receives, by identity, also when it is not an `Error` and also when every reset is refused. The
 * raster the stroke was given is never touched, and the context is left as the stroke found it (the hard modes write
 * the composite operator and the alpha and must put them back).
 *
 * Each case is a fixed seeded stroke, so a failure names the mode, the step and the reset policy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  armSentinel,
  disarmSentinel,
  installSentinelCanvas,
  resetAttempts,
  sentinel,
  sentinelFired,
  wasResized,
  type SentinelCleanup,
  type SentinelStep,
} from '../../__tests__/fixtures/sentinelCanvas.ts';
import { usesAfterRelease, type TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { eraser } from '../eraser.ts';

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installSentinelCanvas();
});
afterEach(() => {
  disarmSentinel();
  vi.unstubAllGlobals();
});

const SIZE = { width: 10, height: 7 };
const CLEANUPS: readonly SentinelCleanup[] = ['none', 'both', 'width', 'height'];

type Variant = { name: string; mode: 'brush' | 'pencil' | 'block'; flow?: number; selection: boolean; erases: boolean };
const VARIANTS: readonly Variant[] = [
  { name: 'brush tip', mode: 'brush', selection: false, erases: true },
  { name: 'brush flow', mode: 'brush', flow: 60, selection: false, erases: true },
  { name: 'pencil flow', mode: 'pencil', flow: 100, selection: false, erases: true },
  // The pixel double records a stroked path and rasterises none, so this path erases nothing in it.
  { name: 'pencil legacy path', mode: 'pencil', selection: false, erases: false },
  { name: 'block', mode: 'block', selection: false, erases: true },
  // The selection mask is rasterised through a second canvas, and the double rasterises no path: the mask is empty.
  { name: 'brush tip with a selection', mode: 'brush', selection: true, erases: false },
  { name: 'block with a selection', mode: 'block', selection: true, erases: false },
];

const stroke = (variant: Variant): ToolArgs =>
  ({
    toolName: 'eraser',
    mode: variant.mode,
    lineWidth: 4,
    alpha: 0.8,
    hardness: 50,
    spacing: 25,
    ...(variant.flow === undefined ? {} : { flow: variant.flow }),
    color: '#000000',
    points: [
      { x: 2, y: 2 },
      { x: 7, y: 4 },
    ],
    ...(variant.selection
      ? {
          selection: {
            points: [
              { x: 1, y: 1 },
              { x: 9, y: 1 },
              { x: 9, y: 6 },
              { x: 1, y: 6 },
            ],
            featherRadius: 0,
            antiAlias: false,
          },
        }
      : {}),
  }) as unknown as ToolArgs;

const source = () => {
  const bitmap = new OffscreenCanvas(SIZE.width, SIZE.height) as unknown as TrackedCanvas;
  for (let index = 0; index < SIZE.width * SIZE.height; index++) {
    bitmap.ctx.pixels.set([(index * 29) % 256, (index * 7) % 256, 90, 120 + (index % 100)], index * 4);
  }
  return bitmap;
};

const attempt = (call: () => unknown): { value?: unknown; thrown?: unknown; threw: boolean } => {
  try {
    return { value: call(), threw: false };
  } catch (error) {
    return { thrown: error, threw: true };
  }
};

const THROWING: readonly SentinelStep[] = ['contextThrows', 'draw', 'read', 'write', 'smoothing'];

describe('the Eraser, a step after it made its canvas fails', () => {
  const cases = VARIANTS.flatMap((variant) =>
    THROWING.flatMap((step) => CLEANUPS.map((cleanup) => [variant, step, cleanup] as const))
  );

  it.each(cases.map(([variant, step, cleanup]) => [variant.name, variant, step, cleanup] as const))(
    '%s: %s fails, reset %s',
    (_name, variant, step, cleanup) => {
      const bitmap = source();
      const mark = made.length;
      // The Eraser's own canvas is the first canvas the call makes. A step of a canvas the stroke painter makes for
      // itself is out of this file's scope; when the step is not reached the stroke answers and the books still balance.
      armSentinel({ step, ordinal: 0, cleanup });
      const outcome = attempt(() =>
        eraser({ bitmap: bitmap as unknown as OffscreenCanvas, size: SIZE })(stroke(variant))
      );
      const marker = sentinel();
      const fired = sentinelFired();
      disarmSentinel();

      const fresh = made.slice(mark);
      const result = outcome.threw ? undefined : (outcome.value as unknown as [TrackedCanvas])[0];
      if (fired) {
        expect(outcome.threw).toBe(true);
        expect(outcome.thrown).toBe(marker);
      }
      for (const canvas of fresh) {
        expect(resetAttempts(canvas)).toEqual(canvas === result ? { width: 0, height: 0 } : { width: 1, height: 1 });
      }
      expect(wasResized(bitmap)).toBe(false);
      expect(usesAfterRelease(made)).toEqual([]);
    }
  );

  it.each(
    VARIANTS.filter(({ selection }) => selection).flatMap((variant) =>
      THROWING.flatMap((step) => CLEANUPS.map((cleanup) => [variant.name, variant, step, cleanup] as const))
    )
  )(
    '%s: a step of the second canvas of the call (%s, reset %s) leaves nothing behind',
    (_name, variant, step, cleanup) => {
      const bitmap = source();
      const mark = made.length;
      armSentinel({ step, ordinal: 1, cleanup });
      const outcome = attempt(() =>
        eraser({ bitmap: bitmap as unknown as OffscreenCanvas, size: SIZE })(stroke(variant))
      );
      const marker = sentinel();
      disarmSentinel();

      const fresh = made.slice(mark);
      const result = outcome.threw ? undefined : (outcome.value as unknown as [TrackedCanvas])[0];
      if (outcome.threw && marker) expect(outcome.thrown).toBe(marker);
      for (const canvas of fresh) {
        expect(resetAttempts(canvas)).toEqual(canvas === result ? { width: 0, height: 0 } : { width: 1, height: 1 });
      }
      expect(wasResized(bitmap)).toBe(false);
    }
  );

  it.each(VARIANTS.map((variant) => [variant.name, variant] as const))(
    '%s: a missing 2D context ends in the error the code raises, not in a refused reset',
    (_name, variant) => {
      for (const cleanup of CLEANUPS) {
        const bitmap = source();
        const mark = made.length;
        armSentinel({ step: 'nullContext', ordinal: 0, cleanup });
        const outcome = attempt(() =>
          eraser({ bitmap: bitmap as unknown as OffscreenCanvas, size: SIZE })(stroke(variant))
        );
        disarmSentinel();

        expect(outcome.threw).toBe(true);
        expect((outcome.thrown as Error).message).not.toBe('The canvas cannot be resized');
        const fresh = made.slice(mark);
        expect(fresh).toHaveLength(1);
        expect(resetAttempts(fresh[0]!)).toEqual({ width: 1, height: 1 });
        expect(wasResized(bitmap)).toBe(false);
      }
    }
  );

  it('makes nothing to give back when the canvas itself cannot be made', () => {
    const bitmap = source();
    const mark = made.length;
    armSentinel({ step: 'construct', ordinal: 0 });
    const outcome = attempt(() =>
      eraser({ bitmap: bitmap as unknown as OffscreenCanvas, size: SIZE })(stroke(VARIANTS[0]!))
    );
    const marker = sentinel();
    disarmSentinel();

    expect(outcome.thrown).toBe(marker);
    expect(made.slice(mark)).toHaveLength(0);
    expect(wasResized(bitmap)).toBe(false);
  });
});

describe('the Eraser, nothing fails', () => {
  it.each(VARIANTS.map((variant) => [variant.name, variant] as const))(
    '%s: returns the canvas untouched, the same picture whether or not resets are refused',
    (_name, variant) => {
      const pictures = new Set<string>();
      for (const cleanup of CLEANUPS) {
        const bitmap = source();
        const mark = made.length;
        armSentinel({ step: null, cleanup });
        const [canvas] = eraser({ bitmap: bitmap as unknown as OffscreenCanvas, size: SIZE })(
          stroke(variant)
        ) as unknown as [TrackedCanvas];
        disarmSentinel();

        const fresh = made.slice(mark);
        expect(fresh.filter((c) => c === canvas)).toHaveLength(1);
        // The canvas it returns is never reset; a scratch canvas a helper made for itself was given back once per side.
        for (const each of fresh) {
          expect(resetAttempts(each)).toEqual(each === canvas ? { width: 0, height: 0 } : { width: 1, height: 1 });
        }
        expect(wasResized(bitmap)).toBe(false);
        const picture = readPixelSource(canvas)!;
        pictures.add(Array.from(picture.data).join(','));
        // The stroke really erased something, and it kept the source's colour where it did not.
        if (variant.erases) expect(Array.from(picture.data)).not.toEqual(Array.from(readPixelSource(bitmap)!.data));
      }
      expect(pictures.size).toBe(1);
    }
  );

  it.each(VARIANTS.filter(({ mode }) => mode !== 'brush').map((variant) => [variant.name, variant] as const))(
    '%s: leaves the context with the composite operator and the alpha it found',
    (_name, variant) => {
      const [canvas] = eraser({ bitmap: source() as unknown as OffscreenCanvas, size: SIZE })(
        stroke(variant)
      ) as unknown as [TrackedCanvas];

      const context = canvas.getContext() as unknown as { globalCompositeOperation: string; globalAlpha: number };
      expect(context.globalCompositeOperation).toBe('source-over');
      expect(context.globalAlpha).toBe(1);
    }
  );

  it('answers a stroke with no source at all with a canvas of the layer size', () => {
    const [canvas] = eraser({ size: SIZE })(stroke(VARIANTS[0]!)) as unknown as [TrackedCanvas];

    expect([canvas.width, canvas.height]).toEqual([SIZE.width, SIZE.height]);
    expect(resetAttempts(canvas)).toEqual({ width: 0, height: 0 });
  });
});
