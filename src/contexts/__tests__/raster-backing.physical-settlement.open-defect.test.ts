import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ownedBitmapFrom } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { createOpenDecodeLane } from '../open-decode-lane.ts';
import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { captureRasterBacking, restoreRasterBacking } from '../raster-backing.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

/**
 * PEWORK-2185: `raster-backing.ts` resets its private reader, capture copy and grown restore surface best-effort. When
 * one does not take the reset, nothing records that it is still allocated and the next producer starts over it. The
 * `it.fails` cases state what should happen; the ordinary cases hold both before and after a fix.
 */
type CleanupFault = 'throw' | 'ignore' | 'none';
type Method = 'getImageData' | 'drawImage' | 'putImageData';
let made: readonly TrackedCanvas[];
let target = -1;
let cleanupFault: CleanupFault = 'none';
let failingMethod: Method | null = null;
let failureTarget = -1;
let methodCalls = 0;
const primary = Object.freeze({ marker: 'primary raster operation failed' });

/** A native port double: real pixel operations, with failures restricted to one private surface. */
class FaultCanvas extends TrackedCanvas {
  readonly successfulResets = { width: 0, height: 0 };

  constructor(width: number, height: number) {
    super(width, height);
    for (const axis of ['width', 'height'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(this, axis)!;
      Object.defineProperty(this, axis, {
        configurable: true,
        get: descriptor.get,
        set: (value: number) => {
          if (this.index === target && value === 0 && cleanupFault !== 'none') {
            this.record(`set-${axis}:0`);
            if (cleanupFault === 'throw') throw new Error('injected reset refusal');
            return;
          }
          descriptor.set!(value);
          if (value === 0) this.successfulResets[axis]++;
        },
      });
    }
    for (const method of ['getImageData', 'drawImage', 'putImageData'] as const) {
      const ctx = this.ctx as unknown as Record<Method, (...args: unknown[]) => unknown>;
      const original = ctx[method].bind(ctx);
      ctx[method] = (...args: unknown[]) => {
        if (this.index === failureTarget && failingMethod === method) {
          methodCalls++;
          throw primary;
        }
        return original(...args);
      };
    }
  }
}

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  made = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', FaultCanvas as unknown as typeof OffscreenCanvas);
  target = failureTarget = -1;
  cleanupFault = 'none';
  failingMethod = null;
  methodCalls = 0;
});
afterEach(() => {
  cleanupFault = 'none';
  failingMethod = null;
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
});

const size = { width: 4, height: 4 };
const surface = (width: number, height: number) => new OffscreenCanvas(width, height) as unknown as TrackedCanvas;
const asCanvas = (canvas: TrackedCanvas) => canvas as unknown as OffscreenCanvas;
const logicalBitmap = () =>
  ownedBitmapFrom({ width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4) } as ImageData);

/** Demand a real Open lane; a denied admission must not invoke its decoder. */
async function openStarts() {
  const decode = vi.fn(async () => ({ fileName: 'next.png' }) as ImageUploadResponse);
  const lane = createOpenDecodeLane(decode, { dropped() {}, busy() {}, started() {}, idle() {} }, openPhysicalScope());
  lane.mount();
  try {
    const result = await lane.enter(new File([], 'next.png'), () => true);
    result?.release('refused');
    return decode.mock.calls.length;
  } finally {
    lane.unmount();
  }
}

/** Failed reset debt must block both producer families and retry only its exact scratch. */
async function expectDebtAndRecovery(scratch: TrackedCanvas, borrowed: readonly TrackedCanvas[]) {
  const count = made.length;
  expect([scratch.width, scratch.height]).not.toEqual([0, 0]);
  const owed = pageView().hasUnsettledMemory();
  const next = pageView().holdHeavy('independent test producer');
  next?.();
  const decodeStarts = await openStarts();
  expect({ owed, refusedHeavy: next === null, decodeStarts }).toEqual({
    owed: true,
    refusedHeavy: true,
    decodeStarts: 0,
  });
  expect(made.length).toBe(count);
  expect(borrowed.map(zeroings)).toEqual(borrowed.map(() => '0w/0h'));

  cleanupFault = 'none';
  const retry = pageView().holdHeavy('fresh producer after settlement');
  expect(retry).not.toBeNull();
  retry?.();
  expect([scratch.width, scratch.height]).toEqual([0, 0]);
  expect((scratch as FaultCanvas).successfulResets).toEqual({ width: 1, height: 1 });
  expect(pageView().hasUnsettledMemory()).toBe(false);
  expect(borrowed.map(zeroings)).toEqual(borrowed.map(() => '0w/0h'));
  expect(await openStarts()).toBe(1);
}

function runOwned<T>(callback: () => T) {
  const release = pageView().holdHeavy('backing operation');
  expect(release).not.toBeNull();
  try {
    return callback();
  } finally {
    release?.();
  }
}

