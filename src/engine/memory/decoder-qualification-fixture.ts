/**
 * PEWORK-305 (ARCH-13-DEC2, M-I1b input): a deterministic SYNTHETIC PNG fixture generator for decoder qualification.
 *
 * WHAT IT IS. Pure functions that build small, valid, byte-for-byte reproducible RGBA8 PNG files from a spec
 * (`width`, `height`, a pixel `pattern`, a `seed`, and how the pixel stream is packed), plus a few MALFORMED controls
 * derived from them. A measurement run (not this file) feeds the bytes to a real decoder in a real browser and fills in a
 * receipt (`decoder-measurement-receipt.ts`). The same spec always produces the same bytes, and every fixture carries a
 * `fixtureId` (its spec) and a `fingerprint` (an FNV-1a 64 hash of its bytes), so two runs can prove they measured the
 * same input. For `packing: 'compressed'` the bytes also depend on the compressor, so its `compressorId` is part of the id:
 * the same spec and the same compressor give the same bytes; a different compressor or level is a different fixture.
 *
 * WHAT IT IS NOT. Not a decoder, not a measurement and not a memory model: nothing here says what a browser allocates.
 * Not a PNG policy (limits belong to the caller; this file only refuses a spec above a stated pixel cap so a typo cannot
 * build a huge buffer). Nothing is checked in: fixtures exist only in memory, built on demand, at most `maxPixels`
 * (default 1 048 576, a 4 MiB raster) so a test run stays small.
 *
 * PACKING. The pixel stream is either `stored` (a valid zlib stream of uncompressed deflate blocks, so the encoded size is
 * fully determined by the dimensions and is known in advance) or caller-`compressed` (a `compress(raw)` function the
 * caller supplies, e.g. `zlib.deflateSync` in a Node test or a measurement script), so a run can vary encoded size
 * independently of dimensions: a flat image compresses to almost nothing and noise barely compresses. This file imports
 * no Node module, so it runs in a browser measurement page too. The compressed output is the caller's responsibility; a
 * test verifies it by inflating it back.
 *
 * REUSE. There is no PNG encoder in the repo to reuse (`canvasToPngBlob` needs a canvas). The header layout and the
 * outcomes of malformed controls are those of `preflightPngHeader` (PEWORK-284/289); the planner that will later consume
 * the receipts is `planDecodePeak` (PEWORK-299). This file imports neither: the tests check the controls against them. It
 * does import the ledger's checked arithmetic (PEWORK-274), a pure module, so every size product below is exact or refused.
 *
 * GEOMETRY BOUNDS (PEWORK-333). A spec is refused, before any buffer is allocated and before the caller's compressor is
 * called, when it cannot be a PNG at all (a side, or a `stored` stream, above 2^31 - 1, the format's limit) or when a
 * size it implies is not a safe integer or does not fit the byte envelope (`options.maxBytes`, by default the largest
 * a spec within `maxPixels` can need for its scanlines and its stored form). What a caller-supplied compressor returns
 * is checked only after the fact, because the bytes it allocated cannot be un-allocated: against the envelope when the
 * caller STATED `maxBytes`, and otherwise only against one PNG chunk (2^31 - 1), since a compressor may legitimately
 * expand data past the stored size (level 0, Z_FIXED). So the envelope bounds what THIS file builds, and bounds an
 * external compressor only when the caller asks it to.
 */
import { LedgerError, checkedAdd, checkedMul } from './architecture-workspace-memory-ledger.ts';

export type FixturePattern = 'flat' | 'gradient' | 'noise';

export type FixtureSpec = Readonly<{
  width: number;
  height: number;
  pattern: FixturePattern;
  /** Seeds `noise`; recorded in the id for every pattern so two specs never share an id by accident. */
  seed?: number;
  /** `stored` (default) is self-contained; `compressed` needs `options.compress`. */
  packing?: 'stored' | 'compressed';
}>;

export type FixtureOptions = Readonly<{
  /** Raw zlib-wrapped compressor for `packing: 'compressed'`; must return a complete zlib stream. */
  compress?: (raw: Uint8Array) => Uint8Array;
  /** Names the compressor and its level (e.g. `zlib-deflate-l6`); part of the fixture id, because the bytes depend on it. */
  compressorId?: string;
  /** Refuse a spec with more pixels than this. Default 1 048 576. */
  maxPixels?: number;
  /**
   * The most bytes any one buffer this builds may have (the scanlines, a stored stream, the finished PNG). Default: the
   * most a spec within `maxPixels` can need for those, so default behaviour is unchanged. What a `compress` callback
   * returns is held to it only when it is stated here: by default a compressor may return more (it may expand past the
   * stored size), up to one PNG chunk, 2^31 - 1 bytes.
   */
  maxBytes?: number;
}>;

