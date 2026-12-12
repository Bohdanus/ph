import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  ExportMemoryRefusal,
  estimateExportPeakBytes,
  getExportMemoryPolicy,
  reserveExportMemory,
  setExportMemoryPolicy,
  withExportMemory,
  type ExportMemoryPolicy,
} from '../export-memory-gate.ts';

const MiB = 1024 * 1024;
const policy = (budgetBytes: number, extra: Partial<ExportMemoryPolicy> = {}): ExportMemoryPolicy => ({
  ledger: new WorkspaceMemoryLedger(budgetBytes),
  canvasCopies: 2,
  encoderCopies: 1,
  ...extra,
});

afterEach(() => {
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
});

describe('estimateExportPeakBytes', () => {
  it('is width * height * 4 bytes times every document-sized copy, plus the fixed overhead', () => {
    // 1000 x 500 = 500,000 px = 2,000,000 bytes per copy; 2 canvases + 1 encoder copy = 3 copies.
    expect(estimateExportPeakBytes(1000, 500, policy(1e12))).toBe(6_000_000);
    expect(estimateExportPeakBytes(1000, 500, policy(1e12, { fixedOverheadBytes: 1234 }))).toBe(6_001_234);
    expect(estimateExportPeakBytes(1000, 500, policy(1e12, { canvasCopies: 1, encoderCopies: 0 }))).toBe(2_000_000);
  });

  it('is exact where a double would round: a width and height whose product is above 2^53 are refused, not wrapped', () => {
    expect(() => estimateExportPeakBytes(2 ** 27, 2 ** 27, policy(Number.MAX_SAFE_INTEGER))).toThrow(
      ExportMemoryRefusal
    );
  });

  it('rejects a size that is not a positive safe integer, and a policy that is not a positive count of copies', () => {
    for (const [w, h] of [
      [0, 10],
      [10, 0],
      [-1, 10],
      [1.5, 10],
      [10, Number.NaN],
      [Number.POSITIVE_INFINITY, 10],
    ] as const) {
      expect(() => estimateExportPeakBytes(w, h, policy(1e12)), `${w}x${h}`).toThrow(
        expect.objectContaining({ reason: 'invalid-size' })
      );
    }
    for (const bad of [{ canvasCopies: 0 }, { canvasCopies: 1.5 }, { encoderCopies: -1 }, { fixedOverheadBytes: -1 }]) {
      expect(() => estimateExportPeakBytes(10, 10, policy(1e12, bad)), JSON.stringify(bad)).toThrow(TypeError);
    }
  });
});

