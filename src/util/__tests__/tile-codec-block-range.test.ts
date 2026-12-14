import { describe, expect, it } from 'vitest';
import { TileCodecError, lz4CompressBlock, lz4DecompressBlock, lz4MaxCompressedSize } from '../tile-codec.ts';

const expectUnchanged = (value: Uint8Array, action: () => void): void => {
  const before = value.slice();
  expect(action).toThrow(TileCodecError);
  expect(value).toEqual(before);
};

describe('LZ4 block argument admission', () => {
  it('rejects invalid compressor lengths before touching the destination', () => {
    const src = Uint8Array.from([1, 2, 3, 4]);
    for (const srcLength of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, src.length + 1]) {
      const dst = new Uint8Array(lz4MaxCompressedSize(src.length)).fill(0xa5);
      expectUnchanged(dst, () => lz4CompressBlock(src, dst, srcLength));
    }
  });

  it('preserves valid zero-length blocks and exact prefix lengths', () => {
    const source = Uint8Array.from([10, 20, 30, 40]);
    const encoded = new Uint8Array(lz4MaxCompressedSize(source.length));
    const encodedLength = lz4CompressBlock(source, encoded, 0);
    expect(encodedLength).toBe(1);
    const empty = new Uint8Array(0);
    expect(lz4DecompressBlock(encoded, 0, encodedLength, empty, 0)).toBe(0);

    const prefixLength = lz4CompressBlock(source, encoded, 3);
    const out = new Uint8Array(3).fill(0xa5);
    expect(lz4DecompressBlock(encoded, 0, prefixLength, out, 3)).toBe(3);
    expect(out).toEqual(Uint8Array.from([10, 20, 30]));
  });

  it('accepts a nonzero compressed subrange and legal overlapping matches', () => {
    const source = Uint8Array.from([5, 6, 7, 8, 9]);
    const compressed = new Uint8Array(lz4MaxCompressedSize(source.length));
    const length = lz4CompressBlock(source, compressed);
    const wrapped = new Uint8Array(length + 4).fill(0xcc);
    wrapped.set(compressed.subarray(0, length), 2);
    const out = new Uint8Array(source.length);
    expect(lz4DecompressBlock(wrapped, 2, length + 2, out, source.length)).toBe(source.length);
    expect(out).toEqual(source);

    // Two literals followed by a four-byte match at offset two: ABABAB.
    const overlap = Uint8Array.from([0x20, 0x41, 0x42, 0x02, 0x00]);
    const overlapOut = new Uint8Array(6);
    expect(lz4DecompressBlock(overlap, 0, overlap.length, overlapOut, 6)).toBe(6);
    expect(overlapOut).toEqual(Uint8Array.from([0x41, 0x42, 0x41, 0x42, 0x41, 0x42]));
  });

  it('rejects non-integer, negative, reversed and out-of-buffer declarations atomically', () => {
    const src = Uint8Array.of(0);
    const cases: Array<[number, number, number]> = [
      [-1, 1, 0],
      [0, 2, 0],
      [1, 0, 0],
      [0.5, 1, 0],
      [0, Number.NaN, 0],
      [0, Number.POSITIVE_INFINITY, 0],
      [0, 1, -1],
      [0, 1, 0.5],
      [0, 1, Number.NaN],
      [0, 1, Number.POSITIVE_INFINITY],
      [0, 1, 2],
    ];
    for (const [srcStart, srcEnd, expected] of cases) {
      const out = new Uint8Array(1).fill(0xa5);
      expectUnchanged(out, () => lz4DecompressBlock(src, srcStart, srcEnd, out, expected));
    }
  });
});
