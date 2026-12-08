import { describe, expect, it } from 'vitest';
import {
  TILE_BYTES,
  TILE_MODE_LZ4,
  TILE_MODE_RAW,
  TILE_MODE_ZERO,
  TILE_TEXELS,
  TileCodecError,
  createTileCodecWorkspace,
  decodeTile,
  decodeTileInto,
  encodeTile,
  encodeTileInto,
  lz4CompressBlock,
  lz4DecompressBlock,
  lz4MaxCompressedSize,
  sanitizeTileF16,
  shuffleTile,
  unshuffleTile,
  xxh32,
} from '../tile-codec.ts';
import {
  RUST_ENCODED_MASK_TILE_B64,
  RUST_ENCODED_MASK_TILE_LENGTH,
  RUST_MASK_TILE_RAW_XXH32,
} from './tile-codec.fixture.ts';

/** xorshift32 deterministic generator so failures reproduce. */
const makeRng = (seed: number) => {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
};

const f32ToF16Bits = (x: number): number => {
  const f = new Float32Array([x]);
  const b = new Uint32Array(f.buffer)[0];
  const sign = (b >>> 16) & 0x8000;
  const e = ((b >>> 23) & 0xff) - 127 + 15;
  const m = b & 0x7fffff;
  if (e >= 31) return sign | 0x7c00;
  if (e <= 0) return e < -10 ? sign : sign | (((m | 0x800000) + (1 << (13 - e))) >>> (14 - e));
  return sign | (e << 10) | ((m + 0x1000) >>> 13);
};

const tileFromChannels = (px: (x: number, y: number) => [number, number, number, number]): Uint8Array => {
  const t = new Uint8Array(TILE_BYTES);
  const dv = new DataView(t.buffer);
  for (let y = 0; y < 256; y++)
    for (let x = 0; x < 256; x++) {
      const v = px(x, y);
      for (let c = 0; c < 4; c++) dv.setUint16(((y * 256 + x) * 4 + c) * 2, f32ToF16Bits(v[c]), true);
    }
  return t;
};

const maskTile = () =>
  tileFromChannels((x, y) => {
    const d = Math.hypot(x - 128, y - 128);
    const v = Math.min(1, Math.max(0, (100 - d) / 3));
    return [v, v * 0.5, 0.25, v];
  });

const gradientTile = (noise: number, seed = 5) => {
  const r = makeRng(seed);
  const n = () => ((r() % 1000) / 1000 - 0.5) * noise;
  return tileFromChannels((x, y) => {
    const base = 0.2 + 0.6 * (x / 255) * (y / 255);
    return [base * 0.9 + n(), base + n(), base * 0.7 + n(), 1];
  });
};

const randomBytes = (len: number, seed: number) => {
  const r = makeRng(seed);
  return Uint8Array.from({ length: len }, () => r() & 255);
};

const roundTrip = (tile: Uint8Array) => {
  const ws = createTileCodecWorkspace();
  const enc = encodeTile(tile, ws);
  const dec = decodeTile(enc, ws);
  expect(Buffer.compare(Buffer.from(dec), Buffer.from(tile))).toBe(0);
  return enc;
};

describe('xxh32', () => {
  it('matches the reference vectors', () => {
    const e = new TextEncoder();
    expect(xxh32(e.encode(''), 0)).toBe(0x02cc5d05);
    expect(xxh32(e.encode('a'), 0)).toBe(0x550d7456);
    expect(xxh32(e.encode('abc'), 0)).toBe(0x32d153ff);
    expect(xxh32(e.encode('Nobody inspects the spammish repetition'), 0)).toBe(0xe2293b2f);
  });
});

describe('shuffle layout', () => {
  it('writes planes in the order R_hi, G_hi, B_hi, A_hi, R_lo, G_lo, B_lo, A_lo', () => {
    const t = new Uint8Array(TILE_BYTES);
    t.set([0x34, 0x12, 0x78, 0x56, 0xbc, 0x9a, 0xf0, 0xde]);
    const p = new Uint8Array(TILE_BYTES);
    shuffleTile(t, p);
    expect([0, 1, 2, 3].map((i) => p[i * TILE_TEXELS])).toEqual([0x12, 0x56, 0x9a, 0xde]);
    expect([4, 5, 6, 7].map((i) => p[i * TILE_TEXELS])).toEqual([0x34, 0x78, 0xbc, 0xf0]);
    const back = new Uint8Array(TILE_BYTES);
    unshuffleTile(p, back);
    expect(Buffer.compare(Buffer.from(back), Buffer.from(t))).toBe(0);
  });
});