export type SyntheticPng = Readonly<{
  /** `png:<w>x<h>:<pattern>:s<seed>:<packing>`: the spec, spelled out. */
  fixtureId: string;
  width: number;
  height: number;
  bytes: Uint8Array;
  encodedBytes: number;
  /** `width * height * 4`, computed here independently of any module under test. */
  rgba8FloorBytes: number;
  /** FNV-1a 64 of `bytes`, 16 lowercase hex digits. */
  fingerprint: string;
}>;

export const DEFAULT_MAX_FIXTURE_PIXELS = 1_048_576;

/** The PNG format's largest width, height and chunk length: 2^31 - 1. */
export const PNG_MAX_DIMENSION = 2_147_483_647;

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const MAX_STORED_BLOCK = 65_535;

const isSize = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** CRC-32 (ISO 3309) over `bytes`. */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Adler-32 over `bytes` (the zlib trailer). */
function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]!) % 65_521;
    b = (b + a) % 65_521;
  }
  return ((b << 16) | a) >>> 0;
}

const be32 = (value: number): number[] => [
  (value >>> 24) & 255,
  (value >>> 16) & 255,
  (value >>> 8) & 255,
  value & 255,
];

/** One PNG chunk: length, type, data, CRC over type + data. */
function chunk(type: string, data: Uint8Array): Uint8Array {
  const typed = new Uint8Array(4 + data.length);
  for (let i = 0; i < 4; i += 1) typed[i] = type.charCodeAt(i);
  typed.set(data, 4);
  const out = new Uint8Array(12 + data.length);
  out.set(be32(data.length), 0);
  out.set(typed, 4);
  out.set(be32(crc32(typed)), 8 + data.length);
  return out;
}

/** The 13 IHDR data bytes for an 8-bit RGBA, non-interlaced image. */
const ihdrData = (width: number, height: number): Uint8Array =>
  Uint8Array.from([...be32(width), ...be32(height), 8, 6, 0, 0, 0]);

/** A zlib stream of stored (uncompressed) deflate blocks: valid, and its size is known from `raw.length`. */
function zlibStored(raw: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(raw.length / MAX_STORED_BLOCK));
  const out = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let at = 2;
  for (let block = 0; block < blocks; block += 1) {
    const from = block * MAX_STORED_BLOCK;
    const length = Math.min(MAX_STORED_BLOCK, raw.length - from);
    out[at++] = block === blocks - 1 ? 1 : 0;
    out[at++] = length & 255;
    out[at++] = length >>> 8;
    out[at++] = ~length & 255;
    out[at++] = (~length >>> 8) & 255;
    out.set(raw.subarray(from, from + length), at);
    at += length;
  }
  out.set(be32(adler32(raw)), at);
  return out;
}

/** xorshift32: deterministic, integer-only. */
function xorshift(seed: number): () => number {
  let state = seed >>> 0 || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
}

/** The filtered scanlines (filter type 0 + RGBA bytes per row) of a pattern. */
function rawScanlines(width: number, height: number, pattern: FixturePattern, seed: number): Uint8Array {
  const stride = 1 + width * 4;
  const raw = new Uint8Array(stride * height);
  const next = xorshift(seed);
  for (let y = 0; y < height; y += 1) {
    let at = y * stride;
    raw[at++] = 0;
    for (let x = 0; x < width; x += 1) {
      if (pattern === 'flat') {
        raw[at++] = 17;
        raw[at++] = 34;
        raw[at++] = 51;
        raw[at++] = 255;
      } else if (pattern === 'gradient') {
        raw[at++] = width > 1 ? Math.floor((x * 255) / (width - 1)) : 0;
        raw[at++] = height > 1 ? Math.floor((y * 255) / (height - 1)) : 0;
        raw[at++] = (x + y) & 255;
        raw[at++] = 255;
      } else {
        const word = next();
        raw[at++] = word & 255;
        raw[at++] = (word >>> 8) & 255;
        raw[at++] = (word >>> 16) & 255;
        raw[at++] = (word >>> 24) & 255;
      }
    }
  }
  return raw;
}

