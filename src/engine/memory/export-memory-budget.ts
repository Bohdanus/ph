/**
 * PEWORK-210 (PH-31-S05), step A and the pure parts of C and D: the export memory budget as a
 * function, so "peak export memory" is a number that can be derived and tested rather than a claim.
 *
 * Everything here is arithmetic on counts the caller states. It allocates nothing, measures nothing
 * and reads no browser state; real heap, GPU memory, deflate state and the browser's own overhead
 * are separate questions (see "Not here"). Sizes are exact safe integers: every product and sum goes
 * through the checked helpers of the sibling ledger module, and an input that cannot be represented
 * is a typed refusal, never a wrapped number.
 *
 * WHAT THE FIGURES ARE, because the ticket's findings are pinned to them in the tests:
 *   - a strip of `width x rows` pixels in a format of `bytesPerPixel` costs width * rows * bpp bytes
 *     (RGBA16F is 8 bytes a pixel, so a 10,000 x 256 strip is 20,480,000 bytes = 19.53 MiB);
 *   - a pipeline holds `slots` of them at once (a double buffer is 2; an UltraHDR export that renders
 *     an SDR and an HDR strip is 4), plus optionally converted copies (the u16 copy the PNG16 and
 *     TIFF16 encoders want), plus a fixed overhead the caller has measured (deflate state, row-filter
 *     scratch, the ICC profile, the gain map).
 *   peak = slots * strip + converted copies * strip + fixed overhead.
 *
 * Reading back in thin slices instead of whole 256-row tile rows is what makes a gate reachable at
 * real widths: {@link largestReadbackRows} answers "how tall a slice fits a budget I chose".
 *
 * NOT HERE, and not claimed:
 *   - whether the browser really allocates what this says (the ticket's acceptance of calculated vs
 *     measured within 15% is a browser measurement, step B);
 *   - the budget itself: the caller chooses it. The ticket warns not to reuse 64 MB blindly, and the
 *     figures show why: it is reachable at 10,000 pixels wide with 2 slots plus a u16 copy
 *     (58.6 MiB) and unreachable at 12,000 (70.3 MiB) or 19,200 (112.5 MiB) at 256 rows;
 *   - which sink policy a product wants when there is no disk to write to: {@link chooseExportSink}
 *     takes the policy as an input.
 */

import { LedgerError, checkedAdd, checkedBytes, checkedMul } from './architecture-workspace-memory-ledger.ts';

/** Bytes per pixel of each export-side pixel format. */
export const EXPORT_BYTES_PER_PIXEL = Object.freeze({
  rgba8: 4,
  rgba16: 8,
  rgba16f: 8,
  rgba32f: 16,
} as const);

export type ExportFormat = keyof typeof EXPORT_BYTES_PER_PIXEL;

/** The height of one GPU tile row. A readback slice is never taller than this. */
export const TILE_ROWS = 256;

/** The uncompressed size at which a classic (32-bit offset) TIFF is no longer safe: 3.8e9 bytes. */
export const CLASSIC_TIFF_GUARD_BYTES = 3_800_000_000;

const bytesPerPixel = (format: ExportFormat): number => {
  const bpp = (EXPORT_BYTES_PER_PIXEL as Record<string, number | undefined>)[format];
  if (bpp === undefined || !Object.hasOwn(EXPORT_BYTES_PER_PIXEL, format)) {
    throw new LedgerError('invalid-size', `unknown export format ${String(format)}`);
  }
  return bpp;
};

const positiveInteger = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new LedgerError('invalid-size', `${label} must be a positive safe integer, got ${String(value)}`);
  }
  return value;
};

export type StripBudgetInput = Readonly<{
  /** Document width in pixels (or a chunk's width when the document is split horizontally). */
  width: number;
  /** Rows per readback slice, 1 to {@link TILE_ROWS}. */
  readbackRows: number;
  /** The format of the strip as it is read back. */
  format: ExportFormat;
  /** Strips in flight at once: 2 for a double buffer, 4 for dual-rendition (SDR and HDR). */
  slots: number;
  /** Converted copies held beside the slots (the u16 copy of a PNG16 or TIFF16 export), each a strip. */
  converted?: Readonly<{ format: ExportFormat; copies: number }>;
  /** Bytes the caller has measured for deflate state, filter scratch, ICC buffers, a gain map. */
  fixedOverheadBytes?: number;
}>;

