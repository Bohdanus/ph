import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { captureRasterBacking } from '../raster-backing.ts';
import { restoreToolRasterBacking } from '../raster-processor-backing.ts';
import type { BitmapSource } from '../general-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { findToolProcessor, type ToolProcessorDefinition } from '../../tools/toolProcessors.ts';

type CleanupMode = 'none' | 'throw' | 'ignore' | 'effective-then-throw';
type ProcessorKind = 'builtin' | 'custom-owned';
type RestoreResult = {
  scratch: TrackedCanvas;
  result?: BitmapSource;
  error?: unknown;
  backing: NonNullable<ReturnType<typeof captureRasterBacking>>;
  backingBefore: string;
};

let canvases: readonly TrackedCanvas[] = [];
let retirementTarget = -1;
let readFailureTarget = -1;
let readFailureOrdinal = -1;
let cleanupMode: CleanupMode = 'none';
let readFailures = 0;
const primary = Object.freeze({ marker: 'primary eraser backing restoration failure' });

/** Real pixel behavior, with faults limited to the one private canvas the production call creates. */
class SettlementCanvas extends TrackedCanvas {
  readonly successfulResets = { width: 0, height: 0 };

  constructor(width: number, height: number) {
    super(width, height);
    for (const axis of ['width', 'height'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(this, axis)!;
      Object.defineProperty(this, axis, {
        configurable: true,
        get: descriptor.get,
        set: (value: number) => {
          if (this.index === retirementTarget && value === 0 && cleanupMode !== 'none') {
            if (cleanupMode === 'effective-then-throw') {
              descriptor.set!(value);
              this.successfulResets[axis]++;
              throw new Error('injected reset refusal after reset');
            }
            this.record(`set-${axis}:0`);
            if (cleanupMode === 'throw') throw new Error('injected reset refusal');
            return;
          }
          descriptor.set!(value);
          if (value === 0) this.successfulResets[axis]++;
        },
      });
    }

    const ctx = this.ctx as unknown as {
      getImageData: (...args: number[]) => ImageData;
    };
    const read = ctx.getImageData.bind(ctx);
    let readOrdinal = 0;
    ctx.getImageData = (...args) => {
      const currentOrdinal = readOrdinal++;
      if (this.index === readFailureTarget && currentOrdinal === readFailureOrdinal) {
        readFailures++;
        throw primary;
      }
      return read(...args);
    };
  }
}

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  canvases = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', SettlementCanvas as unknown as typeof OffscreenCanvas);
  retirementTarget = -1;
  readFailureTarget = -1;
  readFailureOrdinal = -1;
  cleanupMode = 'none';
  readFailures = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanupMode = 'none';
  readFailureTarget = -1;
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const size = { width: 6, height: 4 };
const args = {
  toolName: 'eraser',
  mode: 'brush',
  lineWidth: 3,
  alpha: 1,
  hardness: 100,
  spacing: 25,
  color: '#000000',
  points: [
    { x: 1, y: 2 },
    { x: 5, y: 2 },
  ],
} as unknown as ToolArgs;

const surface = (width: number, height: number) => new OffscreenCanvas(width, height) as unknown as TrackedCanvas;
const asBitmap = (canvas: TrackedCanvas) => canvas as unknown as OffscreenCanvas;
const bytes = (bitmap: unknown) => Array.from(readPixelSource(bitmap)!.data).join(',');
const dimensions = (bitmap: { width: number; height: number }) => [bitmap.width, bitmap.height] as const;
const builtin = () => findToolProcessor('eraser')!;

function staged() {
  const original = surface(size.width * 2, size.height * 2);
  const logical = surface(size.width, size.height);
  for (let index = 0; index < original.ctx.pixels.length; index += 4) {
    original.ctx.pixels.set([40 + (index % 170), 90, 170, 255], index);
  }
  for (let index = 0; index < logical.ctx.pixels.length; index += 4) {
    logical.ctx.pixels.set([10 + (index % 210), 120, 35, 255], index);
  }
  const backing = captureRasterBacking(asBitmap(original), asBitmap(logical), size)!;
  const processor = builtin();
  const processed = processor.imageProcessor({ bitmap: asBitmap(logical), size })(args)[0] as unknown as TrackedCanvas;
  return { original, logical, backing, processed };
}

function customReturningOwnedInput(capture: (canvas: TrackedCanvas) => void): ToolProcessorDefinition {
  const definition = builtin();
  return {
    ...definition,
    imageProcessor: (params) => (_args) => {
      if (!('bitmap' in params) || !('getContext' in params.bitmap))
        throw new Error('custom processor needs its opaque canvas');
      capture(params.bitmap as unknown as TrackedCanvas);
      return [params.bitmap];
    },
  };
}

function runRestore(kind: ProcessorKind, failedRestore: boolean, mode: CleanupMode): RestoreResult {
  const held = staged();
  const backingBefore = bytes(held.backing.canvas);
  const nextCanvas = canvases.length;
  retirementTarget = nextCanvas;
  cleanupMode = mode;
  if (failedRestore) {
    readFailureTarget = nextCanvas;
    // Built-in coverage reads once while erasing; restoration is its second read. The custom branch performs
    // no earlier read because its processor returns the opaque input unchanged.
    readFailureOrdinal = kind === 'builtin' ? 1 : 0;
  }

  let scratch: TrackedCanvas | undefined;
  const processor =
    kind === 'builtin'
      ? builtin()
      : customReturningOwnedInput((canvas) => {
          scratch = canvas;
        });
  const release = pageView().holdHeavy('actual Eraser backing restoration');
  if (!release) throw new Error('the clean test page refused its Eraser operation');

  let result: BitmapSource | undefined;
  let error: unknown;
  try {
    result = restoreToolRasterBacking(
      held.backing,
      asBitmap(held.processed),
      { x: 0, y: 0, ...size },
      undefined,
      processor,
      args,
      size
    );
  } catch (caught) {
    error = caught;
  } finally {
    release();
  }

  scratch ??= canvases[nextCanvas];
  if (!scratch) throw new Error('the production Eraser path did not create its private coverage canvas');
  return { scratch, result, error, backing: held.backing, backingBefore };
}

type BorrowedSnapshot = { canvas: TrackedCanvas; beforeBytes: string; beforeDims: readonly [number, number] };

function observeDebtRecovery(scratch: TrackedCanvas, borrowed: readonly BorrowedSnapshot[] = []) {
  const allocationStart = canvases.length;
  const next = pageView().holdHeavy('independent producer after Eraser coverage cleanup');
  let allocationCount = 0;
  if (next) {
    const newProducer = surface(2, 2);
    allocationCount++;
    next();
    // The test-created producer is not part of the scratch under test.
    newProducer.width = 0;
    newProducer.height = 0;
  }

  const beforeRetry = {
    exactReceiptStarted: pageView().retirementStarted(scratch),
    debt: pageView().hasUnsettledMemory(),
    producerAdmitted: next !== null,
    allocationCount,
    createdCount: canvases.length - allocationStart,
  };

  cleanupMode = 'none';
  const retryStillOwed = pageView().retryUnsettledMemory();
  const afterRetry = {
    retryStillOwed,
    debt: pageView().hasUnsettledMemory(),
    dims: dimensions(scratch),
    successfulResets: (scratch as SettlementCanvas).successfulResets,
    exactReceiptStarted: pageView().retirementStarted(scratch),
    borrowedUntouched: borrowed.every(
      ({ canvas, beforeBytes, beforeDims }) =>
        zeroings(canvas) === '0w/0h' &&
        dimensions(canvas).every((dimension, index) => dimension === beforeDims[index]) &&
        bytes(canvas) === beforeBytes &&
        !pageView().retirementStarted(canvas)
    ),
  };

  // Keep the unresolved baseline safe even while this expected-red fixture is being repaired.
  if (scratch.width !== 0 || scratch.height !== 0) {
    scratch.width = 0;
    scratch.height = 0;
  }
  return { beforeRetry, afterRetry };
}

describe('Eraser coverage retirement is an exact page settlement obligation (PEWORK-2373)', () => {
  it.each([
    ['built-in coverage', 'builtin', 'success', 'none'],
    ['built-in coverage', 'builtin', 'success', 'ignore'],
    ['built-in coverage', 'builtin', 'success', 'throw'],
    ['built-in coverage', 'builtin', 'success', 'effective-then-throw'],
    ['built-in coverage', 'builtin', 'primary failure', 'none'],
    ['built-in coverage', 'builtin', 'primary failure', 'ignore'],
    ['built-in coverage', 'builtin', 'primary failure', 'throw'],
    ['built-in coverage', 'builtin', 'primary failure', 'effective-then-throw'],
    ['custom returned opaque input', 'custom-owned', 'success', 'none'],
    ['custom returned opaque input', 'custom-owned', 'success', 'ignore'],
    ['custom returned opaque input', 'custom-owned', 'success', 'throw'],
    ['custom returned opaque input', 'custom-owned', 'success', 'effective-then-throw'],
    ['custom returned opaque input', 'custom-owned', 'primary failure', 'none'],
    ['custom returned opaque input', 'custom-owned', 'primary failure', 'ignore'],
    ['custom returned opaque input', 'custom-owned', 'primary failure', 'throw'],
    ['custom returned opaque input', 'custom-owned', 'primary failure', 'effective-then-throw'],
  ] as const)('%s preserves the %s outcome with cleanup mode %s', (_label, kind, outcome, mode) => {
    const failedRestore = outcome === 'primary failure';
    const control = failedRestore ? undefined : runRestore(kind, false, 'none');
    const tested = runRestore(kind, failedRestore, mode);

    if (failedRestore) {
      expect(tested.error).toBe(primary);
      expect(readFailures).toBe(1);
      expect(tested.result).toBeUndefined();
      expect(bytes(tested.backing.canvas)).toBe(tested.backingBefore);
    } else {
      expect(tested.error).toBeUndefined();
      expect(tested.result).toBe(tested.backing.canvas);
      expect(bytes(tested.result)).toBe(bytes(control!.result));
      expect(dimensions(tested.result as { width: number; height: number })).toEqual([size.width * 2, size.height * 2]);
    }
    expect(zeroings(tested.scratch)).toBe('1w/1h');
    expect(dimensions(tested.scratch)).toEqual(
      mode === 'none' || mode === 'effective-then-throw' ? [0, 0] : [size.width, size.height]
    );
    if (mode === 'none' || mode === 'effective-then-throw') {
      expect(pageView().hasUnsettledMemory()).toBe(false);
    }
  });

  it.fails.each([
    ['built-in coverage', 'builtin', 'success', 'ignore'],
    ['built-in coverage', 'builtin', 'success', 'throw'],
    ['built-in coverage', 'builtin', 'primary failure', 'ignore'],
    ['built-in coverage', 'builtin', 'primary failure', 'throw'],
    ['custom returned opaque input', 'custom-owned', 'success', 'ignore'],
    ['custom returned opaque input', 'custom-owned', 'success', 'throw'],
    ['custom returned opaque input', 'custom-owned', 'primary failure', 'ignore'],
    ['custom returned opaque input', 'custom-owned', 'primary failure', 'throw'],
  ] as const)('%s keeps its exact page receipt after %s (%s, reset will %s)', (_label, kind, outcome, mode) => {
    const tested = runRestore(kind, outcome === 'primary failure', mode);
    const observation = observeDebtRecovery(tested.scratch);

    // The matching ordinary matrix above checks result and primary-error preservation. These expected-red
    // cases assert only the missing page receipt, admission refusal and one exact recovery retry.
    expect(observation).toEqual({
      beforeRetry: {
        exactReceiptStarted: true,
        debt: true,
        producerAdmitted: false,
        allocationCount: 0,
        createdCount: 0,
      },
      afterRetry: {
        retryStillOwed: false,
        debt: false,
        dims: [0, 0],
        successfulResets: { width: 1, height: 1 },
        exactReceiptStarted: true,
        borrowedUntouched: true,
      },
    });
  });

  it.each([
    ['success', 'none'],
    ['success', 'ignore'],
    ['success', 'throw'],
    ['success', 'effective-then-throw'],
    ['primary failure', 'none'],
    ['primary failure', 'ignore'],
    ['primary failure', 'throw'],
    ['primary failure', 'effective-then-throw'],
  ] as const)('leaves externally borrowed custom coverage untouched after %s with cleanup mode %s', (outcome, mode) => {
    const tested = runBorrowedRestore(outcome === 'primary failure', mode);

    if (outcome === 'primary failure') {
      expect(tested.error).toBe(primary);
      expect(readFailures).toBe(1);
      expect(tested.result).toBeUndefined();
      expect(bytes(tested.backing.canvas)).toBe(tested.backingBefore);
    } else {
      expect(tested.error).toBeUndefined();
      expect(tested.result).toBe(tested.backing.canvas);
      expect(bytes(tested.result)).toBe(tested.backingBefore);
    }
    expect(zeroings(tested.borrowed)).toBe('0w/0h');
    expect(dimensions(tested.borrowed)).toEqual([size.width, size.height]);
    expect(bytes(tested.borrowed)).toBe(tested.borrowedBefore);
    expect(pageView().retirementStarted(tested.borrowed)).toBe(false);
    expect(dimensions(tested.opaque)).toEqual(
      mode === 'none' || mode === 'effective-then-throw' ? [0, 0] : [size.width, size.height]
    );
    expect(zeroings(tested.opaque)).toBe('1w/1h');

    cleanupMode = 'none';
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(zeroings(tested.borrowed)).toBe('0w/0h');
    expect(dimensions(tested.borrowed)).toEqual([size.width, size.height]);
    expect(bytes(tested.borrowed)).toBe(tested.borrowedBefore);
    expect(pageView().retirementStarted(tested.borrowed)).toBe(false);
    if (tested.opaque.width !== 0 || tested.opaque.height !== 0) {
      tested.opaque.width = 0;
      tested.opaque.height = 0;
    }
  });

  it.fails.each([
    ['success', 'ignore'],
    ['success', 'throw'],
    ['primary failure', 'ignore'],
    ['primary failure', 'throw'],
  ] as const)('tracks only the private opaque input for borrowed output after %s (%s)', (outcome, mode) => {
    const tested = runBorrowedRestore(outcome === 'primary failure', mode);
    const observation = observeDebtRecovery(tested.opaque, [
      { canvas: tested.borrowed, beforeBytes: tested.borrowedBefore, beforeDims: [size.width, size.height] },
    ]);

    expect(observation).toEqual({
      beforeRetry: {
        exactReceiptStarted: true,
        debt: true,
        producerAdmitted: false,
        allocationCount: 0,
        createdCount: 0,
      },
      afterRetry: {
        retryStillOwed: false,
        debt: false,
        dims: [0, 0],
        successfulResets: { width: 1, height: 1 },
        exactReceiptStarted: true,
        borrowedUntouched: true,
      },
    });
  });
});

function runBorrowedRestore(failedRestore: boolean, mode: CleanupMode) {
  const held = staged();
  const backingBefore = bytes(held.backing.canvas);
  const borrowed = surface(size.width, size.height);
  borrowed.ctx.pixels.fill(255);
  const borrowedBefore = bytes(borrowed);
  const target = canvases.length;
  retirementTarget = target;
  cleanupMode = mode;
  if (failedRestore) {
    readFailureTarget = borrowed.index;
    readFailureOrdinal = 0;
  }
  let opaque: TrackedCanvas | undefined;
  const definition: ToolProcessorDefinition = {
    ...builtin(),
    imageProcessor: (params) => (_args) => {
      if (!('bitmap' in params) || !('getContext' in params.bitmap))
        throw new Error('custom processor needs its opaque canvas');
      opaque = params.bitmap as unknown as TrackedCanvas;
      return [asBitmap(borrowed)];
    },
  };

  const release = pageView().holdHeavy('custom Eraser backing restoration');
  if (!release) throw new Error('the clean test page refused its custom Eraser operation');
  let result: BitmapSource | undefined;
  let error: unknown;
  try {
    result = restoreToolRasterBacking(
      held.backing,
      asBitmap(held.processed),
      { x: 0, y: 0, ...size },
      undefined,
      definition,
      args,
      size
    );
  } catch (caught) {
    error = caught;
  } finally {
    release();
  }

  if (!opaque || opaque !== canvases[target])
    throw new Error('the custom processor did not receive its private opaque input');
  return {
    backing: held.backing,
    backingBefore,
    borrowed,
    borrowedBefore,
    opaque,
    result,
    error,
  };
}
