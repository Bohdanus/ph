import { describe, expect, it } from 'vitest';

import { LedgerError, type LedgerErrorCode } from '../architecture-workspace-memory-ledger.ts';
import {
  CLASSIC_TIFF_GUARD_BYTES,
  EXPORT_BYTES_PER_PIXEL,
  TILE_ROWS,
  bigTiffThresholdPixels,
  chooseExportSink,
  largestReadbackRows,
  planHorizontalChunks,
  planStripBudget,
  sizeTiff,
  type StripBudgetInput,
} from '../export-memory-budget.ts';

const MiB = 1024 * 1024;

const codeOf = (run: () => unknown): LedgerErrorCode | 'no-error' => {
  try {
    run();
    return 'no-error';
  } catch (error) {
    if (error instanceof LedgerError) return error.code;
    throw error;
  }
};

/*
 * The figures below were recomputed independently in Python when this file was written (strip =
 * width * rows * bytes per pixel; MiB = bytes / 1,048,576) and are the ones PEWORK-210 records.
 */
describe('the ticket figures, exactly', () => {
  // One strip of width x 256 rows, RGBA16F (8 bytes a pixel).
  it.each([
    [10_000, 20_480_000, 19.53125],
    [12_000, 24_576_000, 23.4375],
    [19_200, 39_321_600, 37.5],
  ])('a %i-wide RGBA16F strip of 256 rows is %i bytes (%f MiB)', (width, bytes, mib) => {
    const budget = planStripBudget({ width, readbackRows: 256, format: 'rgba16f', slots: 1 });
    expect(budget.slotBytes).toBe(bytes);
    expect(budget.slotBytes / MiB).toBe(mib); // exact: these sizes are multiples of 1/32 MiB
  });

  it.each([
    // [width, expected bytes of 2 slots + one u16 copy, MiB]
    [10_000, 61_440_000, 58.59375],
    [12_000, 73_728_000, 70.3125],
  ])('two slots plus one converted u16 copy at %i wide is %i bytes (%f MiB)', (width, bytes, mib) => {
    const budget = planStripBudget({
      width,
      readbackRows: 256,
      format: 'rgba16f',
      slots: 2,
      converted: { format: 'rgba16', copies: 1 },
    });
    expect(budget.peakBytes).toBe(bytes);
    expect(budget.peakBytes / MiB).toBe(mib);
  });

  it('two slots alone are 75 MiB at 19,200 wide, so the gate cannot be met before overhead', () => {
    const budget = planStripBudget({ width: 19_200, readbackRows: 256, format: 'rgba16f', slots: 2 });
    expect(budget.slotsBytes).toBe(78_643_200);
    expect(budget.slotsBytes / MiB).toBe(75);
    expect(budget.peakBytes / MiB).toBeGreaterThan(64);
  });

  it('dual-rendition UltraHDR (four slots) at 12,000 wide is 93.75 MiB', () => {
    const budget = planStripBudget({ width: 12_000, readbackRows: 256, format: 'rgba16f', slots: 4 });
    expect(budget.peakBytes).toBe(98_304_000);
    expect(budget.peakBytes / MiB).toBe(93.75);
  });

  it('a 16-row readback slice at 10,000 wide is 1,280,000 bytes (1.22 MiB) and 32 rows is twice that', () => {
    const sixteen = planStripBudget({ width: 10_000, readbackRows: 16, format: 'rgba16f', slots: 1 });
    expect(sixteen.slotBytes).toBe(1_280_000);
    expect(sixteen.slotBytes / MiB).toBeCloseTo(1.2207, 4);
    expect(planStripBudget({ width: 10_000, readbackRows: 32, format: 'rgba16f', slots: 1 }).slotBytes).toBe(2_560_000);
  });

  it('the 64 MiB gate is met at 10,000 wide with a 256-row strip and missed at 12,000 (the ticket finding)', () => {
    const at = (width: number) =>
      planStripBudget({
        width,
        readbackRows: 256,
        format: 'rgba16f',
        slots: 2,
        converted: { format: 'rgba16', copies: 1 },
      }).peakBytes;
    expect(at(10_000)).toBeLessThanOrEqual(64 * MiB);
    expect(at(12_000)).toBeGreaterThan(64 * MiB);
    expect(at(19_200)).toBeGreaterThan(64 * MiB);
  });

  it('counts every converted copy, each in the converted format and not the slot format', () => {
    // 1000 x 10 = 10,000 pixels. Slots are RGBA32F (16 bytes a pixel), the copies RGBA8 (4 bytes a pixel):
    // 2 slots = 320,000; 3 copies = 120,000. A copy priced as a slot, or counted once, gives a different peak.
    const budget = planStripBudget({
      width: 1000,
      readbackRows: 10,
      format: 'rgba32f',
      slots: 2,
      converted: { format: 'rgba8', copies: 3 },
    });
    expect(budget.slotsBytes).toBe(320_000);
    expect(budget.convertedBytes).toBe(120_000);
    expect(budget.peakBytes).toBe(440_000);
    expect(
      planStripBudget({
        width: 1000,
        readbackRows: 10,
        format: 'rgba32f',
        slots: 2,
        converted: { format: 'rgba8', copies: 1 },
      }).convertedBytes
    ).toBe(40_000);
  });

  it('adds the caller-measured fixed overhead on top, once', () => {
    const without = planStripBudget({ width: 1000, readbackRows: 16, format: 'rgba8', slots: 2 });
    const with5 = planStripBudget({
      width: 1000,
      readbackRows: 16,
      format: 'rgba8',
      slots: 2,
      fixedOverheadBytes: 5_000_000,
    });
    expect(with5.peakBytes - without.peakBytes).toBe(5_000_000);
    expect(with5.fixedOverheadBytes).toBe(5_000_000);
  });

  it('prices every format at its own bytes a pixel', () => {
    expect(EXPORT_BYTES_PER_PIXEL).toEqual({ rgba8: 4, rgba16: 8, rgba16f: 8, rgba32f: 16 });
    for (const format of Object.keys(EXPORT_BYTES_PER_PIXEL) as Array<keyof typeof EXPORT_BYTES_PER_PIXEL>) {
      expect(planStripBudget({ width: 3, readbackRows: 5, format, slots: 1 }).slotBytes).toBe(
        15 * EXPORT_BYTES_PER_PIXEL[format]
      );
    }
  });
});