describe('reserveExportMemory', () => {
  it('a budget exactly met is allowed and takes all of it; one byte less is refused', () => {
    const exact = policy(6_000_000);
    const lease = reserveExportMemory(exact, 1000, 500);
    expect(lease.bytes).toBe(6_000_000);
    expect(exact.ledger.snapshot().availableBytes).toBe(0);
    lease.release();

    // The bytes are transient headroom, not an allocation the ledger keeps.
    const held = policy(6_000_000);
    const lease2 = reserveExportMemory(held, 1000, 500);
    expect(held.ledger.snapshot()).toMatchObject({ headroomBytes: 6_000_000, unmaterializedBytes: 0, liveBytes: 0 });
    lease2.release();

    const short = policy(5_999_999);
    expect(() => reserveExportMemory(short, 1000, 500)).toThrow(expect.objectContaining({ reason: 'over-budget' }));
  });

  it('a refusal leaves every ledger counter exactly as it was, and says how much was needed and available', () => {
    const p = policy(5_000_000);
    const before = p.ledger.snapshot();
    let refusal: unknown;
    try {
      reserveExportMemory(p, 1000, 500);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ExportMemoryRefusal);
    expect(refusal).toMatchObject({ reason: 'over-budget', needed: 6_000_000, available: 5_000_000 });
    expect(p.ledger.snapshot()).toEqual(before);
    p.ledger.assertConsistent();
  });

  it('the refusal text is for a person: sizes in MiB, no code names, and it does not promise the export would succeed otherwise', () => {
    const p = policy(100 * MiB);
    const error = (() => {
      try {
        return reserveExportMemory(p, 12_000, 8_000);
      } catch (e) {
        return e as ExportMemoryRefusal;
      }
    })() as ExportMemoryRefusal;
    expect(error.message).toMatch(/12000 x 8000/);
    expect(error.message).toMatch(/MiB/);
    expect(error.message).toMatch(/estimate/i);
    expect(error.message).toMatch(/real need can be higher/);
    expect(error.message).not.toMatch(/LedgerError|over-budget|undefined|NaN/);
  });

  it('release gives everything back, and is safe to call twice', () => {
    const p = policy(10 * MiB);
    const lease = reserveExportMemory(p, 1000, 500);
    expect(p.ledger.snapshot().availableBytes).toBe(10 * MiB - 6_000_000);
    lease.release();
    lease.release();
    expect(p.ledger.snapshot()).toMatchObject({ availableBytes: 10 * MiB, openReservations: 0 });
    p.ledger.assertConsistent();
  });

  it('two exports share one ledger: the second is refused while the first is held, and granted after it is released', () => {
    const p = policy(10_000_000); // room for one 6,000,000-byte export, not two
    const first = reserveExportMemory(p, 1000, 500);
    expect(() => reserveExportMemory(p, 1000, 500)).toThrow(expect.objectContaining({ reason: 'over-budget' }));
    expect(p.ledger.snapshot().openReservations).toBe(1);
    first.release();
    const second = reserveExportMemory(p, 1000, 500);
    second.release();
    p.ledger.assertConsistent();
  });

  it('a browser canvas dimension or area limit is its own refusal, decided before the memory budget', () => {
    const p = policy(1e12, { maxCanvasDimension: 16_384, maxCanvasPixels: 100_000_000 });
    expect(() => reserveExportMemory(p, 16_385, 10)).toThrow(expect.objectContaining({ reason: 'canvas-dimension' }));
    expect(() => reserveExportMemory(p, 10, 16_385)).toThrow(expect.objectContaining({ reason: 'canvas-dimension' }));
    expect(() => reserveExportMemory(p, 12_000, 9_000)).toThrow(expect.objectContaining({ reason: 'canvas-area' }));
    reserveExportMemory(p, 16_384, 6_103).release(); // 99,991,552 px, at the limits and under both
    // The area limit is inclusive: exactly maxCanvasPixels is allowed, one pixel more is not.
    const area = policy(1e12, { maxCanvasPixels: 100 });
    reserveExportMemory(area, 10, 10).release();
    expect(() => reserveExportMemory(area, 101, 1)).toThrow(expect.objectContaining({ reason: 'canvas-area' }));
    // Memory is not even consulted for an oversized canvas: the ledger is untouched.
    expect(p.ledger.snapshot().openReservations).toBe(0);
    // And with a tiny budget the dimension reason still wins.
    const tiny = policy(1, { maxCanvasDimension: 100 });
    expect(() => reserveExportMemory(tiny, 101, 1)).toThrow(expect.objectContaining({ reason: 'canvas-dimension' }));
  });
});

