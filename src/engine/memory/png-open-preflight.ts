/**
 * PEWORK-284 (ARCH-12-M-I1a2): a bounded PNG header preflight, so an open can be admitted or refused from the
 * first 33 bytes of a file BEFORE the browser is asked to decode it.
 *
 * WHAT IT IS. A pure function over a byte view: it reads at most the 8-byte signature plus the 25-byte IHDR chunk
 * (length, type, 13 data bytes, CRC) and reports the declared width and height, and from them the RGBA8 floor
 * `width * height * 4` bytes the decoded raster will occupy. That floor feeds a reservation
 * (`WorkspaceMemoryLedger.reserve`); this file is not a second ledger, a decoder or a format policy.
 *
 * WHAT IT IS NOT.
 *  - Partial preflight, not validation. A correct IHDR does not make a PNG valid: chunk order, the compressed
 *    stream, animation chunks and truncation later in the file are the decoder's to find. The decoder stays
 *    authoritative, and the decoded size must still be reconciled with the reservation before adoption.
 *  - Not a device policy. Limits are caller-supplied and optional; there is no default.
 *  - Not a cost estimate. The floor is the final raster; a decoder's peak (encoded copy, row buffers, a GPU copy)
 *    is the caller's `peakExtraBytes`.
 *
 * OUTCOMES (never a throw for any byte content, never a zero cost for anything that is not a complete header):
 *  - `png`          a complete, well-formed IHDR: width, height, `rgba8Bytes`.
 *  - `incomplete`   the bytes seen so far are a correct prefix of a PNG header; more are needed (`need` = 33).
 *  - `unsupported`  the bytes are not a PNG: a signature byte that is present differs. An empty view is not decided
 *                   here: it is `incomplete` (`have` 0), because no byte contradicts a PNG yet.
 *  - `invalid`      a PNG signature followed by a header that cannot be one (see `InvalidReason`).
 *
 * VALIDATION. This is the importer's header check: `src/contexts/png-header-check.ts` delegates to it, and PEWORK-289
 * removed the importer's former private copy. In order: signature, first chunk length 13 and type IHDR, CRC-32
 * over type + data, colour type / bit depth pairs, compression 0, filter 0, interlace 0 or 1, and only then the
 * size, so a width or height is believed only from a header that verified. It adds the limits the card asks for:
 * nonzero dimensions at most 2^31 - 1 (the PNG
 * specification's bound) and a checked byte product. Nothing is trusted from the file name, the MIME type, the
 * file's size or a chunk length beyond the one fixed IHDR length; nothing allocates in proportion to a declared
 * dimension or length.
 */

import { rgba8Bytes } from './architecture-workspace-memory-ledger.ts';

/** Signature (8) + IHDR chunk: length (4) + type (4) + data (13) + CRC (4). */
export const PNG_HEADER_BYTES = 33;
/** The PNG specification's bound on width and height. */
export const PNG_MAX_DIMENSION = 2 ** 31 - 1;

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const IHDR_TYPE = [0x49, 0x48, 0x44, 0x52] as const; // 'IHDR'
const IHDR_LENGTH = 13;

export type InvalidReason =
  | 'first-chunk-length'
  | 'first-chunk-type'
  | 'zero-dimension'
  | 'dimension-too-large'
  | 'ihdr-fields'
  | 'crc-mismatch'
  | 'rgba8-overflow';

export type PngHeaderOutcome =
  | Readonly<{ kind: 'png'; width: number; height: number; rgba8Bytes: number }>
  | Readonly<{ kind: 'incomplete'; have: number; need: typeof PNG_HEADER_BYTES }>
  | Readonly<{ kind: 'unsupported'; reason: 'not-png' }>
  | Readonly<{ kind: 'invalid'; reason: InvalidReason }>;

/** CRC-32 (ISO 3309, the one PNG uses) of `bytes[from, to)`. Integer operations only. */
export function crc32(bytes: Uint8Array, from: number, to: number): number {
  let crc = 0xffffffff;
  for (let i = from; i < to; i += 1) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Unsigned big-endian 32-bit at `at`; the caller has checked `at + 4 <= bytes.length`. */
const u32 = (bytes: Uint8Array, at: number): number =>
  bytes[at] * 0x1000000 + bytes[at + 1] * 0x10000 + bytes[at + 2] * 0x100 + bytes[at + 3];

const isUint8Array = (value: unknown): value is Uint8Array =>
  Object.prototype.toString.call(value) === '[object Uint8Array]';

/** Colour type / bit depth pairs the PNG specification allows. */
const bitDepthAllowed = (colorType: number, bitDepth: number): boolean => {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    default:
      return false;
  }
};

/**
 * Read the first 33 bytes of `bytes` (a `Uint8Array` view, honouring its own offset and length; anything beyond
 * the 33rd byte is never read) and say what they are. Throws `TypeError` only for a value that is not a
 * `Uint8Array`, which is a caller defect; no byte content throws.
 */
