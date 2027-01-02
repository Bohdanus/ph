/**
 * Lossless codec for 256x256 RGBA16F tiles (524,288 bytes, little-endian half floats, texel-major
 * RGBA). Pure TypeScript, no DOM, no WASM: usable from a worker or from vitest.
 *
 * Pipeline: 8-plane byte shuffle -> stream delta on every plane -> LZ4 block.
 * Container (self-describing): one mode byte, then the payload.
 *   MODE_RAW  (0) payload = shuffled + delta planes, 524,288 bytes (LZ4 did not help)
 *   MODE_LZ4  (1) payload = LZ4 block of the shuffled + delta planes
 *   MODE_ZERO (2) payload = empty; the tile is all 0x00 (transparent black)
 * Encoded size is therefore never more than 1 + TILE_BYTES.
 *
 * Plane order is [R_hi, G_hi, B_hi, A_hi, R_lo, G_lo, B_lo, A_lo]. Delta is applied to all eight
 * planes as one stream per plane (previous = 0 for the first byte): smooth gradients turn the
 * low-byte planes into near-constant ramps, which LZ4 can then match.
 *
 * The byte format is shared with the Rust crate `tile_codec_simd` (same modes, same plane order,
 * same delta), so either side can decode the other's output. The codec is bit-exact for every
 * 16-bit pattern, NaN payloads included. NaN/Inf canonicalisation is a separate, explicit step
 * (`sanitizeTileF16`) that callers apply before encoding.
 */

export const TILE_DIM = 256;
export const TILE_TEXELS = TILE_DIM * TILE_DIM;
export const TILE_BYTES = TILE_TEXELS * 8;
const PLANE = TILE_TEXELS;

export const TILE_MODE_RAW = 0;
export const TILE_MODE_LZ4 = 1;
export const TILE_MODE_ZERO = 2;

/** Upper bound for the LZ4 stage, so the encoder never overruns its output buffer. */
export const lz4MaxCompressedSize = (n: number): number => n + Math.floor(n / 255) + 16;

export class TileCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TileCodecError';
  }
}

/** Reusable buffers for one encoder/decoder (one per worker); avoids per-tile allocation. */
export interface TileCodecWorkspace {
  readonly planes: Uint8Array; // TILE_BYTES
  readonly encoded: Uint8Array; // lz4 bound + 1
}

export const createTileCodecWorkspace = (): TileCodecWorkspace => ({
  planes: new Uint8Array(TILE_BYTES),
  encoded: new Uint8Array(1 + lz4MaxCompressedSize(TILE_BYTES)),
});

// ---------------------------------------------------------------------------------------------
// Shuffle + delta
// ---------------------------------------------------------------------------------------------

/** Interleaved RGBA16F -> 8 planes (no delta). */
export const shuffleTile = (src: Uint8Array, dst: Uint8Array): void => {
  for (let i = 0, o = 0; i < PLANE; i++, o += 8) {
    dst[i] = src[o + 1]; // R_hi
    dst[PLANE + i] = src[o + 3]; // G_hi
    dst[2 * PLANE + i] = src[o + 5]; // B_hi
    dst[3 * PLANE + i] = src[o + 7]; // A_hi
    dst[4 * PLANE + i] = src[o]; // R_lo
    dst[5 * PLANE + i] = src[o + 2]; // G_lo
    dst[6 * PLANE + i] = src[o + 4]; // B_lo
    dst[7 * PLANE + i] = src[o + 6]; // A_lo
  }
};

/** 8 planes -> interleaved RGBA16F. */
export const unshuffleTile = (src: Uint8Array, dst: Uint8Array): void => {
  for (let i = 0, o = 0; i < PLANE; i++, o += 8) {
    dst[o + 1] = src[i];
    dst[o + 3] = src[PLANE + i];
    dst[o + 5] = src[2 * PLANE + i];
    dst[o + 7] = src[3 * PLANE + i];
    dst[o] = src[4 * PLANE + i];
    dst[o + 2] = src[5 * PLANE + i];
    dst[o + 4] = src[6 * PLANE + i];
    dst[o + 6] = src[7 * PLANE + i];
  }
};

const PLANE_OFFSETS = [1, 3, 5, 7, 0, 2, 4, 6] as const;

