import { afterEach, describe, expect, it, vi } from 'vitest';

import { IMAGE_FORMATS } from '../../constants/imageFormats.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  ExportMemoryRefusal,
  estimateExportPeakBytes,
  exportMemoryCoverage,
  isExportMemoryGateActive,
  isFormatGated,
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
  qualified: true,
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
  it('reports a ledger out of holder entries as memory in use, not as a size it cannot compute', () => {
    const full = policy(1e12);
    for (let i = 0; i < 8192; i += 1) full.ledger.adopt({}, 0);
    expect(() => reserveExportMemory(full, 10, 10)).toThrow(
      expect.objectContaining({ reason: 'over-budget', message: expect.stringContaining('held in memory') })
    );
  });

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
    expect(getExportMemoryPolicy()).toEqual(good);
    expect(getExportMemoryPolicy()?.ledger).toBe(good.ledger);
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
    expect(getExportMemoryPolicy()).toEqual(p);
    expect(getExportMemoryPolicy()?.ledger).toBe(p.ledger);
    setExportMemoryPolicy(null);
    expect(getExportMemoryPolicy()).toBeNull();
    expect(() => setExportMemoryPolicy({ ...p, canvasCopies: 0 })).toThrow(TypeError);
    expect(getExportMemoryPolicy()).toBeNull();
  });
});