describe('inputs that cannot be represented are refused, never wrapped', () => {
  const ok: StripBudgetInput = { width: 100, readbackRows: 16, format: 'rgba8', slots: 2 };

  it.each([
    ['zero width', { width: 0 }],
    ['fractional width', { width: 1.5 }],
    ['NaN width', { width: Number.NaN }],
    ['zero rows', { readbackRows: 0 }],
    ['more rows than a tile row', { readbackRows: TILE_ROWS + 1 }],
    ['zero slots', { slots: 0 }],
    ['negative overhead', { fixedOverheadBytes: -1 }],
    ['an unknown format', { format: 'rgb24' as never }],
    ['a prototype-chain format name', { format: 'toString' as never }],
    ['zero converted copies', { converted: { format: 'rgba16' as const, copies: 0 } }],
  ])('refuses %s', (_label, override) => {
    expect(codeOf(() => planStripBudget({ ...ok, ...override }))).toBe('invalid-size');
  });

  it('says overflow when the product leaves the safe range', () => {
    expect(codeOf(() => planStripBudget({ width: 2 ** 52, readbackRows: 256, format: 'rgba32f', slots: 1 }))).toBe(
      'overflow'
    );
    expect(codeOf(() => planStripBudget({ ...ok, width: 2 ** 46, slots: 2 ** 46 }))).toBe('overflow');
    // the SUM can overflow when no single product does
    expect(
      codeOf(() =>
        planStripBudget({ ...ok, width: 1, readbackRows: 1, fixedOverheadBytes: Number.MAX_SAFE_INTEGER - 3 })
      )
    ).toBe('overflow');
  });
});

