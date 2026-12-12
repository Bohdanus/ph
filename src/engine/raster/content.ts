/**
 * Immutable tile content: what it is, how it is identified and how it is serialized (PH-06,
 * PEWORK-85). Pure functions and types; no store, no memory accounting.
 *
 * Identity. A tile's content id is `sha256:` + the SHA-256 of a canonical header followed by the
 * stored bytes. The header carries everything that makes the same bytes mean something else:
 * schema version, semantic type, storage format, the colour descriptor (primaries, transfer,
 * premultiplication, zero-alpha policy), the tile's own width and height, and the payload length.
 * Two tiles with equal bytes but a different type, profile or size therefore never share an id,
 * and deduplication cannot merge them. A tile's POSITION is not part of identity, so the same
 * pixels at two coordinates are one content.
 *
 * Byte layout (all multi-byte integers little-endian, no padding):
 *   0  "PHTC"                       4 bytes
 *   4  schema version               u16  (1)
 *   6  semantic                     u8   (0 color, 1 mask)
 *   7  storage format               u8   (0 rgba8-unorm, 1 rgba16-unorm, 2 rgba16f, 3 rgba32f)
 *   8  width                        u16  (1..256)
 *   10 height                       u16  (1..256)
 *   12 colour descriptor version    u8   (1)
 *   13 primaries                    u8   (0 srgb, 1 ap1)
 *   14 transfer                     u8   (0 srgb-encoded, 1 linear)
 *   15 premultiplied                u8   (0 or 1)
 *   16 zero-alpha policy            u8   (0 preserve-rgb, 1 clear-rgb)
 *   17 payload length               u32
 * The payload is `width * height` pixels, row-major, four channels each, in the storage format's
 * little-endian sample encoding. A serialized tile is header, payload, then the 32-byte digest.
 *
 * Validation. Float formats must hold finite samples and alpha within [0, 1] (the colour
 * contract); a violation is refused, never repaired. UNORM codes have no invalid value.
 */
import { type ColorDescriptor, parseColorDescriptor, sameColorMeaning } from '../contracts/color';
import type { RasterStorageFormat } from '../contracts/raster';
import { Sha256, toHex } from '../../util/sha256';
import { TILE_SIZE } from './tile-address';

export type ContentSemantic = 'color' | 'mask';

export type ContentId = string & { readonly __brand: 'ContentId' };

export type TileContentMeta = Readonly<{
  semantic: ContentSemantic;
  format: RasterStorageFormat;
  color: ColorDescriptor;
  /** The tile's own size: 256 x 256 for an interior tile, smaller for an edge tile. */
  width: number;
  height: number;
}>;

export type RasterStoreErrorCode =
  | 'invalid-meta'
  | 'length'
  | 'non-finite'
  | 'alpha-range'
  | 'shared-buffer'
  | 'checksum'
  | 'mismatch'
  | 'budget'
  | 'unavailable'
  | 'corrupt'
  | 'released'
  | 'retired'
  | 'stale-base'
  | 'closed'
  | 'outside-footprint'
  | 'outside-raster'
  | 'aborted'
  | 'no-backing';

/** Every refusal from the content store, tile maps and read sets, with a stable `code`. */
export class RasterStoreError extends Error {
  readonly code: RasterStoreErrorCode;
  constructor(code: RasterStoreErrorCode, message: string) {
    super(message);
    this.name = 'RasterStoreError';
    this.code = code;
  }
}

export const CONTENT_SCHEMA_VERSION = 1;
export const CONTENT_HEADER_BYTES = 21;
export const DIGEST_BYTES = 32;

const MAGIC = [0x50, 0x48, 0x54, 0x43]; // "PHTC"
const SEMANTICS: readonly ContentSemantic[] = ['color', 'mask'];
const FORMATS: readonly RasterStorageFormat[] = ['rgba8-unorm', 'rgba16-unorm', 'rgba16f', 'rgba32f'];
const PRIMARIES = ['srgb', 'ap1'] as const;
const TRANSFERS = ['srgb-encoded', 'linear'] as const;
const ZERO_ALPHA = ['preserve-rgb', 'clear-rgb'] as const;

export const bytesPerPixel = (format: RasterStorageFormat): number => {
  switch (format) {
    case 'rgba8-unorm':
      return 4;
    case 'rgba16-unorm':
    case 'rgba16f':
      return 8;
    case 'rgba32f':
      return 16;
  }
};