describe('PEDEC-27 admission profile', () => {
  it('only a qualified policy is active', () => {
    expect(isExportMemoryGateActive(null)).toBe(false);
    expect(isExportMemoryGateActive(policy(1e9, { qualified: false }))).toBe(false);
    expect(isExportMemoryGateActive(policy(1e9))).toBe(true);
  });

  it('prices each format from its own measured copies and the compositor only for durable exports', () => {
    const p = policy(1e12, {
      formats: {
        'image/png': { canvasCopies: 2, encoderCopies: 1 },
        'image/jpeg': { canvasCopies: 1, encoderCopies: 0 },
      },
      compositorCopies: 2,
    });
    expect(estimateExportPeakBytes(1000, 500, p, { format: 'image/png' })).toBe(6_000_000);
    expect(estimateExportPeakBytes(1000, 500, p, { format: 'image/jpeg' })).toBe(2_000_000);
    expect(estimateExportPeakBytes(1000, 500, p, { format: 'image/jpeg', durable: true })).toBe(6_000_000);
  });

  it('gates only the formats the table names; PSD can never be listed, and coverage says what is not gated', () => {
    const p = policy(1e9, { formats: { 'image/png': { canvasCopies: 2, encoderCopies: 1 } } });
    expect(isFormatGated(p, 'image/png')).toBe(true);
    expect(isFormatGated(p, 'image/webp')).toBe(false);
    expect(isFormatGated(p, 'psd')).toBe(false);
    expect(isFormatGated(policy(1e9), 'image/webp')).toBe(true);
    expect(() =>
      reserveExportMemory(policy(1e9, { formats: { psd: { canvasCopies: 1, encoderCopies: 0 } } }), 10, 10)
    ).toThrow(TypeError);
    expect(exportMemoryCoverage(p)).toEqual({
      active: true,
      gated: ['image/png'],
      ungated: [...IMAGE_FORMATS.map((f) => f.value).filter((v) => v !== 'image/png'), 'psd'],
    });
    expect(exportMemoryCoverage(policy(1e9)).ungated).toEqual(['psd']);
    expect(exportMemoryCoverage(null)).toEqual({ active: false, gated: [], ungated: [] });
  });

  it('a format the table omits runs ungated through withExportMemory', async () => {
    const p = policy(10, { formats: { 'image/png': { canvasCopies: 2, encoderCopies: 1 } } });
    await expect(
      withExportMemory(p, { width: 5000, height: 5000 }, () => 'ran', { format: 'image/webp' })
    ).resolves.toBe('ran');
    await expect(
      withExportMemory(p, { width: 5000, height: 5000 }, () => 'ran', { format: 'image/png' })
    ).rejects.toBeInstanceOf(ExportMemoryRefusal);
  });

  it('ensure grows the lease by the difference only, and a refused growth leaves what it held', () => {
    const p = policy(10_000_000);
    const lease = reserveExportMemory(p, 1000, 500); // 6,000,000
    lease.ensure(1000, 500); // no growth
    expect(lease.bytes).toBe(6_000_000);
    lease.ensure(1200, 500); // 7,200,000
    expect(lease.bytes).toBe(7_200_000);
    expect(p.ledger.snapshot().availableBytes).toBe(10_000_000 - 7_200_000);
    expect(() => lease.ensure(3000, 500)).toThrow(ExportMemoryRefusal);
    expect(lease.bytes).toBe(7_200_000);
    expect(p.ledger.snapshot().availableBytes).toBe(10_000_000 - 7_200_000);
    lease.release();
    expect(p.ledger.snapshot()).toMatchObject({ availableBytes: 10_000_000, openReservations: 0 });
    p.ledger.assertConsistent();
  });

  it('a cancelled export keeps its bytes until it is released (the encode may still be running)', () => {
    const p = policy(7_000_000);
    const lease = reserveExportMemory(p, 1000, 500);
    lease.cancel();
    expect(p.ledger.snapshot().availableBytes).toBe(1_000_000);
    expect(() => reserveExportMemory(p, 1000, 500)).toThrow(ExportMemoryRefusal);
    lease.release();
    lease.release();
    expect(p.ledger.snapshot()).toMatchObject({ availableBytes: 7_000_000, openReservations: 0 });
    expect(() => lease.ensure(10, 10)).toThrow(/already released/);
  });

  it('cancel marks every reservation the lease holds as cancelled, once, and release then drains them', () => {
    const p = policy(20_000_000);
    const lease = reserveExportMemory(p, 1000, 500); // 6,000,000
    lease.ensure(1200, 500); // grows to 7,200,000 in a second reservation
    expect(p.ledger.snapshot()).toMatchObject({ cancelledBytes: 0, openReservations: 2 });
    lease.cancel();
    lease.cancel(); // a second cancel does not count the bytes again
    expect(p.ledger.snapshot()).toMatchObject({
      cancelledBytes: 7_200_000,
      unmaterializedBytes: 0,
      headroomBytes: 7_200_000,
      openReservations: 2,
    });
    expect(lease.bytes).toBe(7_200_000);
    lease.release();
    expect(lease.bytes).toBe(0);
    expect(p.ledger.snapshot()).toMatchObject({ cancelledBytes: 0, headroomBytes: 0, openReservations: 0 });
    p.ledger.assertConsistent();
  });

  it('cancel after release is a no-op: nothing is cancelled and nothing throws', () => {
    const p = policy(20_000_000);
    const lease = reserveExportMemory(p, 1000, 500);
    lease.release();
    expect(lease.bytes).toBe(0);
    expect(() => lease.cancel()).not.toThrow();
    expect(p.ledger.snapshot()).toMatchObject({ cancelledBytes: 0, openReservations: 0, availableBytes: 20_000_000 });
  });

  it('reports the remaining reservation when release stops after a partial settlement', () => {
    const p = policy(20_000_000);
    const reserve = vi.spyOn(p.ledger, 'tryReserve');
    const lease = reserveExportMemory(p, 1000, 500);
    lease.ensure(1200, 500);
    const second = reserve.mock.results[1]?.value;
    if (!second?.ok) throw new Error('expected a second reservation');
    const fail = vi.spyOn(second.reservation, 'fail').mockImplementationOnce(() => {
      throw new Error('injected settlement failure');
    });
    expect(() => lease.release()).toThrow('injected settlement failure');
    expect(lease.bytes).toBe(1_200_000);
    expect(p.ledger.snapshot()).toMatchObject({ availableBytes: 18_800_000, openReservations: 1 });
    expect(() => lease.ensure(1000, 500)).toThrow(/released/);
    fail.mockRestore();
    lease.release();
    expect(lease.bytes).toBe(0);
    expect(p.ledger.snapshot()).toMatchObject({ availableBytes: 20_000_000, openReservations: 0 });
    p.ledger.assertConsistent();
  });

  it('retries cancellation after a partial failure and drains both reservations', () => {
    const p = policy(20_000_000);
    const reserve = vi.spyOn(p.ledger, 'tryReserve');
    const lease = reserveExportMemory(p, 1000, 500);
    lease.ensure(1200, 500);
    const second = reserve.mock.results[1]?.value;
    if (!second?.ok) throw new Error('expected a second reservation');
    const cancel = vi.spyOn(second.reservation, 'cancel').mockImplementationOnce(() => {
      throw new Error('injected cancellation failure');
    });
    expect(() => lease.cancel()).toThrow('injected cancellation failure');
    expect(() => lease.ensure(1000, 500)).toThrow(/cancelled/);
    expect(lease.bytes).toBe(7_200_000);
    expect(p.ledger.snapshot()).toMatchObject({ cancelledBytes: 6_000_000, openReservations: 2 });
    cancel.mockRestore();
    lease.cancel();
    expect(p.ledger.snapshot()).toMatchObject({ cancelledBytes: 7_200_000, openReservations: 2 });
    lease.release();
    expect(lease.bytes).toBe(0);
    expect(p.ledger.snapshot()).toMatchObject({ availableBytes: 20_000_000, openReservations: 0 });
    p.ledger.assertConsistent();
  });

  it('settles later reservations when an earlier drain fails and retries the remaining drain', () => {
    const p = policy(20_000_000);
    const reserve = vi.spyOn(p.ledger, 'tryReserve');
    const lease = reserveExportMemory(p, 1000, 500);
    lease.ensure(1200, 500);
    const first = reserve.mock.results[0]?.value;
    if (!first?.ok) throw new Error('expected a first reservation');
    lease.cancel();
    const drain = vi.spyOn(first.reservation, 'drain').mockImplementationOnce(() => {
      throw new Error('injected drain failure');
    });
    expect(() => lease.release()).toThrow('injected drain failure');
    expect(lease.bytes).toBe(6_000_000);
    expect(p.ledger.snapshot()).toMatchObject({ cancelledBytes: 6_000_000, openReservations: 1 });
    drain.mockRestore();
    lease.release();
    expect(lease.bytes).toBe(0);
    expect(p.ledger.snapshot()).toMatchObject({ availableBytes: 20_000_000, openReservations: 0 });
    p.ledger.assertConsistent();
  });

  it('refuses all admission after cancellation and holds its bytes until release', () => {
    const p = policy(7_000_000);
    const lease = reserveExportMemory(p, 1000, 500);
    lease.cancel();
    lease.cancel();
    expect(p.ledger.snapshot()).toMatchObject({
      cancelledBytes: 6_000_000,
      availableBytes: 1_000_000,
      openReservations: 1,
    });
    expect(() => lease.ensure(1000, 500)).toThrow(/cancelled/);
    expect(() => lease.ensure(1100, 500)).toThrow(/cancelled/);
    expect(p.ledger.snapshot()).toMatchObject({
      cancelledBytes: 6_000_000,
      availableBytes: 1_000_000,
      openReservations: 1,
    });
    expect(() => reserveExportMemory(p, 1000, 500)).toThrow(ExportMemoryRefusal);
    lease.release();
    lease.release();
    expect(p.ledger.snapshot()).toMatchObject({ cancelledBytes: 0, availableBytes: 7_000_000, openReservations: 0 });
    const next = reserveExportMemory(p, 1000, 500);
    next.release();
    p.ledger.assertConsistent();
  });

  it('canvas dimension and area limits refuse before the ledger is touched, exactly at the boundary', () => {
    const p = policy(1e12, { maxCanvasDimension: 16_384, maxCanvasPixels: 268_435_456 });
    expect(() => reserveExportMemory(p, 16_385, 10)).toThrow(/wider or taller/);
    expect(() => reserveExportMemory(p, 16_384, 16_385)).toThrow(/wider or taller/);
    expect(() => reserveExportMemory(p, 16_384, 16_384).release()).not.toThrow();
    const q = policy(1e12, { maxCanvasPixels: 100 });
    expect(() => reserveExportMemory(q, 10, 11)).toThrow(/more pixels/);
    reserveExportMemory(q, 10, 10).release();
    expect(q.ledger.snapshot().openReservations).toBe(0);
  });
});