describe('review additions', () => {
  it('a canvas limit is judged before any byte arithmetic, so a huge canvas gets the typed limit refusal, not "overflow"', () => {
    const huge = 2 ** 27; // huge * huge is above 2^53
    expect(() => reserveExportMemory(policy(1e12, { maxCanvasDimension: 2 ** 26 }), huge, huge)).toThrow(
      expect.objectContaining({ reason: 'canvas-dimension' })
    );
    expect(() => reserveExportMemory(policy(1e12, { maxCanvasPixels: 268_435_456 }), huge, huge)).toThrow(
      expect.objectContaining({ reason: 'canvas-area' })
    );
    expect(() => reserveExportMemory(policy(1e12), huge, huge)).toThrow(
      expect.objectContaining({ reason: 'overflow' })
    );
  });

  it('the area limit still refuses a product above 2^53, where the double product is inexact', () => {
    const w = 94_906_267; // w * w = 9,007,199,326,062,689, above 2^53 and not representable as a double
    expect(() => reserveExportMemory(policy(1e12, { maxCanvasPixels: Number.MAX_SAFE_INTEGER }), w, w)).toThrow(
      expect.objectContaining({ reason: 'canvas-area' })
    );
  });

  it('the fixed overhead is part of the overflow check: a peak that only just fits a safe integer, plus overhead, is refused', () => {
    const p = policy(Number.MAX_SAFE_INTEGER, { canvasCopies: 1, encoderCopies: 0, fixedOverheadBytes: 2 ** 52 });
    // 2^25 x 2^25 x 4 = 2^52 bytes; 2^52 + 2^52 = 2^53 is not a safe integer.
    expect(() => estimateExportPeakBytes(2 ** 25, 2 ** 25, p)).toThrow(expect.objectContaining({ reason: 'overflow' }));
  });

  it('a ledger refusal that is not over-budget keeps a truthful reason', () => {
    const stub = {
      tryReserve: () => ({ ok: false, code: 'invalid-size', message: 'x' }),
    } as unknown as WorkspaceMemoryLedger;
    expect(() => reserveExportMemory({ ledger: stub, canvasCopies: 1, encoderCopies: 0 }, 10, 10)).toThrow(
      expect.objectContaining({ reason: 'invalid-size' })
    );
  });

  it('two exports started together against room for one: exactly one runs, the other is refused, nothing leaks', async () => {
    const p = policy(10_000_000);
    const ran: string[] = [];
    const work = (name: string) => async () => {
      await Promise.resolve();
      ran.push(name);
    };
    const results = await Promise.allSettled([
      withExportMemory(p, { width: 1000, height: 500 }, work('a')),
      withExportMemory(p, { width: 1000, height: 500 }, work('b')),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(ran).toHaveLength(1);
    expect(p.ledger.snapshot().openReservations).toBe(0);
    p.ledger.assertConsistent();
  });

  it('setting an invalid policy keeps the previous valid one', () => {
    const good = policy(10 * MiB);
    setExportMemoryPolicy(good);
    expect(() => setExportMemoryPolicy({ ...good, encoderCopies: -1 })).toThrow(TypeError);
    expect(getExportMemoryPolicy()).toBe(good);
  });
});

describe('withExportMemory', () => {
  it('with no policy it just runs the work: the gate is disabled by default', async () => {
    expect(getExportMemoryPolicy()).toBeNull();
    const run = vi.fn(async () => 'saved');
    await expect(withExportMemory(getExportMemoryPolicy(), { width: 99_999, height: 99_999 }, run)).resolves.toBe(
      'saved'
    );
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('an over-budget export is refused before the work starts: no canvas is constructed anywhere', async () => {
    const createElement = vi.spyOn(document, 'createElement');
    const Offscreen = vi.fn();
    vi.stubGlobal('OffscreenCanvas', Offscreen);
    try {
      const p = policy(1 * MiB);
      const run = vi.fn(async () => {
        document.createElement('canvas');
        new OffscreenCanvas(1, 1);
      });
      await expect(withExportMemory(p, { width: 4000, height: 3000 }, run)).rejects.toBeInstanceOf(ExportMemoryRefusal);
      expect(run).not.toHaveBeenCalled();
      expect(createElement).not.toHaveBeenCalled();
      expect(Offscreen).not.toHaveBeenCalled();
      p.ledger.assertConsistent();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('holds the reservation while the work runs and releases it on success, on a thrown error and on a rejection', async () => {
    const p = policy(10_000_000);
    const held: number[] = [];
    const size = { width: 1000, height: 500 };
    await withExportMemory(p, size, async () => {
      held.push(p.ledger.snapshot().openReservations);
    });
    await expect(
      withExportMemory(p, size, async () => {
        held.push(p.ledger.snapshot().openReservations);
        throw new Error('encode failed');
      })
    ).rejects.toThrow('encode failed');
    await expect(
      withExportMemory(p, size, () => {
        held.push(p.ledger.snapshot().openReservations);
        return Promise.reject(new Error('toBlob rejected'));
      })
    ).rejects.toThrow('toBlob rejected');
    await expect(
      withExportMemory(p, size, () => {
        held.push(p.ledger.snapshot().openReservations);
        throw new Error('sync throw');
      })
    ).rejects.toThrow('sync throw');
    expect(held).toEqual([1, 1, 1, 1]);
    expect(p.ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: 10_000_000 });
    p.ledger.assertConsistent();
  });

  it('a second export started while the first is still encoding is refused, not allowed to double the peak', async () => {
    const p = policy(10_000_000);
    const size = { width: 1000, height: 500 };
    let inner: Promise<unknown> | undefined;
    await withExportMemory(p, size, async () => {
      inner = withExportMemory(p, size, async () => 'second');
      await expect(inner).rejects.toBeInstanceOf(ExportMemoryRefusal);
    });
    expect(p.ledger.snapshot().openReservations).toBe(0);
  });
});

describe('the policy holder', () => {
  it('starts empty, stores a validated policy and can be cleared', () => {
    expect(getExportMemoryPolicy()).toBeNull();
    const p = policy(10 * MiB);
    setExportMemoryPolicy(p);
    expect(getExportMemoryPolicy()).toBe(p);
    setExportMemoryPolicy(null);
    expect(getExportMemoryPolicy()).toBeNull();
    expect(() => setExportMemoryPolicy({ ...p, canvasCopies: 0 })).toThrow(TypeError);
    expect(getExportMemoryPolicy()).toBeNull();
  });
});