describe('the tallest readback slice a budget allows', () => {
  const pipeline = {
    format: 'rgba16f',
    slots: 2,
    converted: { format: 'rgba16', copies: 1 },
  } as const;

  it.each([
    // within 64 MiB, two slots plus a u16 copy: 279 rows at 10,000 (clamped to one tile row), 233 at 12,000, 145 at 19,200
    [10_000, 256],
    [12_000, 233],
    [19_200, 145],
  ])('at %i wide within 64 MiB it is %i rows', (width, rows) => {
    expect(largestReadbackRows({ width, ...pipeline }, 64 * MiB)).toBe(rows);
  });

  it('returns null when not even one row fits, and one row exactly when it just does', () => {
    const base = { width: 1000, format: 'rgba8', slots: 2 } as const; // one row costs 1000 * 4 * 2 = 8,000
    expect(largestReadbackRows(base, 7_999)).toBeNull();
    expect(largestReadbackRows(base, 8_000)).toBe(1);
    expect(largestReadbackRows(base, 15_999)).toBe(1);
    expect(largestReadbackRows(base, 16_000)).toBe(2);
  });

  it('subtracts the fixed overhead before dividing, and is null when the overhead alone is the budget', () => {
    const base = { width: 1000, format: 'rgba8', slots: 2, fixedOverheadBytes: 10_000 } as const;
    expect(largestReadbackRows(base, 10_000)).toBeNull();
    expect(largestReadbackRows(base, 17_999)).toBeNull();
    expect(largestReadbackRows(base, 18_000)).toBe(1);
    expect(largestReadbackRows(base, 5_000)).toBeNull(); // the overhead exceeds the whole budget
  });

  it('never exceeds the caller cap or a tile row', () => {
    const base = { width: 10, format: 'rgba8', slots: 1 } as const;
    expect(largestReadbackRows(base, 10 ** 12)).toBe(TILE_ROWS);
    expect(largestReadbackRows(base, 10 ** 12, 32)).toBe(32);
    expect(codeOf(() => largestReadbackRows(base, 10 ** 12, TILE_ROWS + 1))).toBe('invalid-size');
  });

  it('is exact: peak(r) <= budget < peak(r + 1) across many random shapes (seeded)', () => {
    let state = 12345;
    const next = () => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
      return state / 0x7fffffff;
    };
    const formats = ['rgba8', 'rgba16', 'rgba16f', 'rgba32f'] as const;
    let clamped = 0;
    let tight = 0;
    for (let i = 0; i < 5000; i++) {
      const input = {
        width: 1 + Math.floor(next() * 30_000),
        format: formats[Math.floor(next() * 4)]!,
        slots: 1 + Math.floor(next() * 4),
        fixedOverheadBytes: Math.floor(next() * 2_000_000),
        ...(next() < 0.5 ? { converted: { format: formats[Math.floor(next() * 4)]!, copies: 1 } } : {}),
      } as const;
      const budget = Math.floor(next() * 200 * MiB);
      const rows = largestReadbackRows(input, budget);
      if (rows === null) {
        expect(planStripBudget({ ...input, readbackRows: 1 }).peakBytes).toBeGreaterThan(budget);
        continue;
      }
      expect(planStripBudget({ ...input, readbackRows: rows }).peakBytes).toBeLessThanOrEqual(budget);
      if (rows < TILE_ROWS) {
        tight++;
        expect(planStripBudget({ ...input, readbackRows: rows + 1 }).peakBytes).toBeGreaterThan(budget);
      } else {
        clamped++;
      }
    }
    // The run exercised both the clamp and the tight case.
    expect(clamped).toBeGreaterThan(100);
    expect(tight).toBeGreaterThan(100);
  });
});