export function preflightPngHeader(bytes: Uint8Array): PngHeaderOutcome {
  if (!isUint8Array(bytes)) throw new TypeError('preflightPngHeader needs a Uint8Array');
  const have = Math.min(bytes.length, PNG_HEADER_BYTES);
  const incomplete: PngHeaderOutcome = { kind: 'incomplete', have: bytes.length, need: PNG_HEADER_BYTES };

  // Signature: a byte that differs decides "not a PNG" at once; a correct short prefix needs more bytes.
  for (let i = 0; i < Math.min(have, SIGNATURE.length); i += 1) {
    if (bytes[i] !== SIGNATURE[i]) return { kind: 'unsupported', reason: 'not-png' };
  }
  if (have < SIGNATURE.length) return incomplete;

  // First chunk: length 13 and type IHDR. A present byte that is wrong is decisive even when the rest is missing.
  if (have >= 12 && u32(bytes, 8) !== IHDR_LENGTH) return { kind: 'invalid', reason: 'first-chunk-length' };
  for (let i = 0; i < IHDR_TYPE.length && 12 + i < have; i += 1) {
    if (bytes[12 + i] !== IHDR_TYPE[i]) return { kind: 'invalid', reason: 'first-chunk-type' };
  }
  if (have < PNG_HEADER_BYTES) return incomplete;

  // Order matters: a size is only believed from a header whose CRC verifies and whose fields are legal, so a
  // corrupted header is `crc-mismatch` / `ihdr-fields` and never "too large". This is the importer's own order.
  if (crc32(bytes, 12, 29) !== u32(bytes, 29)) return { kind: 'invalid', reason: 'crc-mismatch' };
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  if (!bitDepthAllowed(colorType, bitDepth) || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) {
    return { kind: 'invalid', reason: 'ihdr-fields' };
  }
  const width = u32(bytes, 16);
  const height = u32(bytes, 20);
  if (width === 0 || height === 0) return { kind: 'invalid', reason: 'zero-dimension' };
  if (width > PNG_MAX_DIMENSION || height > PNG_MAX_DIMENSION)
    return { kind: 'invalid', reason: 'dimension-too-large' };

  let floor: number;
  try {
    floor = rgba8Bytes(width, height);
  } catch {
    // A legal header whose raster size is not a safe integer: no caller budget can hold it.
    return { kind: 'invalid', reason: 'rgba8-overflow' };
  }
  return { kind: 'png', width, height, rgba8Bytes: floor };
}

/** Caller-supplied ceilings; every field optional, no defaults. */
export type PngAdmissionLimits = Readonly<{ maxWidth?: number; maxHeight?: number; maxRgba8Bytes?: number }>;

export type PngAdmission =
  | Readonly<{ ok: true; width: number; height: number; rgba8Bytes: number }>
  | Readonly<{
      ok: false;
      reason: 'incomplete' | 'unsupported' | 'invalid' | 'over-width' | 'over-height' | 'over-bytes';
      /** For `invalid`: which check; for the three `over-*`: the declared value and the limit. */
      detail?: InvalidReason;
      declared?: number;
      limit?: number;
    }>;

const checkedLimit = (name: string, value: number | undefined): number => {
  if (value === undefined) return Number.POSITIVE_INFINITY;
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
  return value;
};

/**
 * `preflightPngHeader` plus the caller's ceilings. A header at exactly a limit is admitted; one over is refused.
 * Only `ok: true` carries a size, so an unsupported, truncated or invalid header can never be read as a free open.
 */
export function admitPngHeader(bytes: Uint8Array, limits: PngAdmissionLimits = {}): PngAdmission {
  const maxWidth = checkedLimit('maxWidth', limits.maxWidth);
  const maxHeight = checkedLimit('maxHeight', limits.maxHeight);
  const maxBytes = checkedLimit('maxRgba8Bytes', limits.maxRgba8Bytes);
  const outcome = preflightPngHeader(bytes);
  if (outcome.kind === 'incomplete') return { ok: false, reason: 'incomplete' };
  if (outcome.kind === 'unsupported') return { ok: false, reason: 'unsupported' };
  if (outcome.kind === 'invalid') return { ok: false, reason: 'invalid', detail: outcome.reason };
  if (outcome.width > maxWidth) return { ok: false, reason: 'over-width', declared: outcome.width, limit: maxWidth };
  if (outcome.height > maxHeight) {
    return { ok: false, reason: 'over-height', declared: outcome.height, limit: maxHeight };
  }
  if (outcome.rgba8Bytes > maxBytes) {
    return { ok: false, reason: 'over-bytes', declared: outcome.rgba8Bytes, limit: maxBytes };
  }
  return { ok: true, width: outcome.width, height: outcome.height, rgba8Bytes: outcome.rgba8Bytes };
}
