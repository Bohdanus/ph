/**
 * Raster storage contract (PH-04). Describes how samples are HELD, separately from what they
 * mean (`color.ts`). Types and pure checks only.
 */
import { assertColorDescriptor, type ColorDescriptor, parseColorDescriptor } from './color';

export type RasterStorageFormat = 'rgba8-unorm' | 'rgba16-unorm' | 'rgba16f' | 'rgba32f';

export type RasterDescriptor = Readonly<{
  version: 1;
  width: number;
  height: number;
  format: RasterStorageFormat;
  color: ColorDescriptor;
}>;

export class RasterContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RasterContractError';
  }
}

const FORMATS: readonly RasterStorageFormat[] = ['rgba8-unorm', 'rgba16-unorm', 'rgba16f', 'rgba32f'];

/**
 * Throws unless `value` is a well-formed raster descriptor, including its colour descriptor.
 *
 * Ownership: like `assertColorDescriptor`, this validates in place and takes no copy; the
 * caller's object and its nested `color` stay mutable through other references. Use
 * `parseRasterDescriptor` when the descriptor must not change after validation.
 */
export function assertRasterDescriptor(value: unknown): asserts value is RasterDescriptor {
  const d = value as Partial<RasterDescriptor> | null;
  if (d === null || typeof d !== 'object') throw new RasterContractError('raster descriptor must be an object');
  if (d.version !== 1) throw new RasterContractError(`unsupported raster descriptor version: ${String(d.version)}`);
  for (const key of ['width', 'height'] as const) {
    const n = d[key];
    if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) {
      throw new RasterContractError(`${key} must be a positive integer`);
    }
  }
  // Width x height must stay a safe integer, or a pixel count derived from it silently loses precision.
  if (!Number.isSafeInteger((d.width as number) * (d.height as number))) {
    throw new RasterContractError('width x height must be a safe integer pixel count');
  }
  if (!FORMATS.includes(d.format as RasterStorageFormat)) {
    throw new RasterContractError(`unknown storage format: ${String(d.format)}`);
  }
  assertColorDescriptor(d.color);
}

/**
 * Validates `value` and returns a deep-frozen copy of its known fields: the top level and the
 * nested `color` are both new frozen objects (the colour part comes from
 * `parseColorDescriptor`), so later changes to the caller's objects cannot reach it. Errors and
 * their order match `assertRasterDescriptor`. The descriptor holds no pixel buffers or typed
 * arrays; a future field that does must document whether it is shared, since a typed array
 * with elements cannot be frozen.
 */
export function parseRasterDescriptor(value: unknown): RasterDescriptor {
  let copy: unknown = value;
  if (value !== null && typeof value === 'object') {
    const d = value as Record<string, unknown>;
    copy = { version: d.version, width: d.width, height: d.height, format: d.format, color: d.color };
  }
  assertRasterDescriptor(copy);
  // The colour copy is validated again on its own snapshot, so the result is valid even if a
  // getter on the caller's colour object changed between the two reads.
  return Object.freeze({ ...copy, color: parseColorDescriptor(copy.color) });
}

/** Bits of integer code precision a UNORM format carries, or null for float formats. */
function integerCodeBits(format: RasterStorageFormat): number | null {
  if (format === 'rgba8-unorm') return 8;
  if (format === 'rgba16-unorm') return 16;
  return null;
}

/**
 * Whether every code value of `source` survives a round trip through `through` and back to
 * `source`. Exhaustively verified in the tests, not assumed:
 *  - 8-bit codes survive half and single float;
 *  - 16-bit codes survive single float but NOT half (half has 11 significant bits), so an
 *    identity uint16 ramp cannot rely on RGBA16F canonical storage alone;
 *  - 8-bit codes survive 16-bit UNORM; 16-bit codes do not survive 8-bit UNORM;
 *  - a format always survives itself.
 * The half/single-float rows are checked exhaustively in the tests; the remaining rows are
 * asserted by hand there.
 */
export function roundTripsExactly(source: RasterStorageFormat, through: RasterStorageFormat): boolean {
  if (source === through) return true;
  const bits = integerCodeBits(source);
  if (bits === null) {
    // Float sources: only a format at least as wide holds every value.
    if (source === 'rgba16f') return through === 'rgba32f';
    return false;
  }
  if (through === 'rgba32f') return true;
  if (through === 'rgba16f') return bits <= 8;
  // Every 8-bit code k maps to k*257 in 16 bits and back exactly, and 16 bits maps to itself.
  if (through === 'rgba16-unorm') return true;
  return false;
}