/** FNV-1a 64 as 16 hex digits, by BigInt: a stable identity, not a security hash. */
export function fingerprintBytes(bytes: Uint8Array): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= BigInt(bytes[i]!);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

export const fixtureIdOf = (spec: FixtureSpec, compressorId?: string): string =>
  `png:${spec.width}x${spec.height}:${spec.pattern}:s${spec.seed ?? 0}:${spec.packing ?? 'stored'}${
    (spec.packing ?? 'stored') === 'compressed' ? `(${compressorId ?? '?'})` : ''
  }`;

/** Run exact arithmetic and turn its overflow into the `RangeError` this module's callers expect. */
function exact<T>(what: string, compute: () => T): T {
  try {
    return compute();
  } catch (error) {
    if (error instanceof LedgerError) throw new RangeError(`${what}: ${error.message}`, { cause: error });
    throw error;
  }
}

/** The PNG side limit and the caller's pixel cap, in the order the generator has always reported them. */
function checkSize(spec: FixtureSpec, maxPixels: number): void {
  if (spec.width > PNG_MAX_DIMENSION || spec.height > PNG_MAX_DIMENSION) {
    throw new RangeError(`a PNG side is at most ${PNG_MAX_DIMENSION}, got ${spec.width}x${spec.height}`);
  }
  const pixels = exact('pixel count', () => checkedMul(spec.width, spec.height));
  if (pixels > maxPixels) {
    throw new RangeError(`${spec.width}x${spec.height} exceeds the fixture cap of ${maxPixels} pixels`);
  }
}

/** Every size a (size-checked) spec implies, exact, before anything is allocated. */
function geometryOf(spec: FixtureSpec, maxPixels: number, maxBytes: number | undefined) {
  const stride = exact('scanline length', () => checkedAdd(checkedMul(spec.width, 4), 1));
  const rawBytes = exact('scanline bytes', () => checkedMul(stride, spec.height));
  const storedBlocks = Math.max(1, Math.ceil(rawBytes / MAX_STORED_BLOCK));
  const storedBytes = exact('stored stream bytes', () =>
    checkedAdd(checkedAdd(rawBytes, checkedMul(storedBlocks, 5)), 6)
  );
  const pngOverhead = 8 + 25 + 12 + 12; // signature, IHDR chunk, IDAT framing, IEND chunk
  const pngBytes = exact('PNG bytes', () => checkedAdd(storedBytes, pngOverhead));
  // The envelope: by default the largest a spec within `maxPixels` can need (a one-pixel-wide image has the longest
  // scanlines per pixel: 5 raw bytes per pixel), so the default never refuses a spec the pixel cap admits.
  // Only the stored size and the scanlines are held to it by default; a compressor's output is held to it only when the
  // caller states `maxBytes` (a compressor may legitimately expand data past the stored size, e.g. level 0 or Z_FIXED).
  let envelope = maxBytes;
  if (envelope === undefined) {
    try {
      const raw = checkedMul(maxPixels, 5);
      const blocks = Math.max(1, Math.ceil(raw / MAX_STORED_BLOCK));
      envelope = checkedAdd(checkedAdd(checkedAdd(raw, checkedMul(blocks, 5)), 6), pngOverhead);
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      envelope = Number.MAX_SAFE_INTEGER; // a pixel cap too large to express: only the exact-arithmetic checks bound it
    }
  }
  return { rawBytes, storedBytes, pngBytes, envelope };
}