/** Shuffle directly into delta-coded planes. Input and workspace are disjoint. */
const shuffleDelta = (src: Uint8Array, dst: Uint8Array): void => {
  for (let plane = 0; plane < 8; plane++) {
    const base = plane * PLANE;
    let previous = 0;
    for (let i = 0, offset = PLANE_OFFSETS[plane]; i < PLANE; i++, offset += 8) {
      const value = src[offset];
      dst[base + i] = (value - previous) & 255;
      previous = value;
    }
  }
};

/** Restore planes in place while unshuffling them into the output. */
const undeltaUnshuffle = (planes: Uint8Array, dst: Uint8Array): void => {
  for (let plane = 0; plane < 8; plane++) {
    const base = plane * PLANE;
    let acc = 0;
    for (let i = 0, offset = PLANE_OFFSETS[plane]; i < PLANE; i++, offset += 8) {
      acc = (acc + planes[base + i]) & 255;
      planes[base + i] = acc;
      dst[offset] = acc;
    }
  }
};

// ---------------------------------------------------------------------------------------------
// LZ4 block format (https://github.com/lz4/lz4/blob/dev/doc/lz4_Block_format.md)
// ---------------------------------------------------------------------------------------------

const MIN_MATCH = 4;
const MF_LIMIT = 12; // a match may not start in the last 12 bytes
const LAST_LITERALS = 5; // the last 5 bytes are always literals
const HASH_BITS = 12;