describe('PEWORK-290 review findings', () => {
  it('format keys must be values the Save dialog sends, and aliases resolve to them', () => {
    expect(() =>
      reserveExportMemory(policy(1e9, { formats: { png: { canvasCopies: 1, encoderCopies: 0 } } }), 10, 10)
    ).toThrow(/not a format the Save dialog sends/);
    const p = policy(1e9, { formats: { 'image/jpeg': { canvasCopies: 1, encoderCopies: 0 } } });
    for (const alias of ['image/jpeg', 'jpg', 'jpeg', 'image/jpg', ' JPG ']) expect(isFormatGated(p, alias)).toBe(true);
    expect(isFormatGated(p, 'image/png')).toBe(false);
    expect(estimateExportPeakBytes(1000, 500, p, { format: 'jpg' })).toBe(2_000_000);
  });

  it('a format the gate does not admit still admits the durable composition on its own', async () => {
    const p = policy(1_000_000, {
      compositorCopies: 2,
      formats: { 'image/jpeg': { canvasCopies: 1, encoderCopies: 0 } },
    });
    expect(estimateExportPeakBytes(100, 80, p, { format: 'psd', durable: true, composeOnly: true })).toBe(64_000);
    let held = -1;
    await withExportMemory(
      p,
      { width: 100, height: 80 },
      () => {
        held = 1_000_000 - p.ledger.snapshot().availableBytes;
      },
      { format: 'psd', durable: true }
    );
    expect(held).toBe(64_000);
    // Not durable: nothing allocates up front for PSD, so nothing is reserved.
    await withExportMemory(
      p,
      { width: 100, height: 80 },
      () => {
        held = p.ledger.snapshot().openReservations;
      },
      { format: 'psd' }
    );
    expect(held).toBe(0);
    const tiny = policy(10, { compositorCopies: 2 });
    await expect(
      withExportMemory(tiny, { width: 100, height: 80 }, () => 'ran', { format: 'psd', durable: true })
    ).rejects.toBeInstanceOf(ExportMemoryRefusal);
  });

  it('a compose-only lease stays compose-only when it is grown', () => {
    const p = policy(1e9, { compositorCopies: 2 });
    const lease = reserveExportMemory(p, 100, 80, { format: 'psd', durable: true, composeOnly: true });
    lease.ensure(200, 80);
    expect(lease.bytes).toBe(2 * 200 * 80 * 4);
  });

  it('a huge finite size gets the canvas refusal, not "invalid size"', () => {
    const p = policy(1e12, { maxCanvasDimension: 16_384 });
    expect(() => reserveExportMemory(p, 1e300, 1)).toThrow(/wider or taller/);
    expect(() => reserveExportMemory(p, Number.NaN, 1)).toThrow(/valid/);
  });
});

