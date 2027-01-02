import { describe, expect, it, vi } from 'vitest';
import type { Pos } from '../../contexts/general-types.ts';
import {
  countSelectionBoundaryEdges,
  createRasterSelectionBoundaryMask,
  decodeRasterSelectionMask,
  encodeRasterSelectionMask,
  isCanonicalRasterSelectionMask,
  isRasterSelectionPixelSelectedAt,
  isRasterSelectionPixelSelected,
  MAX_RASTER_SELECTION_PIXELS,
  readRasterSelectionMask,
  readRasterSelectionBoundary,
} from '../selection-mask.ts';
import { createSelectionAlphaMask, createSelectionRegionMask } from '../selection.ts';

describe('packed raster selection masks', () => {
  it('round-trips a cropped, row-major one-bit mask', () => {
    const source = Uint8Array.from([0, 1, 0, 0, 0, 1, 1, 0, 1, 0, 0, 0, 0, 1, 1]);
    const bounds: Pos = { x: 1, y: 0, width: 4, height: 3 };

    const encoded = encodeRasterSelectionMask(source, 5, 3, bounds);
    const decoded = encoded ? decodeRasterSelectionMask(encoded) : null;

    expect(encoded).not.toBeNull();
    expect(isCanonicalRasterSelectionMask(encoded)).toBe(true);
    expect(decoded).toEqual(Uint8Array.from([81, 12]));
    const cachedDecode = decodeRasterSelectionMask({ ...encoded! });
    expect(cachedDecode).not.toBe(decoded);
    expect(cachedDecode).toEqual(decoded);
    decoded![0] = 0;
    expect(decodeRasterSelectionMask(encoded!)).toEqual(Uint8Array.from([81, 12]));
    expect(isRasterSelectionPixelSelected(encoded!, cachedDecode!, 2, 1)).toBe(true);
    expect(isRasterSelectionPixelSelected(encoded!, cachedDecode!, 1, 0)).toBe(false);
    expect(isRasterSelectionPixelSelected(encoded!, decoded!, -1, 0)).toBe(false);
    expect(isRasterSelectionPixelSelectedAt(encoded!, 2, 1)).toBe(true);
    expect(isRasterSelectionPixelSelectedAt(encoded!, 1, 0)).toBe(false);
    expect(isRasterSelectionPixelSelectedAt(encoded!, -1, 0)).toBe(false);
  });

  it('uses a private boundary reader without copying or exposing packed bytes', () => {
    const mask = encodeRasterSelectionMask(Uint8Array.of(1, 1, 0, 1), 4, 1, {
      x: 0,
      y: 0,
      width: 4,
      height: 1,
    })!;
    const reader = readRasterSelectionBoundary(mask);
    expect(reader).not.toBeNull();
    expect(reader!(0, 0)).toBe(true);
    expect(reader!(2, 0)).toBe(true);

    const owned = decodeRasterSelectionMask(mask)!;
    owned.fill(0);
    expect(reader!(0, 0)).toBe(true);

    const slice = vi.spyOn(Uint8Array.prototype, 'slice');
    const warmReader = readRasterSelectionBoundary({ ...mask });
    expect(warmReader).not.toBeNull();
    expect(slice).not.toHaveBeenCalled();
    expect(warmReader!(0, 0)).toBe(true);
    slice.mockRestore();
  });

  it('rejects non-finite and fractional pixel coordinates', () => {
    const mask = { width: 1, height: 1, data: 'AQ==' };
    for (const [x, y] of [
      [Number.NaN, 0],
      [0, Number.NaN],
      [Number.POSITIVE_INFINITY, 0],
      [0, 0.5],
    ]) {
      expect(isRasterSelectionPixelSelectedAt(mask, x, y)).toBe(false);
    }
  });

  it('counts exposed pixel edges and builds a two-sided outline without contours', () => {
    const block = Uint8Array.from([1, 1, 0, 1, 1, 0, 0, 0, 0]);
    const bounds: Pos = { x: 0, y: 0, width: 3, height: 3 };
    const encoded = encodeRasterSelectionMask(block, 3, 3, bounds)!;
    const packed = decodeRasterSelectionMask(encoded)!;

    expect(countSelectionBoundaryEdges(block, 3, 3, bounds)).toBe(8);
    expect(createRasterSelectionBoundaryMask(encoded, packed)).toEqual(
      Uint8Array.from([0, 1, 1, 0, 0, 1, 1, 1, 1, 0, 1, 1, 1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0])
    );
  });

  it('rejects over-budget dimensions before scanning boundary edges', () => {
    expect(() =>
      countSelectionBoundaryEdges(new Uint8Array(0), MAX_RASTER_SELECTION_PIXELS + 1, 1, {
        x: 0,
        y: 0,
        width: 1,
        height: 1,
      })
    ).toThrow(RangeError);
  });

  it('rejects malformed, over-budget, and non-canonical masks before decoding', () => {
    expect(decodeRasterSelectionMask({ width: 2, height: 2, data: 'AAAA' })).toBeNull();
    expect(isCanonicalRasterSelectionMask({ width: 2, height: 2, data: '!!!!' })).toBe(false);
    expect(isCanonicalRasterSelectionMask({ width: 2, height: 2, data: 'AAAA' })).toBe(false);
    expect(isCanonicalRasterSelectionMask({ width: 1, height: 1, data: 'AR==' })).toBe(false);
    expect(isCanonicalRasterSelectionMask({ width: 1, height: 1, data: 'Ag==' })).toBe(false);
    expect(isCanonicalRasterSelectionMask({ width: 2, height: 2, data: 'AAAA', extra: true })).toBe(false);
    expect(isCanonicalRasterSelectionMask({ width: 4097, height: 4096, data: '' })).toBe(false);
    expect(encodeRasterSelectionMask(new Uint8Array(1), 1, 1, { x: 0, y: 0, width: 4097, height: 4096 })).toBeNull();
  });

  it('rejects oversized payloads before scanning their contents', () => {
    expect(isCanonicalRasterSelectionMask({ width: 1, height: 1, data: 'A'.repeat(4 * 1024 * 1024) })).toBe(false);
  });

  it('rejects empty masks at validation and encoding boundaries', () => {
    expect(isCanonicalRasterSelectionMask({ width: 1, height: 1, data: 'AA==' })).toBe(false);
    expect(encodeRasterSelectionMask(new Uint8Array(4), 2, 2, { x: 0, y: 0, width: 2, height: 2 })).toBeNull();
  });

  describe('exhaustive small rectangles', () => {
    const MAX_SIZE = 20;

    function mulberry32(seed: number) {
      let state = seed >>> 0;
      return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    const patterns: Record<string, (x: number, y: number, random: () => number) => number> = {
      full: () => 1,
      checkerboard: (x, y) => (x + y) % 2,
      'checkerboard (inverted)': (x, y) => (x + y + 1) % 2,
      random: (_x, _y, random) => (random() < 0.5 ? 1 : 0),
      'single last pixel': () => 0,
    };

    function build(width: number, height: number, pattern: string) {
      const random = mulberry32(width * 1000 + height);
      const mask = new Uint8Array(width * height);
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) mask[y * width + x] = patterns[pattern]!(x, y, random);
      }
      if (pattern === 'single last pixel') mask[mask.length - 1] = 1;
      return mask;
    }

    function pack(mask: Uint8Array) {
      const packed = new Uint8Array(Math.ceil(mask.length / 8));
      mask.forEach((value, index) => {
        if (value === 1) packed[index >>> 3]! |= 1 << (index & 7);
      });
      return packed;
    }

    function toBase64(bytes: Uint8Array) {
      return btoa(String.fromCharCode(...bytes));
    }

    const BASE64_CHARACTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

    /**
     * `data` with one UNUSED Base64 padding bit set, or null when it has no padding. One `=`
     * leaves the low 2 bits of the third sextet unused, `==` the low 4 bits of the second.
     * The decoded bytes are identical either way, which is exactly why only the padding
     * check can tell the two strings apart.
     */
    function withJunkPaddingBit(data: string, bit: number): string | null {
      const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
      if (padding === 0) return null;
      expect(bit, `${data} has ${padding === 2 ? 4 : 2} unused bits`).toBeLessThan(padding === 2 ? 4 : 2);
      const index = data.length - padding - 1;
      const junk = BASE64_CHARACTERS[BASE64_CHARACTERS.indexOf(data[index]!) | (1 << bit)]!;
      return `${data.slice(0, index)}${junk}${data.slice(index + 1)}`;
    }

    /** How many unused padding bits `data` has: 4 for `==`, 2 for `=`, 0 for none. */
    function unusedPaddingBits(data: string) {
      return data.endsWith('==') ? 4 : data.endsWith('=') ? 2 : 0;
    }

    it('round-trips every rectangle from 1x1 to 20x20 through encode, validation, and decode', () => {
      for (let height = 1; height <= MAX_SIZE; height += 1) {
        for (let width = 1; width <= MAX_SIZE; width += 1) {
          const bounds: Pos = { x: 0, y: 0, width, height };
          for (const pattern of Object.keys(patterns)) {
            const label = `${width}x${height} ${pattern}`;
            const source = build(width, height, pattern);
            const encoded = encodeRasterSelectionMask(source, width, height, bounds);
            if (!source.includes(1)) {
              // A 1x1 checkerboard has no selected pixel; empty selections are never encoded.
              expect(encoded, label).toBeNull();
              continue;
            }
            expect(encoded, label).not.toBeNull();
            expect(encoded!.data, label).toBe(toBase64(pack(source)));
            expect(isCanonicalRasterSelectionMask(encoded), label).toBe(true);
            const decoded = decodeRasterSelectionMask(encoded!);
            expect(decoded, label).toEqual(pack(source));
            for (let y = 0; y < height; y += 1) {
              for (let x = 0; x < width; x += 1) {
                expect(isRasterSelectionPixelSelectedAt(encoded!, x, y), `${label} @${x},${y}`).toBe(
                  source[y * width + x] === 1
                );
              }
            }
          }
        }
      }
    });

    it('never encodes or accepts an empty selection at any rectangle size', () => {
      for (let height = 1; height <= MAX_SIZE; height += 1) {
        for (let width = 1; width <= MAX_SIZE; width += 1) {
          const label = `${width}x${height}`;
          expect(
            encodeRasterSelectionMask(new Uint8Array(width * height), width, height, { x: 0, y: 0, width, height }),
            label
          ).toBeNull();
          const emptyData = toBase64(new Uint8Array(Math.ceil((width * height) / 8)));
          expect(isCanonicalRasterSelectionMask({ width, height, data: emptyData }), label).toBe(false);
        }
      }
    });

    it('does not let a junk Base64 padding bit turn an empty selection into a non-empty one', () => {
      // The empty check looks only for a character other than `A` and `=`, so a junk padding
      // bit (`AI==` is an all-zero byte whose second sextet is `I`) makes an empty payload
      // LOOK selected. The padding check is the only thing that still rejects it.
      let checked = 0;
      for (let height = 1; height <= MAX_SIZE; height += 1) {
        for (let width = 1; width <= MAX_SIZE; width += 1) {
          const emptyData = toBase64(new Uint8Array(Math.ceil((width * height) / 8)));
          for (let bit = 0; bit < unusedPaddingBits(emptyData); bit += 1) {
            const data = withJunkPaddingBit(emptyData, bit)!;
            const label = `${width}x${height} ${data} (padding bit ${bit})`;
            expect(data, label).not.toBe(emptyData);
            expect(isCanonicalRasterSelectionMask({ width, height, data }), label).toBe(false);
            expect(decodeRasterSelectionMask({ width, height, data }), label).toBeNull();
            checked += 1;
          }
        }
      }
      expect(checked).toBeGreaterThan(0);
    });

    it('regression: a fully selected 2x9 mask (packed byte count multiple of 3) is canonical', () => {
      const mask = { width: 2, height: 9, data: '//8D' };
      expect(isCanonicalRasterSelectionMask(mask)).toBe(true);
      expect(decodeRasterSelectionMask(mask)).toEqual(Uint8Array.from([255, 255, 3]));
    });

    it('rejects junk in the unused padding bits of the final byte at every rectangle size', () => {
      let checked = 0;
      for (let height = 1; height <= MAX_SIZE; height += 1) {
        for (let width = 1; width <= MAX_SIZE; width += 1) {
          const usedBits = (width * height) % 8;
          if (usedBits === 0) continue;
          const packed = pack(build(width, height, 'full'));
          for (let bit = usedBits; bit < 8; bit += 1) {
            const dirty = packed.slice();
            dirty[dirty.length - 1]! |= 1 << bit;
            const mask = { width, height, data: toBase64(dirty) };
            expect(isCanonicalRasterSelectionMask(mask), `${width}x${height} junk bit ${bit}`).toBe(false);
            expect(decodeRasterSelectionMask(mask), `${width}x${height} junk bit ${bit}`).toBeNull();
            checked += 1;
          }
        }
      }
      expect(checked).toBeGreaterThan(0);
    });

    it('rejects junk in Base64 padding bits and a wrong padding length', () => {
      // 1x1 -> one byte, "AQ==": the low four bits of the second sextet are unused.
      expect(isCanonicalRasterSelectionMask({ width: 1, height: 1, data: 'AQ==' })).toBe(true);
      expect(isCanonicalRasterSelectionMask({ width: 1, height: 1, data: 'AQ=A' })).toBe(false);
      expect(isCanonicalRasterSelectionMask({ width: 1, height: 1, data: 'AQE=' })).toBe(false);
      // 4x4 -> two bytes, "//8=": the low two bits of the third sextet are unused.
      expect(isCanonicalRasterSelectionMask({ width: 4, height: 4, data: '//8=' })).toBe(true);
      expect(isCanonicalRasterSelectionMask({ width: 4, height: 4, data: '//9=' })).toBe(false);
    });

    it('rejects every single unused Base64 padding bit at every rectangle size', () => {
      // One example per padding length misses a check that covers only some of the unused
      // bits (`& 7` for `& 15`, `& 1` for `& 3`), so set each one in turn on a valid payload.
      const seen = new Set<number>();
      for (let height = 1; height <= MAX_SIZE; height += 1) {
        for (let width = 1; width <= MAX_SIZE; width += 1) {
          const data = toBase64(pack(build(width, height, 'full')));
          const unused = unusedPaddingBits(data);
          if (unused === 0) continue;
          expect(isCanonicalRasterSelectionMask({ width, height, data }), `${width}x${height} baseline`).toBe(true);
          for (let bit = 0; bit < unused; bit += 1) {
            const junk = withJunkPaddingBit(data, bit)!;
            const label = `${width}x${height} ${junk} (padding bit ${bit} of ${unused})`;
            expect(junk, label).not.toBe(data);
            expect(atob(junk), `${label} decodes to the same bytes`).toBe(atob(data));
            expect(isCanonicalRasterSelectionMask({ width, height, data: junk }), label).toBe(false);
            expect(decodeRasterSelectionMask({ width, height, data: junk }), label).toBeNull();
            seen.add(unused * 10 + bit);
          }
        }
      }
      // All four bits of the `==` tail (4 * 10 + 0..3) and both of the `=` tail (2 * 10 + 0..1).
      expect([...seen].sort((a, b) => a - b)).toEqual([20, 21, 40, 41, 42, 43]);
    });
  });
});