describe('documents wider than the device can make a texture', () => {
  it.each([
    [10_000, 8192, [5000, 5000]],
    [12_000, 8192, [6000, 6000]],
    [19_200, 8192, [6400, 6400, 6400]],
    [8192, 8192, [8192]],
    [8193, 8192, [4097, 4096]],
    [1, 8192, [1]],
    [16_385, 8192, [5462, 5462, 5461]],
  ])('splits %i at limit %i into %j', (width, limit, widths) => {
    expect(planHorizontalChunks(width, limit).widths).toEqual(widths);
  });

  it('gives the left edge of each chunk, tiling the document exactly', () => {
    const plan = planHorizontalChunks(19_200, 8192);
    expect(plan.offsets).toEqual([0, 6400, 12_800]);
  });

  it('uses the fewest chunks, none over the limit, widths within one of each other (seeded)', () => {
    let state = 99;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) | 0;
      return (state >>> 0) / 4294967296;
    };
    for (let i = 0; i < 3000; i++) {
      const width = 1 + Math.floor(next() * 200_000);
      const limit = 256 + Math.floor(next() * 16_384);
      const { widths, offsets } = planHorizontalChunks(width, limit);
      expect(widths.reduce((a, b) => a + b, 0)).toBe(width);
      expect(Math.max(...widths)).toBeLessThanOrEqual(limit);
      expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
      expect(widths.length).toBe(Math.ceil(width / limit));
      offsets.forEach((x, k) => expect(x).toBe(widths.slice(0, k).reduce((a, b) => a + b, 0)));
    }
  });

  it('refuses a strip taller than the limit, and invalid numbers', () => {
    expect(codeOf(() => planHorizontalChunks(10_000, 128, 256))).toBe('invalid-size');
    expect(codeOf(() => planHorizontalChunks(0, 8192))).toBe('invalid-size');
    expect(codeOf(() => planHorizontalChunks(100, 0))).toBe('invalid-size');
    expect(codeOf(() => planHorizontalChunks(100, 8192, 300))).toBe('invalid-size');
  });
});

describe('BigTIFF is decided up front from the uncompressed estimate', () => {
  it('crosses the 3.8e9 guard at 475 MP for RGBA16 and 237.5 MP for RGBA32F', () => {
    expect(CLASSIC_TIFF_GUARD_BYTES).toBe(3_800_000_000);
    expect(bigTiffThresholdPixels('rgba16')).toBe(475_000_000);
    expect(bigTiffThresholdPixels('rgba32f')).toBe(237_500_000);
    expect(bigTiffThresholdPixels('rgba8')).toBe(950_000_000);
  });

  it('rounds the threshold UP when the guard is not a multiple of the pixel size', () => {
    // 100 / 8 = 12.5: 12 pixels are 96 bytes (classic), 13 are 104 (BigTIFF), so the threshold is 13, not 12.
    expect(bigTiffThresholdPixels('rgba16', 100)).toBe(13);
    expect(sizeTiff(12, 1, 'rgba16', 100).bigTiff).toBe(false);
    expect(sizeTiff(13, 1, 'rgba16', 100).bigTiff).toBe(true);
    expect(bigTiffThresholdPixels('rgba32f', 3_800_000_001)).toBe(237_500_001);
  });

  it('flips exactly at the threshold, with the guard itself counting as BigTIFF', () => {
    // 475,000,000 pixels = 19,000 x 25,000
    expect(sizeTiff(19_000, 25_000, 'rgba16')).toEqual({ estimatedBytes: 3_800_000_000, bigTiff: true });
    expect(sizeTiff(19_000, 24_999, 'rgba16').bigTiff).toBe(false);
    expect(sizeTiff(19_000, 24_999, 'rgba16').estimatedBytes).toBe(3_799_848_000);
    expect(sizeTiff(19_000, 25_000, 'rgba32f').bigTiff).toBe(true);
  });

  it('a 100 MP RGBA16 export is 800 MB uncompressed and stays classic', () => {
    expect(sizeTiff(10_000, 10_000, 'rgba16')).toEqual({ estimatedBytes: 800_000_000, bigTiff: false });
  });

  it('takes the guard as a parameter and refuses what it cannot represent', () => {
    expect(sizeTiff(100, 100, 'rgba8', 40_000).bigTiff).toBe(true);
    expect(sizeTiff(100, 100, 'rgba8', 40_001).bigTiff).toBe(false);
    expect(codeOf(() => sizeTiff(2 ** 40, 2 ** 40, 'rgba8'))).toBe('overflow');
    expect(codeOf(() => sizeTiff(0, 10, 'rgba8'))).toBe('invalid-size');
    expect(codeOf(() => sizeTiff(10, 10, 'rgba8', -1))).toBe('invalid-size');
  });
});