describe('PEWORK-290 independent review: the refusal tells the truth', () => {
  const refusalOf = (action: () => unknown): ExportMemoryRefusal => {
    try {
      action();
    } catch (error) {
      if (error instanceof ExportMemoryRefusal) return error;
      throw error;
    }
    throw new Error('expected a refusal');
  };
  const figures = (message: string): [number, number] => {
    const match = /needs an estimated ([\d,]+) MiB of memory and ([\d,]+) MiB is available/.exec(message);
    if (!match) throw new Error(`no figures in: ${message}`);
    return [Number(match[1]!.replaceAll(',', '')), Number(match[2]!.replaceAll(',', ''))];
  };

  it('never says the need and the availability are the same number when they are not: need is rounded up, available down', () => {
    // 500 x 250 is 500,000 bytes a copy, 1,500,000 for 3 copies: 1.43 MiB needed against 1.34 MiB free.
    const error = refusalOf(() => reserveExportMemory(policy(1_400_000), 500, 250));
    expect(error).toMatchObject({ reason: 'over-budget', needed: 1_500_000, available: 1_400_000 });
    expect(error.message).toContain('needs an estimated 2 MiB of memory and 1 MiB is available');
    // Whatever the budget, a refusal never shows a need that is not larger than the availability.
    for (let budget = 0; budget < 1_500_000; budget += 41_237) {
      const [need, free] = figures(refusalOf(() => reserveExportMemory(policy(budget), 500, 250)).message);
      expect(need, `budget ${budget}`).toBeGreaterThan(free);
    }
    // A budget under one MiB is still a truthful "0 MiB", not a rounded-up 1.
    expect(figures(refusalOf(() => reserveExportMemory(policy(10_000), 500, 250)).message)).toEqual([2, 0]);
  });

  it('a refused growth reports the whole export, the same way a refused first reservation does', () => {
    const p = policy(15_000_000);
    const lease = reserveExportMemory(p, 1000, 500); // holds 6,000,000
    const grown = refusalOf(() => lease.ensure(3000, 500)); // would need 18,000,000 in all
    expect(grown).toMatchObject({ reason: 'over-budget', needed: 18_000_000, available: 15_000_000 });
    const first = refusalOf(() => reserveExportMemory(policy(15_000_000), 3000, 500));
    expect(first).toMatchObject({ reason: 'over-budget', needed: 18_000_000, available: 15_000_000 });
    expect(grown.message).toBe(first.message);
    expect(figures(grown.message)).toEqual([18, 14]);
    // The refusal changed nothing: the lease still holds what it held.
    expect(lease.bytes).toBe(6_000_000);
    expect(p.ledger.snapshot().availableBytes).toBe(9_000_000);
  });

  it('a growth refused after an earlier growth counts everything already held', () => {
    const p = policy(15_000_000);
    const lease = reserveExportMemory(p, 1000, 500);
    lease.ensure(1200, 500); // holds 7,200,000 in two reservations
    const grown = refusalOf(() => lease.ensure(3000, 500));
    expect(grown).toMatchObject({ needed: 18_000_000, available: 15_000_000 });
  });
});


describe('export cancellation lifecycle', () => {
  it('refuses further reservations after cancellation and holds existing bytes until release', () => {
    const p = policy(20_000_000);
    const lease = reserveExportMemory(p, 1000, 500);
    lease.cancel();
    const cancelled = p.ledger.snapshot();
    expect(cancelled).toMatchObject({ headroomBytes: 6_000_000, cancelledBytes: 6_000_000 });
    expect(() => lease.ensure(1200, 500)).toThrow(/cancelled/);
    expect(() => lease.ensure(1000, 500)).toThrow(/cancelled/);
    expect(lease.bytes).toBe(6_000_000);
    expect(p.ledger.snapshot()).toEqual(cancelled);
    lease.cancel();
    lease.release();
    lease.release();
    expect(p.ledger.snapshot()).toMatchObject({ availableBytes: 20_000_000, cancelledBytes: 0, openReservations: 0 });
    p.ledger.assertConsistent();
  });
});