/** Build one fixture. Throws `RangeError` for a spec that is not buildable (a defect of the caller, never of the bytes). */
export function makeSyntheticPng(spec: FixtureSpec, options: FixtureOptions = {}): SyntheticPng {
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_FIXTURE_PIXELS;
  if (!isSize(maxPixels)) throw new RangeError('maxPixels must be a positive safe integer');
  if (!isSize(spec.width) || !isSize(spec.height)) {
    throw new RangeError('width and height must be positive safe integers');
  }
  checkSize(spec, maxPixels);
  if (options.maxBytes !== undefined && !isSize(options.maxBytes)) {
    throw new RangeError('maxBytes must be a positive safe integer');
  }
  if (spec.pattern !== 'flat' && spec.pattern !== 'gradient' && spec.pattern !== 'noise') {
    throw new RangeError(`unknown pattern ${String(spec.pattern)}`);
  }
  const packing = spec.packing ?? 'stored';
  if (packing !== 'stored' && packing !== 'compressed') throw new RangeError(`unknown packing ${String(packing)}`);
  if (packing === 'compressed' && (options.compress === undefined || !options.compressorId?.trim())) {
    throw new RangeError('compressed packing needs options.compress and options.compressorId');
  }
  const seed = spec.seed ?? 0;
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new RangeError('seed must be an integer from 0 to 4294967295');
  }
  // Geometry last among the argument checks and first of the work: nothing below allocates or calls out until it passes.
  const geometry = geometryOf(spec, maxPixels, options.maxBytes);
  if (geometry.rawBytes > geometry.envelope) {
    throw new RangeError(
      `the scanlines need ${geometry.rawBytes} bytes, more than the ${geometry.envelope} byte envelope`
    );
  }
  if (packing === 'stored' && geometry.pngBytes > geometry.envelope) {
    throw new RangeError(
      `the stored PNG needs ${geometry.pngBytes} bytes, more than the ${geometry.envelope} byte envelope`
    );
  }
  if (geometry.storedBytes > PNG_MAX_DIMENSION && packing === 'stored') {
    throw new RangeError('the stored stream does not fit one PNG chunk (2^31 - 1 bytes)');
  }
  const raw = rawScanlines(spec.width, spec.height, spec.pattern, seed);
  const stream = packing === 'stored' ? zlibStored(raw) : options.compress!(raw);
  if (
    !(stream instanceof Uint8Array) ||
    stream.length < 6 ||
    (stream[0]! & 0x0f) !== 8 ||
    (stream[0]! * 256 + stream[1]!) % 31 !== 0
  ) {
    throw new RangeError('compress must return a complete zlib stream (header 0x78xx, at least 6 bytes)');
  }
  if (stream.length > PNG_MAX_DIMENSION) throw new RangeError('compress returned more than one PNG chunk can hold');
  if (options.maxBytes !== undefined && stream.length + 8 + 25 + 12 + 12 > options.maxBytes) {
    // Only a caller-supplied compressor can reach this: the allocation already happened outside this file.
    throw new RangeError(`compress returned ${stream.length} bytes, more than the ${options.maxBytes} byte envelope`);
  }
  const parts = [
    Uint8Array.from(SIGNATURE),
    chunk('IHDR', ihdrData(spec.width, spec.height)),
    chunk('IDAT', stream),
    chunk('IEND', new Uint8Array(0)),
  ];
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return {
    fixtureId: fixtureIdOf({ ...spec, seed, packing }, options.compressorId),
    width: spec.width,
    height: spec.height,
    bytes,
    encodedBytes: bytes.length,
    rgba8FloorBytes: spec.width * spec.height * 4,
    fingerprint: fingerprintBytes(bytes),
  };
}

export type MalformedKind =
  | 'truncated-signature'
  | 'truncated-header'
  | 'bad-signature'
  | 'bad-ihdr-crc'
  | 'zero-width'
  | 'oversize-dimension'
  | 'wrong-first-chunk';

/** What `preflightPngHeader` is expected to say, so a test can pin each control to a distinct, named outcome. */
export const EXPECTED_PREFLIGHT: Readonly<Record<MalformedKind, 'incomplete' | 'unsupported' | 'invalid'>> = {
  'truncated-signature': 'incomplete',
  'truncated-header': 'incomplete',
  'bad-signature': 'unsupported',
  'bad-ihdr-crc': 'invalid',
  'zero-width': 'invalid',
  'oversize-dimension': 'invalid',
  'wrong-first-chunk': 'invalid',
};

/** A malformed control derived from a valid fixture. The result is NOT a fixture of any size: it is a refusal case. */
export function makeMalformedPng(kind: MalformedKind, base: SyntheticPng): Uint8Array {
  const bytes = base.bytes.slice();
  switch (kind) {
    case 'truncated-signature':
      return bytes.slice(0, 5);
    case 'truncated-header':
      return bytes.slice(0, 20);
    case 'bad-signature':
      bytes[1] = 0x51;
      return bytes;
    case 'bad-ihdr-crc':
      bytes[29] = (bytes[29]! ^ 0xff) & 255;
      return bytes;
    case 'zero-width':
      bytes.set(chunk('IHDR', ihdrData(0, base.height)), 8);
      return bytes;
    case 'oversize-dimension':
      bytes.set(chunk('IHDR', ihdrData(2 ** 31, base.height)), 8);
      return bytes;
    case 'wrong-first-chunk':
      bytes.set(chunk('IDAT', ihdrData(base.width, base.height)), 8);
      return bytes;
  }
}