describe('where to write the file', () => {
  const base = { hasSavePicker: false, hasOpfs: false, estimatedBytes: 1000 };

  it('prefers the save picker, then OPFS, whatever the policy says', () => {
    expect(chooseExportSink({ ...base, hasSavePicker: true, hasOpfs: true, noDiskPolicy: 'refuse' })).toEqual({
      sink: 'picker',
    });
    expect(chooseExportSink({ ...base, hasOpfs: true, noDiskPolicy: 'refuse' })).toEqual({ sink: 'opfs' });
  });

  it('with no disk sink the POLICY decides: refuse, or memory only within the cap', () => {
    expect(chooseExportSink({ ...base, noDiskPolicy: 'refuse' })).toEqual({ sink: 'refuse', reason: 'no-disk-sink' });
    expect(chooseExportSink({ ...base, noDiskPolicy: 'memory-within-cap', memoryCapBytes: 1000 })).toEqual({
      sink: 'memory',
      capBytes: 1000,
    });
    expect(
      chooseExportSink({ ...base, estimatedBytes: 1001, noDiskPolicy: 'memory-within-cap', memoryCapBytes: 1000 })
    ).toEqual({
      sink: 'refuse',
      reason: 'over-memory-cap',
    });
  });

  it('refuses a missing cap, an unknown policy and a bad estimate', () => {
    expect(codeOf(() => chooseExportSink({ ...base, noDiskPolicy: 'memory-within-cap' }))).toBe('invalid-size');
    expect(codeOf(() => chooseExportSink({ ...base, noDiskPolicy: 'whatever' as never }))).toBe('invalid-size');
    // Even with a cap that would admit it, an unknown policy is not read as "memory within the cap".
    expect(
      codeOf(() => chooseExportSink({ ...base, noDiskPolicy: 'whatever' as never, memoryCapBytes: 10 ** 9 }))
    ).toBe('invalid-size');
    expect(codeOf(() => chooseExportSink({ ...base, estimatedBytes: -1, noDiskPolicy: 'refuse' }))).toBe(
      'invalid-size'
    );
  });
});

/*
 * A synthetic 100 MP export with stubbed pixel generation. The allocator counts every buffer a
 * pipeline holds, so "calculated peak" and "tracked peak" are compared exactly; what this is NOT is
 * a measurement of a browser's heap (step B of the ticket): it proves the calculator describes the
 * pipeline whose allocations it counts, and that the thin-slice pipeline fits a budget the
 * 256-row one cannot.
 */
class TrackedAllocator {
  live = 0;
  peak = 0;
  alloc(bytes: number): Uint8Array {
    this.live += bytes;
    this.peak = Math.max(this.peak, this.live);
    return new Uint8Array(bytes);
  }
  free(buffer: Uint8Array) {
    this.live -= buffer.byteLength;
  }
}