describe('LZ4 block', () => {
  const roundTripBlock = (src: Uint8Array) => {
    const dst = new Uint8Array(lz4MaxCompressedSize(src.length));
    const n = lz4CompressBlock(src, dst);
    const out = new Uint8Array(src.length);
    lz4DecompressBlock(dst, 0, n, out, src.length);
    expect(Array.from(out)).toEqual(Array.from(src));
    return n;
  };

  it('round-trips every small length, random and repetitive', () => {
    for (let len = 0; len <= 80; len++) {
      roundTripBlock(randomBytes(len, len + 1));
      roundTripBlock(new Uint8Array(len).fill(7));
      roundTripBlock(Uint8Array.from({ length: len }, (_, i) => i % 3));
    }
  });

  it('handles match and literal lengths that need 255-extension bytes, and overlapping copies', () => {
    expect(roundTripBlock(new Uint8Array(100_000))).toBeLessThan(500);
    const mixed = new Uint8Array(70_000);
    mixed.set(randomBytes(1000, 3), 0); // 1000 literal bytes, then a long run
    expect(roundTripBlock(mixed)).toBeLessThan(1400);
  });

  it('rejects malformed streams with TileCodecError', () => {
    const out = new Uint8Array(100);
    // offset points before the start of output
    expect(() => lz4DecompressBlock(Uint8Array.from([0x10, 1, 9, 0]), 0, 4, out, 100)).toThrow(TileCodecError);
    // truncated literal run
    expect(() => lz4DecompressBlock(Uint8Array.from([0x50, 1, 2]), 0, 3, out, 100)).toThrow(TileCodecError);
    // zero offset
    expect(() => lz4DecompressBlock(Uint8Array.from([0x10, 1, 0, 0]), 0, 4, out, 100)).toThrow(TileCodecError);
    // decodes to the wrong size
    expect(() => lz4DecompressBlock(Uint8Array.from([0x10, 1]), 0, 2, out, 100)).toThrow(TileCodecError);
  });
});