export const payloadLength = (meta: TileContentMeta): number => meta.width * meta.height * bytesPerPixel(meta.format);

const invalid = (message: string): never => {
  throw new RasterStoreError('invalid-meta', message);
};

const isSide = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= TILE_SIZE;

/** Validates `value` and returns a frozen copy of its known fields; the caller's object is not kept. */
export function parseContentMeta(value: unknown): TileContentMeta {
  if (value === null || typeof value !== 'object') return invalid('content meta must be an object');
  const m = value as Record<string, unknown>;
  if (!SEMANTICS.includes(m.semantic as ContentSemantic)) return invalid(`unknown semantic: ${String(m.semantic)}`);
  if (!FORMATS.includes(m.format as RasterStorageFormat)) return invalid(`unknown format: ${String(m.format)}`);
  if (!isSide(m.width)) return invalid(`width must be an integer in 1..${TILE_SIZE}`);
  if (!isSide(m.height)) return invalid(`height must be an integer in 1..${TILE_SIZE}`);
  let color: ColorDescriptor;
  try {
    color = parseColorDescriptor(m.color);
  } catch (error) {
    return invalid(`invalid colour descriptor: ${error instanceof Error ? error.message : String(error)}`);
  }
  return Object.freeze({
    semantic: m.semantic as ContentSemantic,
    format: m.format as RasterStorageFormat,
    color,
    width: m.width,
    height: m.height,
  });
}

/** The 21 canonical header bytes for `meta` and a payload of `length` bytes. */
export function encodeContentHeader(meta: TileContentMeta, length: number): Uint8Array {
  const out = new Uint8Array(CONTENT_HEADER_BYTES);
  const view = new DataView(out.buffer);
  out.set(MAGIC, 0);
  view.setUint16(4, CONTENT_SCHEMA_VERSION, true);
  out[6] = SEMANTICS.indexOf(meta.semantic);
  out[7] = FORMATS.indexOf(meta.format);
  view.setUint16(8, meta.width, true);
  view.setUint16(10, meta.height, true);
  out[12] = meta.color.version;
  out[13] = PRIMARIES.indexOf(meta.color.primaries);
  out[14] = TRANSFERS.indexOf(meta.color.transfer);
  out[15] = meta.color.premultiplied ? 1 : 0;
  out[16] = ZERO_ALPHA.indexOf(meta.color.zeroAlpha);
  view.setUint32(17, length, true);
  return out;
}

/** Reads and validates a header; the payload length it declares must match its own dimensions. */
export function decodeContentHeader(bytes: Uint8Array): { meta: TileContentMeta; payloadLength: number } {
  if (bytes.length < CONTENT_HEADER_BYTES) throw new RasterStoreError('length', 'header is truncated');
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) invalid('bad magic');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const schema = view.getUint16(4, true);
  if (schema !== CONTENT_SCHEMA_VERSION) invalid(`unsupported schema version ${schema}`);
  const code = (table: readonly unknown[], index: number, name: string) => {
    if (index >= table.length) invalid(`unknown ${name} code ${index}`);
    return table[index];
  };
  if (bytes[15] > 1) invalid('premultiplied must be 0 or 1');
  const meta = parseContentMeta({
    semantic: code(SEMANTICS, bytes[6], 'semantic'),
    format: code(FORMATS, bytes[7], 'format'),
    width: view.getUint16(8, true),
    height: view.getUint16(10, true),
    color: {
      version: bytes[12],
      primaries: code(PRIMARIES, bytes[13], 'primaries'),
      transfer: code(TRANSFERS, bytes[14], 'transfer'),
      premultiplied: bytes[15] === 1,
      zeroAlpha: code(ZERO_ALPHA, bytes[16], 'zero-alpha'),
    },
  });
  const declared = view.getUint32(17, true);
  if (declared !== payloadLength(meta)) {
    throw new RasterStoreError('length', `payload length ${declared} does not match ${meta.width}x${meta.height}`);
  }
  return { meta, payloadLength: declared };
}