/** The pipeline the budget describes: `slots` readback buffers, one converted u16 copy, row by slice. */
const runExport = (width: number, height: number, rows: number, slots: number, allocator: TrackedAllocator) => {
  const bpp = EXPORT_BYTES_PER_PIXEL.rgba16f;
  const slotBuffers = Array.from({ length: slots }, () => allocator.alloc(width * rows * bpp));
  const converted = allocator.alloc(width * rows * EXPORT_BYTES_PER_PIXEL.rgba16);
  let written = 0;
  let slices = 0;
  for (let y = 0; y < height; y += rows) {
    const sliceRows = Math.min(rows, height - y);
    const slot = slotBuffers[slices % slots]!;
    // Stubbed pixel generation: one marker byte per row, not per pixel. The memory accounting is what is measured.
    for (let r = 0; r < sliceRows; r++) slot[r * width * bpp] = (y + r) & 255;
    for (let r = 0; r < sliceRows; r++) converted[r * width * EXPORT_BYTES_PER_PIXEL.rgba16] = slot[r * width * bpp]!;
    written += sliceRows;
    slices++;
  }
  for (const buffer of slotBuffers) allocator.free(buffer);
  allocator.free(converted);
  return { written, slices };
};

describe('a synthetic 100 MP export, 10,000 x 10,000 RGBA16F', () => {
  it('the tracked peak equals the calculated peak exactly, for thin slices and for tile rows', () => {
    for (const rows of [16, 32, 64, 256]) {
      const allocator = new TrackedAllocator();
      const planned = planStripBudget({
        width: 10_000,
        readbackRows: rows,
        format: 'rgba16f',
        slots: 2,
        converted: { format: 'rgba16', copies: 1 },
      });
      const { written } = runExport(10_000, 10_000, rows, 2, allocator);
      expect(written).toBe(10_000);
      expect(allocator.peak, `rows ${rows}`).toBe(planned.peakBytes);
      expect(allocator.live).toBe(0);
    }
  });

  it('a partial last slice (10,001 rows at 16 per slice) costs no extra memory', () => {
    const allocator = new TrackedAllocator();
    const planned = planStripBudget({
      width: 10_000,
      readbackRows: 16,
      format: 'rgba16f',
      slots: 2,
      converted: { format: 'rgba16', copies: 1 },
    });
    const { written, slices } = runExport(10_000, 10_001, 16, 2, allocator);
    expect(written).toBe(10_001);
    expect(slices).toBe(626);
    expect(allocator.peak).toBe(planned.peakBytes);
  });

  it('thin slices fit a 4 MiB budget that a 256-row strip misses by more than an order of magnitude', () => {
    const budget = 4 * MiB;
    const pipeline = {
      width: 10_000,
      format: 'rgba16f',
      slots: 2,
      converted: { format: 'rgba16', copies: 1 },
    } as const;
    // One row costs 10,000 * (2 slots * 8 + 8 for the u16 copy) = 240,000, so 17 rows = 4,080,000 fit and 18 = 4,320,000 do not.
    expect(largestReadbackRows(pipeline, budget)).toBe(17);
    expect(planStripBudget({ ...pipeline, readbackRows: 17 }).peakBytes).toBe(4_080_000);
    expect(planStripBudget({ ...pipeline, readbackRows: 16 }).peakBytes).toBeLessThanOrEqual(budget);
    expect(planStripBudget({ ...pipeline, readbackRows: 256 }).peakBytes / budget).toBeGreaterThan(10);
  });

  it('a document wider than the texture limit exports in chunks whose strips each fit the limit and the budget', () => {
    const limit = 8192;
    const { widths } = planHorizontalChunks(12_000, limit);
    expect(widths).toEqual([6000, 6000]);
    for (const width of widths) {
      const allocator = new TrackedAllocator();
      const planned = planStripBudget({
        width,
        readbackRows: 32,
        format: 'rgba16f',
        slots: 2,
        converted: { format: 'rgba16', copies: 1 },
      });
      runExport(width, 640, 32, 2, allocator);
      expect(allocator.peak).toBe(planned.peakBytes);
      expect(width).toBeLessThanOrEqual(limit);
    }
  });
});