describe('private backing retirement remains owed when reset is refused (PEWORK-2185)', () => {
  it.each(['throw', 'ignore'] as const)('uses the real page debt and retry path when a reset will %s', async (mode) => {
    const borrowed = surface(4, 4);
    const scratch = surface(8, 8);
    target = scratch.index;
    cleanupFault = mode;
    const retire = () => {
      try {
        scratch.width = 0;
      } catch {
        /* Retry the other axis. */
      }
      try {
        scratch.height = 0;
      } catch {
        /* Keep the same receipt. */
      }
      return scratch.width === 0 && scratch.height === 0;
    };
    expect(runOwned(() => pageView().retire(scratch, retire))).toBe(false);
    await expectDebtAndRecovery(scratch, [borrowed]);
  });

  it('retires a healthy bitmap reader without touching the original backing', () => {
    const original = surface(8, 8);
    const result = runOwned(() => captureRasterBacking(asCanvas(original), logicalBitmap(), size));
    const [copy, reader] = made.slice(1);
    expect(result?.canvas).toBe(asCanvas(copy!));
    expect(zeroings(reader!)).toBe('1w/1h');
    expect([reader!.width, reader!.height]).toEqual([0, 0]);
    expect(zeroings(original)).toBe('0w/0h');
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it.fails.each(['throw', 'ignore'] as const)(
    'does not return a capture after its private bitmap reader cannot reset (%s)',
    async (mode) => {
      const original = surface(8, 8);
      target = made.length + 1; // copy first, then the private reader
      cleanupFault = mode;
      let answer: ReturnType<typeof captureRasterBacking>;
      try {
        answer = runOwned(() => captureRasterBacking(asCanvas(original), logicalBitmap(), size));
      } catch {
        answer = undefined;
      }
      const [copy, reader] = made.slice(1);
      expect(reader?.constructedAs).toEqual([4, 4]);
      expect(zeroings(reader!)).toBe('1w/1h');
      expect(zeroings(original)).toBe('0w/0h');
      await expectDebtAndRecovery(reader!, [original]);
      expect(answer).toBeUndefined();
      expect([copy!.width, copy!.height]).toEqual([0, 0]);
    }
  );

  it.fails.each(['throw', 'ignore'] as const)(
    'retains the failed private reader and preserves the primary read error (%s)',
    async (mode) => {
      const original = surface(8, 8);
      target = made.length + 1;
      cleanupFault = mode;
      failureTarget = target;
      failingMethod = 'getImageData';
      let caught: unknown;
      try {
        runOwned(() => captureRasterBacking(asCanvas(original), logicalBitmap(), size));
      } catch (error) {
        caught = error;
      }
      const [copy, reader] = made.slice(1);
      expect(caught).toBe(primary);
      expect(methodCalls).toBe(1);
      expect(zeroings(copy!)).toBe('1w/1h');
      expect(zeroings(reader!)).toBe('1w/1h');
      await expectDebtAndRecovery(reader!, [original]);
    }
  );

  it.fails.each(['throw', 'ignore'] as const)(
    'retains a failed private capture copy while preserving its read error (%s)',
    async (mode) => {
      const original = surface(8, 8);
      const logical = surface(4, 4);
      logical.ctx.getImageData = () => {
        throw primary;
      };
      target = made.length;
      cleanupFault = mode;
      let caught: unknown;
      try {
        runOwned(() => captureRasterBacking(asCanvas(original), asCanvas(logical), size));
      } catch (error) {
        caught = error;
      }
      const copy = made[target]!;
      expect(caught).toBe(primary);
      expect(copy.constructedAs).toEqual([8, 8]);
      expect(zeroings(copy)).toBe('1w/1h');
      await expectDebtAndRecovery(copy, [original, logical]);
    }
  );

  it('never retires the caller-owned original when capture fails', () => {
    const original = surface(8, 8);
    const logical = surface(4, 4);
    logical.ctx.getImageData = () => {
      throw primary;
    };
    expect(() =>
      runOwned(() => captureRasterBacking(asCanvas(original), asCanvas(logical), size, undefined, true))
    ).toThrow();
    expect(made).toHaveLength(2);
    expect([zeroings(original), zeroings(logical)]).toEqual(['0w/0h', '0w/0h']);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it.each(['drawImage', 'getImageData', 'putImageData'] as const)(
    'retires a healthy grown surface on restore %s failure',
    (method) => {
      const original = surface(8, 8);
      const logical = surface(4, 4);
      const processed = surface(6, 4);
      processed.ctx.pixels.fill(255);
      let caught: unknown;
      try {
        runOwned(() => {
          const backing = captureRasterBacking(asCanvas(original), asCanvas(logical), size)!;
          target = failureTarget = made.length;
          failingMethod = method;
          restoreRasterBacking(backing, asCanvas(processed), { x: 0, y: 0, ...size }, { x: -1 });
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(primary);
      expect(methodCalls).toBe(1);
      expect(zeroings(made[target]!)).toBe('1w/1h');
      expect(pageView().hasUnsettledMemory()).toBe(false);
    }
  );

  it.fails.each([
    ['drawImage', 'throw'],
    ['drawImage', 'ignore'],
    ['getImageData', 'throw'],
    ['getImageData', 'ignore'],
    ['putImageData', 'throw'],
    ['putImageData', 'ignore'],
  ] as const)('keeps a failed grown restore surface owed after %s fails and reset will %s', async (method, mode) => {
    const original = surface(8, 8);
    const logical = surface(4, 4);
    const processed = surface(6, 4);
    processed.ctx.pixels.fill(255);
    let backing!: NonNullable<ReturnType<typeof captureRasterBacking>>;
    let caught: unknown;
    try {
      runOwned(() => {
        backing = captureRasterBacking(asCanvas(original), asCanvas(logical), size)!;
        target = failureTarget = made.length;
        failingMethod = method;
        cleanupFault = mode;
        restoreRasterBacking(backing, asCanvas(processed), { x: 0, y: 0, ...size }, { x: -1 });
      });
    } catch (error) {
      caught = error;
    }
    const grown = made[target]!;
    expect(caught).toBe(primary);
    expect(methodCalls).toBe(1);
    expect(grown.constructedAs).toEqual([12, 8]);
    expect(zeroings(grown)).toBe('1w/1h');
    await expectDebtAndRecovery(grown, [original, logical, backing.canvas as unknown as TrackedCanvas, processed]);
  });
});