/** Throws unless `payload` is exactly the bytes `meta` describes, with finite, in-range samples. */
export function validatePayload(meta: TileContentMeta, payload: Uint8Array): void {
  const expected = payloadLength(meta);
  if (payload.length !== expected) {
    throw new RasterStoreError(
      'length',
      `payload is ${payload.length} bytes, ${meta.width}x${meta.height} needs ${expected}`
    );
  }
  if (meta.format === 'rgba8-unorm' || meta.format === 'rgba16-unorm') return;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const half = meta.format === 'rgba16f';
  const samples = payload.length / (half ? 2 : 4);
  for (let i = 0; i < samples; i++) {
    const alpha = (i & 3) === 3;
    if (half) {
      const h = view.getUint16(i * 2, true);
      if (((h >> 10) & 0x1f) === 0x1f) throw new RasterStoreError('non-finite', `sample ${i} is not finite`);
      // Alpha is within [0, 1] only if it is +0..1.0 or exactly -0 (0x3c00 is 1.0 in half precision).
      if (alpha && ((h & 0x8000) !== 0 ? (h & 0x7fff) !== 0 : h > 0x3c00)) {
        throw new RasterStoreError('alpha-range', `alpha at sample ${i} is outside [0, 1]`);
      }
    } else {
      const v = view.getFloat32(i * 4, true);
      if (!Number.isFinite(v)) throw new RasterStoreError('non-finite', `sample ${i} is not finite`);
      if (alpha && (v < 0 || v > 1)) {
        throw new RasterStoreError('alpha-range', `alpha at sample ${i} is outside [0, 1]`);
      }
    }
  }
}

/** The content id of `meta` + `payload`. Does not validate; call `validatePayload` first. */
export function contentIdOf(meta: TileContentMeta, payload: Uint8Array): ContentId {
  const hasher = new Sha256().update(encodeContentHeader(meta, payload.length)).update(payload);
  return `sha256:${toHex(hasher.digest())}` as ContentId;
}

/** Header, payload, digest. Refuses a payload that does not validate. */
export function serializeContent(metaInput: TileContentMeta, payload: Uint8Array): Uint8Array {
  const meta = parseContentMeta(metaInput);
  validatePayload(meta, payload);
  const header = encodeContentHeader(meta, payload.length);
  const out = new Uint8Array(CONTENT_HEADER_BYTES + payload.length + DIGEST_BYTES);
  out.set(header, 0);
  out.set(payload, CONTENT_HEADER_BYTES);
  const digest = new Sha256().update(header).update(payload).digest();
  out.set(digest, CONTENT_HEADER_BYTES + payload.length);
  return out;
}

export type ExpectedContent = Partial<Pick<TileContentMeta, 'semantic' | 'format' | 'width' | 'height'>> & {
  color?: ColorDescriptor;
};

/**
 * Reads a serialized tile. Refuses a bad header, a wrong length, a digest that does not match the
 * bytes, an invalid payload, or (when `expected` is given) a type, profile or size the caller did
 * not ask for. The returned payload is a copy.
 */
export function deserializeContent(
  bytes: Uint8Array,
  expected: ExpectedContent = {}
): { meta: TileContentMeta; payload: Uint8Array; id: ContentId } {
  const { meta, payloadLength: length } = decodeContentHeader(bytes);
  if (bytes.length !== CONTENT_HEADER_BYTES + length + DIGEST_BYTES) {
    throw new RasterStoreError(
      'length',
      `serialized tile is ${bytes.length} bytes, expected ${CONTENT_HEADER_BYTES + length + DIGEST_BYTES}`
    );
  }
  const body = bytes.subarray(0, CONTENT_HEADER_BYTES + length);
  const digest = new Sha256().update(body).digest();
  const stored = bytes.subarray(CONTENT_HEADER_BYTES + length);
  for (let i = 0; i < DIGEST_BYTES; i++) {
    if (digest[i] !== stored[i]) throw new RasterStoreError('checksum', 'digest does not match the bytes');
  }
  for (const key of ['semantic', 'format', 'width', 'height'] as const) {
    if (expected[key] !== undefined && expected[key] !== meta[key]) {
      throw new RasterStoreError('mismatch', `expected ${key} ${String(expected[key])}, found ${String(meta[key])}`);
    }
  }
  if (expected.color !== undefined && !sameColorMeaning(expected.color, meta.color)) {
    throw new RasterStoreError('mismatch', 'colour profile differs from the expected one');
  }
  const payload = bytes.slice(CONTENT_HEADER_BYTES, CONTENT_HEADER_BYTES + length);
  validatePayload(meta, payload);
  return { meta, payload, id: `sha256:${toHex(digest)}` as ContentId };
}