describe('tile codec', () => {
  it('encodes an all-zero tile as one byte', () => {
    const enc = roundTrip(new Uint8Array(TILE_BYTES));
    expect(Array.from(enc)).toEqual([TILE_MODE_ZERO]);
  });

  it('falls back to raw for incompressible data and never exceeds 1 + TILE_BYTES', () => {
    const enc = roundTrip(randomBytes(TILE_BYTES, 99));
    expect(enc[0]).toBe(TILE_MODE_RAW);
    expect(enc.length).toBe(1 + TILE_BYTES);
  });

  it('is bit-exact for subnormals, signed zero, HDR values, negatives and NaN/Inf patterns', () => {
    const specials = [
      0x0000, 0x8000, 0x0001, 0x03ff, 0x8001, 0x3c00, 0xbc00, 0x4a40, 0xbf00, 0x7bff, 0xfbff, 0x7c00, 0x7e01, 0xfe55,
    ];
    const r = makeRng(7);
    const t = new Uint8Array(TILE_BYTES);
    const dv = new DataView(t.buffer);
    for (let i = 0; i < TILE_BYTES; i += 2) dv.setUint16(i, specials[r() % specials.length], true);
    roundTrip(t);
  });

  it('round-trips 40 random mixed tiles (random, flat, ramps, partial transparency)', () => {
    for (let k = 0; k < 40; k++) {
      const r = makeRng(1000 + k);
      const t = new Uint8Array(TILE_BYTES);
      const kind = k % 4;
      for (let i = 0; i < TILE_BYTES; i++) {
        t[i] =
          kind === 0
            ? r() & 255
            : kind === 1
              ? i < 9000
                ? 0
                : r() % 4
              : kind === 2
                ? (i >> 3) & 255
                : r() % 16 === 0
                  ? r() & 255
                  : 0;
      }
      roundTrip(t);
    }
  });

  it('compresses structured content strongly (measured on synthetic tiles, not real photos)', () => {
    const ratio = (t: Uint8Array) => TILE_BYTES / roundTrip(t).length;
    expect(roundTrip(maskTile())[0]).toBe(TILE_MODE_LZ4);
    expect(ratio(maskTile())).toBeGreaterThan(8);
    expect(ratio(gradientTile(0))).toBeGreaterThan(4);
    // Noisy content is only required to be lossless and never expand.
    expect(ratio(gradientTile(0.004))).toBeGreaterThanOrEqual(1);
  });

  it('collapses a solid opaque alpha channel to the LZ4 run-length floor (~255:1)', () => {
    const t = new Uint8Array(TILE_BYTES);
    for (let i = 0; i < TILE_TEXELS; i++) new DataView(t.buffer).setUint16(i * 8 + 6, 0x3c00, true);
    expect(roundTrip(t).length).toBeLessThan(2200); // LZ4 floor is ~255:1, so ~2 KB per 512 KB of zeros
  });

  it('rejects malformed containers', () => {
    const out = new Uint8Array(TILE_BYTES);
    expect(() => decodeTileInto(new Uint8Array(0), out)).toThrow(TileCodecError);
    expect(() => decodeTileInto(Uint8Array.from([9]), out)).toThrow(/unknown tile mode/);
    expect(() => decodeTileInto(Uint8Array.from([TILE_MODE_ZERO, 1]), out)).toThrow(TileCodecError);
    expect(() => decodeTileInto(Uint8Array.from([TILE_MODE_RAW, 1, 2, 3]), out)).toThrow(TileCodecError);
    expect(() => decodeTileInto(Uint8Array.from([TILE_MODE_LZ4, 0xff, 0xff, 0xff]), out)).toThrow(TileCodecError);
    const good = encodeTile(maskTile());
    expect(() => decodeTileInto(good.subarray(0, good.length - 10), out)).toThrow(TileCodecError);
  });

  it('decodes a tile encoded by the Rust crate (same container, same plane order)', () => {
    const enc = Uint8Array.from(Buffer.from(RUST_ENCODED_MASK_TILE_B64, 'base64'));
    expect(enc.length).toBe(RUST_ENCODED_MASK_TILE_LENGTH);
    expect(xxh32(decodeTile(enc), 0)).toBe(RUST_MASK_TILE_RAW_XXH32);
  });
});

describe('sanitizeTileF16', () => {
  it('maps NaN to +0 and +/-Inf to +/-65504, leaves everything else alone, and is idempotent', () => {
    const t = new Uint8Array(TILE_BYTES);
    const dv = new DataView(t.buffer);
    dv.setUint16(0, 0x7e01, true); // NaN
    dv.setUint16(2, 0xfc00, true); // -Inf
    dv.setUint16(4, 0x7c00, true); // +Inf
    dv.setUint16(6, 0x3c00, true); // 1.0
    dv.setUint16(8, 0xffff, true); // NaN with sign
    expect(sanitizeTileF16(t)).toBe(4);
    expect([0, 2, 4, 6, 8].map((o) => dv.getUint16(o, true))).toEqual([0, 0xfbff, 0x7bff, 0x3c00, 0]);
    expect(sanitizeTileF16(t)).toBe(0);
  });
});