const read32 = (b: Uint8Array, i: number): number =>
  (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;

/** Greedy LZ4 block compressor. `dst` must be at least `lz4MaxCompressedSize(src.length)` long. */
export const lz4CompressBlock = (src: Uint8Array, dst: Uint8Array, srcLength = src.length): number => {
  const n = srcLength;
  if (!Number.isSafeInteger(n) || n < 0 || n > src.length)
    throw new TileCodecError('srcLength must be a non-negative safe integer within the source length');
  if (dst.length < lz4MaxCompressedSize(n))
    throw new TileCodecError('lz4 output buffer is smaller than the worst-case bound');
  let op = 0;
  let anchor = 0;
  const writeLength = (len: number): void => {
    while (len >= 255) {
      dst[op++] = 255;
      len -= 255;
    }
    dst[op++] = len;
  };
  if (n >= MF_LIMIT + 1) {
    const table = new Int32Array(1 << HASH_BITS); // stores position + 1; 0 = empty
    const matchEndLimit = n - LAST_LITERALS;
    let ip = 0;
    const lastStart = n - MF_LIMIT;
    while (ip <= lastStart) {
      const seq = read32(src, ip);
      const h = Math.imul(seq, 2654435761) >>> (32 - HASH_BITS);
      const ref = table[h] - 1;
      table[h] = ip + 1;
      if (ref >= 0 && ip - ref <= 65535 && read32(src, ref) === seq) {
        let mlen = MIN_MATCH;
        while (ip + mlen < matchEndLimit && src[ref + mlen] === src[ip + mlen]) mlen++;
        const litLen = ip - anchor;
        const token = op++;
        dst[token] = (Math.min(litLen, 15) << 4) | Math.min(mlen - MIN_MATCH, 15);
        if (litLen >= 15) writeLength(litLen - 15);
        dst.set(src.subarray(anchor, ip), op);
        op += litLen;
        const offset = ip - ref;
        dst[op++] = offset & 255;
        dst[op++] = offset >>> 8;
        if (mlen - MIN_MATCH >= 15) writeLength(mlen - MIN_MATCH - 15);
        ip += mlen;
        anchor = ip;
      } else {
        // Accelerate over incompressible stretches.
        ip += 1 + ((ip - anchor) >> 6);
      }
    }
  }
  const litLen = n - anchor;
  dst[op++] = Math.min(litLen, 15) << 4;
  if (litLen >= 15) writeLength(litLen - 15);
  dst.set(src.subarray(anchor, n), op);
  op += litLen;
  return op;
};

/** LZ4 block decompressor with full bounds checking. Returns bytes written (must equal `expected`). */
export const lz4DecompressBlock = (
  src: Uint8Array,
  srcStart: number,
  srcEnd: number,
  dst: Uint8Array,
  expected: number
): number => {
  if (
    !Number.isSafeInteger(srcStart) ||
    !Number.isSafeInteger(srcEnd) ||
    !Number.isSafeInteger(expected) ||
    srcStart < 0 ||
    srcStart > srcEnd ||
    srcEnd > src.length ||
    expected < 0 ||
    expected > dst.length
  )
    throw new TileCodecError('lz4: declared ranges must be ordered safe integers within the buffers');
  let ip = srcStart;
  let op = 0;
  const fail = (m: string): never => {
    throw new TileCodecError(`lz4: ${m}`);
  };
  while (ip < srcEnd) {
    const token = src[ip++];
    let litLen = token >>> 4;
    if (litLen === 15) {
      let b: number;
      do {
        if (ip >= srcEnd) fail('truncated literal length');
        b = src[ip++];
        litLen += b;
      } while (b === 255);
    }
    if (ip + litLen > srcEnd || op + litLen > expected) fail('literal run out of bounds');
    dst.set(src.subarray(ip, ip + litLen), op);
    ip += litLen;
    op += litLen;
    if (ip >= srcEnd) break; // last sequence has no match part
    if (ip + 2 > srcEnd) fail('truncated offset');
    const offset = src[ip] | (src[ip + 1] << 8);
    ip += 2;
    if (offset === 0 || offset > op) fail('bad match offset');
    let mlen = token & 15;
    if (mlen === 15) {
      let b: number;
      do {
        if (ip >= srcEnd) fail('truncated match length');
        b = src[ip++];
        mlen += b;
      } while (b === 255);
    }
    mlen += MIN_MATCH;
    if (op + mlen > expected) fail('match out of bounds');
    for (let k = 0; k < mlen; k++, op++) dst[op] = dst[op - offset]; // byte-wise: overlap is legal
  }
  if (op !== expected) fail(`decoded ${op} bytes, expected ${expected}`);
  return op;
};

// ---------------------------------------------------------------------------------------------
// Tile container
// ---------------------------------------------------------------------------------------------

const isAllZero = (b: Uint8Array): boolean => {
  if ((b.byteOffset & 3) === 0 && (b.byteLength & 3) === 0) {
    // Only build the 32-bit view when it is legal: a misaligned byteOffset throws RangeError.
    const w = new Uint32Array(b.buffer, b.byteOffset, b.byteLength >>> 2);
    for (let i = 0; i < w.length; i++) if (w[i] !== 0) return false;
    return true;
  }
  for (let i = 0; i < b.length; i++) if (b[i] !== 0) return false;
  return true;
};

const overlaps = (a: Uint8Array, b: Uint8Array): boolean =>
  a.buffer === b.buffer && a.byteOffset < b.byteOffset + b.byteLength && b.byteOffset < a.byteOffset + a.byteLength;

/** Reject hand-built or aliased workspaces up front instead of corrupting data silently. */
const checkWorkspace = (ws: TileCodecWorkspace, caller: Uint8Array): void => {
  if (ws.planes.length !== TILE_BYTES || ws.encoded.length < 1 + lz4MaxCompressedSize(TILE_BYTES)) {
    throw new TileCodecError('workspace buffers are too small; use createTileCodecWorkspace()');
  }
  if (overlaps(caller, ws.planes)) throw new TileCodecError('buffer aliases the codec workspace planes');
};

/** Encode into `ws.encoded`; returns the encoded length. `tile` is not modified. */
export const encodeTileInto = (tile: Uint8Array, ws: TileCodecWorkspace): number => {
  if (tile.length !== TILE_BYTES) throw new TileCodecError(`tile must be ${TILE_BYTES} bytes, got ${tile.length}`);
  checkWorkspace(ws, tile);
  const out = ws.encoded;
  if (isAllZero(tile)) {
    out[0] = TILE_MODE_ZERO;
    return 1;
  }
  shuffleDelta(tile, ws.planes);
  const view = out.subarray(1);
  const n = lz4CompressBlock(ws.planes, view);
  if (n < TILE_BYTES - 64) {
    out[0] = TILE_MODE_LZ4;
    return 1 + n;
  }
  out[0] = TILE_MODE_RAW;
  out.set(ws.planes, 1);
  return 1 + TILE_BYTES;
};

/** Convenience wrapper returning a fresh, exactly-sized copy. */
export const encodeTile = (tile: Uint8Array, ws: TileCodecWorkspace = createTileCodecWorkspace()): Uint8Array =>
  ws.encoded.slice(0, encodeTileInto(tile, ws));

/** Decode into `out` (TILE_BYTES). Throws `TileCodecError` on any malformed input. */
export const decodeTileInto = (
  encoded: Uint8Array,
  out: Uint8Array,
  ws: TileCodecWorkspace = createTileCodecWorkspace()
): void => {
  if (out.length !== TILE_BYTES) throw new TileCodecError(`output must be ${TILE_BYTES} bytes`);
  checkWorkspace(ws, out);
  if (encoded.length < 1) throw new TileCodecError('empty input');
  if (overlaps(encoded, out) || overlaps(encoded, ws.planes))
    throw new TileCodecError('input aliases an output buffer');
  switch (encoded[0]) {
    case TILE_MODE_ZERO:
      if (encoded.length !== 1) throw new TileCodecError('zero tile carries a payload');
      out.fill(0);
      return;
    case TILE_MODE_RAW:
      if (encoded.length !== 1 + TILE_BYTES) throw new TileCodecError('raw tile has wrong length');
      ws.planes.set(encoded.subarray(1));
      break;
    case TILE_MODE_LZ4:
      lz4DecompressBlock(encoded, 1, encoded.length, ws.planes, TILE_BYTES);
      break;
    default:
      throw new TileCodecError(`unknown tile mode ${encoded[0]}`);
  }
  undeltaUnshuffle(ws.planes, out);
};

export const decodeTile = (encoded: Uint8Array, ws?: TileCodecWorkspace): Uint8Array => {
  const out = new Uint8Array(TILE_BYTES);
  decodeTileInto(encoded, out, ws);
  return out;
};

// ---------------------------------------------------------------------------------------------
// Sanitising and hashing
// ---------------------------------------------------------------------------------------------

/**
 * Canonicalise a tile in place: NaN -> +0, +/-Inf -> +/-65504 (max finite half). Idempotent.
 * Returns the number of half-float components changed. Run this on pixels before they are stored;
 * the codec itself never alters bits.
 */
export const sanitizeTileF16 = (tile: Uint8Array): number => {
  let changed = 0;
  for (let i = 0; i < tile.length; i += 2) {
    const hi = tile[i + 1];
    if ((hi & 0x7c) !== 0x7c) continue;
    changed++;
    if ((hi & 3) !== 0 || tile[i] !== 0) {
      tile[i] = 0;
      tile[i + 1] = 0;
    } else {
      tile[i] = 0xff;
      tile[i + 1] = (hi & 0x80) | 0x7b;
    }
  }
  return changed;
};

const P1 = 0x9e3779b1;
const P2 = 0x85ebca77;
const P3 = 0xc2b2ae3d;
const P4 = 0x27d4eb2f;
const P5 = 0x165667b1;
const rotl = (x: number, r: number): number => ((x << r) | (x >>> (32 - r))) >>> 0;

/** xxHash32, for integrity checks on stored records. */
export const xxh32 = (data: Uint8Array, seed = 0): number => {
  const len = data.length;
  let p = 0;
  let h: number;
  if (len >= 16) {
    let v1 = (seed + P1 + P2) >>> 0;
    let v2 = (seed + P2) >>> 0;
    let v3 = seed >>> 0;
    let v4 = (seed - P1) >>> 0;
    const round = (acc: number, i: number): number =>
      Math.imul(rotl((acc + Math.imul(read32(data, i), P2)) >>> 0, 13), P1) >>> 0;
    while (p <= len - 16) {
      v1 = round(v1, p);
      v2 = round(v2, p + 4);
      v3 = round(v3, p + 8);
      v4 = round(v4, p + 12);
      p += 16;
    }
    h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) >>> 0;
  } else {
    h = (seed + P5) >>> 0;
  }
  h = (h + len) >>> 0;
  while (p <= len - 4) {
    h = Math.imul(rotl((h + Math.imul(read32(data, p), P3)) >>> 0, 17), P4) >>> 0;
    p += 4;
  }
  while (p < len) {
    h = Math.imul(rotl((h + Math.imul(data[p], P5)) >>> 0, 11), P1) >>> 0;
    p++;
  }
  h ^= h >>> 15;
  h = Math.imul(h, P2) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, P3) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
};