describe('reading a packed mask where it lies (PEWORK-2062)', () => {
  const SIZE = { width: 40, height: 24 };
  /** A different irregular pattern for each `step`. */
  const patterned = (step: number) => {
    const source = Uint8Array.from({ length: SIZE.width * SIZE.height }, (_, i) => (i % step === 0 ? 1 : 0));
    source[0] = 1;
    source[source.length - 1] = 1;
    return encodeRasterSelectionMask(source, SIZE.width, SIZE.height, { x: 0, y: 0, ...SIZE })!;
  };

  it('answers every pixel, inside and outside, as the copied bytes do', () => {
    const mask = patterned(3);
    const read = readRasterSelectionMask(mask)!;
    const packed = decodeRasterSelectionMask(mask)!;

    for (let y = -1; y <= SIZE.height; y += 1) {
      for (let x = -1; x <= SIZE.width; x += 1) {
        expect(read(x, y), `${x},${y}`).toBe(isRasterSelectionPixelSelected(mask, packed, x, y));
      }
    }
    expect(read(0.5, 0)).toBe(false);
  });

  it('keeps answering for the mask it resolved, after the description changes and the cache moves on', () => {
    const mask = { ...patterned(3) };
    const read = readRasterSelectionMask(mask)!;
    const before = [read(3, 0), read(4, 0)];

    mask.width = 1;
    for (const step of [5, 7, 11]) decodeRasterSelectionMask(patterned(step));

    expect([read(3, 0), read(4, 0)]).toEqual(before);
  });

  it('refuses what the decoder refuses', () => {
    const mask = patterned(3);
    for (const malformed of [
      { ...mask, data: mask.data.slice(4) },
      { ...mask, width: 0 },
      { ...mask, data: '!'.repeat(mask.data.length) },
    ]) {
      expect(decodeRasterSelectionMask(malformed)).toBeNull();
      expect(readRasterSelectionMask(malformed)).toBeNull();
    }
  });

  it.each([
    ['on the pixel grid', 0, 0],
    ['between pixels', 0.25, 0.5],
  ])('rasterizes a mask %s without copying its bytes', (_name, dx, dy) => {
    const rasterMask = { ...patterned(3), x: 5 + dx, y: 4 + dy };
    const selection = { points: [], rasterMask, featherRadius: 0, antiAlias: true };
    const size = { width: 64, height: 48 };
    const slice = vi.spyOn(Uint8Array.prototype, 'slice');

    const whole = createSelectionAlphaMask(selection, size, selection);
    const region = createSelectionRegionMask(selection, size)!;

    const copies = slice.mock.contexts.filter((bytes) => (bytes as Uint8Array).length === (40 * 24) / 8);
    slice.mockRestore();
    expect(copies).toEqual([]);
    const read = readRasterSelectionMask({ width: 40, height: 24, data: rasterMask.data })!;
    /** The share of a destination pixel that selected source pixels cover. */
    const expected = (x: number, y: number) => {
      let coverage = 0;
      for (let sy = Math.floor(y - rasterMask.y); sy < y - rasterMask.y + 1; sy += 1) {
        for (let sx = Math.floor(x - rasterMask.x); sx < x - rasterMask.x + 1; sx += 1) {
          if (!read(sx, sy)) continue;
          coverage +=
            (Math.min(x + 1, rasterMask.x + sx + 1) - Math.max(x, rasterMask.x + sx)) *
            (Math.min(y + 1, rasterMask.y + sy + 1) - Math.max(y, rasterMask.y + sy));
        }
      }
      return Math.round(coverage * 255);
    };
    for (let y = 0; y < size.height; y += 1) {
      for (let x = 0; x < size.width; x += 1) {
        expect(whole[y * size.width + x], `${x},${y}`).toBe(expected(x, y));
      }
    }
    const { bounds, alpha } = region;
    for (let y = 0; y < bounds.height; y += 1) {
      for (let x = 0; x < bounds.width; x += 1) {
        expect(alpha[y * bounds.width + x]).toBe(whole[(bounds.y + y) * size.width + bounds.x + x]);
      }
    }
  });
});
