import { afterEach, describe, expect, it, vi } from 'vitest';
import { allocateOwnedRasterScratch, borrowOwnedScratch, createOwnedRasterScratch } from '../owned-raster-scratch.ts';
import { admitAppendCopy } from '../append-admission.ts';
import { createOpenPhysicalScope, openPhysicalScope, pageView, type HeavyRelease } from '../open-physical-scope.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

function fixture(gated: boolean, limit = 96) {
  const ledger = new WorkspaceMemoryLedger(limit);
  setExportMemoryPolicy(gated ? { ledger, canvasCopies: 1, encoderCopies: 0, qualified: true } : null);
  stubPixelOffscreenCanvas();
  return { ledger, scope: openPhysicalScope() };
}
const bytes = 48;
const output = () => ({ width: 4, height: 3, close: vi.fn() }) as unknown as ImageBitmap;
afterEach(() => {
  expect(pageView().retryUnsettledMemory()).toBe(false);
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
});

describe.each([true, false])('exact asynchronous scratch custody, ledger=%s', (gated) => {
  it('refuses forged/cross-scope/expired capabilities before construction', () => {
    const { ledger, scope } = fixture(gated);
    const old = scope.holdHeavy('old')!;
    old();
    const wrong = createOpenPhysicalScope().holdHeavy('wrong')!;
    const draw = vi.fn();
    const Real = globalThis.OffscreenCanvas;
    const construct = vi.fn();
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Real {
        constructor(w: number, h: number) {
          construct();
          super(w, h);
        }
      }
    );
    try {
      for (const owner of [undefined, () => {}, wrong, old]) {
        expect(() => createOwnedRasterScratch(owner as HeavyRelease, 4, 3, [], draw)).toThrow('authority');
      }
      expect(construct).not.toHaveBeenCalled();
      expect(draw).not.toHaveBeenCalled();
      expect(ledger.snapshot().openReservations).toBe(0);
    } finally {
      wrong();
    }
  });

  it('registers a child before sizing can fail and keeps the exact receipt retryable', () => {
    const { scope } = fixture(gated);
    vi.stubGlobal('OffscreenCanvas', undefined);
    const owner = scope.holdHeavy('copy')!;
    let width = 0;
    let height = 0;
    let failSize = true;
    let failReset = true;
    const sizingFailure = new Error('scratch sizing failed');
    const canvas = {
      get width() {
        return width;
      },
      set width(value: number) {
        if (value > 0 && failSize) {
          failSize = false;
          width = value;
          throw sizingFailure;
        }
        if (value === 0 && failReset) throw new Error('scratch reset failed');
        width = value;
      },
      get height() {
        return height;
      },
      set height(value: number) {
        if (value === 0 && failReset) throw new Error('scratch reset failed');
        height = value;
      },
      getContext: () => null,
    } as unknown as HTMLCanvasElement;
    const createElement = vi.spyOn(document, 'createElement').mockReturnValue(canvas);
    let registered: Readonly<{ release(): void; readonly settled: boolean }> | undefined;
    try {
      expect(() =>
        allocateOwnedRasterScratch(owner, 4, 3, {
          reserve: false,
          onBound: (resource) => {
            registered = resource;
          },
        })
      ).toThrow(sizingFailure);
      expect(registered).toBeDefined();
      expect(registered!.settled).toBe(false);
      expect(pageView().retryUnsettledMemory()).toBe(true);

      failReset = false;
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect(registered!.settled).toBe(true);
    } finally {
      createElement.mockRestore();
      owner();
    }
  });

  it('counts exact clone and immutable result once and delays reset until the actual native borrower settles', () => {
    const { ledger, scope } = fixture(gated);
    const owner = scope.holdHeavy('paste')!;
    const scratch = createOwnedRasterScratch(owner, 4, 3, [], () => {});
    const foreign = createOpenPhysicalScope().holdHeavy('other')!;
    expect(borrowOwnedScratch(scratch.canvas, foreign)).toBeNull();
    foreign();
    const a = admitAppendCopy(scratch.canvas, owner);
    if (!a.ok) throw new Error('an exact two-surface fit must admit');
    const bitmap = output();
    let releaseResult: (() => void) | undefined;
    try {
      a.charge.start();
      expect(ledger.snapshot().liveBytes).toBe(gated ? bytes : 0);
      expect(ledger.snapshot().unmaterializedBytes).toBe(gated ? bytes : 0);
      expect(ledger.snapshot().headroomBytes).toBe(0);
      scratch.release(); // even a premature originating caller cannot reset an in-use source
      expect([scratch.canvas.width, scratch.canvas.height]).toEqual([4, 3]);
      expect(borrowOwnedScratch(scratch.canvas, owner)).toBeNull();
      releaseResult = a.charge.keep(bitmap);
      expect(releaseResult).toBeDefined();
      expect([scratch.canvas.width, scratch.canvas.height]).toEqual([0, 0]);
      a.charge.transfer();
      expect(admitAppendCopy(scratch.canvas, owner).ok).toBe(false);
      owner();
      expect(scope.heavyHeld()).toBe(false);
      expect(ledger.snapshot().liveBytes).toBe(gated ? bytes : 0);
    } finally {
      a.charge.abandon();
      releaseResult?.();
      scratch.release();
      owner();
    }
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('receives and retires a genuine late result on revoked factory authority, but never touches a borrowed alias', () => {
    const { ledger, scope } = fixture(gated);
    const Real = globalThis.OffscreenCanvas;
    const owner = scope.holdHeavy('paste')!;
    let made: OffscreenCanvas | undefined;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Real {
        constructor(w: number, h: number) {
          super(w, h);
          made = this;
          owner();
        }
      }
    );
    const draw = vi.fn();
    expect(() => createOwnedRasterScratch(owner, 4, 3, [], draw)).toThrow('authority');
    expect(draw).not.toHaveBeenCalled();
    expect([made!.width, made!.height]).toEqual([0, 0]);
    const second = scope.holdHeavy('retry')!;
    const borrowed = new Real(4, 3);
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Real {
        constructor(w: number, h: number) {
          super(w, h);
          return borrowed;
        }
      }
    );
    try {
      expect(() => createOwnedRasterScratch(second, 4, 3, [borrowed], draw)).toThrow('aliases');
      expect([borrowed.width, borrowed.height]).toEqual([4, 3]);
      expect(draw).not.toHaveBeenCalled();
      expect(ledger.snapshot().liveBytes).toBe(0);
      expect(ledger.snapshot().openReservations).toBe(0);
    } finally {
      second();
    }
  });
});