describe('hardening', () => {
  it('accepts tiles that are views at any byte offset (atlas / pooled buffers)', () => {
    const tile = maskTile();
    const zero = new Uint8Array(TILE_BYTES);
    const ws = createTileCodecWorkspace();
    for (const offset of [0, 1, 2, 3, 4, 5, 7]) {
      for (const src of [tile, zero]) {
        const big = new Uint8Array(TILE_BYTES + 16);
        big.set(src, offset);
        const view = big.subarray(offset, offset + TILE_BYTES);
        const enc = encodeTile(view, ws);
        const outBig = new Uint8Array(TILE_BYTES + 16);
        const outView = outBig.subarray(offset, offset + TILE_BYTES);
        decodeTileInto(enc.slice().subarray(0), outView, ws);
        expect(Buffer.compare(Buffer.from(outView), Buffer.from(src))).toBe(0);
      }
    }
  });

  it('refuses aliased buffers and undersized workspaces with TileCodecError', () => {
    const ws = createTileCodecWorkspace();
    expect(() => encodeTileInto(ws.planes, ws)).toThrow(TileCodecError);
    expect(() => decodeTileInto(encodeTile(maskTile()), ws.planes, ws)).toThrow(TileCodecError);
    const enc = encodeTile(maskTile());
    const out = new Uint8Array(TILE_BYTES);
    expect(() => decodeTileInto(out.subarray(0, 1), out, ws)).toThrow(TileCodecError);
    const small = { planes: new Uint8Array(10), encoded: new Uint8Array(10) };
    expect(() => encodeTileInto(maskTile(), small)).toThrow(TileCodecError);
    expect(() => decodeTileInto(enc, out, small)).toThrow(TileCodecError);
    expect(() => lz4DecompressBlock(Uint8Array.from([0x10, 1]), 0, 2, new Uint8Array(1), 100)).toThrow(TileCodecError);
    expect(() => lz4CompressBlock(new Uint8Array(100), new Uint8Array(10))).toThrow(TileCodecError);
  });

  it('reusing one workspace across encode/decode calls never leaks state between tiles', () => {
    const ws = createTileCodecWorkspace();
    const tiles = [
      maskTile(),
      gradientTile(0),
      randomBytes(TILE_BYTES, 4),
      new Uint8Array(TILE_BYTES),
      gradientTile(0.004, 9),
    ];
    const encoded = tiles.map((t) => encodeTile(t, ws));
    tiles.forEach((t, i) => expect(Buffer.compare(Buffer.from(decodeTile(encoded[i], ws)), Buffer.from(t))).toBe(0));
  });

  it('only ever throws TileCodecError on 1500 mutated or truncated streams, and finishes quickly', () => {
    const base = encodeTile(maskTile());
    const r = makeRng(2024);
    const out = new Uint8Array(TILE_BYTES);
    const ws = createTileCodecWorkspace();
    const t0 = Date.now();
    let threw = 0;
    for (let k = 0; k < 1500; k++) {
      let s = base.slice();
      const kind = k % 3;
      if (kind === 0) for (let m = 0; m < 1 + (r() % 4); m++) s[r() % s.length] = r() & 255;
      else if (kind === 1) s = s.subarray(0, 1 + (r() % s.length));
      else s = Uint8Array.from([...s.subarray(0, r() % s.length), ...randomBytes(r() % 40, k)]);
      try {
        decodeTileInto(s, out, ws);
      } catch (e) {
        expect(e).toBeInstanceOf(TileCodecError);
        threw++;
      }
    }
    expect(threw).toBeGreaterThan(300);
    expect(Date.now() - t0).toBeLessThan(15_000);
  });

  it('uses matches at the maximum offset (65535) and never emits offset 65536', () => {
    // A distinctive 64-byte block, a long zero run, then the same block again at a chosen distance.
    const build = (distance: number) => {
      const src = new Uint8Array(distance + 64 + 100);
      const block = randomBytes(64, 77);
      src.set(block, 0);
      src.set(block, distance);
      return src;
    };
    const run = (src: Uint8Array) => {
      const dst = new Uint8Array(lz4MaxCompressedSize(src.length));
      const n = lz4CompressBlock(src, dst);
      const out = new Uint8Array(src.length);
      lz4DecompressBlock(dst, 0, n, out, src.length);
      expect(Buffer.compare(Buffer.from(out), Buffer.from(src))).toBe(0);
      return n;
    };
    const reachable = run(build(65535)); // second block matched back to the first
    const tooFar = run(build(65536)); // out of range: must be stored literally, still lossless
    expect(reachable).toBeLessThan(420); // ~257 B for the zero run (LZ4 255:1) + 64 literals
    expect(tooFar).toBeGreaterThan(reachable + 40);
  });

  it('matches seeded xxh32 values (seed changes the hash and wraps to 32 bits)', () => {
    const data = new TextEncoder().encode('Nobody inspects the spammish repetition');
    expect(xxh32(data, 0)).toBe(0xe2293b2f);
    expect(xxh32(data, 1)).not.toBe(xxh32(data, 0));
    expect(xxh32(data, 0xffffffff)).toBe(xxh32(data, -1));
    const big = randomBytes(1000, 1);
    expect(xxh32(big.subarray(3, 900), 5)).toBe(xxh32(big.slice(3, 900), 5));
  });
});
