/**
 * Colour contract for raster work (PH-04). Types and checks only: no pixels, no host.
 *
 * Working RGB is finite and may be negative or exceed 1 or alpha. Alpha stays in [0, 1].
 * A descriptor says what the numbers MEAN (transfer, premultiplication, zero-alpha policy);
 * the storage format in `raster.ts` says how they are held. The two are separate on purpose:
 * a legacy 8-bit canvas byte is display-encoded and must never be read as linear light.
 */

export type ColorTransfer = 'srgb-encoded' | 'linear';

export type ColorPrimaries = 'srgb' | 'ap1';

/** What to do with RGB when alpha is exactly 0. */
export type ZeroAlphaPolicy = 'preserve-rgb' | 'clear-rgb';

export type ColorDescriptor = Readonly<{
  version: 1;
  primaries: ColorPrimaries;
  transfer: ColorTransfer;
  /** True when RGB has already been multiplied by alpha. */
  premultiplied: boolean;
  zeroAlpha: ZeroAlphaPolicy;
}>;

/** Legacy canvas content: display-encoded sRGB, straight alpha. */
export const LEGACY_CANVAS_COLOR: ColorDescriptor = Object.freeze({
  version: 1,
  primaries: 'srgb',
  transfer: 'srgb-encoded',
  premultiplied: false,
  zeroAlpha: 'clear-rgb',
});

/** Scene-linear sRGB-primaries working content, straight alpha. */
export const LINEAR_SRGB_WORKING: ColorDescriptor = Object.freeze({
  version: 1,
  primaries: 'srgb',
  transfer: 'linear',
  premultiplied: false,
  zeroAlpha: 'preserve-rgb',
});

export class ColorContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ColorContractError';
  }
}

/**
 * Throws unless `value` is a well-formed descriptor. Unknown versions are rejected rather than
 * read as version 1, so a later field cannot be silently ignored.
 *
 * Ownership: this validates in place and takes no copy. The narrowing applies to the caller's
 * own object, which stays mutable through any other reference despite the `Readonly` type, so
 * it is only a statement about the object at the moment of the call. Use
 * `parseColorDescriptor` when the descriptor must not change after validation.
 */
export function assertColorDescriptor(value: unknown): asserts value is ColorDescriptor {
  const d = value as Partial<ColorDescriptor> | null;
  if (d === null || typeof d !== 'object') throw new ColorContractError('colour descriptor must be an object');
  if (d.version !== 1) throw new ColorContractError(`unsupported colour descriptor version: ${String(d.version)}`);
  if (d.primaries !== 'srgb' && d.primaries !== 'ap1') {
    throw new ColorContractError(`unknown primaries: ${String(d.primaries)}`);
  }
  if (d.transfer !== 'srgb-encoded' && d.transfer !== 'linear') {
    throw new ColorContractError(`unknown transfer: ${String(d.transfer)}`);
  }
  if (typeof d.premultiplied !== 'boolean') throw new ColorContractError('premultiplied must be a boolean');
  if (d.zeroAlpha !== 'preserve-rgb' && d.zeroAlpha !== 'clear-rgb') {
    throw new ColorContractError(`unknown zero-alpha policy: ${String(d.zeroAlpha)}`);
  }
}

/**
 * Validates `value` and returns a frozen copy of its known fields that the caller's object can
 * no longer change. Each field is read once into the copy and the copy is what gets validated,
 * so a getter cannot pass validation with one value and be stored with another. Unknown fields
 * are dropped. The result is never identical (`===`) to the input.
 */
export function parseColorDescriptor(value: unknown): ColorDescriptor {
  let copy: unknown = value;
  if (value !== null && typeof value === 'object') {
    const d = value as Record<string, unknown>;
    copy = {
      version: d.version,
      primaries: d.primaries,
      transfer: d.transfer,
      premultiplied: d.premultiplied,
      zeroAlpha: d.zeroAlpha,
    };
  }
  assertColorDescriptor(copy);
  return Object.freeze(copy);
}

/** True when two descriptors describe identical numeric meaning. */
export function sameColorMeaning(a: ColorDescriptor, b: ColorDescriptor): boolean {
  return (
    a.primaries === b.primaries &&
    a.transfer === b.transfer &&
    a.premultiplied === b.premultiplied &&
    a.zeroAlpha === b.zeroAlpha
  );
}

/**
 * Refuses to hand display-encoded content to code that needs linear light (and the reverse).
 * The caller must convert explicitly; there is no implicit path.
 */
export function assertTransferMatches(content: ColorDescriptor, required: ColorTransfer, consumer: string): void {
  if (content.transfer !== required) {
    throw new ColorContractError(
      `${consumer} requires ${required} content but received ${content.transfer}; convert explicitly`
    );
  }
}

/** Validates one working sample: RGB finite (any sign or magnitude), alpha finite in [0, 1]. */
export function isValidWorkingSample(r: number, g: number, b: number, a: number): boolean {
  return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a) && a >= 0 && a <= 1;
}