export type StripBudget = Readonly<{
  /** One strip in the readback format. */
  slotBytes: number;
  /** All slots. */
  slotsBytes: number;
  /** All converted copies. */
  convertedBytes: number;
  fixedOverheadBytes: number;
  /** slotsBytes + convertedBytes + fixedOverheadBytes. */
  peakBytes: number;
}>;

const checkedRows = (rows: unknown): number => {
  const value = positiveInteger(rows, 'readbackRows');
  if (value > TILE_ROWS) {
    throw new LedgerError('invalid-size', `readbackRows is at most ${TILE_ROWS} (one tile row), got ${value}`);
  }
  return value;
};

/** The peak memory of a strip pipeline, from the figures above. */
export const planStripBudget = (input: StripBudgetInput): StripBudget => {
  const width = positiveInteger(input.width, 'width');
  const rows = checkedRows(input.readbackRows);
  const slots = positiveInteger(input.slots, 'slots');
  const fixedOverheadBytes = checkedBytes(input.fixedOverheadBytes ?? 0, 'fixedOverheadBytes');
  // Not strictly needed (an unsafe pixel count overflows every product below it), but it keeps each
  // intermediate an exact integer, so the error names the real cause.
  const pixels = checkedMul(width, rows);

  const slotBytes = checkedMul(pixels, bytesPerPixel(input.format));
  const slotsBytes = checkedMul(slotBytes, slots);
  let convertedBytes = 0;
  if (input.converted) {
    const copies = positiveInteger(input.converted.copies, 'converted.copies');
    convertedBytes = checkedMul(checkedMul(pixels, bytesPerPixel(input.converted.format)), copies);
  }
  const peakBytes = checkedAdd(checkedAdd(slotsBytes, convertedBytes), fixedOverheadBytes);
  return Object.freeze({ slotBytes, slotsBytes, convertedBytes, fixedOverheadBytes, peakBytes });
};

/**
 * The tallest readback slice, at most `maxRows` (default one tile row), whose peak fits
 * `budgetBytes`, or `null` when even a one-row slice does not. Integer arithmetic only: the answer
 * `r` satisfies `peak(r) <= budget < peak(r + 1)` unless clamped to `maxRows`.
 */
export const largestReadbackRows = (
  input: Omit<StripBudgetInput, 'readbackRows'>,
  budgetBytes: number,
  maxRows: number = TILE_ROWS
): number | null => {
  const budget = checkedBytes(budgetBytes, 'budgetBytes');
  const cap = checkedRows(maxRows);
  // peak = fixed + rows * width * (slots * bpp + copies * convertedBpp), so the cost of one row is:
  const one = planStripBudget({ ...input, readbackRows: 1 });
  const perRow = checkedAdd(one.slotsBytes, one.convertedBytes);
  const room = budget - one.fixedOverheadBytes;
  if (room < perRow) return null;
  return Math.min(cap, Math.floor(room / perRow));
};

export type HorizontalChunks = Readonly<{
  /** Each chunk's width, left to right; they sum to the document width. */
  widths: readonly number[];
  /** Each chunk's left edge. */
  offsets: readonly number[];
}>;

/**
 * Split a document wider than the device's texture limit into the FEWEST horizontal chunks that
 * each fit it, as even as possible (widths differ by at most one). A strip texture is
 * `chunkWidth x readbackRows`, so the rows must fit the limit too; `readbackRows` is checked here
 * so a plan is never one the device would refuse.
 */
export const planHorizontalChunks = (
  width: number,
  maxTextureDimension: number,
  readbackRows: number = TILE_ROWS
): HorizontalChunks => {
  const total = positiveInteger(width, 'width');
  const limit = positiveInteger(maxTextureDimension, 'maxTextureDimension');
  const rows = checkedRows(readbackRows);
  if (rows > limit) {
    throw new LedgerError('invalid-size', `a ${rows}-row strip is taller than the texture limit ${limit}`);
  }
  const count = Math.ceil(total / limit);
  const base = Math.floor(total / count);
  const wider = total % count;
  const widths: number[] = [];
  const offsets: number[] = [];
  let x = 0;
  for (let i = 0; i < count; i++) {
    const w = base + (i < wider ? 1 : 0);
    offsets.push(x);
    widths.push(w);
    x += w;
  }
  return Object.freeze({ widths: Object.freeze(widths), offsets: Object.freeze(offsets) });
};

export type TiffSizing = Readonly<{
  /** width * height * bytes per pixel, uncompressed: compressed size is unknown before streaming. */
  estimatedBytes: number;
  /** True when the estimate reaches the guard, so the file must be BigTIFF. Decided up front. */
  bigTiff: boolean;
}>;

/**
 * Whether a TIFF export must be BigTIFF. Classic TIFF offsets are 32 bits, and the compressed size
 * is not known until the stream has been written, so the decision uses the UNCOMPRESSED estimate
 * and is made before the first byte. `>=`: the guard itself is already too close to the limit.
 */
export const sizeTiff = (
  width: number,
  height: number,
  format: ExportFormat,
  guardBytes: number = CLASSIC_TIFF_GUARD_BYTES
): TiffSizing => {
  const guard = checkedBytes(guardBytes, 'guardBytes');
  const estimatedBytes = checkedMul(
    checkedMul(positiveInteger(width, 'width'), positiveInteger(height, 'height')),
    bytesPerPixel(format)
  );
  return Object.freeze({ estimatedBytes, bigTiff: estimatedBytes >= guard });
};

/** The smallest pixel count that makes a TIFF of this format BigTIFF: 475,000,000 for RGBA16. */
export const bigTiffThresholdPixels = (format: ExportFormat, guardBytes: number = CLASSIC_TIFF_GUARD_BYTES): number => {
  const guard = checkedBytes(guardBytes, 'guardBytes');
  return Math.ceil(guard / bytesPerPixel(format));
};

export type SinkPolicy = 'refuse' | 'memory-within-cap';

export type SinkChoice = Readonly<
  | { sink: 'picker' | 'opfs' }
  | { sink: 'memory'; capBytes: number }
  | { sink: 'refuse'; reason: 'no-disk-sink' | 'over-memory-cap' }
>;

/**
 * Where to write the file. A save picker streams straight to the user's file; failing that, the
 * origin private file system (OPFS) holds a disk-backed file that is handed out; with neither, the
 * caller's policy decides, because "refuse with a clear message" and "fall back to a bounded
 * in-memory path with a size cap" are both defensible and neither is this module's call.
 */
export const chooseExportSink = (input: {
  hasSavePicker: boolean;
  hasOpfs: boolean;
  /** The uncompressed estimate: compressed size is unknown, so the cap is checked against this. */
  estimatedBytes: number;
  noDiskPolicy: SinkPolicy;
  /** Required by `memory-within-cap`; ignored by `refuse`. */
  memoryCapBytes?: number;
}): SinkChoice => {
  const estimated = checkedBytes(input.estimatedBytes, 'estimatedBytes');
  if (input.hasSavePicker) return Object.freeze({ sink: 'picker' });
  if (input.hasOpfs) return Object.freeze({ sink: 'opfs' });
  if (input.noDiskPolicy === 'refuse') return Object.freeze({ sink: 'refuse', reason: 'no-disk-sink' });
  if (input.noDiskPolicy !== 'memory-within-cap') {
    throw new LedgerError('invalid-size', `unknown noDiskPolicy ${String(input.noDiskPolicy)}`);
  }
  const cap = checkedBytes(input.memoryCapBytes, 'memoryCapBytes');
  if (estimated > cap) return Object.freeze({ sink: 'refuse', reason: 'over-memory-cap' });
  return Object.freeze({ sink: 'memory', capBytes: cap });
};
